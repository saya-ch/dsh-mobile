import { createHash, generateKeyPairSync } from 'node:crypto'
import { createElement } from 'react'
import type { ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
vi.mock('react', async importOriginal => {
  const react = await importOriginal<typeof import('react')>()
  return { ...react, useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot() }
})
import { MemoryPushStore } from '../src/mobile-push/store.js'
import { PushRegistry } from '../src/mobile-push/registry.js'
import { createMobilePushBrowserApi, type MobilePushRequest } from '../src/mobile-push/browser-api.js'
import { browserPushEnvironment, createMobilePushController, type BrowserPushSubscription, type MobilePushApiAdapter, type MobilePushEnvironment, type MobilePushSnapshot } from '../src/mobile-push/client.js'
import type { PushConfig, PushEnrollment, PushEnrollmentResult, PushOwner, PushPreferences, PushSubscriptionData, VapidKeys } from '../src/mobile-push/contracts.js'
import { MOBILE_PUSH_SETTINGS_COPY, MobilePushSettings } from '../src/mobile-push/settings.js'
import { requirePublicMobilePushSwitch, type MobilePushSwitchProps } from '../src/mobile-push/switch-component.js'

/** Stand-in sharing only the public Switch render signature; native rendering is proven by the strict packed smoke. */
const publicSwitchProbe = (props: MobilePushSwitchProps): ReactElement =>
  createElement('button', { type: 'button', role: 'switch', 'aria-checked': props.checked, 'aria-label': props.label })

const preferences: PushPreferences = { question: true, plan: true, approval: true, response: true, goal: true, failure: true }
const subscriptionData: PushSubscriptionData = { endpoint: 'https://push.example/sub', keys: { p256dh: 'p256dh', auth: 'auth' } }
const config: PushConfig = {
  available: true, publicKey: 'AQID', keyFingerprint: 'fingerprint', installationId: 'install-id',
  ownerGeneration: 1, registrationGeneration: 0, status: 'disabled', preferences,
}
function enrollment(mutationGeneration?: number): PushEnrollmentResult {
  return { registration: {
    scopeId: 'scope', deviceId: 'device', origin: 'https://example.test', installationId: 'install-id',
    subscription: subscriptionData, locale: 'en', preferences, generation: 1, keyFingerprint: 'fingerprint',
    enabled: true, health: 'ready',
  }, ...(mutationGeneration === undefined ? {} : { mutationGeneration }) }
}
function setup(overrides: Partial<MobilePushEnvironment> = {}, apiOverrides: Partial<MobilePushApiAdapter> = {}) {
  const subscription = { endpoint: subscriptionData.endpoint, options: { applicationServerKey: new Uint8Array([1, 2, 3]) }, unsubscribe: vi.fn(async () => true), toJSON: () => subscriptionData }
  const pushManager = {
    getSubscription: vi.fn(async () => null),
    subscribe: vi.fn(async () => subscription),
  }
  const api: MobilePushApiAdapter = {
    getConfig: vi.fn(async () => config),
    enroll: vi.fn(async () => enrollment(7)),
    disable: vi.fn(async () => undefined),
    updatePreferences: vi.fn(async () => undefined),
    sendTest: vi.fn(async () => undefined),
    ...apiOverrides,
  }
  const environment: MobilePushEnvironment = {
    secureContext: true, isTopLevel: true, standalone: true, permission: 'default',
    pushManager, storage: { getItem: vi.fn(() => null), setItem: vi.fn() },
    origin: 'https://example.test', randomUUID: () => 'f12a9c10-7b4e-4d8a-9c21-5e6f0a1b2c3d',
    ...overrides,
  }
  return { controller: createMobilePushController(api, environment), api, environment, pushManager, subscription }
}
async function flush() { for (let i = 0; i < 8; i++) await Promise.resolve() }
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(accept => { resolve = accept })
  return { promise, resolve }
}
function registryKeys(): VapidKeys {
  const jwk = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' })
  return { publicKey: Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]).toString('base64url'), privateKey: jwk.d! }
}
function registryApi(
  service: PushRegistry, owner: PushOwner, calls: Array<{ installationId: string; ifGeneration?: number }>,
  enroll: (value: PushEnrollment) => Promise<PushEnrollmentResult> = value => service.upsert(owner, value),
): MobilePushApiAdapter {
  return {
    getConfig: installationId => service.config(owner, installationId),
    enroll,
    disable: async value => {
      calls.push(value)
      const ifGeneration = Reflect.get(value, 'ifGeneration') as number | undefined
      await service.disable({ ...owner, installationId: value.installationId }, ifGeneration)
    },
    updatePreferences: async () => undefined,
    sendTest: async () => undefined,
  }
}
function createRegistryBrowserEnvironment(installationId: string, publicKey: string): { environment: MobilePushEnvironment } {
  const subscription = {
    endpoint: 'https://push.apple.com/topic/token-a',
    options: { applicationServerKey: new Uint8Array(Buffer.from(publicKey, 'base64url')) },
    toJSON: () => ({ endpoint: 'https://push.apple.com/topic/token-a', keys: { p256dh: 'p256dh-a', auth: 'auth-a' } }),
    unsubscribe: async () => true,
  }
  return { environment: {
    secureContext: true, isTopLevel: true, standalone: true, permission: 'default', origin: 'https://example.test',
    randomUUID: () => installationId,
    storage: { getItem: () => null, setItem: () => undefined },
    pushManager: { getSubscription: async () => null, subscribe: async () => subscription },
  } }
}
describe('mobile push browser controller', () => {
  it('renders Enable for the explicit disabled state', () => {
    const snapshot = { state: 'disabled' as const, preferences }
    const controller = { subscribe: () => () => undefined, getSnapshot: () => snapshot, prepare: vi.fn(), enableFromGesture: vi.fn(), disable: vi.fn(), updatePreferences: vi.fn(), sendTest: vi.fn(), start: vi.fn(), stop: vi.fn(), refresh: vi.fn() }
    const row = MobilePushSettings({ controller, locale: 'en' }) as unknown as { props: { children: unknown } }
    const visit = (value: unknown): Array<{ type: unknown; props?: Record<string, unknown> }> => {
      if (Array.isArray(value)) return value.flatMap(visit)
      if (typeof value !== 'object' || value === null || !('type' in value)) return []
      const element = value as { type: unknown; props?: Record<string, unknown> }
      return [element, ...visit(element.props?.children)]
    }
    const enable = visit(row).find(element => element.type === 'button' && element.props?.children === 'Enable')
    expect(enable).toBeDefined()
    expect(enable?.props?.disabled).not.toBe(true)
  })

  it.each(['en', 'zh', 'it'] as const)('renders six %s categories through the injected public Switch with localized labels left', locale => {
    const snapshot = { state: 'ready' as const, preferences }
    const controller = { subscribe: vi.fn(() => () => undefined), getSnapshot: () => snapshot, prepare: vi.fn(), enableFromGesture: vi.fn(), disable: vi.fn(), updatePreferences: vi.fn(), sendTest: vi.fn(), start: vi.fn(), stop: vi.fn(), refresh: vi.fn() }
    const row = MobilePushSettings({ controller, locale, switchComponent: publicSwitchProbe }) as unknown as { props: { children: unknown } }
    const visit = (value: unknown): Array<{ type: unknown; props?: Record<string, unknown> }> => {
      if (Array.isArray(value)) return value.flatMap(visit)
      if (typeof value !== 'object' || value === null || !('type' in value)) return []
      const element = value as { type: unknown; props?: Record<string, unknown> }
      return [element, ...visit(element.props?.children)]
    }
    const elements = visit(row)
    const copy = MOBILE_PUSH_SETTINGS_COPY[locale]
    const categoryKeys = ['question', 'plan', 'approval', 'response', 'goal', 'failure'] as const
    type CategoryKey = (typeof categoryKeys)[number]
    const rows = elements.filter(element => element.type === 'label' && element.props?.className === 'dsh-mobile-push-category')
    expect(rows).toHaveLength(6)
    rows.forEach((categoryRow, index) => {
      const key = categoryKeys[index] as CategoryKey
      const children = Array.isArray(categoryRow.props?.children) ? categoryRow.props.children : [categoryRow.props?.children]
      const name = children.findIndex(child => (child as { props?: { className?: string } })?.props?.className === 'dsh-mobile-push-categoryName')
      const control = children.findIndex(child => (child as { type?: unknown })?.type === publicSwitchProbe)
      expect(name).toBeGreaterThanOrEqual(0)
      expect(control).toBeGreaterThanOrEqual(0)
      expect(name).toBeLessThan(control)
      expect((children[name] as { props?: { children?: unknown } }).props?.children).toBe(copy.categories[index])
      const switchProps = (children[control] as { props?: Record<string, unknown> }).props
      expect(switchProps).toMatchObject({ checked: preferences[key], label: copy.categories[index] })
      expect(switchProps?.onChange).toBeTypeOf('function')
    })
    expect(elements.some(element => element.type === 'input')).toBe(false)
  })

  it.each(['ready', 'enabled'] as const)('owns a full-width category column above its %s actions without a legacy settings wrapper', state => {
    const snapshot = { state, preferences }
    const controller = { subscribe: vi.fn(() => () => undefined), getSnapshot: () => snapshot, prepare: vi.fn(), enableFromGesture: vi.fn(), disable: vi.fn(), updatePreferences: vi.fn(), sendTest: vi.fn(), start: vi.fn(), stop: vi.fn(), refresh: vi.fn() }
    const row = MobilePushSettings({ controller, locale: 'en', switchComponent: publicSwitchProbe }) as ReactElement<{ style: Record<string, unknown>; children: ReactElement<{ style: Record<string, unknown>; className: string; children: unknown }>[] }>
    // The component is mounted without an ancestor or shell marker here. Removing
    // this owned column makes the generic settings row put actions beside all six
    // categories in the newer settings grid.
    expect(row.props.style).toMatchObject({ flexDirection: 'column', alignItems: 'stretch' })
    const [content, actions] = row.props.children
    expect(content?.props.style.paddingRight).toBe(0)
    expect(actions?.props.className).toBe('dsh-mobile-push-actions')
    const buttons = actions?.props.children as ReactElement<{ children: string }>[]
    expect(buttons.filter(Boolean).map(button => button.props.children)).toEqual(state === 'enabled' ? ['Send test', 'Disable'] : ['Enable'])
  })

  it('sends exactly one guarded update per public Switch boolean change and preserves the other five', () => {
    const snapshot = { state: 'ready' as const, preferences }
    const controller = { subscribe: vi.fn(() => () => undefined), getSnapshot: () => snapshot, prepare: vi.fn(), enableFromGesture: vi.fn(), disable: vi.fn(), updatePreferences: vi.fn(), sendTest: vi.fn(), start: vi.fn(), stop: vi.fn(), refresh: vi.fn() }
    const row = MobilePushSettings({ controller, locale: 'en', switchComponent: publicSwitchProbe }) as unknown as { props: { children: unknown } }
    const visit = (value: unknown): Array<{ type: unknown; props?: Record<string, unknown> }> => {
      if (Array.isArray(value)) return value.flatMap(visit)
      if (typeof value !== 'object' || value === null || !('type' in value)) return []
      const element = value as { type: unknown; props?: Record<string, unknown> }
      return [element, ...visit(element.props?.children)]
    }
    const controls = visit(row).filter(element => element.type === publicSwitchProbe)
    expect(controls).toHaveLength(6)
    const categoryKeys = ['question', 'plan', 'approval', 'response', 'goal', 'failure'] as const
    type CategoryKey = (typeof categoryKeys)[number]
    controls.forEach((control, index) => {
      const key = categoryKeys[index] as CategoryKey
      const onChange = control.props?.onChange as (next: boolean) => void
      expect(onChange).toBeTypeOf('function')
      onChange(!preferences[key])
      expect(controller.updatePreferences).toHaveBeenLastCalledWith({ ...preferences, [key]: !preferences[key] })
    })
    expect(controller.updatePreferences).toHaveBeenCalledTimes(6)
  })

  it('renders category switches without requesting any controller action', () => {
    const snapshot = { state: 'ready' as const, preferences }
    const controller = { subscribe: vi.fn(() => () => undefined), getSnapshot: () => snapshot, prepare: vi.fn(), enableFromGesture: vi.fn(), disable: vi.fn(), updatePreferences: vi.fn(), sendTest: vi.fn(), start: vi.fn(), stop: vi.fn(), refresh: vi.fn() }
    MobilePushSettings({ controller, locale: 'en', switchComponent: publicSwitchProbe })
    for (const action of [controller.enableFromGesture, controller.disable, controller.updatePreferences, controller.sendTest, controller.start, controller.stop, controller.refresh]) {
      expect(action).not.toHaveBeenCalled()
    }
  })

  it('withdraws category controls when no public Switch component can be resolved', () => {
    const snapshot = { state: 'ready' as const, preferences }
    const controller = { subscribe: vi.fn(() => () => undefined), getSnapshot: () => snapshot, prepare: vi.fn(), enableFromGesture: vi.fn(), disable: vi.fn(), updatePreferences: vi.fn(), sendTest: vi.fn(), start: vi.fn(), stop: vi.fn(), refresh: vi.fn() }
    expect(requirePublicMobilePushSwitch()).toBeUndefined()
    const row = MobilePushSettings({ controller, locale: 'en' }) as unknown as { props: { children: unknown } }
    const visit = (value: unknown): Array<{ type: unknown; props?: Record<string, unknown> }> => {
      if (Array.isArray(value)) return value.flatMap(visit)
      if (typeof value !== 'object' || value === null || !('type' in value)) return []
      const element = value as { type: unknown; props?: Record<string, unknown> }
      return [element, ...visit(element.props?.children)]
    }
    const elements = visit(row)
    expect(elements.some(element => String(element.props?.className ?? '').includes('dsh-mobile-push-categories'))).toBe(false)
    expect(elements.some(element => element.type === 'button' && element.props?.children === 'Enable')).toBe(true)
  })

  it('provides localized action copy in English, Chinese and Italian', () => {
    expect(MOBILE_PUSH_SETTINGS_COPY.en.enable).toBe('Enable')
    expect(MOBILE_PUSH_SETTINGS_COPY.zh.enable).toBe('启用')
    expect(MOBILE_PUSH_SETTINGS_COPY.it.enable).toBe('Attiva')
    expect(MOBILE_PUSH_SETTINGS_COPY.en.test).toBe('Send test')
    expect(MOBILE_PUSH_SETTINGS_COPY.zh.test).toBe('发送测试')
    expect(MOBILE_PUSH_SETTINGS_COPY.it.test).toBe('Invia test')
    expect(MOBILE_PUSH_SETTINGS_COPY.en.testBusy).toBe('Sending…')
    expect(MOBILE_PUSH_SETTINGS_COPY.zh.testBusy).toBe('发送中…')
    expect(MOBILE_PUSH_SETTINGS_COPY.it.testBusy).toBe('Invio…')
  })
  it('passes its generated installation id to the public config adapter', async () => {
    const { controller, api } = setup()
    controller.start()
    await flush()
    expect(api.getConfig).toHaveBeenCalledWith('f12a9c10-7b4e-4d8a-9c21-5e6f0a1b2c3d')
    controller.stop()
  })

  it('rechecks live browser permission after focus refresh on the same controller', async () => {
    let permission: NotificationPermission = 'default'
    const pushManager = { getSubscription: vi.fn(async () => null), subscribe: vi.fn(async () => { throw new Error('unexpected subscribe') }) }
    const page = { documentElement: { lang: 'en' } }
    const view = {
      isSecureContext: true, location: { origin: 'https://example.test' }, navigator: { standalone: true },
      matchMedia: () => ({ matches: true }), crypto: { randomUUID: () => 'f12a9c10-7b4e-4d8a-9c21-5e6f0a1b2c3d' },
      pushManager, document: page, top: null as unknown, self: null as unknown,
    }
    view.top = view
    view.self = view
    Object.defineProperty(view, 'Notification', { get: () => ({ permission }) })
    const api = { getConfig: vi.fn(async () => config), enroll: vi.fn(async () => enrollment(2)), disable: vi.fn(async () => undefined), updatePreferences: vi.fn(async () => undefined), sendTest: vi.fn(async () => undefined) }
    const environment = browserPushEnvironment(view as never)
    const controller = createMobilePushController(api, environment)
    controller.start()
    await flush()
    expect(controller.getSnapshot().state).toBe('ready')
    permission = 'denied'
    controller.refresh()
    await flush()
    expect(controller.getSnapshot().state).toBe('denied')
    expect(api.getConfig).toHaveBeenCalledTimes(1)
    permission = 'granted'
    controller.refresh()
    await flush()
    expect(controller.getSnapshot().state).toBe('ready')
    expect(api.getConfig).toHaveBeenCalledTimes(2)
    expect(pushManager.subscribe).not.toHaveBeenCalled()
    controller.stop()
  })

  it('refreshes from config without prompting or creating a subscription', async () => {
    const { controller, pushManager } = setup()
    controller.start()
    await flush()
    controller.refresh()
    await flush()
    expect(pushManager.subscribe).not.toHaveBeenCalled()
    expect(controller.getSnapshot().state).toBe('ready')
    controller.stop()
  })

  it('uses a memory installation id when local storage is inaccessible', async () => {
    const storage = { getItem: vi.fn(() => { throw new Error('denied') }), setItem: vi.fn(() => { throw new Error('denied') }) }
    const { controller, api } = setup({ storage })
    controller.start()
    await flush()
    expect(controller.getSnapshot().state).toBe('ready')
    expect(api.getConfig).toHaveBeenCalledWith('f12a9c10-7b4e-4d8a-9c21-5e6f0a1b2c3d')
    controller.stop()
  })

  it('keeps insecure, unsupported, tab and denied states distinct', async () => {
    const cases: Array<[Partial<MobilePushEnvironment>, string]> = [
      [{ secureContext: false }, 'unsupported'], [{ pushManager: undefined }, 'unsupported'],
      [{ standalone: false }, 'install'], [{ permission: 'denied' }, 'denied'],
    ]
    for (const [environment, state] of cases) {
      const { controller, pushManager } = setup(environment)
      controller.start()
      await flush()
      expect(controller.getSnapshot().state).toBe(state)
      expect(pushManager.subscribe).not.toHaveBeenCalled()
      controller.stop()
    }
  })

  it.each([null, 1_800_000])('projects standard PushSubscriptionJSON expirationTime=%s before registry enrollment', async expirationTime => {
    const keys = registryKeys()
    const installationId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const owner = { scopeId: 'scope-test', deviceId: 'device-test', origin: 'https://example.test' }
    const service = new PushRegistry(new MemoryPushStore(), () => keys)
    await service.initialize()
    const initial = await service.config(owner, installationId)
    const browserJson = { endpoint: subscriptionData.endpoint, expirationTime, keys: subscriptionData.keys }
    const subscription = {
      endpoint: browserJson.endpoint,
      options: { applicationServerKey: new Uint8Array(Buffer.from(initial.publicKey!, 'base64url')) },
      unsubscribe: vi.fn(async () => true), toJSON: () => browserJson,
    }
    const pushManager = { getSubscription: vi.fn(async () => null), subscribe: vi.fn(async () => subscription) }
    const wire: Array<{ path: string; init?: RequestInit }> = []
    const api = createMobilePushBrowserApi(async (path, init) => {
      wire.push(init === undefined ? { path } : { path, init })
      const url = new URL(path, owner.origin)
      if (init?.method === 'GET') {
        return new Response(JSON.stringify(await service.config(owner, url.searchParams.get('installationId') ?? '')), { status: 200 })
      }
      if (path === '/mobile-access/push/subscription') {
        const value = JSON.parse(String(init?.body)) as PushEnrollment
        return new Response(JSON.stringify(await service.upsert(owner, value)), { status: 200 })
      }
      throw new Error(`unexpected test request: ${path}`)
    })
    const controller = createMobilePushController(api, {
      secureContext: true, isTopLevel: true, standalone: true, permission: 'default', pushManager,
      origin: owner.origin, randomUUID: () => installationId,
    })
    controller.start()
    await new Promise<void>(resolve => {
      let unsubscribe = (): void => undefined
      const settle = (): void => {
        if (controller.getSnapshot().state === 'pending') return
        unsubscribe()
        resolve()
      }
      unsubscribe = controller.subscribe(settle)
      settle()
    })
    expect(controller.getSnapshot().state).toBe('ready')
    await controller.enableFromGesture()
    expect(pushManager.subscribe).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot().state).toBe('enabled')
    const enrollmentRequest = wire.find(request => request.path === '/mobile-access/push/subscription')
    expect(enrollmentRequest).toBeDefined()
    const payload = JSON.parse(String(enrollmentRequest?.init?.body)) as PushEnrollment
    expect(payload.subscription).toStrictEqual(subscriptionData)
    const registration = service.snapshot().registrations.find(row => row.installationId === installationId)
    expect(registration?.subscription).toStrictEqual(subscriptionData)
    controller.stop()
    await service.close()
  })

  it('creates a subscription synchronously in the explicit gesture before unrelated awaits', async () => {
    const { controller, pushManager } = setup()
    controller.start()
    await flush()
    const pending = controller.enableFromGesture()
    expect(pushManager.subscribe).toHaveBeenCalledExactlyOnceWith({ userVisibleOnly: true, applicationServerKey: new Uint8Array([1, 2, 3]) })
    await pending
    expect(controller.getSnapshot().state).toBe('enabled')
    controller.stop()
  })

  it('sends category preference updates as one guarded host mutation', async () => {
    const nextPreferences = { ...preferences, approval: false, failure: false }
    const getConfig = vi.fn().mockResolvedValueOnce(config).mockResolvedValue({ ...config, preferences: nextPreferences })
    const { controller, api } = setup({}, { getConfig })
    controller.start()
    await flush()
    await controller.updatePreferences(nextPreferences)
    expect(api.updatePreferences).toHaveBeenCalledExactlyOnceWith({
      installationId: 'install-id', ownerGeneration: 1, registrationGeneration: 0, preferences: nextPreferences,
    })
    expect(controller.getSnapshot().preferences).toEqual(nextPreferences)
    controller.stop()
  })

  it('does not retry a host rate-limited Send test and hides raw provider errors', async () => {
    const throttled = Object.assign(new Error('private upstream detail'), { code: 'rate_limited' })
    const enabledConfig = { ...config, status: 'enabled' as const }
    const sendTest = vi.fn(async () => { throw throttled })
    const { controller, api } = setup({}, { getConfig: vi.fn(async () => enabledConfig), sendTest })
    controller.start()
    await flush()
    await controller.sendTest()
    expect(sendTest).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', error: 'push.test.rateLimited' })
    expect(controller.getSnapshot().error).not.toContain('private upstream detail')
    controller.stop()
  })

  it('persists host opt-out without unsubscribing the browser subscription', async () => {
    const order: string[] = []
    const { controller, api, pushManager, subscription } = setup({}, {
      disable: vi.fn(async () => { order.push('disable') }),
    })
    subscription.unsubscribe.mockImplementation(async () => { order.push('unsubscribe'); throw Error('cleanup') })
    controller.start()
    await flush()
    await controller.enableFromGesture()
    await controller.disable()
    expect(order).toEqual(['disable'])
    expect(api.disable).toHaveBeenCalledTimes(1)
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
    expect(controller.getSnapshot().state).toBe('disabled')
    controller.stop()
  })

  it('refreshes guards after Disable and permits only a new explicit Enable intent', async () => {
    const nextConfig = { ...config, ownerGeneration: 2, registrationGeneration: 1 }
    const getConfig = vi.fn().mockResolvedValueOnce(config).mockResolvedValue(nextConfig)
    const { controller, api, pushManager } = setup({}, { getConfig })
    controller.start()
    await flush()
    await controller.disable()
    expect(controller.getSnapshot().state).toBe('disabled')
    const reenabling = controller.enableFromGesture()
    expect(pushManager.subscribe).toHaveBeenCalledTimes(1)
    await reenabling
    expect(api.getConfig).toHaveBeenCalledTimes(2)
    expect(api.enroll).toHaveBeenCalledWith(expect.objectContaining({ ownerGeneration: 2, registrationGeneration: 1 }))
    expect(controller.getSnapshot().state).toBe('enabled')
    controller.stop()
  })

  it.each(['resolve', 'reject'] as const)('ignores a late page refresh (%s) after Disable reads back fresh guards', async outcome => {
    const enabled = { ...config, status: 'enabled' as const, registrationGeneration: 4 }
    const held = Promise.withResolvers<PushConfig>()
    const getConfig = vi.fn<MobilePushApiAdapter['getConfig']>().mockResolvedValueOnce(enabled).mockReturnValueOnce(held.promise)
      .mockResolvedValue({ ...config, ownerGeneration: 2, registrationGeneration: 5 })
    const { controller, api } = setup({}, { getConfig })
    controller.start()
    await flush()
    expect(controller.getSnapshot().state).toBe('enabled')
    controller.refresh()
    expect(getConfig).toHaveBeenCalledTimes(2)
    await controller.disable()
    expect(controller.getSnapshot().state).toBe('disabled')
    if (outcome === 'resolve') held.resolve(enabled)
    else held.reject(new Error('old read failed'))
    await flush()
    expect(controller.getSnapshot().state).toBe('disabled')
    await controller.enableFromGesture()
    expect(api.enroll).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ownerGeneration: 2, registrationGeneration: 5 }))
    expect(controller.getSnapshot().state).toBe('enabled')
    controller.stop()
  })

  it('does not let a focus refresh supersede the Disable read-back', async () => {
    const held = deferred<PushConfig>()
    const reading = deferred<void>()
    const getConfig = vi.fn<MobilePushApiAdapter['getConfig']>().mockResolvedValueOnce({ ...config, status: 'enabled' })
      .mockImplementationOnce(() => { reading.resolve(); return held.promise }).mockResolvedValue(config)
    const { controller, api } = setup({}, { getConfig })
    controller.start()
    await flush()
    const disabling = controller.disable()
    await reading.promise
    controller.refresh()
    await flush()
    const duringReadBack = controller.getSnapshot().state
    held.resolve({ ...config, ownerGeneration: 2, registrationGeneration: 3 })
    await disabling
    expect(duringReadBack).toBe('disabled')
    await controller.enableFromGesture()
    expect(api.enroll).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ownerGeneration: 2, registrationGeneration: 3 }))
    controller.stop()
  })

  it('keeps the newest page refresh when two reads finish in reverse order', async () => {
    const held = deferred<PushConfig>()
    const getConfig = vi.fn<MobilePushApiAdapter['getConfig']>().mockReturnValueOnce(held.promise).mockResolvedValue(config)
    const { controller } = setup({}, { getConfig })
    controller.start()
    controller.refresh()
    await flush()
    expect(controller.getSnapshot().state).toBe('ready')
    held.resolve({ ...config, status: 'enabled' })
    await flush()
    expect(controller.getSnapshot().state).toBe('ready')
    controller.stop()
  })

  it('keeps an explicit Enable ahead of page reads started before and during enrollment', async () => {
    const held = deferred<PushConfig>()
    const ack = deferred<PushEnrollmentResult>()
    const getConfig = vi.fn<MobilePushApiAdapter['getConfig']>().mockResolvedValueOnce(config).mockReturnValueOnce(held.promise).mockResolvedValue(config)
    const { controller } = setup({}, { getConfig, enroll: () => ack.promise })
    controller.start()
    await flush()
    controller.refresh()
    const enabling = controller.enableFromGesture()
    controller.refresh()
    await flush()
    const duringEnrollment = controller.getSnapshot().state
    ack.resolve(enrollment(1))
    await enabling
    held.resolve(config)
    await flush()
    expect(duringEnrollment).toBe('pending')
    expect(controller.getSnapshot().state).toBe('enabled')
    controller.stop()
  })

  it('unsubscribes a subscription created by an attempt whose save fails', async () => {
    const { controller, subscription } = setup({}, { enroll: vi.fn(async () => { throw new Error('host failure') }) })
    controller.start()
    await flush()
    await controller.enableFromGesture()
    expect(subscription.unsubscribe).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot().state).toBe('failed')
    controller.stop()
  })

  it('keeps a subscription whose enrollment was committed but whose 200 body never arrives', async () => {
    // The Host saved consent and answered 200; only the acknowledgement body is stalled. That is an
    // ambiguous outcome, so this page must not delete the subscription it just created, nor re-enroll.
    let held!: ReadableStreamDefaultController<Uint8Array>
    const request = vi.fn<MobilePushRequest>(async (_path, init) => new Response(new ReadableStream<Uint8Array>({
      start(stream) { held = stream; init?.signal?.addEventListener('abort', () => stream.error(new DOMException('The operation was aborted.', 'AbortError'))) },
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const browserApi = createMobilePushBrowserApi(request)
    const enroll = vi.fn((value: PushEnrollment) => browserApi.enroll(value))
    const { controller, pushManager, subscription } = setup({}, { enroll })
    controller.start()
    await flush()
    vi.useFakeTimers()
    let tapping: Promise<void> = Promise.resolve()
    try {
      tapping = controller.enableFromGesture()
      await vi.advanceTimersByTimeAsync(15_000)
      expect(subscription.unsubscribe).not.toHaveBeenCalled()
      expect(pushManager.subscribe).toHaveBeenCalledTimes(1)
      expect(enroll).toHaveBeenCalledTimes(1)
      expect(controller.getSnapshot().state).toBe('pending')
      await vi.advanceTimersByTimeAsync(15_000)
      expect(subscription.unsubscribe).not.toHaveBeenCalled()
      expect(pushManager.subscribe).toHaveBeenCalledTimes(1)
      expect(enroll).toHaveBeenCalledTimes(1)
      expect(controller.getSnapshot().state).toBe('pending')
      expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
    } finally { vi.useRealTimers() }
    // The acknowledgement finally arrives: the same tap completes as Enabled, with nothing removed.
    held.enqueue(new TextEncoder().encode(JSON.stringify(enrollment(7))))
    held.close()
    await tapping
    expect(controller.getSnapshot().state).toBe('enabled')
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
    expect(pushManager.subscribe).toHaveBeenCalledTimes(1)
    expect(enroll).toHaveBeenCalledTimes(1)
    controller.stop()
  })

  it('rejects foreign application-server keys without unsubscribing them', async () => {
    const foreign = { endpoint: 'https://push.example/foreign', options: { applicationServerKey: new Uint8Array([9, 9, 9]) }, unsubscribe: vi.fn(async () => true), toJSON: () => subscriptionData }
    const { controller, pushManager, api } = setup()
    pushManager.getSubscription.mockResolvedValue(foreign as never)
    controller.start()
    await flush()
    await controller.enableFromGesture()
    expect(foreign.unsubscribe).not.toHaveBeenCalled()
    expect(pushManager.subscribe).not.toHaveBeenCalled()
    expect(api.enroll).not.toHaveBeenCalled()
    controller.stop()
  })

  it('allows explicit disable to invalidate a held enrollment and conditionally clean its late success', async () => {
    let finish!: (value: PushEnrollmentResult) => void
    const enroll = vi.fn(() => new Promise<PushEnrollmentResult>(resolve => { finish = resolve }))
    const { controller, api } = setup({}, { enroll })
    controller.start()
    await flush()
    const enabling = controller.enableFromGesture()
    await flush()
    await controller.disable()
    finish(enrollment(19))
    await enabling
    await flush()
    expect(api.disable).toHaveBeenNthCalledWith(1, { installationId: 'install-id' })
    expect(api.disable).toHaveBeenNthCalledWith(2, { installationId: 'install-id', ifGeneration: 19 })
    expect(controller.getSnapshot().state).toBe('disabled')
    controller.stop()
  })

  it('keeps committed enrollment disabled when explicit opt-out precedes its held acknowledgement', async () => {
    const keys = registryKeys()
    const installationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const owner = { scopeId: 'scope-test', deviceId: 'device-test', origin: 'https://example.test' }
    const service = new PushRegistry(new MemoryPushStore(), () => keys)
    await service.initialize()
    const committed = deferred<PushEnrollmentResult>()
    const ack = deferred<void>()
    const calls: Array<{ installationId: string; ifGeneration?: number }> = []
    const api = registryApi(service, owner, calls, async enrollment => {
      const result = await service.upsert(owner, enrollment)
      committed.resolve(result)
      await ack.promise
      return result
    })
    const browser = createRegistryBrowserEnvironment(installationId, keys.publicKey)
    const controller = createMobilePushController(api, browser.environment)
    controller.start()
    await flush()
    const enabling = controller.enableFromGesture()
    const saved = await committed.promise
    await controller.disable()
    const disabled = await service.config(owner, installationId)
    expect(disabled.status).toBe('disabled')
    ack.resolve()
    await enabling
    const afterLateCleanup = await service.config(owner, installationId)
    expect(afterLateCleanup.status).toBe('disabled')
    expect(afterLateCleanup.ownerGeneration).toBe(disabled.ownerGeneration)
    expect(calls).toEqual([{ installationId }, { installationId, ifGeneration: saved.mutationGeneration }])
    controller.stop()
    await service.close()
  })

  it('does not let a stale created-subscription cleanup unlink newer re-enabled consent', async () => {
    const keys = registryKeys()
    const installationId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const owner = { scopeId: 'scope-test', deviceId: 'device-test', origin: 'https://example.test' }
    const service = new PushRegistry(new MemoryPushStore(), () => keys)
    await service.initialize()
    const subscription = {
      endpoint: 'https://push.apple.com/topic/re-enabled',
      options: { applicationServerKey: new Uint8Array(Buffer.from(keys.publicKey, 'base64url')) },
      toJSON: () => ({ endpoint: 'https://push.apple.com/topic/re-enabled', keys: { p256dh: 'p256dh-b', auth: 'auth-b' } }),
      unsubscribe: vi.fn(async () => false),
    }
    let hasSubscription = false
    const pushManager = {
      getSubscription: vi.fn(async () => hasSubscription ? subscription : null),
      subscribe: vi.fn(async () => { hasSubscription = true; return subscription }),
    }
    const environment: MobilePushEnvironment = {
      secureContext: true, isTopLevel: true, standalone: true, permission: 'default', pushManager,
      origin: owner.origin, randomUUID: () => installationId, storage: { getItem: () => null, setItem: () => undefined },
    }
    const firstCommitted = deferred<PushEnrollmentResult>()
    const ack = deferred<void>()
    let enrollmentCount = 0
    const disableCalls: Array<{ installationId: string; ifGeneration?: number }> = []
    const api = registryApi(service, owner, disableCalls, async value => {
      const result = await service.upsert(owner, value)
      if (++enrollmentCount === 1) { firstCommitted.resolve(result); await ack.promise }
      return result
    })
    const controller = createMobilePushController(api, environment)
    controller.start()
    await flush()
    const firstEnable = controller.enableFromGesture()
    const first = await firstCommitted.promise
    await controller.disable()
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
    const secondEnable = controller.enableFromGesture()
    await secondEnable
    const secondConsent = await service.config(owner, installationId)
    expect(secondConsent.status).toBe('enabled')
    ack.resolve()
    await firstEnable
    const finalConsent = await service.config(owner, installationId)
    expect(finalConsent.status).toBe('enabled')
    expect(finalConsent.ownerGeneration).toBe(secondConsent.ownerGeneration)
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
    expect(disableCalls).toEqual([{ installationId }, { installationId, ifGeneration: first.mutationGeneration }])
    controller.stop()
    await service.close()
  })

  it('advances the owner barrier on explicit disable even before a held enrollment reaches commit', async () => {
    const keys = registryKeys()
    const installationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const owner = { scopeId: 'scope-test', deviceId: 'device-test', origin: 'https://example.test' }
    const service = new PushRegistry(new MemoryPushStore(), () => keys)
    await service.initialize()
    const entered = deferred<void>()
    const release = deferred<void>()
    const calls: Array<{ installationId: string; ifGeneration?: number }> = []
    let rejectedByAdvancedBarrier = false
    const api = registryApi(service, owner, calls, async enrollment => {
      entered.resolve()
      await release.promise
      try { return await service.upsert(owner, enrollment) }
      catch (error) { rejectedByAdvancedBarrier = error instanceof Error && /generation/u.test(error.message); throw error }
    })
    const browser = createRegistryBrowserEnvironment(installationId, keys.publicKey)
    const controller = createMobilePushController(api, browser.environment)
    controller.start()
    await flush()
    const enabling = controller.enableFromGesture()
    await entered.promise
    await controller.disable()
    expect((await service.config(owner, installationId)).status).toBe('disabled')
    release.resolve()
    await enabling
    expect(rejectedByAdvancedBarrier).toBe(true)
    expect(calls).toEqual([{ installationId }])
    expect((await service.config(owner, installationId)).status).toBe('disabled')
    controller.stop()
    await service.close()
  })

  it('refreshes config after stale-generation rejection without replaying the mutation', async () => {
    const stale = Object.assign(new Error('stale'), { code: 'stale_generation' })
    const { controller, api } = setup({}, { updatePreferences: vi.fn(async () => { throw stale }) })
    controller.start()
    await flush()
    await controller.updatePreferences({ ...preferences, question: false })
    await flush()
    expect(api.updatePreferences).toHaveBeenCalledTimes(1)
    expect(api.getConfig).toHaveBeenCalledTimes(2)
    expect(controller.getSnapshot().state).toBe('ready')
    controller.stop()
  })

  it('does not revoke established host consent when stopped', async () => {
    const { controller, api } = setup({})
    controller.start()
    await flush()
    controller.stop()
    expect(api.disable).not.toHaveBeenCalled()
  })

  it('does not compensate a canonical read-only recovery response', async () => {
    const { controller, api, subscription, pushManager } = setup({
      permission: 'granted',
    }, { enroll: vi.fn(async () => enrollment(undefined)) })
    pushManager.getSubscription.mockResolvedValue(subscription as never)
    controller.start()
    await flush()
    await controller.enableFromGesture()
    expect(api.disable).not.toHaveBeenCalled()
    controller.stop()
  })

  const validStoredId = '3f2a9c10-7b4e-4d8a-9c21-5e6f0a1b2c3d'
  const storageKey = 'dsh-mobile-push-installation'

  it('keeps a valid stored installation id byte-for-byte stable', async () => {
    const stored: Record<string, string> = { [storageKey]: validStoredId }
    const getConfig = vi.fn(async (id: string) => ({ ...config, installationId: id }))
    const { controller, api } = setup({ storage: { getItem: (k: string) => stored[k] ?? null, setItem: (k: string, v: string) => { stored[k] = v } } }, { getConfig })
    controller.start()
    await flush()
    expect(api.getConfig).toHaveBeenCalledWith(validStoredId)
    expect(stored[storageKey]).toBe(validStoredId)
  })

  it.each([
    ['all-zero pseudo-UUID', '00000000-0000-0000-0000-000000000000'],
    ['wrong version nibble', '3f2a9c10-7b4e-9d8a-9c21-5e6f0a1b2c3d'],
    ['wrong variant nibble', '3f2a9c10-7b4e-4d8a-cc21-5e6f0a1b2c3d'],
  ])('generates and saves one valid new installation id when the saved value is an %s', async (_name, saved) => {
    const stored: Record<string, string> = { [storageKey]: saved }
    const setItem = vi.fn((k: string, v: string) => { stored[k] = v })
    const getConfig = vi.fn(async (id: string) => ({ ...config, installationId: id }))
    const { controller, api } = setup({ storage: { getItem: (k: string) => stored[k] ?? null, setItem }, randomUUID: () => validStoredId }, { getConfig })
    controller.start()
    await flush()
    expect(api.getConfig).toHaveBeenCalledWith(validStoredId)
    expect(stored[storageKey]).toBe(validStoredId)
  })

  it('keeps one stable in-memory installation id when storage access is blocked', async () => {
    let generated = 0
    const requested: string[] = []
    const getConfig = vi.fn(async (id: string) => { requested.push(id); return { ...config, installationId: id } })
    const { controller } = setup({
      storage: { getItem: () => { throw new Error('blocked') }, setItem: () => { throw new Error('blocked') } },
      randomUUID: () => { generated += 1; return validStoredId },
    }, { getConfig })
    controller.start()
    await flush()
    controller.refresh()
    await flush()
    expect(generated).toBe(1)
    expect(requested.length).toBeGreaterThanOrEqual(2)
    expect(requested.every(id => id === validStoredId)).toBe(true)
  })

  async function reachEnabled(overrides: Partial<MobilePushApiAdapter> = {}, environmentOverrides: Partial<MobilePushEnvironment> = {}) {
    const getConfig = overrides.getConfig ?? vi.fn(async () => ({ ...config, status: 'enabled' as const }))
    const harness = setup(environmentOverrides, { ...overrides, getConfig })
    harness.controller.start()
    await flush()
    await harness.controller.enableFromGesture()
    await flush()
    expect(harness.controller.getSnapshot().state).toBe('enabled')
    return harness
  }

  it('keeps enabled controls and category state with a test-specific message when the Test fails', async () => {
    const { controller } = await reachEnabled({ sendTest: vi.fn(async () => { throw Object.assign(new Error('provider detail'), { code: 'request_failed' }) }) })
    await controller.sendTest()
    const snapshot = controller.getSnapshot()
    expect(snapshot.state).toBe('enabled')
    expect(snapshot.error).toBe('push.test.failed')
    expect(snapshot.preferences).toEqual(preferences)
  })

  it('reports a rate-limited Test without disabling controls', async () => {
    const { controller } = await reachEnabled({ sendTest: vi.fn(async () => { throw Object.assign(new Error('throttled'), { code: 'rate_limited' }) }) })
    await controller.sendTest()
    const snapshot = controller.getSnapshot()
    expect(snapshot.state).toBe('enabled')
    expect(snapshot.error).toBe('push.test.rateLimited')
    expect(snapshot.preferences).toEqual(preferences)
  })

  it('reads config back once after a failed Test so provider health is reflected', async () => {
    let getConfigCalls = 0
    let status: PushConfig['status'] = 'enabled'
    const { controller } = await reachEnabled({
      getConfig: vi.fn(async () => { getConfigCalls += 1; return { ...config, status, installationId: validStoredId } }),
      sendTest: vi.fn(async () => { status = 'suspended'; throw Object.assign(new Error('gone'), { code: 'request_failed' }) }),
    })
    expect(getConfigCalls).toBe(1)
    await controller.sendTest()
    expect(getConfigCalls).toBe(2)
    expect(controller.getSnapshot().state).toBe('suspended')
    expect(controller.getSnapshot().error).toBeUndefined()
  })

  it('never lets a late Test result overwrite newer Disable state', async () => {
    const gate = deferred<void>()
    let status: PushConfig['status'] = 'enabled'
    const disableApi = vi.fn(async () => { status = 'disabled' })
    const { controller, api } = await reachEnabled({
      getConfig: vi.fn(async () => ({ ...config, status, installationId: validStoredId })),
      sendTest: vi.fn(async () => { await gate.promise }),
      disable: disableApi,
    })
    const testPromise = controller.sendTest()
    await flush()
    await controller.disable()
    expect(controller.getSnapshot().state).toBe('disabled')
    expect(api.disable).toHaveBeenCalled()
    gate.resolve()
    await testPromise
    await flush()
    expect(controller.getSnapshot().state).toBe('disabled')
  })

  it('guards duplicate Send-test taps with a visible in-flight state', async () => {
    const gate = deferred<void>()
    const { controller, api } = await reachEnabled({ sendTest: vi.fn(async () => { await gate.promise }) })
    const first = controller.sendTest()
    await flush()
    expect(api.sendTest).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot().testInFlight).toBe(true)
    // An unrelated mid-flight publish (a config refresh) still reports the live flag.
    await controller.refresh()
    await flush()
    expect(controller.getSnapshot().testInFlight).toBe(true)
    void controller.sendTest()
    await flush()
    expect(api.sendTest).toHaveBeenCalledTimes(1)
    gate.resolve()
    await first
    await flush()
    expect(controller.getSnapshot().testInFlight).toBe(false)
  })

  it('clears the in-flight Test flag when Disable supersedes it, without overwriting Disable state', async () => {
    const gate = deferred<void>()
    let status: PushConfig['status'] = 'enabled'
    const { controller } = await reachEnabled({
      getConfig: vi.fn(async () => ({ ...config, status, installationId: validStoredId })),
      sendTest: vi.fn(async () => { await gate.promise }),
      disable: vi.fn(async () => { status = 'disabled' }),
    })
    const testPromise = controller.sendTest()
    await flush()
    expect(controller.getSnapshot().testInFlight).toBe(true)
    await controller.disable()
    gate.resolve()
    await testPromise
    await flush()
    expect(controller.getSnapshot().state).toBe('disabled')
    expect(controller.getSnapshot().testInFlight).toBe(false)
  })

  it('clears the in-flight Test flag on stop()', async () => {
    const gate = deferred<void>()
    const { controller } = await reachEnabled({ sendTest: vi.fn(async () => { await gate.promise }) })
    const testPromise = controller.sendTest()
    await flush()
    expect(controller.getSnapshot().testInFlight).toBe(true)
    controller.stop()
    gate.resolve()
    await testPromise
    await flush()
    expect(controller.getSnapshot().testInFlight).toBe(false)
  })

  it('disables only the Send-test button while a Test is in flight', () => {
    const copy = MOBILE_PUSH_SETTINGS_COPY.en
    const snapshot = { state: 'enabled' as const, preferences, testInFlight: true }
    const controller = { subscribe: () => () => undefined, getSnapshot: () => snapshot, prepare: vi.fn(), enableFromGesture: vi.fn(), disable: vi.fn(), updatePreferences: vi.fn(), sendTest: vi.fn(), start: vi.fn(), stop: vi.fn(), refresh: vi.fn() }
    const row = MobilePushSettings({ controller, locale: 'en' }) as unknown as { props: { children: unknown } }
    const visit = (value: unknown): Array<{ type: unknown; props?: Record<string, unknown> }> => {
      if (Array.isArray(value)) return value.flatMap(visit)
      if (typeof value !== 'object' || value === null || !('type' in value)) return []
      const element = value as { type: unknown; props?: Record<string, unknown> }
      return [element, ...visit(element.props?.children)]
    }
    const buttons = visit(row).filter(element => element.type === 'button')
    const testButton = buttons.find(element => element.props?.children === copy.testBusy)
    const disableButton = buttons.find(element => element.props?.children === copy.disable)
    expect(testButton).toBeDefined()
    expect(testButton?.props?.disabled).toBe(true)
    expect(testButton?.props?.['aria-busy']).toBe('true')
    expect(disableButton).toBeDefined()
    expect(disableButton?.props?.disabled).not.toBe(true)
  })

  it('keeps a newer Test in flight when an older Test settles after stop()', async () => {
    const gateA = deferred<void>()
    const gateB = deferred<void>()
    let sendCalls = 0
    const sendTest = vi.fn(async () => {
      sendCalls += 1
      if (sendCalls === 1) await gateA.promise
      else await gateB.promise
    })
    const { controller } = await reachEnabled({ sendTest })
    const oldTest = controller.sendTest()
    await flush()
    expect(controller.getSnapshot().testInFlight).toBe(true)
    controller.stop()
    controller.start()
    await flush()
    expect(controller.getSnapshot().state).toBe('enabled')
    const newTest = controller.sendTest()
    await flush()
    expect(sendTest).toHaveBeenCalledTimes(2)
    expect(controller.getSnapshot().testInFlight).toBe(true)
    // The OLD Test settling after stop()/restart must not clear the NEW Test's in-flight flag.
    gateA.resolve()
    await oldTest
    await flush()
    expect(controller.getSnapshot().testInFlight).toBe(true)
    gateB.resolve()
    await newTest
    await flush()
    expect(controller.getSnapshot().testInFlight).toBe(false)
  })

  it.each(['en', 'zh', 'it'] as const)('renders the distinct %s conflict and Test-failure messages', locale => {
    const copy = MOBILE_PUSH_SETTINGS_COPY[locale]
    const visit = (value: unknown): Array<{ type: unknown; props?: Record<string, unknown> }> => {
      if (Array.isArray(value)) return value.flatMap(visit)
      if (typeof value !== 'object' || value === null || !('type' in value)) return []
      const element = value as { type: unknown; props?: Record<string, unknown> }
      return [element, ...visit(element.props?.children)]
    }
    const cases = [
      [{ state: 'failed' as const, error: 'push.error.subscriptionConflict', preferences }, copy.conflict],
      [{ state: 'enabled' as const, error: 'push.test.failed', preferences }, copy.testFailed],
      [{ state: 'enabled' as const, error: 'push.test.rateLimited', preferences }, copy.testRateLimited],
    ] as const
    for (const [snapshot, expected] of cases) {
      const controller = { subscribe: vi.fn(() => () => undefined), getSnapshot: () => snapshot, prepare: vi.fn(), enableFromGesture: vi.fn(), disable: vi.fn(), updatePreferences: vi.fn(), sendTest: vi.fn(), start: vi.fn(), stop: vi.fn(), refresh: vi.fn() }
      const row = MobilePushSettings({ controller, locale, switchComponent: publicSwitchProbe }) as unknown as { props: { children: unknown } }
      const live = visit(row).find(element => element.props?.['aria-live'] === 'polite')
      expect(live?.props?.children).toBe(expected)
    }
  })

  // Issue #498: Chromium-based browsers (Android/HarmonyOS) have no page-level
  // window.pushManager, so the controller reports `unsupported`. The row must still
  // explain why, instead of vanishing from Settings → General.
  it.each(['en', 'zh', 'it', 'ja', 'ko', 'es', 'fr', 'de'] as const)('renders a read-only explanation row for the %s unsupported state', locale => {
    const copy = MOBILE_PUSH_SETTINGS_COPY[locale]
    const visit = (value: unknown): Array<{ type: unknown; props?: Record<string, unknown> }> => {
      if (Array.isArray(value)) return value.flatMap(visit)
      if (typeof value !== 'object' || value === null || !('type' in value)) return []
      const element = value as { type: unknown; props?: Record<string, unknown> }
      return [element, ...visit(element.props?.children)]
    }
    const switchSpy = vi.fn(publicSwitchProbe)
    // A host-disabled configuration can still carry preferences; the unsupported
    // branch must be decided by state alone and never render the category group.
    const snapshot = { state: 'unsupported' as const, preferences }
    const controller = { subscribe: vi.fn(() => () => undefined), getSnapshot: () => snapshot, prepare: vi.fn(), enableFromGesture: vi.fn(), disable: vi.fn(), updatePreferences: vi.fn(), sendTest: vi.fn(), start: vi.fn(), stop: vi.fn(), refresh: vi.fn() }
    const row = MobilePushSettings({ controller, locale, switchComponent: switchSpy })
    expect(row).not.toBeNull()
    const elements = visit(row)
    // Title plus the localized reason, in the owning settings-row classes.
    expect(elements.find(element => element.props?.className === 'dsh-mobile-settings_row')).toBeDefined()
    expect(elements.find(element => element.props?.className === 'dsh-mobile-settings_rowText')).toBeDefined()
    expect(elements.find(element => element.props?.className === 'dsh-mobile-settings_title')?.props?.children).toBe(copy.title)
    expect(elements.find(element => element.props?.['aria-live'] === 'polite')?.props?.children).toBe(copy.unsupported)
    expect(elements.some(element => element.props?.className === 'dsh-mobile-settings_desc')).toBe(true)
    // No fake control: no Switch, button, input, category label or action group.
    expect(elements.some(element => element.type === 'button' || element.type === 'input' || element.type === 'label')).toBe(false)
    expect(elements.some(element => element.type === switchSpy)).toBe(false)
    expect(switchSpy).not.toHaveBeenCalled()
    expect(elements.some(element => String(element.props?.className ?? '').includes('dsh-mobile-push-categories'))).toBe(false)
    expect(elements.some(element => String(element.props?.className ?? '').includes('dsh-mobile-push-actions'))).toBe(false)
    for (const action of [controller.enableFromGesture, controller.disable, controller.updatePreferences, controller.sendTest]) expect(action).not.toHaveBeenCalled()
  })

  // Reverse guard for the change above: the actionable states must keep rendering
  // their category Switches and buttons exactly as before.
  it.each(['ready', 'enabled'] as const)('keeps rendering the real controls for the %s state', state => {
    const copy = MOBILE_PUSH_SETTINGS_COPY.en
    const visit = (value: unknown): Array<{ type: unknown; props?: Record<string, unknown> }> => {
      if (Array.isArray(value)) return value.flatMap(visit)
      if (typeof value !== 'object' || value === null || !('type' in value)) return []
      const element = value as { type: unknown; props?: Record<string, unknown> }
      return [element, ...visit(element.props?.children)]
    }
    const snapshot = { state, preferences }
    const controller = { subscribe: vi.fn(() => () => undefined), getSnapshot: () => snapshot, prepare: vi.fn(), enableFromGesture: vi.fn(), disable: vi.fn(), updatePreferences: vi.fn(), sendTest: vi.fn(), start: vi.fn(), stop: vi.fn(), refresh: vi.fn() }
    const row = MobilePushSettings({ controller, locale: 'en', switchComponent: publicSwitchProbe })
    expect(row).not.toBeNull()
    const elements = visit(row)
    expect(elements.filter(element => element.type === publicSwitchProbe)).toHaveLength(6)
    expect(elements.filter(element => element.type === 'label' && element.props?.className === 'dsh-mobile-push-category')).toHaveLength(6)
    expect(elements.find(element => element.props?.className === 'dsh-mobile-push-categories')).toBeDefined()
    const buttons = elements.filter(element => element.type === 'button').map(element => element.props?.children)
    expect(buttons).toEqual(state === 'enabled' ? [copy.test, copy.disable] : [copy.enable])
    // The read-only explanation is the unsupported state's alone.
    expect(elements.find(element => element.props?.['aria-live'] === 'polite')?.props?.children).toBe(copy.desc)
  })

  it('describes unsupported as a missing capability rather than a denial in every locale', () => {
    for (const locale of ['en', 'zh', 'it', 'ja', 'ko', 'es', 'fr', 'de'] as const) {
      const copy = MOBILE_PUSH_SETTINGS_COPY[locale]
      expect(copy.unsupported.trim().length).toBeGreaterThan(0)
      // `denied` owns "you were blocked"; `unsupported` must not reuse that wording.
      expect(copy.unsupported).not.toBe(copy.denied)
      expect(copy.unsupported).not.toBe(copy.install)
    }
  })
})

const workerOwner = { scopeId: 'scope-test', deviceId: 'device-test', origin: 'https://example.test' }
const workerId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

function workerEnvironment(publicKey: string) {
  let counter = 0
  let local: BrowserPushSubscription | null = null
  let permission: NotificationPermission | 'unsupported' = 'granted'
  // Models Chrome: every fresh subscribe() mints a new endpoint, and unsubscribe() acts per
  // service-worker registration, not per subscription object. Any object's unsubscribe() removes
  // whatever the registration currently holds and reports whether there was one; `unsubscribed`
  // records what each call removed (null when the registration held nothing).
  const unsubscribed: Array<BrowserPushSubscription | null> = []
  const makeSubscription = (p256dh = 'p256dh-a', key = publicKey) => {
    const endpoint = `https://fcm.googleapis.com/wp/browser-endpoint-${++counter}`
    return {
      endpoint,
      options: { applicationServerKey: new Uint8Array(Buffer.from(key, 'base64url')) },
      toJSON: () => ({ endpoint, keys: { p256dh, auth: 'auth-a' } }),
      unsubscribe: vi.fn(async () => { const held = local; local = null; unsubscribed.push(held); return held !== null }),
    }
  }
  const manager = { getSubscription: vi.fn(async () => local), subscribe: vi.fn(async () => local ??= makeSubscription()) }
  const worker = { lookup: vi.fn(async () => manager), prepare: vi.fn(async (_signal: AbortSignal) => manager) }
  const environment: MobilePushEnvironment = { secureContext: true, isTopLevel: true, standalone: false,
    get permission() { return permission }, origin: workerOwner.origin, randomUUID: () => workerId, worker }
  return { environment, manager, makeSubscription, unsubscribed, setLocal: (value: BrowserPushSubscription | null) => { local = value },
    setPermission: (value: typeof permission) => { permission = value } }
}

async function state(controller: ReturnType<typeof createMobilePushController>, wanted: MobilePushSnapshot['state']) {
  await vi.waitFor(() => expect(controller.getSnapshot().state).toBe(wanted))
  return controller.getSnapshot()
}

/**
 * Registry-backed adapter that carries the Gateway's 409 refusals as `code`, the way the browser
 * adapter does; the real route is tests/mobile-push-gateway.test.ts. `refusals` records each code.
 */
function retiredAwareApi(service: PushRegistry, refusals: string[] = []) {
  const enroll = vi.fn(async (value: PushEnrollment) => {
    try { return await service.upsert(workerOwner, value) }
    catch (error) {
      const message = error instanceof Error ? error.message : ''
      const code = message === 'stale push mutation generation' ? 'stale_generation' : message
      refusals.push(code)
      throw Object.assign(new Error('Push request failed.'), { code })
    }
  })
  return { ...registryApi(service, workerOwner, []), enroll }
}
/** The page enabled `subscription` once, then the provider answered 404/410: the row goes, the record stays. */
async function retireHeld(service: PushRegistry, subscription: { toJSON(): { endpoint: string; keys: { p256dh: string; auth: string } } }) {
  const initial = await service.config(workerOwner, workerId)
  const enrolled = await service.upsert(workerOwner, { installationId: workerId, keyFingerprint: initial.keyFingerprint!,
    ownerGeneration: initial.ownerGeneration, registrationGeneration: initial.registrationGeneration, locale: 'en', preferences, subscription: subscription.toJSON() })
  const before = await service.config(workerOwner, workerId)
  await service.settleRecipient({ ...workerOwner, installationId: workerId }, enrolled.registration.generation, 'gone')
  return before
}
/** A real registry whose Chrome subscription FCM retired while the browser still holds it: what a reload shows. */
async function retiredFixture() {
  const keys = registryKeys()
  const service = new PushRegistry(new MemoryPushStore(), () => keys)
  await service.initialize()
  const device = workerEnvironment(keys.publicKey)
  const held = device.makeSubscription()
  device.setLocal(held)
  const before = await retireHeld(service, held)
  return { service, device, held, before }
}

it('one tab’s lost enrollment result does not undo another tab’s shared subscription or Host consent', async () => {
  const keys = registryKeys()
  const service = new PushRegistry(new MemoryPushStore(), () => keys)
  await service.initialize()
  const device = workerEnvironment(keys.publicKey)
  const subscription = device.makeSubscription()
  device.manager.subscribe.mockImplementation(async () => { device.setLocal(subscription); return subscription })
  const committed = deferred<void>()
  const lost = deferred<void>()
  const calls: Array<{ installationId: string; ifGeneration?: number }> = []
  const controllerA = createMobilePushController(registryApi(service, workerOwner, calls, async value => {
    await service.upsert(workerOwner, value)
    committed.resolve()
    await lost.promise
    throw Error('acknowledgement lost')
  }), device.environment)
  const controllerB = createMobilePushController(registryApi(service, workerOwner, calls), device.environment)
  try {
    controllerA.start()
    await state(controllerA, 'ready')
    const enabling = controllerA.enableFromGesture()
    await committed.promise
    controllerB.start()
    expect(await state(controllerB, 'enabled')).toMatchObject({ channel: 'worker', canDisable: true })
    controllerA.stop()
    const stopped = controllerA.getSnapshot()
    lost.resolve()
    await enabling
    expect(controllerA.getSnapshot()).toBe(stopped)
    expect((await service.config(workerOwner, workerId)).status).toBe('enabled')
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  } finally { lost.resolve(); controllerA.stop(); controllerB.stop(); await service.close() }
})

it('reads back lost enrollment without replay or compensation while the page remains open', async () => {
  const keys = registryKeys()
  const service = new PushRegistry(new MemoryPushStore(), () => keys)
  await service.initialize()
  const device = workerEnvironment(keys.publicKey)
  const calls: Array<{ installationId: string; ifGeneration?: number }> = []
  const enroll = vi.fn(async (value: PushEnrollment) => {
    await service.upsert(workerOwner, value)
    throw Error('acknowledgement lost')
  })
  const controller = createMobilePushController(registryApi(service, workerOwner, calls, enroll), device.environment)
  try {
    controller.start()
    await state(controller, 'ready')
    await controller.enableFromGesture()
    expect(await state(controller, 'enabled')).toMatchObject({ canDisable: true })
    expect(enroll).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([])
  } finally { controller.stop(); await service.close() }
})

it.each([
  { outcome: 'committed', committed: true, recoveredStates: ['enabled'] },
  { outcome: 'did not commit', committed: false, recoveredStates: ['ready', 'disabled'] },
])('recovers a lost Enable reply with an unreadable config when the Host $outcome', async ({ committed, recoveredStates }) => {
  const keys = registryKeys()
  const service = new PushRegistry(new MemoryPushStore(), () => keys)
  await service.initialize()
  const device = workerEnvironment(keys.publicKey)
  const subscription = device.makeSubscription()
  device.manager.subscribe.mockImplementation(async () => { device.setLocal(subscription); return subscription })
  const calls: Array<{ installationId: string; ifGeneration?: number }> = []
  const enroll = vi.fn(async (value: PushEnrollment) => {
    if (committed) await service.upsert(workerOwner, value)
    throw Error('acknowledgement lost')
  })
  const api = registryApi(service, workerOwner, calls, enroll)
  let configReadable = true
  const getConfig = vi.fn(async (installationId: string) => {
    if (!configReadable) throw Error('read unavailable')
    return api.getConfig(installationId)
  })
  const controller = createMobilePushController({ ...api, getConfig }, device.environment)
  try {
    controller.start()
    const before = await state(controller, 'ready')
    expect(before.canDisable).toBe(false)
    expect(before.error).toBeUndefined()

    configReadable = false
    await controller.enableFromGesture()
    expect(getConfig).toHaveBeenCalledTimes(2)
    expect(controller.getSnapshot()).toMatchObject({ state: 'failed', canDisable: false, error: 'push.error.generic' })
    expect(calls).toEqual([])
    expect(enroll).toHaveBeenCalledTimes(1)
    expect(subscription.unsubscribe).not.toHaveBeenCalled()

    configReadable = true
    controller.refresh()
    await vi.waitFor(() => expect(recoveredStates).toContain(controller.getSnapshot().state))
    const recovered = controller.getSnapshot()
    expect(recovered.canDisable).toBe(committed)
    expect(recovered.error).toBeUndefined()
    expect(calls).toEqual([])
    if (committed) {
      await controller.disable()
      expect(calls).toEqual([{ installationId: workerId }])
      expect((await service.config(workerOwner, workerId)).status).toBe('disabled')
    }
    expect(enroll).toHaveBeenCalledTimes(1)
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
  } finally { controller.stop(); await service.close() }
})

it('keeps acknowledged consent disableable even if the config readback is unavailable', async () => {
  const device = workerEnvironment('AQID')
  const acknowledgement = enrollment(9)
  const getConfig = vi.fn().mockResolvedValueOnce({ ...config, installationId: workerId }).mockRejectedValue(Error('read unavailable'))
  const { controller, api } = setup({ ...device.environment, pushManager: undefined }, {
    getConfig,
    enroll: async () => ({ ...acknowledgement, registration: { ...acknowledgement.registration, installationId: workerId } }),
  })
  controller.start()
  await state(controller, 'ready')
  await controller.enableFromGesture()
  expect(controller.getSnapshot()).toMatchObject({ state: 'failed', canDisable: true })
  await controller.disable()
  expect(api.disable).toHaveBeenCalledExactlyOnceWith({ installationId: workerId })
  expect(controller.getSnapshot().canDisable).toBe(false)
  controller.stop()
})

it('does not enroll when permission is withdrawn before subscription settles', async () => {
  const device = workerEnvironment('AQID')
  const subscription = device.makeSubscription()
  const pending = deferred<typeof subscription>()
  device.manager.subscribe.mockImplementation(() => pending.promise)
  const { api } = setup()
  const controller = createMobilePushController(api, device.environment)
  controller.start()
  await state(controller, 'ready')
  const enabling = controller.enableFromGesture()
  expect(device.manager.subscribe).toHaveBeenCalledTimes(1)
  device.setPermission('denied')
  pending.resolve(subscription)
  await enabling
  expect(controller.getSnapshot()).toMatchObject({ state: 'denied', canDisable: false })
  expect(api.enroll).not.toHaveBeenCalled()
  expect(subscription.unsubscribe).not.toHaveBeenCalled()
  controller.stop()
})

it('ignores an older Host read that settles after a newer explicit Disable', async () => {
  const device = workerEnvironment('AQID')
  const local = device.makeSubscription()
  device.setLocal(local)
  const { endpoint, keys: { p256dh, auth } } = local.toJSON()
  const subscriptionFingerprint = createHash('sha256').update(JSON.stringify([endpoint, p256dh, auth])).digest('hex')
  const enabled = { ...config, installationId: workerId, status: 'enabled' as const, subscriptionFingerprint }
  const obsolete = deferred<PushConfig>()
  const getConfig = vi.fn().mockResolvedValueOnce(enabled).mockImplementationOnce(() => obsolete.promise).mockResolvedValue({ ...config, installationId: workerId })
  const { controller, api } = setup({ ...device.environment, pushManager: undefined }, { getConfig })
  controller.start()
  await state(controller, 'enabled')
  controller.refresh()
  expect(getConfig).toHaveBeenCalledTimes(2)
  await controller.disable()
  obsolete.resolve(enabled)
  await flush()
  expect(controller.getSnapshot()).toMatchObject({ state: 'disabled', canDisable: false })
  expect(api.disable).toHaveBeenCalledTimes(1)
  expect(local.unsubscribe).not.toHaveBeenCalled()
  controller.stop()
})

it('ignores a successful enrollment response after disposal without compensating Disable', async () => {
  const device = workerEnvironment('AQID')
  const ack = deferred<PushEnrollmentResult>()
  const enroll = vi.fn(() => ack.promise)
  const { controller, api } = setup({ ...device.environment, pushManager: undefined }, { enroll })
  controller.start()
  await state(controller, 'ready')
  const enabling = controller.enableFromGesture()
  await vi.waitFor(() => expect(enroll).toHaveBeenCalledTimes(1))
  controller.stop()
  ack.resolve(enrollment(9))
  await enabling
  const subscription = await device.manager.getSubscription()
  expect(subscription?.unsubscribe).not.toHaveBeenCalled()
  expect(api.disable).not.toHaveBeenCalled()
})

it('missing or rotated subscription offers Repair and preserves Disable', async () => {
  const keys = registryKeys()
  const service = new PushRegistry(new MemoryPushStore(), () => keys)
  await service.initialize()
  const device = workerEnvironment(keys.publicKey)
  const original = device.makeSubscription()
  device.setLocal(original)
  const calls: Array<{ installationId: string; ifGeneration?: number }> = []
  const enroll = vi.fn((value: PushEnrollment) => service.upsert(workerOwner, value))
  const controller = createMobilePushController(registryApi(service, workerOwner, calls, enroll), device.environment)
  try {
    controller.start()
    await state(controller, 'ready')
    await controller.enableFromGesture()
    await state(controller, 'enabled')
    device.setLocal(null)
    controller.refresh()
    expect(await state(controller, 'repair')).toMatchObject({ canDisable: true })
    expect(device.manager.subscribe).not.toHaveBeenCalled()
    expect(enroll).toHaveBeenCalledTimes(1)

    const rotated = device.makeSubscription('p256dh-b')
    device.setLocal(rotated)
    controller.refresh()
    await vi.waitFor(() => expect(device.manager.getSubscription).toHaveBeenCalledTimes(4))
    expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true })
    await controller.enableFromGesture()
    await state(controller, 'enabled')
    expect(service.snapshot().registrations[0]?.subscription).toEqual(rotated.toJSON())
    expect(enroll).toHaveBeenCalledTimes(2)

    device.setPermission('denied')
    controller.refresh()
    expect(await state(controller, 'denied')).toMatchObject({ canDisable: true })
    await controller.enableFromGesture()
    expect(enroll).toHaveBeenCalledTimes(2)
    await controller.disable()
    expect((await service.config(workerOwner, workerId)).status).toBe('disabled')
    expect(controller.getSnapshot().canDisable).toBe(false)
    expect(rotated.unsubscribe).not.toHaveBeenCalled()
    expect(original.unsubscribe).not.toHaveBeenCalled()
  } finally { controller.stop(); await service.close() }
})

it('keeps Disable reachable on a suspended FCM row and reads it as disabled after consent is withdrawn', async () => {
  const keys = registryKeys()
  const service = new PushRegistry(new MemoryPushStore(), () => keys)
  await service.initialize()
  const device = workerEnvironment(keys.publicKey)
  const controller = createMobilePushController(registryApi(service, workerOwner, []), device.environment)
  try {
    const initial = await service.config(workerOwner, workerId)
    const key = { ...workerOwner, installationId: workerId }
    const local = device.makeSubscription()
    device.setLocal(local)
    const enrolled = await service.upsert(workerOwner, { installationId: workerId, keyFingerprint: initial.keyFingerprint!,
      ownerGeneration: initial.ownerGeneration, registrationGeneration: initial.registrationGeneration, locale: 'en', preferences, subscription: local.toJSON() })
    await service.settleRecipient(key, enrolled.registration.generation, 'suspended')
    expect((await service.config(workerOwner, workerId)).status).toBe('suspended')
    await service.disable(key)
    expect((await service.config(workerOwner, workerId)).status).toBe('disabled')
    const latest = await service.config(workerOwner, workerId)
    const again = await service.upsert(workerOwner, { installationId: workerId, keyFingerprint: latest.keyFingerprint!,
      ownerGeneration: latest.ownerGeneration, registrationGeneration: latest.registrationGeneration, locale: 'en', preferences, subscription: local.toJSON() })
    await service.settleRecipient(key, again.registration.generation, 'suspended')
    controller.start()
    expect(await state(controller, 'suspended')).toMatchObject({ canDisable: true })
    await controller.disable()
    await state(controller, 'disabled')
    expect(controller.getSnapshot().canDisable).toBe(false)
    expect(local.unsubscribe).not.toHaveBeenCalled()
  } finally { controller.stop(); await service.close() }
})

it('never replaces a conflicting worker application key', async () => {
  const device = workerEnvironment('AQID')
  const foreign = device.makeSubscription('p256dh-foreign', 'BAUG')
  device.setLocal(foreign)
  const enabled = { ...config, status: 'enabled' as const, subscriptionFingerprint: '00'.repeat(32) }
  const { controller, api } = setup({ ...device.environment, pushManager: undefined }, { getConfig: async () => enabled })
  controller.start()
  expect(await state(controller, 'repair')).toMatchObject({ canDisable: true, error: 'push.error.subscriptionConflict' })
  await controller.enableFromGesture()
  expect(device.manager.subscribe).not.toHaveBeenCalled()
  expect(foreign.unsubscribe).not.toHaveBeenCalled()
  expect(api.enroll).not.toHaveBeenCalled()
  controller.stop()
})

it.each(['stale_generation', 'push_provider_unsupported'] as const)('does not replay worker enrollment on %s', async code => {
  const device = workerEnvironment('AQID')
  const getConfig = vi.fn(async () => ({ ...config, installationId: workerId }))
  const enroll = vi.fn(async () => { throw Object.assign(Error('private detail'), { code }) })
  const { controller, api } = setup({ ...device.environment, pushManager: undefined }, { getConfig, enroll })
  controller.start()
  await state(controller, 'ready')
  await controller.enableFromGesture()
  expect(getConfig).toHaveBeenCalledTimes(2)
  expect(enroll).toHaveBeenCalledTimes(1)
  const local = await device.manager.getSubscription()
  expect(local?.unsubscribe).not.toHaveBeenCalled()
  expect(api.disable).not.toHaveBeenCalled()
  if (code === 'push_provider_unsupported') {
    const rejected = controller.getSnapshot()
    expect(rejected.error).toBe('push.error.unsupportedProvider')
    controller.refresh()
    await vi.waitFor(() => expect(controller.getSnapshot()).not.toBe(rejected))
    expect(controller.getSnapshot().error).toBe('push.error.unsupportedProvider')
    await controller.enableFromGesture()
    expect(enroll).toHaveBeenCalledTimes(1)
    device.setLocal(null)
    controller.refresh()
    await state(controller, 'ready')
  }
  controller.stop()
})

  it('renders Chrome preparation, permission guidance and Repair separately from Enable and Disable', () => {
  const visit = (value: unknown): Array<{ type: unknown; props?: Record<string, unknown> }> => {
    if (Array.isArray(value)) return value.flatMap(visit)
    if (typeof value !== 'object' || value === null || !('type' in value)) return []
    const element = value as { type: unknown; props?: Record<string, unknown> }
    return [element, ...visit(element.props?.children)]
  }
  const cases = [
    [{ state: 'prepare' }, ['Prepare browser']],
    [{ state: 'preparing' }, ['Preparing browser…']],
    [{ state: 'ready' }, ['Enable']],
    [{ state: 'repair', canDisable: true }, ['Repair', 'Disable']],
    [{ state: 'repair', canDisable: true, error: 'push.error.subscriptionConflict' }, ['Disable']],
    [{ state: 'denied', canDisable: true }, ['Disable']],
    [{ state: 'failed', canDisable: false }, ['Refresh settings']],
  ] as const
  for (const [current, expected] of cases) {
    const prepare = vi.fn(async () => undefined)
    const enableFromGesture = vi.fn(async () => undefined)
    const controller = { ...setup().controller, getSnapshot: () => ({ ...current, channel: 'worker' as const }), prepare, enableFromGesture }
    const row = MobilePushSettings({ controller, locale: 'en' })
    const elements = visit(row)
    expect(elements.map(element => element.props?.children)).not.toContain(MOBILE_PUSH_SETTINGS_COPY.en.install)
    const actions = elements.filter(element => element.type === 'button')
    expect(actions.map(button => button.props?.children)).toEqual(expected)
    for (const action of actions) if (action.props?.children !== 'Disable' && !action.props?.disabled) (action.props?.onClick as () => void)()
    expect(prepare).toHaveBeenCalledTimes(current.state === 'prepare' ? 1 : 0)
    expect(enableFromGesture).toHaveBeenCalledTimes(expected.includes('Enable' as never) || expected.includes('Repair' as never) ? 1 : 0)
  }
})

describe('a subscription FCM retired (404/410)', () => {
  it('offers Repair instead of Enabled when Chrome still holds a subscription FCM retired', async () => {
    const keys = registryKeys()
    const service = new PushRegistry(new MemoryPushStore(), () => keys)
    await service.initialize()
    const device = workerEnvironment(keys.publicKey)
    const held = device.makeSubscription()
    device.setLocal(held)
    const controller = createMobilePushController(registryApi(service, workerOwner, []), device.environment)
    try {
      controller.start()
      await state(controller, 'ready')
      await controller.enableFromGesture()
      await state(controller, 'enabled')
      const before = await service.config(workerOwner, workerId)
      const generation = service.snapshot().registrations.find(row => row.installationId === workerId)!.generation
      await service.settleRecipient({ ...workerOwner, installationId: workerId }, generation, 'gone')
      // Both halves: the record the Host keeps, and the list the page's config read carries.
      expect(service.retiredSubscriptions()).toMatchObject([{ ...workerOwner, installationId: workerId, fingerprint: before.subscriptionFingerprint }])
      expect(await service.config(workerOwner, workerId)).toMatchObject({ status: 'disabled', retiredSubscriptionFingerprints: [before.subscriptionFingerprint] })
      controller.refresh()
      expect(await state(controller, 'repair')).toMatchObject({ error: 'push.error.subscriptionRetired', canDisable: false })
      // Enable reused the subscription Chrome already held; nothing subscribed.
      expect(device.manager.subscribe).not.toHaveBeenCalled()
      expect(device.unsubscribed).toEqual([])
    } finally { controller.stop(); await service.close() }
  })

  it('a row whose removal failed to commit still offers Repair, not Enabled', async () => {
    const keys = registryKeys()
    // The Host writes the retired record before removing the row. When that removal's save throws, the
    // record and the enabled row survive together, and config lists one fingerprint in both lists.
    const backing = new MemoryPushStore()
    let failNextSave = false
    const store = { load: () => backing.load(), loadRetired: () => backing.loadRetired(), saveRetired: (rows: Parameters<MemoryPushStore['saveRetired']>[0]) => backing.saveRetired(rows),
      async save(snapshot: Parameters<MemoryPushStore['save']>[0]) { if (failNextSave) { failNextSave = false; throw new Error('disk full') } await backing.save(snapshot) } }
    const service = new PushRegistry(store, () => keys)
    await service.initialize()
    const device = workerEnvironment(keys.publicKey)
    const held = device.makeSubscription()
    device.setLocal(held)
    const controller = createMobilePushController(registryApi(service, workerOwner, []), device.environment)
    try {
      controller.start()
      await state(controller, 'ready')
      await controller.enableFromGesture()
      await state(controller, 'enabled')
      const before = await service.config(workerOwner, workerId)
      const generation = service.snapshot().registrations.find(row => row.installationId === workerId)!.generation
      failNextSave = true
      await expect(service.settleRecipient({ ...workerOwner, installationId: workerId }, generation, 'gone')).rejects.toThrow('disk full')
      // The split the page reads: an enabled row and a retired record for the same subscription.
      expect(await service.config(workerOwner, workerId)).toMatchObject({ status: 'enabled',
        subscriptionFingerprint: before.subscriptionFingerprint, retiredSubscriptionFingerprints: [before.subscriptionFingerprint] })
      controller.refresh()
      // FCM already killed this subscription: the listed fingerprint outranks the Enabled match.
      expect(await state(controller, 'repair')).toMatchObject({ error: 'push.error.subscriptionRetired' })
      expect(device.manager.subscribe).not.toHaveBeenCalled()
      expect(device.unsubscribed).toEqual([])
    } finally { controller.stop(); await service.close() }
  })

  it('a split-state Repair removes the subscription and offers Enable, not a second Repair', async () => {
    const keys = registryKeys()
    // The same write-ahead split as above: the record is saved, the row removal's save throws, so the
    // Host keeps an enabled row beside the retired record for the one fingerprint.
    const backing = new MemoryPushStore()
    let failNextSave = false
    const store = { load: () => backing.load(), loadRetired: () => backing.loadRetired(), saveRetired: (rows: Parameters<MemoryPushStore['saveRetired']>[0]) => backing.saveRetired(rows),
      async save(snapshot: Parameters<MemoryPushStore['save']>[0]) { if (failNextSave) { failNextSave = false; throw new Error('disk full') } await backing.save(snapshot) } }
    const service = new PushRegistry(store, () => keys)
    await service.initialize()
    const device = workerEnvironment(keys.publicKey)
    const held = device.makeSubscription()
    device.setLocal(held)
    const enroll = vi.fn((value: PushEnrollment) => service.upsert(workerOwner, value))
    const controller = createMobilePushController(registryApi(service, workerOwner, [], enroll), device.environment)
    try {
      controller.start()
      await state(controller, 'ready')
      await controller.enableFromGesture()
      await state(controller, 'enabled')
      const before = await service.config(workerOwner, workerId)
      const generation = service.snapshot().registrations.find(row => row.installationId === workerId)!.generation
      failNextSave = true
      await expect(service.settleRecipient({ ...workerOwner, installationId: workerId }, generation, 'gone')).rejects.toThrow('disk full')
      controller.refresh()
      expect(await state(controller, 'repair')).toMatchObject({ error: 'push.error.subscriptionRetired', canDisable: true })
      // First gesture: remove only the rejected subscription. Nothing is left to repair afterwards, so
      // the advertised next action is Enable even though the surviving row still allows Disable.
      await controller.enableFromGesture()
      expect(device.unsubscribed).toEqual([held])
      expect(device.manager.subscribe).not.toHaveBeenCalled()
      expect(await state(controller, 'ready')).toMatchObject({ error: 'push.repair.subscriptionRemoved', canDisable: true })
      // The removal tap never enrolls: the one call recorded so far is the setup Enable above.
      expect(enroll).toHaveBeenCalledTimes(1)
      // An ordinary refresh before the second click (focus, visibilitychange, reconnect are wired to
      // controller.refresh()) carries no removed hint. The Host read still shows the split — the row's
      // own fingerprint is itself listed as retired — so Enable must stay the advertised action.
      const afterRemoval = controller.getSnapshot()
      controller.refresh()
      await vi.waitFor(() => expect(controller.getSnapshot()).not.toBe(afterRemoval))
      const refreshed = controller.getSnapshot()
      expect(refreshed.state).toBe('ready')
      expect(refreshed.canDisable).toBe(true)
      expect(refreshed.error).toBeUndefined()
      expect(device.manager.subscribe).not.toHaveBeenCalled()
      expect(enroll).toHaveBeenCalledTimes(1)
      // Second gesture: the ordinary fresh-click subscribe, enrolled under its own endpoint.
      await controller.enableFromGesture()
      await state(controller, 'enabled')
      expect(device.manager.subscribe).toHaveBeenCalledTimes(1)
      expect(enroll).toHaveBeenCalledTimes(2)
      const fresh = await device.manager.getSubscription()
      expect(fresh?.endpoint).not.toBe(held.endpoint)
      expect(enroll.mock.calls[1]?.[0].subscription).toEqual(fresh?.toJSON())
      expect(device.unsubscribed).toEqual([held])
      // Host half: the committed replacement enrollment cleared the record and re-points the row.
      expect(service.retiredSubscriptions()).toEqual([])
      const after = await service.config(workerOwner, workerId)
      expect(after).toMatchObject({ status: 'enabled' })
      expect(after.subscriptionFingerprint).not.toBe(before.subscriptionFingerprint)
      expect(after).not.toHaveProperty('retiredSubscriptionFingerprints')
    } finally { controller.stop(); await service.close() }
  })

  it('never unsubscribes or subscribes outside the Enable or Repair gesture', async () => {
    const { service, device, held } = await retiredFixture()
    const controller = createMobilePushController(registryApi(service, workerOwner, []), device.environment)
    try {
      controller.start()
      expect(await state(controller, 'repair')).toMatchObject({ error: 'push.error.subscriptionRetired', canDisable: false })
      controller.refresh()
      expect(await state(controller, 'repair')).toMatchObject({ error: 'push.error.subscriptionRetired' })
      await controller.disable()
      await controller.sendTest()
      controller.stop()
      controller.start()
      expect(await state(controller, 'repair')).toMatchObject({ error: 'push.error.subscriptionRetired' })
      expect(device.manager.subscribe).not.toHaveBeenCalled()
      expect(device.unsubscribed).toEqual([])
      expect(await device.manager.getSubscription()).toBe(held)
      expect(service.retiredSubscriptions()).toHaveLength(1)
    } finally { controller.stop(); await service.close() }
  })

  it('Repair only removes the rejected subscription, then offers Enable on a fresh click', async () => {
    const { service, device, held } = await retiredFixture()
    const enroll = vi.fn((value: PushEnrollment) => service.upsert(workerOwner, value))
    const controller = createMobilePushController(registryApi(service, workerOwner, [], enroll), device.environment)
    try {
      controller.start()
      await state(controller, 'repair')
      // Repair: a fresh read, then only the rejected subscription is removed. It never subscribes or enrolls.
      await controller.enableFromGesture()
      expect(await state(controller, 'ready')).toMatchObject({ error: 'push.repair.subscriptionRemoved', canDisable: false })
      expect(device.unsubscribed).toEqual([held])
      expect(device.manager.subscribe).not.toHaveBeenCalled()
      expect(enroll).not.toHaveBeenCalled()
      // Enable is the ordinary fresh-click subscribe: a new subscription, enrolled under its own endpoint.
      await controller.enableFromGesture()
      await state(controller, 'enabled')
      expect(controller.getSnapshot()).toMatchObject({ canDisable: true })
      expect(controller.getSnapshot().error).toBeUndefined()
      expect(device.manager.subscribe).toHaveBeenCalledTimes(1)
      const fresh = await device.manager.getSubscription()
      expect(fresh?.endpoint).not.toBe(held.endpoint)
      expect(enroll).toHaveBeenCalledTimes(1)
      expect(enroll.mock.calls[0]?.[0].subscription).toEqual(fresh?.toJSON())
      // Host half: the successful enroll cleared the record.
      expect(service.retiredSubscriptions()).toEqual([])
      expect(await service.config(workerOwner, workerId)).not.toHaveProperty('retiredSubscriptionFingerprints')
      expect(device.unsubscribed).toEqual([held])
    } finally { controller.stop(); await service.close() }
  })

  it('Repair re-reads first and removes nothing when another tab already repaired', async () => {
    const { service, device, held } = await retiredFixture()
    // Tab A's Enable is held after subscribe() and before its enroll commits: the Host still lists the
    // retired record while Chrome's registration already holds A's new subscription. This is the window
    // in which a stale unsubscribe() would remove another tab's fresh subscription.
    const entered = deferred<void>()
    const release = deferred<void>()
    const api = retiredAwareApi(service)
    api.enroll.mockImplementation(async (value: PushEnrollment) => { entered.resolve(); await release.promise; return service.upsert(workerOwner, value) })
    const controllerA = createMobilePushController(api, device.environment)
    const controllerB = createMobilePushController(api, device.environment)
    try {
      controllerA.start()
      await state(controllerA, 'repair')
      controllerB.start()
      await state(controllerB, 'repair')
      // Tab A repairs, then starts Enable.
      await controllerA.enableFromGesture()
      await state(controllerA, 'ready')
      const enabling = controllerA.enableFromGesture()
      await entered.promise
      const fresh = await device.manager.getSubscription()
      expect(fresh).not.toBeNull()
      // Tab B never reconciled, so its page still shows Repair for a record the Host still lists.
      await controllerB.enableFromGesture()
      await state(controllerB, 'ready')
      expect(controllerB.getSnapshot().error).toBeUndefined()
      // B re-read Chrome first, saw A's fresh subscription and removed nothing.
      expect(device.unsubscribed).toEqual([held])
      expect(fresh?.unsubscribe).not.toHaveBeenCalled()
      expect(await device.manager.getSubscription()).toBe(fresh)
      expect(api.enroll).toHaveBeenCalledTimes(1)
      release.resolve()
      await enabling
      await state(controllerA, 'enabled')

      // The other reason to remove nothing: the Host no longer lists the subscription. A page that
      // loaded before the Host cleared the record still shows Repair, and must not act on its stale list.
      const stale = device.makeSubscription('p256dh-stale')
      device.setLocal(stale)
      expect(api.enroll).toHaveBeenCalledTimes(1)
      await retireHeld(service, stale)
      const controllerC = createMobilePushController(api, device.environment)
      try {
        controllerC.start()
        await state(controllerC, 'repair')
        const guards = await service.config(workerOwner, workerId)
        const other = device.makeSubscription('p256dh-other')
        await service.upsert(workerOwner, { installationId: workerId, keyFingerprint: guards.keyFingerprint!, ownerGeneration: guards.ownerGeneration,
          registrationGeneration: guards.registrationGeneration, locale: 'en', preferences, subscription: other.toJSON() })
        expect(service.retiredSubscriptions()).toEqual([])
        await controllerC.enableFromGesture()
        await vi.waitFor(() => expect(controllerC.getSnapshot().state).not.toBe('pending'))
        expect(await device.manager.getSubscription()).toBe(stale)
        expect(device.unsubscribed).toEqual([held])
        expect(stale.unsubscribe).not.toHaveBeenCalled()
      } finally { controllerC.stop() }
    } finally { release.resolve(); controllerA.stop(); controllerB.stop(); await service.close() }
  })

  it('a stale Enable from another tab is refused as stale and reads back Enabled', async () => {
    const keys = registryKeys()
    const service = new PushRegistry(new MemoryPushStore(), () => keys)
    await service.initialize()
    const device = workerEnvironment(keys.publicKey)
    const held = device.makeSubscription()
    device.setLocal(held)
    const refusals: string[] = []
    const api = retiredAwareApi(service, refusals)
    const controllerA = createMobilePushController(api, device.environment)
    const controllerB = createMobilePushController(api, device.environment)
    try {
      // Tab B loaded before the retirement: its page shows a plain Enable for Chrome's subscription.
      controllerB.start()
      await state(controllerB, 'ready')
      await retireHeld(service, held)
      // Tab A loaded after it and offers Repair.
      controllerA.start()
      await state(controllerA, 'repair')
      await controllerA.enableFromGesture()
      await state(controllerA, 'ready')
      await controllerA.enableFromGesture()
      await state(controllerA, 'enabled')
      const fresh = await device.manager.getSubscription()
      // B never reconciled, so its prepared subscription is still the retired object (client.ts `existing`).
      await controllerB.enableFromGesture()
      await state(controllerB, 'enabled')
      expect(controllerB.getSnapshot().error).toBeUndefined()
      expect(refusals).toEqual(['stale_generation'])
      expect(device.unsubscribed).toEqual([held])
      expect(fresh?.unsubscribe).not.toHaveBeenCalled()
      expect(service.retiredSubscriptions()).toEqual([])
    } finally { controllerA.stop(); controllerB.stop(); await service.close() }
  })

  it("a stale Enable after another tab's Repair alone is refused as retired and reads back ready", async () => {
    const keys = registryKeys()
    const service = new PushRegistry(new MemoryPushStore(), () => keys)
    await service.initialize()
    const device = workerEnvironment(keys.publicKey)
    const held = device.makeSubscription()
    device.setLocal(held)
    const refusals: string[] = []
    const api = retiredAwareApi(service, refusals)
    const controllerA = createMobilePushController(api, device.environment)
    const controllerB = createMobilePushController(api, device.environment)
    try {
      // Tab B loaded before the retirement and shows a plain Enable.
      controllerB.start()
      await state(controllerB, 'ready')
      await retireHeld(service, held)
      controllerA.start()
      await state(controllerA, 'repair')
      // Tab A repaired but has not enabled: the Host still lists the subscription, and Chrome no longer holds it.
      await controllerA.enableFromGesture()
      await state(controllerA, 'ready')
      expect(device.unsubscribed).toEqual([held])
      // B's stale Enable presents the retired object it captured. The Host refuses it as retired, but Chrome holds
      // nothing left to remove, so B's read-back drops the hint and shows Enable: never a Repair it cannot use,
      // never the generic error.
      await controllerB.enableFromGesture()
      const ready = await state(controllerB, 'ready')
      expect(ready.error).toBeUndefined()
      expect(ready.canDisable).toBe(false)
      expect(refusals).toEqual(['push_subscription_retired'])
      expect(device.unsubscribed).toEqual([held])
      expect(await device.manager.getSubscription()).toBeNull()
      expect(service.snapshot().registrations).toEqual([])

      // B's next tap is the ordinary fresh-click subscribe: a new subscription, enrolled under its own endpoint.
      expect(device.manager.subscribe).not.toHaveBeenCalled()
      await controllerB.enableFromGesture()
      await state(controllerB, 'enabled')
      expect(device.manager.subscribe).toHaveBeenCalledTimes(1)
      const fresh = await device.manager.getSubscription()
      expect(fresh?.endpoint).not.toBe(held.endpoint)
      expect(api.enroll).toHaveBeenLastCalledWith(expect.objectContaining({ subscription: fresh?.toJSON() }))
      expect(refusals).toEqual(['push_subscription_retired'])
      // Host half: the successful enroll cleared the record.
      expect(service.retiredSubscriptions()).toEqual([])
      expect(device.unsubscribed).toEqual([held])
    } finally { controllerA.stop(); controllerB.stop(); await service.close() }
  })

  it('shows a terminal state and no further Repair when the subscription cannot be removed', async () => {
    const { service, device, held } = await retiredFixture()
    // Chrome reports the removal failed and keeps holding the subscription.
    held.unsubscribe.mockImplementation(async () => false)
    const enroll = vi.fn((value: PushEnrollment) => service.upsert(workerOwner, value))
    const controller = createMobilePushController(registryApi(service, workerOwner, [], enroll), device.environment)
    try {
      controller.start()
      await state(controller, 'repair')
      await controller.enableFromGesture()
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'repair', error: 'push.error.subscriptionStuck', canDisable: false }))
      expect(held.unsubscribe).toHaveBeenCalledTimes(1)
      // Terminal: a further Repair call does nothing, and unsubscribe is never called again.
      const stuck = controller.getSnapshot()
      await controller.enableFromGesture()
      expect(controller.getSnapshot()).toBe(stuck)
      expect(held.unsubscribe).toHaveBeenCalledTimes(1)
      expect(enroll).not.toHaveBeenCalled()
      expect(device.manager.subscribe).not.toHaveBeenCalled()
      expect(await device.manager.getSubscription()).toBe(held)
      expect(service.retiredSubscriptions()).toHaveLength(1)
    } finally { controller.stop(); await service.close() }
  })

  it('a refused Enable lands on Repair without unsubscribing', async () => {
    const keys = registryKeys()
    const service = new PushRegistry(new MemoryPushStore(), () => keys)
    await service.initialize()
    const device = workerEnvironment(keys.publicKey)
    const held = device.makeSubscription()
    device.setLocal(held)
    const refusals: string[] = []
    const controller = createMobilePushController(retiredAwareApi(service, refusals), device.environment)
    try {
      controller.start()
      // The page's config predates the retirement, so it still shows a plain Enable.
      await state(controller, 'ready')
      await retireHeld(service, held)
      await controller.enableFromGesture()
      expect(await state(controller, 'repair')).toMatchObject({ error: 'push.error.subscriptionRetired', canDisable: false })
      expect(refusals).toEqual(['push_subscription_retired'])
      expect(device.unsubscribed).toEqual([])
      expect(service.snapshot().registrations).toEqual([])
    } finally { controller.stop(); await service.close() }
  })

  it('never downgrades an explicit retired refusal to the generic error', async () => {
    const keys = registryKeys()
    const service = new PushRegistry(new MemoryPushStore(), () => keys)
    await service.initialize()
    const device = workerEnvironment(keys.publicKey)
    const held = device.makeSubscription()
    device.setLocal(held)
    const controller = createMobilePushController(retiredAwareApi(service), device.environment)
    try {
      controller.start()
      await state(controller, 'ready')
      await retireHeld(service, held)
      const seen: MobilePushSnapshot[] = []
      controller.subscribe(() => seen.push(controller.getSnapshot()))
      await controller.enableFromGesture()
      await state(controller, 'repair')
      expect(seen.some(snapshot => snapshot.error === 'push.error.generic')).toBe(false)
      expect(controller.getSnapshot()).toMatchObject({ state: 'repair', error: 'push.error.subscriptionRetired' })
    } finally { controller.stop(); await service.close() }
  })

  it('drops the retired hint when the fresh read no longer lists the subscription', async () => {
    const keys = registryKeys()
    const service = new PushRegistry(new MemoryPushStore(), () => keys)
    await service.initialize()
    const device = workerEnvironment(keys.publicKey)
    const held = device.makeSubscription()
    device.setLocal(held)
    const controller = createMobilePushController(retiredAwareApi(service), device.environment)
    try {
      controller.start()
      await state(controller, 'ready')
      await retireHeld(service, held)
      // Another tab repaired meanwhile, and Chrome now holds a different subscription the Host does not list.
      const replacement = device.makeSubscription('p256dh-b')
      device.setLocal(replacement)
      await controller.enableFromGesture()
      const snapshot = await state(controller, 'ready')
      expect(snapshot.error).toBeUndefined()
      expect(device.unsubscribed).toEqual([])
      expect(await device.manager.getSubscription()).toBe(replacement)
    } finally { controller.stop(); await service.close() }
  })

  it('shows the retired state again after a restart', async () => {
    const keys = registryKeys()
    const store = new MemoryPushStore()
    const first = new PushRegistry(store, () => keys)
    await first.initialize()
    const device = workerEnvironment(keys.publicKey)
    const held = device.makeSubscription()
    device.setLocal(held)
    const before = await retireHeld(first, held)
    await first.close()
    // The Host restarts and reloads the record; the reloaded page offers Repair again.
    const service = new PushRegistry(store, () => keys)
    await service.initialize()
    const controller = createMobilePushController(registryApi(service, workerOwner, []), device.environment)
    try {
      controller.start()
      expect(await state(controller, 'repair')).toMatchObject({ error: 'push.error.subscriptionRetired', canDisable: false })
      expect(await service.config(workerOwner, workerId)).toMatchObject({ retiredSubscriptionFingerprints: [before.subscriptionFingerprint] })
      expect(device.unsubscribed).toEqual([])
    } finally { controller.stop(); await service.close() }
  })

  it('refresh() picks up an external fix from the terminal state', async () => {
    const { service, device, held } = await retiredFixture()
    held.unsubscribe.mockImplementation(async () => false)
    const controller = createMobilePushController(registryApi(service, workerOwner, []), device.environment)
    try {
      controller.start()
      await state(controller, 'repair')
      await controller.enableFromGesture()
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'repair', error: 'push.error.subscriptionStuck' }))
      // Chrome dropped the subscription meanwhile (its site permission was changed): the next read offers Enable.
      device.setLocal(null)
      controller.refresh()
      const snapshot = await state(controller, 'ready')
      expect(snapshot.error).toBeUndefined()
      expect(snapshot.canDisable).toBe(false)
      expect(device.unsubscribed).toEqual([])
    } finally { controller.stop(); await service.close() }
  })

  it('stop during the Repair tap never subscribes or enrolls', async () => {
    const { service, device, held } = await retiredFixture()
    const release = deferred<void>()
    const remove = held.unsubscribe.getMockImplementation()!
    held.unsubscribe.mockImplementation(async () => { await release.promise; return remove() })
    const enroll = vi.fn((value: PushEnrollment) => service.upsert(workerOwner, value))
    const controller = createMobilePushController(registryApi(service, workerOwner, [], enroll), device.environment)
    try {
      controller.start()
      await state(controller, 'repair')
      const repairing = controller.enableFromGesture()
      // The tap is held at the removal; the page is closed before it settles.
      await vi.waitFor(() => expect(held.unsubscribe).toHaveBeenCalledTimes(1))
      controller.stop()
      const stopped = controller.getSnapshot()
      const reads = device.manager.getSubscription.mock.calls.length
      release.resolve()
      await repairing
      expect(controller.getSnapshot()).toBe(stopped)
      // Nothing else happens after stop(): not even the re-read that would follow the removal.
      expect(device.manager.getSubscription).toHaveBeenCalledTimes(reads)
      expect(device.manager.subscribe).not.toHaveBeenCalled()
      expect(enroll).not.toHaveBeenCalled()
    } finally { release.resolve(); controller.stop(); await service.close() }
  })

  it('a failed fresh read in the Repair tap publishes the failed state and removes nothing', async () => {
    const { service, device } = await retiredFixture()
    const base = registryApi(service, workerOwner, [])
    let readable = true
    const getConfig = vi.fn(async (installationId: string) => {
      if (!readable) throw Error('read unavailable')
      return base.getConfig(installationId)
    })
    const enroll = vi.fn((value: PushEnrollment) => service.upsert(workerOwner, value))
    const controller = createMobilePushController({ ...base, getConfig, enroll }, device.environment)
    try {
      controller.start()
      await state(controller, 'repair')
      readable = false
      await controller.enableFromGesture()
      expect(controller.getSnapshot()).toMatchObject({ state: 'failed', canDisable: false, error: 'push.error.generic' })
      // One read before the tap, then the tap's own fresh read and the reconcile's read.
      expect(getConfig).toHaveBeenCalledTimes(3)
      expect(device.unsubscribed).toEqual([])
      expect(device.manager.subscribe).not.toHaveBeenCalled()
      expect(enroll).not.toHaveBeenCalled()
    } finally { controller.stop(); await service.close() }
  })

  it('renders Repair, the removed hint and the terminal state', () => {
    const visit = (value: unknown): Array<{ type: unknown; props?: Record<string, unknown> }> => {
      if (Array.isArray(value)) return value.flatMap(visit)
      if (typeof value !== 'object' || value === null || !('type' in value)) return []
      const element = value as { type: unknown; props?: Record<string, unknown> }
      return [element, ...visit(element.props?.children)]
    }
    const copy = MOBILE_PUSH_SETTINGS_COPY.en
    const cases = [
      [{ state: 'repair', canDisable: false, error: 'push.error.subscriptionRetired' }, ['Repair'], copy.retiredHint],
      [{ state: 'ready', canDisable: false, error: 'push.repair.subscriptionRemoved' }, ['Enable'], copy.removedHint],
      [{ state: 'repair', canDisable: false, error: 'push.error.subscriptionStuck' }, [], copy.stuckHint],
    ] as const
    for (const [current, expected, text] of cases) {
      const enableFromGesture = vi.fn(async () => undefined)
      const controller = { ...setup().controller, getSnapshot: () => ({ ...current, channel: 'worker' as const }), prepare: vi.fn(), enableFromGesture }
      const elements = visit(MobilePushSettings({ controller, locale: 'en', switchComponent: publicSwitchProbe }))
      // No Disable without Host consent, no category switches outside Enabled, and the hint replaces the description.
      const actions = elements.filter(element => element.type === 'button')
      expect(actions.map(button => button.props?.children)).toEqual(expected)
      expect(elements.find(element => element.props?.['aria-live'] === 'polite')?.props?.children).toBe(text)
      expect(elements.filter(element => element.type === publicSwitchProbe)).toHaveLength(0)
      for (const action of actions) (action.props?.onClick as () => void)()
      expect(enableFromGesture).toHaveBeenCalledTimes(expected.length)
    }
  })

  it('renders Enable and Disable after a split-state Repair removed the subscription', () => {
    const visit = (value: unknown): Array<{ type: unknown; props?: Record<string, unknown> }> => {
      if (Array.isArray(value)) return value.flatMap(visit)
      if (typeof value !== 'object' || value === null || !('type' in value)) return []
      const element = value as { type: unknown; props?: Record<string, unknown> }
      return [element, ...visit(element.props?.children)]
    }
    // The row survived the failed removal commit, so Disable stays offered beside the advertised Enable.
    const snapshot = { state: 'ready' as const, error: 'push.repair.subscriptionRemoved', canDisable: true, channel: 'worker' as const }
    const enableFromGesture = vi.fn(async () => undefined)
    const disable = vi.fn(async () => undefined)
    const controller = { ...setup().controller, getSnapshot: () => snapshot, prepare: vi.fn(), enableFromGesture, disable }
    const elements = visit(MobilePushSettings({ controller, locale: 'en', switchComponent: publicSwitchProbe }))
    const actions = elements.filter(element => element.type === 'button')
    expect(actions.map(button => button.props?.children)).toEqual(['Enable', 'Disable'])
    expect(elements.find(element => element.props?.['aria-live'] === 'polite')?.props?.children).toBe(MOBILE_PUSH_SETTINGS_COPY.en.removedHint)
    ;(actions[0]?.props?.onClick as () => void)()
    expect(enableFromGesture).toHaveBeenCalledTimes(1)
    expect(disable).not.toHaveBeenCalled()
  })

  it('leaves a Repair read that never answers at the adapter deadline, with nothing removed', async () => {
    const keys = registryKeys()
    const service = new PushRegistry(new MemoryPushStore(), () => keys)
    await service.initialize()
    const device = workerEnvironment(keys.publicKey)
    const held = device.makeSubscription()
    device.setLocal(held)
    const api = retiredAwareApi(service)
    // Only the Repair tap's own read goes through the real browser adapter, over a socket that never answers until
    // its request is aborted. Every other read is the real registry, so the adapter's own deadline is the only bound.
    let stallNext = false
    const request = vi.fn<MobilePushRequest>((_path, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')))
    }))
    const adapter = createMobilePushBrowserApi(request)
    const getConfig = vi.fn((installationId: string) => {
      if (!stallNext) return api.getConfig(installationId)
      stallNext = false
      return adapter.getConfig(installationId)
    })
    const controller = createMobilePushController({ ...api, getConfig }, device.environment)
    try {
      controller.start()
      await state(controller, 'ready')
      await retireHeld(service, held)
      controller.refresh()
      expect(await state(controller, 'repair')).toMatchObject({ error: 'push.error.subscriptionRetired' })
      stallNext = true
      vi.useFakeTimers()
      let tapping: Promise<void> = Promise.resolve()
      try {
        tapping = controller.enableFromGesture()
        await vi.advanceTimersByTimeAsync(14_999)
        // Still waiting on the tap's own read: the row shows it, and nothing has been removed.
        expect(controller.getSnapshot().state).toBe('pending')
        expect(device.unsubscribed).toEqual([])
        await vi.advanceTimersByTimeAsync(1)
        // Fifteen seconds: the adapter abandoned its request. Nothing was removed while it was pending.
        expect(request).toHaveBeenCalledTimes(1)
        expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
        expect(device.unsubscribed).toEqual([])
      } finally { vi.useRealTimers() }
      await tapping
      // The timed-out read is handled like any failed read: a read-back, which offers Repair again. The read-back
      // fingerprints the subscription through Web Crypto, real asynchronous work, so it completes on real timers.
      expect(controller.getSnapshot()).toMatchObject({ state: 'repair', error: 'push.error.subscriptionRetired', canDisable: false })
      expect(await device.manager.getSubscription()).toBe(held)
      expect(service.retiredSubscriptions()).toHaveLength(1)
    } finally { controller.stop(); await service.close() }
  })

  it('leaves a Repair read whose body never ends at the adapter deadline, with nothing removed', async () => {
    const keys = registryKeys()
    const service = new PushRegistry(new MemoryPushStore(), () => keys)
    await service.initialize()
    const device = workerEnvironment(keys.publicKey)
    const held = device.makeSubscription()
    device.setLocal(held)
    const api = retiredAwareApi(service)
    // The tap's read answers its headers at once and then stalls in the body. Only the adapter's own
    // deadline can end it, and it must end it before repairRetired is allowed to unsubscribe anything.
    let stallNext = false
    const request = vi.fn<MobilePushRequest>(async (_path, init) => new Response(new ReadableStream({
      start(controller) { init?.signal?.addEventListener('abort', () => controller.error(new DOMException('The operation was aborted.', 'AbortError'))) },
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const adapter = createMobilePushBrowserApi(request)
    const getConfig = vi.fn((installationId: string) => {
      if (!stallNext) return api.getConfig(installationId)
      stallNext = false
      return adapter.getConfig(installationId)
    })
    const controller = createMobilePushController({ ...api, getConfig }, device.environment)
    try {
      controller.start()
      await state(controller, 'ready')
      await retireHeld(service, held)
      controller.refresh()
      expect(await state(controller, 'repair')).toMatchObject({ error: 'push.error.subscriptionRetired' })
      stallNext = true
      vi.useFakeTimers()
      let tapping: Promise<void> = Promise.resolve()
      try {
        tapping = controller.enableFromGesture()
        await vi.advanceTimersByTimeAsync(14_999)
        expect(controller.getSnapshot().state).toBe('pending')
        expect(device.unsubscribed).toEqual([])
        await vi.advanceTimersByTimeAsync(1)
        // Fifteen seconds: headers arrived long ago, so only a deadline that covers the body ends this.
        expect(request).toHaveBeenCalledTimes(1)
        expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
        expect(device.unsubscribed).toEqual([])
        expect(device.manager.subscribe).not.toHaveBeenCalled()
      } finally { vi.useRealTimers() }
      await tapping
      // Same landing as a read that never answered: the tap ended in a read-back offering Repair again,
      // nothing removed. That read-back fingerprints through Web Crypto, real asynchronous work, so it
      // completes on real timers rather than at the 15 000 ms mark under fake ones.
      expect(controller.getSnapshot()).toMatchObject({ state: 'repair', error: 'push.error.subscriptionRetired', canDisable: false })
      expect(await device.manager.getSubscription()).toBe(held)
      expect(service.retiredSubscriptions()).toHaveLength(1)
      expect(device.unsubscribed).toEqual([])
    } finally { controller.stop(); await service.close() }
  })
})
/** Worker-channel settings rendered from a real controller, so the snapshot is the one the controller publishes. */
describe('worker category switches during a pending write', () => {
  type Node = { type: unknown; key?: string | null; props?: Record<string, unknown> }
  const visit = (value: unknown): Node[] => {
    if (Array.isArray(value)) return value.flatMap(visit)
    if (typeof value !== 'object' || value === null || !('type' in value)) return []
    const element = value as Node
    return [element, ...visit(element.props?.children)]
  }
  const render = (controller: ReturnType<typeof createMobilePushController>) => {
    const nodes = visit(MobilePushSettings({ controller, locale: 'en', switchComponent: publicSwitchProbe }))
    return {
      container: nodes.find(node => node.props?.className === 'dsh-mobile-push-categories'),
      labels: nodes.filter(node => node.type === 'label' && node.props?.className === 'dsh-mobile-push-category'),
      switches: nodes.filter(node => node.type === publicSwitchProbe),
    }
  }
  function enabledDevice() {
    const device = workerEnvironment('AQID')
    const local = device.makeSubscription()
    device.setLocal(local)
    const { endpoint, keys: { p256dh, auth } } = local.toJSON()
    const subscriptionFingerprint = createHash('sha256').update(JSON.stringify([endpoint, p256dh, auth])).digest('hex')
    return { device, enabled: { ...config, installationId: workerId, status: 'enabled' as const, subscriptionFingerprint } }
  }

  it('keeps the category container, labels and switches mounted while a preference write is pending', async () => {
    const { device, enabled } = enabledDevice()
    // The Host keeps the category the page turned off, so the reconciled snapshot differs from the optimistic write.
    const kept = { ...preferences }
    const write = deferred<void>()
    const getConfig = vi.fn().mockResolvedValueOnce(enabled).mockResolvedValue({ ...enabled, preferences: kept })
    const updatePreferences = vi.fn(() => write.promise)
    const { controller } = setup({ ...device.environment, pushManager: undefined }, { getConfig, updatePreferences })
    controller.start()
    await state(controller, 'enabled')
    const before = render(controller)
    expect(before.switches).toHaveLength(6)
    expect(before.labels.map(label => label.key)).toEqual(['question', 'plan', 'approval', 'response', 'goal', 'failure'])

    const first = (before.switches[1]?.props?.onChange as (next: boolean) => void)
    first(false)
    expect(controller.getSnapshot().state).toBe('pending')
    // The DOM-less fixture rebuilds React elements on every render, so element identity cannot
    // be compared and focus cannot be asserted; stable keys plus presence is what React reconciles on.
    const during = render(controller)
    expect(during.container).toBeDefined()
    expect(during.labels.map(label => label.key)).toEqual(before.labels.map(label => label.key))
    expect(during.switches).toHaveLength(6)
    expect(during.switches.map(node => node.props?.checked)).toEqual([true, false, true, true, true, true])

    // Behavioural pin: no second write while the first is pending (both the busy guard and the pending state reject it).
    ;(during.switches[2]?.props?.onChange as (next: boolean) => void)(false)
    await flush()
    expect(updatePreferences).toHaveBeenCalledTimes(1)

    write.resolve()
    await state(controller, 'enabled')
    const after = render(controller)
    expect(after.switches).toHaveLength(6)
    expect(after.switches.map(node => node.props?.checked)).toEqual([true, true, true, true, true, true])
    expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', preferences: kept })
    expect(controller.getSnapshot().preferencesPending).toBeUndefined()
    controller.stop()
  })

  it('keeps the optimistic category switches mounted when a test settles mid-write', async () => {
    const { device, enabled } = enabledDevice()
    // The Host keeps the category the page turned off, so the reconciled snapshot differs from the optimistic one.
    const kept = { ...preferences }
    const write = deferred<void>()
    const testReply = deferred<void>()
    const getConfig = vi.fn().mockResolvedValueOnce(enabled).mockResolvedValue({ ...enabled, preferences: kept })
    const updatePreferences = vi.fn(() => write.promise)
    const { controller } = setup({ ...device.environment, pushManager: undefined },
      { getConfig, updatePreferences, sendTest: vi.fn(() => testReply.promise) })
    controller.start()
    await state(controller, 'enabled')
    const testing = controller.sendTest()
    expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', testInFlight: true })

    const first = (render(controller).switches[1]?.props?.onChange as (next: boolean) => void)
    first(false)
    const during = render(controller)
    expect(during.container).toBeDefined()
    expect(during.switches.map(node => node.props?.checked)).toEqual([true, false, true, true, true, true])
    expect(controller.getSnapshot()).toMatchObject({ state: 'pending', preferencesPending: true, testInFlight: true })

    testReply.resolve()
    await testing
    const midWrite = render(controller)
    expect(midWrite.container).toBeDefined()
    expect(midWrite.switches).toHaveLength(6)
    expect(midWrite.switches.map(node => node.props?.checked)).toEqual([true, false, true, true, true, true])
    expect(controller.getSnapshot()).toMatchObject({ state: 'pending', preferencesPending: true, testInFlight: false })

    write.resolve()
    await state(controller, 'enabled')
    const after = render(controller)
    expect(after.switches.map(node => node.props?.checked)).toEqual([true, true, true, true, true, true])
    expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', preferences: kept })
    expect(controller.getSnapshot().preferencesPending).toBeUndefined()
    controller.stop()
  })

  it('withdraws the category switches while Prepare, Enable or Disable is pending', async () => {
    // Prepare
    {
      const device = workerEnvironment('AQID')
      const preparing = deferred<typeof device.manager>()
      const lookup = vi.fn(async () => undefined)
      const prepare = vi.fn(() => preparing.promise)
      const { controller } = setup({ ...device.environment, pushManager: undefined, worker: { lookup, prepare } as never },
        { getConfig: vi.fn(async () => ({ ...config, installationId: workerId })) })
      controller.start()
      await state(controller, 'prepare')
      void controller.prepare()
      expect(controller.getSnapshot().state).toBe('preparing')
      expect(controller.getSnapshot().preferences).toBeDefined()
      expect(render(controller).container).toBeUndefined()
      preparing.resolve(device.manager)
      await flush()
      controller.stop()
    }
    // Enable
    {
      const device = workerEnvironment('AQID')
      const subscribing = deferred<ReturnType<typeof device.makeSubscription>>()
      device.manager.subscribe.mockImplementation(() => subscribing.promise)
      const { controller } = setup({ ...device.environment, pushManager: undefined },
        { getConfig: vi.fn(async () => ({ ...config, installationId: workerId })) })
      controller.start()
      await state(controller, 'ready')
      const enabling = controller.enableFromGesture()
      expect(controller.getSnapshot().state).toBe('pending')
      expect(controller.getSnapshot().preferences).toBeDefined()
      expect(render(controller).container).toBeUndefined()
      subscribing.resolve(device.makeSubscription())
      await enabling
      controller.stop()
    }
    // Disable
    {
      const { device, enabled } = enabledDevice()
      const disabling = deferred<void>()
      const { controller } = setup({ ...device.environment, pushManager: undefined },
        { getConfig: vi.fn(async () => enabled), disable: vi.fn(() => disabling.promise) })
      controller.start()
      await state(controller, 'enabled')
      expect(render(controller).container).toBeDefined()
      const disable = controller.disable()
      expect(controller.getSnapshot().state).toBe('pending')
      expect(controller.getSnapshot().preferences).toBeDefined()
      expect(render(controller).container).toBeUndefined()
      disabling.resolve()
      await disable
      controller.stop()
    }
  })
})
