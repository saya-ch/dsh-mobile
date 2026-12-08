import { expect, it, vi } from 'vitest'
import { browserPushEnvironment, createMobilePushController, type BrowserPushManager, type MobilePushApiAdapter } from '../src/mobile-push/client.js'
import type { PushConfig, PushEnrollmentResult } from '../src/mobile-push/contracts.js'

const origin = 'https://mobile.example.test'
const scope = `${origin}/mobile-access/push/worker/`
const script = `${scope}sw.js`
const id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const preferences = { question: true, plan: true, approval: true, response: true, goal: true, failure: true }
const config: PushConfig = { available: true, publicKey: 'AQID', keyFingerprint: 'key', installationId: id, ownerGeneration: 0,
  registrationGeneration: 0, status: 'disabled', preferences }

class WorkerDouble extends EventTarget {
  constructor(readonly scriptURL = script, public state: ServiceWorkerState = 'installing') { super() }
  setState(state: ServiceWorkerState) { this.state = state; this.dispatchEvent(new Event('statechange')) }
}

class RegistrationDouble extends EventTarget {
  active: WorkerDouble | null = null
  installing: WorkerDouble | null = null
  waiting: WorkerDouble | null = null
  readonly update = vi.fn()
  constructor(readonly scope: string, readonly pushManager: BrowserPushManager) { super() }
  activate(worker: WorkerDouble) { this.active = worker; this.installing = null; worker.setState('activated') }
}

function fixture() {
  const subscription = {
    endpoint: 'https://fcm.googleapis.com/wp/test-endpoint', options: { applicationServerKey: new Uint8Array([1, 2, 3]) },
    toJSON: () => ({ endpoint: subscription.endpoint, keys: { p256dh: 'p256dh', auth: 'auth' } }),
    unsubscribe: vi.fn(async () => true),
  }
  const manager = { getSubscription: vi.fn(async () => null), subscribe: vi.fn(async () => subscription) }
  const registration = new RegistrationDouble(scope, manager)
  const installing = new WorkerDouble()
  registration.installing = installing
  let visible: RegistrationDouble | undefined
  const workers = {
    getRegistration: vi.fn(async (_url: string) => visible),
    register: vi.fn(async (_url: string, _options: RegistrationOptions) => (visible = registration)),
    get ready(): never { throw new Error('out-of-scope worker never controls the page') },
  }
  const view = {
    isSecureContext: true, location: { origin }, navigator: {
      userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36',
      userAgentData: { platform: 'Android', brands: [{ brand: 'Google Chrome', version: '130' }] },
      serviceWorker: workers,
    },
    PushManager: class {}, Notification: { permission: 'default' }, crypto: { randomUUID: () => id, subtle: globalThis.crypto.subtle },
    document: { documentElement: { lang: 'en' } }, matchMedia: () => ({ matches: false }), top: null as unknown, self: null as unknown,
  }
  view.top = view.self = view
  manager.subscribe.mockImplementation(async () => { view.Notification.permission = 'granted'; return subscription })
  const api: MobilePushApiAdapter = {
    getConfig: vi.fn(async () => config),
    enroll: vi.fn(async input => ({ registration: { ...input, scopeId: 'scope', deviceId: 'device', origin, generation: 1, enabled: true, health: 'ready' } } satisfies PushEnrollmentResult)),
    disable: vi.fn(async () => undefined), updatePreferences: vi.fn(async () => undefined), sendTest: vi.fn(async () => undefined),
  }
  return { registration, installing, workers, manager, api, subscription, view,
    setVisible: (value: RegistrationDouble) => { visible = value },
    controller: () => createMobilePushController(api, browserPushEnvironment(view as never)) }
}

it('requires a second user gesture after cold activation', async () => {
  const f = fixture()
  const controller = f.controller()
  controller.start()
  await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'prepare', channel: 'worker' }))
  expect(f.workers.getRegistration).toHaveBeenCalledExactlyOnceWith(scope)
  expect(f.workers.register).not.toHaveBeenCalled()
  await controller.enableFromGesture()
  expect(f.manager.subscribe).not.toHaveBeenCalled()
  const preparing = controller.prepare()
  await vi.waitFor(() => expect(f.workers.register).toHaveBeenCalledExactlyOnceWith(script, { scope }))
  expect(controller.getSnapshot().state).toBe('preparing')
  await controller.enableFromGesture()
  expect(f.manager.subscribe).not.toHaveBeenCalled()
  f.registration.activate(f.installing)
  await preparing
  expect(controller.getSnapshot().state).toBe('ready')
  expect(f.api.enroll).not.toHaveBeenCalled()
  const enabling = controller.enableFromGesture()
  expect(f.manager.subscribe).toHaveBeenCalledExactlyOnceWith({ userVisibleOnly: true, applicationServerKey: new Uint8Array([1, 2, 3]) })
  await enabling
  expect(f.api.enroll).toHaveBeenCalledTimes(1)
  expect(f.workers.register).toHaveBeenCalledTimes(1)
  controller.stop()
})

it('does not reuse or replace a foreign registration', async () => {
  const f = fixture()
  const { createMobilePushWorkerAdapter } = await import('../src/mobile-push/service-worker.js')
  const adapter = createMobilePushWorkerAdapter(f.workers as unknown as ServiceWorkerContainer, origin)
  const root = new RegistrationDouble(`${origin}/`, f.manager)
  root.activate(new WorkerDouble(`${origin}/unrelated.js`))
  f.setVisible(root)
  await expect(adapter.lookup()).resolves.toBeUndefined()
  const prepare = adapter.prepare(new AbortController().signal)
  await vi.waitFor(() => expect(f.workers.register).toHaveBeenCalledExactlyOnceWith(script, { scope }))
  f.registration.activate(f.installing)
  await expect(prepare).resolves.toBe(f.manager)
  const conflict = new RegistrationDouble(scope, f.manager)
  conflict.activate(new WorkerDouble(`${scope}unrelated.js`))
  f.setVisible(conflict)
  await expect(adapter.lookup()).rejects.toMatchObject({ code: 'push_worker_conflict' })
  await expect(adapter.prepare(new AbortController().signal)).rejects.toMatchObject({ code: 'push_worker_conflict' })
  expect(f.workers.register).toHaveBeenCalledTimes(1)
  expect(root.update).not.toHaveBeenCalled()
  expect(conflict.update).not.toHaveBeenCalled()
})

it('ignores late activation after disposal', async () => {
  const f = fixture()
  const controller = f.controller()
  controller.start()
  await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('prepare'))
  const preparing = controller.prepare()
  await vi.waitFor(() => expect(f.workers.register).toHaveBeenCalledTimes(1))
  const listener = vi.fn()
  controller.subscribe(listener)
  controller.stop()
  await preparing // must settle even though the actual worker has not activated
  f.registration.activate(f.installing)
  expect(listener).not.toHaveBeenCalled()
  expect(f.manager.subscribe).not.toHaveBeenCalled()
  expect(f.api.enroll).not.toHaveBeenCalled()
})

it('ends a stalled activation within ten seconds and does not register again on retry', async () => {
  const f = fixture()
  const { createMobilePushWorkerAdapter } = await import('../src/mobile-push/service-worker.js')
  const adapter = createMobilePushWorkerAdapter(f.workers as unknown as ServiceWorkerContainer, origin)
  vi.useFakeTimers()
  try {
    const first = expect(adapter.prepare(new AbortController().signal)).rejects.toMatchObject({ code: 'push_worker_timeout' })
    await vi.advanceTimersByTimeAsync(10_000)
    await first
    const next = adapter.prepare(new AbortController().signal)
    f.registration.activate(f.installing)
    await expect(next).resolves.toBe(f.manager)
    expect(f.workers.register).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

it.each([
  ['Android Chrome', 'Android', 'Google Chrome', false, false, false, 'prepare'],
  ['desktop Chrome', 'macOS', 'Google Chrome', false, false, false, 'unsupported'],
  ['other Android browser', 'Android', 'Chromium', false, false, false, 'unsupported'],
  ['unknown browser hints', '', '', false, false, false, 'unsupported'],
  ['Android WebView', 'Android', 'Google Chrome', true, false, false, 'unsupported'],
  ['native app', 'Android', 'Google Chrome', false, true, false, 'unsupported'],
  ['iOS current Home Screen', 'iOS', '', false, false, true, 'ready'],
  ['iOS old Home Screen', 'iOS', '', false, false, false, 'unsupported'],
  ['iOS tab', 'iOS', '', false, false, true, 'install'],
] as const)('keeps %s capabilities separate', async (name, platform, brand, webview, native, page, expected) => {
  const f = fixture()
  f.view.navigator.userAgentData = { platform, brands: brand ? [{ brand, version: '130' }] : [] }
  if (webview) f.view.navigator.userAgent = 'Mozilla/5.0 (Linux; Android 14; Device; wv) Version/4.0 Chrome/130.0.0.0 Mobile Safari/537.36'
  if (native) Object.assign(f.view, { __DSH_MOBILE_NATIVE__: {} })
  if (page) Object.assign(f.view, { pushManager: f.manager })
  if (name.includes('Home Screen')) Object.assign(f.view.navigator, { standalone: true })
  const controller = f.controller()
  controller.start()
  await vi.waitFor(() => expect(controller.getSnapshot().state).toBe(expected))
  expect(f.workers.register).not.toHaveBeenCalled()
  expect(f.workers.getRegistration).toHaveBeenCalledTimes(expected === 'prepare' ? 1 : 0)
  controller.stop()
})
