import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { ClientRequest } from 'node:http'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AccessController } from '../src/access.js'
import { createPushHost } from '../src/mobile-push/host.js'
import { PushDelivery } from '../src/mobile-push/delivery.js'
import { MemoryPushStore } from '../src/mobile-push/store.js'
import { PushRegistry } from '../src/mobile-push/registry.js'
import type { ContextLike, PushHost, PushIntent, PushReceipt, PushRegistration, PushSource, PushTapReference, VapidKeys } from '../src/mobile-push/contracts.js'
import { PushSender, type PushSendResult } from '../src/mobile-push/sender.js'
import { MemoryDeviceStore } from '../src/storage.js'
import type { AccessControllerOptions } from '../src/access.js'

// Wiring observation only: the real pure helper is unit-tested in tests/mobile-push-retention.test.ts.
// The factory tolerates the module not existing yet so the rest of this file keeps running.
vi.mock('../src/mobile-push/retention.js', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>)
  const fallback = (deferred: Map<string, number>): number => { void deferred; return 0 }
  const real = (actual.pruneOrphanedDeferrals ?? fallback) as (deferred: Map<string, number>, pending: readonly { readonly id: string }[]) => number
  return { ...actual, pruneOrphanedDeferrals: vi.fn(real) }
})
import { pruneOrphanedDeferrals } from '../src/mobile-push/retention.js'

const preferences = { question: true, plan: true, approval: true, response: true, goal: true, failure: true }
const owner = (deviceId: string) => ({ scopeId: 'scope-a', deviceId, origin: 'https://mobile.example.test' })
const source = (sourceId: string, overrides: Partial<PushSource> = {}): PushSource => ({
  sourceId, sessionId: 'session-a', targetSessionId: 'session-a', category: 'response',
  createdAt: Date.now(), expiresAt: Date.now() + 60_000, lifetime: 'committed', turn: 1, ...overrides,
})

function makeKeys(): VapidKeys {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' })
  return {
    publicKey: Buffer.concat([Buffer.from([4]), Buffer.from(pair.x!, 'base64url'), Buffer.from(pair.y!, 'base64url')]).toString('base64url'),
    privateKey: pair.d!,
  }
}
function fingerprint(keys: VapidKeys): string { return createHash('sha256').update(Buffer.from(keys.publicKey, 'base64url')).digest('hex') }
function makeSubscriptionKeys() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'jwk' })
  return {
    p256dh: Buffer.concat([Buffer.from([4]), Buffer.from(pair.x!, 'base64url'), Buffer.from(pair.y!, 'base64url')]).toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  }
}
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function accessOptions(now: () => number = Date.now): AccessControllerOptions {
  return { pairingTtlMs: 60_000, deviceTtlMs: 86_400_000, sessionTtlMs: 60_000, maxDevices: 16, maxSessions: 16, rateLimitWindowMs: 10_000, maxPairingAttempts: 5, maxRateLimitKeys: 64, now }
}

async function makeRegistry(deviceIds: readonly string[] = ['device-a']) {
  const store = new MemoryPushStore()
  const keys = makeKeys()
  const registry = new PushRegistry(store, () => keys)
  await registry.initialize()
  const registrations: PushRegistration[] = []
  for (const deviceId of deviceIds) {
    const fields = owner(deviceId)
    const config = await registry.config(fields, `install-${deviceId}`)
    const result = await registry.upsert(fields, {
      installationId: `install-${deviceId}`,
      subscription: { endpoint: `https://web.push.apple.com/topic/${deviceId}`, keys: makeSubscriptionKeys() },
      locale: 'en', preferences, keyFingerprint: fingerprint(keys),
      ownerGeneration: config.ownerGeneration, registrationGeneration: config.registrationGeneration,
    })
    registrations.push(result.registration)
  }
  return { keys, store, registry, registrations }
}

/** A second registration on a different scope+origin, for scoped origin-lifecycle assertions. */
async function registerSecondOrigin(registry: PushRegistry, keys: VapidKeys): Promise<PushRegistration> {
  const fields = { scopeId: 'scope-b', deviceId: 'device-b', origin: 'https://other.example.test' }
  const config = await registry.config(fields, 'install-device-b')
  const result = await registry.upsert(fields, {
    installationId: 'install-device-b',
    subscription: { endpoint: 'https://web.push.apple.com/topic/device-b', keys: makeSubscriptionKeys() },
    locale: 'en', preferences, keyFingerprint: fingerprint(keys),
    ownerGeneration: config.ownerGeneration, registrationGeneration: config.registrationGeneration,
  })
  return result.registration
}

function hostDouble(overrides: Partial<PushHost> = {}): PushHost {
  return {
    available: true,
    subscribe: () => () => undefined,
    reconcile: async () => 'eligible',
    eligible: async () => true,
    sessionExists: async () => true,
    resolveTarget: async item => ({ sessionId: item.targetSessionId, interaction: 'current' }),
    close: async () => undefined,
    ...overrides,
  }
}
function senderDouble(send: PushSender['send']): PushSender { return { send } as unknown as PushSender }

const emptyInbox = { inbox: { 'next-turn': [], 'next-step': [] } }
const unverifiableOutcomeValues = { ...emptyInbox, mobilePushLifecycle: { latestTurn: 0, openTurn: null, lastTurnEnd: null, latestGoalChange: null } }
const eligibleOutcomeValues = { ...emptyInbox, mobilePushLifecycle: { latestTurn: 1, openTurn: null, lastTurnEnd: { turn: 1, reason: 'completed' }, latestGoalChange: null }, goal: {} }
const staleOutcomeValues = { ...emptyInbox, mobilePushLifecycle: { latestTurn: 2, openTurn: null, lastTurnEnd: { turn: 2, reason: 'completed' }, latestGoalChange: null } }
const eligibleQuestionValues = {
  userQuestions: { active: [{ callId: 'durable-question-call', state: 'open' }], settled: [] },
  ...emptyInbox,
  mobilePushLifecycle: { latestTurn: 2, openTurn: null, lastTurnEnd: null, latestGoalChange: null },
}

/** Real public Host adapter with controllable cold observations, so eligible()'s boolean collapse cannot hide tri-state results. */
function realHostHarness(initial: { values?: Record<string, any>; error?: unknown } = {}) {
  const state: { live: boolean; values: Record<string, any> | undefined; error: unknown; hold?: { promise: Promise<unknown>; resolve: (value: unknown) => void } } = {
    live: false, values: initial.values, error: initial.error,
  }
  const listeners = new Map<string, Array<(...args: any[]) => unknown>>()
  const agent = { id: 'session-a', session: { id: 'session-a' }, inbox: { nextTurn: [], nextStep: [] } }
  const ctx = {
    on(event: string, listener: (...args: any[]) => unknown) {
      const rows = listeners.get(event) ?? []
      rows.push(listener)
      listeners.set(event, rows)
      return () => listeners.set(event, rows.filter(item => item !== listener))
    },
    userQuestions: {}, approval: {},
    agents: { get: (id: string) => state.live && id === agent.id ? agent : undefined, list: () => state.live ? [agent] : [], roots: () => state.live ? [agent] : [], isOwnedBy: () => false },
    sessionProjections: { stateOf: () => undefined, snapshot: () => ({ asOfSeq: 10, values: state.values ?? {} }), register: () => () => undefined },
    sessionQuery: {
      observeSession: async () => {
        if (state.error !== undefined) throw state.error
        if (state.hold) await state.hold.promise
        return { source: 'prepared', projections: { asOfSeq: 10, values: state.values ?? {} }, [Symbol.dispose]: () => undefined }
      },
    },
  } as unknown as ContextLike
  return {
    ctx,
    emitSessionEvent: (event: unknown) => {
      for (const listener of [...(listeners.get('session/event') ?? [])]) {
        listener.apply(agent, [agent, event])
      }
    },
    setValues: (values: Record<string, any>) => { state.values = values },
    setError: (error: unknown) => { state.error = error },
    holdObservation: () => { state.hold = deferred<unknown>(); return state.hold },
  }
}

async function seedIntent(registry: PushRegistry, registration: PushRegistration, intentSource: PushSource, nextAttemptAt: number = Date.now()): Promise<void> {
  await registry.transact(snapshot => ({
    ...snapshot,
    pending: [...snapshot.pending, {
      id: `seed-${randomUUID()}`,
      key: { scopeId: registration.scopeId, deviceId: registration.deviceId, origin: registration.origin, installationId: registration.installationId },
      source: structuredClone(intentSource), ownerGeneration: 0, recipientGeneration: registration.generation,
      attempts: 0, nextAttemptAt,
    }],
  }))
}

/**
 * Counts scheduler wake timers and bounds zero-delay wakes so a saturated busy-loop fails an
 * assertion instead of hanging fake-time advancement. In these fixtures only PushDelivery
 * schedules a global setTimeout (its wake timer); the reconcile loop uses setInterval, which
 * this spy does not observe.
 */
function spySchedulerWakes(limit = 8) {
  const fakeSetTimeout = globalThis.setTimeout.bind(globalThis)
  const delays: number[] = []
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: TimerHandler, delay = 0, ...rest: unknown[]) => {
    delays.push(delay)
    const effective = delay === 0 && delays.filter(item => item === 0).length > limit ? 1_000_000_000 : delay
    return fakeSetTimeout(handler, effective, ...(rest as []))
  }) as unknown as typeof globalThis.setTimeout)
  return {
    zeroDelayWakes: () => delays.filter(item => item === 0).length,
    restore: () => { spy.mockRestore() },
  }
}

/** A sender double that holds every send at an explicit barrier and tracks concurrency. */
function capacitySender() {
  const entries: Array<{ device: string; kind: 'intent' | 'test' }> = []
  const holds: Array<{ promise: Promise<PushSendResult>; resolve: (result: PushSendResult) => void }> = []
  const entryGates = new Map<number, { promise: Promise<void>; resolve: () => void }>()
  let concurrent = 0
  let maximum = 0
  const sender = senderDouble(async (input: Parameters<PushSender['send']>[0]) => {
    concurrent += 1
    maximum = Math.max(maximum, concurrent)
    const title = (JSON.parse(input.payload) as { notification: { title?: string } }).notification?.title
    entries.push({ device: input.registration.deviceId, kind: title === 'Test notification' ? 'test' : 'intent' })
    const hold = deferred<PushSendResult>()
    holds.push(hold)
    entryGates.get(entries.length)?.resolve()
    const result = await hold.promise
    concurrent -= 1
    return result
  })
  const awaitEntry = (count: number): Promise<void> => {
    if (entries.length >= count) return Promise.resolve()
    const gate = deferred<void>()
    entryGates.set(count, gate)
    return gate.promise
  }
  const release = (index: number, result: PushSendResult = { kind: 'accepted' }) => { holds[index]?.resolve(result) }
  const releaseAll = (result: PushSendResult = { kind: 'accepted' }) => { for (const hold of holds) hold.resolve(result) }
  return {
    sender, entries,
    sendCount: () => entries.length,
    maxConcurrency: () => maximum,
    countFor: (device: string) => entries.filter(item => item.device === device).length,
    awaitEntry, release, releaseAll,
  }
}

/** Advances only the microtask queue until `ready` (memory-store writes are microtask chains) without moving fake time. */
async function drainMicrotasks(ready: () => boolean, bound = 5_000): Promise<void> {
  for (let n = 0; n < bound && !ready(); n += 1) await Promise.resolve()
}

const opened: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(opened.splice(0).map(close => close()))
})

describe('push delivery coordination', () => {
  it('skips snapshots on idle session events but still kicks work from other sessions', async () => {
    vi.useFakeTimers()
    const { registry, store, registrations } = await makeRegistry()
    const harness = realHostHarness({ values: eligibleOutcomeValues })
    const host = createPushHost(harness.ctx)
    const delivery = new PushDelivery({ host, registry, sender: senderDouble(async () => ({ kind: 'accepted' })) })
    opened.push(async () => { await delivery.close(); await host.close(); await registry.close() })
    delivery.attachOrigin({ ...owner('device-a'), authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 120_000 }] })
    await delivery.start()
    const snapshot = vi.spyOn(registry, 'snapshot')
    harness.emitSessionEvent({ type: 'turn/start', data: { turn: 1 } })
    await vi.advanceTimersByTimeAsync(0)
    expect(snapshot).not.toHaveBeenCalled()
    snapshot.mockRestore()

    await seedIntent(registry, registrations[0]!, source('other', { sessionId: 'session-b', targetSessionId: 'session-b' }))
    harness.emitSessionEvent({ type: 'turn/start', data: { turn: 2 } })
    await vi.advanceTimersByTimeAsync(0)
    expect(store.inspect().receipts).toMatchObject([{ sourceId: 'other' }])
  })

  it('drops the wake and deferrals on a session event after the last pending work is disabled', async () => {
    vi.useFakeTimers()
    const { registry, store, registrations } = await makeRegistry()
    const harness = realHostHarness({ values: eligibleOutcomeValues })
    const host = createPushHost(harness.ctx)
    const delivery = new PushDelivery({ host, registry, sender: senderDouble(async () => ({ kind: 'accepted' })) })
    opened.push(async () => { await delivery.close(); await host.close(); await registry.close() })
    // Without an attached origin the due intent defers, but the earlier future wake still arms.
    await seedIntent(registry, registrations[0]!, source('detached'))
    await seedIntent(registry, registrations[0]!, source('future'), Date.now() + 5_000)
    await delivery.start()
    await vi.advanceTimersByTimeAsync(0)
    const deferrals = vi.mocked(pruneOrphanedDeferrals).mock.lastCall![0]
    expect(deferrals.size).toBe(1)
    const timersWithWake = vi.getTimerCount()

    await registry.disable(registrations[0]!)
    expect(store.inspect().pending).toHaveLength(0)
    const snapshot = vi.spyOn(registry, 'snapshot')
    harness.emitSessionEvent({ type: 'turn/start', data: { turn: 1 } })
    expect.soft(vi.getTimerCount()).toBe(timersWithWake - 1)
    expect.soft(deferrals.size).toBe(0)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(snapshot).not.toHaveBeenCalled()
    snapshot.mockRestore()
  })

  it('keeps a consented queued recipient eligible when another device purges and rotates the control floor', async () => {
    const deviceIds = ['device-a', 'device-b', 'device-c', 'device-d', 'device-e']
    const { registry } = await makeRegistry(deviceIds)
    const started = deferred<void>()
    const releaseA = deferred<void>()
    const releaseOthers = deferred<void>()
    let firstFour = 0
    const sentDevices: string[] = []
    const sender = senderDouble(async ({ registration }) => {
      sentDevices.push(registration.deviceId)
      if (registration.deviceId !== 'device-e') {
        firstFour += 1
        if (firstFour === 4) started.resolve()
        if (registration.deviceId === 'device-a') await releaseA.promise
        else await releaseOthers.promise
      }
      return { kind: 'accepted' }
    })
    const host = hostDouble()
    const delivery = new PushDelivery({ host, registry, sender })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => deviceIds.map(id => ({ id, expiresAt: Date.now() + 60_000 })) })
    await delivery.start()

    // Four earlier recipients occupy the pool, leaving E queued when A is purged.
    delivery.observe(source('alert-a'))
    await started.promise
    await registry.purgeDevices('scope-a', ['device-a'])
    releaseA.resolve()
    await vi.waitFor(() => expect(sentDevices).toContain('device-e'))
    releaseOthers.resolve()
    expect(registry.snapshot().registrations.map(row => row.deviceId)).toEqual(deviceIds.slice(1))
  })

  it('does not settle or retry an in-flight send after recipient consent is disabled', async () => {
    const { registry, store, registrations } = await makeRegistry()
    const sending = deferred<void>()
    const release = deferred<void>()
    const sender = senderDouble(async () => { sending.resolve(); await release.promise; return { kind: 'retry' } })
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }] })
    await delivery.start()

    delivery.observe(source('disable-barrier'))
    await sending.promise
    const recipient = registrations[0]!
    await registry.disable({ ...owner(recipient.deviceId), installationId: recipient.installationId })
    release.resolve()
    await vi.waitFor(() => expect(store.inspect().pending).toHaveLength(0))
    expect(store.inspect().receipts).toHaveLength(0)
  })

  it('ignores a stale accepted callback after same-installation re-enrollment', async () => {
    const { registry, store } = await makeRegistry()
    const oldRequestStarted = deferred<void>()
    const releaseOldRequest = deferred<void>()
    let sends = 0
    const sender = senderDouble(async input => {
      sends += 1
      const allowed = input.beforeRequest ? await input.beforeRequest(input.signal) : false
      if (!allowed) return { kind: 'cancelled' }
      if (sends === 1) { oldRequestStarted.resolve(); await releaseOldRequest.promise }
      return { kind: 'accepted' }
    })
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }] })
    await delivery.start()

    delivery.observe(source('old-generation'))
    await oldRequestStarted.promise
    const oldRegistration = registry.snapshot().registrations[0]!
    const key = { scopeId: oldRegistration.scopeId, deviceId: oldRegistration.deviceId, origin: oldRegistration.origin, installationId: oldRegistration.installationId }
    await registry.disable(key)
    const config = await registry.config(owner('device-a'), key.installationId)
    await registry.upsert(owner('device-a'), {
      installationId: key.installationId, subscription: { endpoint: 'https://web.push.apple.com/topic/re-enrolled', keys: makeSubscriptionKeys() },
      locale: 'en', preferences, keyFingerprint: fingerprint(registry.snapshot().keys!), ownerGeneration: config.ownerGeneration, registrationGeneration: config.registrationGeneration,
    })
    const freshGeneration = registry.snapshot().registrations[0]!.generation
    delivery.observe(source('new-generation'))
    await vi.waitFor(() => expect(store.inspect().receipts.some(row => row.sourceId === 'new-generation')).toBe(true))
    releaseOldRequest.resolve()
    await vi.waitFor(() => expect(store.inspect().pending).toHaveLength(0))

    expect(registry.snapshot().registrations[0]?.generation).toBe(freshGeneration)
    expect(store.inspect().receipts.map(row => row.sourceId)).toEqual(['new-generation'])
  })

  it('queues Host-supplied custom text only for enabled recipients', async () => {
    const { registry, registrations } = await makeRegistry()
    const payloads: Array<{ notification: { title: string; body: string; navigate: string } }> = []
    const sender = senderDouble(async input => {
      payloads.push(JSON.parse(input.payload) as { notification: { title: string; body: string; navigate: string } })
      return { kind: 'accepted' }
    })
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }] })
    await delivery.start()
    const recipient = registrations[0]!
    await registry.preferences({ ...owner(recipient.deviceId), installationId: recipient.installationId }, { ...preferences, response: false }, {
      ownerGeneration: registry.snapshot().ownerGenerations.find(row => row.deviceId === 'device-a')?.generation ?? 0,
      registrationGeneration: recipient.generation,
    })
    await expect(delivery.notifyCustom({ sessionId: 'session-a', title: 'A', body: 'B' })).resolves.toMatchObject({ queued: 0 })

    const current = registry.snapshot().registrations[0]!
    await registry.preferences({ ...owner(current.deviceId), installationId: current.installationId }, preferences, {
      ownerGeneration: registry.snapshot().ownerGenerations.find(row => row.deviceId === 'device-a')?.generation ?? 0,
      registrationGeneration: current.generation,
    })
    await expect(delivery.notifyCustom({ sessionId: 'session-a', title: '会话甲', body: '回复第一行' })).resolves.toMatchObject({ queued: 1 })
    await vi.waitFor(() => expect(payloads).toHaveLength(1))
    expect(payloads[0]!.notification.title).toBe('会话甲')
    expect(payloads[0]!.notification.body).toBe('回复第一行')
    expect(payloads[0]!.notification.navigate).toMatch(/^\/\?mobile-push=[A-Za-z0-9_-]+$/u)
    const navigate = payloads[0]!.notification.navigate
    const reference = navigate.slice(navigate.indexOf('mobile-push=') + 'mobile-push='.length)
    await expect(delivery.resolve(owner('device-a'), reference)).resolves.toEqual({
      sessionId: 'session-a', interaction: 'current',
    })
  })

  it('cancels at the real sender boundary when another AccessController revokes during DNS', async () => {
    const deviceId = 'a'.repeat(32)
    const now = Date.now()
    const deviceStore = new MemoryDeviceStore({ version: 2, devices: [{
      id: deviceId, label: 'Fixture', tokenDigest: 'b'.repeat(64), createdAt: now - 1_000, expiresAt: now + 60_000, lastSeenAt: now,
    }] })
    const readerA = new AccessController(deviceStore, accessOptions())
    const revoker = new AccessController(deviceStore, accessOptions())
    await Promise.all([readerA.initialize(), revoker.initialize()])
    opened.push(async () => { await Promise.all([readerA.close(), revoker.close()]) })
    expect(readerA.metrics().sessions).toBe(0)
    const { registry, store, registrations } = await makeRegistry([deviceId])
    const dnsStarted = deferred<void>()
    const releaseDns = deferred<void>()
    const settled = deferred<PushSendResult>()
    let authorizationReads = 0
    let requestFactoryCalls = 0
    const subjects: string[] = []
    const actualSender = new PushSender({
      async resolve() {
        dnsStarted.resolve()
        await releaseDns.promise
        return [{ address: '8.8.8.8', family: 4 }]
      },
      request: (() => { requestFactoryCalls += 1; throw new Error('request factory must not run') }) as never,
    })
    const sender = {
      send(input: Parameters<PushSender['send']>[0]) {
        subjects.push(input.subject)
        const sending = actualSender.send(input)
        void sending.then(settled.resolve)
        return sending
      },
    } as PushSender
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => {
      authorizationReads += 1
      return readerA.authorizedDevices()
    } })
    await delivery.start()

    delivery.observe(source('held-dns-revoke', { expiresAt: Date.now() + 30_000 }))
    await dnsStarted.promise
    // No callback is wired to this provider: its peer revokes in the shared durable store.
    await expect(revoker.revokeDevice(deviceId)).resolves.toBe(true)
    expect(await readerA.authorizedDevices()).toEqual([])
    releaseDns.resolve()
    await expect(settled.promise).resolves.toMatchObject({ kind: 'cancelled' })
    await delivery.close()

    expect(authorizationReads).toBeGreaterThanOrEqual(2)
    expect(subjects).toEqual(['https://mobile.example.test'])
    expect(requestFactoryCalls).toBe(0)
    expect(store.inspect().receipts).toHaveLength(0)
    expect(registrations[0]?.deviceId).toBe(deviceId)
  })

  it.each(['committed answer', 'held removal', 'unrelated answer', 'authorization revoked after unrelated answer', 'change during both passes', 'no change'] as const)('checks a question during Web Push preflight: %s', async scenario => {
    const answered = scenario === 'committed answer' || scenario === 'held removal'
    const revoked = scenario === 'authorization revoked after unrelated answer'
    const changesTwice = scenario === 'change during both passes'
    const shouldSend = !answered && !revoked && !changesTwice
    if (changesTwice) vi.useFakeTimers()
    const { registry, store } = await makeRegistry()
    const harness = realHostHarness({ values: eligibleQuestionValues })
    const host = createPushHost(harness.ctx)
    const authorizationEntered = deferred()
    const releaseAuthorization = deferred()
    const removalEntered = deferred()
    const releaseRemoval = deferred()
    const settled = deferred<PushSendResult>()
    let held = false
    let requests = 0
    let checkingRequest = false
    let preflightReads = 0
    const emitChange = () => harness.emitSessionEvent({ type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } })
    const actualSender = new PushSender({
      resolve: async () => [{ address: '8.8.8.8', family: 4 }],
      request: () => {
        requests++
        const request = new EventEmitter()
        const end = () => queueMicrotask(() => {
          const response = Object.assign(Readable.from([]), { statusCode: 201, headers: {} })
          request.emit('response', response)
        })
        return Object.assign(request, { end, destroy: () => {} }) as unknown as ClientRequest
      },
    })
    const sender = senderDouble(async input => {
      checkingRequest = true
      const result = await actualSender.send(input).finally(() => { checkingRequest = false })
      settled.resolve(result)
      return result
    })
    const delivery = new PushDelivery({ host, registry, sender })
    opened.push(async () => { releaseAuthorization.resolve(); releaseRemoval.resolve(); await delivery.close(); await host.close(); await registry.close() })
    delivery.attachOrigin({ ...owner('device-a'), authorizedDevices: async () => {
      if (checkingRequest && ++preflightReads === 2 && changesTwice) emitChange()
      // The sender's preflight, unlike initial authorization, sees the persisted tap reference.
      if (!held && registry.snapshot().references.length === 1) {
        held = true
        authorizationEntered.resolve()
        await releaseAuthorization.promise
      } else if (held && revoked) return []
      return [{ id: 'device-a', expiresAt: Date.now() + 60_000 }]
    } })
    await delivery.start()
    const idleTimers = changesTwice ? vi.getTimerCount() : 0
    const callId = 'durable-question-call'
    delivery.observe(source(`request:session-a:question:${callId}`, { category: 'question', lifetime: 'live', callId }))
    await authorizationEntered.promise
    expect(store.inspect().pending).toHaveLength(1)
    expect(requests).toBe(0)

    if (scenario !== 'no change') {
      if (scenario === 'held removal') {
        const save = store.save.bind(store)
        vi.spyOn(store, 'save').mockImplementationOnce(async next => {
          expect(next.pending).toEqual([])
          removalEntered.resolve()
          await releaseRemoval.promise
          await save(next)
        })
      }
      harness.setValues({ ...eligibleQuestionValues, admitting: { admitting: [{
        id: 'answer-1', role: 'user', content: [{ type: 'text', text: 'yes' }],
        source: { kind: 'user-question-reply', outcome: 'answered', callId: answered ? callId : 'other-question' },
      }], settled: [] } })
      emitChange()
      if (scenario === 'held removal') {
        await removalEntered.promise
        expect(registry.snapshot().pending).toHaveLength(1)
      } else if (answered) await vi.waitFor(() => expect(store.inspect()).toMatchObject({ pending: [], references: [] }))
    }

    releaseAuthorization.resolve()
    await expect(settled.promise).resolves.toMatchObject({ kind: shouldSend ? 'accepted' : 'cancelled' })
    expect(requests).toBe(shouldSend ? 1 : 0)
    releaseRemoval.resolve()
    if (changesTwice) {
      expect(preflightReads).toBe(2)
      await drainMicrotasks(() => vi.getTimerCount() === idleTimers + 1)
      await delivery.close()
      expect(store.inspect().pending.map(row => row.attempts)).toEqual([0])
      expect(store.inspect().receipts).toEqual([])
      return
    }
    await vi.waitFor(() => {
      expect(store.inspect().pending).toHaveLength(0)
      expect(store.inspect().receipts).toHaveLength(shouldSend ? 1 : 0)
    })
    await delivery.close()
    expect(store.inspect().pending).toHaveLength(0)
    expect(store.inspect().references).toHaveLength(shouldSend ? 1 : 0)
    expect(store.inspect().receipts).toHaveLength(shouldSend ? 1 : 0)
  })

  it.each(['persistent authorization', 'recipient disable', 'expiry', 'origin replacement', 'key reset'])('denies a held pre-request guard after %s changes', async change => {
    let currentNow = Date.now()
    const { registry, store, registrations } = await makeRegistry()
    const entered = deferred<void>()
    const release = deferred<void>()
    const settled = deferred<string>()
    let authorized = true
    const sender = senderDouble(async input => {
      entered.resolve()
      await release.promise
      const allowed = input.beforeRequest ? await input.beforeRequest(input.signal) : false
      settled.resolve(allowed ? 'accepted' : 'cancelled')
      return allowed ? { kind: 'accepted' } : { kind: 'cancelled' }
    })
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender, now: () => currentNow })
    opened.push(() => delivery.close())
    const originInput = { scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => authorized ? [{ id: 'device-a', expiresAt: currentNow + 60_000 }] : [] }
    delivery.attachOrigin(originInput)
    await delivery.start()
    const intentSource = source(`guard-${change}`, { createdAt: currentNow, expiresAt: currentNow + 30_000 })
    delivery.observe(intentSource)
    await entered.promise

    const key = registrations[0]!
    if (change === 'persistent authorization') authorized = false
    else if (change === 'recipient disable') await registry.disable({ ...owner(key.deviceId), installationId: key.installationId })
    else if (change === 'expiry') currentNow = intentSource.expiresAt + 1
    else if (change === 'origin replacement') delivery.attachOrigin(originInput)
    else await registry.resetKeys()

    release.resolve()
    await expect(settled.promise).resolves.toBe('cancelled')
    await delivery.close()
    expect(store.inspect().receipts).toHaveLength(0)
    if (change === 'persistent authorization' || change === 'expiry') expect(store.inspect().pending).toHaveLength(0)
    // An origin replacement is transient origin state, not authorization evidence: the intent defers
    // inside its original TTL and survives to deliver through the replacement origin (G1 re-pin).
    if (change === 'origin replacement') expect(store.inspect().pending).toHaveLength(1)
  })

  it('uses at most four concurrent provider requests and bounds retained scope intents at 256', async () => {
    const { registry, store } = await makeRegistry(['a', 'b', 'c', 'd', 'e'])
    const firstFour = deferred<void>()
    const release = deferred<void>()
    const allSourcesAdmitted = deferred<void>()
    const admitted = new Set<string>()
    let concurrent = 0
    let maximum = 0
    let entered = 0
    const sender = senderDouble(async () => {
      concurrent += 1
      maximum = Math.max(maximum, concurrent)
      entered += 1
      if (entered === 4) firstFour.resolve()
      await release.promise
      concurrent -= 1
      return { kind: 'accepted' }
    })
    const host = hostDouble({ async eligible(item) {
      if (!admitted.has(item.sourceId)) {
        admitted.add(item.sourceId)
        if (admitted.size === 257) allSourcesAdmitted.resolve()
      }
      return true
    } })
    const delivery = new PushDelivery({ host, registry, sender })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => ['a', 'b', 'c', 'd', 'e'].map(id => ({ id, expiresAt: Date.now() + 60_000 })) })
    await delivery.start()

    for (let n = 0; n < 257; n += 1) delivery.observe(source(`bounded-${n}`))
    await allSourcesAdmitted.promise
    await firstFour.promise
    await vi.waitFor(() => expect(store.inspect().pending).toHaveLength(256))
    expect(maximum).toBe(4)
    release.resolve()
  })

  it('caps accepted receipts and tap references to 1024 rows per scope', async () => {
    const { registry, store, registrations } = await makeRegistry()
    const registration = registrations[0]!
    const key = { scopeId: registration.scopeId, deviceId: registration.deviceId, origin: registration.origin, installationId: registration.installationId }
    const expiresAt = Date.now() + 60_000
    const receipts: PushReceipt[] = []
    const references: PushTapReference[] = []
    for (let n = 0; n < 1_023; n += 1) {
      const item = source(`seeded-${n}`, { expiresAt })
      receipts.push({ sourceId: item.sourceId, key, recipientGeneration: registration.generation, expiresAt })
      references.push({ reference: `seeded-ref-${n}`, key, source: item, expiresAt })
    }
    await registry.transact(snapshot => ({ ...snapshot, receipts, references }))
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: senderDouble(async () => ({ kind: 'accepted' })) })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }] })
    await delivery.start()
    delivery.observe(source('last-bounded-receipt'))
    await vi.waitFor(() => expect(store.inspect().receipts.some(row => row.sourceId === 'last-bounded-receipt')).toBe(true))
    expect(store.inspect().receipts).toHaveLength(1_024)
    expect(store.inspect().references).toHaveLength(1_024)
  })

  it('reads revocation durably across two live authorization readers and purges without a short Session', async () => {
    const deviceId = 'a'.repeat(32)
    const now = Date.now()
    const deviceStore = new MemoryDeviceStore({ version: 2, devices: [{
      id: deviceId, label: 'Fixture', tokenDigest: 'b'.repeat(64), createdAt: now - 1_000, expiresAt: now + 60_000, lastSeenAt: now,
    }] })
    const readerA = new AccessController(deviceStore, accessOptions())
    const readerB = new AccessController(deviceStore, accessOptions())
    await Promise.all([readerA.initialize(), readerB.initialize()])
    expect(readerA.metrics().sessions).toBe(0)
    const { registry } = await makeRegistry([deviceId])
    const send = vi.fn(async () => ({ kind: 'accepted' as const }))
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: senderDouble(send) })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: () => readerA.authorizedDevices() })
    let callbacks = 0
    const detachRemoval = readerB.onDevicesRemoved((ids) => {
      callbacks += 1
      void delivery.invalidateDevices('scope-a', ids)
    })
    await delivery.start()

    await expect(readerB.revokeDevice(deviceId)).resolves.toBe(true)
    await vi.waitFor(() => expect(registry.snapshot().registrations).toHaveLength(0))
    expect(await readerA.authorizedDevices()).toEqual([])
    expect(callbacks).toBe(1)
    delivery.observe(source('after-persistent-revoke'))
    await delivery.close()
    expect(send).not.toHaveBeenCalled()
    detachRemoval()
    await Promise.all([readerA.close(), readerB.close()])
  })

  it('retains persistent push consent after explicit logout and short-Session expiry', async () => {
    let clock = Date.now()
    const access = new AccessController(new MemoryDeviceStore(), {
      ...accessOptions(() => clock), sessionTtlMs: 1_000,
    })
    await access.initialize()
    const pairing = await access.openPairing()
    const paired = await access.pair('fixture-peer', pairing.token, 'Fixture device')
    const logout = access.authorizeSession(paired.sessionToken)
    access.logout(logout)
    await expect(access.renew(paired.deviceToken)).resolves.toMatchObject({ deviceId: paired.deviceId })
    const renewed = await access.renew(paired.deviceToken)
    clock += 1_001
    expect(() => access.authorizeSession(renewed.sessionToken)).toThrow()
    await expect(access.authorizedDevices()).resolves.toEqual([{ id: paired.deviceId, expiresAt: paired.deviceExpiresAt }])
    opened.push(() => access.close())

    const { registry, registrations } = await makeRegistry([paired.deviceId])
    const send = vi.fn(async () => ({ kind: 'accepted' as const }))
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: senderDouble(send) })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: () => access.authorizedDevices() })
    await delivery.start()
    delivery.observe(source('after-session-end'))
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    expect(registrations[0]?.deviceId).toBe(paired.deviceId)
    expect(registry.snapshot().registrations).toHaveLength(1)
  })

  it('purges only notification-owned unauthorized candidates and does not churn the floor later', async () => {
    vi.useFakeTimers()
    const { registry, store, registrations } = await makeRegistry()
    let reads = 0
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: senderDouble(async () => ({ kind: 'accepted' })) })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => { reads += 1; return [] } })
    await delivery.start()
    expect(store.inspect().registrations).toHaveLength(0)
    const firstFloor = store.inspect().ownerGenerationFloor
    expect(firstFloor).toBeGreaterThan(registrations[0]!.generation)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(reads).toBeGreaterThanOrEqual(2)
    expect(store.inspect().ownerGenerationFloor).toBe(firstFloor)
  })

  it('purges an explicitly removed device once even when it has no push metadata', async () => {
    const deviceId = 'c'.repeat(32)
    const now = Date.now()
    const deviceStore = new MemoryDeviceStore({ version: 2, devices: [{
      id: deviceId, label: 'Fixture', tokenDigest: 'd'.repeat(64), createdAt: now - 1_000, expiresAt: now + 60_000, lastSeenAt: now,
    }] })
    const access = new AccessController(deviceStore, accessOptions())
    await access.initialize()
    const { registry } = await makeRegistry([])
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: senderDouble(async () => ({ kind: 'accepted' })) })
    opened.push(() => delivery.close())
    let removals = 0
    const detach = access.onDevicesRemoved(ids => { removals += 1; void delivery.invalidateDevices('scope-a', ids) })
    await access.revokeDevice(deviceId)
    await vi.waitFor(() => expect(registry.snapshot().ownerGenerationFloor).toBe(1))
    expect(removals).toBe(1)
    expect(registry.snapshot().registrations).toHaveLength(0)
    detach()
    await delivery.close()
    await access.close()
  })

  it.each([
    ['provider unauthorized', 'suspended' as const],
    ['provider endpoint gone', 'gone' as const],
  ])('settles %s only against the current recipient generation', async (_name, outcome) => {
    const { registry, store, registrations } = await makeRegistry()
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: senderDouble(async () => ({ kind: outcome })) })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }] })
    await delivery.start()
    delivery.observe(source(`settle-${outcome}`))
    if (outcome === 'suspended') await vi.waitFor(() => expect(store.inspect().registrations[0]?.health).toBe('suspended'))
    else await vi.waitFor(() => expect(store.inspect().registrations).toHaveLength(0))
    expect(store.inspect().pending).toHaveLength(0)
    if (outcome === 'suspended') {
      expect(store.inspect().registrations).toMatchObject([{ health: 'suspended', generation: registrations[0]!.generation + 1 }])
    } else {
      expect(store.inspect().registrations).toHaveLength(0)
      expect(store.inspect().ownerGenerationFloor).toBeGreaterThan(registrations[0]!.generation)
    }
    expect(store.inspect().receipts).toHaveLength(0)
  })

  it('lost FCM endpoint leaves Apple delivery intact', async () => {
    const { registry, store, keys, registrations: [apple] } = await makeRegistry()
    const { registration: fcm } = await registry.upsert(owner('device-a'), {
      installationId: 'install-fcm', subscription: { endpoint: 'https://fcm.googleapis.com/wp/device:gone', keys: makeSubscriptionKeys() },
      locale: 'en', preferences, keyFingerprint: fingerprint(keys), ownerGeneration: 0, registrationGeneration: 0,
    })
    const attempts: string[] = []
    const sender = new PushSender({
      resolve: async () => [{ address: '8.8.8.8', family: 4 }],
      request: url => {
        attempts.push(url.href)
        const request = new EventEmitter()
        const end = () => queueMicrotask(() => {
          const response = Readable.from([])
          Object.assign(response, { statusCode: url.hostname === 'fcm.googleapis.com' ? 410 : 201, headers: {} })
          request.emit('response', response)
        })
        return Object.assign(request, { end, destroy: () => {} }) as unknown as ClientRequest
      },
    })
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender })
    opened.push(async () => { await delivery.close(); await registry.close() })
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }] })
    await delivery.start()
    delivery.observe(source('mixed-first'))
    await vi.waitFor(() => {
      expect(store.inspect().registrations).toEqual([apple])
      expect(store.inspect().pending).toEqual([])
      expect(store.inspect().receipts).toMatchObject([{ sourceId: 'mixed-first', key: { installationId: apple!.installationId } }])
    })
    expect(attempts.sort()).toEqual([fcm.subscription.endpoint, apple!.subscription.endpoint].sort())
    expect(store.inspect().references.some(row => row.key.installationId === fcm.installationId)).toBe(false)

    delivery.observe(source('mixed-after-gone', { turn: 2 }))
    await vi.waitFor(() => expect(store.inspect().receipts).toContainEqual(expect.objectContaining({
      sourceId: 'mixed-after-gone', key: expect.objectContaining({ installationId: apple!.installationId }),
    })))
    expect(attempts.filter(url => url === fcm.subscription.endpoint)).toHaveLength(1)
    expect(attempts.filter(url => url === apple!.subscription.endpoint)).toHaveLength(2)
  })

  // Both halves of the retirement: the record the registry keeps, and the list the client's config read carries.
  it.each([[410], [404]])('a real %i from FCM retires the Chrome subscription without touching Apple delivery', async (status) => {
    const { registry, store, keys, registrations: [apple] } = await makeRegistry()
    const { registration: fcm } = await registry.upsert(owner('device-a'), {
      installationId: 'install-fcm', subscription: { endpoint: 'https://fcm.googleapis.com/wp/device:gone', keys: makeSubscriptionKeys() },
      locale: 'en', preferences, keyFingerprint: fingerprint(keys), ownerGeneration: 0, registrationGeneration: 0,
    })
    const before = await registry.config(owner('device-a'), 'install-fcm')
    const attempts: string[] = []
    const sender = new PushSender({
      resolve: async () => [{ address: '8.8.8.8', family: 4 }],
      request: url => {
        attempts.push(url.href)
        const request = new EventEmitter()
        const end = () => queueMicrotask(() => {
          const response = Readable.from([])
          Object.assign(response, { statusCode: url.hostname === 'fcm.googleapis.com' ? status : 201, headers: {} })
          request.emit('response', response)
        })
        return Object.assign(request, { end, destroy: () => {} }) as unknown as ClientRequest
      },
    })
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender })
    opened.push(async () => { await delivery.close(); await registry.close() })
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }] })
    await delivery.start()
    delivery.observe(source('retired-first'))
    await vi.waitFor(() => {
      expect(store.inspect().registrations).toEqual([apple])
      expect(store.inspect().pending).toEqual([])
      expect(store.inspect().receipts).toMatchObject([{ sourceId: 'retired-first', key: { installationId: apple!.installationId } }])
    })
    expect(registry.retiredSubscriptions()).toMatchObject([{ ...owner('device-a'), installationId: 'install-fcm', fingerprint: before.subscriptionFingerprint }])
    expect(await registry.config(owner('device-a'), 'install-fcm')).toMatchObject({ status: 'disabled', retiredSubscriptionFingerprints: [before.subscriptionFingerprint] })
    expect(attempts.sort()).toEqual([fcm.subscription.endpoint, apple!.subscription.endpoint].sort())

    delivery.observe(source('retired-after-gone', { turn: 2 }))
    await vi.waitFor(() => expect(store.inspect().receipts).toContainEqual(expect.objectContaining({
      sourceId: 'retired-after-gone', key: expect.objectContaining({ installationId: apple!.installationId }),
    })))
    // Apple keeps delivering; the retired subscription is never sent to again.
    expect(attempts.filter(url => url === fcm.subscription.endpoint)).toHaveLength(1)
    expect(attempts.filter(url => url === apple!.subscription.endpoint)).toHaveLength(2)
  })

  it('fails closed on authorization-reader errors without purging registrations', async () => {
    const { registry, store } = await makeRegistry()
    const send = vi.fn(async () => ({ kind: 'accepted' as const }))
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: senderDouble(send) })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => { throw new Error('store unavailable') } })
    await delivery.start()
    delivery.observe(source('reader-failure'))
    await delivery.close()

    expect(send).not.toHaveBeenCalled()
    expect(store.inspect().registrations).toHaveLength(1)
    expect(store.inspect().ownerGenerationFloor).toBeUndefined()
  })

  it('sweeps a device whose only push state is a retired subscription', async () => {
    const { registry, store, keys } = await makeRegistry()
    const expired = owner('device-b')
    const { registration: fcm } = await registry.upsert(expired, {
      installationId: 'install-fcm', subscription: { endpoint: 'https://fcm.googleapis.com/wp/device:expired', keys: makeSubscriptionKeys() },
      locale: 'en', preferences, keyFingerprint: fingerprint(keys), ownerGeneration: 0, registrationGeneration: 0,
    })
    await registry.settleRecipient({ ...expired, installationId: 'install-fcm' }, fcm.generation, 'gone')
    // device-b has no snapshot row left: the retired record is its only push state.
    expect(store.inspect().registrations.some(row => row.deviceId === 'device-b')).toBe(false)
    expect(store.inspect().ownerGenerations.some(row => row.deviceId === 'device-b')).toBe(false)
    expect(registry.retiredSubscriptions()).toMatchObject([{ ...expired, installationId: 'install-fcm' }])
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: senderDouble(async () => ({ kind: 'accepted' })) })
    opened.push(async () => { await delivery.close(); await registry.close() })
    // device-b's authorization ended; only device-a is still authorized.
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }] })
    await delivery.start()
    // Both halves: the record is purged, and the device's config read no longer lists a retirement.
    expect(registry.retiredSubscriptions()).toEqual([])
    expect(await registry.config(expired, 'install-fcm')).not.toHaveProperty('retiredSubscriptionFingerprints')
    expect(store.inspect().registrations).toMatchObject([{ deviceId: 'device-a' }])
  })

  it('keeps stale origin disposers idempotent and scoped to their own attachment', async () => {
    const { registry } = await makeRegistry()
    const sent: string[] = []
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: senderDouble(async ({ registration }) => { sent.push(registration.deviceId); return { kind: 'accepted' } }) })
    opened.push(() => delivery.close())
    const input = { scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }] }
    const oldDispose = delivery.attachOrigin(input)
    oldDispose()
    oldDispose()
    delivery.attachOrigin(input)
    oldDispose()
    await delivery.start()
    delivery.observe(source('replacement-origin'))
    await vi.waitFor(() => expect(sent).toEqual(['device-a']))
  })

  it('rechecks current authorization and exact Host eligibility before a retry', async () => {
    vi.useFakeTimers()
    const { registry, registrations } = await makeRegistry()
    const hostGate = deferred<void>()
    const retryGuardEntered = deferred<void>()
    let eligibleCalls = 0
    let authReads = 0
    const host = hostDouble({
      async reconcile() {
        eligibleCalls += 1
        // Gate the guard that PRECEDES the retry send (attempt 2's initial guard — the 4th
        // eligibility-counting call in this harness: admission, attempt-1 initial, attempt-1
        // post-send, attempt-2 initial). The accepted attempt settles without a post-send guard.
        if (eligibleCalls === 4) { retryGuardEntered.resolve(); await hostGate.promise }
        return 'eligible'
      },
      async eligible() { eligibleCalls += 1; return true },
    })
    const retryStarted = deferred<void>()
    let attempts = 0
    const ttlSeconds: number[] = []
    const sender = senderDouble(async input => {
      ttlSeconds.push(input.ttlSeconds)
      attempts += 1
      if (attempts === 1) return { kind: 'retry' }
      retryStarted.resolve()
      return { kind: 'accepted' }
    })
    const delivery = new PushDelivery({ host, registry, sender })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => {
      authReads += 1
      return [{ id: 'device-a', expiresAt: Date.now() + 60_000 }]
    } })
    await delivery.start()

    delivery.observe(source('retry-source', { expiresAt: Date.now() + 30_000 }))
    await vi.waitFor(() => expect(registry.snapshot().pending[0]?.attempts).toBe(1), { interval: 1 })
    vi.advanceTimersByTime(1_000)
    await retryGuardEntered.promise
    hostGate.resolve()
    await retryStarted.promise
    expect(attempts).toBe(2)
    expect(eligibleCalls).toBeGreaterThanOrEqual(2)
    expect(authReads).toBeGreaterThanOrEqual(2)
    expect(ttlSeconds[1]).toBeLessThan(ttlSeconds[0]!)
    expect(registrations[0]?.deviceId).toBe('device-a')
  })

  it('caps retryable failures at three attempts with 1000ms then 5000ms backoff and original TTL', async () => {
    vi.useFakeTimers()
    const { registry, store } = await makeRegistry()
    let attempts = 0
    const ttls: number[] = []
    const sender = senderDouble(async input => {
      ttls.push(input.ttlSeconds)
      attempts += 1
      return { kind: 'retry' }
    })
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }] })
    await delivery.start()

    delivery.observe(source('three-failures', { expiresAt: Date.now() + 30_000 }))
    await vi.waitFor(() => expect(store.inspect().pending[0]?.attempts).toBe(1), { interval: 1 })
    vi.advanceTimersByTime(999)
    expect(attempts).toBe(1)
    vi.advanceTimersByTime(1)
    await vi.waitFor(() => expect(store.inspect().pending[0]?.attempts).toBe(2), { interval: 1 })
    expect(ttls[1]).toBe(ttls[0]! - 1)
    vi.advanceTimersByTime(4_999)
    expect(attempts).toBe(2)
    vi.advanceTimersByTime(1)
    await vi.waitFor(() => expect(store.inspect().pending).toHaveLength(0), { interval: 1 })
    expect(attempts).toBe(3)
    expect(ttls[0]).toBeGreaterThan(0)
    expect(ttls[0]).toBeLessThanOrEqual(30)
    expect(ttls[1]).toBe(ttls[0]! - 1)
    expect(ttls[2]).toBe(ttls[0]! - 6)
    expect(store.inspect().receipts).toHaveLength(0)
  })

  it('real Host restart verifies a continued timed question from public cold projections and both inbox lanes', async () => {
    vi.useFakeTimers()
    const callId = 'continued-call'
    const active = [{ callId, state: 'continued', questions: [{ id: 'q1', question: 'private text not copied' }] }]
    const projectionValues: Record<string, any> = {
      userQuestions: { active, settled: [] },
      inbox: { 'next-turn': [], 'next-step': [] },
      mobilePushLifecycle: { latestTurn: 4, openTurn: null, lastTurnEnd: { turn: 4, reason: 'completed' }, latestGoalChange: null },
      goal: { current: { goal: { id: 'current-goal', revision: 9, phase: 'active' } } },
    }
    const { registry, store, keys } = await makeRegistry()
    const coldLeases: string[] = []
    const context = (isLive: boolean): ContextLike => {
      const listeners = new Map<string, Array<(...args: any[]) => unknown>>()
      const agent = { id: 'session-a', session: { id: 'session-a' }, inbox: { nextTurn: [], nextStep: [] } }
      return {
        on(event, listener) {
          const rows = listeners.get(event) ?? []
          rows.push(listener)
          listeners.set(event, rows)
          return () => listeners.set(event, rows.filter(item => item !== listener))
        },
        userQuestions: {}, approval: {},
        agents: { get: id => isLive && id === agent.id ? agent : undefined, list: () => isLive ? [agent] : [], roots: () => isLive ? [agent] : [], isOwnedBy: () => false },
        sessionProjections: {
          stateOf: (_session, key) => key === 'userQuestions' ? { questions: { active, settled: [] } } : key === 'turnBoundary' ? { openTurnStartSeq: 10, lastTurn: 4 } : undefined,
          snapshot: () => ({ asOfSeq: 10, values: projectionValues }),
          register: () => () => undefined,
        },
        sessionQuery: {
          async observeSession(id) {
            coldLeases.push(id)
            return { source: 'prepared', projections: { asOfSeq: 10, values: projectionValues }, [Symbol.dispose]() { coldLeases.push('disposed') } }
          },
        },
        // Used only by this harness to deliver the real public Host observer request.
        ...({ emit: (event: string, ...args: any[]) => {
          const chain = [...(listeners.get(event) ?? [])]
          const next = args.pop()
          const invoke = (index: number): unknown => chain[index]
            ? chain[index]!(...args, () => invoke(index + 1))
            : next(...args)
          return invoke(0)
        } } as unknown as Partial<ContextLike>),
      }
    }
    const firstContext = context(true) as ContextLike & { emit(event: string, ...args: any[]): unknown }
    const firstHost = createPushHost(firstContext)
    const emitted: PushSource[] = []
    firstHost.subscribe(item => emitted.push(item), () => undefined)
    const firstDelivery = new PushDelivery({ host: firstHost, registry, sender: senderDouble(async () => ({ kind: 'retry' })) })
    opened.push(async () => { await firstDelivery.close(); await firstHost.close(); await registry.close() })
    firstDelivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }] })
    await firstDelivery.start()
    const noAnswerer = Object.assign(new Error('no public answerer'), { code: 'NO_PROVIDER' })
    const signal = new AbortController().signal
    void Promise.resolve(firstContext.emit('user-questions/request', {
      agent: { id: 'session-a', session: { id: 'session-a' } },
      questions: [{ id: 'q1', question: 'not persisted' }],
      wait: { callId, timed: true }, signal,
    }, async () => { throw noAnswerer })).catch(() => undefined)
    await vi.advanceTimersByTimeAsync(250)
    expect(emitted).toHaveLength(1)
    const persistedSource = emitted[0]!
    expect(persistedSource.callId).toBe(callId)
    await vi.waitFor(() => expect(store.inspect().pending[0]?.attempts).toBe(1))
    expect(store.inspect().pending[0]?.source).toMatchObject({ sourceId: persistedSource.sourceId, callId })

    await firstDelivery.close()
    await firstHost.close()
    await registry.close()
    const restartedRegistry = new PushRegistry(store, () => keys)
    await restartedRegistry.initialize()
    const secondConfig = await restartedRegistry.config(owner('device-b'), 'install-device-b')
    await restartedRegistry.upsert(owner('device-b'), {
      installationId: 'install-device-b', subscription: { endpoint: 'https://web.push.apple.com/topic/device-b', keys: makeSubscriptionKeys() },
      locale: 'en', preferences, keyFingerprint: fingerprint(keys), ownerGeneration: secondConfig.ownerGeneration, registrationGeneration: secondConfig.registrationGeneration,
    })
    const retainedIntent = store.inspect().pending[0]!
    const unverifiable = (id: string, category: 'plan' | 'approval'): PushIntent => ({
      ...retainedIntent,
      id,
      source: { ...persistedSource, sourceId: id, category, callId: `${id}-call` },
      attempts: 0,
      nextAttemptAt: Date.now(),
    })
    await restartedRegistry.transact(snapshot => ({
      ...snapshot,
      pending: [...snapshot.pending, unverifiable('legacy-plan', 'plan'), unverifiable('legacy-approval', 'approval')],
    }))
    const restartedHost = createPushHost(context(false))
    const restartedSent: string[] = []
    const restartedDelivery = new PushDelivery({ host: restartedHost, registry: restartedRegistry, sender: senderDouble(async ({ registration }) => { restartedSent.push(registration.deviceId); return { kind: 'accepted' } }) })
    opened.push(async () => { await restartedDelivery.close(); await restartedHost.close(); await restartedRegistry.close() })
    restartedDelivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [
      { id: 'device-a', expiresAt: Date.now() + 60_000 }, { id: 'device-b', expiresAt: Date.now() + 60_000 },
    ] })
    await restartedDelivery.start()
    await expect(restartedHost.reconcile(persistedSource)).resolves.toBe('eligible')
    expect(store.inspect().pending.map(item => item.source.sourceId)).toEqual([persistedSource.sourceId])
    expect(restartedSent).toEqual([])
    expect(coldLeases).toContain('session-a')
    expect(coldLeases).toContain('disposed')

    // A goal/reason projection and unrelated queue entries do not settle this call.
    projectionValues.inbox['next-turn'].push({ role: 'user', source: { kind: 'ordinary' } })
    projectionValues.inbox['next-step'].push({ role: 'assistant', source: { kind: 'internal' } })
    projectionValues.mobilePushLifecycle.latestTurn = 5
    projectionValues.mobilePushLifecycle.lastTurnEnd = { turn: 5, reason: 'completed' }
    projectionValues.goal.current.goal = { id: 'current-goal', revision: 10, phase: 'active' }
    await expect(restartedHost.reconcile(persistedSource)).resolves.toBe('eligible')

    // Either public inbox lane carrying the exact reply marker makes this source stale.
    projectionValues.inbox['next-turn'].push({ role: 'user', source: { kind: 'user-question-reply', callId, outcome: 'answered' } })
    await expect(restartedHost.reconcile(persistedSource)).resolves.toBe('stale')
    projectionValues.inbox['next-turn'].pop()
    projectionValues.inbox['next-step'].push({ role: 'user', source: { kind: 'user-question-reply', callId, outcome: 'answered' } })
    await expect(restartedHost.reconcile(persistedSource)).resolves.toBe('stale')
    await restartedHost.close()
  })

  it('preserves fresh duplicate receipts on restart and never backfills a new recipient', async () => {
    const { registry, store, keys, registrations } = await makeRegistry()
    const sent: string[] = []
    const first = new PushDelivery({ host: hostDouble(), registry, sender: senderDouble(async ({ registration }) => { sent.push(registration.deviceId); return { kind: 'accepted' } }) })
    opened.push(() => first.close())
    const originInput = { scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [
      { id: 'device-a', expiresAt: Date.now() + 60_000 }, { id: 'device-b', expiresAt: Date.now() + 60_000 },
    ] }
    first.attachOrigin(originInput)
    await first.start()
    const persistedSource = source('restart-duplicate')
    first.observe(persistedSource)
    await vi.waitFor(() => expect(store.inspect().receipts).toHaveLength(1))
    const oldKey = registrations[0]!
    const duplicate: PushIntent = {
      id: 'pending-duplicate', key: { scopeId: oldKey.scopeId, deviceId: oldKey.deviceId, origin: oldKey.origin, installationId: oldKey.installationId },
      source: persistedSource, ownerGeneration: 0, recipientGeneration: oldKey.generation, attempts: 0, nextAttemptAt: Date.now(),
    }
    await registry.transact(snapshot => ({ ...snapshot, pending: [...snapshot.pending, duplicate] }))
    await first.close()
    await registry.close()

    const restartedRegistry = new PushRegistry(store, () => keys)
    await restartedRegistry.initialize()
    const config = await restartedRegistry.config(owner('device-b'), 'install-device-b')
    await restartedRegistry.upsert(owner('device-b'), {
      installationId: 'install-device-b', subscription: { endpoint: 'https://web.push.apple.com/topic/device-b', keys: makeSubscriptionKeys() },
      locale: 'en', preferences, keyFingerprint: fingerprint(keys), ownerGeneration: config.ownerGeneration, registrationGeneration: config.registrationGeneration,
    })
    const restarted = new PushDelivery({ host: hostDouble(), registry: restartedRegistry, sender: senderDouble(async ({ registration }) => { sent.push(registration.deviceId); return { kind: 'accepted' } }) })
    opened.push(() => restarted.close())
    restarted.attachOrigin(originInput)
    await restarted.start()
    await vi.waitFor(() => expect(store.inspect().pending).toHaveLength(0))

    expect(sent).toEqual(['device-a'])
    expect(store.inspect().receipts).toHaveLength(1)
    expect(store.inspect().references).toHaveLength(1)
  })

  it('drains owned requests on close and ignores a late Host observer', async () => {
    const { registry, store, registrations } = await makeRegistry()
    const requestStarted = deferred<void>()
    let observer: ((item: PushSource) => void) | undefined
    let unsubscribed = false
    const host = hostDouble({ subscribe(onSource) { observer = onSource; return () => { unsubscribed = true } } })
    const sender = senderDouble(async ({ signal }) => {
      requestStarted.resolve()
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      return { kind: 'cancelled' }
    })
    const delivery = new PushDelivery({ host, registry, sender })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }] })
    await delivery.start()
    observer?.(source('close-barrier'))
    await requestStarted.promise
    const closing = delivery.close()
    await closing
    expect(unsubscribed).toBe(true)
    const pendingCount = store.inspect().pending.length
    observer?.(source('late-observer'))
    await expect(delivery.test({ ...owner('device-a'), installationId: registrations[0]!.installationId })).rejects.toThrow(/unavailable/u)
    expect(store.inspect().pending).toHaveLength(pendingCount)
    expect(store.inspect().receipts).toHaveLength(0)
  })

  it('does not resolve a reference when the public stored target Session is missing', async () => {
    const { registry, store } = await makeRegistry()
    const resolveTarget = vi.fn(async (item: PushSource) => ({ sessionId: item.targetSessionId, interaction: 'current' as const }))
    const sessionExists = vi.fn(async () => false)
    const delivery = new PushDelivery({ host: hostDouble({ sessionExists, resolveTarget }), registry, sender: senderDouble(async () => ({ kind: 'accepted' })) })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }] })
    await delivery.start()
    delivery.observe(source('deleted-session-tap'))
    await vi.waitFor(() => expect(store.inspect().references).toHaveLength(1))
    const reference = store.inspect().references[0]!.reference

    await expect(delivery.resolve(owner('device-a'), reference)).resolves.toBeUndefined()
    expect(sessionExists).toHaveBeenCalledWith('session-a')
    expect(resolveTarget).not.toHaveBeenCalled()
  })

  it('resolves only an unexpired tap reference belonging to the current owner', async () => {
    const { registry, store, registrations } = await makeRegistry()
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: senderDouble(async () => ({ kind: 'accepted' })) })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }] })
    await delivery.start()
    delivery.observe(source('tap-source'))
    await vi.waitFor(() => expect(store.inspect().references).toHaveLength(1))
    const reference = store.inspect().references[0]!.reference
    const key = registrations[0]!
    await expect(delivery.resolve(owner(key.deviceId), reference)).resolves.toEqual({ sessionId: 'session-a', interaction: 'current' })
    await expect(delivery.resolve(owner('other-device'), reference)).resolves.toBeUndefined()
    await expect(delivery.resolve(owner(key.deviceId), 'unknown-reference')).resolves.toBeUndefined()
  })

  it('rate-limits provider-accepted tests and shares the four-slot send pool with 60-second TTL', async () => {
    const deviceIds = ['device-a', 'device-b', 'device-c', 'device-d', 'device-e']
    const { registry, registrations } = await makeRegistry(deviceIds)
    const firstFour = deferred<void>()
    const releaseAlerts = deferred<void>()
    const testStarted = deferred<void>()
    let concurrent = 0
    let maximum = 0
    let activeAlerts = 0
    let testTtl: number | undefined
    const sender = senderDouble(async input => {
      concurrent += 1
      maximum = Math.max(maximum, concurrent)
      const title = (JSON.parse(input.payload) as { notification: { title: string } }).notification.title
      try {
        if (title === 'Test notification') {
          testTtl = input.ttlSeconds
          testStarted.resolve()
          return { kind: 'accepted' }
        }
        activeAlerts += 1
        if (activeAlerts === 4) firstFour.resolve()
        await releaseAlerts.promise
        return { kind: 'accepted' }
      } finally {
        concurrent -= 1
      }
    })
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => deviceIds.map(id => ({ id, expiresAt: Date.now() + 60_000 })) })
    await delivery.start()
    delivery.observe(source('pool-before-test'))
    await firstFour.promise

    const key = { ...owner('device-e'), installationId: registrations[4]!.installationId }
    const result = delivery.test(key)
    await expect(delivery.test(key)).rejects.toThrow(/rate_limited/u)
    releaseAlerts.resolve()
    await testStarted.promise
    await expect(result).resolves.toBeUndefined()
    expect(testTtl).toBe(60)
    expect(maximum).toBe(4)
  })

  it('sends a Test notification that navigates to the same-origin bare root without any resolver row or Session', async () => {
    const { registry, store, registrations } = await makeRegistry()
    const resolveTarget = vi.fn(async (item: PushSource) => ({ sessionId: item.targetSessionId, interaction: 'current' as const }))
    const sessionExists = vi.fn(async () => true)
    let testPayload: { notification?: { title?: string; navigate?: string } } | undefined
    const sender = senderDouble(async sendInput => {
      testPayload = JSON.parse(sendInput.payload)
      return { kind: 'accepted' }
    })
    const delivery = new PushDelivery({ host: hostDouble({ sessionExists, resolveTarget }), registry, sender })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }] })
    await delivery.start()

    await expect(delivery.test({ ...owner('device-a'), installationId: registrations[0]!.installationId })).resolves.toBeUndefined()
    expect(testPayload?.notification?.title).toBe('Test notification')
    // The Test tap target is the bare app root: no mobile-push reference is emitted, so no
    // resolver row, Session lookup or fabricated target can ever be involved in a Test tap.
    expect(testPayload?.notification?.navigate).toBe('/')
    expect(store.inspect().references).toHaveLength(0)
    expect(store.inspect().pending).toHaveLength(0)
    expect(store.inspect().receipts).toHaveLength(0)
    expect(sessionExists).not.toHaveBeenCalled()
    expect(resolveTarget).not.toHaveBeenCalled()
  })

  it('keeps ordinary alert payloads on the opaque one-time reference shape with a persisted resolver row', async () => {
    const { registry, store, registrations } = await makeRegistry()
    let alertNavigate: string | undefined
    const sender = senderDouble(async sendInput => {
      alertNavigate = (JSON.parse(sendInput.payload) as { notification?: { navigate?: string } }).notification?.navigate
      return { kind: 'accepted' }
    })
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }] })
    await delivery.start()

    delivery.observe(source('alert-shape-control'))
    await vi.waitFor(() => expect(store.inspect().references).toHaveLength(1))
    expect(alertNavigate).toMatch(/^\/\?mobile-push=[A-Za-z0-9_-]{1,256}$/u)
    expect(alertNavigate?.endsWith(store.inspect().references[0]!.reference)).toBe(true)
    await expect(delivery.resolve(owner(registrations[0]!.deviceId), store.inspect().references[0]!.reference))
      .resolves.toEqual({ sessionId: 'session-a', interaction: 'current' })
  })
  it('prunes orphaned defer entries against the pending set on maintenance and clears them on close', async () => {
    vi.useFakeTimers()
    const { store, registry, registrations } = await makeRegistry()
    // Admission proves eligibility, then every send-guard reconciliation fails transiently so the intent defers.
    const host = hostDouble({
      eligible: async () => true,
      reconcile: async () => { throw new Error('transient reconciliation failure') },
    })
    const send = vi.fn(async () => ({ kind: 'accepted' as const }))
    const delivery = new PushDelivery({ host, registry, sender: senderDouble(send) })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }] })
    await delivery.start()
    delivery.observe(source('defer-orphan-control'))
    await vi.waitFor(() => expect(store.inspect().pending).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(0)
    const intentId = store.inspect().pending[0]!.id
    expect(send).not.toHaveBeenCalled()
    expect(store.inspect().pending).toHaveLength(1)
    // Registry disable removes the pending row independently of delivery's own removal paths.
    await registry.disable(registrations[0]!)
    expect(store.inspect().pending).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(30_000)
    const pruneCalls = vi.mocked(pruneOrphanedDeferrals).mock.calls
    expect(pruneCalls.length).toBeGreaterThanOrEqual(1)
    const deferredMap = pruneCalls[0]![0]
    expect(deferredMap.has(intentId)).toBe(false)
    await delivery.close()
    expect(deferredMap.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('retains a durable outcome through transient unverifiable sweeps and send guard, then delivers on recheck', async () => {
    vi.useFakeTimers()
    const { registry, store, registrations } = await makeRegistry()
    const harness = realHostHarness({ values: unverifiableOutcomeValues })
    const host = createPushHost(harness.ctx)
    const send = vi.fn(async () => ({ kind: 'accepted' as const }))
    const delivery = new PushDelivery({ host, registry, sender: senderDouble(send) })
    opened.push(async () => { await delivery.close(); await host.close() })
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 120_000 }] })
    await seedIntent(registry, registrations[0]!, source('transient-outcome', { expiresAt: Date.now() + 120_000 }))
    await delivery.start()
    // Startup saw only transient unverifiable proof: durable work survives and nothing is sent without proof.
    expect(store.inspect().pending).toHaveLength(1)
    expect(send).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(30_000)
    // Still unverifiable on the periodic sweep and the send guard: deferred again, still no provider call.
    expect(store.inspect().pending).toHaveLength(1)
    expect(send).not.toHaveBeenCalled()
    harness.setValues(eligibleOutcomeValues)
    await vi.advanceTimersByTimeAsync(30_000)
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1), { interval: 1 })
    expect(store.inspect().pending).toHaveLength(0)
    expect(store.inspect().receipts).toHaveLength(1)
  })

  it('retains a durable question with callId through an unverifiable session-change recheck, then delivers', async () => {
    vi.useFakeTimers()
    const { registry, store, registrations } = await makeRegistry()
    const harness = realHostHarness({ values: {} })
    const host = createPushHost(harness.ctx)
    const send = vi.fn(async () => ({ kind: 'accepted' as const }))
    const delivery = new PushDelivery({ host, registry, sender: senderDouble(send) })
    opened.push(async () => { await delivery.close(); await host.close() })
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 120_000 }] })
    await delivery.start()
    await seedIntent(registry, registrations[0]!, source('durable-question', { category: 'question', callId: 'durable-question-call', turn: 2 }))
    harness.emitSessionEvent({ type: 'turn/start', data: { turn: 9 } })
    await vi.advanceTimersByTimeAsync(0)
    expect(store.inspect().pending).toHaveLength(1)
    expect(send).not.toHaveBeenCalled()
    harness.setValues(eligibleQuestionValues)
    harness.emitSessionEvent({ type: 'turn/start', data: { turn: 10 } })
    // The unverifiable sweep's 30-second defer bounds recheck cadence; the next wake delivers once proof exists.
    await vi.advanceTimersByTimeAsync(30_000)
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1), { interval: 1 })
    expect(store.inspect().pending).toHaveLength(0)
  })

  it('defers a due intent while its origin is detached and delivers promptly on re-attach', async () => {
    vi.useFakeTimers()
    const { keys, registry, store, registrations } = await makeRegistry()
    const deviceB = await registerSecondOrigin(registry, keys)
    const send = vi.fn(async () => ({ kind: 'accepted' as const }))
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: senderDouble(send) })
    opened.push(() => delivery.close())
    const originA = () => ({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 120_000 }] })
    const detachA = delivery.attachOrigin(originA())
    const detachB = delivery.attachOrigin({ scopeId: 'scope-b', origin: 'https://other.example.test', authorizedDevices: async () => [{ id: 'device-b', expiresAt: Date.now() + 120_000 }] })
    await seedIntent(registry, registrations[0]!, source('detach-survival', { expiresAt: Date.now() + 120_000 }))
    await seedIntent(registry, deviceB, source('other-origin-intent', { sessionId: 'session-b', targetSessionId: 'session-b', expiresAt: Date.now() + 120_000 }))
    detachA()
    detachB()
    await delivery.start()
    await vi.advanceTimersByTimeAsync(0)
    // Both due intents survive their detached origins instead of being dropped, and nothing sends.
    expect(store.inspect().pending.map(row => row.source.sourceId).sort()).toEqual(['detach-survival', 'other-origin-intent'])
    expect(send).not.toHaveBeenCalled()
    // Re-attaching origin A clears only A-bound deferrals and delivers promptly, without advancing the 30 s recheck.
    delivery.attachOrigin(originA())
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1), { interval: 1 })
    expect(store.inspect().receipts.some(row => row.sourceId === 'detach-survival')).toBe(true)
    expect(store.inspect().pending.map(row => row.source.sourceId)).toEqual(['other-origin-intent'])
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('sweeps a never-re-attached deferred intent at its original TTL without delivering', async () => {
    vi.useFakeTimers()
    const { registry, store, registrations } = await makeRegistry()
    const send = vi.fn(async () => ({ kind: 'accepted' as const }))
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: senderDouble(send) })
    opened.push(() => delivery.close())
    const detach = delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 120_000 }] })
    await seedIntent(registry, registrations[0]!, source('detach-expiry', { expiresAt: Date.now() + 120_000 }))
    detach()
    await delivery.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(store.inspect().pending).toHaveLength(1)
    // Past the source TTL plus one maintenance interval the deferral ends in expiry removal, never a send.
    await vi.advanceTimersByTimeAsync(150_000)
    expect(store.inspect().pending).toHaveLength(0)
    expect(store.inspect().receipts).toHaveLength(0)
    expect(send).not.toHaveBeenCalled()
  })

  it('removes a detached-then-revoked intent by authorization denial on re-attach, never sending', async () => {
    vi.useFakeTimers()
    const { registry, store, registrations } = await makeRegistry()
    const send = vi.fn(async () => ({ kind: 'accepted' as const }))
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: senderDouble(send) })
    opened.push(() => delivery.close())
    let authorized = true
    const authorizedDevices = vi.fn(async () => authorized ? [{ id: 'device-a', expiresAt: Date.now() + 120_000 }] : [])
    const originInput = { scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices }
    const detach = delivery.attachOrigin(originInput)
    await seedIntent(registry, registrations[0]!, source('detach-revoke', { expiresAt: Date.now() + 120_000 }))
    detach()
    await delivery.start()
    await vi.advanceTimersByTimeAsync(0)
    // The fixed behavior keeps the due intent pending while the origin is detached.
    expect(store.inspect().pending).toHaveLength(1)
    expect(send).not.toHaveBeenCalled()
    // The device is revoked while detached; re-attachment re-reads authorization and denies — no revival.
    authorized = false
    const readsBefore = authorizedDevices.mock.calls.length
    delivery.attachOrigin(originInput)
    await vi.waitFor(() => expect(store.inspect().pending).toHaveLength(0))
    expect(authorizedDevices.mock.calls.length).toBeGreaterThan(readsBefore)
    expect(send).not.toHaveBeenCalled()
    expect(store.inspect().receipts).toHaveLength(0)
  })

  it('delivers through a replaced origin object without deferral', async () => {
    vi.useFakeTimers()
    const { registry, store, registrations } = await makeRegistry()
    const send = vi.fn(async () => ({ kind: 'accepted' as const }))
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: senderDouble(send) })
    opened.push(() => delivery.close())
    const originInput = () => ({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 120_000 }] })
    delivery.attachOrigin(originInput())
    await seedIntent(registry, registrations[0]!, source('replace-origin', { expiresAt: Date.now() + 120_000 }))
    // A second attach replaces the origin object; the current origin resolves and delivers.
    delivery.attachOrigin(originInput())
    await delivery.start()
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1), { interval: 1 })
    expect(store.inspect().pending).toHaveLength(0)
    expect(store.inspect().receipts.some(row => row.sourceId === 'replace-origin')).toBe(true)
  })

  it('keeps the Test reject and resolver unavailable while the origin is detached', async () => {
    vi.useFakeTimers()
    const { registry, store, registrations } = await makeRegistry()
    const send = vi.fn(async () => ({ kind: 'accepted' as const }))
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: senderDouble(send) })
    opened.push(() => delivery.close())
    const detach = delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 120_000 }] })
    await seedIntent(registry, registrations[0]!, source('resolve-detach', { expiresAt: Date.now() + 120_000 }))
    await delivery.start()
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1), { interval: 1 })
    const reference = store.inspect().references[0]!.reference
    detach()
    await expect(delivery.test({ ...owner('device-a'), installationId: registrations[0]!.installationId })).rejects.toThrow('push_test_unavailable')
    await expect(delivery.resolve(owner('device-a'), reference)).resolves.toBeUndefined()
  })

  it('defers an in-flight send cancelled by origin detach and redelivers after re-attach', async () => {
    vi.useFakeTimers()
    const { registry, store, registrations } = await makeRegistry()
    const inFlight = deferred<void>()
    const release = deferred<void>()
    let calls = 0
    const send = vi.fn(async () => {
      calls += 1
      if (calls === 1) { inFlight.resolve(); await release.promise; return { kind: 'cancelled' as const } }
      return { kind: 'accepted' as const }
    })
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: senderDouble(send) })
    opened.push(() => delivery.close())
    const originInput = () => ({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 120_000 }] })
    const detach = delivery.attachOrigin(originInput())
    await seedIntent(registry, registrations[0]!, source('inflight-detach', { expiresAt: Date.now() + 120_000 }))
    await delivery.start()
    await inFlight.promise
    // The detach aborts the in-flight send; its cancelled result must defer (origin-state), not drop.
    detach()
    release.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(store.inspect().pending).toHaveLength(1)
    expect(send).toHaveBeenCalledTimes(1)
    // Re-attach clears the deferral and redelivers once within the original TTL.
    delivery.attachOrigin(originInput())
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2), { interval: 1 })
    expect(store.inspect().pending).toHaveLength(0)
    expect(store.inspect().receipts.some(row => row.sourceId === 'inflight-detach')).toBe(true)
  })

  it('never re-sends a provider-accepted notification after origin detach', async () => {
    vi.useFakeTimers()
    const { registry, store, registrations } = await makeRegistry()
    const inFlight = deferred<void>()
    const release = deferred<void>()
    const send = vi.fn(async () => { inFlight.resolve(); await release.promise; return { kind: 'accepted' as const } })
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: senderDouble(send) })
    opened.push(() => delivery.close())
    const originInput = () => ({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 120_000 }] })
    const detach = delivery.attachOrigin(originInput())
    await seedIntent(registry, registrations[0]!, source('accepted-detach', { expiresAt: Date.now() + 120_000 }))
    await delivery.start()
    await inFlight.promise
    // The provider already accepted; the origin detaches while the post-send guard would run.
    detach()
    release.resolve()
    await vi.advanceTimersByTimeAsync(0)
    // Accepted delivery is terminal: the receipt is written and nothing waits for a re-attach.
    expect(store.inspect().pending).toHaveLength(0)
    expect(store.inspect().receipts.some(row => row.sourceId === 'accepted-detach')).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
    // Re-attachment must never produce a second provider send for the accepted source.
    delivery.attachOrigin(originInput())
    await vi.advanceTimersByTimeAsync(0)
    expect(send).toHaveBeenCalledTimes(1)
    expect(store.inspect().pending).toHaveLength(0)
  })

  it('drops non-reconstructible plan, approval and callId-less question intents instead of deferring them', async () => {
    vi.useFakeTimers()
    const { registry, store, registrations } = await makeRegistry()
    const harness = realHostHarness({ values: {} })
    const host = createPushHost(harness.ctx)
    const send = vi.fn(async () => ({ kind: 'accepted' as const }))
    const delivery = new PushDelivery({ host, registry, sender: senderDouble(send) })
    opened.push(async () => { await delivery.close(); await host.close() })
    await seedIntent(registry, registrations[0]!, source('cold-plan', { category: 'plan', callId: 'cold-plan-call' }))
    await seedIntent(registry, registrations[0]!, source('cold-approval', { category: 'approval', callId: 'cold-approval-call' }))
    await seedIntent(registry, registrations[0]!, source('legacy-question', { category: 'question' }))
    await delivery.start()
    expect(store.inspect().pending).toHaveLength(0)
    expect(send).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(store.inspect().pending).toHaveLength(0)
    expect(send).not.toHaveBeenCalled()
  })

  it('drops stale, missing-session and expired intents without provider calls', async () => {
    vi.useFakeTimers()
    const { registry, store, registrations } = await makeRegistry()
    const harness = realHostHarness({ values: staleOutcomeValues })
    const host = createPushHost(harness.ctx)
    const send = vi.fn(async () => ({ kind: 'accepted' as const }))
    const delivery = new PushDelivery({ host, registry, sender: senderDouble(send) })
    opened.push(async () => { await delivery.close(); await host.close() })
    await seedIntent(registry, registrations[0]!, source('newer-turn-stale'))
    await seedIntent(registry, registrations[0]!, source('already-expired', { expiresAt: Date.now() - 1_000 }))
    await delivery.start()
    expect(store.inspect().pending).toHaveLength(0)
    expect(send).not.toHaveBeenCalled()
    const notFound = Object.assign(new Error('session missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
    harness.setError(notFound)
    await seedIntent(registry, registrations[0]!, source('missing-session'))
    harness.emitSessionEvent({ type: 'turn/start', data: { turn: 11 } })
    await vi.waitFor(() => expect(store.inspect().pending).toHaveLength(0))
    expect(send).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(store.inspect().pending).toHaveLength(0)
    expect(send).not.toHaveBeenCalled()
  })

  it('never sends when a held verification outlives recipient consent', async () => {
    vi.useFakeTimers()
    const { registry, store, registrations } = await makeRegistry()
    const harness = realHostHarness({ values: eligibleOutcomeValues })
    const host = createPushHost(harness.ctx)
    const send = vi.fn(async () => ({ kind: 'accepted' as const }))
    const delivery = new PushDelivery({ host, registry, sender: senderDouble(send) })
    opened.push(async () => { await delivery.close(); await host.close() })
    await seedIntent(registry, registrations[0]!, source('held-verification'))
    const hold = harness.holdObservation()
    const starting = delivery.start()
    await registry.disable(registrations[0]!)
    hold.resolve(undefined)
    await starting
    await vi.advanceTimersByTimeAsync(30_000)
    expect(store.inspect().pending).toHaveLength(0)
    expect(store.inspect().receipts).toHaveLength(0)
    expect(send).not.toHaveBeenCalled()
  })

  it('defers an allowed-eligibility send when authorization reads fail, and delivers once they recover', async () => {
    vi.useFakeTimers()
    const { registry, store, registrations } = await makeRegistry()
    const harness = realHostHarness({ values: eligibleOutcomeValues })
    const host = createPushHost(harness.ctx)
    const send = vi.fn(async () => ({ kind: 'accepted' as const }))
    const delivery = new PushDelivery({ host, registry, sender: senderDouble(send) })
    opened.push(async () => { await delivery.close(); await host.close() })
    let authWorks = false
    delivery.attachOrigin({
      scopeId: 'scope-a', origin: 'https://mobile.example.test',
      authorizedDevices: async () => {
        if (!authWorks) throw new Error('authorization reader unavailable')
        return [{ id: 'device-a', expiresAt: Date.now() + 60_000 }]
      },
    })
    await delivery.start()
    await seedIntent(registry, registrations[0]!, source('auth-outage', { expiresAt: Date.now() + 120_000 }))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(store.inspect().pending).toHaveLength(1)
    expect(send).not.toHaveBeenCalled()
    authWorks = true
    await vi.advanceTimersByTimeAsync(30_000)
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1), { interval: 1 })
    expect(store.inspect().pending).toHaveLength(0)
  })

  it('accounts an admission-cancelled send as a bounded retry with backoff when the later guard allows', async () => {
    vi.useFakeTimers()
    const { registry, store } = await makeRegistry()
    let sendCalls = 0
    const sender = senderDouble(async () => {
      sendCalls += 1
      return sendCalls >= 4 ? { kind: 'accepted' as const } : { kind: 'cancelled' as const }
    })
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }] })
    await delivery.start()

    delivery.observe(source('cancelled-admission', { expiresAt: Date.now() + 30_000 }))
    await vi.waitFor(() => expect(store.inspect().pending[0]?.attempts).toBe(1), { interval: 1 })
    expect(sendCalls).toBe(1)
    vi.advanceTimersByTime(999)
    expect(sendCalls).toBe(1)
    vi.advanceTimersByTime(1)
    await vi.waitFor(() => expect(store.inspect().pending[0]?.attempts).toBe(2), { interval: 1 })
    expect(sendCalls).toBe(2)
    vi.advanceTimersByTime(4_999)
    expect(sendCalls).toBe(2)
    vi.advanceTimersByTime(1)
    // Third cancelled admission reaches MAX_ATTEMPTS and drops the intent without receipts.
    await vi.waitFor(() => expect(store.inspect().pending).toHaveLength(0), { interval: 1 })
    expect(sendCalls).toBe(3)
    expect(store.inspect().receipts).toHaveLength(0)
    vi.advanceTimersByTimeAsync(30_000)
    expect(sendCalls).toBe(3)
  })

  it('drops an intent on denied cancellation and only defers unverifiable cancellation within its TTL', async () => {
    vi.useFakeTimers()
    const { registry, store, registrations } = await makeRegistry()
    let reconcileCalls = 0
    let denyLater = false
    const host = hostDouble({
      eligible: async () => true,
      reconcile: async () => {
        reconcileCalls += 1
        if (reconcileCalls >= 2) {
          if (denyLater) return 'stale'
          throw new Error('transient host failure')
        }
        return 'eligible'
      },
    })
    const send = vi.fn(async () => ({ kind: 'cancelled' as const }))
    const delivery = new PushDelivery({ host, registry, sender: senderDouble(send) })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 120_000 }] })
    await delivery.start()

    // Denied cancellation removes the intent immediately with exactly one provider call.
    denyLater = true
    delivery.observe(source('denied-cancel'))
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1), { interval: 1 })
    await vi.waitFor(() => expect(store.inspect().pending).toHaveLength(0), { interval: 1 })

    // Unverifiable cancellation keeps the intent for the bounded recheck and never resends without proof.
    denyLater = false
    reconcileCalls = 0
    send.mockClear()
    delivery.observe(source('unverifiable-cancel'))
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1), { interval: 1 })
    await vi.advanceTimersByTimeAsync(0)
    expect(store.inspect().pending).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(send).toHaveBeenCalledTimes(1)
    expect(store.inspect().pending).toHaveLength(1)
    // Past original expiry the next 30-second maintenance removes the deferred intent; nothing ever resends.
    await vi.advanceTimersByTimeAsync(65_000)
    expect(send).toHaveBeenCalledTimes(1)
    expect(store.inspect().pending).toHaveLength(0)
    expect(registrations[0]?.deviceId).toBe('device-a')
  })

  it.each([
    ['gone' as const],
    ['suspended' as const],
  ])('settles a Test %s result against the captured registration before failing', async (outcome) => {
    const { registry, registrations } = await makeRegistry()
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: senderDouble(async () => ({ kind: outcome })) })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }] })
    await delivery.start()
    const key = { scopeId: registrations[0]!.scopeId, deviceId: registrations[0]!.deviceId, origin: registrations[0]!.origin, installationId: registrations[0]!.installationId }
    await expect(delivery.test(key)).rejects.toThrow('push_test_unavailable')
    if (outcome === 'gone') {
      expect(registry.snapshot().registrations).toHaveLength(0)
    } else {
      expect(registry.snapshot().registrations).toMatchObject([{ health: 'suspended', generation: registrations[0]!.generation + 1 }])
    }
  })

  it('never lets a late Test gone result settle a newer registration generation', async () => {
    const { registry, registrations } = await makeRegistry()
    const held = deferred<{ kind: 'gone' }>()
    let testSendEntered = false
    const delivery = new PushDelivery({
      host: hostDouble(), registry,
      sender: senderDouble(async input => {
        if (JSON.parse(input.payload as string).notification?.navigate === '/') {
          testSendEntered = true
          await held.promise
        }
        return { kind: 'accepted' as const }
      }),
    })
    opened.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }] })
    await delivery.start()
    const key = { scopeId: registrations[0]!.scopeId, deviceId: registrations[0]!.deviceId, origin: registrations[0]!.origin, installationId: registrations[0]!.installationId }
    const testPromise = delivery.test(key)
    await vi.waitFor(() => expect(testSendEntered).toBe(true))
    // Replace the enrollment while the Test result is in flight; the newer generation must stay untouched.
    const fields = owner('device-a')
    const config = await registry.config(fields, 'install-device-a')
    await registry.upsert(fields, {
      installationId: 'install-device-a',
      subscription: { endpoint: 'https://web.push.apple.com/topic/device-a-replaced', keys: makeSubscriptionKeys() },
      locale: 'en', preferences, keyFingerprint: registrations[0]!.keyFingerprint,
      ownerGeneration: config.ownerGeneration, registrationGeneration: config.registrationGeneration,
    })
    held.resolve({ kind: 'gone' })
    await expect(testPromise).rejects.toThrow('push_test_unavailable')
    expect(registry.snapshot().registrations).toMatchObject([{ health: 'ready' }])
    expect(registry.snapshot().registrations).toHaveLength(1)
  })

  it('a Test against a retired endpoint records the retirement before failing', async () => {
    const { registry, keys, registrations: [apple] } = await makeRegistry()
    const fields = owner('device-a')
    const { registration: fcm } = await registry.upsert(fields, {
      installationId: 'install-fcm', subscription: { endpoint: 'https://fcm.googleapis.com/wp/device:test-gone', keys: makeSubscriptionKeys() },
      locale: 'en', preferences, keyFingerprint: fingerprint(keys), ownerGeneration: 0, registrationGeneration: 0,
    })
    const before = await registry.config(fields, 'install-fcm')
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: senderDouble(async () => ({ kind: 'gone' })) })
    opened.push(async () => { await delivery.close(); await registry.close() })
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }] })
    await delivery.start()
    await expect(delivery.test({ ...fields, installationId: 'install-fcm' })).rejects.toThrow('push_test_unavailable')
    // The record is written before the Test fails, carrying the fingerprint config returned before the retirement.
    expect(registry.retiredSubscriptions()).toMatchObject([{ ...fields, installationId: 'install-fcm', fingerprint: before.subscriptionFingerprint }])
    expect(await registry.config(fields, 'install-fcm')).toMatchObject({ status: 'disabled', retiredSubscriptionFingerprints: [before.subscriptionFingerprint] })
    expect(registry.snapshot().registrations).toEqual([apple])
    // The same subscription is refused from here on, until it is repaired.
    const listed = await registry.config(fields, 'install-fcm')
    await expect(registry.upsert(fields, { installationId: 'install-fcm', subscription: fcm.subscription, locale: 'en', preferences, keyFingerprint: fingerprint(keys),
      ownerGeneration: listed.ownerGeneration, registrationGeneration: listed.registrationGeneration })).rejects.toThrow('push_subscription_retired')
  })

  it('never records a retirement from a cancelled or superseded send', async () => {
    const { registry, store, keys, registrations: [apple] } = await makeRegistry()
    const fields = owner('device-b')
    const { registration: fcm } = await registry.upsert(fields, {
      installationId: 'install-fcm', subscription: { endpoint: 'https://fcm.googleapis.com/wp/device:cancel', keys: makeSubscriptionKeys() },
      locale: 'en', preferences, keyFingerprint: fingerprint(keys), ownerGeneration: 0, registrationGeneration: 0,
    })
    expect(fcm.enabled).toBe(true)
    const held = deferred<{ kind: 'gone' }>()
    const testEntered = deferred<void>()
    let ordinary = 0
    // Frozen clock: the cancelled intent's one-second retry never falls due, so only the sends
    // this test names can reach the provider.
    const clock = Date.now()
    const delivery = new PushDelivery({ host: hostDouble(), registry, now: () => clock, sender: senderDouble(async input => {
      if (input.registration.installationId !== 'install-fcm') return { kind: 'accepted' }
      // A Test payload navigates to the bare root (as the existing late-Test case distinguishes it).
      if ((JSON.parse(input.payload as string) as { notification?: { navigate?: string } }).notification?.navigate === '/') {
        // The first Test's answer waits behind a barrier; a later Test answers with a current gone.
        testEntered.resolve()
        return held.promise
      }
      ordinary += 1
      // The first ordinary send is cancelled by the provider handshake; a later one answers gone.
      return ordinary === 1 ? { kind: 'cancelled' } : { kind: 'gone' }
    }) })
    opened.push(async () => { await delivery.close(); await registry.close() })
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: async () => [
      { id: 'device-a', expiresAt: Date.now() + 60_000 }, { id: 'device-b', expiresAt: Date.now() + 60_000 },
    ] })
    await delivery.start()

    // Cancelled: the row stays and nothing is recorded.
    delivery.observe(source('retire-cancelled'))
    await vi.waitFor(() => expect(ordinary).toBe(1))
    await vi.waitFor(() => expect(store.inspect().pending.find(row => row.key.installationId === 'install-fcm')?.attempts).toBe(1))
    expect(registry.retiredSubscriptions()).toEqual([])
    expect(registry.snapshot().registrations).toMatchObject([apple!, { installationId: 'install-fcm', health: 'ready' }])

    // Superseded: a late gone for a replaced generation is ignored, as before, and records nothing.
    const testPromise = delivery.test({ ...fields, installationId: 'install-fcm' })
    // Handled from the start: the assertion below still owns the failure, and a rejection cannot go unhandled.
    testPromise.catch(() => {})
    let replaced: Awaited<ReturnType<typeof registry.upsert>>
    // Released in every outcome: anything that fails between here and the superseding upsert (the
    // barrier below, the guards read, the upsert itself) must not leave the parked Test holding
    // close() open, so the failure reads as the assertion it is instead of a teardown hang.
    try {
      // The barrier does not wait forever: if the Test settles before it reaches the parked send,
      // say so instead of hanging here until the test timeout (resolve and reject are both early).
      const reachedBarrier = await Promise.race([
        testEntered.promise.then(() => true),
        testPromise.then(() => false, () => false),
      ])
      if (!reachedBarrier) throw new Error('the Test settled before it reached the send barrier')
      const guards = await registry.config(fields, 'install-fcm')
      replaced = await registry.upsert(fields, {
        installationId: 'install-fcm', subscription: { endpoint: 'https://fcm.googleapis.com/wp/device:replaced', keys: makeSubscriptionKeys() },
        locale: 'en', preferences, keyFingerprint: fingerprint(keys), ownerGeneration: guards.ownerGeneration, registrationGeneration: guards.registrationGeneration,
      })
    } finally {
      held.resolve({ kind: 'gone' })
    }
    await expect(testPromise).rejects.toThrow('push_test_unavailable')
    expect(registry.snapshot().registrations).toMatchObject([apple!, { installationId: 'install-fcm', generation: replaced.registration.generation, health: 'ready' }])
    expect(registry.retiredSubscriptions()).toEqual([])

    // A current gone does record: the replaced subscription, read from config before its retirement.
    const current = await registry.config(fields, 'install-fcm')
    delivery.observe(source('retire-current', { turn: 2 }))
    await vi.waitFor(() => expect(registry.snapshot().registrations).toEqual([apple]))
    expect(registry.snapshot().registrations).toEqual([apple])
    expect(registry.retiredSubscriptions()).toMatchObject([{ ...fields, installationId: 'install-fcm', fingerprint: current.subscriptionFingerprint }])
  })
})

describe('capacity-aware wake scheduling', () => {
  const capacityDevices = ['a', 'b', 'c', 'd', 'e']
  const capacityOrigin = () => ({
    scopeId: 'scope-a', origin: 'https://mobile.example.test',
    authorizedDevices: async () => capacityDevices.map(id => ({ id, expiresAt: Date.now() + 60_000 })),
  })

  it('capacity: schedules no zero-delay wake timers while four held sends saturate the send pool', async () => {
    vi.useFakeTimers()
    const wakes = spySchedulerWakes()
    const { registry, registrations } = await makeRegistry(capacityDevices)
    const pool = capacitySender()
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: pool.sender })
    opened.push(() => delivery.close())
    try {
      delivery.attachOrigin(capacityOrigin())
      for (const registration of registrations) await seedIntent(registry, registration, source(`capacity-saturation-${registration.deviceId}`))
      await delivery.start()
      // Four sends hold every slot; the fifth identical intent stays queued and already due.
      await pool.awaitEntry(4)
      expect(pool.sendCount()).toBe(4)
      expect(pool.maxConcurrency()).toBe(4)
      // A bounded fake-time window: saturation must rely on completion callbacks, not recurring zero-delay wakes.
      await vi.advanceTimersByTimeAsync(100)
      expect(pool.sendCount()).toBe(4)
      expect(wakes.zeroDelayWakes(), 'zero-delay scheduler wakes while saturated').toBe(0)
      expect(vi.getTimerCount(), 'owned timers while saturated (only the reconcile interval)').toBe(1)
      // Freeing one slot starts exactly the fifth queued send through the completion callback.
      pool.release(0)
      await pool.awaitEntry(5)
      expect(pool.sendCount()).toBe(5)
      expect(pool.maxConcurrency()).toBe(4)
      expect(wakes.zeroDelayWakes()).toBe(0)
    } finally {
      pool.releaseAll()
      await delivery.close()
      wakes.restore()
    }
  })

  it('capacity: clears a pre-existing future wake when send slots fill, without churn', async () => {
    vi.useFakeTimers()
    const wakes = spySchedulerWakes()
    const { registry, registrations } = await makeRegistry(capacityDevices)
    const pool = capacitySender()
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: pool.sender })
    opened.push(() => delivery.close())
    try {
      const originInput = capacityOrigin()
      delivery.attachOrigin(originInput)
      // A lone future intent is unsaturated: its future wake exists before capacity fills.
      await seedIntent(registry, registrations[4]!, source('capacity-future-wake'), Date.now() + 5_000)
      await delivery.start()
      expect(vi.getTimerCount(), 'owned timers before saturation (interval plus future wake)').toBe(2)
      // Four due intents fill every slot; the kick that launches them must clear the old wake.
      for (const registration of registrations.slice(0, 4)) await seedIntent(registry, registration, source(`capacity-fill-${registration.deviceId}`))
      delivery.attachOrigin(originInput)
      await pool.awaitEntry(4)
      expect(pool.sendCount()).toBe(4)
      expect(pool.maxConcurrency()).toBe(4)
      expect(vi.getTimerCount(), 'owned timers while saturated (future wake cleared, none re-armed)').toBe(1)
      expect(wakes.zeroDelayWakes()).toBe(0)
      await vi.advanceTimersByTimeAsync(100)
      expect(pool.sendCount()).toBe(4)
      expect(vi.getTimerCount()).toBe(1)
      // Clearing the future wake must not lose the future work: it still sends at its deadline.
      pool.releaseAll()
      await drainMicrotasks(() => vi.getTimerCount() === 2)
      await vi.advanceTimersByTimeAsync(4_800)
      expect(pool.sendCount()).toBe(4)
      await vi.advanceTimersByTimeAsync(200)
      await pool.awaitEntry(5)
      expect(pool.sendCount()).toBe(5)
      expect(pool.maxConcurrency()).toBe(4)
      expect(pool.countFor('e')).toBe(1)
      expect(wakes.zeroDelayWakes()).toBe(0)
    } finally {
      pool.releaseAll()
      await delivery.close()
      wakes.restore()
    }
  })

  it('capacity: a session event kicks a queued Test before its wake with no durable work', async () => {
    vi.useFakeTimers()
    const { registry, store, registrations } = await makeRegistry(['a', 'b'])
    const harness = realHostHarness({ values: eligibleOutcomeValues })
    const host = createPushHost(harness.ctx)
    const pool = capacitySender()
    const delivery = new PushDelivery({ host, registry, sender: pool.sender })
    opened.push(async () => { pool.releaseAll(); await delivery.close(); await host.close(); await registry.close() })
    delivery.attachOrigin(capacityOrigin())
    await delivery.start()
    const wakes = spySchedulerWakes()
    try {
      const results = Promise.allSettled(registrations.map(registration => delivery.test(registration)))
      await drainMicrotasks(() => pool.sendCount() === 1 && wakes.zeroDelayWakes() === 1)
      expect(wakes.zeroDelayWakes()).toBe(1)
      expect(pool.sendCount()).toBe(1)
      expect(store.inspect().pending).toHaveLength(0)
      // Neither a timer nor completion of the first Test can kick the second.
      harness.emitSessionEvent({ type: 'turn/start', data: { turn: 1 } })
      await drainMicrotasks(() => pool.sendCount() === 2)
      expect(pool.entries[1]).toEqual({ device: 'b', kind: 'test' })
      pool.releaseAll()
      expect(await results).toEqual(registrations.map(() => ({ status: 'fulfilled', value: undefined })))
    } finally { wakes.restore() }
  })

  it('capacity: a queued Test waits behind four held sends and starts before an ordinary queued intent', async () => {
    vi.useFakeTimers()
    const wakes = spySchedulerWakes()
    const { registry, registrations } = await makeRegistry(capacityDevices)
    const pool = capacitySender()
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: pool.sender })
    opened.push(() => delivery.close())
    try {
      delivery.attachOrigin(capacityOrigin())
      for (const registration of registrations) await seedIntent(registry, registration, source(`capacity-test-queue-${registration.deviceId}`))
      await delivery.start()
      await pool.awaitEntry(4)
      // e's due intent stays queued; a Test queues behind the saturated pool without churning wakes.
      const queuedTest = delivery.test({ ...owner('e'), installationId: registrations[4]!.installationId })
      const testOutcome = deferred<string>()
      void queuedTest.then(() => testOutcome.resolve('resolved'), error => testOutcome.resolve(`rejected:${(error as Error).message}`))
      await vi.advanceTimersByTimeAsync(100)
      expect(pool.sendCount()).toBe(4)
      expect(wakes.zeroDelayWakes()).toBe(0)
      expect(vi.getTimerCount()).toBe(1)
      // One freed slot goes to the Test first, before the ordinary queued intent.
      pool.release(0)
      await pool.awaitEntry(5)
      expect(pool.entries[4]).toEqual({ device: 'e', kind: 'test' })
      expect(pool.maxConcurrency()).toBe(4)
      pool.release(4)
      await pool.awaitEntry(6)
      expect(pool.entries[5]).toEqual({ device: 'e', kind: 'intent' })
      expect(pool.sendCount()).toBe(6)
      expect(pool.maxConcurrency()).toBe(4)
      await expect(testOutcome.promise).resolves.toBe('resolved')
      expect(wakes.zeroDelayWakes()).toBe(0)
    } finally {
      pool.releaseAll()
      await delivery.close()
      wakes.restore()
    }
  })

  it('capacity: a freed slot progresses another due intent while a retry keeps its scheduled deadline', async () => {
    vi.useFakeTimers()
    const wakes = spySchedulerWakes()
    const { registry, registrations } = await makeRegistry(capacityDevices)
    const pool = capacitySender()
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: pool.sender })
    opened.push(() => delivery.close())
    try {
      delivery.attachOrigin(capacityOrigin())
      for (const registration of registrations) await seedIntent(registry, registration, source(`capacity-retry-${registration.deviceId}`, { expiresAt: Date.now() + 60_000 }))
      await delivery.start()
      await pool.awaitEntry(4)
      // The first send settles as a retry (1000ms backoff); the freed slot goes to the queued intent.
      pool.release(0, { kind: 'retry' })
      await pool.awaitEntry(5)
      expect(pool.entries[4]!.device).toBe('e')
      expect(pool.maxConcurrency()).toBe(4)
      expect(pool.countFor('a')).toBe(1)
      // All other sends finish; capacity is free but the retry must wait for its deadline.
      await vi.advanceTimersByTimeAsync(999)
      expect(pool.countFor('a')).toBe(1)
      pool.releaseAll()
      await drainMicrotasks(() => vi.getTimerCount() === 2)
      expect(pool.countFor('a'), 'retry before its scheduled deadline').toBe(1)
      expect(vi.getTimerCount(), 'deadline wake armed while unsaturated').toBe(2)
      await vi.advanceTimersByTimeAsync(1)
      await pool.awaitEntry(6)
      expect(pool.countFor('a')).toBe(2)
      expect(pool.maxConcurrency()).toBe(4)
      expect(wakes.zeroDelayWakes()).toBe(0)
    } finally {
      pool.releaseAll()
      await delivery.close()
      wakes.restore()
    }
  })

  it('capacity: freed capacity does not send early when queued work is not yet due', async () => {
    vi.useFakeTimers()
    const wakes = spySchedulerWakes()
    const { registry, registrations } = await makeRegistry(capacityDevices)
    const pool = capacitySender()
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: pool.sender })
    opened.push(() => delivery.close())
    try {
      delivery.attachOrigin(capacityOrigin())
      for (const registration of registrations.slice(0, 4)) await seedIntent(registry, registration, source(`capacity-early-${registration.deviceId}`))
      await seedIntent(registry, registrations[4]!, source('capacity-early-e'), Date.now() + 2_000)
      await delivery.start()
      await pool.awaitEntry(4)
      expect(pool.sendCount()).toBe(4)
      // One slot frees long before the queued intent's deadline: no early send.
      pool.release(0)
      await drainMicrotasks(() => vi.getTimerCount() === 2)
      expect(pool.sendCount(), 'early send before the queued deadline').toBe(4)
      await vi.advanceTimersByTimeAsync(1_999)
      expect(pool.sendCount()).toBe(4)
      // At the deadline the wake starts the queued send without exceeding four concurrent sends.
      await vi.advanceTimersByTimeAsync(1)
      await pool.awaitEntry(5)
      expect(pool.entries[4]).toEqual({ device: 'e', kind: 'intent' })
      expect(pool.maxConcurrency()).toBe(4)
      expect(wakes.zeroDelayWakes()).toBe(0)
    } finally {
      pool.releaseAll()
      await delivery.close()
      wakes.restore()
    }
  })

  it('capacity: close while saturated settles aborted sends, rejects the queued Test immediately and leaves no timers', async () => {
    vi.useFakeTimers()
    const wakes = spySchedulerWakes()
    const { registry, registrations } = await makeRegistry(capacityDevices)
    const entries: Array<{ device: string; kind: 'intent' }> = []
    const sender = senderDouble(async ({ registration, signal }) => {
      entries.push({ device: registration.deviceId, kind: 'intent' })
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      return { kind: 'cancelled' }
    })
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender })
    opened.push(() => delivery.close())
    try {
      delivery.attachOrigin(capacityOrigin())
      for (const registration of registrations) await seedIntent(registry, registration, source(`capacity-close-${registration.deviceId}`))
      await delivery.start()
      await drainMicrotasks(() => entries.length === 4)
      expect(entries).toHaveLength(4)
      const queuedTest = delivery.test({ ...owner('e'), installationId: registrations[4]!.installationId })
      const testOutcome = deferred<string>()
      void queuedTest.then(() => testOutcome.resolve('resolved'), error => testOutcome.resolve(`rejected:${(error as Error).message}`))
      await vi.advanceTimersByTimeAsync(100)
      expect(entries).toHaveLength(4)
      expect(wakes.zeroDelayWakes()).toBe(0)
      // Close aborts the held sends; the queued Test rejects before close finishes draining tasks.
      let closingSettled = false
      const closing = delivery.close()
      void closing.then(() => { closingSettled = true })
      await expect(testOutcome.promise).resolves.toBe('rejected:push_test_unavailable')
      expect(closingSettled, 'queued Test rejection observed before close drains tasks').toBe(false)
      await closing
      expect(entries).toHaveLength(4)
      expect(vi.getTimerCount()).toBe(0)
      // Advancing fake time afterwards causes no additional sends or wake timers.
      await vi.advanceTimersByTimeAsync(1_000)
      expect(entries).toHaveLength(4)
      expect(vi.getTimerCount()).toBe(0)
      expect(wakes.zeroDelayWakes()).toBe(0)
    } finally {
      await delivery.close()
      wakes.restore()
    }
  })
})

describe('origin attachment lifecycle', () => {
  it('releases detached origins across rotation and still delivers to a freshly attached origin', async () => {
    const { registry, store, registrations } = await makeRegistry()
    const send = vi.fn(async () => ({ kind: 'accepted' as const }))
    const delivery = new PushDelivery({ host: hostDouble(), registry, sender: senderDouble(send) })
    opened.push(() => delivery.close())
    const staleReaders = Array.from({ length: 32 }, (_, index) => {
      const authorizedDevices = vi.fn(async () => [])
      const detach = delivery.attachOrigin({
        scopeId: 'scope-a',
        origin: `https://rotated-${index}.example.test`,
        authorizedDevices,
      })
      detach()
      return authorizedDevices
    })
    await delivery.start()
    // If detached entries stay in the origin map, startup reconciliation selects the oldest
    // inactive entry as the scope fallback, reads empty authorization and purges the device.
    for (const reader of staleReaders) expect(reader).not.toHaveBeenCalled()
    expect(registry.snapshot().registrations.map(row => row.deviceId)).toEqual(['device-a'])
    delivery.attachOrigin({
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 120_000 }],
    })
    delivery.observe(source('after-rotation'))
    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledTimes(1)
      expect(store.inspect().receipts.map(row => row.sourceId)).toEqual(['after-rotation'])
    }, { timeout: 5_000 })
    expect(registrations).toHaveLength(1)
  })
})

// Compile-time anchor: persistent authorization is distinct from an expiring Session.
void AccessController
