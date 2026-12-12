import { createHash } from 'node:crypto'
import { createElement, type ReactElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
vi.mock('react', async importOriginal => {
  const react = await importOriginal<typeof import('react')>()
  return { ...react, useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot() }
})
import type { ApnsConfigView, ApnsEnrollment, ApnsEnrollmentResult, ApnsRegistrationView } from '../src/mobile-push/apns-contracts.js'
import { createMobileApnsController, detectApnsBridge, type ApnsBridgeStatus } from '../src/mobile-push/apns-client.js'
import type { MobileApnsBrowserApi } from '../src/mobile-push/browser-api.js'
import { DEFAULT_PUSH_PREFERENCES, type MobilePushController, type MobilePushEnvironment, type MobilePushSnapshot } from '../src/mobile-push/client.js'
import { MobilePushSettings } from '../src/mobile-push/settings.js'

const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
// A second, distinct owner id: the native per-enrollment grant (design A) or another browser installation.
const grant = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const token = 'ab'.repeat(32)
const bundleId = 'io.github.sayach.dshmobile.preview'
const preferences = { question: false, plan: true, approval: false, response: true, goal: true, failure: true }
const digest = (input: string) => createHash('sha256').update(input, 'utf8').digest('hex')
const registration: ApnsRegistrationView = {
  generation: 7, preferences, enabled: true, health: 'ready', tokenDigest: digest('cd'.repeat(32)), environment: 'sandbox',
}
const configured = { available: true, configured: true, ownerGeneration: 5 }
const status: ApnsBridgeStatus = { supported: true, permission: 'granted', token, bundleId, environment: 'sandbox' }
const input = { installationId: id, deviceToken: token, bundleId, environment: 'sandbox' }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

/** A per-enrollment native grant reply: the durable installationId is emitted only once the user granted push. */
const grantedBy = (installationId: string, reply: ApnsBridgeStatus = status): ApnsBridgeStatus =>
  reply.supported ? { ...reply, installationId } : reply

function fixture(initial: ApnsConfigView = { ...configured, registration }, storedId: string | null = null) {
  let visible = true
  let host = initial
  let locale: 'en' | 'zh-CN' = 'en'
  const writes: string[] = []
  const store = new Map<string, string>(storedId === null ? [] : [['dsh-mobile-apns-installation', storedId]])
  const bridge = {
    status: vi.fn<() => Promise<ApnsBridgeStatus>>(async () => status),
    requestPermissionAndToken: vi.fn<() => Promise<ApnsBridgeStatus>>(async () => status),
    retryRegistration: vi.fn<() => Promise<ApnsBridgeStatus>>(async () => status),
  }
  const saveRegistration = (row: ApnsRegistrationView) => { host = { ...host, registration: row }; return row }
  const api = {
    getConfig: vi.fn(async (_id: string) => host),
    enroll: vi.fn(async (value: ApnsEnrollment): Promise<ApnsEnrollmentResult> => ({ ownerGeneration: host.ownerGeneration,
      registration: saveRegistration({ ...registration, generation: (host.registration?.generation ?? 0) + 1, tokenDigest: digest(value.deviceToken), preferences: value.preferences, environment: value.environment }) })),
    refreshToken: vi.fn(async () => ({ registration: saveRegistration({ ...registration, tokenDigest: digest(token) }) })),
    updatePreferences: vi.fn(async ({ preferences: next }: Parameters<MobileApnsBrowserApi['updatePreferences']>[0]) =>
      saveRegistration({ ...registration, generation: registration.generation + 1, preferences: next, tokenDigest: digest(token) })),
    disable: vi.fn(async ({ ifGeneration }: Parameters<MobileApnsBrowserApi['disable']>[0]) => {
      if (host.registration && (ifGeneration === undefined || ifGeneration === host.registration.generation)) saveRegistration({ ...host.registration, enabled: false })
      return { disabled: true } as const
    }),
    sendTest: vi.fn(async () => ({ accepted: true } as const)),
  } satisfies MobileApnsBrowserApi
  const environment: MobilePushEnvironment = {
    secureContext: true, isTopLevel: true, standalone: false, permission: 'unsupported', origin: 'https://phone.test',
    randomUUID: () => id, isVisible: () => visible, get locale() { return locale },
    storage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => { store.set(key, value); writes.push(value) } },
  }
  const controller = createMobileApnsController(api, bridge, environment)
  return { api, bridge, controller, host: () => host, writes, storedId: () => store.get('dsh-mobile-apns-installation'),
    setLocale: () => { locale = 'zh-CN' }, setVisible: (next: boolean) => { visible = next } }
}

const turn = () => new Promise<void>(resolve => setImmediate(resolve))
afterEach(() => { vi.useRealTimers() })

describe('native WithReply bridge', () => {
  it('requires a callable handler and validates a thenable from its real receiver', async () => {
    expect(detectApnsBridge({} as Window)).toBeUndefined()
    const handler = { postMessage: vi.fn(function (this: unknown, _message: { action: string }) {
      expect(this).toBe(handler)
      return Promise.resolve({ ...status, token: token.toUpperCase(), privateValue: 'ignored' })
    }) }
    const bridge = detectApnsBridge({ webkit: { messageHandlers: { dshMobilePush: handler } } } as unknown as Window)
    expect(await bridge?.status()).toEqual(status)
    expect(await bridge?.requestPermissionAndToken()).toEqual(status)
    expect(handler.postMessage.mock.calls).toEqual([[{ action: 'status' }], [{ action: 'requestPermissionAndToken' }]])
  })

  it.each([
    () => undefined, () => status, () => Promise.reject(new Error('private rejection')),
    () => { throw new Error('private error') }, () => Promise.resolve({ ...status, environment: 'auto' }),
    () => Promise.resolve({ ...status, token: 'invalid' }), () => Promise.resolve({ ...status, error: 'raw' }),
    () => Promise.resolve({ ...status, bundleId: '' }), () => Promise.resolve({ ...status, permission: 'unknown' }),
  ])('maps an invalid, non-WithReply, or refused status to safe Unsupported (%#)', async postMessage => {
    const bridge = detectApnsBridge({ webkit: { messageHandlers: { dshMobilePush: { postMessage } } } } as unknown as Window)
    expect(await bridge?.status()).toEqual({ supported: false })
  })
})

describe('native APNs consent', () => {
  it('late_token_refreshes_once_without_prompt after a held first read; polls only the bridge', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const { controller, api, bridge } = fixture()
    const first = deferred<ApnsBridgeStatus>()
    bridge.status.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ ...status, token: null })
      .mockResolvedValue({ ...status, token: token.toUpperCase() })
    controller.start()
    try {
      controller.refresh(); controller.refresh()
      await vi.advanceTimersByTimeAsync(500)
      expect(bridge.status).toHaveBeenCalledTimes(1)
      first.resolve({ ...status, token: null })
      await vi.advanceTimersByTimeAsync(4_000)
      await vi.waitFor(() => expect(api.refreshToken).toHaveBeenCalledExactlyOnceWith(input))
      await vi.advanceTimersByTimeAsync(15_000)
      expect(controller.getSnapshot()).toMatchObject({ channel: 'apns', state: 'enabled', permission: 'granted' })
      expect(api.getConfig).toHaveBeenCalledExactlyOnceWith(id)
      expect(api.enroll).not.toHaveBeenCalled()
      expect(bridge.requestPermissionAndToken).not.toHaveBeenCalled()
    } finally { controller.stop() }
  })

  it.each([
    ['unchanged SHA-256', { ...configured, registration: { ...registration, tokenDigest: digest(token) } }, status, 'enabled'],
    ['unsupported before unconfigured', { available: false, configured: false, ownerGeneration: 0 }, status, 'unsupported'],
    ['unconfigured', { ...configured, configured: false }, status, 'unconfigured'],
    ['no row', configured, status, 'ready'],
    ['disabled', { ...configured, registration: { ...registration, enabled: false } }, status, 'disabled'],
    ['repair', { ...configured, registration: { ...registration, health: 'repair-required' } }, status, 'repair'],
    ['changed environment', { ...configured, registration: { ...registration, environment: 'production' } }, status, 'repair'],
    ['denied despite consent', { ...configured, registration }, { ...status, permission: 'denied', token: null }, 'denied'],
    ['rejected bridge', { ...configured, registration }, { supported: false }, 'unsupported'],
  ] as const)('never silently writes for %s', async (_name, config, reply, state) => {
    const { controller, api, bridge } = fixture(config)
    bridge.status.mockResolvedValue(reply)
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe(state))
      expect(api.refreshToken).not.toHaveBeenCalled()
      expect(api.enroll).not.toHaveBeenCalled()
      expect(bridge.requestPermissionAndToken).not.toHaveBeenCalled()
    } finally { controller.stop() }
  })

  it.each([400, 404, 409])('reads once without repeating the same stale token POST on HTTP %s', async code => {
    const { controller, api } = fixture()
    api.refreshToken.mockRejectedValue(Object.assign(new Error('private error'), { code: 'apns_token_stale', status: code }))
    controller.start()
    try {
      await vi.waitFor(() => expect(api.getConfig).toHaveBeenCalledTimes(2))
      await vi.waitFor(() => expect(controller.getSnapshot().state).not.toBe('pending'))
      expect(api.refreshToken).toHaveBeenCalledExactlyOnceWith(input)
      expect(controller.getSnapshot().error).not.toBe('private error')
    } finally { controller.stop() }
  })

  it.each([
    ['on time', 0, true, 16, 'push.apns.tokenUnavailable'],
    ['one millisecond late', 1, true, 15, 'push.apns.tokenUnavailable'],
    ['one millisecond late while hidden', 1, false, 15, undefined],
  ] as const)('finishes the silent token poll when its terminal timer runs %s', async (_when, lag, visible, reads, error) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const { controller, api, bridge, setVisible } = fixture()
    bridge.status.mockResolvedValue({ ...status, token: null })
    const startedAt = Date.now()
    controller.start()
    try {
      await vi.advanceTimersByTimeAsync(13_000)
      // Advance alone dispatches timers on schedule. Delay only the next scheduled
      // callback (nominally due at 15,000 ms) to model a stalled event loop.
      const schedule = globalThis.setTimeout
      const scheduler = vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce(
        (callback, delay, ...args) => schedule(callback, (delay ?? 0) + lag, ...args),
      )
      try { await vi.advanceTimersByTimeAsync(14_999 - 13_000) } finally { scheduler.mockRestore() }
      expect(bridge.status).toHaveBeenCalledTimes(15)
      expect(controller.getSnapshot().error).toBeUndefined()

      setVisible(visible)
      await vi.advanceTimersByTimeAsync(1 + lag)
      expect(Date.now() - startedAt).toBe(15_000 + lag)
      expect(bridge.status).toHaveBeenCalledTimes(reads)
      expect(controller.getSnapshot()).toMatchObject({ channel: 'apns', state: 'enabled', canDisable: true, preferences })
      expect(controller.getSnapshot().error).toBe(error)
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(bridge.status).toHaveBeenCalledTimes(reads)
      expect(bridge.requestPermissionAndToken).not.toHaveBeenCalled()
      expect(api.getConfig).toHaveBeenCalledExactlyOnceWith(id)
      expect(api.enroll).not.toHaveBeenCalled()
      expect(api.refreshToken).not.toHaveBeenCalled()
      expect(api.updatePreferences).not.toHaveBeenCalled()
      expect(api.disable).not.toHaveBeenCalled()
      expect(api.sendTest).not.toHaveBeenCalled()
    } finally { controller.stop() }
  })

  it('cancels the 15-second polling window on hide or stop without overlapping a held status', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const { controller, api, bridge, setVisible } = fixture()
    const late = deferred<ApnsBridgeStatus>()
    bridge.status.mockResolvedValueOnce({ ...status, token: null }).mockReturnValueOnce(late.promise)
      .mockResolvedValue({ ...status, token: null })
    controller.start()
    try {
      await vi.advanceTimersByTimeAsync(4_000)
      expect(bridge.status).toHaveBeenCalledTimes(2)
      setVisible(false); controller.refresh()
      await vi.advanceTimersByTimeAsync(15_000)
      expect(bridge.status).toHaveBeenCalledTimes(2)
      late.resolve(status)
      await vi.advanceTimersByTimeAsync(0)
      expect(api.refreshToken).not.toHaveBeenCalled()
      setVisible(true); controller.refresh()
      await vi.advanceTimersByTimeAsync(15_001)
      const count = bridge.status.mock.calls.length
      expect(count).toBeGreaterThan(3)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(bridge.status).toHaveBeenCalledTimes(count)
      controller.refresh()
      await vi.advanceTimersByTimeAsync(0)
      controller.stop()
      const stopped = bridge.status.mock.calls.length
      await vi.advanceTimersByTimeAsync(15_000)
      expect(bridge.status).toHaveBeenCalledTimes(stopped)
      expect(api.refreshToken).not.toHaveBeenCalled()
    } finally { controller.stop() }
  })

  it('repair_preserves_preferences_and_propagates_guards, and reads locale at the gesture', async () => {
    const { controller, api, bridge, setLocale } = fixture({ ...configured, registration: { ...registration, health: 'repair-required' } })
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('repair'))
      setLocale()
      const enabling = controller.enableFromGesture()
      expect(bridge.requestPermissionAndToken).toHaveBeenCalledTimes(1)
      await enabling
      expect(api.enroll).toHaveBeenCalledExactlyOnceWith({ ...input, preferences, locale: 'zh-CN' })
      expect(controller.getSnapshot().state).toBe('enabled')
      const next = { ...preferences, plan: false }
      await controller.updatePreferences(next)
      expect(api.updatePreferences).toHaveBeenCalledExactlyOnceWith({ installationId: id, preferences: next, guard: { ownerGeneration: 5, registrationGeneration: 8 } })
      expect(controller.getSnapshot().preferences).toEqual(next)
    } finally { controller.stop() }
  })

  it.each([
    ['apns_bad_device_token', 'sandbox', undefined],
    ['apns_environment_mismatch', 'production', 'push.apns.mismatch'],
  ] as const)('offers explicit Repair for disabled %s rows without presenting Disable', async (error, previousEnvironment, message) => {
    const { controller, api, bridge } = fixture({ ...configured, registration: { ...registration,
      environment: previousEnvironment, enabled: false, health: 'repair-required', error } })
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: false, preferences }))
      expect(controller.getSnapshot().error).toBe(message)
      expect(api.refreshToken).not.toHaveBeenCalled()
      await controller.enableFromGesture()
      expect(bridge.requestPermissionAndToken).toHaveBeenCalledOnce()
      expect(api.enroll).toHaveBeenCalledExactlyOnceWith({ ...input, preferences, locale: 'en' })
    } finally { controller.stop() }
  })

  it.each([
    [{ ...status, permission: 'denied', token: null }, 'denied'],
    [{ ...status, token: null, error: 'token_unavailable' }, 'repair'],
  ] as const)('never enrolls a gesture returning %j and keeps Disable for consent', async (reply, state) => {
    const { controller, api, bridge } = fixture({ ...configured, registration: { ...registration, health: 'repair-required' } })
    bridge.requestPermissionAndToken.mockResolvedValue(reply)
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('repair'))
      await controller.enableFromGesture()
      expect(controller.getSnapshot()).toMatchObject({ state, canDisable: true })
      if (state === 'repair') expect(controller.getSnapshot().error).toBe('push.apns.tokenUnavailable')
      expect(api.enroll).not.toHaveBeenCalled()
      await controller.disable()
      expect(api.disable).toHaveBeenCalledExactlyOnceWith({ installationId: id })
    } finally { controller.stop() }
  })

  it('does not POST when the App prompt only settles after stop and remount', async () => {
    const { controller, api, bridge } = fixture(configured)
    const prompt = deferred<ApnsBridgeStatus>()
    bridge.requestPermissionAndToken.mockReturnValueOnce(prompt.promise)
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('ready'))
      const enabling = controller.enableFromGesture()
      controller.stop(); controller.start()
      prompt.resolve(status)
      await enabling
      expect(api.enroll).not.toHaveBeenCalled()
      expect(api.disable).not.toHaveBeenCalled()
    } finally { controller.stop() }
  })

  it('allows withdrawing consent while Test still waits for the provider', async () => {
    const { controller, api } = fixture({ ...configured, registration: { ...registration, tokenDigest: digest(token) } })
    const held = deferred<{ readonly accepted: true }>()
    api.sendTest.mockReturnValueOnce(held.promise)
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('enabled'))
      const sending = controller.sendTest()
      expect(controller.getSnapshot().testInFlight).toBe(true)
      await controller.disable()
      expect(api.disable).toHaveBeenCalledExactlyOnceWith({ installationId: id })
      held.resolve({ accepted: true })
      await sending
      expect(controller.getSnapshot()).toMatchObject({ state: 'disabled', canDisable: false })
      expect(controller.getSnapshot().error).toBeUndefined()
    } finally { controller.stop() }
  })

  it('keeps denied consent actionable and shows a safe error if Disable fails', async () => {
    const { controller, api, bridge } = fixture()
    bridge.status.mockResolvedValue({ ...status, permission: 'denied', token: null })
    api.disable.mockRejectedValue(new Error('private upstream text'))
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('denied'))
      await controller.disable()
      expect(controller.getSnapshot()).toMatchObject({ state: 'denied', canDisable: true, error: 'push.error.generic' })
    } finally { controller.stop() }
  })

  it('never silently refreshes an old epoch when status resolves after stop and remount', async () => {
    const { controller, bridge, api } = fixture()
    const old = deferred<ApnsBridgeStatus>()
    bridge.status.mockReturnValueOnce(old.promise).mockResolvedValue({ ...status, permission: 'denied', token: null })
    controller.start()
    await turn()
    controller.stop(); controller.start()
    try {
      expect(bridge.status).toHaveBeenCalledTimes(1)
      old.resolve(status)
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'denied', canDisable: true }))
      expect(api.refreshToken).not.toHaveBeenCalled()
    } finally { controller.stop() }
  })

  it('conditionally cleans an already posted stale enable without disabling a newer generation', async () => {
    const { controller, api, host } = fixture(configured)
    const first = deferred<ApnsEnrollmentResult>()
    const enroll = api.enroll.getMockImplementation()!
    api.enroll.mockImplementationOnce(async value => { await enroll(value); return first.promise })
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('ready'))
      const stale = controller.enableFromGesture()
      await vi.waitFor(() => expect(api.enroll).toHaveBeenCalledTimes(1))
      const staleResult = { ownerGeneration: 5, registration: host().registration! }
      controller.stop(); controller.start()
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('enabled'))
      const newer = await api.enroll({ ...input, environment: 'sandbox', preferences, locale: 'en' })
      first.resolve(staleResult)
      await stale
      expect(api.disable).toHaveBeenCalledExactlyOnceWith({ installationId: id, ifGeneration: 1 })
      expect(host().registration).toMatchObject({ enabled: true, generation: newer.registration.generation })
    } finally { controller.stop() }
  })
})

describe('native per-enrollment grant (installationId handshake)', () => {
  it('parses a granted installationId, keeps it lowercase, and refuses a malformed one', async () => {
    const handler = { postMessage: vi.fn(async (_message: { action: string }) => ({ ...grantedBy(grant), token: token.toUpperCase(), installationId: grant.toUpperCase() })) }
    const bridge = detectApnsBridge({ webkit: { messageHandlers: { dshMobilePush: handler } } } as unknown as Window)
    expect(await bridge?.status()).toEqual({ ...status, installationId: grant })
    for (const installationId of ['', 'not-a-uuid', 'aaaaaaaa-aaaa-0aaa-8aaa-aaaaaaaaaaaa', 'aaaaaaaa-aaaa-4aaa-7aaa-aaaaaaaaaaaa', grant.toUpperCase() + ' ', 42, null]) {
      expect(await detectApnsBridge({ webkit: { messageHandlers: { dshMobilePush: { postMessage: async () => ({ ...status, installationId }) } } } } as unknown as Window)?.status(),
        String(installationId)).toEqual({ supported: false })
    }
  })

  it('reads the Host row by the bridge grant without mutating storage, and uses it for refresh, preferences, test, and disable', async () => {
    const matched = { ...registration, tokenDigest: digest(token) }
    const { controller, api, bridge, writes, storedId } = fixture({ ...configured, registration: matched }, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc')
    bridge.status.mockResolvedValue(grantedBy(grant))
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ channel: 'apns', state: 'enabled', canDisable: true }))
      expect(api.getConfig).toHaveBeenCalledExactlyOnceWith(grant)
      expect(api.refreshToken).not.toHaveBeenCalled()
      expect(api.enroll).not.toHaveBeenCalled()
      expect(storedId()).toBe('cccccccc-cccc-4ccc-8ccc-cccccccccccc')
      expect(writes).toEqual([])
      await controller.updatePreferences(preferences)
      expect(api.updatePreferences).toHaveBeenCalledExactlyOnceWith({ installationId: grant, preferences, guard: { ownerGeneration: 5, registrationGeneration: 7 } })
      await controller.sendTest()
      expect(api.sendTest).toHaveBeenCalledExactlyOnceWith({ installationId: grant })
      await controller.disable()
      expect(api.disable).toHaveBeenCalledExactlyOnceWith({ installationId: grant })
    } finally { controller.stop() }
  })

  it('exposes retryRegistration and maps an old app rejecting the unknown action to a clean status fallback', async () => {
    const calls: string[] = []
    const bridge = detectApnsBridge({ webkit: { messageHandlers: { dshMobilePush: { postMessage: async ({ action }: { action: string }) => {
      calls.push(action)
      if (action === 'retryRegistration') throw new Error('Invalid push message')
      return status
    } } } } } as unknown as Window)!
    expect(await bridge.retryRegistration?.()).toEqual(status)
    expect(calls).toEqual(['retryRegistration', 'status'])
    const refused = detectApnsBridge({ webkit: { messageHandlers: { dshMobilePush: { postMessage: async () => { throw new Error('private rejection') } } } } } as unknown as Window)!
    expect(await refused.retryRegistration?.()).toEqual({ supported: false })
  })

  it('never prompts, registers, or switches ids when a status reply omits installationId (ungranted or old app)', async () => {
    const { controller, api, bridge, storedId, writes } = fixture({ ...configured, registration }, id)
    bridge.status.mockResolvedValue({ supported: true, permission: 'granted', token, bundleId, environment: 'sandbox' })
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', canDisable: true }))
      expect(api.getConfig).toHaveBeenCalledExactlyOnceWith(id)
      expect(bridge.retryRegistration).not.toHaveBeenCalled()
      expect(bridge.requestPermissionAndToken).not.toHaveBeenCalled()
      expect(storedId()).toBe(id)
      expect(writes).toEqual([])
    } finally { controller.stop() }
  })

  it('avoids disabling an existing row on Repair when a custom or legacy bridge omits installationId', async () => {
    const { controller, api, bridge, storedId } = fixture({ ...configured, registration: { ...registration, enabled: true, health: 'repair-required' } }, id)
    bridge.status.mockResolvedValue({ supported: true, permission: 'granted', token, bundleId, environment: 'sandbox' })
    bridge.requestPermissionAndToken.mockResolvedValue({ supported: true, permission: 'granted', token, bundleId, environment: 'sandbox' })
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true }))
      await controller.enableFromGesture()
      expect(api.disable).not.toHaveBeenCalled()
      expect(api.enroll).toHaveBeenCalledExactlyOnceWith({ ...input, installationId: id, preferences, locale: 'en' })
      expect(storedId()).toBe(id)
      expect(controller.getSnapshot().state).toBe('enabled')
    } finally { controller.stop() }
  })

  it('a fresh grant whose Host row is absent and no legacy row exists reads as ready, not failed', async () => {
    const { controller, api, bridge, writes } = fixture(configured)
    bridge.status.mockResolvedValue(grantedBy(grant, { supported: true, permission: 'granted', token, bundleId, environment: 'sandbox' }))
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'ready', canDisable: false }))
      expect(api.getConfig).toHaveBeenCalledExactlyOnceWith(grant)
      expect(api.enroll).not.toHaveBeenCalled()
      expect(api.refreshToken).not.toHaveBeenCalled()
      expect(writes).toEqual([])
    } finally { controller.stop() }
  })

  it('legacy upgrade: ungranted new app (permission default, no installationId) with stored enabled row projects Repair instead of ghost Enabled', async () => {
    // 1186cfe4 left an ENABLED row under the browser-generated id, and the upgraded new app has no
    // per-enrollment grant yet (so status returns permission: 'default', token: null, no installationId).
    const legacyRow = { ...registration, enabled: true, health: 'ready' as const, tokenDigest: digest(token) }
    const { controller, api, bridge, storedId, writes } = fixture({ ...configured, registration: legacyRow }, id)
    bridge.status.mockResolvedValue({ supported: true, permission: 'default', token: null, bundleId, environment: 'sandbox' })
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'repair', permission: 'default', canDisable: true, preferences }))
      expect(api.getConfig).toHaveBeenCalledExactlyOnceWith(id)
      expect(api.refreshToken).not.toHaveBeenCalled()
      expect(api.enroll).not.toHaveBeenCalled()
      expect(storedId()).toBe(id)
      expect(writes).toEqual([])
      expect(api.disable).not.toHaveBeenCalled()
      controller.refresh()
      await vi.waitFor(() => expect(api.getConfig).toHaveBeenCalledTimes(2))
      expect(api.disable).not.toHaveBeenCalled()
      expect(api.enroll).not.toHaveBeenCalled()
      await controller.disable()
      expect(api.disable).toHaveBeenCalledExactlyOnceWith({ installationId: id })
      expect(controller.getSnapshot()).toMatchObject({ state: 'disabled', canDisable: false, preferences })
    } finally { controller.stop() }
  })

  it('partial migration: a grant with no Host row still surfaces an enabled legacy row as Repair instead of Ready or Enabled', async () => {
    const legacyRow = { ...registration, enabled: true, health: 'ready' as const, tokenDigest: digest(token) }
    const { controller, api, bridge, storedId, writes } = fixture(configured, id)
    bridge.status.mockResolvedValue(grantedBy(grant, { supported: true, permission: 'granted', token, bundleId, environment: 'sandbox' }))
    api.getConfig.mockImplementation(async installationId => ({ ...configured, ...(installationId === id ? { registration: legacyRow } : {}) }))
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true, preferences }))
      // No silent token refresh against either id, and no silent disable of the legacy row.
      expect(api.refreshToken).not.toHaveBeenCalled()
      expect(api.disable).not.toHaveBeenCalled()
      expect(storedId()).toBe(id)
      expect(writes).toEqual([])
      expect(api.getConfig).toHaveBeenCalledWith(grant)
      expect(api.getConfig).toHaveBeenCalledWith(id)
    } finally { controller.stop() }
  })

  it('partial migration fails closed if reading the stored legacy id fails, never hiding a ghost row as Ready', async () => {
    const { controller, api, bridge, storedId } = fixture(configured, id)
    bridge.status.mockResolvedValue(grantedBy(grant))
    api.getConfig.mockImplementation(async installationId => {
      if (installationId === id) throw new Error('transient Host failure')
      return configured
    })
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'failed', error: 'push.apns.refreshFailed' }))
      expect(storedId()).toBe(id)
    } finally { controller.stop() }
  })

  it('partial migration explicit Disable retires the legacy row and adopts the native grant id in storage', async () => {
    const legacyRow = { ...registration, enabled: true, health: 'ready' as const, tokenDigest: digest(token) }
    const { controller, api, bridge, storedId } = fixture(configured, id)
    bridge.status.mockResolvedValue(grantedBy(grant))
    api.getConfig.mockImplementation(async installationId => ({ ...configured, ...(installationId === id ? { registration: legacyRow } : {}) }))
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true, preferences }))
      await controller.disable()
      expect(api.disable).toHaveBeenCalledExactlyOnceWith({ installationId: id })
      expect(storedId()).toBe(grant)
      expect(controller.getSnapshot()).toMatchObject({ state: 'ready', canDisable: false })
    } finally { controller.stop() }
  })

  it('explicit Repair on a legacy row disables the old row before enrolling the grant, then adopts the grant id', async () => {
    const legacyRow = { ...registration, enabled: true, health: 'ready' as const, tokenDigest: digest(token) }
    const order: string[] = []
    const { controller, api, bridge, storedId } = fixture(configured, id)
    bridge.status.mockResolvedValue({ supported: true, permission: 'default', token: null, bundleId, environment: 'sandbox' })
    bridge.requestPermissionAndToken.mockResolvedValue(grantedBy(grant))
    api.getConfig.mockImplementation(async installationId => ({ ...configured, ...(installationId === id ? { registration: legacyRow } : {}) }))
    api.disable.mockImplementationOnce(async value => { order.push(`disable:${value.installationId}`); return { disabled: true } })
    api.enroll.mockImplementationOnce(async value => {
      order.push(`enroll:${value.installationId}`)
      return { ownerGeneration: 5, registration: { ...registration, tokenDigest: digest(value.deviceToken), preferences: value.preferences } }
    })
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true, preferences }))
      await controller.enableFromGesture()
      expect(order).toEqual([`disable:${id}`, `enroll:${grant}`])
      expect(storedId()).toBe(grant)
      expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', canDisable: true, preferences })
      expect(api.refreshToken).not.toHaveBeenCalled()
    } finally { controller.stop() }
  })

  it('a failed legacy disable aborts Repair before enroll, keeps the legacy row across reload, and still allows Repair or Disable', async () => {
    const rows = new Map<string, ApnsRegistrationView>([[id, { ...registration, enabled: true, health: 'ready', tokenDigest: digest(token) }]])
    const configFor = (installationId: string): ApnsConfigView => {
      const row = rows.get(installationId)
      return row === undefined ? configured : { ...configured, registration: row }
    }
    const { controller, api, bridge, storedId } = fixture(configured, id)
    bridge.status.mockResolvedValue({ supported: true, permission: 'default', token: null, bundleId, environment: 'sandbox' })
    bridge.requestPermissionAndToken.mockImplementation(async () => {
      bridge.status.mockResolvedValue(grantedBy(grant))
      return grantedBy(grant)
    })
    api.getConfig.mockImplementation(async installationId => configFor(installationId))
    api.disable.mockRejectedValueOnce(new Error('private upstream text'))
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'repair' }))
      await controller.enableFromGesture()
      expect(api.enroll).not.toHaveBeenCalled()
      expect(storedId()).toBe(id)
      expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true, preferences, error: 'push.error.generic' })
      expect(controller.getSnapshot().error).not.toBe('private upstream text')
      // Simulate a page reload after native persisted the grant but Host disable failed.
      controller.stop()
      controller.start()
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true, preferences }))
      expect(api.refreshToken).not.toHaveBeenCalled()
      expect(api.enroll).not.toHaveBeenCalled()
      api.disable.mockImplementationOnce(async value => {
        const existing = rows.get(value.installationId)
        if (existing) rows.set(value.installationId, { ...existing, enabled: false })
        return { disabled: true }
      })
      api.enroll.mockImplementationOnce(async value => {
        const created: ApnsRegistrationView = { ...registration, generation: 8, enabled: true, health: 'ready', tokenDigest: digest(value.deviceToken), preferences: value.preferences }
        rows.set(value.installationId, created)
        return { ownerGeneration: 5, registration: created }
      })
      await controller.enableFromGesture()
      expect(api.disable).toHaveBeenLastCalledWith({ installationId: id })
      expect(api.enroll).toHaveBeenCalledExactlyOnceWith({ ...input, installationId: grant, preferences, locale: 'en' })
      expect(rows.get(id)?.enabled).toBe(false)
      expect(rows.get(grant)?.enabled).toBe(true)
      expect(storedId()).toBe(grant)
      expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', canDisable: true, preferences })
    } finally { controller.stop() }
  })

  it('disconnect while legacy disable is in flight never starts enroll or mutates storage, and remount sees retired state cleanly', async () => {
    const rows = new Map<string, ApnsRegistrationView>([[id, { ...registration, enabled: true, health: 'ready', tokenDigest: digest(token) }]])
    const configFor = (installationId: string): ApnsConfigView => {
      const row = rows.get(installationId)
      return row === undefined ? configured : { ...configured, registration: row }
    }
    const disabling = deferred<{ readonly disabled: true }>()
    const { controller, api, bridge, storedId } = fixture(configured, id)
    bridge.status.mockResolvedValue(grantedBy(grant))
    bridge.requestPermissionAndToken.mockResolvedValue(grantedBy(grant))
    api.getConfig.mockImplementation(async installationId => configFor(installationId))
    api.disable.mockImplementationOnce(async value => {
      const existing = rows.get(value.installationId)
      if (existing) rows.set(value.installationId, { ...existing, enabled: false })
      return disabling.promise
    })
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true }))
      const repairing = controller.enableFromGesture()
      await vi.waitFor(() => expect(api.disable).toHaveBeenCalledExactlyOnceWith({ installationId: id }))
      controller.stop()
      disabling.resolve({ disabled: true })
      await repairing
      expect(api.enroll).not.toHaveBeenCalled()
      expect(storedId()).toBe(id)
      // On remount, the legacy row is already disabled so no ghost row or Repair loop remains.
      controller.start()
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'ready', canDisable: false }))
      expect(api.enroll).not.toHaveBeenCalled()
    } finally { controller.stop() }
  })

  it('a failed enroll after legacy disable succeeds leaves no ghost enabled legacy row and reports a safe error', async () => {
    const rows = new Map<string, ApnsRegistrationView>([[id, { ...registration, enabled: true, health: 'ready', tokenDigest: digest(token) }]])
    const configFor = (installationId: string): ApnsConfigView => {
      const row = rows.get(installationId)
      return row === undefined ? configured : { ...configured, registration: row }
    }
    const { controller, api, bridge, storedId } = fixture(configured, id)
    bridge.status.mockResolvedValue(grantedBy(grant))
    bridge.requestPermissionAndToken.mockResolvedValue(grantedBy(grant))
    api.getConfig.mockImplementation(async installationId => configFor(installationId))
    api.disable.mockImplementationOnce(async value => {
      const existing = rows.get(value.installationId)
      if (existing) rows.set(value.installationId, { ...existing, enabled: false })
      return { disabled: true }
    })
    api.enroll.mockRejectedValueOnce(Object.assign(new Error('raw server message'), { code: 'apns_bundle_mismatch' }))
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true }))
      await controller.enableFromGesture()
      expect(rows.get(id)?.enabled).toBe(false)
      expect(storedId()).toBe(grant)
      expect(controller.getSnapshot()).toMatchObject({ state: 'ready', canDisable: false, error: 'push.apns.mismatch' })
    } finally { controller.stop() }
  })

  it('disconnect while migrating enroll is in flight cleans up the grant id conditionally without touching newer generations', async () => {
    const rows = new Map<string, ApnsRegistrationView>([[id, { ...registration, enabled: true, health: 'ready', tokenDigest: digest(token) }]])
    const configFor = (installationId: string): ApnsConfigView => {
      const row = rows.get(installationId)
      return row === undefined ? configured : { ...configured, registration: row }
    }
    const enrolling = deferred<ApnsEnrollmentResult>()
    const { controller, api, bridge } = fixture(configured, id)
    bridge.status.mockResolvedValue(grantedBy(grant))
    bridge.requestPermissionAndToken.mockResolvedValue(grantedBy(grant))
    api.getConfig.mockImplementation(async installationId => configFor(installationId))
    api.disable.mockImplementation(async ({ installationId, ifGeneration }) => {
      const existing = rows.get(installationId)
      if (existing && (ifGeneration === undefined || ifGeneration === existing.generation)) rows.set(installationId, { ...existing, enabled: false })
      return { disabled: true }
    })
    api.enroll.mockImplementationOnce(async value => {
      rows.set(value.installationId, { ...registration, generation: 1, enabled: true, health: 'ready', tokenDigest: digest(value.deviceToken), preferences: value.preferences })
      return enrolling.promise
    })
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true }))
      const stale = controller.enableFromGesture()
      await vi.waitFor(() => expect(api.enroll).toHaveBeenCalledTimes(1))
      controller.stop()
      enrolling.resolve({ ownerGeneration: 5, registration: rows.get(grant)! })
      await stale
      expect(api.disable.mock.calls).toEqual([[{ installationId: id }], [{ installationId: grant, ifGeneration: 1 }]])
      expect(rows.get(id)?.enabled).toBe(false)
      expect(rows.get(grant)?.enabled).toBe(false)
    } finally { controller.stop() }
  })

  it('logout cooperation: Host-disabled legacy or granted rows project disabled after reload and require explicit Enable without spurious disable', async () => {
    const loggedOutRow: ApnsRegistrationView = { ...registration, enabled: false, health: 'ready', tokenDigest: digest(token) }
    const { controller, api, bridge, storedId } = fixture({ ...configured, registration: loggedOutRow }, id)
    // Legacy upgraded app after Host logout: ungranted native status + disabled Host row under legacy id.
    bridge.status.mockResolvedValue({ supported: true, permission: 'default', token: null, bundleId, environment: 'sandbox' })
    bridge.requestPermissionAndToken.mockResolvedValue(grantedBy(grant))
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'disabled', canDisable: false, preferences }))
      expect(api.enroll).not.toHaveBeenCalled()
      expect(api.refreshToken).not.toHaveBeenCalled()
      expect(api.disable).not.toHaveBeenCalled()
      // Explicit re-opt-in preserves preferences and enrolls under the new grant without issuing a redundant disable(id).
      await controller.enableFromGesture()
      expect(api.disable).not.toHaveBeenCalled()
      expect(api.enroll).toHaveBeenCalledExactlyOnceWith({ ...input, installationId: grant, preferences, locale: 'en' })
      expect(storedId()).toBe(grant)
      expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', canDisable: true, preferences })
    } finally { controller.stop() }
  })

  it('enable adopts a fresh grant id, writes it to storage, and enrols under it', async () => {
    const { controller, api, bridge, storedId } = fixture(configured)
    bridge.status.mockResolvedValue({ supported: true, permission: 'default', token: null, bundleId, environment: 'sandbox' })
    bridge.requestPermissionAndToken.mockResolvedValue(grantedBy(grant))
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'ready' }))
      await controller.enableFromGesture()
      expect(api.enroll).toHaveBeenCalledExactlyOnceWith({ ...input, installationId: grant, preferences: DEFAULT_PUSH_PREFERENCES, locale: 'en' })
      expect(storedId()).toBe(grant)
      expect(api.getConfig).toHaveBeenCalledExactlyOnceWith(id)
      expect(controller.getSnapshot().state).toBe('enabled')
    } finally { controller.stop() }
  })

  it('native confirmation Cancel (permission default) returns to the prior state without error, disable, or enrollment', async () => {
    const { controller, api, bridge, storedId } = fixture({ ...configured, registration: { ...registration, enabled: true, health: 'ready', tokenDigest: digest(token) } }, id)
    bridge.status.mockResolvedValue({ supported: true, permission: 'default', token: null, bundleId, environment: 'sandbox' })
    bridge.requestPermissionAndToken.mockResolvedValue({ supported: true, permission: 'default', token: null, bundleId, environment: 'sandbox' })
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('repair'))
      await controller.enableFromGesture()
      expect(api.disable).not.toHaveBeenCalled()
      expect(api.enroll).not.toHaveBeenCalled()
      expect(storedId()).toBe(id)
      expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true })
      expect(controller.getSnapshot().error).toBeUndefined()
    } finally { controller.stop() }
  })

  it('a grant whose persistence failed (granted, token_unavailable, no installationId) is Repair, not a silent retry', async () => {
    const { controller, api, bridge } = fixture(configured)
    bridge.requestPermissionAndToken.mockResolvedValue({ supported: true, permission: 'granted', token: null, bundleId, environment: 'sandbox', error: 'token_unavailable' })
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('ready'))
      await controller.enableFromGesture()
      expect(api.enroll).not.toHaveBeenCalled()
      expect(api.refreshToken).not.toHaveBeenCalled()
      expect(controller.getSnapshot()).toMatchObject({ state: 'ready', error: 'push.apns.tokenUnavailable' })
      expect(controller.getSnapshot().canDisable).toBe(false)
    } finally { controller.stop() }
  })

  it('legacy Repair whose grant persistence failed never becomes ghost Enabled if a follow-up Disable fails and reads back', async () => {
    const legacyRow = { ...registration, enabled: true, health: 'ready' as const, tokenDigest: digest(token) }
    const { controller, api, bridge, storedId } = fixture({ ...configured, registration: legacyRow }, id)
    bridge.status.mockResolvedValue({ supported: true, permission: 'default', token: null, bundleId, environment: 'sandbox' })
    bridge.requestPermissionAndToken.mockResolvedValue({ supported: true, permission: 'granted', token: null, bundleId, environment: 'sandbox', error: 'token_unavailable' })
    api.disable.mockRejectedValueOnce(new Error('transient disable error'))
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'repair', permission: 'default', canDisable: true }))
      await controller.enableFromGesture()
      expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true, error: 'push.apns.tokenUnavailable' })
      expect(api.enroll).not.toHaveBeenCalled()
      await controller.disable()
      expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true, error: 'push.error.generic' })
      expect(storedId()).toBe(id)
      controller.refreshFromGesture?.()
      await vi.waitFor(() => expect(bridge.status).toHaveBeenCalledTimes(2))
      expect(bridge.retryRegistration).not.toHaveBeenCalled()
    } finally { controller.stop() }
  })
})

describe('explicit registration retry', () => {
  it('automatic reads only ever call status, even while a granted token is missing', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const { controller, api, bridge, setVisible } = fixture({ ...configured, registration })
    bridge.status.mockResolvedValue(grantedBy(grant, { supported: true, permission: 'granted', token: null, bundleId, environment: 'sandbox' }))
    controller.start()
    try {
      await vi.advanceTimersByTimeAsync(15_000)
      await vi.waitFor(() => expect(controller.getSnapshot().error).toBe('push.apns.tokenUnavailable'))
      setVisible(false); setVisible(true); controller.refresh()
      await vi.advanceTimersByTimeAsync(15_000)
      expect(bridge.status.mock.calls.length).toBeGreaterThan(15)
      expect(bridge.retryRegistration).not.toHaveBeenCalled()
      expect(bridge.requestPermissionAndToken).not.toHaveBeenCalled()
      expect(api.enroll).not.toHaveBeenCalled()
      expect(api.refreshToken).not.toHaveBeenCalled()
    } finally { controller.stop() }
  })

  it('Refresh settings on a granted token-unavailable state retries registration silently, then recovers by status polling', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const { controller, api, bridge } = fixture({ ...configured, registration })
    bridge.status.mockResolvedValue(grantedBy(grant, { supported: true, permission: 'granted', token: null, bundleId, environment: 'sandbox' }))
    bridge.retryRegistration.mockImplementation(async () => {
      bridge.status.mockResolvedValue(grantedBy(grant))
      return grantedBy(grant, { supported: true, permission: 'granted', token: null, bundleId, environment: 'sandbox' })
    })
    controller.start()
    try {
      await vi.advanceTimersByTimeAsync(15_000)
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', error: 'push.apns.tokenUnavailable' }))
      expect(bridge.retryRegistration).not.toHaveBeenCalled()
      controller.refreshFromGesture?.()
      await vi.advanceTimersByTimeAsync(0)
      expect(bridge.retryRegistration).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1_000)
      await vi.waitFor(() => expect(api.refreshToken).toHaveBeenCalledExactlyOnceWith({ ...input, installationId: grant }))
      expect(controller.getSnapshot()).toMatchObject({ state: 'enabled' })
      expect(controller.getSnapshot().error).toBeUndefined()
      expect(api.getConfig).toHaveBeenCalledTimes(2)
      expect(api.getConfig).toHaveBeenNthCalledWith(1, grant)
      expect(api.getConfig).toHaveBeenNthCalledWith(2, grant)
      expect(api.enroll).not.toHaveBeenCalled()
      expect(bridge.requestPermissionAndToken).not.toHaveBeenCalled()
    } finally { controller.stop() }
  })

  it.each([
    ['ungranted', { supported: true, permission: 'default', token: null, bundleId, environment: 'sandbox' } as ApnsBridgeStatus],
    ['OS denied', { supported: true, permission: 'denied', token: null, bundleId, environment: 'sandbox' } as ApnsBridgeStatus],
    ['token already present', grantedBy(grant)],
  ] as const)('Refresh settings stays on read-only status (never calls retryRegistration) when %s', async (_name, reply) => {
    const { controller, api, bridge } = fixture({ ...configured, registration: { ...registration, tokenDigest: digest(token) } })
    bridge.status.mockResolvedValue(reply)
    bridge.retryRegistration.mockResolvedValue(reply)
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).not.toBe('pending'))
      const beforeStatusCalls = bridge.status.mock.calls.length
      controller.refreshFromGesture?.()
      await vi.waitFor(() => expect(bridge.status.mock.calls.length).toBe(beforeStatusCalls + 1))
      expect(bridge.retryRegistration).not.toHaveBeenCalled()
      expect(bridge.requestPermissionAndToken).not.toHaveBeenCalled()
      expect(api.enroll).not.toHaveBeenCalled()
      expect(api.disable).not.toHaveBeenCalled()
      expect(api.refreshToken).not.toHaveBeenCalled()
    } finally { controller.stop() }
  })

  it('double offline failure (failed config read + granted missing token) retries registration once and falls back cleanly on old app rejection', async () => {
    const { controller, api, bridge } = fixture({ ...configured, registration: { ...registration, tokenDigest: digest(token) } })
    bridge.status.mockResolvedValue(grantedBy(grant, { supported: true, permission: 'granted', token: null, bundleId, environment: 'sandbox' }))
    bridge.retryRegistration.mockImplementationOnce(async () => {
      bridge.status.mockResolvedValue({ ...status })
      throw new Error('Invalid push message')
    })
    api.getConfig.mockRejectedValueOnce(new Error('private transport text'))
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'failed', error: 'push.apns.refreshFailed' }))
      controller.refreshFromGesture?.()
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ channel: 'apns', state: 'enabled' }))
      expect(bridge.retryRegistration).toHaveBeenCalledTimes(1)
      expect(bridge.status).toHaveBeenCalledTimes(2)
      expect(bridge.requestPermissionAndToken).not.toHaveBeenCalled()
    } finally { controller.stop() }
  })

  it('a late retry reply after stop and remount never republishes or writes, and queues the new epoch status cleanly', async () => {
    const { controller, api, bridge } = fixture({ ...configured, registration })
    bridge.status.mockResolvedValue(grantedBy(grant, { supported: true, permission: 'granted', token: null, bundleId, environment: 'sandbox' }))
    const late = deferred<ApnsBridgeStatus>()
    bridge.retryRegistration.mockReturnValueOnce(late.promise)
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('enabled'))
      controller.refreshFromGesture?.()
      await vi.waitFor(() => expect(bridge.retryRegistration).toHaveBeenCalledTimes(1))
      controller.stop()
      bridge.status.mockResolvedValue(grantedBy(grant, { supported: true, permission: 'denied', token: null, bundleId, environment: 'sandbox' }))
      controller.start()
      // Single in-flight bridge call: the remount waits for the held retry to settle before calling status.
      expect(bridge.status).toHaveBeenCalledTimes(1)
      late.resolve(grantedBy(grant))
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'denied', canDisable: true }))
      expect(api.refreshToken).not.toHaveBeenCalled()
      expect(api.getConfig).toHaveBeenCalledTimes(2)
    } finally { controller.stop() }
  })

  it('Refresh settings while an earlier read is in flight queues retry without overlapping bridge calls', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const { controller, api, bridge } = fixture({ ...configured, registration: { ...registration, tokenDigest: digest(token) } })
    const held = deferred<ApnsBridgeStatus>()
    bridge.status
      .mockResolvedValueOnce(grantedBy(grant, { supported: true, permission: 'granted', token: null, bundleId, environment: 'sandbox' }))
      .mockReturnValueOnce(held.promise)
      .mockResolvedValue(grantedBy(grant))
    bridge.retryRegistration.mockResolvedValue(grantedBy(grant))
    controller.start()
    try {
      await vi.advanceTimersByTimeAsync(1_000)
      expect(bridge.status).toHaveBeenCalledTimes(2)
      // User taps Refresh settings while the 1 s poll is still in flight.
      controller.refreshFromGesture?.()
      expect(bridge.retryRegistration).not.toHaveBeenCalled()
      held.resolve(grantedBy(grant, { supported: true, permission: 'granted', token: null, bundleId, environment: 'sandbox' }))
      await vi.advanceTimersByTimeAsync(0)
      expect(bridge.retryRegistration).toHaveBeenCalledTimes(1)
      expect(controller.getSnapshot()).toMatchObject({ state: 'enabled' })
      expect(controller.getSnapshot().error).toBeUndefined()
      expect(api.enroll).not.toHaveBeenCalled()
    } finally { controller.stop() }
  })

  it('MobilePushSettings wires the APNs Refresh settings button to refreshFromGesture and falls back to refresh', () => {
    const collectButtons = (node: unknown, out: Array<{ label: string; onClick: (() => void) | undefined }> = []): Array<{ label: string; onClick: (() => void) | undefined }> => {
      if (Array.isArray(node)) { for (const child of node) collectButtons(child, out); return out }
      if (typeof node !== 'object' || node === null || !('type' in node)) return out
      const el = node as ReactElement<{ children?: unknown; onClick?: () => void }>
      if (el.type === 'button' && typeof el.props.children === 'string') out.push({ label: el.props.children, onClick: el.props.onClick })
      if (el.props.children !== undefined) collectButtons(el.props.children, out)
      return out
    }
    const switchProbe = () => createElement('button', { type: 'button', role: 'switch' })
    const snapshot: MobilePushSnapshot = { channel: 'apns', state: 'enabled', permission: 'granted', canDisable: true, preferences, error: 'push.apns.tokenUnavailable' }
    const refresh = vi.fn()
    const refreshFromGesture = vi.fn()
    const base: MobilePushController = {
      subscribe: () => () => undefined, getSnapshot: () => snapshot,
      start: vi.fn(), stop: vi.fn(), refresh, prepare: vi.fn(), enableFromGesture: vi.fn(),
      disable: vi.fn(), updatePreferences: vi.fn(), sendTest: vi.fn(),
    }
    const withGesture = collectButtons(MobilePushSettings({ controller: { ...base, refreshFromGesture }, locale: 'en', switchComponent: switchProbe }))
    withGesture.find(button => button.label === 'Refresh settings')?.onClick?.()
    expect(refreshFromGesture).toHaveBeenCalledOnce()
    expect(refresh).not.toHaveBeenCalled()

    const withoutGesture = collectButtons(MobilePushSettings({ controller: base, locale: 'en', switchComponent: switchProbe }))
    withoutGesture.find(button => button.label === 'Refresh settings')?.onClick?.()
    expect(refresh).toHaveBeenCalledOnce()
  })
})
