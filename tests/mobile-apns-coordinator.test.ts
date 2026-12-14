import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { link, mkdtemp, readFile, realpath, rm, stat, unlink } from 'node:fs/promises'
import { connect, createServer, type ServerHttp2Session, type ServerHttp2Stream } from 'node:http2'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApnsConfigStore, type ApnsConfig } from '../src/mobile-push/apns-config.js'
import { ApnsDelivery } from '../src/mobile-push/apns-delivery.js'
import { ApnsRegistry } from '../src/mobile-push/apns-registry.js'
import { ApnsSender } from '../src/mobile-push/apns-sender.js'
import type { PushHost, PushOwner, PushPreferences, PushSource, VapidKeys } from '../src/mobile-push/contracts.js'
import { PushDelivery } from '../src/mobile-push/delivery.js'
import { PushGatewayCoordinator, type PushGatewayOriginBinding } from '../src/mobile-push/gateway.js'
import { PushRegistry } from '../src/mobile-push/registry.js'
import type { PushSender } from '../src/mobile-push/sender.js'
import { MemoryPushStore } from '../src/mobile-push/store.js'

const ALL_PREFERENCES: PushPreferences = { question: true, plan: true, approval: true, response: true, goal: true, failure: true }
const WIN_WAIT_OPTIONS = process.platform === 'win32' ? { timeout: 30_000 } : undefined
const WIN_TEST_TIMEOUT_MS = process.platform === 'win32' ? 60_000 : undefined
const WIN_LONG_TEST_TIMEOUT_MS = process.platform === 'win32' ? 90_000 : undefined

function makePrivateKeyPem(): string {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  return String(privateKey.export({ type: 'pkcs8', format: 'pem' }))
}

function makeApnsConfig(overrides: Partial<ApnsConfig> = {}): ApnsConfig {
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

function makeVapidKeys(): VapidKeys {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' })
  return {
    publicKey: Buffer.concat([Buffer.from([4]), Buffer.from(pair.x!, 'base64url'), Buffer.from(pair.y!, 'base64url')]).toString('base64url'),
    privateKey: pair.d!,
  }
}

function makeSubscriptionKeys() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'jwk' })
  return {
    p256dh: Buffer.concat([Buffer.from([4]), Buffer.from(pair.x!, 'base64url'), Buffer.from(pair.y!, 'base64url')]).toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  }
}

function tokenHex(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex')
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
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

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function makeTwoChannelFixture(options: {
  readonly host?: PushHost
  readonly initialApnsConfig?: ApnsConfig | undefined
  readonly deferApns?: boolean
} = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-apns-coord-'))
  const configFile = join(root, 'apns-config.json')
  const apnsStateFile = join(root, 'apns-registrations.json')
  const configStore = new ApnsConfigStore(configFile)
  let currentConfig: ApnsConfig | undefined = 'initialApnsConfig' in options ? options.initialApnsConfig : makeApnsConfig()
  let epoch = 1
  if (currentConfig) await configStore.save(currentConfig)

  const apnsRegistry = new ApnsRegistry(apnsStateFile)
  await apnsRegistry.initialize()

  // Real loopback HTTP/2 APNs server
  const server = createServer()
  const sessions = new Set<ServerHttp2Session>()
  const apnsRequests: Array<{ path: string; body: string; collapseId: string; expiration: string }> = []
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
      apnsRequests.push({
        path: String(headers[':path'] ?? ''),
        body,
        collapseId: String(headers['apns-collapse-id'] ?? ''),
        expiration: String(headers['apns-expiration'] ?? ''),
      })
      stream.respond({ ':status': 200 })
      stream.end()
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('loopback server did not allocate TCP port')
  const apnsSender = new ApnsSender({ connect: () => connect(`http://127.0.0.1:${address.port}`) })

  // Real Web Push stack
  const webStore = new MemoryPushStore()
  const webRegistry = new PushRegistry(webStore, () => makeVapidKeys())
  await webRegistry.initialize()
  const webPayloads: Array<{ payload: string; ttlSeconds: number }> = []
  const webSender = {
    send: vi.fn(async (input: { payload: string; ttlSeconds: number }) => {
      webPayloads.push({ payload: input.payload, ttlSeconds: input.ttlSeconds })
      return { kind: 'accepted' as const }
    }),
  } as unknown as PushSender

  const host = options.host ?? hostDouble()
  const webDelivery = new PushDelivery({ host, registry: webRegistry, sender: webSender })
  const apnsDelivery = new ApnsDelivery({ host, registry: apnsRegistry, sender: apnsSender, config: () => ({ value: currentConfig, epoch }) })

  let configQueue: Promise<unknown> = Promise.resolve()
  const runWithConfiguration = <T,>(run: (value: ApnsConfig | undefined) => Promise<T>): Promise<T> => {
    const next = configQueue.then(() => run(currentConfig))
    configQueue = next.then(() => undefined, () => undefined)
    return next
  }

  const apnsCoordinator = {
    configStore,
    registry: apnsRegistry,
    delivery: apnsDelivery,
    sender: apnsSender,
    runWithConfiguration,
  }
  const coordinator = new PushGatewayCoordinator(host, webRegistry, webDelivery, options.deferApns ? undefined : apnsCoordinator)

  cleanups.push(async () => {
    coordinator.close()
    await webDelivery.close()
    await apnsDelivery.close()
    await apnsSender.close()
    await apnsRegistry.close()
    for (const session of sessions) session.destroy()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await rm(root, { recursive: true, force: true })
  })

  await webDelivery.start()
  await apnsDelivery.start()

  return {
    root,
    configFile,
    apnsStateFile,
    configStore,
    host,
    webStore,
    webRegistry,
    webDelivery,
    webSender,
    webPayloads,
    apnsRegistry,
    apnsDelivery,
    apnsSender,
    apnsRequests,
    coordinator,
    apnsCoordinator,
    runWithConfiguration,
    setApnsConfig: (next: ApnsConfig | undefined) => { currentConfig = next; epoch += 1 },
    getApnsConfig: () => currentConfig,
  }
}

describe('PushGatewayCoordinator two-channel coordination', () => {
  it('unwinds only APNs origin bindings on a partial late attachment failure', async () => {
    const fx = await makeTwoChannelFixture({ deferApns: true })
    const owner = { scopeId: 'first', origin: 'https://first.example.test', deviceId: 'owned' }
    const authorizedDevices = async () => [{ id: owner.deviceId, expiresAt: Date.now() + 60_000 }]
    const first = fx.coordinator.attachOrigin({ ...owner, authorizedDevices })
    fx.coordinator.attachOrigin({ scopeId: 'second', origin: 'https://second.example.test', authorizedDevices })
    const attach = fx.apnsDelivery.attachOrigin.bind(fx.apnsDelivery)
    const releases: Array<ReturnType<typeof vi.fn>> = []
    let failSecond = true
    const spy = vi.spyOn(fx.apnsDelivery, 'attachOrigin').mockImplementation(binding => {
      if (binding.scopeId === 'second' && failSecond) throw new Error('owned APNs attach failure')
      const release = vi.fn(attach(binding))
      releases.push(release)
      return release
    })
    try {
      expect(() => fx.coordinator.attachApns(fx.apnsCoordinator)).toThrow('owned APNs attach failure')
      expect(fx.coordinator.hasApns).toBe(false)
      expect(releases[0]).toHaveBeenCalledTimes(1)
      expect(await fx.coordinator.config(owner, 'web-install')).toMatchObject({ available: true })
      expect(await fx.coordinator.apnsConfig(owner, 'apns-install')).toMatchObject({ available: false })

      failSecond = false
      fx.coordinator.attachApns(fx.apnsCoordinator)
      expect(await fx.coordinator.apnsConfig(owner, 'apns-install')).toMatchObject({ available: true })
      expect(() => fx.coordinator.attachApns(fx.apnsCoordinator)).toThrow()
      expect(releases).toHaveLength(3)
      first()
      expect(releases[1]).toHaveBeenCalledTimes(1)
      expect(releases[2]).not.toHaveBeenCalled()
      fx.coordinator.close()
      expect(releases[2]).toHaveBeenCalledTimes(1)
    } finally { spy.mockRestore() }
  }, WIN_TEST_TIMEOUT_MS)

  it('snapshots APNs capability for logout before its authorization read', async () => {
    const fx = await makeTwoChannelFixture({ deferApns: true })
    const owner = { scopeId: 'scope-late-apns', origin: 'https://late.example.test', deviceId: 'owned' }
    const reading = deferred()
    const release = deferred()
    fx.coordinator.attachOrigin({ ...owner, authorizedDevices: async () => {
      reading.resolve()
      await release.promise
      return [{ id: owner.deviceId, expiresAt: Date.now() + 60_000 }]
    } })
    await fx.apnsRegistry.upsert(owner, {
      installationId: 'apns-install', deviceToken: tokenHex('late-apns'), bundleId: 'io.example.dshmobile',
      environment: 'sandbox', locale: 'en', preferences: ALL_PREFERENCES,
    }, fx.getApnsConfig()!)
    const logout = fx.coordinator.logout(owner)
    try {
      await reading.promise
      fx.coordinator.attachApns(fx.apnsCoordinator)
    } finally {
      release.resolve()
      await logout
    }
    // In production the facade already owns APNs withdrawal for this Web-only invocation.
    expect(fx.apnsRegistry.snapshot().registrations[0]?.enabled).toBe(true)
    await fx.coordinator.logout(owner)
    expect(fx.apnsRegistry.snapshot().registrations[0]?.enabled).toBe(false)
  }, WIN_TEST_TIMEOUT_MS)

  it('coordinator_fans_out_without_web_reset_touching_apns', async () => {
    const fx = await makeTwoChannelFixture()
    expect(fx.coordinator.hasApns).toBe(true)
    const ownerA: PushOwner = { scopeId: 'scope-a', deviceId: 'device-a', origin: 'https://mobile.example.test' }
    let authorized = new Map<string, number>([['device-a', Date.now() + 60_000]])
    const binding: PushGatewayOriginBinding = {
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => [...authorized.entries()].map(([id, expiresAt]) => ({ id, expiresAt })),
    }

    // Attach both lanes and verify idempotent disposal & duplicate rejection.
    const detach = fx.coordinator.attachOrigin(binding)
    expect(() => fx.coordinator.attachOrigin(binding)).toThrow('push_origin_already_attached')

    // Enroll Web Push and APNs on the same device.
    const webCfg = await fx.coordinator.config(ownerA, 'web-install-1')
    await fx.coordinator.enroll(ownerA, {
      installationId: 'web-install-1',
      subscription: { endpoint: 'https://web.push.apple.com/topic/device-a', keys: makeSubscriptionKeys() },
      locale: 'en',
      preferences: ALL_PREFERENCES,
      keyFingerprint: webCfg.keyFingerprint!,
      ownerGeneration: webCfg.ownerGeneration,
      registrationGeneration: webCfg.registrationGeneration,
    })

    const apnsCfg = await fx.coordinator.apnsConfig(ownerA, 'apns-install-1')
    expect(apnsCfg).toEqual({ available: true, configured: true, ownerGeneration: 0 })
    const apnsEnrolled = await fx.coordinator.apnsEnroll(ownerA, {
      installationId: 'apns-install-1',
      deviceToken: tokenHex('ios-device-a'),
      bundleId: 'io.example.dshmobile',
      environment: 'sandbox',
      locale: 'en',
      preferences: ALL_PREFERENCES,
    })
    expect(apnsEnrolled.registration).toMatchObject({ enabled: true, health: 'ready', generation: 1, environment: 'sandbox' })

    // Silent token refresh keeps generation unchanged and returns { registration }.
    const refreshed = await fx.coordinator.apnsRefreshToken(ownerA, {
      installationId: 'apns-install-1',
      deviceToken: tokenHex('ios-device-a-v2'),
      bundleId: 'io.example.dshmobile',
      environment: 'sandbox',
    })
    expect(refreshed.registration.generation).toBe(1)
    expect(refreshed.registration.tokenDigest).toBe(createHash('sha256').update(tokenHex('ios-device-a-v2')).digest('hex'))

    // Preferences mutation honors guard.
    const updatedPrefs = await fx.coordinator.apnsPreferences(
      ownerA,
      'apns-install-1',
      { ...ALL_PREFERENCES, plan: false },
      { ownerGeneration: apnsEnrolled.ownerGeneration, registrationGeneration: refreshed.registration.generation },
    )
    expect(updatedPrefs.preferences.plan).toBe(false)
    expect(updatedPrefs.generation).toBe(2)

    // APNs Test succeeds via coordinator.
    await fx.coordinator.apnsTest(ownerA, 'apns-install-1')
    expect(fx.apnsRequests).toHaveLength(1)
    expect(JSON.parse(fx.apnsRequests[0]!.body).navigate).toBe('/')

    // notifyCustom normalizes ONCE and fans out the same sourceId + expiry to both lanes; counts add (1 + 1 = 2).
    const webAdmitSpy = vi.spyOn(fx.webDelivery, 'admitCustom')
    const apnsAdmitSpy = vi.spyOn(fx.apnsDelivery, 'admitCustom')
    const customResult = await fx.coordinator.notifyCustom({
      sessionId: 'session-shared',
      title: '  Shared\u0000Title  ',
      body: '  Shared\tBody  ',
    })
    expect(customResult.queued).toBe(2)
    expect(webAdmitSpy).toHaveBeenCalledTimes(1)
    expect(apnsAdmitSpy).toHaveBeenCalledTimes(1)
    const webSource = webAdmitSpy.mock.calls[0]![0]
    const apnsSource = apnsAdmitSpy.mock.calls[0]![0]
    expect(apnsSource).toEqual(webSource)
    expect(webSource.expiresAt).toBe(customResult.expiresAt)
    expect(webSource.custom).toEqual({ title: 'Shared Title', body: 'Shared Body' })

    await vi.waitFor(() => expect(fx.webPayloads).toHaveLength(1), WIN_WAIT_OPTIONS)
    await vi.waitFor(() => expect(fx.apnsRequests).toHaveLength(2), WIN_WAIT_OPTIONS)

    // Resolve checks Web Push FIRST, then APNs!
    const webRef = (JSON.parse(fx.webPayloads[0]!.payload) as { notification: { navigate: string } }).notification.navigate.slice('/?mobile-push='.length)
    const apnsRef = (JSON.parse(fx.apnsRequests[1]!.body) as { navigate: string }).navigate.slice('/?mobile-push='.length)
    const apnsResolveSpy = vi.spyOn(fx.apnsDelivery, 'resolve')
    await expect(fx.coordinator.resolve(ownerA, webRef)).resolves.toEqual({ sessionId: 'session-shared', interaction: 'current' })
    expect(apnsResolveSpy).not.toHaveBeenCalled()
    await expect(fx.coordinator.resolve(ownerA, apnsRef)).resolves.toEqual({ sessionId: 'session-shared', interaction: 'current' })
    expect(apnsResolveSpy).toHaveBeenCalledTimes(1)

    // Web Push reset() resets ONLY Web Push — APNs config, state bytes, and live delivery stay completely untouched!
    await vi.waitFor(() => {
      const state = fx.apnsRegistry.snapshot()
      expect(state.receipts.some(row => row.sourceId === apnsSource.sourceId)).toBe(true)
      expect(state.pending.some(row => row.source.sourceId === apnsSource.sourceId)).toBe(false)
    }, WIN_WAIT_OPTIONS)
    const apnsConfigBytesBefore = await readFile(fx.configFile)
    const apnsStateBytesBefore = await readFile(fx.apnsStateFile)
    const webKeyBefore = fx.webRegistry.snapshot().keys!.fingerprint
    await fx.coordinator.reset()
    expect(fx.webRegistry.snapshot().keys!.fingerprint).not.toBe(webKeyBefore)
    expect(await readFile(fx.configFile)).toEqual(apnsConfigBytesBefore)
    expect(await readFile(fx.apnsStateFile)).toEqual(apnsStateBytesBefore)
    expect(fx.apnsRegistry.snapshot().registrations).toHaveLength(1)
    expect(fx.apnsRegistry.snapshot().registrations[0]?.enabled).toBe(true)

    // APNs still resolves and delivers after Web Push reset!
    await expect(fx.coordinator.resolve(ownerA, apnsRef)).resolves.toEqual({ sessionId: 'session-shared', interaction: 'current' })
    const postReset = await fx.coordinator.notifyCustom({ sessionId: 'session-after-reset', title: 'APNs still live', body: 'Works' })
    expect(postReset.queued).toBe(1)
    await vi.waitFor(() => expect(fx.apnsRequests).toHaveLength(3), WIN_WAIT_OPTIONS)

    // Standalone PushDelivery.notifyCustom wrapper keeps working independently.
    await expect(fx.webDelivery.notifyCustom({ sessionId: 'session-standalone', title: 'Standalone', body: 'Web' })).resolves.toMatchObject({ queued: 0 })

    // Idempotent disposer detaches both lanes cleanly.
    const webDetachSpy = vi.spyOn(fx.webDelivery, 'attachOrigin')
    detach()
    detach()
    expect(webDetachSpy).not.toHaveBeenCalled()
    await expect(fx.coordinator.apnsConfig(ownerA, 'apns-install-1')).rejects.toThrow('push_unavailable')

    // Unauthorized device rejected on APNs endpoints just like Web Push.
    fx.coordinator.attachOrigin(binding)
    authorized = new Map()
    await expect(fx.coordinator.apnsConfig(ownerA, 'apns-install-1')).rejects.toThrow('push_unauthorized')
    await expect(fx.coordinator.apnsEnroll(ownerA, {
      installationId: 'apns-install-1',
      deviceToken: tokenHex('unauth'),
      bundleId: 'io.example.dshmobile',
      environment: 'sandbox',
      locale: 'en',
      preferences: ALL_PREFERENCES,
    })).rejects.toThrow('push_unauthorized')
    await expect(fx.coordinator.apnsTest(ownerA, 'apns-install-1')).rejects.toThrow('push_unauthorized')
  }, WIN_LONG_TEST_TIMEOUT_MS)

  it('unwinds only acquired attachment when one channel attachOrigin throws', async () => {
    const fx = await makeTwoChannelFixture()
    const binding: PushGatewayOriginBinding = {
      scopeId: 'scope-unwind',
      origin: 'https://unwind.example.test',
      authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }],
    }

    const webDetached = vi.fn()
    const webAttachSpy = vi.spyOn(fx.webDelivery, 'attachOrigin').mockReturnValueOnce(webDetached)
    const apnsAttachSpy = vi.spyOn(fx.apnsDelivery, 'attachOrigin').mockImplementationOnce(() => {
      throw new Error('apns_attach_boom')
    })

    expect(() => fx.coordinator.attachOrigin(binding)).toThrow('apns_attach_boom')
    expect(webAttachSpy).toHaveBeenCalledTimes(1)
    expect(apnsAttachSpy).toHaveBeenCalledTimes(1)
    expect(webDetached).toHaveBeenCalledTimes(1)

    // Coordinator map was not left dirty, so a subsequent attach succeeds cleanly!
    webAttachSpy.mockRestore()
    apnsAttachSpy.mockRestore()
    const detach = fx.coordinator.attachOrigin(binding)
    await expect(fx.coordinator.apnsConfig({ scopeId: 'scope-unwind', deviceId: 'device-a', origin: 'https://unwind.example.test' }, 'inst-1'))
      .resolves.toMatchObject({ available: true, configured: true })
    detach()
  }, WIN_TEST_TIMEOUT_MS)

  it('isolates one-sided notifyCustom failures without suppressing committed Web Push admission', async () => {
    const fx = await makeTwoChannelFixture()
    const ownerA: PushOwner = { scopeId: 'scope-a', deviceId: 'device-a', origin: 'https://mobile.example.test' }
    fx.coordinator.attachOrigin({
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }],
    })

    const webCfg = await fx.coordinator.config(ownerA, 'web-1')
    await fx.coordinator.enroll(ownerA, {
      installationId: 'web-1',
      subscription: { endpoint: 'https://web.push.apple.com/topic/web-1', keys: makeSubscriptionKeys() },
      locale: 'en',
      preferences: ALL_PREFERENCES,
      keyFingerprint: webCfg.keyFingerprint!,
      ownerGeneration: webCfg.ownerGeneration,
      registrationGeneration: webCfg.registrationGeneration,
    })
    await fx.coordinator.apnsEnroll(ownerA, {
      installationId: 'apns-1',
      deviceToken: tokenHex('apns-1'),
      bundleId: 'io.example.dshmobile',
      environment: 'sandbox',
      locale: 'en',
      preferences: ALL_PREFERENCES,
    })

    // 1. APNs physical write failure latches APNs unusable: Web Push admission still succeeds cleanly!
    const shadow = join(fx.root, 'coord-hard-link.json')
    await link(fx.apnsStateFile, shadow)
    cleanups.push(async () => { await unlink(shadow).catch(() => undefined) })
    await expect(fx.apnsRegistry.disable({ ...ownerA, installationId: 'apns-1' })).rejects.toThrow('apns_admin_unavailable')

    const resultWhenApnsFailed = await fx.coordinator.notifyCustom({ sessionId: 'session-1', title: 'Web survives', body: 'APNs down' })
    expect(resultWhenApnsFailed.queued).toBe(1)
    await vi.waitFor(() => expect(fx.webPayloads).toHaveLength(1), WIN_WAIT_OPTIONS)

    // 2. Transient one-channel session denial on APNs still preserves Web Push admission.
    await unlink(shadow)
    await fx.apnsRegistry.initialize()
    const apnsDeny = vi.spyOn(fx.apnsDelivery, 'admitCustom').mockRejectedValueOnce(new Error('push_session_unavailable'))
    const resultOneSidedDeny = await fx.coordinator.notifyCustom({ sessionId: 'session-2', title: 'Transient', body: 'APNs denied' })
    expect(resultOneSidedDeny.queued).toBe(1)
    apnsDeny.mockRestore()

    // 3. Invalid custom source throws synchronously before touching either lane.
    const webSpy = vi.spyOn(fx.webDelivery, 'admitCustom')
    const apnsSpy = vi.spyOn(fx.apnsDelivery, 'admitCustom')
    await expect(fx.coordinator.notifyCustom({ sessionId: 'session-3', title: '   ', body: 'Empty title' })).rejects.toThrow('push_title_invalid')
    expect(webSpy).not.toHaveBeenCalled()
    expect(apnsSpy).not.toHaveBeenCalled()

    // 4. When BOTH channels fail, notifyCustom rejects with the Web Push error.
    webSpy.mockRejectedValueOnce(new Error('push_session_unavailable'))
    apnsSpy.mockRejectedValueOnce(new Error('apns_admin_unavailable'))
    await expect(fx.coordinator.notifyCustom({ sessionId: 'missing', title: 'Both', body: 'Fail' })).rejects.toThrow('push_session_unavailable')
  }, WIN_TEST_TIMEOUT_MS)

  it('attempts both logout and invalidateDevices cleanups even when one channel throws', async () => {
    const fx = await makeTwoChannelFixture()
    const ownerA: PushOwner = { scopeId: 'scope-a', deviceId: 'device-a', origin: 'https://mobile.example.test' }
    const ownerB: PushOwner = { scopeId: 'scope-a', deviceId: 'device-b', origin: 'https://mobile.example.test' }
    fx.coordinator.attachOrigin({
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => [
        { id: 'device-a', expiresAt: Date.now() + 60_000 },
        { id: 'device-b', expiresAt: Date.now() + 60_000 },
      ],
    })

    for (const o of [ownerA, ownerB]) {
      const webCfg = await fx.coordinator.config(o, `web-${o.deviceId}`)
      await fx.coordinator.enroll(o, {
        installationId: `web-${o.deviceId}`,
        subscription: { endpoint: `https://web.push.apple.com/topic/${o.deviceId}`, keys: makeSubscriptionKeys() },
        locale: 'en',
        preferences: ALL_PREFERENCES,
        keyFingerprint: webCfg.keyFingerprint!,
        ownerGeneration: webCfg.ownerGeneration,
        registrationGeneration: webCfg.registrationGeneration,
      })
      await fx.coordinator.apnsEnroll(o, {
        installationId: `apns-${o.deviceId}`,
        deviceToken: tokenHex(o.deviceId),
        bundleId: 'io.example.dshmobile',
        environment: 'sandbox',
        locale: 'en',
        preferences: ALL_PREFERENCES,
      })
    }

    // Logout: Web Push errors -> APNs still disables ownerA, and logout rejects (fail closed).
    const webDisableOwnerSpy = vi.spyOn(fx.webRegistry, 'disableOwner').mockRejectedValueOnce(new Error('web_logout_failed'))
    await expect(fx.coordinator.logout(ownerA)).rejects.toThrow('web_logout_failed')
    expect(fx.apnsRegistry.snapshot().registrations.find(r => r.deviceId === 'device-a')?.enabled).toBe(false)
    webDisableOwnerSpy.mockRestore()

    // Logout: APNs errors -> Web Push still disables ownerA, and logout rejects (fail closed).
    const apnsDisableOwnerSpy = vi.spyOn(fx.apnsRegistry, 'logout').mockRejectedValueOnce(new Error('apns_logout_failed'))
    await expect(fx.coordinator.logout(ownerA)).rejects.toThrow('apns_logout_failed')
    expect(fx.webRegistry.snapshot().registrations.find(r => r.deviceId === 'device-a')?.enabled).toBe(false)
    apnsDisableOwnerSpy.mockRestore()

    // invalidateDevices: Web Push errors -> APNs still purges device-b, and error propagates.
    const webInvSpy = vi.spyOn(fx.webDelivery, 'invalidateDevices').mockRejectedValueOnce(new Error('web_inv_failed'))
    await expect(fx.coordinator.invalidateDevices('scope-a', ['device-b'])).rejects.toThrow('web_inv_failed')
    expect(fx.apnsRegistry.snapshot().registrations.some(r => r.deviceId === 'device-b')).toBe(false)
    webInvSpy.mockRestore()

    // invalidateDevices: APNs errors -> Web Push still purges device-b, and error propagates.
    const apnsInvSpy = vi.spyOn(fx.apnsDelivery, 'invalidateDevices').mockRejectedValueOnce(new Error('apns_inv_failed'))
    await expect(fx.coordinator.invalidateDevices('scope-a', ['device-b'])).rejects.toThrow('apns_inv_failed')
    expect(fx.webRegistry.snapshot().registrations.some(r => r.deviceId === 'device-b')).toBe(false)
    apnsInvSpy.mockRestore()
  }, WIN_TEST_TIMEOUT_MS)

  it('leaves no APNs state behind when an owner without APNs consent logs out', async () => {
    const fx = await makeTwoChannelFixture()
    const origin = 'https://mobile.example.test'
    fx.coordinator.attachOrigin({
      scopeId: 'scope-a',
      origin,
      authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }],
    })
    await fx.coordinator.logout({ scopeId: 'scope-a', deviceId: 'device-a', origin })
    await expect(stat(fx.apnsStateFile)).rejects.toMatchObject({ code: 'ENOENT' })
  }, WIN_TEST_TIMEOUT_MS)

  it('refuses preference changes for an unconfigured or mismatched APNs registration instead of reporting it ready', async () => {
    const fx = await makeTwoChannelFixture()
    const origin = 'https://mobile.example.test'
    const owner: PushOwner = { scopeId: 'scope-a', deviceId: 'device-a', origin }
    fx.coordinator.attachOrigin({
      scopeId: 'scope-a',
      origin,
      authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }],
    })
    await fx.coordinator.apnsEnroll(owner, {
      installationId: 'apns-a',
      deviceToken: tokenHex('a'),
      bundleId: 'io.example.dshmobile',
      environment: 'sandbox',
      locale: 'en',
      preferences: ALL_PREFERENCES,
    })
    const view = await fx.coordinator.apnsConfig(owner, 'apns-a')
    const guard = { ownerGeneration: view.ownerGeneration, registrationGeneration: view.registration!.generation }
    fx.setApnsConfig(undefined)
    await expect(fx.coordinator.apnsPreferences(owner, 'apns-a', ALL_PREFERENCES, guard)).rejects.toThrow('push_unavailable')
    fx.setApnsConfig(makeApnsConfig({ keyId: 'KEY0000002' }))
    await expect(fx.coordinator.apnsPreferences(owner, 'apns-a', ALL_PREFERENCES, guard)).rejects.toThrow('push_conflict')
    expect((await fx.coordinator.apnsConfig(owner, 'apns-a')).registration).toMatchObject({ enabled: false, health: 'repair-required' })
  }, WIN_TEST_TIMEOUT_MS)

  it('serializes APNs consent mutations through runWithConfiguration and stays backward-compatible without apns', async () => {
    const fx = await makeTwoChannelFixture()
    const ownerA: PushOwner = { scopeId: 'scope-a', deviceId: 'device-a', origin: 'https://mobile.example.test' }
    fx.coordinator.attachOrigin({
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }],
    })

    // Hold a config transition inside runWithConfiguration that clears APNs config;
    // a concurrent apnsEnroll must wait and then observe the cleared config and fail with push_unavailable!
    const inAdmin = deferred<void>()
    const releaseAdmin = deferred<void>()
    const adminTransition = fx.runWithConfiguration(async () => {
      inAdmin.resolve()
      await releaseAdmin.promise
      fx.setApnsConfig(undefined)
    })
    await inAdmin.promise

    const enqueue = vi.spyOn(fx.apnsCoordinator, 'runWithConfiguration')
    const upsert = vi.spyOn(fx.apnsRegistry, 'upsert')
    const enrollPending = fx.coordinator.apnsEnroll(ownerA, {
      installationId: 'apns-1',
      deviceToken: tokenHex('held-enroll'),
      bundleId: 'io.example.dshmobile',
      environment: 'sandbox',
      locale: 'en',
      preferences: ALL_PREFERENCES,
    })
    void enrollPending.catch(() => undefined)
    try {
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1), WIN_WAIT_OPTIONS)
      expect(upsert).not.toHaveBeenCalled()
    } finally {
      releaseAdmin.resolve()
      await Promise.allSettled([adminTransition, enrollPending])
    }
    await adminTransition
    await expect(enrollPending).rejects.toThrow('push_unavailable')
    expect(fx.apnsRegistry.snapshot().registrations).toHaveLength(0)

    // 3-arg Web Push-only coordinator keeps working cleanly.
    const webOnly = new PushGatewayCoordinator(fx.host, fx.webRegistry, fx.webDelivery)
    expect(webOnly.hasApns).toBe(false)
    cleanups.push(async () => webOnly.close())
    webOnly.attachOrigin({
      scopeId: 'scope-web-only',
      origin: 'https://webonly.example.test',
      authorizedDevices: async () => [{ id: 'device-w', expiresAt: Date.now() + 60_000 }],
    })
    const webOwner: PushOwner = { scopeId: 'scope-web-only', deviceId: 'device-w', origin: 'https://webonly.example.test' }
    await expect(webOnly.apnsConfig(webOwner, 'inst-1')).resolves.toEqual({ available: false, configured: false, ownerGeneration: 0 })
    await expect(webOnly.apnsDisable(webOwner, 'inst-1')).rejects.toThrow('push_unavailable')
    await expect(webOnly.notifyCustom({ sessionId: 'session-w', title: 'Web Only', body: 'Still works' })).resolves.toMatchObject({ queued: 0 })
  }, WIN_TEST_TIMEOUT_MS)

  it('handles host unavailability, apnsDisable ifGeneration, resolve Web-error fallback, and one-sided Web failure', async () => {
    let hostAvailable = true
    const host: PushHost = {
      ...hostDouble(),
      get available() { return hostAvailable },
    }
    const fx = await makeTwoChannelFixture({ host })
    const ownerA: PushOwner = { scopeId: 'scope-a', deviceId: 'device-a', origin: 'https://mobile.example.test' }
    fx.coordinator.attachOrigin({
      scopeId: 'scope-a',
      origin: 'https://mobile.example.test',
      authorizedDevices: async () => [{ id: 'device-a', expiresAt: Date.now() + 60_000 }],
    })

    const enrolled = await fx.coordinator.apnsEnroll(ownerA, {
      installationId: 'apns-1',
      deviceToken: tokenHex('host-avail-check'),
      bundleId: 'io.example.dshmobile',
      environment: 'sandbox',
      locale: 'en',
      preferences: ALL_PREFERENCES,
    })

    // One-sided Web Push failure on notifyCustom does not suppress actual APNs admission.
    const webFail = vi.spyOn(fx.webDelivery, 'admitCustom').mockRejectedValueOnce(new Error('web_transient_error'))
    const apnsOnlyCustom = await fx.coordinator.notifyCustom({ sessionId: 'session-apns', title: 'APNs', body: 'Survives web error' })
    expect(apnsOnlyCustom.queued).toBe(1)
    webFail.mockRestore()
    await vi.waitFor(() => expect(fx.apnsRequests).toHaveLength(1), WIN_WAIT_OPTIONS)
    const apnsRef = (JSON.parse(fx.apnsRequests[0]!.body) as { navigate: string }).navigate.slice('/?mobile-push='.length)

    // resolve falls through to APNs even if Web Push resolve throws.
    const webResolveErr = vi.spyOn(fx.webDelivery, 'resolve').mockRejectedValueOnce(new Error('web_resolve_boom'))
    await expect(fx.coordinator.resolve(ownerA, apnsRef)).resolves.toEqual({ sessionId: 'session-apns', interaction: 'current' })
    webResolveErr.mockRestore()

    // Stale ifGeneration on apnsDisable is a no-op; matching generation disables even when host is unavailable.
    hostAvailable = false
    await expect(fx.coordinator.apnsConfig(ownerA, 'apns-1')).resolves.toMatchObject({ available: false, configured: true })
    await expect(fx.coordinator.apnsEnroll(ownerA, {
      installationId: 'apns-1',
      deviceToken: tokenHex('blocked-when-down'),
      bundleId: 'io.example.dshmobile',
      environment: 'sandbox',
      locale: 'en',
      preferences: ALL_PREFERENCES,
    })).rejects.toThrow('push_unavailable')
    await expect(fx.coordinator.apnsRefreshToken(ownerA, {
      installationId: 'apns-1',
      deviceToken: tokenHex('blocked-refresh'),
      bundleId: 'io.example.dshmobile',
      environment: 'sandbox',
    })).rejects.toThrow('push_unavailable')
    await expect(fx.coordinator.apnsTest(ownerA, 'apns-1')).rejects.toThrow('push_unavailable')

    await fx.coordinator.apnsDisable(ownerA, 'apns-1', enrolled.registration.generation + 99)
    expect(fx.apnsRegistry.snapshot().registrations[0]?.enabled).toBe(true)
    await fx.coordinator.apnsDisable(ownerA, 'apns-1', enrolled.registration.generation)
    expect(fx.apnsRegistry.snapshot().registrations[0]?.enabled).toBe(false)
  }, WIN_TEST_TIMEOUT_MS)
})
