import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApnsConfigView, ApnsEnrollment, ApnsEnrollmentResult, ApnsRegistrationView } from '../src/mobile-push/apns-contracts.js'
import { createMobileApnsController, detectApnsBridge, type ApnsBridgeStatus } from '../src/mobile-push/apns-client.js'
import type { MobileApnsBrowserApi } from '../src/mobile-push/browser-api.js'
import type { MobilePushEnvironment } from '../src/mobile-push/client.js'

const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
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

function fixture(initial: ApnsConfigView = { ...configured, registration }) {
  let visible = true
  let host = initial
  let locale: 'en' | 'zh-CN' = 'en'
  const bridge = {
    status: vi.fn<() => Promise<ApnsBridgeStatus>>(async () => status),
    requestPermissionAndToken: vi.fn<() => Promise<ApnsBridgeStatus>>(async () => status),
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
  }
  const controller = createMobileApnsController(api, bridge, environment)
  return { api, bridge, controller, host: () => host, setLocale: () => { locale = 'zh-CN' }, setVisible: (next: boolean) => { visible = next } }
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
