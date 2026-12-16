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
  const createController = (withStorage = true) => createMobileApnsController(api, bridge,
    withStorage ? environment : { ...environment, storage: undefined })
  return { api, bridge, controller: createController(), createController, host: () => host, writes, storedId: () => store.get('dsh-mobile-apns-installation'),
    setLocale: () => { locale = 'zh-CN' }, setVisible: (next: boolean) => { visible = next } }
}

function legacyMigrationFixture(legacyPreferences = { ...preferences, failure: false }) {
  const rows = new Map<string, ApnsRegistrationView>([[id, { ...registration, preferences: legacyPreferences, tokenDigest: digest(token) }]])
  let ownerEpoch = configured.ownerGeneration
  let generationFloor = 0
  const ownerGeneration = () => Math.max(ownerEpoch, generationFloor)
  const withdraw = (matches: (key: string) => boolean) => {
    const prior = ownerGeneration()
    for (const [key, row] of rows) {
      if (matches(key)) rows.set(key, { ...row, enabled: false, generation: Math.max(prior, row.generation) + 1 })
    }
    ownerEpoch = prior + 1
  }
  // Revocation advances the shared floor past the other device's removed row (generation
  // 20) and the known owner epochs, without modifying this still-authorized owner's rows.
  const revokeOtherDevice = () => { generationFloor = Math.max(generationFloor, ownerEpoch, 20) + 1 }
  const setup = fixture(configured, id)
  const { api, bridge } = setup
  bridge.status.mockResolvedValue(grantedBy(grant))
  bridge.requestPermissionAndToken.mockResolvedValue(grantedBy(grant))
  api.getConfig.mockImplementation(async installationId => {
    const row = rows.get(installationId)
    return { ...configured, ownerGeneration: ownerGeneration(), ...(row === undefined ? {} : { registration: row }) }
  })
  api.disable.mockImplementation(async ({ installationId, ifGeneration, ifOwnerGeneration }) => {
    const row = rows.get(installationId)
    if (ifOwnerGeneration !== undefined && (!row?.enabled || ifGeneration !== row.generation || ifOwnerGeneration !== ownerGeneration())) {
      throw Object.assign(new Error('push_conflict'), { code: 'push_conflict' })
    }
    if (ifGeneration === undefined || row?.generation === ifGeneration) withdraw(key => key === installationId)
    return { disabled: true }
  })
  api.enroll.mockImplementation(async value => {
    const row: ApnsRegistrationView = { ...registration,
      generation: Math.max(ownerGeneration(), rows.get(value.installationId)?.generation ?? 0) + 1,
      tokenDigest: digest(value.deviceToken), preferences: value.preferences, environment: value.environment }
    rows.set(value.installationId, row)
    return { ownerGeneration: ownerGeneration(), registration: row }
  })
  const revokeThisDevice = () => {
    generationFloor = Math.max(generationFloor, ownerEpoch, ...Array.from(rows.values(), row => row.generation)) + 1
    rows.clear()
    ownerEpoch = 0
  }
  return { ...setup, rows, legacyPreferences, revokeOtherDevice, revokeThisDevice, logoutOwner: () => withdraw(() => true) }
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

  it.each(['grant_save_failed', 'authorization_request_failed', 'registration_timeout'] as const)('accepts %s only in a tokenless, grant-free request reply', async error => {
    const reply = { ...status, permission: 'default', token: null, error } as const
    const postMessage = vi.fn(async (): Promise<unknown> => reply)
    const bridge = detectApnsBridge({ webkit: { messageHandlers: { dshMobilePush: { postMessage } } } } as unknown as Window)!
    expect(await bridge.requestPermissionAndToken()).toEqual(reply)
    expect(await bridge.status()).toEqual({ supported: false })
    expect(await bridge.retryRegistration?.()).toEqual({ supported: false })
    for (const invalid of [{ token }, { permission: 'granted' }, { permission: 'denied' }, { installationId: id }]) {
      postMessage.mockResolvedValueOnce({ ...reply, ...invalid })
      expect(await bridge.requestPermissionAndToken()).toEqual({ supported: false })
    }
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
  it.each([
    ['grant_save_failed', 'push.apns.grantSaveFailed', 'could not save', 'ready'],
    ['authorization_request_failed', 'push.apns.authorizationRequestFailed', 'could not request', 'repair'],
    ['registration_timeout', 'push.error.timeout', 'The request timed out', 'ready'],
    ['registration_timeout', 'push.error.timeout', 'The request timed out', 'repair'],
  ] as const)('keeps %s retryable without a Host write or new consent', async (error, message, copy, state) => {
    const repair = state === 'repair'
    const { controller, bridge, api, writes } = fixture(repair ? { ...configured, registration: { ...registration, health: 'repair-required' } } : configured)
    bridge.requestPermissionAndToken.mockResolvedValueOnce({ ...status, permission: 'default', token: null, error })
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe(state))
      const prior = controller.getSnapshot()
      await controller.enableFromGesture()
      expect(controller.getSnapshot()).toEqual({ ...prior, error: message })
      const rendered = JSON.stringify(MobilePushSettings({ controller, locale: 'en', switchComponent: () => createElement('button') }))
      expect(rendered).toContain(copy)
      expect(rendered).not.toContain(token)
      expect(writes).toEqual([])
      expect(api.enroll).not.toHaveBeenCalled()
      expect(api.disable).not.toHaveBeenCalled()
      expect(api.refreshToken).not.toHaveBeenCalled()
      if (repair) expect(rendered).toContain('Disable')
      await controller.enableFromGesture()
      expect(api.enroll).toHaveBeenCalledTimes(1)
      expect(controller.getSnapshot().state).toBe('enabled')
    } finally { controller.stop() }
  })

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

  it.each([400, 404, 409])('does not repeat the same stale token POST after a refresh on HTTP %s', async code => {
    const { controller, api } = fixture()
    api.refreshToken.mockRejectedValue(Object.assign(new Error('private error'), { code: 'apns_token_stale', status: code }))
    controller.start()
    try {
      await vi.waitFor(() => expect(api.getConfig).toHaveBeenCalledTimes(2))
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', error: 'push.apns.refreshFailed' }))
      expect(api.refreshToken).toHaveBeenCalledExactlyOnceWith(input)
      const publish = vi.fn()
      const unsubscribe = controller.subscribe(publish)
      try {
        controller.refresh()
        // A third Host read alone would not prove the digest check finished.
        await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce())
        expect(api.getConfig).toHaveBeenCalledTimes(3)
        expect(api.refreshToken).toHaveBeenCalledExactlyOnceWith(input)
        expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', error: 'push.apns.refreshFailed' })
      } finally { unsubscribe() }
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
      expect(controller.getSnapshot()).toMatchObject({ state: 'disabled', canDisable: false })
      expect(controller.getSnapshot().testInFlight).toBeUndefined()
      held.resolve({ accepted: true })
      await sending
      expect(controller.getSnapshot()).toMatchObject({ state: 'disabled', canDisable: false })
      expect(controller.getSnapshot().error).toBeUndefined()
    } finally { controller.stop() }
  })

  it.each(['accepts', 'rejects'] as const)('keeps Test busy after a failed Disable until the first request %s', async outcome => {
    const { controller, api, host } = fixture({ ...configured, registration: { ...registration, tokenDigest: digest(token) } })
    const held = deferred<void>()
    api.sendTest.mockImplementationOnce(async () => {
      await held.promise
      if (outcome === 'rejects') throw new Error('private test failure')
      return { accepted: true }
    })
    api.disable.mockRejectedValueOnce(new Error('private disable failure'))
    controller.start()
    let sending: Promise<void> | undefined
    let reentered: Promise<void> | undefined
    let triedReentry = false
    const unsubscribe = controller.subscribe(() => {
      // Read-back publishes before the Disable writer releases its own lock.
      if (!triedReentry && controller.getSnapshot().testInFlight && controller.getSnapshot().error === 'push.error.generic') {
        triedReentry = true
        reentered = controller.disable()
      }
    })
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('enabled'))
      sending = controller.sendTest()
      expect(api.sendTest).toHaveBeenCalledExactlyOnceWith({ installationId: id })
      await controller.disable()
      expect(host().registration?.enabled).toBe(true)
      expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', canDisable: true, error: 'push.error.generic', testInFlight: true })
      expect(reentered).toBeDefined()
      await reentered
      expect(api.disable).toHaveBeenCalledOnce()

      const changed = { ...preferences, approval: !preferences.approval }
      await controller.updatePreferences(changed)
      await controller.sendTest()
      expect(api.updatePreferences).not.toHaveBeenCalled()
      expect(api.sendTest).toHaveBeenCalledOnce()

      held.resolve()
      await sending
      expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', canDisable: true, error: 'push.error.generic' })
      expect(controller.getSnapshot().testInFlight).toBeUndefined()
      await controller.updatePreferences(changed)
      expect(host().registration?.preferences).toEqual(changed)
      await controller.sendTest()
      expect(api.sendTest).toHaveBeenCalledTimes(2)
    } finally {
      unsubscribe(); controller.stop(); held.resolve(); await sending; await reentered
    }
  })

  it('does not republish through a pending Disable read-back when the superseded Test settles first', async () => {
    const { controller, api, host } = fixture({ ...configured, registration: { ...registration, tokenDigest: digest(token) } })
    const testReply = deferred<{ readonly accepted: true }>()
    const readBack = deferred<ApnsConfigView>()
    api.sendTest.mockReturnValueOnce(testReply.promise)
    api.disable.mockRejectedValueOnce(new Error('private disable failure'))
    let sending: Promise<void> | undefined
    let disabling: Promise<void> | undefined
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('enabled'))
      api.getConfig.mockReturnValueOnce(readBack.promise)
      sending = controller.sendTest()
      disabling = controller.disable()
      await vi.waitFor(() => expect(api.getConfig).toHaveBeenCalledTimes(2))
      const pending = controller.getSnapshot()
      expect(pending.state).toBe('pending')
      testReply.resolve({ accepted: true })
      await sending
      expect(controller.getSnapshot()).toBe(pending)
      readBack.resolve(host())
      await disabling
      expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', error: 'push.error.generic' })
      expect(controller.getSnapshot().testInFlight).toBeUndefined()
    } finally {
      controller.stop(); testReply.resolve({ accepted: true }); readBack.resolve(host()); await sending; await disabling
    }
  })

  it.each(['resolves', 'rejects'] as const)('releases Test controls after a failed Disable before the stale Test read-back %s', async outcome => {
    const { controller, api, host } = fixture({ ...configured, registration: { ...registration, tokenDigest: digest(token) } })
    const readBack = deferred<void>()
    const next = deferred<{ readonly accepted: true }>()
    const stale = { ...host(), registration: { ...host().registration!, enabled: false } }
    api.sendTest.mockRejectedValueOnce(Object.assign(new Error('private test failure'), { code: 'rate_limited' }))
      .mockReturnValueOnce(next.promise)
    api.disable.mockRejectedValueOnce(new Error('private disable failure'))
    let sending: Promise<void> | undefined
    let newSend: Promise<void> | undefined
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('enabled'))
      api.getConfig.mockImplementationOnce(async () => {
        await readBack.promise
        if (outcome === 'rejects') throw new Error('private read-back failure')
        return stale
      })
      sending = controller.sendTest()
      await vi.waitFor(() => expect(api.getConfig).toHaveBeenCalledTimes(2))

      await controller.disable()
      expect(api.disable).toHaveBeenCalledExactlyOnceWith({ installationId: id })
      expect(api.getConfig).toHaveBeenCalledTimes(3)
      expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', canDisable: true, error: 'push.error.generic' })
      expect(controller.getSnapshot().testInFlight).toBeUndefined()
      const changed = { ...preferences, approval: !preferences.approval }
      await controller.updatePreferences(changed)
      expect(host().registration?.preferences).toEqual(changed)

      newSend = controller.sendTest()
      expect(api.sendTest).toHaveBeenCalledTimes(2)
      const busy = controller.getSnapshot()
      expect(busy).toMatchObject({ state: 'enabled', preferences: changed, testInFlight: true })
      expect(busy.error).toBeUndefined()
      readBack.resolve()
      await sending
      expect(controller.getSnapshot()).toBe(busy)

      next.resolve({ accepted: true })
      await newSend
      expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', preferences: changed, error: 'push.test.accepted' })
      expect(controller.getSnapshot().testInFlight).toBeUndefined()
    } finally {
      controller.stop(); readBack.resolve(); next.resolve({ accepted: true }); await sending; await newSend
    }
  })

  it('does not clear a new Test after stop and restart when the old Test settles', async () => {
    const { controller, api } = fixture({ ...configured, registration: { ...registration, tokenDigest: digest(token) } })
    const old = deferred<{ readonly accepted: true }>()
    const next = deferred<{ readonly accepted: true }>()
    api.sendTest.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise)
    let sending: Promise<void> | undefined
    let newSend: Promise<void> | undefined
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('enabled'))
      sending = controller.sendTest()
      controller.stop(); controller.start()
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', canDisable: true }))
      expect(controller.getSnapshot().testInFlight).toBeUndefined()
      newSend = controller.sendTest()
      old.resolve({ accepted: true })
      await sending
      expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', testInFlight: true })
      expect(controller.getSnapshot().error).toBeUndefined()
      next.resolve({ accepted: true })
      await newSend
      expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', error: 'push.test.accepted' })
      expect(controller.getSnapshot().testInFlight).toBeUndefined()
    } finally {
      controller.stop(); old.resolve({ accepted: true }); next.resolve({ accepted: true }); await sending; await newSend
    }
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

  it('refreshes a changed token on the stored id without prompting or reenrolling when status omits installationId', async () => {
    const { controller, api, bridge, storedId, writes } = fixture({ ...configured, registration }, id)
    bridge.status.mockResolvedValue({ supported: true, permission: 'granted', token, bundleId, environment: 'sandbox' })
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', canDisable: true }))
      expect(api.getConfig).toHaveBeenCalledExactlyOnceWith(id)
      expect(api.refreshToken).toHaveBeenCalledExactlyOnceWith(input)
      expect(api.enroll).not.toHaveBeenCalled()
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
    const { controller, api, storedId, rows } = legacyMigrationFixture(preferences)
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true, preferences }))
      await controller.disable()
      expect(api.disable).toHaveBeenCalledExactlyOnceWith({ installationId: id })
      expect(rows.get(id)).toMatchObject({ enabled: false, preferences })
      expect(storedId()).toBe(grant)
      expect(controller.getSnapshot()).toMatchObject({ state: 'ready', canDisable: false })
    } finally { controller.stop() }
  })

  it('explicit Repair on a legacy row disables the old row before enrolling the grant, then adopts the grant id', async () => {
    const order: string[] = []
    const { controller, api, bridge, storedId } = legacyMigrationFixture(preferences)
    bridge.status.mockResolvedValue({ supported: true, permission: 'default', token: null, bundleId, environment: 'sandbox' })
    const disable = api.disable.getMockImplementation()!
    const enroll = api.enroll.getMockImplementation()!
    api.disable.mockImplementationOnce(async value => { order.push(`disable:${value.installationId}`); return disable(value) })
    api.enroll.mockImplementationOnce(async value => {
      order.push(`enroll:${value.installationId}`)
      return enroll(value)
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
    const { controller, api, bridge, rows, storedId } = legacyMigrationFixture(preferences)
    bridge.status.mockResolvedValue({ supported: true, permission: 'default', token: null, bundleId, environment: 'sandbox' })
    bridge.requestPermissionAndToken.mockImplementation(async () => {
      bridge.status.mockResolvedValue(grantedBy(grant))
      return grantedBy(grant)
    })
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
      await controller.enableFromGesture()
      expect(api.disable).toHaveBeenLastCalledWith({ installationId: id, ifGeneration: 7, ifOwnerGeneration: 5 })
      expect(api.enroll).toHaveBeenCalledExactlyOnceWith({ ...input, installationId: grant, preferences, locale: 'en' })
      expect(rows.get(id)?.enabled).toBe(false)
      expect(rows.get(grant)?.enabled).toBe(true)
      expect(storedId()).toBe(grant)
      expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', canDisable: true, preferences })
    } finally { controller.stop() }
  })

  it('disconnect while legacy disable is in flight neither starts enroll nor adopts the grant after teardown', async () => {
    const disabling = deferred<{ readonly disabled: true }>()
    const { controller, api, storedId } = legacyMigrationFixture()
    const disable = api.disable.getMockImplementation()!
    api.disable.mockImplementationOnce(async value => {
      await disable(value)
      return disabling.promise
    })
    controller.start()
    let repairing: Promise<void> | undefined
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true }))
      repairing = controller.enableFromGesture()
      await vi.waitFor(() => expect(api.disable).toHaveBeenCalledExactlyOnceWith({ installationId: id, ifGeneration: 7, ifOwnerGeneration: 5 }))
      controller.stop()
      disabling.resolve({ disabled: true })
      await repairing
      expect(api.enroll).not.toHaveBeenCalled()
      expect(storedId()).toBe(id)
      // On remount, the legacy row is already disabled so no ghost row or Repair loop remains.
      controller.start()
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'ready', canDisable: false }))
      expect(api.enroll).not.toHaveBeenCalled()
    } finally {
      controller.stop()
      disabling.resolve({ disabled: true })
      await repairing
    }
  })

  it.each(['same controller', 'new controller', 'without Storage'] as const)('retries a failed legacy migration without resetting choices (%s)', async mode => {
    const { api, bridge, createController, rows, storedId, writes, legacyPreferences } = legacyMigrationFixture()
    const withStorage = mode !== 'without Storage'
    const first = createController(withStorage)
    let retry = first
    if (!withStorage) bridge.status.mockResolvedValueOnce({ ...status, permission: 'default', token: null })
    api.enroll.mockRejectedValueOnce(Object.assign(new Error('raw server message'), { code: 'apns_bundle_mismatch' }))
    first.start()
    try {
      await vi.waitFor(() => expect(first.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true }))
      await first.enableFromGesture()
      expect(rows.get(id)).toMatchObject({ enabled: false, preferences: legacyPreferences })
      expect(rows.has(grant)).toBe(false)
      expect(storedId()).toBe(withStorage ? grant : id)
      expect(first.getSnapshot()).toMatchObject({ state: 'ready', canDisable: false, error: 'push.apns.mismatch' })
      if (mode === 'new controller') {
        first.stop()
        retry = createController()
        retry.start()
        await vi.waitFor(() => expect(retry.getSnapshot()).toMatchObject({ state: 'ready', canDisable: false }))
      }
      expect(bridge.requestPermissionAndToken).toHaveBeenCalledTimes(1)
      expect(api.enroll).toHaveBeenCalledTimes(1)
      expect(api.refreshToken).not.toHaveBeenCalled()
      await retry.enableFromGesture()
      expect(api.enroll.mock.calls.map(([x]) => x.preferences.failure)).toEqual([false, false])
      expect(api.disable).toHaveBeenCalledExactlyOnceWith({ installationId: id, ifGeneration: 7, ifOwnerGeneration: 5 })
      expect([...rows].filter(([, row]) => row.enabled).map(([key]) => key)).toEqual([grant])
      expect(retry.getSnapshot()).toMatchObject({ state: 'enabled', canDisable: true, preferences: legacyPreferences })
      expect(writes.every(value => !value.includes(token))).toBe(true)
      if (!withStorage) expect(writes).toEqual([])
    } finally { first.stop(); retry.stop() }
  })

  it('recovers legacy choices after a committed disable loses its reply', async () => {
    const { api, controller, createController, rows, storedId, legacyPreferences } = legacyMigrationFixture()
    const remounted = createController()
    const disable = api.disable.getMockImplementation()!
    api.disable.mockImplementationOnce(async input => {
      await disable(input)
      throw Object.assign(new Error('private transport text'), { code: 'request_timeout' })
    })
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('repair'))
      await controller.enableFromGesture()
      expect(controller.getSnapshot()).toMatchObject({ state: 'ready', canDisable: false, error: 'push.error.timeout' })
      expect(rows.get(id)?.enabled).toBe(false)
      expect(storedId()).toBe(id)
      controller.stop()
      remounted.start()
      await vi.waitFor(() => expect(remounted.getSnapshot()).toMatchObject({ state: 'ready', canDisable: false }))
      expect(api.enroll).not.toHaveBeenCalled()
      await remounted.enableFromGesture()
      expect(api.enroll).toHaveBeenCalledExactlyOnceWith({ ...input, installationId: grant, locale: 'en', preferences: legacyPreferences })
      expect(api.disable).toHaveBeenCalledExactlyOnceWith({ installationId: id, ifGeneration: 7, ifOwnerGeneration: 5 })
      expect([...rows].filter(([, row]) => row.enabled).map(([key]) => key)).toEqual([grant])
    } finally { controller.stop(); remounted.stop() }
  })

  it('keeps one retirement generation when two Repair attempts overlap across controllers', async () => {
    const { api, controller, createController, rows } = legacyMigrationFixture()
    const disable = api.disable.getMockImplementation()!
    const firstEntered = deferred<void>()
    const secondEntered = deferred<void>()
    const releaseFirst = deferred<void>()
    const firstFinished = deferred<void>()
    api.disable.mockImplementationOnce(async value => {
      firstEntered.resolve()
      try { await releaseFirst.promise; return await disable(value) }
      finally { firstFinished.resolve() }
    }).mockImplementationOnce(async value => {
      secondEntered.resolve()
      await firstFinished.promise
      return disable(value)
    })
    const remounted = createController()
    let first: Promise<void> | undefined
    let second: Promise<void> | undefined
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('repair'))
      first = controller.enableFromGesture()
      await Promise.race([firstEntered.promise, first.then(() => { throw new Error('First Repair never sent Disable') })])
      controller.stop()
      remounted.start()
      await vi.waitFor(() => expect(remounted.getSnapshot().state).toBe('repair'))
      second = remounted.enableFromGesture()
      await Promise.race([secondEntered.promise, second.then(() => { throw new Error('Second Repair never sent Disable') })])
      releaseFirst.resolve()
      await first
      await second
      expect(remounted.getSnapshot()).toMatchObject({ state: 'ready', error: 'push.error.generic' })
      expect(api.enroll).not.toHaveBeenCalled()

      await remounted.enableFromGesture()
      expect(api.enroll.mock.calls.map(([x]) => x.preferences.failure)).toEqual([false])
      expect(rows.get(id)).toMatchObject({ enabled: false, generation: 8 })
      expect([...rows].filter(([, row]) => row.enabled).map(([key]) => key)).toEqual([grant])
    } finally {
      controller.stop(); remounted.stop()
      releaseFirst.resolve()
      await first
      await second
    }
  })

  it('does not enroll if retirement lost a generation race and the legacy row is still enabled', async () => {
    const { api, controller, rows } = legacyMigrationFixture()
    const disable = api.disable.getMockImplementation()!
    const latest = { ...rows.get(id)!, generation: 8, preferences: { ...preferences, plan: false } }
    api.disable.mockImplementationOnce(async value => { rows.set(id, latest); return disable(value) })
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true }))
      await controller.enableFromGesture()
      expect(api.enroll).not.toHaveBeenCalled()
      expect(rows.get(id)).toEqual(latest)
      expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true, preferences: latest.preferences, error: 'push.error.generic' })
    } finally { controller.stop() }
  })

  it('keeps a migration hint inert while the native grant is temporarily unavailable', async () => {
    const { api, bridge, controller, createController } = legacyMigrationFixture()
    const remounted = createController()
    api.enroll.mockRejectedValueOnce(new Error('Enrollment never reached the Host'))
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('repair'))
      await controller.enableFromGesture()
      expect(controller.getSnapshot().state).toBe('ready')
      controller.stop()

      bridge.status.mockResolvedValueOnce({ ...status, permission: 'default', token: null })
      api.getConfig.mockClear()
      remounted.start()
      await vi.waitFor(() => expect(remounted.getSnapshot()).toMatchObject({ state: 'ready', permission: 'default' }))
      expect(api.getConfig).toHaveBeenCalledExactlyOnceWith(grant)
      expect(api.enroll).toHaveBeenCalledTimes(1)
      remounted.refresh()
      await vi.waitFor(() => expect(remounted.getSnapshot()).toMatchObject({ state: 'ready', permission: 'granted' }))
      expect(api.enroll).toHaveBeenCalledTimes(1)
      await remounted.enableFromGesture()
      expect(api.enroll.mock.calls.map(([x]) => x.preferences.failure)).toEqual([false, false])
    } finally { controller.stop(); remounted.stop() }
  })

  it.each(['acknowledged', 'reply lost'] as const)('does not resume migration after explicit Disable (%s)', async receipt => {
    const { api, controller, createController, rows } = legacyMigrationFixture()
    const disable = api.disable.getMockImplementation()!
    api.disable.mockRejectedValueOnce(new Error('Repair Disable never reached the Host'))
    api.disable.mockImplementationOnce(async value => {
      const result = await disable(value)
      if (receipt === 'reply lost') throw Object.assign(new Error('private transport text'), { code: 'request_timeout' })
      return result
    })
    let remounted: MobilePushController | undefined
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true }))
      await controller.enableFromGesture()
      expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true, error: 'push.error.generic' })
      expect(rows.get(id)?.enabled).toBe(true)
      expect(api.enroll).not.toHaveBeenCalled()

      await controller.disable()
      expect(controller.getSnapshot()).toMatchObject({ state: 'ready', canDisable: false })
      expect(controller.getSnapshot().error).toBe(receipt === 'reply lost' ? 'push.error.timeout' : undefined)
      expect(rows.get(id)?.enabled).toBe(false)
      expect(rows.has(grant)).toBe(false)

      controller.stop()
      remounted = createController()
      remounted.start()
      await vi.waitFor(() => expect(remounted!.getSnapshot()).toMatchObject({ state: 'ready', canDisable: false }))
      expect(api.enroll).not.toHaveBeenCalled()
      await remounted.enableFromGesture()
      expect(api.enroll).toHaveBeenCalledExactlyOnceWith({ ...input, installationId: grant, locale: 'en', preferences: DEFAULT_PUSH_PREFERENCES })
      expect(api.disable.mock.calls).toEqual([[{ installationId: id, ifGeneration: 7, ifOwnerGeneration: 5 }], [{ installationId: id }]])
      expect([...rows].filter(([, row]) => row.enabled).map(([key]) => key)).toEqual([grant])
    } finally { controller.stop(); remounted?.stop() }
  })

  it('does not withdraw or clear the hint when a listener stops explicit Disable before dispatch', async () => {
    const { api, controller, rows, writes } = legacyMigrationFixture()
    api.disable.mockRejectedValueOnce(new Error('Repair Disable never reached the Host'))
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('repair'))
      await controller.enableFromGesture()
      const before = [...writes]
      const unsubscribe = controller.subscribe(() => { if (controller.getSnapshot().state === 'pending') controller.stop() })
      try { await controller.disable() } finally { unsubscribe() }
      expect(api.disable).toHaveBeenCalledExactlyOnceWith({ installationId: id, ifGeneration: 7, ifOwnerGeneration: 5 })
      expect(api.enroll).not.toHaveBeenCalled()
      expect(rows.get(id)?.enabled).toBe(true)
      expect(writes).toEqual(before)
    } finally { controller.stop() }
  })

  it('uses a committed target row’s newer choices over the pending legacy migration', async () => {
    const { api, controller, rows, legacyPreferences } = legacyMigrationFixture()
    api.enroll.mockRejectedValueOnce(new Error('private transport text'))
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('repair'))
      await controller.enableFromGesture()
      expect(controller.getSnapshot().state).toBe('ready')
      // The target can appear after the failed write's read-back (e.g. another page enrolls).
      const targetPreferences = { ...legacyPreferences, approval: true, plan: false }
      rows.set(grant, { ...registration, preferences: targetPreferences, tokenDigest: digest(token) })
      await controller.enableFromGesture()
      expect(api.enroll).toHaveBeenLastCalledWith({ ...input, installationId: grant, locale: 'en', preferences: targetPreferences })
      expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', preferences: targetPreferences })
      expect(api.disable).toHaveBeenCalledExactlyOnceWith({ installationId: id, ifGeneration: 7, ifOwnerGeneration: 5 })
    } finally { controller.stop() }
  })

  it('reads back a committed enrollment after its reply is lost, without re-enrolling', async () => {
    const { api, controller, createController, legacyPreferences, rows } = legacyMigrationFixture()
    const remounted = createController()
    const enroll = api.enroll.getMockImplementation()!
    api.enroll.mockImplementationOnce(async value => {
      await enroll(value)
      throw Object.assign(new Error('private transport text'), { code: 'request_timeout' })
    })
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('repair'))
      await controller.enableFromGesture()
      expect(controller.getSnapshot()).toMatchObject({ state: 'enabled', preferences: legacyPreferences, error: 'push.error.timeout' })
      controller.stop()
      remounted.start()
      await vi.waitFor(() => expect(remounted.getSnapshot()).toMatchObject({ state: 'enabled', preferences: legacyPreferences }))
      expect(remounted.getSnapshot().error).toBeUndefined()
      expect(api.enroll).toHaveBeenCalledTimes(1)
      expect([...rows].filter(([, row]) => row.enabled).map(([key]) => key)).toEqual([grant])
    } finally { controller.stop(); remounted.stop() }
  })

  it('never carries pending migration choices to a different grant returned by a later gesture', async () => {
    const { api, bridge, controller, rows } = legacyMigrationFixture()
    const otherGrant = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    api.enroll.mockRejectedValueOnce(new Error('private transport text'))
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('repair'))
      await controller.enableFromGesture()
      expect(controller.getSnapshot().state).toBe('ready')
      bridge.requestPermissionAndToken.mockResolvedValue(grantedBy(otherGrant))
      await controller.enableFromGesture()
      expect(api.enroll.mock.calls.map(([x]) => [x.installationId, x.preferences.failure])).toEqual([[grant, false], [otherGrant, true]])
      expect([...rows].filter(([, row]) => row.enabled).map(([key]) => key)).toEqual([otherGrant])
    } finally { controller.stop() }
  })

  it('does not replace an enabled native grant if a bridge returns a different grant during its Repair', async () => {
    const { api, bridge, controller } = fixture({ ...configured, registration: { ...registration, health: 'repair-required' } }, grant)
    bridge.status.mockResolvedValue(grantedBy(grant))
    bridge.requestPermissionAndToken.mockResolvedValue(grantedBy('cccccccc-cccc-4ccc-8ccc-cccccccccccc'))
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true }))
      await controller.enableFromGesture()
      expect(api.disable).not.toHaveBeenCalled()
      expect(api.enroll).not.toHaveBeenCalled()
      expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true, error: 'push.error.generic' })
    } finally { controller.stop() }
  })

  it('retires a still-enabled legacy row without carrying a different pending grant’s choices', async () => {
    const { api, bridge, controller, createController, rows } = legacyMigrationFixture()
    const remounted = createController()
    const otherGrant = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    api.disable.mockRejectedValueOnce(new Error('private transport text'))
    api.enroll.mockRejectedValueOnce(new Error('private transport text'))
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('repair'))
      await controller.enableFromGesture()
      expect(rows.get(id)?.enabled).toBe(true)
      expect(api.enroll).not.toHaveBeenCalled()
      controller.stop()
      bridge.status.mockResolvedValue(grantedBy(otherGrant))
      bridge.requestPermissionAndToken.mockResolvedValue(grantedBy(otherGrant))
      remounted.start()
      await vi.waitFor(() => expect(remounted.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true }))
      await remounted.enableFromGesture()
      expect(remounted.getSnapshot().state).toBe('ready')
      await remounted.enableFromGesture()
      expect(api.enroll.mock.calls.map(([x]) => [x.installationId, x.preferences.failure])).toEqual([[otherGrant, true], [otherGrant, true]])
      expect([...rows].filter(([, row]) => row.enabled).map(([key]) => key)).toEqual([otherGrant])
    } finally { controller.stop(); remounted.stop() }
  })

  it.each(['before gesture target read', 'before retirement read-back', 'before enrollment failure read-back', 'before remount'] as const)('keeps retired source choices when an unrelated device is revoked %s', async when => {
    const { api, controller, createController, rows, revokeOtherDevice } = legacyMigrationFixture()
    const disable = api.disable.getMockImplementation()!
    api.disable.mockImplementationOnce(async value => {
      const result = await disable(value)
      if (when === 'before retirement read-back') revokeOtherDevice()
      return result
    })
    api.enroll.mockImplementationOnce(async () => {
      if (when === 'before enrollment failure read-back') revokeOtherDevice()
      throw new Error('Enrollment never reached the Host')
    })
    const remounted = createController()
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('repair'))
      if (when === 'before gesture target read') revokeOtherDevice()
      await controller.enableFromGesture()
      expect(controller.getSnapshot()).toMatchObject({ state: 'ready', canDisable: false })
      expect(api.enroll).toHaveBeenCalledTimes(1)
      expect(rows.get(id)).toMatchObject({ enabled: false, generation: when === 'before gesture target read' ? 22 : 8 })
      if (when === 'before remount') revokeOtherDevice()
      controller.stop()
      remounted.start()
      await vi.waitFor(() => expect(remounted.getSnapshot()).toMatchObject({ state: 'ready', canDisable: false }))
      expect(api.enroll).toHaveBeenCalledTimes(1)
      await remounted.enableFromGesture()
      expect(api.enroll.mock.calls.map(([x]) => x.preferences.failure)).toEqual([false, false])
      expect(api.disable).toHaveBeenCalledExactlyOnceWith({ installationId: id, ifGeneration: 7, ifOwnerGeneration: when === 'before gesture target read' ? 21 : 5 })
      expect([...rows].filter(([, row]) => row.enabled).map(([key]) => key)).toEqual([grant])
    } finally { controller.stop(); remounted.stop() }
  })

  it('does not resume migration if an actual withdrawal precedes the gesture target read', async () => {
    const { api, controller, rows, logoutOwner } = legacyMigrationFixture()
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('repair'))
      logoutOwner()
      await controller.enableFromGesture()
      expect(api.enroll).not.toHaveBeenCalled()
      expect(api.disable).not.toHaveBeenCalled()
      expect(rows.get(id)).toMatchObject({ enabled: false, generation: 8 })
      expect(controller.getSnapshot()).toMatchObject({ state: 'ready', canDisable: false, error: 'push.error.generic' })
    } finally { controller.stop() }
  })

  it.each(['commit with lost reply', 'conflict after logout'])('settles an overlapping Repair before the first conflict: %s', async outcome => {
    const { api, controller, createController, legacyPreferences, logoutOwner } = legacyMigrationFixture()
    const other = createController()
    const disable = api.disable.getMockImplementation()!
    const entered = deferred<void>()
    const release = deferred<void>()
    api.disable.mockImplementationOnce(async value => { entered.resolve(); await release.promise; return disable(value) })
      .mockImplementationOnce(async value => {
        if (outcome === 'conflict after logout') logoutOwner()
        await disable(value)
        throw Object.assign(new Error('reply lost'), { code: 'request_timeout' })
      })
    controller.start(); other.start()
    let first: Promise<void> | undefined
    try {
      await vi.waitFor(() => expect([controller.getSnapshot().state, other.getSnapshot().state]).toEqual(['repair', 'repair']))
      first = controller.enableFromGesture()
      await Promise.race([entered.promise, first.then(() => { throw new Error('First Repair never sent Disable') })])
      await other.enableFromGesture()
      expect(other.getSnapshot()).toMatchObject({ state: 'ready', error: outcome === 'conflict after logout' ? 'push.error.generic' : 'push.error.timeout' })
      release.resolve()
      await first
      expect(api.enroll).not.toHaveBeenCalled()
      await other.enableFromGesture()
      const expected = outcome === 'conflict after logout' ? DEFAULT_PUSH_PREFERENCES : legacyPreferences
      expect(api.enroll).toHaveBeenCalledExactlyOnceWith({ ...input, installationId: grant, locale: 'en', preferences: expected })
    } finally { controller.stop(); other.stop(); release.resolve(); await first }
  })

  it.each(['committed', 'logout'])('does not recover from an in-flight retirement before a remounted controller learns the result (%s)', async outcome => {
    const { api, controller, createController, logoutOwner, legacyPreferences } = legacyMigrationFixture()
    const other = createController()
    const disable = api.disable.getMockImplementation()!
    const entered = deferred<void>()
    const release = deferred<void>()
    api.disable.mockImplementationOnce(async value => {
      if (outcome === 'logout') logoutOwner()
      try { return await disable(value) }
      finally { entered.resolve(); await release.promise }
    })
    let first: Promise<void> | undefined
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('repair'))
      first = controller.enableFromGesture()
      await Promise.race([entered.promise, first.then(() => { throw new Error('Repair never sent Disable') })])
      controller.stop()
      other.start()
      await vi.waitFor(() => expect(other.getSnapshot().state).toBe('ready'))
      await other.enableFromGesture()
      expect(api.enroll).not.toHaveBeenCalled()
      expect(other.getSnapshot()).toMatchObject({ state: 'ready', error: 'push.error.generic' })
      release.resolve()
      await first
      expect(api.enroll).not.toHaveBeenCalled()
      await other.enableFromGesture()
      const expected = outcome === 'logout' ? DEFAULT_PUSH_PREFERENCES : legacyPreferences
      expect(api.enroll).toHaveBeenCalledExactlyOnceWith({ ...input, installationId: grant, locale: 'en', preferences: expected })
    } finally { controller.stop(); other.stop(); release.resolve(); await first }
  })

  it.each(['active', 'stopped'])('does not attribute a racing explicit logout to a rejected Repair even at the same successor (%s)', async state => {
    const { api, controller, createController, rows, logoutOwner } = legacyMigrationFixture()
    const remounted = createController()
    const disable = api.disable.getMockImplementation()!
    api.disable.mockImplementationOnce(async value => {
      logoutOwner()
      if (state === 'stopped') controller.stop()
      return disable(value)
    })
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('repair'))
      await controller.enableFromGesture()
      expect(rows.get(id)).toMatchObject({ enabled: false, generation: 8 })
      expect(api.enroll).not.toHaveBeenCalled()
      controller.stop()
      remounted.start()
      await vi.waitFor(() => expect(remounted.getSnapshot().state).toBe('ready'))
      expect(api.enroll).not.toHaveBeenCalled()
      await remounted.enableFromGesture()
      expect(api.enroll).toHaveBeenCalledExactlyOnceWith({ ...input, installationId: grant, locale: 'en', preferences: DEFAULT_PUSH_PREFERENCES })
    } finally { controller.stop(); remounted.stop() }
  })

  it('leaves source choices intact for explicit retry if the floor rises during in-flight Repair Disable', async () => {
    const { api, controller, createController, revokeOtherDevice, rows, legacyPreferences } = legacyMigrationFixture()
    const remounted = createController()
    const entered = deferred<void>()
    const release = deferred<void>()
    const disable = api.disable.getMockImplementation()!
    api.disable.mockImplementationOnce(async value => { entered.resolve(); await release.promise; return disable(value) })
    let repair: Promise<void> | undefined
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('repair'))
      repair = controller.enableFromGesture()
      await Promise.race([entered.promise, repair.then(() => { throw new Error('Repair never sent Disable') })])
      revokeOtherDevice()
      release.resolve()
      await repair
      expect(rows.get(id)).toMatchObject({ enabled: true, generation: 7, preferences: legacyPreferences })
      expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true, error: 'push.error.generic' })
      controller.stop()
      remounted.start()
      await vi.waitFor(() => expect(remounted.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true }))
      expect(api.enroll).not.toHaveBeenCalled()
      expect(rows.has(grant)).toBe(false)
      await remounted.enableFromGesture()
      expect(api.disable).toHaveBeenLastCalledWith({ installationId: id, ifGeneration: 7, ifOwnerGeneration: 21 })
      expect(rows.get(id)).toMatchObject({ enabled: false, generation: 22 })
      expect(api.enroll).toHaveBeenCalledExactlyOnceWith({ ...input, installationId: grant, locale: 'en', preferences: legacyPreferences })
    } finally {
      controller.stop(); remounted.stop()
      release.resolve()
      await repair
    }
  })

  it('does not enroll from a held retirement read after another controller explicitly clears the hint', async () => {
    const { api, controller, createController, rows } = legacyMigrationFixture()
    const withdrawing = createController()
    const sourceRead = deferred<void>()
    const release = deferred<void>()
    const disable = api.disable.getMockImplementation()!
    const getConfig = api.getConfig.getMockImplementation()!
    api.disable.mockImplementationOnce(async value => {
      const result = await disable(value)
      api.getConfig.mockImplementationOnce(async installationId => {
        const captured = await getConfig(installationId)
        sourceRead.resolve()
        await release.promise
        return captured
      })
      return result
    })
    controller.start(); withdrawing.start()
    let repair: Promise<void> | undefined
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('repair'))
      await vi.waitFor(() => expect(withdrawing.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true }))
      repair = controller.enableFromGesture()
      await Promise.race([sourceRead.promise, repair.then(() => { throw new Error('Repair never read the retired source') })])
      await withdrawing.disable()
      expect(withdrawing.getSnapshot()).toMatchObject({ state: 'ready', canDisable: false })
      release.resolve()
      await repair
      expect(api.enroll).not.toHaveBeenCalled()
      expect(rows.get(id)).toMatchObject({ enabled: false, generation: 9 })
      expect(rows.has(grant)).toBe(false)
    } finally {
      controller.stop(); withdrawing.stop()
      release.resolve()
      await repair
    }
  })

  it('preserves choices when an in-flight provider rejection retires the source after a failed Repair Disable', async () => {
    const { api, controller, createController, rows, legacyPreferences } = legacyMigrationFixture()
    const remounted = createController()
    api.disable.mockRejectedValueOnce(new Error('Repair Disable never reached the Host'))
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('repair'))
      await controller.enableFromGesture()
      expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true })
      expect(api.enroll).not.toHaveBeenCalled()

      const before = await api.getConfig(id)
      expect(before.registration?.enabled).toBe(true)
      const row = before.registration!
      // APNs settleRecipient's repair-required outcome updates only the matching row,
      // not the owner generation, unlike an explicit withdrawal.
      rows.set(id, { ...row, enabled: false, health: 'repair-required', error: 'apns_bad_device_token',
        generation: Math.max(before.ownerGeneration, row.generation) + 1 })
      expect((await api.getConfig(id)).ownerGeneration).toBe(before.ownerGeneration)
      controller.stop()
      remounted.start()
      await vi.waitFor(() => expect(remounted.getSnapshot()).toMatchObject({ state: 'ready', canDisable: false }))
      expect(api.enroll).not.toHaveBeenCalled()
      await remounted.enableFromGesture()
      expect(api.enroll).toHaveBeenCalledExactlyOnceWith({ ...input, installationId: grant, locale: 'en', preferences: legacyPreferences })
      expect(api.disable).toHaveBeenCalledExactlyOnceWith({ installationId: id, ifGeneration: 7, ifOwnerGeneration: 5 })
      expect([...rows].filter(([, registration]) => registration.enabled).map(([key]) => key)).toEqual([grant])
    } finally { controller.stop(); remounted.stop() }
  })

  it.each(['logout', 'owner invalidation'] as const)('does not use the migration hint after subsequent %s', async change => {
    const { api, controller, createController, rows, logoutOwner, revokeOtherDevice, revokeThisDevice } = legacyMigrationFixture()
    const remounted = createController()
    api.enroll.mockRejectedValueOnce(new Error('private transport text'))
    controller.start()
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().state).toBe('repair'))
      await controller.enableFromGesture()
      expect(controller.getSnapshot().state).toBe('ready')
      revokeOtherDevice()
      if (change === 'logout') logoutOwner()
      else revokeThisDevice()
      controller.stop()
      remounted.start()
      await vi.waitFor(() => expect(remounted.getSnapshot().state).toBe('ready'))
      expect(api.enroll).toHaveBeenCalledTimes(1)
      await remounted.enableFromGesture()
      expect(api.enroll.mock.calls.map(([x]) => x.preferences.failure)).toEqual([false, true])
      expect([...rows].filter(([, row]) => row.enabled).map(([key]) => key)).toEqual([grant])
    } finally { controller.stop(); remounted.stop() }
  })

  it('disconnect while migrating enroll is in flight cleans up the grant id conditionally without touching newer generations', async () => {
    const enrolling = deferred<ApnsEnrollmentResult>()
    const { controller, api, rows } = legacyMigrationFixture()
    const enroll = api.enroll.getMockImplementation()!
    let result: ApnsEnrollmentResult | undefined
    api.enroll.mockImplementationOnce(async value => {
      result = await enroll(value)
      return enrolling.promise
    })
    controller.start()
    let stale: Promise<void> | undefined
    try {
      await vi.waitFor(() => expect(controller.getSnapshot()).toMatchObject({ state: 'repair', canDisable: true }))
      stale = controller.enableFromGesture()
      await vi.waitFor(() => expect(result).toBeDefined())
      controller.stop()
      enrolling.resolve(result!)
      await stale
      expect(api.disable.mock.calls).toEqual([[{ installationId: id, ifGeneration: 7, ifOwnerGeneration: 5 }], [{ installationId: grant, ifGeneration: 7 }]])
      expect(rows.get(id)?.enabled).toBe(false)
      expect(rows.get(grant)?.enabled).toBe(false)
    } finally {
      controller.stop()
      enrolling.resolve(result ?? { ownerGeneration: 5, registration })
      await stale
    }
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
