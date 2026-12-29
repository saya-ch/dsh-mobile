import { createHash, createPublicKey, generateKeyPairSync, randomUUID, verify } from 'node:crypto'
import { once } from 'node:events'
import { link, mkdtemp, realpath, rm, unlink } from 'node:fs/promises'
import { connect, createServer, type ClientHttp2Session, type IncomingHttpHeaders, type ServerHttp2Session, type ServerHttp2Stream } from 'node:http2'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AccessController, type AccessControllerOptions } from '../src/access.js'
import { apnsConfigFingerprint, ApnsConfigStore, type ApnsConfig } from '../src/mobile-push/apns-config.js'
import { ApnsDelivery, type ApnsActiveConfig } from '../src/mobile-push/apns-delivery.js'
import { ApnsRegistry, type PushApnsRegistration } from '../src/mobile-push/apns-registry.js'
import { ApnsSender, type ApnsSendResult, type ApnsSenderDependencies } from '../src/mobile-push/apns-sender.js'
import type { ContextLike, PushCategory, PushHost, PushOwner, PushPreferences, PushRecipientKey, PushSource } from '../src/mobile-push/contracts.js'
import { PushGatewayCoordinator } from '../src/mobile-push/gateway.js'
import { createPushHost } from '../src/mobile-push/host.js'
import { isPushInstallationId } from '../src/mobile-push/installation-id.js'
import { MemoryDeviceStore } from '../src/storage.js'

const ALL_CATEGORIES = ['question', 'plan', 'approval', 'response', 'goal', 'failure'] as const satisfies readonly Exclude<PushCategory, 'test'>[]
const ALL_PREFERENCES: PushPreferences = { question: true, plan: true, approval: true, response: true, goal: true, failure: true }
const realDateNow = Date.now
const realSetTimeout = globalThis.setTimeout
// A delivery can cross several durable registry writes before the next observable state.
const WAIT_TIMEOUT_MS = process.platform === 'win32' ? 30_000 : 5_000
// Concurrent sends still serialize durable admission, reference and receipt writes.
const BATCH_WAIT_TIMEOUT_MS = process.platform === 'win32' ? 90_000 : 5_000
const RETRY_WAIT_TIMEOUT_MS = process.platform === 'win32' ? 30_000 : 5_000
const WIN_TEST_TIMEOUT_MS = process.platform === 'win32' ? 30_000 : undefined
const WIN_MEDIUM_TEST_TIMEOUT_MS = process.platform === 'win32' ? 60_000 : undefined
const WIN_HEAVY_TEST_TIMEOUT_MS = process.platform === 'win32' ? 90_000 : undefined
const WIN_BATCH_TEST_TIMEOUT_MS = process.platform === 'win32' ? 180_000 : undefined

/**
 * Poll on real wall-clock time without advancing Vitest fake timers.
 * `vi.waitFor` advances fake timers on every poll tick, which causes Windows ACL subprocess
 * latency inside `writeApnsPrivateFile` to consume fake deadlines and TTL budgets mid-commit.
 */
async function waitForCondition(assertion: () => void, timeoutMs = process.platform === 'win32' ? 30_000 : 5_000): Promise<void> {
  const deadline = realDateNow() + timeoutMs
  for (;;) {
    try {
      assertion()
      return
    } catch (error) {
      if (realDateNow() >= deadline) throw error
      await new Promise<void>(resolve => { realSetTimeout(resolve, 10) })
    }
  }
}

function makePrivateKeyPem(): string {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  return String(privateKey.export({ type: 'pkcs8', format: 'pem' }))
}

function makeConfig(overrides: Partial<ApnsConfig> = {}): ApnsConfig {
  return {
    version: 1,
    teamId: 'TEAM000001',
    keyId: 'KEY0000001',
    bundleId: 'io.example.dshmobile',
    environment: 'auto',
    p8PrivateKey: makePrivateKeyPem(),
    ...overrides,
  }
}

function tokenHex(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex')
}

function tokenDigest(token: string): string {
  return createHash('sha256').update(token.toLowerCase(), 'utf8').digest('hex')
}

function owner(deviceId = 'device-a', origin = 'https://mobile.example.test', scopeId = 'scope-a'): PushOwner {
  return { scopeId, deviceId, origin }
}

function recipientKey(deviceId = 'device-a', installationId = `install-${deviceId}`, origin = 'https://mobile.example.test', scopeId = 'scope-a'): PushRecipientKey {
  return { scopeId, deviceId, origin, installationId }
}

function makeSource(sourceId: string, overrides: Partial<PushSource> = {}): PushSource {
  const now = Date.now()
  return {
    sourceId,
    sessionId: 'session-a',
    targetSessionId: 'session-a',
    category: 'response',
    createdAt: now,
    expiresAt: now + 60_000,
    lifetime: 'committed',
    turn: 1,
    ...overrides,
  }
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function waitForGate(gate: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([gate, new Promise<never>((_resolve, reject) => {
      timer = realSetTimeout(() => reject(new Error('APNs fixture did not reach held boundary')), WAIT_TIMEOUT_MS)
    })])
  } finally { if (timer !== undefined) clearTimeout(timer) }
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

function accessOptions(now: () => number = Date.now): AccessControllerOptions {
  return {
    pairingTtlMs: 60_000,
    deviceTtlMs: 86_400_000,
    sessionTtlMs: 60_000,
    maxDevices: 16,
    maxSessions: 16,
    rateLimitWindowMs: 10_000,
    maxPairingAttempts: 5,
    maxRateLimitKeys: 64,
    now,
  }
}

function senderDouble(send: ApnsSender['send']): ApnsSender {
  return {
    send,
    invalidateJwt: () => undefined,
    close: async () => undefined,
  } as unknown as ApnsSender
}

function replyHttp2(stream: ServerHttp2Stream, status: number, body?: string): void {
  stream.respond({ ':status': status })
  stream.end(body)
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function makeTempRegistry() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-apns-delivery-'))
  const file = join(root, 'apns-registrations.json')
  const registry = new ApnsRegistry(file)
  cleanups.push(async () => {
    await registry.close()
    await rm(root, { recursive: true, force: true })
  })
  await registry.initialize()
  return { root, file, registry }
}

async function makeLoopbackSender(deps: Omit<ApnsSenderDependencies, 'connect'> = {}) {
  const server = createServer()
  const sessions = new Set<ServerHttp2Session>()
  const connections: Array<{ authority: string; session: ClientHttp2Session }> = []
  const requests: Array<{ headers: IncomingHttpHeaders; body: string; stream: ServerHttp2Stream }> = []
  const state: { respond: (stream: ServerHttp2Stream, index: number, req: { headers: IncomingHttpHeaders; body: string }) => void } = {
    respond: stream => replyHttp2(stream, 200),
  }
  server.on('session', session => {
    sessions.add(session)
    session.on('error', () => undefined)
    session.once('close', () => sessions.delete(session))
  })
  server.on('stream', (http2Stream, headers) => {
    const stream = http2Stream as ServerHttp2Stream
    stream.on('error', () => undefined)
    stream.setEncoding('utf8')
    let body = ''
    stream.on('data', chunk => { body += chunk })
    stream.on('end', () => {
      const req = { headers, body, stream }
      requests.push(req)
      state.respond(stream, requests.length - 1, { headers, body })
    })
  })
  let sender: ApnsSender | undefined
  cleanups.push(async () => {
    await sender?.close()
    for (const session of sessions) session.destroy()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('loopback server did not allocate TCP port')
  sender = new ApnsSender({
    ...deps,
    connect: authority => {
      const session = connect(`http://127.0.0.1:${address.port}`)
      connections.push({ authority, session })
      return session
    },
  })
  return { sender, requests, connections, state }
}

async function enrollDevice(
  registry: ApnsRegistry,
  config: ApnsConfig,
  options: {
    readonly deviceId?: string
    readonly installationId?: string
    readonly origin?: string
    readonly scopeId?: string
    readonly token?: string
    readonly environment?: 'sandbox' | 'production'
    readonly locale?: 'en' | 'zh-CN' | 'ja'
    readonly preferences?: PushPreferences
  } = {},
): Promise<{ readonly key: PushRecipientKey; readonly token: string; readonly registration: PushApnsRegistration }> {
  const deviceId = options.deviceId ?? 'device-a'
  const installationId = options.installationId ?? `install-${deviceId}`
  const origin = options.origin ?? 'https://mobile.example.test'
  const scopeId = options.scopeId ?? 'scope-a'
  const token = options.token ?? tokenHex(`${scopeId}:${origin}:${deviceId}:${installationId}`)
  const key: PushRecipientKey = { scopeId, deviceId, origin, installationId }
  await registry.upsert(
    { scopeId, deviceId, origin },
    {
      installationId,
      deviceToken: token,
      bundleId: config.bundleId,
      environment: options.environment ?? 'sandbox',
      locale: options.locale ?? 'en',
      preferences: options.preferences ?? ALL_PREFERENCES,
    },
    config,
  )
  const storedId = isPushInstallationId(installationId) ? installationId.toLowerCase() : installationId
  const registration = registry.snapshot().registrations.find(
    row => row.scopeId === scopeId && row.deviceId === deviceId && row.origin === origin && row.installationId === storedId,
  )!
  return { key, token, registration }
}

const emptyInbox = { inbox: { 'next-turn': [], 'next-step': [] } }

function realHostHarness(initial: { values?: Record<string, unknown>; sessionExists?: boolean } = {}) {
  const state: {
    live: boolean
    values: Record<string, unknown> | undefined
    sessionExists: boolean
    questionAnswerers: Array<() => void>
  } = {
    live: false,
    values: initial.values,
    sessionExists: initial.sessionExists ?? true,
    questionAnswerers: [],
  }
  const listeners = new Map<string, Array<(...args: any[]) => unknown>>()
  const agent = { id: 'session-a', session: { id: 'session-a' }, inbox: { nextTurn: [], nextStep: [] } }
  const ctx = {
    on(event: string, listener: (...args: any[]) => unknown) {
      const rows = listeners.get(event) ?? []
      rows.push(listener)
      listeners.set(event, rows)
      return () => listeners.set(event, (listeners.get(event) ?? []).filter(item => item !== listener))
    },
    userQuestions: {},
    approval: {},
    agents: {
      get: (id: string) => state.live && id === agent.id ? agent : undefined,
      list: () => state.live ? [agent] : [],
      roots: () => state.live ? [agent] : [],
      isOwnedBy: () => false,
    },
    sessionProjections: {
      stateOf: () => undefined,
      snapshot: () => ({ asOfSeq: 10, values: state.values ?? {} }),
      register: () => () => undefined,
    },
    sessionQuery: {
      observeSession: async () => {
        if (!state.sessionExists) return undefined as never
        return {
          source: 'prepared',
          projections: { asOfSeq: 10, values: state.values ?? {} },
          [Symbol.dispose]: () => undefined,
        }
      },
    },
  } as unknown as ContextLike
  return {
    ctx,
    setLive: (live: boolean) => { state.live = live },
    setValues: (values: Record<string, unknown>) => { state.values = values },
    setSessionExists: (exists: boolean) => { state.sessionExists = exists },
    emitSessionEvent: (event: unknown) => {
      for (const listener of [...(listeners.get('session/event') ?? [])]) listener.apply(agent, [agent, event])
    },
    emitGoalChanged: (payload: unknown) => {
      for (const listener of [...(listeners.get('goal/changed') ?? [])]) listener(payload)
    },
  }
}

describe('ApnsDelivery', () => {
  it('sends_and_resolves_only_for_current_owned_origin', async () => {
    const config = makeConfig({ environment: 'auto' })
    const { registry } = await makeTempRegistry()
    const { sender, requests, connections, state } = await makeLoopbackSender()

    // Ready sandbox device opted into all six categories
    const sandbox = await enrollDevice(registry, config, { deviceId: 'device-sandbox', environment: 'sandbox', locale: 'en' })
    // Ready production device opted only into response + goal
    const prodPrefs: PushPreferences = { question: false, plan: false, approval: false, response: true, goal: true, failure: false }
    const prod = await enrollDevice(registry, config, { deviceId: 'device-prod', environment: 'production', locale: 'zh-CN', preferences: prodPrefs })
    // Disabled device (must never receive)
    const disabled = await enrollDevice(registry, config, { deviceId: 'device-disabled', environment: 'sandbox' })
    await registry.disable(disabled.key)
    // Repair-required device (must never receive)
    const broken = await enrollDevice(registry, config, { deviceId: 'device-repair', environment: 'sandbox' })
    await registry.settleRecipient(
      broken.key,
      { generation: broken.registration.generation, tokenDigest: broken.registration.tokenDigest, configFingerprint: broken.registration.configFingerprint, isConfigCurrent: () => true },
      { kind: 'repair-required', reason: 'apns_bad_device_token' },
    )
    // Foreign origin device (not attached, must never receive)
    await enrollDevice(registry, config, { deviceId: 'device-foreign', origin: 'https://foreign.example.test', environment: 'sandbox' })
    // Unauthorized device (not returned by authorizedDevices, must never receive)
    await enrollDevice(registry, config, { deviceId: 'device-unauth', environment: 'sandbox' })

    const activeDevices = new Map<string, number>([
      ['device-sandbox', Date.now() + 60_000],
      ['device-prod', Date.now() + 60_000],
      ['device-disabled', Date.now() + 60_000],
      ['device-repair', Date.now() + 60_000],
    ])
    let observedRefPersistedBeforeSend = false
    state.respond = (stream, _idx, req) => {
      const payload = JSON.parse(req.body) as { navigate: string }
      if (payload.navigate.startsWith('/?mobile-push=')) {
        const ref = payload.navigate.slice('/?mobile-push='.length)
        if (registry.snapshot().references.some(item => item.reference === ref)) {
          observedRefPersistedBeforeSend = true
        }
      }
      replyHttp2(stream, 200)
    }

    let hostAvailable = true
    let sessionExists = true
    const host: PushHost = {
      ...hostDouble({
        sessionExists: async id => sessionExists && id === 'session-a',
        resolveTarget: async item => ({ sessionId: item.targetSessionId, interaction: 'current' }),
      }),
      get available() { return hostAvailable },
    }

    const activeConfig: { value: ApnsConfig | undefined; epoch: number } = { value: config, epoch: 1 }
    const delivery = new ApnsDelivery({ host, registry, sender, config: () => activeConfig })
    cleanups.push(() => delivery.close())
    const detach = delivery.attachOrigin({
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => [...activeDevices.entries()].map(([id, expiresAt]) => ({ id, expiresAt })),
    })
    await delivery.start()

    // Emit one Host event for each of the six categories.
    for (const category of ALL_CATEGORIES) {
      delivery.observe(makeSource(`cat-${category}`, { category }))
    }

    // Expect 6 deliveries to sandbox + 2 (response, goal) to prod = 8 total.
    await vi.waitFor(() => expect(requests).toHaveLength(8), { timeout: BATCH_WAIT_TIMEOUT_MS })
    await vi.waitFor(() => expect(registry.snapshot().pending).toHaveLength(0), { timeout: BATCH_WAIT_TIMEOUT_MS })
    expect(observedRefPersistedBeforeSend).toBe(true)

    // Mixed auto environment routed to both Apple authorities.
    expect(connections.map(row => row.authority).sort()).toEqual([
      'https://api.push.apple.com',
      'https://api.sandbox.push.apple.com',
    ])
    const sandboxRequests = requests.filter(req => req.headers[':path'] === `/3/device/${sandbox.token}`)
    const prodRequests = requests.filter(req => req.headers[':path'] === `/3/device/${prod.token}`)
    expect(sandboxRequests).toHaveLength(6)
    expect(prodRequests).toHaveLength(2)
    expect(sandboxRequests.map(req => (JSON.parse(req.body) as { aps: { 'thread-id': string } }).aps['thread-id']).sort())
      .toEqual([...ALL_CATEGORIES].sort())
    expect(prodRequests.map(req => (JSON.parse(req.body) as { aps: { 'thread-id': string } }).aps['thread-id']).sort())
      .toEqual(['goal', 'response'])

    // Test emits '/' without persisting any tap reference.
    const refCountBeforeTest = registry.snapshot().references.length
    await delivery.test(sandbox.key)
    const testRequest = requests[requests.length - 1]!
    const testPayload = JSON.parse(testRequest.body) as { aps: { 'thread-id': string; alert: { title: string; body: string } }; navigate: string }
    expect(testPayload.aps['thread-id']).toBe('test')
    expect(testPayload.navigate).toBe('/')
    expect(registry.snapshot().references).toHaveLength(refCountBeforeTest)

    // Custom notification normalizes text and reports committed queued count (sandbox + prod = 2).
    const customResult = await delivery.notifyCustom({
      sessionId: 'session-a',
      title: '  Custom\u0007Title  ',
      body: '  Line\nBody  ',
      category: 'response',
    })
    expect(customResult.queued).toBe(2)
    await vi.waitFor(() => expect(requests).toHaveLength(11), { timeout: WAIT_TIMEOUT_MS })
    const customPayloads = requests.slice(9).map(req => JSON.parse(req.body) as { aps: { alert: { title: string; body: string } }; navigate: string })
    for (const payload of customPayloads) {
      expect(payload.aps.alert).toEqual({ title: 'Custom Title', body: 'Line Body' })
      expect(payload.navigate).toMatch(/^\/\?mobile-push=[A-Za-z0-9_-]+$/u)
    }

    // Negative control on committed-row admission count: if transaction() drops an already-expired
    // custom source on wall-clock check, admitCustom counts 0 instead of pre-commit candidates.
    const expiredCustom = makeSource('already-expired-custom', {
      expiresAt: Date.now() - 10,
      custom: { title: 'Expired', body: 'Dropped' },
    })
    const expiredResult = await delivery.admitCustom(expiredCustom)
    expect(expiredResult.queued).toBe(0)

    // Same-owner reference resolves to its live target.
    const sandboxRef = customPayloads.find((_, idx) => requests[9 + idx]!.headers[':path'] === `/3/device/${sandbox.token}`)!.navigate.slice('/?mobile-push='.length)
    await expect(delivery.resolve(owner('device-sandbox'), sandboxRef)).resolves.toEqual({ sessionId: 'session-a', interaction: 'current' })

    // Wrong owner / wrong origin / unknown reference never resolve.
    await expect(delivery.resolve(owner('device-prod'), sandboxRef)).resolves.toBeUndefined()
    await expect(delivery.resolve(owner('device-sandbox', 'https://other.example.test'), sandboxRef)).resolves.toBeUndefined()
    await expect(delivery.resolve(owner('device-sandbox'), 'missing-ref')).resolves.toBeUndefined()

    // Missing target session never resolves.
    sessionExists = false
    await expect(delivery.resolve(owner('device-sandbox'), sandboxRef)).resolves.toBeUndefined()
    sessionExists = true

    // Missing APNs config fails resolve closed.
    activeConfig.value = undefined
    activeConfig.epoch += 1
    await expect(delivery.resolve(owner('device-sandbox'), sandboxRef)).resolves.toBeUndefined()
    activeConfig.value = config
    activeConfig.epoch += 1

    // Expired device authorization never resolves.
    activeDevices.set('device-sandbox', Date.now() - 1_000)
    await expect(delivery.resolve(owner('device-sandbox'), sandboxRef)).resolves.toBeUndefined()

    // Revoked device never resolves.
    activeDevices.delete('device-sandbox')
    await expect(delivery.resolve(owner('device-sandbox'), sandboxRef)).resolves.toBeUndefined()

    // Detached origin never resolves even for valid device.
    const prodRef = customPayloads.find((_, idx) => requests[9 + idx]!.headers[':path'] === `/3/device/${prod.token}`)!.navigate.slice('/?mobile-push='.length)
    await expect(delivery.resolve(owner('device-prod'), prodRef)).resolves.toEqual({ sessionId: 'session-a', interaction: 'current' })
    detach()
    await expect(delivery.resolve(owner('device-prod'), prodRef)).resolves.toBeUndefined()

    // Consent removal makes reference unresolvable even after re-attach.
    delivery.attachOrigin({
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => [...activeDevices.entries()].map(([id, expiresAt]) => ({ id, expiresAt })),
    })
    await registry.disable(prod.key)
    await expect(delivery.resolve(owner('device-prod'), prodRef)).resolves.toBeUndefined()
    hostAvailable = false
    await expect(delivery.notifyCustom({ sessionId: 'session-a', title: 'X', body: 'Y' })).rejects.toThrow('push_unavailable')
  }, WIN_BATCH_TEST_TIMEOUT_MS)

  it.each([
    ['initial guard', 'compatible rotation'],
    ['initial guard', 'unverifiable rotation'],
    ['initial guard', 'unverifiable rotation and replacement'],
    ['initial guard', 'observed denial during rotation'],
    ['initial guard', 'reattached origin'],
    ['initial guard', 'reattached origin denies'],
    ['initial guard', 'reattached after observed denial'],
    ['initial guard', 'reattached after withdrawal'],
    ['pre-request guard', 'compatible rotation'],
    ['pre-request guard', 'owner withdrawal'],
    ['pre-request guard', 'replacement token'],
    ['pre-request guard', 'team change'],
    ['pre-request guard', 'topic change'],
    ['pre-request guard', 'expiry'],
    ['pre-request guard', 'authorization denied'],
    ['pre-request guard', 'ordinary denial'],
  ] as const)('config interruption at %s: %s', async (boundary, change) => {
    const config = makeConfig()
    const active = { value: config as ApnsConfig | undefined, epoch: 1 }
    const rotated = makeConfig({ keyId: 'KEY0000002' })
    const { registry } = await makeTempRegistry()
    const { key, token } = await enrollDevice(registry, config)
    const { sender, requests } = await makeLoopbackSender()
    const entered = deferred()
    const release = deferred()
    const exited = deferred()
    const source = makeSource('rotation-interrupted-alert')
    let now = Date.now()
    let held = false
    let authorized = true
    const unverifiable = change === 'unverifiable rotation' || change === 'unverifiable rotation and replacement'
    const authorizedEpochs: number[] = []
    const delivery = new ApnsDelivery({ host: hostDouble(), registry, sender, config: () => active, now: () => now })
    cleanups.push(() => delivery.close())
    const detach = delivery.attachOrigin({
      scopeId: key.scopeId,
      origin: key.origin,
      authorizedDevices: async () => {
        const epoch = active.epoch
        const { pending, references } = registry.snapshot()
        if (!held && pending.some(row => row.source.sourceId === source.sourceId)
          && references.length === (boundary === 'initial guard' ? 0 : 1)) {
          held = true
          entered.resolve()
          try {
            await release.promise
            if (unverifiable) throw new Error('fixture authorization read failed')
            if (change === 'observed denial during rotation' || change === 'reattached after observed denial') return []
          } finally { exited.resolve() }
        } else if (held) await release.promise
        if (!authorized) return []
        authorizedEpochs.push(epoch)
        return [{ id: key.deviceId, expiresAt: now + 120_000 }]
      },
    })
    await delivery.start()

    try {
      delivery.observe(source)
      await waitForGate(entered.promise)
      const original = registry.snapshot()
      expect(original.pending.map(row => row.source.sourceId)).toEqual([source.sourceId])
      expect(original.references).toHaveLength(boundary === 'initial guard' ? 0 : 1)
      expect(requests).toHaveLength(0)

      if (change === 'ordinary denial') {
        authorized = false
      } else {
        active.value = undefined
        active.epoch += 1
        sender.invalidateJwt()
        delivery.configurationChanged()
        if (change.startsWith('reattached')) {
          detach()
          delivery.attachOrigin({
            scopeId: key.scopeId,
            origin: key.origin,
            authorizedDevices: async () => {
              authorizedEpochs.push(active.epoch)
              return change === 'reattached origin denies' ? [] : [{ id: key.deviceId, expiresAt: now + 120_000 }]
            },
          })
        }
        let next = rotated
        if (change === 'owner withdrawal' || change === 'reattached after withdrawal') await registry.disableOwner(key)
        if (change === 'replacement token') {
          // The old attempt can already have cancelled before the replacement token commits.
          await waitForCondition(() => expect(registry.snapshot().references).toHaveLength(0), WAIT_TIMEOUT_MS)
          await registry.refreshToken(key, {
            installationId: key.installationId, deviceToken: tokenHex('replacement-during-rotation'),
            bundleId: config.bundleId, environment: 'sandbox',
          }, config)
        }
        if (change === 'team change' || change === 'topic change') {
          next = { ...rotated, ...(change === 'team change' ? { teamId: 'TEAM000002' } : { bundleId: 'io.example.other' }) }
          // The owner manager clears old consent for a different APNs Team or topic.
          await registry.clear()
          await enrollDevice(registry, next)
        } else await registry.reconfigure(next)
        if (change === 'expiry') now = source.expiresAt
        if (change === 'authorization denied') authorized = false
        if (change === 'compatible rotation' && boundary === 'pre-request guard') {
          // Inactive APNs drops the obsolete unused reference, not the pending intent or its budget.
          await waitForCondition(() => expect(registry.snapshot().references).toHaveLength(0), WAIT_TIMEOUT_MS)
          expect(registry.snapshot().pending).toEqual(original.pending)
        }
        active.value = next
        active.epoch += 1
        sender.invalidateJwt()
        delivery.configurationChanged()
        if (change === 'unverifiable rotation and replacement') {
          await registry.refreshToken(key, {
            installationId: key.installationId, deviceToken: tokenHex('replacement-after-reactivation'),
            bundleId: next.bundleId, environment: 'sandbox',
          }, next)
        }
      }
      expect(requests).toHaveLength(0)
      release.resolve()

      if (change === 'unverifiable rotation and replacement') {
        await exited.promise
        // Let the released guard finish its promise chain, then explicitly wake deferred work.
        await new Promise<void>(resolve => setImmediate(resolve))
        delivery.configurationChanged()
      }

      if (change === 'compatible rotation' || change === 'unverifiable rotation' || change === 'reattached origin') {
        await waitForCondition(() => expect(registry.snapshot().receipts.map(row => row.sourceId)).toEqual([source.sourceId]), WAIT_TIMEOUT_MS)
        expect(requests).toHaveLength(1)
        expect(authorizedEpochs).toContain(active.epoch)
        const [header, claims, signature] = String(requests[0]!.headers.authorization).slice('bearer '.length).split('.') as [string, string, string]
        expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ alg: 'ES256', kid: rotated.keyId })
        expect(verify('sha256', Buffer.from(`${header}.${claims}`), {
          key: createPublicKey(rotated.p8PrivateKey), dsaEncoding: 'ieee-p1363',
        }, Buffer.from(signature, 'base64url'))).toBe(true)
        expect(requests[0]!.headers[':path']).toBe(`/3/device/${token}`)
        const freshRef = registry.snapshot().references[0]!.reference
        expect(JSON.parse(requests[0]!.body).navigate).toBe(`/?mobile-push=${freshRef}`)
        expect(freshRef).not.toBe(original.references[0]?.reference)
        expect(registry.snapshot().pending).toHaveLength(0)
      } else {
        await waitForCondition(() => expect(registry.snapshot().pending).toHaveLength(0), WAIT_TIMEOUT_MS)
        expect(registry.snapshot().receipts).toHaveLength(0)
        expect(registry.snapshot().references).toHaveLength(0)
        expect(requests).toHaveLength(0)
      }
    } finally {
      release.resolve()
      await delivery.close()
      if (held) await exited.promise
    }
  }, WIN_TEST_TIMEOUT_MS)

  it.each([
    ['sender return', 'same token'],
    ['sender return', 'already issued'],
    ['final guard', 'same token'],
    ['final guard', 'replacement token'],
    ['final guard', 'revoked after rotation'],
    ['final guard', 'denied'],
    ['final guard', 'withdrawn'],
    ['final guard', 'already issued'],
    ['retry write', 'same token'],
    ['retry write', 'already issued'],
    ['retry committed', 'same token'],
    ['retry committed', 'already issued'],
    ['retry committed', 'superseded retry'],
    ['retry committed', 'already replaced'],
    ['retry committed', 'replacement token'],
    ['retry committed', 'withdrawn'],
    ['retry committed', 'revoked after rotation'],
  ] as const)('rotates a signing key during first retry at %s: %s', async (boundary, change) => {
    const config = makeConfig()
    const active = { value: config as ApnsConfig | undefined, epoch: 1 }
    const { registry } = await makeTempRegistry()
    const { key, token } = await enrollDevice(registry, config)
    const { sender, requests, state } = await makeLoopbackSender()
    const issued = change === 'already issued'
    if (issued) state.respond = (stream, index) => index === 0 ? stream.close() : replyHttp2(stream, 200)
    const offline = new ApnsSender({ connect: () => { throw new Error('offline') } })
    cleanups.push(() => offline.close())
    const entered = deferred()
    const release = deferred()
    const hold = async () => { entered.resolve(); await release.promise }
    let first: ApnsSendResult | undefined
    const transport = senderDouble(async input => {
      if (first) return sender.send(input)
      // Both real senders return retry, but only one reached the stream boundary.
      first = await (issued ? sender : offline).send(input)
      if (boundary === 'sender return') await hold()
      return first
    })
    const delivery = new ApnsDelivery({ host: hostDouble(), registry, config: () => active, sender: transport })
    cleanups.push(() => delivery.close())
    delivery.attachOrigin({ ...key, authorizedDevices: async () => {
      const epoch = active.epoch
      if (first && boundary === 'final guard' && epoch === 1) {
        await hold()
        if (change === 'denied') return []
      }
      if (change === 'revoked after rotation' && epoch > 1) return []
      return [{ id: key.deviceId, expiresAt: Date.now() + 120_000 }]
    } })
    await delivery.start()
    const transaction = registry.transaction.bind(registry)
    let beforeRetry: ReturnType<ApnsRegistry['snapshot']> | undefined
    const spy = vi.spyOn(registry, 'transaction').mockImplementation(async update => {
      if (first && boundary === 'retry write' && active.epoch === 1) await hold()
      if (!first || boundary !== 'retry committed' || beforeRetry) return transaction(update)
      beforeRetry = registry.snapshot()
      const committed = await transaction(update)
      await hold() // The real registry has published the retry, but delivery still owns the in-flight ID.
      return committed
    })
    try {
      const source = makeSource('retry-at-rotation')
      delivery.observe(source)
      await waitForGate(entered.promise)
      expect(first).toEqual({ kind: 'retry' })
      const { pending, references } = beforeRetry ?? registry.snapshot()
      expect(pending).toHaveLength(1)
      expect(references).toHaveLength(1)
      if (boundary === 'retry committed') {
        expect(pending[0]?.attempts).toBe(0)
        expect(registry.snapshot().pending[0]?.attempts).toBe(1)
        expect(requests).toHaveLength(issued ? 1 : 0)
      }
      active.value = undefined
      active.epoch++
      sender.invalidateJwt()
      delivery.configurationChanged()
      if (change === 'withdrawn') await registry.disableOwner(key)
      if (change === 'superseded retry') {
        const newer = await transaction(snapshot => ({
          ...snapshot, pending: snapshot.pending.map(row => ({ ...row, nextAttemptAt: row.nextAttemptAt + 5_000 })),
        }))
        release.resolve()
        await delivery.close()
        expect(registry.snapshot()).toEqual(newer)
        expect(requests).toEqual([])
        return
      }
      const replaceToken = () => registry.refreshToken(key, {
        installationId: key.installationId, deviceToken: tokenHex('replacement'),
        bundleId: config.bundleId, environment: 'sandbox',
      }, config)
      if (change === 'already replaced') await replaceToken()
      release.resolve()
      await waitForCondition(() => expect(registry.snapshot().references).toHaveLength(0), WAIT_TIMEOUT_MS)
      expect(registry.snapshot().pending).toEqual(issued || change === 'denied' || change === 'withdrawn' || change === 'already replaced' ? [] : pending)
      if (change === 'replacement token') await replaceToken()
      const rotated = makeConfig({ keyId: 'KEY0000002' })
      await registry.reconfigure(rotated)
      active.value = rotated
      active.epoch++
      delivery.configurationChanged()
      await waitForCondition(() => expect(registry.snapshot().pending).toHaveLength(0), WAIT_TIMEOUT_MS)
      const sent = change === 'same token'
      expect(requests.map(row => row.headers[':path'])).toEqual(sent || issued ? [`/3/device/${token}`] : [])
      expect(registry.snapshot().receipts.map(row => row.sourceId)).toEqual(sent ? [source.sourceId] : [])
      const fresh = registry.snapshot().references
      expect(fresh).toHaveLength(sent ? 1 : 0)
      if (sent) {
        expect(fresh[0]!.reference).not.toBe(references[0]!.reference)
        expect(JSON.parse(requests[0]!.body).navigate).toBe(`/?mobile-push=${fresh[0]!.reference}`)
      }
    } finally {
      release.resolve()
      spy.mockRestore()
      await delivery.close()
    }
  }, WIN_TEST_TIMEOUT_MS)

  it.each(['issued stream', 'provider-token retry'] as const)('does not replay after rotation interrupts the %s', async boundary => {
    const config = makeConfig()
    const active = { value: config as ApnsConfig | undefined, epoch: 1 }
    const { registry } = await makeTempRegistry()
    const { key } = await enrollDevice(registry, config)
    const { sender, requests, state } = await makeLoopbackSender()
    const issued = deferred()
    const retryGuard = deferred()
    const release = deferred()
    const exited = deferred()
    let retryHeld = false
    state.respond = (stream, index) => {
      if (index !== 0) { replyHttp2(stream, 200); return }
      issued.resolve()
      if (boundary === 'provider-token retry') replyHttp2(stream, 403, '{"reason":"ExpiredProviderToken"}')
    }
    const delivery = new ApnsDelivery({ host: hostDouble(), registry, sender, config: () => active })
    cleanups.push(() => delivery.close())
    delivery.attachOrigin({
      scopeId: key.scopeId,
      origin: key.origin,
      authorizedDevices: async () => {
        if (boundary === 'provider-token retry' && requests.length > 0 && !retryHeld) {
          retryHeld = true
          retryGuard.resolve()
          try { await release.promise } finally { exited.resolve() }
        }
        return [{ id: key.deviceId, expiresAt: Date.now() + 120_000 }]
      },
    })
    await delivery.start()

    let streamClosed: Promise<void> | undefined
    try {
      delivery.observe(makeSource('already-attempted'))
      await waitForGate(issued.promise)
      const stream = requests[0]!.stream
      if (!stream.closed) streamClosed = new Promise<void>(resolve => { stream.once('close', resolve) })
      if (boundary === 'provider-token retry') await waitForGate(retryGuard.promise)
      active.value = undefined
      active.epoch += 1
      sender.invalidateJwt()
      delivery.configurationChanged()
      const rotated = makeConfig({ keyId: 'KEY0000002' })
      await registry.reconfigure(rotated)
      active.value = rotated
      active.epoch += 1
      sender.invalidateJwt()
      delivery.configurationChanged()
      release.resolve()
      await waitForCondition(() => expect(registry.snapshot().pending).toHaveLength(0), WAIT_TIMEOUT_MS)
      expect(registry.snapshot().receipts).toHaveLength(0)
      expect(registry.snapshot().references).toHaveLength(0)
      expect(requests).toHaveLength(1)
    } finally {
      release.resolve()
      await delivery.close()
      if (retryHeld) await exited.promise
      await sender.close()
      if (streamClosed) await streamClosed
    }
  }, WIN_TEST_TIMEOUT_MS)

  it.each(['same config', 'compatible rotation'] as const)('handles unknown transport outcome with a held unverifiable authorization: %s', async change => {
    const config = makeConfig()
    const active = { value: config as ApnsConfig | undefined, epoch: 1 }
    const { registry } = await makeTempRegistry()
    const { key } = await enrollDevice(registry, config)
    const { sender, requests, state } = await makeLoopbackSender()
    const entered = deferred()
    const release = deferred()
    const exited = deferred()
    let held = false
    state.respond = (stream, index) => {
      if (index === 0) stream.close() // A request reached the provider, but it gave no HTTP status.
      else replyHttp2(stream, 200)
    }
    const source = makeSource('unknown-transport-outcome')
    const delivery = new ApnsDelivery({ host: hostDouble(), registry, sender, config: () => active })
    cleanups.push(() => delivery.close())
    delivery.attachOrigin({
      scopeId: key.scopeId,
      origin: key.origin,
      authorizedDevices: async () => {
        if (requests.length === 1 && !held) {
          held = true
          entered.resolve()
          try {
            await release.promise
            throw new Error('fixture authorization read failed')
          } finally { exited.resolve() }
        }
        return [{ id: key.deviceId, expiresAt: Date.now() + 120_000 }]
      },
    })
    await delivery.start()

    try {
      delivery.observe(source)
      await waitForGate(entered.promise)
      expect(requests).toHaveLength(1)
      expect(registry.snapshot().pending[0]?.attempts).toBe(0)
      const oldRef = registry.snapshot().references[0]!.reference
      expect(JSON.parse(requests[0]!.body).navigate).toBe(`/?mobile-push=${oldRef}`)
      if (change === 'compatible rotation') {
        active.value = undefined
        active.epoch += 1
        sender.invalidateJwt()
        delivery.configurationChanged()
        const rotated = makeConfig({ keyId: 'KEY0000002' })
        await registry.reconfigure(rotated)
        active.value = rotated
        active.epoch += 1
        sender.invalidateJwt()
        delivery.configurationChanged()
      }
      expect(requests).toHaveLength(1)
      release.resolve()
      await exited.promise
      // Cross the microtask checkpoint for the released read, then wake deferred work without waiting 30s.
      await new Promise<void>(resolve => setImmediate(resolve))
      delivery.configurationChanged()
      await waitForCondition(() => expect(registry.snapshot().pending).toHaveLength(0), WAIT_TIMEOUT_MS)
      if (change === 'compatible rotation') {
        expect(requests.map(request => JSON.parse(request.body).navigate)).toEqual([`/?mobile-push=${oldRef}`])
        expect(registry.snapshot().references).toHaveLength(0)
        expect(registry.snapshot().receipts).toHaveLength(0)
      } else {
        expect(requests.map(request => JSON.parse(request.body).navigate)).toEqual([`/?mobile-push=${oldRef}`, `/?mobile-push=${oldRef}`])
        expect(registry.snapshot().receipts.map(row => row.sourceId)).toEqual([source.sourceId])
      }
    } finally {
      release.resolve()
      await delivery.close()
      if (held) await exited.promise
    }
  }, WIN_TEST_TIMEOUT_MS)

  it.each(['same token', 'replacement token', 'reattached origin', 'reattached origin denies'] as const)('fences a rotation while the reference write is queued: %s', async change => {
    const config = makeConfig()
    const active = { value: config as ApnsConfig | undefined, epoch: 1 }
    const { registry } = await makeTempRegistry()
    const { key, token, registration } = await enrollDevice(registry, config)
    const { sender, requests } = await makeLoopbackSender()
    const entered = deferred()
    const release = deferred()
    let held = false
    const source = makeSource('rotation-before-reference-write')
    const transaction = registry.transaction.bind(registry)
    const delivery = new ApnsDelivery({ host: hostDouble(), registry, sender, config: () => active })
    cleanups.push(() => delivery.close())
    const binding = {
      scopeId: key.scopeId,
      origin: key.origin,
      authorizedDevices: async () => [{ id: key.deviceId, expiresAt: Date.now() + 120_000 }],
    }
    const detach = delivery.attachOrigin(binding)
    let reauthorized = false
    await delivery.start()
    const spy = vi.spyOn(registry, 'transaction').mockImplementation(async update => {
      if (!held && registry.snapshot().pending.some(row => row.source.sourceId === source.sourceId)) {
        held = true
        entered.resolve()
        await release.promise
      }
      return transaction(update)
    })
    try {
      delivery.observe(source)
      await waitForGate(entered.promise)
      expect(registry.snapshot().references).toHaveLength(0)
      const rebind = change === 'reattached origin' || change === 'reattached origin denies'
      if (rebind) {
        detach()
        delivery.attachOrigin({
          ...binding,
          authorizedDevices: async () => {
            reauthorized = true
            return change === 'reattached origin denies' ? [] : binding.authorizedDevices()
          },
        })
      }
      active.value = undefined
      active.epoch += 1
      sender.invalidateJwt()
      delivery.configurationChanged()
      const rotated = makeConfig({ keyId: rebind ? config.keyId : 'KEY0000002' })
      await registry.reconfigure(rotated)
      active.value = rotated
      active.epoch += 1
      sender.invalidateJwt()
      delivery.configurationChanged()
      if (change === 'replacement token') {
        const refreshed = await registry.refreshToken(key, {
          installationId: key.installationId, deviceToken: tokenHex('replacement-before-reference-write'),
          bundleId: rotated.bundleId, environment: 'sandbox',
        }, rotated)
        expect(refreshed.generation).toBe(registration.generation)
      }
      expect(requests).toHaveLength(0)
      release.resolve()
      await waitForCondition(() => expect(registry.snapshot().pending).toHaveLength(0), WAIT_TIMEOUT_MS)
      const expected = change === 'same token' || change === 'reattached origin'
      expect(requests.map(row => row.headers[':path'])).toEqual(expected ? [`/3/device/${token}`] : [])
      expect(registry.snapshot().references).toHaveLength(expected ? 1 : 0)
      if (change === 'reattached origin') expect(reauthorized).toBe(true)
    } finally {
      release.resolve()
      try { await delivery.close() } finally { spy.mockRestore() }
    }
  }, WIN_TEST_TIMEOUT_MS)

  it.each(['rotation', 'close'] as const)('does not retain an issued intent as unsent when %s interrupts its initial guard after rebind', async interruption => {
    const config = makeConfig()
    const active = { value: config as ApnsConfig | undefined, epoch: 1 }
    const { registry } = await makeTempRegistry()
    const { key } = await enrollDevice(registry, config)
    const { sender, requests, state } = await makeLoopbackSender()
    const issued = deferred()
    const entered = deferred()
    const release = deferred()
    const exited = deferred()
    let held = false
    state.respond = (stream, index) => { if (index === 0) issued.resolve(); else replyHttp2(stream, 200) }
    const binding = {
      scopeId: key.scopeId,
      origin: key.origin,
      authorizedDevices: async () => [{ id: key.deviceId, expiresAt: Date.now() + 120_000 }],
    }
    const delivery = new ApnsDelivery({ host: hostDouble(), registry, sender, config: () => active })
    cleanups.push(() => delivery.close())
    const detach = delivery.attachOrigin(binding)
    await delivery.start()
    try {
      delivery.observe(makeSource('issued-before-rebind-and-rotation'))
      await waitForGate(issued.promise)
      expect(registry.snapshot().references).toHaveLength(1)
      detach()
      await waitForCondition(() => expect(registry.snapshot().references).toHaveLength(0), WAIT_TIMEOUT_MS)
      expect(registry.snapshot().pending[0]?.attempts).toBe(0)
      delivery.attachOrigin({
        ...binding,
        authorizedDevices: async () => {
          if (!held) {
            held = true
            entered.resolve()
            try { await release.promise } finally { exited.resolve() }
          }
          return binding.authorizedDevices()
        },
      })
      await waitForGate(entered.promise)
      expect(requests).toHaveLength(1)
      expect(registry.snapshot().references).toHaveLength(0)
      const closing = interruption === 'close' ? delivery.close() : undefined
      if (!closing) {
        active.value = undefined
        active.epoch += 1
        sender.invalidateJwt()
        delivery.configurationChanged()
        active.value = makeConfig({ keyId: config.keyId })
        active.epoch += 1
        sender.invalidateJwt()
        delivery.configurationChanged()
      }
      release.resolve()
      await closing
      await waitForCondition(() => expect(registry.snapshot().pending).toHaveLength(0), WAIT_TIMEOUT_MS)
      expect(requests).toHaveLength(1)
      expect(registry.snapshot().receipts).toHaveLength(0)
      expect(registry.snapshot().references).toHaveLength(0)
    } finally {
      release.resolve()
      await delivery.close()
      if (held) await exited.promise
    }
  }, WIN_TEST_TIMEOUT_MS)

  it.each([
    ['initial guard', 'unchanged'],
    ['initial guard', 'denied'],
    ['initial guard', 'revoked on remount'],
    ['initial guard', 'token replaced'],
    ['unverifiable guard', 'token replaced'],
    ['unverifiable guard', 'replaced before close'],
    ['reference write', 'token replaced'],
    ['reference write', 'replaced before close'],
    ['before request', 'token replaced'],
    ['before request', 'replaced before close'],
    ['fallback guard', 'unchanged'],
    ['fallback guard', 'denied'],
    ['fallback guard', 'token replaced'],
    ['retry guard', 'unchanged'],
    ['retry write', 'unchanged'],
    ['issued retry guard', 'already issued'],
    ['issued retry write', 'already issued'],
  ] as const)('closes at %s without losing valid unsent work: %s', async (boundary, change) => {
    const config = makeConfig()
    const { registry } = await makeTempRegistry()
    const { key, token } = await enrollDevice(registry, config)
    const { sender, requests, state } = await makeLoopbackSender()
    const issued = change === 'already issued'
    if (issued) state.respond = stream => replyHttp2(stream, 429)
    const options = { host: hostDouble(), registry, sender, config: () => ({ value: config, epoch: 1 }) }
    // Failure opening a connection yields a retry without ever issuing a stream.
    const offline = new ApnsSender({ connect: () => { throw new Error('offline') } })
    cleanups.push(() => offline.close())
    const delivery = new ApnsDelivery({ ...options, sender: boundary.startsWith('retry') ? offline : sender })
    cleanups.push(() => delivery.close())
    const entered = deferred()
    const release = deferred()
    const hold = async () => { entered.resolve(); await release.promise }
    const devices = [{ id: key.deviceId, expiresAt: Date.now() + 120_000 }]
    let referenceReads = 0
    const detach = delivery.attachOrigin({
      ...key,
      authorizedDevices: async () => {
        const { pending, references } = registry.snapshot()
        if (!pending.length) return devices
        if (references.length) referenceReads++
        if (boundary === 'fallback guard' && referenceReads === 1) throw new Error('unverifiable')
        if (boundary === 'initial guard' || boundary === 'unverifiable guard'
          || (boundary === 'before request' && referenceReads === 1)
          || (boundary.endsWith('guard') && referenceReads === 2)) {
          await hold()
          if (boundary === 'unverifiable guard') throw new Error('unverifiable')
          if (change === 'denied') return []
        }
        return devices
      },
    })
    await delivery.start()
    const transaction = registry.transaction.bind(registry)
    const spy = vi.spyOn(registry, 'transaction').mockImplementation(async update => {
      const { pending, references } = registry.snapshot()
      if ((boundary === 'reference write' && pending.length && !references.length)
        || (boundary.endsWith('retry write') && references.length)) await hold()
      return transaction(update)
    })
    const source = makeSource('close-before-send')
    try {
      delivery.observe(source)
      await waitForGate(entered.promise)
      const pending = registry.snapshot().pending
      expect(pending).toHaveLength(1)
      const replaceToken = () => registry.refreshToken(key, {
        installationId: key.installationId, deviceToken: tokenHex('replacement'), bundleId: config.bundleId, environment: 'sandbox',
      }, config)
      if (change === 'replaced before close') await replaceToken()
      detach()
      const closing = delivery.close()
      release.resolve()
      await closing
      expect(requests).toHaveLength(issued ? 1 : 0)
      expect(registry.snapshot().references).toHaveLength(0)
      expect(registry.snapshot().pending).toEqual(change === 'denied' || issued ? [] : pending)
      if (change === 'token replaced') await replaceToken()
      const resumed = new ApnsDelivery(options)
      cleanups.push(() => resumed.close())
      resumed.attachOrigin({ ...key, authorizedDevices: async () => change === 'revoked on remount' ? [] : devices })
      await resumed.start()
      await waitForCondition(() => expect(registry.snapshot().pending).toHaveLength(0), WAIT_TIMEOUT_MS)
      expect(requests.map(row => row.headers[':path'])).toEqual(change === 'unchanged' || issued ? [`/3/device/${token}`] : [])
      expect(registry.snapshot().receipts.map(row => row.sourceId)).toEqual(change === 'unchanged' ? [source.sourceId] : [])
    } finally {
      release.resolve()
      try { await delivery.close() } finally { spy.mockRestore() }
    }
  }, WIN_TEST_TIMEOUT_MS)

  it.each(['same token', 'replacement before close', 'replacement after close'] as const)('fences rotation-retained unsent work across a live-registry remount: %s', async change => {
    const config = makeConfig()
    const active = { value: config as ApnsConfig | undefined, epoch: 1 }
    const { root, registry } = await makeTempRegistry()
    const { key, token, registration } = await enrollDevice(registry, config)
    const { sender, requests } = await makeLoopbackSender()
    const enteredInitial = deferred()
    const releaseInitial = deferred()
    const enteredFresh = deferred()
    const releaseFresh = deferred()
    const exitedFresh = deferred()
    const enteredRefreshAuth = deferred()
    const releaseRefreshAuth = deferred()
    let holdingInitial = false
    let holdingFresh = false
    let refreshReads = 0
    const source = makeSource('rotation-retained-through-close')
    const binding = {
      scopeId: key.scopeId,
      origin: key.origin,
      authorizedDevices: async () => [{ id: key.deviceId, expiresAt: Date.now() + 120_000 }],
    }
    const host = hostDouble()
    const delivery = new ApnsDelivery({ host, registry, sender, config: () => active })
    cleanups.push(() => delivery.close())
    // The Web Push lane only contributes its detach callback in this APNs fixture.
    const coordinator = new PushGatewayCoordinator(host, {} as ConstructorParameters<typeof PushGatewayCoordinator>[1], {
      attachOrigin: () => () => undefined,
    } as unknown as ConstructorParameters<typeof PushGatewayCoordinator>[2], {
      configStore: new ApnsConfigStore(join(root, 'apns-config.json')), registry, delivery, sender,
      runWithConfiguration: run => run(active.value),
    })
    coordinator.attachOrigin({
      ...binding,
      authorizedDevices: async () => {
        const { pending, references } = registry.snapshot()
        if (!holdingInitial && active.epoch === 1 && pending.some(row => row.source.sourceId === source.sourceId)) {
          holdingInitial = true
          enteredInitial.resolve()
          await releaseInitial.promise
        } else if (!holdingFresh && active.epoch === 3 && references.some(row => row.source.sourceId === source.sourceId)) {
          holdingFresh = true
          enteredFresh.resolve()
          try { await releaseFresh.promise } finally { exitedFresh.resolve() }
        } else if (change === 'replacement after close' && holdingFresh && ++refreshReads === 2) {
          // The old Gateway has admitted the refresh and is holding its second authorization read.
          enteredRefreshAuth.resolve()
          await releaseRefreshAuth.promise
        }
        return binding.authorizedDevices()
      },
    })
    await delivery.start()

    let closing: Promise<void> | undefined
    let refresh: ReturnType<PushGatewayCoordinator['apnsRefreshToken']> | undefined
    try {
      delivery.observe(source)
      await waitForGate(enteredInitial.promise)
      const original = registry.snapshot().pending[0]!
      active.value = undefined
      active.epoch += 1
      sender.invalidateJwt()
      delivery.configurationChanged()
      const rotated = makeConfig({ keyId: 'KEY0000002' })
      await registry.reconfigure(rotated)
      active.value = rotated
      active.epoch += 1
      sender.invalidateJwt()
      delivery.configurationChanged()
      releaseInitial.resolve()
      await waitForGate(enteredFresh.promise)
      expect(registry.snapshot().pending).toEqual([original])
      expect(registry.snapshot().references).toHaveLength(1)
      expect(requests).toHaveLength(0)
      if (change !== 'same token') {
        refresh = coordinator.apnsRefreshToken(key, {
          installationId: key.installationId, deviceToken: tokenHex(change),
          bundleId: rotated.bundleId, environment: 'sandbox',
        })
        void refresh.catch(() => undefined) // Observe any rejection before waiting on the held authorization.
        if (change === 'replacement after close') await waitForGate(enteredRefreshAuth.promise)
        else expect((await refresh).registration.generation).toBe(registration.generation)
      }
      coordinator.close()
      closing = delivery.close()
      await closing
      expect(registry.snapshot().references).toHaveLength(0)
      expect(requests).toHaveLength(0)
      if (change === 'replacement after close') {
        expect(registry.snapshot().registrations[0]?.tokenDigest).toBe(tokenDigest(token))
        releaseRefreshAuth.resolve()
        expect((await refresh!).registration.generation).toBe(registration.generation)
        expect(registry.snapshot().registrations[0]?.tokenDigest).toBe(tokenDigest(tokenHex(change)))
      }
      releaseFresh.resolve()
      await exitedFresh.promise

      const resumed = new ApnsDelivery({ host, registry, sender, config: () => active })
      cleanups.push(() => resumed.close())
      resumed.attachOrigin(binding)
      await resumed.start()
      await waitForCondition(() => expect(registry.snapshot().pending).toHaveLength(0), WAIT_TIMEOUT_MS)
      expect(requests.map(row => row.headers[':path'])).toEqual(change === 'same token' ? [`/3/device/${token}`] : [])
      expect(registry.snapshot().receipts.map(row => row.sourceId)).toEqual(change === 'same token' ? [source.sourceId] : [])
    } finally {
      releaseInitial.resolve()
      releaseFresh.resolve()
      releaseRefreshAuth.resolve()
      coordinator.close()
      await (closing ?? delivery.close())
      if (holdingFresh) await exitedFresh.promise
      await refresh?.catch(() => undefined)
    }
  }, WIN_TEST_TIMEOUT_MS)

  it.each([
    ['queued settlement', 'same recipient'],
    ['accepted return', 'same recipient'],
    ['queued settlement', 'owner withdrawal'],
    ['queued settlement', 'token replacement'],
    ['queued settlement', 'source expiry'],
    ['queued settlement', 'config rotation'],
    ['queued settlement', 'removed reference'],
  ] as const)('drains accepted APNs delivery through teardown at %s: %s', async (boundary, change) => {
    const config = makeConfig()
    const active = { value: config, epoch: 1 }
    const { file, registry } = await makeTempRegistry()
    const { key, registration } = await enrollDevice(registry, config)
    const { sender, requests } = await makeLoopbackSender()
    const host = hostDouble()
    const source = makeSource('accepted-before-teardown')
    let now = Date.now()
    const origin = {
      scopeId: key.scopeId,
      origin: key.origin,
      authorizedDevices: async () => [{ id: key.deviceId, expiresAt: now + 120_000 }],
    }
    const delivery = new ApnsDelivery({ host, registry, sender, config: () => active, now: () => now })
    cleanups.push(() => delivery.close())
    const detach = delivery.attachOrigin(origin)
    await delivery.start()

    const entered = deferred()
    const release = deferred()
    let accepted: ApnsSendResult | undefined
    let held = false
    const hold = async () => {
      held = true
      entered.resolve()
      await release.promise
    }
    const send = sender.send.bind(sender)
    const transaction = registry.transaction.bind(registry)
    const sendSpy = vi.spyOn(sender, 'send').mockImplementation(async input => {
      const result = await send(input)
      accepted = result
      if (result.kind === 'accepted' && boundary === 'accepted return') await hold()
      return result
    })
    const writeSpy = vi.spyOn(registry, 'transaction').mockImplementation(async update => {
      if (accepted?.kind === 'accepted' && boundary === 'queued settlement' && !held) await hold()
      return transaction(update)
    })
    let closing: Promise<void> | undefined
    try {
      delivery.observe(source)
      await waitForGate(entered.promise)
      expect(accepted).toEqual({ kind: 'accepted' }) // Returned by the real sender after the loopback 200.
      expect(requests).toHaveLength(1)
      expect(registry.snapshot().pending).toHaveLength(1)
      const originalRef = registry.snapshot().references[0]!.reference
      expect(JSON.parse(requests[0]!.body).navigate).toBe(`/?mobile-push=${originalRef}`)

      detach()
      let drained = false
      closing = delivery.close().then(() => { drained = true })
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(drained).toBe(false)

      if (change === 'owner withdrawal') await registry.disableOwner(key)
      if (change === 'token replacement') {
        const refreshed = await registry.refreshToken(key, {
          installationId: key.installationId, deviceToken: tokenHex('replaced-after-provider-acceptance'),
          bundleId: config.bundleId, environment: 'sandbox',
        }, config)
        expect(refreshed.generation).toBe(registration.generation)
      }
      if (change === 'source expiry') now = source.expiresAt
      if (change === 'config rotation') {
        active.value = makeConfig({ keyId: config.keyId })
        active.epoch += 1
        sender.invalidateJwt()
        delivery.configurationChanged()
      }
      if (change === 'removed reference') {
        // Model a removed/evicted reference without disturbing the pending row or recipient.
        await transaction(snapshot => ({ ...snapshot, references: snapshot.references.filter(row => row.reference !== originalRef) }))
      }
      release.resolve()
      await closing
      const snapshot = registry.snapshot()
      expect(snapshot.pending).toHaveLength(0)
      const keep = change === 'same recipient' || change === 'config rotation'
      expect({ receipts: snapshot.receipts.map(row => row.sourceId), references: snapshot.references.map(row => row.reference) })
        .toEqual(keep ? { receipts: [source.sourceId], references: [originalRef] } : { receipts: [], references: [] })
      await expect(delivery.resolve(key, originalRef)).resolves.toBeUndefined()

      await registry.close()
      const reopened = new ApnsRegistry(file)
      cleanups.push(() => reopened.close())
      await reopened.initialize()
      const resumed = new ApnsDelivery({ host, registry: reopened, sender, config: () => active, now: () => now })
      cleanups.push(() => resumed.close())
      resumed.attachOrigin(origin)
      await resumed.start()
      expect(reopened.snapshot().pending).toHaveLength(0)
      expect(reopened.snapshot().receipts.map(row => row.sourceId)).toEqual(keep ? [source.sourceId] : [])
      const target = keep ? { sessionId: source.targetSessionId, interaction: 'current' } : undefined
      await expect(resumed.resolve(key, originalRef)).resolves.toEqual(target)
      await expect(resumed.resolve({ ...key, deviceId: 'other-device' }, originalRef)).resolves.toBeUndefined()
      expect(requests).toHaveLength(1)
    } finally {
      release.resolve()
      try { await (closing ?? delivery.close()) } finally {
        writeSpy.mockRestore()
        sendSpy.mockRestore()
      }
    }
  }, WIN_TEST_TIMEOUT_MS)

  it.each([
    'saving key', 'reconfigured', 'active key', 'unrelated save', 'missing config',
    'changed team', 'changed environment', 'replaced token', 'withdrawn',
  ] as const)('settles a real APNs acceptance across signing changes: %s', async change => {
    const config = makeConfig()
    const rotated = makeConfig({
      keyId: 'KEY0000002',
      ...(change === 'changed team' ? { teamId: 'TEAM000002' } : {}),
      ...(change === 'changed environment' ? { environment: 'sandbox' } : {}),
    })
    let active: ApnsActiveConfig = { value: config, epoch: 1 }
    const { registry } = await makeTempRegistry()
    const { key } = await enrollDevice(registry, config)
    const { sender, requests } = await makeLoopbackSender()
    const accepted = deferred()
    const release = deferred()
    const transport = senderDouble(async input => {
      const result = await sender.send(input)
      if (result.kind === 'accepted') { accepted.resolve(); await release.promise }
      return result
    })
    const delivery = new ApnsDelivery({ host: hostDouble(), registry, sender: transport, config: () => active })
    cleanups.push(() => delivery.close())
    delivery.attachOrigin({ ...key, authorizedDevices: async () => [{ id: key.deviceId, expiresAt: Date.now() + 120_000 }] })
    await delivery.start()
    try {
      const source = makeSource('accepted-before-key-change')
      delivery.observe(source)
      await waitForGate(accepted.promise)
      const reference = registry.snapshot().references[0]!.reference
      expect(JSON.parse(requests[0]!.body).navigate).toBe(`/?mobile-push=${reference}`)
      const saving = change === 'saving key' || change === 'reconfigured' || change === 'unrelated save'
      const previous = change === 'unrelated save' ? makeConfig({ keyId: 'KEY0000003' }) : config
      active = { value: undefined, epoch: 2, ...(saving ? { compatibleSaveTapBinding: {
        bundleId: config.bundleId, environment: config.environment,
        fingerprints: [apnsConfigFingerprint(previous), apnsConfigFingerprint(rotated)] as const,
      } } : {}) }
      sender.invalidateJwt()
      delivery.configurationChanged()
      if (change !== 'saving key' && change !== 'missing config') await registry.reconfigure(rotated)
      if (!saving && change !== 'missing config') {
        active = { value: rotated, epoch: 3 }
        delivery.configurationChanged()
      }
      if (change === 'replaced token') await registry.refreshToken(key, {
        installationId: key.installationId, deviceToken: tokenHex('replacement'), bundleId: rotated.bundleId, environment: 'sandbox',
      }, rotated)
      if (change === 'withdrawn') await registry.disableOwner(key)
      release.resolve()
      await waitForCondition(() => expect(registry.snapshot().pending).toHaveLength(0))
      const keep = change === 'saving key' || change === 'reconfigured' || change === 'active key'
      expect(registry.snapshot().references.map(row => row.reference)).toEqual(keep ? [reference] : [])
      expect(registry.snapshot().receipts.map(row => row.sourceId)).toEqual(keep ? [source.sourceId] : [])
      if (saving) {
        await expect(delivery.resolve(key, reference)).resolves.toBeUndefined()
        if (change === 'saving key') await registry.reconfigure(rotated)
        active = { value: rotated, epoch: 3 }
        delivery.configurationChanged()
      }
      await expect(delivery.resolve(key, reference)).resolves.toEqual(keep ? { sessionId: 'session-a', interaction: 'current' } : undefined)
      expect(requests).toHaveLength(1)
    } finally {
      release.resolve()
      await delivery.close()
    }
  }, WIN_TEST_TIMEOUT_MS)

  it('does not record acceptance when teardown cancels the issued stream before a provider response', async () => {
    const config = makeConfig()
    const { registry } = await makeTempRegistry()
    const { key } = await enrollDevice(registry, config)
    const { sender, state, requests } = await makeLoopbackSender()
    const issued = deferred()
    const closed = deferred()
    state.respond = stream => {
      stream.once('close', () => closed.resolve())
      issued.resolve() // Leave the provider response unsent until cancellation.
    }
    const sendSpy = vi.spyOn(sender, 'send')
    const delivery = new ApnsDelivery({ host: hostDouble(), registry, sender, config: () => ({ value: config, epoch: 1 }) })
    cleanups.push(() => delivery.close())
    delivery.attachOrigin({
      scopeId: key.scopeId,
      origin: key.origin,
      authorizedDevices: async () => [{ id: key.deviceId, expiresAt: Date.now() + 120_000 }],
    })
    await delivery.start()
    let closing: Promise<void> | undefined
    try {
      delivery.observe(makeSource('cancelled-before-acceptance'))
      await waitForGate(issued.promise)
      expect(requests).toHaveLength(1)
      expect(registry.snapshot().references).toHaveLength(1)
      closing = delivery.close()
      await closing
      await waitForGate(closed.promise)
      await expect(sendSpy.mock.results[0]!.value).resolves.toEqual({ kind: 'cancelled' })
      expect(registry.snapshot().pending).toHaveLength(1) // Preserve existing shutdown/restart policy for cancellation.
      expect(registry.snapshot().receipts).toHaveLength(0)
      expect(registry.snapshot().references).toHaveLength(0)
      expect(requests).toHaveLength(1)
    } finally {
      try { await (closing ?? delivery.close()) } finally { sendSpy.mockRestore() }
    }
  }, WIN_TEST_TIMEOUT_MS)

  it.each([
    ['silent token refresh', 'gone'] as const,
    ['silent token refresh', 'permanent'] as const,
    ['silent token refresh', 'accepted'] as const,
    ['key rotation', 'gone'] as const,
    ['key rotation', 'permanent'] as const,
    ['key rotation', 'accepted'] as const,
  ])('late_old_token_or_config_result_cannot_mutate_ready_row: %s then %s', async (mutation, lateOutcome) => {
    let currentConfig = makeConfig({ keyId: 'KEY0000001' })
    let epoch = 1
    const { registry } = await makeTempRegistry()
    const enrolled = await enrollDevice(registry, currentConfig, { deviceId: 'device-a' })
    const initialGeneration = enrolled.registration.generation

    const firstEntered = deferred<void>()
    const releaseFirst = deferred<ApnsSendResult>()
    const sentTokens: string[] = []
    const sentRefs: string[] = []
    let calls = 0

    const sender = senderDouble(async input => {
      calls += 1
      sentTokens.push(input.deviceToken)
      if (input.navigate.startsWith('/?mobile-push=')) sentRefs.push(input.navigate.slice('/?mobile-push='.length))
      if (calls === 1) {
        firstEntered.resolve()
        return await releaseFirst.promise
      }
      return { kind: 'accepted' }
    })

    const delivery = new ApnsDelivery({ host: hostDouble(), registry, sender, config: () => ({ value: currentConfig, epoch }) })
    cleanups.push(() => delivery.close())
    delivery.attachOrigin({
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }],
    })
    await delivery.start()

    delivery.observe(makeSource('stale-event'))
    await firstEntered.promise
    const staleRef = sentRefs[0]!
    expect(registry.snapshot().references.some(row => row.reference === staleRef)).toBe(true)

    let expectedToken = enrolled.token
    if (mutation === 'silent token refresh') {
      expectedToken = tokenHex('refreshed-token-v2')
      const refreshed = await registry.refreshToken(
        owner('device-a'),
        { installationId: enrolled.key.installationId, deviceToken: expectedToken, bundleId: currentConfig.bundleId, environment: 'sandbox' },
        currentConfig,
      )
      expect(refreshed.generation).toBe(initialGeneration)
      expect(refreshed.tokenDigest).toBe(tokenDigest(expectedToken))
    } else {
      currentConfig = makeConfig({ teamId: currentConfig.teamId, keyId: 'KEY0000002', bundleId: currentConfig.bundleId, environment: 'auto' })
      epoch += 1
      await registry.reconfigure(currentConfig)
      delivery.configurationChanged()
    }

    // Release the stale provider response for the old token / old config.
    if (lateOutcome === 'gone') releaseFirst.resolve({ kind: 'gone' })
    else if (lateOutcome === 'permanent') releaseFirst.resolve({ kind: 'permanent', reason: 'apns_bad_device_token' })
    else releaseFirst.resolve({ kind: 'accepted' })

    await vi.waitFor(() => expect(registry.snapshot().pending).toHaveLength(0), { timeout: WAIT_TIMEOUT_MS })
    // New row remains enabled & ready without mutation.
    const row = registry.snapshot().registrations[0]!
    expect(row.enabled).toBe(true)
    expect(row.health).toBe('ready')
    expect(row.tokenDigest).toBe(tokenDigest(expectedToken))
    expect(row.generation).toBe(initialGeneration)
    // No stale receipt, no stale reference, no stale retry survives.
    expect(registry.snapshot().receipts).toHaveLength(0)
    expect(registry.snapshot().references.some(item => item.reference === staleRef)).toBe(false)
    await expect(delivery.resolve(owner('device-a'), staleRef)).resolves.toBeUndefined()

    // Replacement can deliver and resolve cleanly.
    delivery.observe(makeSource('replacement-event'))
    await vi.waitFor(() => expect(registry.snapshot().receipts.map(item => item.sourceId)).toEqual(['replacement-event']), { timeout: WAIT_TIMEOUT_MS })
    expect(sentTokens[1]).toBe(expectedToken)
    const freshRef = sentRefs[1]!
    await expect(delivery.resolve(owner('device-a'), freshRef)).resolves.toEqual({ sessionId: 'session-a', interaction: 'current' })
  }, WIN_TEST_TIMEOUT_MS)

  it('stale response after re-enrollment cannot remove a replacement reference for the same sourceId', async () => {
    const config = makeConfig()
    const { registry } = await makeTempRegistry()
    const enrolled = await enrollDevice(registry, config, { deviceId: 'device-a' })

    const firstEntered = deferred<void>()
    const releaseFirst = deferred<ApnsSendResult>()
    const refs: string[] = []
    let calls = 0

    const sender = senderDouble(async input => {
      calls += 1
      refs.push(input.navigate.slice('/?mobile-push='.length))
      if (calls === 1) {
        firstEntered.resolve()
        return await releaseFirst.promise
      }
      return { kind: 'accepted' }
    })

    const delivery = new ApnsDelivery({ host: hostDouble(), registry, sender, config: () => ({ value: config, epoch: 1 }) })
    cleanups.push(() => delivery.close())
    delivery.attachOrigin({
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }],
    })
    await delivery.start()

    const sharedSource = makeSource('same-source-across-reenroll')
    delivery.observe(sharedSource)
    await firstEntered.promise
    const oldRef = refs[0]!

    // Re-enroll same installation with a fresh token (generation bumps, old ledger wiped).
    await enrollDevice(registry, config, { deviceId: 'device-a', token: tokenHex('replacement-token') })
    // Deliver the exact same sourceId on the replacement registration before the stale response returns.
    delivery.observe(sharedSource)
    await vi.waitFor(() => expect(registry.snapshot().receipts.map(r => r.sourceId)).toEqual(['same-source-across-reenroll']), { timeout: WAIT_TIMEOUT_MS })
    const replacementRef = refs[1]!
    expect(replacementRef).not.toBe(oldRef)

    // Release stale gone/accepted from generation 1: must NOT remove replacementRef!
    releaseFirst.resolve({ kind: 'gone' })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(registry.snapshot().registrations[0]?.health).toBe('ready')
    expect(registry.snapshot().references.map(r => r.reference)).toEqual([replacementRef])
    await expect(delivery.resolve(owner('device-a'), replacementRef)).resolves.toEqual({ sessionId: 'session-a', interaction: 'current' })
  }, WIN_TEST_TIMEOUT_MS)

  it.each(['committed answer', 'held removal', 'unrelated answer', 'authorization revoked after unrelated answer', 'change during both passes', 'no change'] as const)('checks a question during APNs preflight: %s', async scenario => {
    const answered = scenario === 'committed answer' || scenario === 'held removal'
    const revoked = scenario === 'authorization revoked after unrelated answer'
    const changesTwice = scenario === 'change during both passes'
    const shouldSend = !answered && !revoked && !changesTwice
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const config = makeConfig()
    const { registry } = await makeTempRegistry()
    await enrollDevice(registry, config)
    const { sender: actualSender, requests } = await makeLoopbackSender()
    const callId = 'admitted-in-preflight'
    const eligibleValues = {
      ...emptyInbox,
      userQuestions: { active: [{ callId, state: 'open' }], settled: [] },
      mobilePushLifecycle: { latestTurn: 1, openTurn: 1, lastTurnEnd: null, latestGoalChange: null },
    }
    const harness = realHostHarness({ values: eligibleValues })
    harness.setLive(true)
    const host = createPushHost(harness.ctx)
    const authorizationEntered = deferred()
    const releaseAuthorization = deferred()
    const removalEntered = deferred()
    const releaseRemoval = deferred()
    const settled = deferred<ApnsSendResult>()
    let held = false
    let checkingRequest = false
    let preflightReads = 0
    const emitChange = () => harness.emitSessionEvent({ type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } })
    const sender = senderDouble(async input => {
      checkingRequest = true
      const result = await actualSender.send(input).finally(() => { checkingRequest = false })
      settled.resolve(result)
      return result
    })
    const delivery = new ApnsDelivery({ host, registry, sender, config: () => ({ value: config, epoch: 1 }) })
    cleanups.push(async () => { releaseAuthorization.resolve(); releaseRemoval.resolve(); await delivery.close(); await host.close() })
    delivery.attachOrigin({ ...owner(), authorizedDevices: async () => {
      if (checkingRequest && ++preflightReads === 2 && changesTwice) emitChange()
      if (!held && registry.snapshot().references.length === 1) {
        held = true
        authorizationEntered.resolve()
        await releaseAuthorization.promise
      } else if (held && revoked) return []
      return [{ id: 'device-a', expiresAt: Date.now() + 60_000 }]
    } })
    await delivery.start()
    delivery.observe(makeSource(`request:session-a:question:${callId}`, { category: 'question', lifetime: 'live', callId }))
    await waitForGate(authorizationEntered.promise)
    expect(registry.snapshot().pending).toHaveLength(1)
    expect(requests).toHaveLength(0)

    if (scenario !== 'no change') {
      if (scenario === 'held removal') {
        const transaction = registry.transaction.bind(registry)
        vi.spyOn(registry, 'transaction').mockImplementationOnce(async update => {
          removalEntered.resolve()
          await releaseRemoval.promise
          return transaction(update)
        })
      }
      harness.setValues({ ...eligibleValues, admitting: { admitting: [{
        id: 'answer-1', role: 'user', content: [{ type: 'text', text: 'yes' }],
        source: { kind: 'user-question-reply', outcome: 'answered', callId: answered ? callId : 'other-question' },
      }], settled: [] } })
      emitChange()
      if (scenario === 'held removal') {
        await waitForGate(removalEntered.promise)
        expect(registry.snapshot().pending).toHaveLength(1)
      } else if (answered) await waitForCondition(() => expect(registry.snapshot()).toMatchObject({ pending: [], references: [] }))
    }

    releaseAuthorization.resolve()
    await expect(settled.promise).resolves.toMatchObject({ kind: shouldSend ? 'accepted' : 'cancelled' })
    expect(requests).toHaveLength(shouldSend ? 1 : 0)
    releaseRemoval.resolve()
    if (changesTwice) {
      expect(preflightReads).toBe(2)
      await waitForCondition(() => expect(registry.snapshot().references).toHaveLength(0))
      await delivery.close()
      expect(registry.snapshot().pending.map(row => row.attempts)).toEqual([0])
      expect(registry.snapshot().receipts).toEqual([])
      return
    }
    await waitForCondition(() => {
      expect(registry.snapshot().pending).toHaveLength(0)
      expect(registry.snapshot().receipts).toHaveLength(shouldSend ? 1 : 0)
    })
    await delivery.close()
    expect(registry.snapshot().pending).toHaveLength(0)
    expect(registry.snapshot().references).toHaveLength(shouldSend ? 1 : 0)
    expect(registry.snapshot().receipts).toHaveLength(shouldSend ? 1 : 0)
  }, WIN_TEST_TIMEOUT_MS)

  it('guards right before send and inside queued settlement when token refreshes or epoch bumps', async () => {
    let config = makeConfig({ keyId: 'KEY0000001' })
    let epoch = 1
    const { registry } = await makeTempRegistry()
    const enrolled = await enrollDevice(registry, config, { deviceId: 'device-a' })

    // Part 1: beforeRequest guard cancels right before HTTP/2 send if token refreshes during async check.
    const { sender: realSender, requests } = await makeLoopbackSender()
    let refreshDuringBeforeRequest = false
    let triggeredInBeforeRequest = false
    const delivery = new ApnsDelivery({ host: hostDouble(), registry, sender: realSender, config: () => ({ value: config, epoch }) })
    cleanups.push(() => delivery.close())
    delivery.attachOrigin({
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => {
        // Once the tap reference is persisted, the very next authorization read is inside ApnsSender.beforeRequest!
        if (refreshDuringBeforeRequest && !triggeredInBeforeRequest && registry.snapshot().references.length === 1) {
          triggeredInBeforeRequest = true
          await registry.refreshToken(
            owner('device-a'),
            { installationId: enrolled.key.installationId, deviceToken: tokenHex('refreshed-in-before-request'), bundleId: config.bundleId, environment: 'sandbox' },
            config,
          )
        }
        return [{ id: 'device-a', expiresAt: Date.now() + 60_000 }]
      },
    })
    await delivery.start()

    refreshDuringBeforeRequest = true
    delivery.observe(makeSource('cancelled-in-before-request'))
    await vi.waitFor(() => expect(triggeredInBeforeRequest).toBe(true), { timeout: WAIT_TIMEOUT_MS })
    await vi.waitFor(() => expect(registry.snapshot().pending).toHaveLength(0), { timeout: WAIT_TIMEOUT_MS })
    expect(requests).toHaveLength(0)
    expect(registry.snapshot().references).toHaveLength(0)
    expect(registry.snapshot().registrations[0]?.health).toBe('ready')
    await delivery.close()

    // Part 2: Queued settlement race — hold registry serialization queue with a blocked transaction
    // so settleRecipient's synchronous isConfigCurrent() runs AFTER epoch increments inside the queue!
    const { registry: raceRegistry } = await makeTempRegistry()
    const raceRow = await enrollDevice(raceRegistry, config, { deviceId: 'device-a' })
    const raceHold = deferred<void>()
    const queueBlocked = deferred<void>()
    const releaseProvider = deferred<ApnsSendResult>()
    const providerEntered = deferred<void>()
    const raceSender = senderDouble(async () => {
      providerEntered.resolve()
      return await releaseProvider.promise
    })
    const raceDelivery = new ApnsDelivery({ host: hostDouble(), registry: raceRegistry, sender: raceSender, config: () => ({ value: config, epoch }) })
    cleanups.push(() => raceDelivery.close())
    raceDelivery.attachOrigin({
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }],
    })
    await raceDelivery.start()

    // Use Test so post-send path calls settleRecipient directly without an extra async guard ahead of it.
    const testPromise = raceDelivery.test(raceRow.key)
    await providerEntered.promise

    // Queue a held registry transaction to block settleRecipient at the registry queue entrance.
    const blocker = raceRegistry.transaction(snapshot => {
      queueBlocked.resolve()
      return snapshot
    })
    await blocker

    // Now block the registry by intercepting settleRecipient timing: bump epoch right after
    // releaseProvider resolves, before the serialized settleRecipient callback runs!
    const origSettle = raceRegistry.settleRecipient.bind(raceRegistry)
    const settleEntered = deferred<void>()
    const settleSpy = vi.spyOn(raceRegistry, 'settleRecipient').mockImplementation((key, expected, outcome) => {
      // Simulate an epoch bump racing ahead of the queued settleRecipient transaction.
      epoch += 1
      config = makeConfig({ keyId: 'KEY0000001', p8PrivateKey: makePrivateKeyPem() })
      settleEntered.resolve()
      return origSettle(key, expected, outcome)
    })
    releaseProvider.resolve({ kind: 'gone' })
    await settleEntered.promise
    await expect(testPromise).rejects.toThrow('push_test_unavailable')
    raceHold.resolve()
    settleSpy.mockRestore()

    // Because isConfigCurrent() ran inside the serialized settleRecipient transaction, the row survived!
    expect(raceRegistry.snapshot().registrations).toHaveLength(1)
    expect(raceRegistry.snapshot().registrations[0]?.health).toBe('ready')
  }, WIN_TEST_TIMEOUT_MS)

  it('bounds_attempts_and_closes_both_lanes', async () => {
    // 1. Concurrency cap <= 4, capacity-aware wake scheduling, Test priority + rate limiting, close draining.
    const config = makeConfig()
    const { registry } = await makeTempRegistry()
    const devices = ['d1', 'd2', 'd3', 'd4', 'd5']
    const enrolled = await Promise.all(devices.map(id => enrollDevice(registry, config, { deviceId: id })))

    const holds: Array<ReturnType<typeof deferred<ApnsSendResult>>> = []
    const entries: Array<{ token: string; category: PushCategory }> = []
    let concurrent = 0
    let maxConcurrent = 0
    const fourStarted = deferred<void>()
    const fifthStarted = deferred<void>()

    const poolSender = senderDouble(async input => {
      concurrent += 1
      maxConcurrent = Math.max(maxConcurrent, concurrent)
      entries.push({ token: input.deviceToken, category: input.category })
      const hold = deferred<ApnsSendResult>()
      holds.push(hold)
      if (entries.length === 4) fourStarted.resolve()
      if (entries.length === 5) fifthStarted.resolve()
      try {
        return await hold.promise
      } finally {
        concurrent -= 1
      }
    })

    const delivery = new ApnsDelivery({ host: hostDouble(), registry, sender: poolSender, config: () => ({ value: config, epoch: 1 }) })
    cleanups.push(() => delivery.close())
    delivery.attachOrigin({
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => devices.map(id => ({ id, expiresAt: Date.now() + 60_000 })),
    })
    await delivery.start()

    delivery.observe(makeSource('pool-fanout'))
    await fourStarted.promise
    expect(maxConcurrent).toBe(4)
    expect(entries).toHaveLength(4)

    // Queue a Test while saturated — Test must take priority when a slot frees, and 2nd Test rate-limits.
    const test1 = delivery.test(enrolled[0]!.key)
    await expect(delivery.test(enrolled[0]!.key)).rejects.toThrow('push_test_rate_limited')

    holds[0]!.resolve({ kind: 'accepted' })
    await fifthStarted.promise
    expect(entries[4]!.category).toBe('test')
    expect(maxConcurrent).toBe(4)

    holds[4]!.resolve({ kind: 'accepted' })
    await test1

    // Once the Test slot frees, the 5th pending device starts in the freed slot without exceeding 4 concurrent sends.
    await vi.waitFor(() => expect(entries).toHaveLength(6), { timeout: WAIT_TIMEOUT_MS })
    expect(maxConcurrent).toBe(4)

    // Close drains held sends and aborts remaining in-flight controllers.
    const closing = delivery.close()
    for (const hold of [holds[1]!, holds[2]!, holds[3]!, holds[5]!]) hold.resolve({ kind: 'cancelled' })
    await closing
    // Late Host event after close is ignored.
    delivery.observe(makeSource('after-close'))
    expect(entries).toHaveLength(6) // 4 initial + 1 test + 1 freed slot for d5
  }, WIN_MEDIUM_TEST_TIMEOUT_MS)

  it('enforces 10s deadline, 1s/5s retry backoffs, max 3 attempts, and preserves normalized custom source and TTL', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const config = makeConfig()
    const { registry } = await makeTempRegistry()
    await enrollDevice(registry, config, { deviceId: 'device-a' })

    const { sender, requests, state } = await makeLoopbackSender()
    const attemptTimestamps: number[] = []
    state.respond = (stream, index) => {
      attemptTimestamps.push(Date.now())
      // First attempt stalls past the 10s deadline; subsequent 429s use the short backoff.
      if (index === 0) return
      replyHttp2(stream, 429)
    }

    const delivery = new ApnsDelivery({ host: hostDouble(), registry, sender, config: () => ({ value: config, epoch: 1 }) })
    cleanups.push(() => delivery.close())
    delivery.attachOrigin({
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 120_000 }],
    })
    await delivery.start()

    const fixedExpiry = Date.now() + 60_000
    const admitted = await delivery.notifyCustom({
      sessionId: 'session-a',
      title: '  Retry\tTitle  ',
      body: '  Retry\nBody  ',
      expiresAt: fixedExpiry,
    })
    expect(admitted).toEqual({ queued: 1, expiresAt: fixedExpiry })

    // Wait for attempt 1 to arrive at server.
    await waitForCondition(() => expect(requests).toHaveLength(1))
    // Advance 9_999ms: still within 10s deadline.
    await vi.advanceTimersByTimeAsync(9_999)
    expect(requests).toHaveLength(1)
    // Cross 10s deadline -> sender times out with retry -> backoff 1_000ms.
    await vi.advanceTimersByTimeAsync(1)
    await waitForCondition(() => expect(registry.snapshot().pending[0]?.attempts).toBe(1))
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(999)
    expect(requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await waitForCondition(() => expect(requests).toHaveLength(2))
    // Attempt 2 got 429 -> backoff 5_000ms.
    await waitForCondition(() => expect(registry.snapshot().pending[0]?.attempts).toBe(2))
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(4_999)
    expect(requests).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    await waitForCondition(() => expect(requests).toHaveLength(3))
    // Attempt 3 got 429 -> exhausted max 3 attempts -> dropped along with its reference!
    await waitForCondition(() => expect(registry.snapshot().pending).toHaveLength(0))
    expect(registry.snapshot().references).toHaveLength(0)
    expect(registry.snapshot().receipts).toHaveLength(0)

    // All three attempts preserved identical normalized custom text, collapse id, and original TTL!
    const bodies = requests.map(req => JSON.parse(req.body) as { aps: { alert: { title: string; body: string } } })
    for (const body of bodies) expect(body.aps.alert).toEqual({ title: 'Retry Title', body: 'Retry Body' })
    const expectedExpiration = String(Math.floor(fixedExpiry / 1000))
    for (const req of requests) {
      expect(req.headers['apns-expiration']).toBe(expectedExpiration)
      expect(req.headers['apns-collapse-id']).toBe(requests[0]!.headers['apns-collapse-id'])
    }
    expect(attemptTimestamps[1]! - attemptTimestamps[0]!).toBeGreaterThanOrEqual(11_000)
    expect(attemptTimestamps[2]! - attemptTimestamps[1]!).toBeGreaterThanOrEqual(5_000)
  }, WIN_MEDIUM_TEST_TIMEOUT_MS)

  it.each([
    'retry', 'expires', 'denied', 'unverifiable', 'detach', 'close',
    'detach in guard', 'close in guard', 'denied in guard', 'rotation in guard', 'replacement in guard',
  ] as const)('honors the APNs 5xx retry floor: %s', async change => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const config = makeConfig()
    const { registry } = await makeTempRegistry()
    const { key } = await enrollDevice(registry, config)
    const { sender, requests, state } = await makeLoopbackSender()
    state.respond = (stream, index) => replyHttp2(stream, index ? 200 : 503)
    const now = Date.now()
    const expiresAt = now + (change === 'expires' ? 900_000 : 1_800_000)
    const sent = deferred()
    const release = deferred()
    const checking = deferred()
    const checked = deferred()
    const transport = senderDouble(async input => {
      const result = await sender.send(input)
      if (result.kind === 'retry') { sent.resolve(); await release.promise }
      return result
    })
    const active = { value: config, epoch: 1 }
    const delivery = new ApnsDelivery({ host: hostDouble(), registry, sender: transport, config: () => active })
    cleanups.push(() => delivery.close())
    let afterResponse = false
    const origin = { ...key, authorizedDevices: async () => {
      if (afterResponse && change.endsWith('in guard')) { checking.resolve(); await checked.promise }
      if (afterResponse && change === 'unverifiable') throw new Error('unverifiable')
      if (afterResponse && (change === 'denied' || change === 'denied in guard')) return []
      return [{ id: key.deviceId, expiresAt: now + 2_000_000 }]
    } }
    const detach = delivery.attachOrigin(origin)
    await delivery.start()
    try {
      delivery.observe(makeSource('server-error', { expiresAt }))
      await waitForGate(sent.promise)
      afterResponse = true
      if (change === 'detach') detach()
      let closing = change === 'close' ? delivery.close() : undefined
      release.resolve()
      if (change.endsWith('in guard')) {
        await waitForGate(checking.promise)
        if (change === 'close in guard') closing = delivery.close()
        else detach()
        if (change === 'rotation in guard') {
          active.value = makeConfig({ keyId: 'KEY0000002' })
          active.epoch++
          delivery.configurationChanged()
          await registry.reconfigure(active.value)
        }
        if (change === 'replacement in guard') await registry.refreshToken(key, {
          installationId: key.installationId, deviceToken: tokenHex('replaced'), bundleId: config.bundleId, environment: 'sandbox',
        }, config)
        checked.resolve()
      }
      await closing
      if (change === 'expires' || change === 'denied' || change === 'denied in guard'
        || change === 'rotation in guard' || change === 'replacement in guard') {
        await waitForCondition(() => expect(registry.snapshot().pending).toHaveLength(0))
        expect(registry.snapshot().references).toEqual([])
        expect(requests).toHaveLength(1)
        return
      }
      if (!closing) await waitForCondition(() => expect(registry.snapshot().pending[0]?.attempts).not.toBe(0))
      expect(registry.snapshot().pending[0]?.attempts).toBe(1)
      expect(registry.snapshot().pending[0]?.nextAttemptAt).toBe(now + 900_000)
      if (closing) return
      afterResponse = false
      if (change === 'detach' || change === 'detach in guard') delivery.attachOrigin(origin)
      await vi.advanceTimersByTimeAsync(899_999)
      expect(requests).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      await waitForCondition(() => expect(registry.snapshot().receipts.map(row => row.sourceId)).toEqual(['server-error']))
      expect(requests).toHaveLength(2)
      expect(registry.snapshot().pending).toEqual([])
    } finally {
      release.resolve()
      checked.resolve()
      await delivery.close()
    }
  }, WIN_MEDIUM_TEST_TIMEOUT_MS)

  it.each([
    ['authorization', 2_000], ['write queue', 2_000],
    ['authorization', 901_000], ['write queue', 901_000],
  ] as const)('counts %s wait of %i ms toward the 503 delay, not beyond expiry', async (boundary, elapsed) => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const config = makeConfig()
    const { registry } = await makeTempRegistry()
    const { key } = await enrollDevice(registry, config)
    const { sender, requests, state } = await makeLoopbackSender()
    state.respond = (stream, index) => replyHttp2(stream, index ? 200 : 503)
    const now = Date.now()
    const held = deferred()
    const release = deferred()
    const hold = async () => { held.resolve(); await release.promise }
    const delivery = new ApnsDelivery({ host: hostDouble(), registry, sender, config: () => ({ value: config, epoch: 1 }) })
    delivery.attachOrigin({ ...key, authorizedDevices: async () => {
      if (requests.length === 1 && boundary === 'authorization') await hold()
      return [{ id: key.deviceId, expiresAt: now + 2_000_000 }]
    } })
    await delivery.start()
    const transaction = registry.transaction.bind(registry)
    const spy = vi.spyOn(registry, 'transaction').mockImplementation(async update => {
      if (requests.length === 1 && boundary === 'write queue') await hold()
      return transaction(update)
    })
    try {
      delivery.observe(makeSource('narrow-ttl', { expiresAt: now + 901_000 }))
      await waitForGate(held.promise)
      vi.setSystemTime(now + elapsed)
      release.resolve()
      await waitForCondition(() => expect(registry.snapshot().pending[0]?.attempts).not.toBe(0))
      if (elapsed === 901_000) {
        expect(registry.snapshot().pending).toEqual([])
        expect(registry.snapshot().references).toEqual([])
        expect(requests).toHaveLength(1)
        return
      }
      expect(registry.snapshot().pending[0]).toMatchObject({ attempts: 1, nextAttemptAt: now + 900_000 })
      await vi.advanceTimersByTimeAsync(897_999)
      expect(requests).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      await waitForCondition(() => expect(registry.snapshot().receipts.map(row => row.sourceId)).toEqual(['narrow-ttl']))
      expect(requests).toHaveLength(2)
    } finally {
      release.resolve()
      spy.mockRestore()
      await delivery.close()
    }
  }, WIN_MEDIUM_TEST_TIMEOUT_MS)

  it.each(['detach', 'close', 'expiry', 'revoked'] as const)('honors 503 headers when the response body is cancelled: %s', async change => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const config = makeConfig()
    const { registry } = await makeTempRegistry()
    const { key } = await enrollDevice(registry, config)
    const { sender, state, requests, connections } = await makeLoopbackSender()
    const options = { host: hostDouble(), registry, sender, config: () => ({ value: config, epoch: 1 }) }
    const now = Date.now()
    let authorized = true
    const origin = { ...key, authorizedDevices: async () => authorized ? [{ id: key.deviceId, expiresAt: now + 2_000_000 }] : [] }
    let delivery = new ApnsDelivery(options)
    cleanups.push(() => delivery.close())
    const detach = delivery.attachOrigin(origin)
    await delivery.start()
    await delivery.test(key) // Establish the real client session before observing its next response.
    const { session } = connections[0]!
    const request = session.request
    const received = deferred()
    let status: number | undefined
    session.request = (...args) => {
      const stream = request.apply(session, args)
      stream.once('response', headers => { status = headers[':status']; received.resolve() })
      return stream
    }
    state.respond = (stream, index) => {
      if (index !== 1) { replyHttp2(stream, 200); return }
      stream.respond({ ':status': 503 })
      stream.write('{"reason":') // Hold the body open until delivery aborts the stream.
    }
    try {
      delivery.observe(makeSource('partial-server-error', { expiresAt: now + (change === 'expiry' ? 300_000 : 1_800_000) }))
      await waitForGate(received.promise)
      expect(status).toBe(503)
      expect(requests[1]?.stream.closed).toBe(false)
      if (change === 'close') await delivery.close()
      else detach()
      await waitForCondition(() => {
        const { pending, references } = registry.snapshot()
        expect(pending[0]?.attempts === 1 || !references.length).toBe(true)
      })
      expect(registry.snapshot().receipts).toEqual([])
      if (change === 'expiry') {
        expect(registry.snapshot().pending).toEqual([])
        expect(registry.snapshot().references).toEqual([])
        return
      }
      expect(registry.snapshot().pending[0]).toMatchObject({ attempts: 1, nextAttemptAt: now + 900_000 })
      if (change === 'close') delivery = new ApnsDelivery(options)
      delivery.attachOrigin(origin)
      if (change === 'close') await delivery.start()
      await vi.advanceTimersByTimeAsync(899_999)
      expect(requests).toHaveLength(2)
      if (change === 'revoked') authorized = false
      await vi.advanceTimersByTimeAsync(1)
      await waitForCondition(() => expect(registry.snapshot().pending).toEqual([]))
      expect(requests).toHaveLength(change === 'revoked' ? 2 : 3)
      expect(registry.snapshot().receipts.map(row => row.sourceId)).toEqual(change === 'revoked' ? [] : ['partial-server-error'])
    } finally {
      session.request = request
      await delivery.close()
    }
  }, WIN_MEDIUM_TEST_TIMEOUT_MS)

  it.each(['reload', 'remount', 'expiry'] as const)('retains the 5xx floor after a failed retry write: %s', async change => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const config = makeConfig()
    const { registry, file, root } = await makeTempRegistry()
    const { key } = await enrollDevice(registry, config)
    const { sender, state } = await makeLoopbackSender()
    state.respond = (stream, index) => replyHttp2(stream, index ? 200 : 503)
    const now = Date.now()
    const sent = deferred()
    const release = deferred()
    const attempts: [string, number][] = []
    const transport = senderDouble(async input => {
      attempts.push([input.sourceId, Date.now() - now])
      const result = await sender.send(input)
      if (result.kind === 'retry') { sent.resolve(); await release.promise }
      return result
    })
    const options = { host: hostDouble(), registry, sender: transport, config: () => ({ value: config, epoch: 1 }) }
    const origin = { ...key, authorizedDevices: async () => [{ id: key.deviceId, expiresAt: now + 2_000_000 }] }
    let delivery = new ApnsDelivery(options)
    delivery.attachOrigin(origin)
    try {
      await delivery.start()
      const expiresAt = now + (change === 'expiry' ? 300_000 : 1_800_000)
      delivery.observe(makeSource('server-error', { expiresAt }))
      await waitForGate(sent.promise)
      // A hard link forces the real private-file write to refuse promotion, leaving the old due row on disk.
      const shadow = join(root, 'retry-latch.json')
      await link(file, shadow)
      release.resolve()
      await waitForCondition(() => expect(registry.isUsable).toBe(false))
      if (change === 'remount') await delivery.close()
      await unlink(shadow)
      await registry.initialize({ forceReload: true })
      expect(registry.snapshot().pending[0]).toMatchObject({ attempts: 0, nextAttemptAt: now })
      if (change === 'remount') {
        delivery = new ApnsDelivery(options)
        delivery.attachOrigin(origin)
        await delivery.start()
      } else delivery.configurationChanged()
      delivery.observe(makeSource('unrelated'))
      await waitForCondition(() => expect(registry.snapshot().receipts.some(row => row.sourceId === 'unrelated')).toBe(true))
      expect(attempts).toEqual([['server-error', 0], ['unrelated', 0]])
      await vi.advanceTimersByTimeAsync(change === 'expiry' ? 300_000 : 900_000)
      await waitForCondition(() => expect(registry.snapshot().pending).toEqual([]))
      expect(attempts.filter(([id]) => id === 'server-error').map(([, elapsed]) => elapsed))
        .toEqual(change === 'expiry' ? [0] : [0, 900_000])
    } finally {
      release.resolve()
      await delivery.close()
    }
  }, WIN_MEDIUM_TEST_TIMEOUT_MS)

  it('handles gone, explicit repair reasons, config environment mismatch, and rejected payload cleanly', async () => {
    let config = makeConfig({ environment: 'auto' })
    let epoch = 1
    const { registry } = await makeTempRegistry()
    const goneRow = await enrollDevice(registry, config, { deviceId: 'device-gone', environment: 'sandbox' })
    const badTokenRow = await enrollDevice(registry, config, { deviceId: 'device-bad-token', environment: 'sandbox' })
    const topicRow = await enrollDevice(registry, config, { deviceId: 'device-topic', environment: 'sandbox' })
    const providerRow = await enrollDevice(registry, config, { deviceId: 'device-provider', environment: 'sandbox' })
    const rejectedRow = await enrollDevice(registry, config, { deviceId: 'device-rejected', environment: 'sandbox' })
    const survivorRow = await enrollDevice(registry, config, { deviceId: 'device-survivor', environment: 'production' })

    const outcomeByToken = new Map<string, ApnsSendResult>([
      [goneRow.token, { kind: 'gone' }],
      [badTokenRow.token, { kind: 'permanent', reason: 'apns_bad_device_token' }],
      [topicRow.token, { kind: 'permanent', reason: 'apns_token_not_for_topic' }],
      [providerRow.token, { kind: 'permanent', reason: 'apns_provider_token_invalid' }],
      [rejectedRow.token, { kind: 'permanent', reason: 'apns_delivery_rejected' }],
      [survivorRow.token, { kind: 'accepted' }],
    ])

    const sender = senderDouble(async input => outcomeByToken.get(input.deviceToken) ?? { kind: 'accepted' })
    const delivery = new ApnsDelivery({ host: hostDouble(), registry, sender, config: () => ({ value: config, epoch }) })
    cleanups.push(() => delivery.close())
    delivery.attachOrigin({
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => [goneRow, badTokenRow, topicRow, providerRow, rejectedRow, survivorRow].map(row => ({
        id: row.key.deviceId,
        expiresAt: Date.now() + 60_000,
      })),
    })
    await delivery.start()

    delivery.observe(makeSource('classification-check'))
    await vi.waitFor(() => {
      expect(registry.snapshot().receipts.map(row => row.key.deviceId)).toEqual(['device-survivor'])
      expect(registry.snapshot().pending).toHaveLength(0)
    }, { timeout: BATCH_WAIT_TIMEOUT_MS })

    const byDevice = new Map(registry.snapshot().registrations.map(row => [row.deviceId, row]))
    // 410 gone deletes ONLY that channel row.
    expect(byDevice.has('device-gone')).toBe(false)
    // Explicit device/topic/provider reasons mark repair-required without deleting.
    expect(byDevice.get('device-bad-token')).toMatchObject({ enabled: false, health: 'repair-required', error: 'apns_bad_device_token' })
    expect(byDevice.get('device-topic')).toMatchObject({ enabled: false, health: 'repair-required', error: 'apns_token_not_for_topic' })
    expect(byDevice.get('device-provider')).toMatchObject({ enabled: false, health: 'repair-required', error: 'apns_provider_token_invalid' })
    // Rejected individual payload ends that intent & ref while leaving registration ready & intact!
    expect(byDevice.get('device-rejected')).toMatchObject({ enabled: true, health: 'ready' })
    expect(registry.snapshot().references.some(row => row.key.deviceId === 'device-rejected')).toBe(false)
    // Survivor accepted cleanly and kept its reference.
    expect(byDevice.get('device-survivor')).toMatchObject({ enabled: true, health: 'ready' })
    expect(registry.snapshot().receipts.map(row => row.key.deviceId)).toEqual(['device-survivor'])

    // Explicit config environment mismatch marks incompatible sandbox row repair-required without touching production survivor.
    config = { ...config, environment: 'production' }
    epoch += 1
    delivery.configurationChanged()
    await vi.waitFor(() => expect(registry.snapshot().registrations.find(r => r.deviceId === 'device-rejected')?.health).toBe('repair-required'), { timeout: WAIT_TIMEOUT_MS })
    expect(registry.snapshot().registrations.find(r => r.deviceId === 'device-rejected')).toMatchObject({
      enabled: false,
      health: 'repair-required',
      error: 'apns_environment_mismatch',
    })
    expect(registry.snapshot().registrations.find(r => r.deviceId === 'device-survivor')).toMatchObject({
      enabled: true,
      health: 'ready',
    })
  }, WIN_HEAVY_TEST_TIMEOUT_MS)

  it('rechecks stop obsolete question, turn, and goal intents via real PushHost and PushReconciler', async () => {
    const config = makeConfig()
    const { registry } = await makeTempRegistry()
    const enrolled = await enrollDevice(registry, config, { deviceId: 'device-a' })
    const harness = realHostHarness({
      values: {
        ...emptyInbox,
        userQuestions: { active: [], settled: [{ callId: 'q-settled' }] },
        mobilePushLifecycle: {
          latestTurn: 3,
          openTurn: null,
          lastTurnEnd: { turn: 3, reason: 'completed' },
          latestGoalChange: { id: 'goal-1', revision: 4, phase: 'complete', operation: 'complete', turn: 3, openTurn: false },
        },
        goal: { goal: { id: 'goal-1', revision: 4, phase: 'complete' } },
      },
    })
    const host = createPushHost(harness.ctx)
    cleanups.push(() => host.close())

    const send = vi.fn(async () => ({ kind: 'accepted' as const }))
    const delivery = new ApnsDelivery({ host, registry, sender: senderDouble(send), config: () => ({ value: config, epoch: 1 }) })
    cleanups.push(() => delivery.close())
    delivery.attachOrigin({
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }],
    })

    // Seed obsolete pending intents for question (settled), response (older turn 1 < 3), and goal (older revision 2 < 4).
    const now = Date.now()
    await registry.transaction(snapshot => ({
      ...snapshot,
      pending: [
        {
          id: `q-${randomUUID()}`, key: enrolled.key, ownerGeneration: 0, recipientGeneration: enrolled.registration.generation,
          attempts: 0, nextAttemptAt: now,
          source: makeSource('obsolete-question', { category: 'question', callId: 'q-settled', lifetime: 'live' }),
        },
        {
          id: `t-${randomUUID()}`, key: enrolled.key, ownerGeneration: 0, recipientGeneration: enrolled.registration.generation,
          attempts: 0, nextAttemptAt: now,
          source: makeSource('obsolete-turn', { category: 'response', turn: 1, lifetime: 'committed' }),
        },
        {
          id: `g-${randomUUID()}`, key: enrolled.key, ownerGeneration: 0, recipientGeneration: enrolled.registration.generation,
          attempts: 0, nextAttemptAt: now,
          source: makeSource('obsolete-goal', { category: 'goal', goal: { id: 'goal-1', revision: 2 }, lifetime: 'committed' }),
        },
      ],
    }))

    await delivery.start()
    await vi.waitFor(() => expect(registry.snapshot().pending).toHaveLength(0), { timeout: WAIT_TIMEOUT_MS })
    expect(send).not.toHaveBeenCalled()
    expect(registry.snapshot().references).toHaveLength(0)
  }, WIN_TEST_TIMEOUT_MS)

  it('defers on origin detach, redelivers on re-attach, and fails closed if registry latches unusable', async () => {
    const config = makeConfig()
    const { root, file, registry } = await makeTempRegistry()
    const enrolled = await enrollDevice(registry, config, { deviceId: 'device-a' })

    const inFlight = deferred<void>()
    const release = deferred<ApnsSendResult>()
    let calls = 0
    const refs: string[] = []
    const sender = senderDouble(async input => {
      calls += 1
      refs.push(input.navigate.slice('/?mobile-push='.length))
      if (calls === 1) {
        inFlight.resolve()
        return await release.promise
      }
      return { kind: 'accepted' }
    })

    const delivery = new ApnsDelivery({ host: hostDouble(), registry, sender, config: () => ({ value: config, epoch: 1 }) })
    cleanups.push(() => delivery.close())
    const originBinding = () => ({
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }],
    })
    const detach = delivery.attachOrigin(originBinding())
    await delivery.start()

    delivery.observe(makeSource('detach-redeliver'))
    await inFlight.promise
    const cancelledRef = refs[0]!
    detach()
    release.resolve({ kind: 'cancelled' })

    // Cancelled send removed its stale reference while retaining the deferred pending intent.
    await vi.waitFor(() => expect(registry.snapshot().references.some(r => r.reference === cancelledRef)).toBe(false), { timeout: WAIT_TIMEOUT_MS })
    expect(registry.snapshot().pending).toHaveLength(1)

    // Re-attaching origin wakes the deferred intent and delivers with a fresh reference.
    delivery.attachOrigin(originBinding())
    await vi.waitFor(() => expect(registry.snapshot().receipts.map(r => r.sourceId)).toEqual(['detach-redeliver']), { timeout: WAIT_TIMEOUT_MS })
    expect(calls).toBe(2)
    expect(refs[1]).not.toBe(cancelledRef)
    await expect(delivery.resolve(owner('device-a'), cancelledRef)).resolves.toBeUndefined()
    await expect(delivery.resolve(owner('device-a'), refs[1]!)).resolves.toEqual({ sessionId: 'session-a', interaction: 'current' })

    // Latch registry unusable via a physical hard-link refusal on the private file.
    const shadow = join(root, 'hard-link-latch.json')
    await link(file, shadow)
    cleanups.push(async () => { await unlink(shadow).catch(() => undefined) })
    await expect(registry.disable(enrolled.key)).rejects.toThrow('apns_admin_unavailable')

    // Delivery fails closed cleanly on resolve, test, admitCustom, and invalidateDevices.
    await expect(delivery.resolve(owner('device-a'), refs[1]!)).resolves.toBeUndefined()
    await expect(delivery.test(enrolled.key)).rejects.toThrow('push_test_unavailable')
    await expect(delivery.notifyCustom({ sessionId: 'session-a', title: 'X', body: 'Y' })).rejects.toThrow('apns_admin_unavailable')
    await expect(delivery.invalidateDevices('scope-a', ['device-a'])).rejects.toThrow('apns_admin_unavailable')
  }, WIN_TEST_TIMEOUT_MS)

  it.each(['stale', 'already purged'] as const)('preserves a device paired during the authorization read: previous registration %s', async previous => {
    const config = makeConfig()
    const { registry } = await makeTempRegistry()
    const stale = await enrollDevice(registry, config)
    const access = new AccessController(new MemoryDeviceStore(), accessOptions())
    cleanups.push(async () => { await access.close() })
    await access.initialize()
    const captured = deferred()
    const release = deferred()
    const delivery = new ApnsDelivery({
      host: hostDouble(), registry, sender: senderDouble(async () => ({ kind: 'accepted' })),
      config: () => ({ value: config, epoch: 1 }),
    })
    cleanups.push(() => delivery.close())
    delivery.attachOrigin({
      scopeId: stale.key.scopeId, origin: stale.key.origin,
      authorizedDevices: async () => {
        const devices = await access.authorizedDevices()
        captured.resolve()
        await release.promise
        return devices
      },
    })
    const starting = delivery.start()
    try {
      await waitForGate(captured.promise)
      const { token } = await access.openPairing()
      const { deviceId } = await access.pair('peer', token)
      const fresh = await enrollDevice(registry, config, { deviceId })
      if (previous === 'already purged') await delivery.invalidateDevices(stale.key.scopeId, [stale.key.deviceId])
      const floor = registry.snapshot().ownerGenerationFloor
      release.resolve()
      await starting
      expect(registry.snapshot().registrations).toEqual([fresh.registration])
      if (previous === 'already purged') expect(registry.snapshot().ownerGenerationFloor).toBe(floor)
    } finally {
      release.resolve()
      await starting
    }
  }, WIN_TEST_TIMEOUT_MS)

  it('revokes across real AccessController instances and purges only the revoked device', async () => {
    const config = makeConfig()
    const { registry } = await makeTempRegistry()
    const deviceA = 'a'.repeat(32)
    const deviceB = 'b'.repeat(32)
    const now = Date.now()
    const deviceStore = new MemoryDeviceStore({
      version: 2,
      devices: [
        { id: deviceA, label: 'Phone A', tokenDigest: '1'.repeat(64), createdAt: now - 1_000, expiresAt: now + 60_000, lastSeenAt: now },
        { id: deviceB, label: 'Phone B', tokenDigest: '2'.repeat(64), createdAt: now - 1_000, expiresAt: now + 60_000, lastSeenAt: now },
      ],
    })
    const reader = new AccessController(deviceStore, accessOptions())
    const revoker = new AccessController(deviceStore, accessOptions())
    await Promise.all([reader.initialize(), revoker.initialize()])
    cleanups.push(async () => { await Promise.all([reader.close(), revoker.close()]) })

    await enrollDevice(registry, config, { deviceId: deviceA })
    const rowB = await enrollDevice(registry, config, { deviceId: deviceB })
    const sentTo: string[] = []
    const delivery = new ApnsDelivery({
      host: hostDouble(),
      registry,
      sender: senderDouble(async input => { sentTo.push(input.deviceToken); return { kind: 'accepted' } }),
      config: () => ({ value: config, epoch: 1 }),
    })
    cleanups.push(() => delivery.close())
    delivery.attachOrigin({ scopeId: 'scope-a', origin: 'https://mobile.example.test', authorizedDevices: () => reader.authorizedDevices() })
    const detachRemoval = revoker.onDevicesRemoved(ids => { void delivery.invalidateDevices('scope-a', ids) })
    cleanups.push(async () => detachRemoval())
    await delivery.start()

    await expect(revoker.revokeDevice(deviceA)).resolves.toBe(true)
    await vi.waitFor(() => expect(registry.snapshot().registrations.map(r => r.deviceId)).toEqual([deviceB]), { timeout: WAIT_TIMEOUT_MS })
    delivery.observe(makeSource('after-revoke'))
    await vi.waitFor(() => expect(sentTo).toEqual([rowB.token]), { timeout: WAIT_TIMEOUT_MS })
  }, WIN_TEST_TIMEOUT_MS)

  it('counts only newly admitted rows actually present in transaction() committed snapshot', async () => {
    const config = makeConfig()
    const { registry } = await makeTempRegistry()
    await enrollDevice(registry, config, { deviceId: 'device-a' })
    const wallNow = Date.now()
    // Delivery clock is 5s behind wall clock: delivery sees source as unexpired,
    // while ApnsRegistry.transaction()'s wall-clock currentLedger drops it before commit.
    const delivery = new ApnsDelivery({
      host: hostDouble(),
      registry,
      sender: senderDouble(async () => ({ kind: 'accepted' })),
      config: () => ({ value: config, epoch: 1 }),
      now: () => wallNow - 5_000,
    })
    cleanups.push(() => delivery.close())
    delivery.attachOrigin({
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => [{ id: 'device-a', expiresAt: wallNow + 60_000 }],
    })
    await delivery.start()

    const droppedByWallClock = makeSource('dropped-by-transaction-wall-clock', {
      createdAt: wallNow - 6_000,
      expiresAt: wallNow - 1_000,
      custom: { title: 'Wall', body: 'Expired' },
    })
    const result = await delivery.admitCustom(droppedByWallClock)
    expect(result).toEqual({ queued: 0, expiresAt: droppedByWallClock.expiresAt })
    expect(registry.snapshot().pending).toHaveLength(0)
  }, WIN_TEST_TIMEOUT_MS)

  it('settles Test gone, repair, environment mismatch, rejected payload, and fences stale Test results', async () => {
    let config = makeConfig({ environment: 'auto' })
    let epoch = 1
    const { registry } = await makeTempRegistry()
    const goneRow = await enrollDevice(registry, config, { deviceId: 'test-gone', environment: 'sandbox' })
    const badTokenRow = await enrollDevice(registry, config, { deviceId: 'test-bad', environment: 'sandbox' })
    const rejectedRow = await enrollDevice(registry, config, { deviceId: 'test-rejected', environment: 'sandbox' })
    const staleRow = await enrollDevice(registry, config, { deviceId: 'test-stale', environment: 'sandbox' })
    const mismatchRow = await enrollDevice(registry, config, { deviceId: 'test-mismatch', environment: 'sandbox' })

    const staleEntered = deferred<void>()
    const releaseStale = deferred<ApnsSendResult>()
    const outcomeByToken = new Map<string, ApnsSendResult>([
      [goneRow.token, { kind: 'gone' }],
      [badTokenRow.token, { kind: 'permanent', reason: 'apns_bad_device_token' }],
      [rejectedRow.token, { kind: 'permanent', reason: 'apns_delivery_rejected' }],
    ])

    const sender = senderDouble(async input => {
      if (input.deviceToken === staleRow.token) {
        staleEntered.resolve()
        return await releaseStale.promise
      }
      return outcomeByToken.get(input.deviceToken) ?? { kind: 'accepted' }
    })

    const delivery = new ApnsDelivery({ host: hostDouble(), registry, sender, config: () => ({ value: config, epoch }) })
    cleanups.push(() => delivery.close())
    delivery.attachOrigin({
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => [goneRow, badTokenRow, rejectedRow, staleRow, mismatchRow].map(row => ({
        id: row.key.deviceId,
        expiresAt: Date.now() + 60_000,
      })),
    })
    await delivery.start()

    await expect(delivery.test(goneRow.key)).rejects.toThrow('push_test_unavailable')
    expect(registry.snapshot().registrations.some(r => r.deviceId === 'test-gone')).toBe(false)

    await expect(delivery.test(badTokenRow.key)).rejects.toThrow('push_test_unavailable')
    expect(registry.snapshot().registrations.find(r => r.deviceId === 'test-bad')).toMatchObject({
      enabled: false,
      health: 'repair-required',
      error: 'apns_bad_device_token',
    })

    await expect(delivery.test(rejectedRow.key)).rejects.toThrow('push_test_unavailable')
    expect(registry.snapshot().registrations.find(r => r.deviceId === 'test-rejected')).toMatchObject({
      enabled: true,
      health: 'ready',
    })

    // Hold a Test send, silently refresh token without generation bump, release gone -> replacement row stays ready!
    const staleTest = delivery.test(staleRow.key)
    await staleEntered.promise
    const freshToken = tokenHex('test-stale-refreshed')
    await registry.refreshToken(
      owner('test-stale'),
      { installationId: staleRow.key.installationId, deviceToken: freshToken, bundleId: config.bundleId, environment: 'sandbox' },
      config,
    )
    releaseStale.resolve({ kind: 'gone' })
    await expect(staleTest).rejects.toThrow('push_test_unavailable')
    expect(registry.snapshot().registrations.find(r => r.deviceId === 'test-stale')).toMatchObject({
      enabled: true,
      health: 'ready',
      tokenDigest: tokenDigest(freshToken),
    })

    // Test against an environment mismatch marks repair-required without invoking provider.
    config = { ...config, environment: 'production' }
    epoch += 1
    await expect(delivery.test(mismatchRow.key)).rejects.toThrow('push_test_unavailable')
    expect(registry.snapshot().registrations.find(r => r.deviceId === 'test-mismatch')).toMatchObject({
      enabled: false,
      health: 'repair-required',
      error: 'apns_environment_mismatch',
    })
  }, WIN_TEST_TIMEOUT_MS)

  it('reconciles live Host session changes before queued retry and delivers unverifiable outcomes once eligible', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const config = makeConfig()
    const { registry } = await makeTempRegistry()
    const enrolled = await enrollDevice(registry, config, { deviceId: 'device-a' })

    // Part 1: Host session-change callback drops a queued retry once the question becomes stale.
    const harness = realHostHarness({
      values: {
        ...emptyInbox,
        userQuestions: { active: [{ callId: 'q-live', state: 'open' }], settled: [] },
        mobilePushLifecycle: { latestTurn: 1, openTurn: 1, lastTurnEnd: null, latestGoalChange: null },
      },
    })
    const host = createPushHost(harness.ctx)
    cleanups.push(() => host.close())
    let sendCalls = 0
    const delivery = new ApnsDelivery({
      host,
      registry,
      sender: senderDouble(async () => {
        sendCalls += 1
        return sendCalls === 1 ? { kind: 'retry' } : { kind: 'accepted' }
      }),
      config: () => ({ value: config, epoch: 1 }),
    })
    cleanups.push(() => delivery.close())
    delivery.attachOrigin({
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 120_000 }],
    })
    await delivery.start()

    delivery.observe(makeSource('live-q', { category: 'question', callId: 'q-live', turn: 1, lifetime: 'live' }))
    await waitForCondition(() => {
      expect(sendCalls).toBe(1)
      expect(registry.snapshot().pending[0]?.attempts).toBe(1)
    })
    expect(registry.snapshot().pending).toHaveLength(1)

    // Answer settles the question and fires session/event -> onChange drops the queued retry before 1s backoff!
    harness.setValues({
      ...emptyInbox,
      userQuestions: { active: [], settled: [{ callId: 'q-live' }] },
      mobilePushLifecycle: { latestTurn: 1, openTurn: 1, lastTurnEnd: null, latestGoalChange: null },
    })
    harness.emitSessionEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await waitForCondition(() => expect(registry.snapshot().pending).toHaveLength(0))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sendCalls).toBe(1)
    expect(registry.snapshot().references).toHaveLength(0)

    // Part 2: Transiently unverifiable outcome is deferred (not dropped) and delivers once projection becomes eligible.
    harness.setValues({
      ...emptyInbox,
      mobilePushLifecycle: { latestTurn: 0, openTurn: null, lastTurnEnd: null, latestGoalChange: null },
    })
    const now = Date.now()
    await registry.transaction(snapshot => ({
      ...snapshot,
      pending: [{
        id: `unverifiable-${randomUUID()}`,
        key: enrolled.key,
        ownerGeneration: 0,
        recipientGeneration: enrolled.registration.generation,
        attempts: 0,
        nextAttemptAt: now,
        source: makeSource('deferred-outcome', { category: 'response', turn: 1, createdAt: now, expiresAt: now + 120_000 }),
      }],
    }))
    // Trigger periodic reconcile while unverifiable -> remains pending (deferred), no send.
    await vi.advanceTimersByTimeAsync(30_000)
    expect(sendCalls).toBe(1)
    expect(registry.snapshot().pending).toHaveLength(1)

    // Projection catches up -> periodic recheck delivers once!
    harness.setValues({
      ...emptyInbox,
      mobilePushLifecycle: { latestTurn: 1, openTurn: null, lastTurnEnd: { turn: 1, reason: 'completed' }, latestGoalChange: null },
      goal: {},
    })
    await vi.advanceTimersByTimeAsync(30_000)
    await waitForCondition(() => expect(registry.snapshot().receipts.map(r => r.sourceId)).toEqual(['deferred-outcome']))
    expect(sendCalls).toBe(2)
  }, WIN_MEDIUM_TEST_TIMEOUT_MS)

  it('drops retry when remaining TTL is shorter than backoff and fences queued retry settlement on token refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const config = makeConfig()
    const { registry } = await makeTempRegistry()
    const enrolled = await enrollDevice(registry, config, { deviceId: 'device-a' })

    // Part 1: Remaining TTL (500ms) < first retry backoff (1000ms) -> drops without scheduling retry.
    const shortSend = vi.fn<() => Promise<ApnsSendResult>>(async () => ({ kind: 'retry' }))
    const delivery = new ApnsDelivery({
      host: hostDouble(),
      registry,
      sender: senderDouble(shortSend),
      config: () => ({ value: config, epoch: 1 }),
    })
    cleanups.push(() => delivery.close())
    delivery.attachOrigin({
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }],
    })
    await delivery.start()

    delivery.observe(makeSource('short-ttl', { expiresAt: Date.now() + 500 }))
    await waitForCondition(() => expect(shortSend).toHaveBeenCalledTimes(1))
    await waitForCondition(() => expect(registry.snapshot().pending).toHaveLength(0))
    expect(registry.snapshot().references).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(shortSend).toHaveBeenCalledTimes(1)

    // Part 2: Silent token refresh racing ahead of queued retry transaction drops stale intent & ref instead of scheduling retry.
    const retryEntered = deferred<void>()
    const releaseRetry = deferred<ApnsSendResult>()
    shortSend.mockImplementationOnce(async () => {
      retryEntered.resolve()
      return await releaseRetry.promise
    })
    delivery.observe(makeSource('stale-retry-race', { expiresAt: Date.now() + 60_000 }))
    await retryEntered.promise
    const oldRef = registry.snapshot().references[0]!.reference
    const origTx = registry.transaction.bind(registry)
    const txSpy = vi.spyOn(registry, 'transaction').mockImplementationOnce(update => {
      // Queue refreshToken ahead of retry settlement's transaction!
      void registry.refreshToken(
        owner('device-a'),
        { installationId: enrolled.key.installationId, deviceToken: tokenHex('retry-race-new-token'), bundleId: config.bundleId, environment: 'sandbox' },
        config,
      )
      return origTx(update)
    })
    releaseRetry.resolve({ kind: 'retry' })
    await waitForCondition(() => expect(registry.snapshot().pending).toHaveLength(0))
    txSpy.mockRestore()
    expect(registry.snapshot().references.some(r => r.reference === oldRef)).toBe(false)
    expect(registry.snapshot().registrations[0]?.health).toBe('ready')
  }, WIN_MEDIUM_TEST_TIMEOUT_MS)

  it('binds validated lowercase UUID recipient on intent, custom, retry, and test payloads without leaking host/token/origin metadata', async () => {
    const config = makeConfig({ environment: 'auto' })
    const { registry } = await makeTempRegistry()
    const { sender, requests, state } = await makeLoopbackSender()

    const upperIdA = 'A1B2C3D4-E5F6-4789-ABCD-EF0123456789'
    const lowerIdA = upperIdA.toLowerCase()
    const lowerIdA2 = '33333333-4444-4555-9666-777777777777'
    const lowerIdB = '22222222-3333-4444-8555-666666666666'
    const replacementIdA = '44444444-5555-4666-A777-888888888888'

    const recA = await enrollDevice(registry, config, { deviceId: 'device-a', installationId: upperIdA, environment: 'sandbox', locale: 'en' })
    const recA2 = await enrollDevice(registry, config, { deviceId: 'device-a', installationId: lowerIdA2, environment: 'sandbox', locale: 'en' })
    const recB = await enrollDevice(registry, config, { deviceId: 'device-b', installationId: lowerIdB, environment: 'production', locale: 'en' })

    const delivery = new ApnsDelivery({ host: hostDouble(), registry, sender, config: () => ({ value: config, epoch: 1 }) })
    cleanups.push(() => delivery.close())
    delivery.attachOrigin({
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => [
        { id: 'device-a', expiresAt: Date.now() + 60_000 },
        { id: 'device-b', expiresAt: Date.now() + 60_000 },
      ],
    })
    await delivery.start()

    // 1. Standard Host alert fanout binds each recipient payload to its own normalized UUID installationId.
    delivery.observe(makeSource('bound-alert', { category: 'question' }))
    await vi.waitFor(() => expect(requests).toHaveLength(3), { timeout: WAIT_TIMEOUT_MS })
    await vi.waitFor(() => expect(registry.snapshot().pending).toHaveLength(0), { timeout: WAIT_TIMEOUT_MS })

    const expectedByPath = new Map<string, { recipient: string; token: string; tokenDigest: string; deviceId: string }>([
      [`/3/device/${recA.token}`, { recipient: lowerIdA, token: recA.token, tokenDigest: recA.registration.tokenDigest, deviceId: 'device-a' }],
      [`/3/device/${recA2.token}`, { recipient: lowerIdA2, token: recA2.token, tokenDigest: recA2.registration.tokenDigest, deviceId: 'device-a' }],
      [`/3/device/${recB.token}`, { recipient: lowerIdB, token: recB.token, tokenDigest: recB.registration.tokenDigest, deviceId: 'device-b' }],
    ])
    for (const req of requests.slice(0, 3)) {
      const target = expectedByPath.get(String(req.headers[':path']))
      expect(target).toBeDefined()
      const payload = JSON.parse(req.body) as { aps: { alert: { title: string; body: string }; 'thread-id': string }; navigate: string; recipient?: string }
      expect(Object.keys(payload).sort()).toEqual(['aps', 'navigate', 'recipient'])
      expect(Object.keys(payload.aps).sort()).toEqual(['alert', 'sound', 'thread-id'])
      expect(Object.keys(payload.aps.alert).sort()).toEqual(['body', 'title'])
      expect(payload.recipient).toBe(target!.recipient)
      expect(payload.navigate).toMatch(/^\/\?mobile-push=[A-Za-z0-9_-]+$/u)
      for (const forbidden of [target!.token, target!.tokenDigest, 'mobile.example.test', 'scope-a', target!.deviceId, 'session-a', 'bound-alert']) {
        expect(req.body).not.toContain(forbidden)
      }
    }

    // 2. Custom notification binds exact lowercase recipient alongside normalized alert copy.
    const custom = await delivery.notifyCustom({ sessionId: 'session-a', title: '  Custom\tBound  ', body: '  Body\nLine  ' })
    expect(custom.queued).toBe(3)
    await vi.waitFor(() => expect(requests).toHaveLength(6), { timeout: WAIT_TIMEOUT_MS })
    for (const req of requests.slice(3, 6)) {
      const target = expectedByPath.get(String(req.headers[':path']))!
      const payload = JSON.parse(req.body) as { aps: { alert: { title: string; body: string } }; navigate: string; recipient?: string }
      expect(Object.keys(payload).sort()).toEqual(['aps', 'navigate', 'recipient'])
      expect(payload.aps.alert).toEqual({ title: 'Custom Bound', body: 'Body Line' })
      expect(payload.recipient).toBe(target.recipient)
      expect(payload.navigate).toMatch(/^\/\?mobile-push=[A-Za-z0-9_-]+$/u)
    }

    // 3. Test notifications bind exact lowercase recipient on '/' without persisting any tap reference.
    const refsBeforeTests = registry.snapshot().references.length
    await delivery.test(recA.key)
    await expect(delivery.test({ ...recA.key, installationId: lowerIdA })).rejects.toThrow('push_test_rate_limited')
    await delivery.test(recB.key)
    expect(requests).toHaveLength(8)
    expect(registry.snapshot().references).toHaveLength(refsBeforeTests)
    const testA = JSON.parse(requests[6]!.body) as { aps: { 'thread-id': string }; navigate: string; recipient?: string }
    const testB = JSON.parse(requests[7]!.body) as { aps: { 'thread-id': string }; navigate: string; recipient?: string }
    expect(Object.keys(testA).sort()).toEqual(['aps', 'navigate', 'recipient'])
    expect(testA.aps['thread-id']).toBe('test')
    expect(testA.navigate).toBe('/')
    expect(testA.recipient).toBe(lowerIdA)
    expect(Object.keys(testB).sort()).toEqual(['aps', 'navigate', 'recipient'])
    expect(testB.aps['thread-id']).toBe('test')
    expect(testB.navigate).toBe('/')
    expect(testB.recipient).toBe(lowerIdB)

    // 4. Retiring old installationIds and re-enrolling a fresh UUID binds new intent & test deliveries strictly to the new UUID.
    await registry.disable(recA.key)
    await registry.disable(recA2.key)
    await registry.disable(recB.key)
    const recA3 = await enrollDevice(registry, config, { deviceId: 'device-a', installationId: replacementIdA, environment: 'sandbox', locale: 'en' })

    // Also verify retry preserves the identical normalized recipient across attempts.
    let replacementAttempts = 0
    state.respond = stream => {
      replacementAttempts += 1
      replyHttp2(stream, replacementAttempts === 1 ? 429 : 200)
    }
    delivery.observe(makeSource('after-reenroll', { category: 'response' }))
    await vi.waitFor(() => expect(requests).toHaveLength(10), { timeout: RETRY_WAIT_TIMEOUT_MS })
    await vi.waitFor(() => expect(registry.snapshot().pending).toHaveLength(0), { timeout: WAIT_TIMEOUT_MS })
    const retryPayloads = requests.slice(8, 10).map(req => JSON.parse(req.body) as { navigate: string; recipient?: string })
    expect(requests[8]!.headers[':path']).toBe(`/3/device/${recA3.token}`)
    expect(requests[9]!.headers[':path']).toBe(`/3/device/${recA3.token}`)
    expect(retryPayloads[0]!.recipient).toBe(replacementIdA.toLowerCase())
    expect(retryPayloads[1]!.recipient).toBe(replacementIdA.toLowerCase())
    expect(retryPayloads[1]!.navigate).toBe(retryPayloads[0]!.navigate)

    state.respond = stream => replyHttp2(stream, 200)
    await delivery.test(recA3.key)
    expect(requests).toHaveLength(11)
    const replacementTest = JSON.parse(requests[10]!.body) as { navigate: string; recipient?: string }
    expect(replacementTest.navigate).toBe('/')
    expect(replacementTest.recipient).toBe(replacementIdA.toLowerCase())
  }, WIN_HEAVY_TEST_TIMEOUT_MS)

  it('omits recipient for non-HTTP non-UUID sidecar/fixture rows while binding UUID siblings normally', async () => {
    const config = makeConfig({ environment: 'auto' })
    const { registry } = await makeTempRegistry()
    const { sender, requests } = await makeLoopbackSender()

    const uuidId = '55555555-6666-4777-B888-999999999999'
    const uuidRec = await enrollDevice(registry, config, { deviceId: 'device-uuid', installationId: uuidId, environment: 'sandbox' })
    // Direct non-HTTP enrollment (modeling internal fixtures or structurally-valid historical/imported non-UUID sidecars).
    const legacyFixtureRec = await enrollDevice(registry, config, { deviceId: 'device-fixture', installationId: 'apns-install-fixture-1', environment: 'sandbox' })

    const delivery = new ApnsDelivery({ host: hostDouble(), registry, sender, config: () => ({ value: config, epoch: 1 }) })
    cleanups.push(() => delivery.close())
    delivery.attachOrigin({
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => [
        { id: 'device-uuid', expiresAt: Date.now() + 60_000 },
        { id: 'device-fixture', expiresAt: Date.now() + 60_000 },
      ],
    })
    await delivery.start()

    delivery.observe(makeSource('mixed-fixture-event', { category: 'response' }))
    await vi.waitFor(() => expect(requests).toHaveLength(2), { timeout: WAIT_TIMEOUT_MS })
    await vi.waitFor(() => expect(registry.snapshot().pending).toHaveLength(0), { timeout: WAIT_TIMEOUT_MS })

    const uuidIntentReq = requests.find(req => req.headers[':path'] === `/3/device/${uuidRec.token}`)!
    const fixtureIntentReq = requests.find(req => req.headers[':path'] === `/3/device/${legacyFixtureRec.token}`)!
    const uuidIntentBody = JSON.parse(uuidIntentReq.body) as Record<string, unknown>
    const fixtureIntentBody = JSON.parse(fixtureIntentReq.body) as Record<string, unknown>
    expect(Object.keys(uuidIntentBody).sort()).toEqual(['aps', 'navigate', 'recipient'])
    expect(uuidIntentBody.recipient).toBe(uuidId.toLowerCase())
    expect(Object.keys(fixtureIntentBody).sort()).toEqual(['aps', 'navigate'])
    expect('recipient' in fixtureIntentBody).toBe(false)

    await delivery.test(uuidRec.key)
    await delivery.test(legacyFixtureRec.key)
    expect(requests).toHaveLength(4)
    const uuidTestBody = JSON.parse(requests[2]!.body) as Record<string, unknown>
    const fixtureTestBody = JSON.parse(requests[3]!.body) as Record<string, unknown>
    expect(Object.keys(uuidTestBody).sort()).toEqual(['aps', 'navigate', 'recipient'])
    expect(uuidTestBody.recipient).toBe(uuidId.toLowerCase())
    expect(Object.keys(fixtureTestBody).sort()).toEqual(['aps', 'navigate'])
    expect('recipient' in fixtureTestBody).toBe(false)
  }, WIN_TEST_TIMEOUT_MS)

  it('releases detached origins across rotation and still delivers to a freshly attached origin', async () => {
    const config = makeConfig()
    const { registry } = await makeTempRegistry()
    const { key } = await enrollDevice(registry, config)
    const send = vi.fn(async () => ({ kind: 'accepted' as const }))
    const delivery = new ApnsDelivery({
      host: hostDouble(),
      registry,
      sender: senderDouble(send),
      config: () => ({ value: config, epoch: 1 }),
    })
    cleanups.push(() => delivery.close())
    const staleReaders = Array.from({ length: 32 }, (_, index) => {
      const authorizedDevices = vi.fn(async () => [])
      const detach = delivery.attachOrigin({
        scopeId: key.scopeId,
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
    expect(registry.snapshot().registrations).toHaveLength(1)
    delivery.attachOrigin({
      scopeId: key.scopeId,
      origin: key.origin,
      authorizedDevices: async () => [{ id: key.deviceId, expiresAt: Date.now() + 120_000 }],
    })
    delivery.observe(makeSource('after-rotation'))
    await waitForCondition(() => {
      expect(send).toHaveBeenCalledTimes(1)
      expect(registry.snapshot().receipts.map(row => row.sourceId)).toEqual(['after-rotation'])
    }, WAIT_TIMEOUT_MS)
  })
})
