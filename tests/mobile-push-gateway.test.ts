import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer, request as requestHttp, type IncomingHttpHeaders, type Server } from 'node:http'
import { connect as connectHttp2, createServer as createHttp2Server, type ServerHttp2Session, type ServerHttp2Stream } from 'node:http2'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AccessError } from '../src/access.js'
import { parseGatewayConfig } from '../src/config.js'
import { MobileAccessGateway } from '../src/gateway.js'
import { PushGatewayCoordinator, type PushGatewayService } from '../src/mobile-push/gateway.js'
import { ApnsConfigStore, type ApnsConfig } from '../src/mobile-push/apns-config.js'
import { ApnsAdminError, type ApnsConfigView, type ApnsEnrollment, type ApnsEnrollmentResult, type ApnsRegistrationView, type ApnsTokenInput } from '../src/mobile-push/apns-contracts.js'
import { ApnsDelivery } from '../src/mobile-push/apns-delivery.js'
import { ApnsRegistry } from '../src/mobile-push/apns-registry.js'
import { ApnsSender } from '../src/mobile-push/apns-sender.js'
import type { PushEnrollment, PushEnrollmentResult, PushHost, PushMutationGuard, PushOwner, PushPreferences, PushRegistration, PushSource, PushTarget } from '../src/mobile-push/contracts.js'
import { PushDelivery } from '../src/mobile-push/delivery.js'
import { PushRegistry } from '../src/mobile-push/registry.js'
import { createVapidKeys, PushSender } from '../src/mobile-push/sender.js'
import { MemoryPushStore } from '../src/mobile-push/store.js'
import { CSRF_HEADER, SESSION_COOKIE } from '../src/http-security.js'
import { MemoryDeviceStore, type DeviceStore } from '../src/storage.js'

interface HttpResult {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly body: string
  readonly rawBody: Buffer
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return (server.address() as { port: number }).port
}

async function request(port: number, path: string, options: {
  method?: string
  headers?: Record<string, string>
  body?: string
  signal?: AbortSignal
} = {}): Promise<HttpResult> {
  return new Promise<HttpResult>((resolve, reject) => {
    const headers = { ...options.headers }
    if (options.body !== undefined) headers['content-length'] ??= String(Buffer.byteLength(options.body))
    const outgoing = requestHttp({
      host: '127.0.0.1', port, path, method: options.method ?? 'GET', headers, agent: false, signal: options.signal,
    }, response => {
      const chunks: Buffer[] = []
      response.on('data', chunk => chunks.push(Buffer.from(chunk)))
      response.once('error', reject)
      response.once('end', () => {
        const rawBody = Buffer.concat(chunks)
        resolve({ status: response.statusCode ?? 0, headers: response.headers, body: rawBody.toString('utf8'), rawBody })
      })
    })
    outgoing.once('error', reject)
    outgoing.end(options.body)
  })
}

function cookies(headers: IncomingHttpHeaders): Map<string, string> {
  const result = new Map<string, string>()
  for (const value of headers['set-cookie'] ?? []) {
    const pair = value.split(';', 1)[0] ?? ''
    const split = pair.indexOf('=')
    if (split > 0) result.set(pair.slice(0, split), pair.slice(split + 1))
  }
  return result
}

async function fixture(
  overrides: Partial<PushGatewayService> = {},
  options: {
    readonly allowedCidrs?: readonly string[]
    readonly pairFromDisallowedAddress?: boolean
    readonly stateFile?: string
    readonly pushService?: PushGatewayService
    readonly omitPushService?: boolean
    readonly deviceStore?: DeviceStore
  } = {},
): Promise<{
  readonly gateway: MobileAccessGateway
  readonly push: PushGatewayService
  readonly paired: { readonly deviceId: string; readonly session: string; readonly csrf: string }
  readonly headers: Record<string, string>
}> {
  const upstream = createServer((_request, response) => { response.writeHead(200); response.end('upstream') })
  const upstreamPort = await listen(upstream)
  cleanups.push(async () => {
    if (!upstream.listening) return
    upstream.closeAllConnections()
    await new Promise<void>(resolve => upstream.close(() => resolve()))
  })
  const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-push-gateway-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const config = parseGatewayConfig({
    listenHost: '127.0.0.1', listenPort: 0,
    upstreamOrigin: `http://127.0.0.1:${upstreamPort}`,
    publicAuthorities: ['127.0.0.1'], allowedCidrs: options.allowedCidrs ?? ['127.0.0.0/8'],
    stateFile: options.stateFile ?? join(directory, 'mobile-access.json'),
    tls: { mode: 'disabled' }, discovery: false,
  })
  const push: PushGatewayService = options.pushService ?? {
    config: vi.fn(async (_owner: PushOwner, installationId: string) => ({
      available: true, publicKey: 'public-key', keyFingerprint: 'fingerprint', installationId,
      ownerGeneration: 3, registrationGeneration: 4, status: 'enabled' as const,
      preferences: { question: true, plan: true, approval: true, response: true, goal: true, failure: true },
    })),
    enroll: vi.fn(async (_owner: PushOwner, _input: PushEnrollment): Promise<PushEnrollmentResult> => { throw new Error('push enrollment unavailable') }),
    preferences: vi.fn(async (_owner: PushOwner, _installationId: string, _value: PushPreferences, _guard: PushMutationGuard): Promise<PushRegistration> => { throw new Error('push preferences unavailable') }),
    disable: vi.fn(async (_owner: PushOwner, _installationId: string, _ifGeneration?: number) => undefined),
    logout: vi.fn(async (_owner: PushOwner) => undefined),
    test: vi.fn(async (_owner: PushOwner, _installationId: string) => undefined),
    resolve: vi.fn(async (_owner: PushOwner, _reference: string): Promise<PushTarget | undefined> => undefined),
    ...overrides,
  }
  type GatewayWithPush = new (...args: unknown[]) => MobileAccessGateway
  const GatewayWithOptionalPush = MobileAccessGateway as unknown as GatewayWithPush
  const gateway = new GatewayWithOptionalPush(
    config, options.deviceStore ?? new MemoryDeviceStore(), undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, options.omitPushService ? undefined : push,
  )
  await gateway.start()
  cleanups.push(() => gateway.close())
  const origin = gateway.address().origin
  const opened = await gateway.access.openPairing()
  let paired: { deviceId: string; session: string; csrf: string }
  if (options.pairFromDisallowedAddress) {
    const result = await gateway.access.pair('192.0.2.1', opened.token, 'Push test device')
    paired = { deviceId: result.deviceId, session: result.sessionToken, csrf: result.csrfToken }
  } else {
    const pairing = await request(gateway.address().port, '/mobile-access/auth/pair', {
      method: 'POST',
      headers: { host: new URL(origin).host, origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ token: opened.token, label: 'Push test device' }),
    })
    expect(pairing.status).toBe(201)
    const pairingBody = JSON.parse(pairing.body) as { deviceId: string; csrfToken: string }
    const issued = cookies(pairing.headers)
    paired = { deviceId: pairingBody.deviceId, session: issued.get(SESSION_COOKIE) ?? '', csrf: pairingBody.csrfToken }
  }
  const headers = {
    host: new URL(origin).host,
    origin,
    'sec-fetch-site': 'same-origin',
    cookie: `${SESSION_COOKIE}=${paired.session}`,
    'content-type': 'application/json',
  }
  return { gateway, push, paired, headers }
}

const installationId = '11111111-1111-4111-8111-111111111111'
const APNS_WIN_WAIT_OPTIONS = process.platform === 'win32' ? { timeout: 30_000 } : undefined
const APNS_REQUEST_WAIT_OPTIONS = APNS_WIN_WAIT_OPTIONS ?? { timeout: 5_000 }
const APNS_WIN_TEST_TIMEOUT_MS = process.platform === 'win32' ? 60_000 : undefined
const APNS_WIN_LONG_TEST_TIMEOUT_MS = process.platform === 'win32' ? 90_000 : undefined
const csrf = (token: string): Record<string, string> => ({ [CSRF_HEADER]: token })
const pushPreferences: PushPreferences = {
  question: true, plan: false, approval: true, response: true, goal: false, failure: true,
}
function validSubscriptionKeys() {
  const jwk = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'jwk' })
  return {
    p256dh: Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]).toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  }
}
const validEnrollment: PushEnrollment = {
  installationId,
  subscription: {
    endpoint: 'https://web.push.apple.com/device-token',
    keys: validSubscriptionKeys(),
  },
  locale: 'en', preferences: pushPreferences, keyFingerprint: 'public-fingerprint',
  ownerGeneration: 3, registrationGeneration: 4,
}
function registration(owner: PushOwner, enrollment: PushEnrollment): PushRegistration {
  return {
    ...owner, installationId: enrollment.installationId, subscription: enrollment.subscription,
    locale: enrollment.locale, preferences: enrollment.preferences, generation: 5,
    keyFingerprint: enrollment.keyFingerprint, enabled: true, health: 'ready',
  }
}

async function consentFixture() {
  const store = new MemoryPushStore()
  const registry = new PushRegistry(store, createVapidKeys)
  await registry.initialize()
  cleanups.push(() => registry.close())
  const host: PushHost = {
    available: true, subscribe: () => () => {}, reconcile: async () => 'eligible', eligible: async () => true,
    sessionExists: async () => false, resolveTarget: async () => undefined, close: async () => {},
  }
  const resolve = vi.fn(async () => [])
  const dial = vi.fn(() => { throw new Error('enrollment must not open a provider connection') })
  const delivery = new PushDelivery({ host, registry, sender: new PushSender({ resolve, request: dial }) })
  const pushService = new PushGatewayCoordinator(host, registry, delivery)
  cleanups.push(async () => { pushService.close(); await delivery.close() })
  const attached = await fixture({}, { pushService })
  const owner = { scopeId: attached.gateway.config.stateFile, deviceId: attached.paired.deviceId, origin: attached.gateway.address().origin }
  const config = await registry.config(owner, installationId)
  const enrollment: PushEnrollment = {
    ...validEnrollment, subscription: { ...validEnrollment.subscription, endpoint: 'https://fcm.googleapis.com/wp/device:token' },
    ownerGeneration: config.ownerGeneration, registrationGeneration: config.registrationGeneration, keyFingerprint: config.keyFingerprint!,
  }
  return { ...attached, owner, enrollment, store, resolve, dial, registry }
}

const apnsBundleId = 'io.example.dshmobile'
const apnsTokenRaw = 'AB'.repeat(32)
const apnsTokenLower = apnsTokenRaw.toLowerCase()
const apnsTokenDigest = createHash('sha256').update(apnsTokenLower, 'utf8').digest('hex')
const apnsTokenNext = 'cd'.repeat(32)
const apnsTokenNextDigest = createHash('sha256').update(apnsTokenNext, 'utf8').digest('hex')
const validApnsTokenInput: ApnsTokenInput = {
  installationId,
  deviceToken: apnsTokenRaw,
  bundleId: apnsBundleId,
  environment: 'sandbox',
}
const validApnsEnrollment: ApnsEnrollment = {
  ...validApnsTokenInput,
  locale: 'zh-CN',
  preferences: pushPreferences,
}

function makeApnsPrivateKeyPem(): string {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  return String(privateKey.export({ type: 'pkcs8', format: 'pem' }))
}

function makeApnsConfig(overrides: Partial<ApnsConfig> = {}): ApnsConfig {
  return {
    version: 1,
    teamId: 'TEAM000001',
    keyId: 'KEY0000001',
    bundleId: apnsBundleId,
    environment: 'auto',
    p8PrivateKey: makeApnsPrivateKeyPem(),
    ...overrides,
  }
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

interface HeldPost {
  readonly sentPrefix: Promise<void>
  readonly release: () => void
  readonly response: Promise<HttpResult>
}

function startHeldPost(port: number, path: string, headers: Record<string, string>, fullBody: string): HeldPost {
  const splitAt = Math.max(1, Math.floor(fullBody.length / 2))
  const prefix = fullBody.slice(0, splitAt)
  const suffix = fullBody.slice(splitAt)
  const requestHeaders = { ...headers, 'content-length': String(Buffer.byteLength(fullBody)) }
  const gate = deferred<void>()
  const sentPrefix = deferred<void>()
  const response = new Promise<HttpResult>((resolve, reject) => {
    const outgoing = requestHttp({
      host: '127.0.0.1', port, path, method: 'POST', headers: requestHeaders, agent: false,
    }, incoming => {
      const chunks: Buffer[] = []
      incoming.on('data', chunk => chunks.push(Buffer.from(chunk)))
      incoming.once('error', reject)
      incoming.once('end', () => {
        const rawBody = Buffer.concat(chunks)
        resolve({ status: incoming.statusCode ?? 0, headers: incoming.headers, body: rawBody.toString('utf8'), rawBody })
      })
    })
    outgoing.once('error', reject)
    outgoing.write(prefix, () => {
      sentPrefix.resolve()
      void gate.promise.then(() => {
        if (!outgoing.destroyed) outgoing.end(suffix)
      })
    })
  })
  return { sentPrefix: sentPrefix.promise, release: () => gate.resolve(), response }
}

async function apnsFixture(options: {
  readonly initialApnsConfig?: ApnsConfig | undefined
  readonly hostAvailable?: boolean
  readonly deviceStore?: DeviceStore
  readonly wrapService?: (coordinator: PushGatewayCoordinator) => PushGatewayService
} = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-apns-gw-'))
  const configFile = join(root, 'apns-config.json')
  const apnsStateFile = join(root, 'apns-registrations.json')
  const configStore = new ApnsConfigStore(configFile)
  let currentConfig: ApnsConfig | undefined = 'initialApnsConfig' in options ? options.initialApnsConfig : makeApnsConfig()
  let epoch = 1
  if (currentConfig) await configStore.save(currentConfig)

  const apnsRegistry = new ApnsRegistry(apnsStateFile)
  await apnsRegistry.initialize()

  const http2Server = createHttp2Server()
  const sessions = new Set<ServerHttp2Session>()
  const apnsRequests: Array<{ path: string; body: string }> = []
  http2Server.on('session', session => {
    sessions.add(session)
    session.on('error', () => undefined)
    session.once('close', () => sessions.delete(session))
  })
  http2Server.on('stream', (stream, headers) => {
    const serverStream = stream as ServerHttp2Stream
    serverStream.on('error', () => undefined)
    serverStream.setEncoding('utf8')
    let body = ''
    serverStream.on('data', chunk => { body += chunk })
    serverStream.on('end', () => {
      apnsRequests.push({ path: String(headers[':path'] ?? ''), body })
      serverStream.respond({ ':status': 200 })
      serverStream.end()
    })
  })
  http2Server.listen(0, '127.0.0.1')
  await once(http2Server, 'listening')
  const address = http2Server.address()
  if (!address || typeof address === 'string') throw new Error('loopback HTTP/2 server did not allocate port')
  const apnsSender = new ApnsSender({ connect: () => connectHttp2(`http://127.0.0.1:${address.port}`) })

  const webStore = new MemoryPushStore()
  const webRegistry = new PushRegistry(webStore, createVapidKeys)
  await webRegistry.initialize()
  const webDelivery = new PushDelivery({
    host: {
      available: options.hostAvailable ?? true, subscribe: () => () => undefined, reconcile: async () => 'eligible',
      eligible: async () => true, sessionExists: async () => true, resolveTarget: async () => undefined, close: async () => undefined,
    },
    registry: webRegistry,
    sender: new PushSender({ resolve: async () => [], request: () => { throw new Error('web push sender unused') } }),
  })

  const sourceListeners = new Set<(source: PushSource) => void>()
  const host: PushHost = {
    available: options.hostAvailable ?? true,
    subscribe(onSource) {
      sourceListeners.add(onSource)
      return () => { sourceListeners.delete(onSource) }
    },
    reconcile: async () => 'eligible',
    eligible: async () => true,
    sessionExists: async () => true,
    resolveTarget: async item => ({ sessionId: item.targetSessionId, interaction: 'current' }),
    close: async () => undefined,
  }
  const apnsDelivery = new ApnsDelivery({
    host, registry: apnsRegistry, sender: apnsSender, config: () => ({ value: currentConfig, epoch }),
  })

  let configQueue: Promise<unknown> = Promise.resolve()
  const runWithConfiguration = <T,>(run: (value: ApnsConfig | undefined) => Promise<T>): Promise<T> => {
    const next = configQueue.then(() => run(currentConfig))
    configQueue = next.then(() => undefined, () => undefined)
    return next
  }

  const coordinator = new PushGatewayCoordinator(host, webRegistry, webDelivery, {
    configStore, registry: apnsRegistry, delivery: apnsDelivery, sender: apnsSender, runWithConfiguration,
  })
  cleanups.push(async () => {
    coordinator.close()
    await webDelivery.close()
    await apnsDelivery.close()
    await apnsSender.close()
    await apnsRegistry.close()
    await webRegistry.close()
    for (const session of sessions) session.destroy()
    await new Promise<void>((resolve, reject) => http2Server.close(error => error ? reject(error) : resolve()))
    await rm(root, { recursive: true, force: true })
  })

  await webDelivery.start()
  await apnsDelivery.start()

  const service = options.wrapService ? options.wrapService(coordinator) : coordinator
  const attached = await fixture({}, {
    pushService: service,
    ...(options.deviceStore === undefined ? {} : { deviceStore: options.deviceStore }),
  })
  return {
    ...attached,
    coordinator,
    webStore,
    apnsRegistry,
    apnsDelivery,
    apnsRequests,
    currentConfig: () => currentConfig,
    setApnsConfig: (next: ApnsConfig | undefined) => { currentConfig = next; epoch += 1; apnsDelivery.configurationChanged() },
    emitSource: (source: PushSource) => { for (const listener of sourceListeners) listener(source) },
  }
}

// Keep the owner lane busy past authorization, at the registry write boundary.
async function holdApnsEnrollment({ gateway, paired, headers, apnsRegistry }: Awaited<ReturnType<typeof apnsFixture>>) {
  const gate = deferred<void>()
  const upsert = apnsRegistry.upsert.bind(apnsRegistry)
  const write = vi.spyOn(apnsRegistry, 'upsert').mockImplementationOnce(async (...args) => {
    await gate.promise
    return upsert(...args)
  })
  const port = gateway.address().port
  const postHeaders = { ...headers, ...csrf(paired.csrf) }
  const enrollment = request(port, '/mobile-access/push/apns/enroll', {
    method: 'POST', headers: postHeaders, body: JSON.stringify(validApnsEnrollment),
  })
  void enrollment.catch(() => undefined)
  cleanups.push(async () => { gate.resolve(); await Promise.allSettled([enrollment]) })
  await vi.waitFor(() => expect(write).toHaveBeenCalledOnce(), APNS_REQUEST_WAIT_OPTIONS)
  const lane = vi.spyOn(gateway as unknown as { runInPushOwnerLane(key: string, kind: string): Promise<unknown> }, 'runInPushOwnerLane')
  return { port, postHeaders, enrollment, gate, lane }
}

async function disconnectPushPost(fx: Awaited<ReturnType<typeof apnsFixture>>, path: string, body: string, duringReauthorization = false) {
  const { gate, enrollment, port, postHeaders, lane } = await holdApnsEnrollment(fx)
  const reauthorize = deferred<void>()
  const controller = new AbortController()
  let disconnected = false
  const { server } = fx.gateway as unknown as { server: Server }
  server.once('request', (_request, response) => {
    response.once('close', () => { disconnected = response.destroyed })
  })
  const pending = request(port, path, { method: 'POST', headers: postHeaders, body, signal: controller.signal })
  void pending.catch(() => undefined)
  try {
    await vi.waitFor(() => expect(lane).toHaveBeenCalledOnce(), APNS_REQUEST_WAIT_OPTIONS)
    if (duringReauthorization) {
      const access = fx.gateway.access
      const read = access.authorizedDevices.bind(access)
      const fresh = vi.spyOn(access, 'authorizedDevices').mockImplementationOnce(async () => {
        await reauthorize.promise
        return read()
      })
      gate.resolve()
      await vi.waitFor(() => expect(fresh).toHaveBeenCalledOnce(), APNS_REQUEST_WAIT_OPTIONS)
    }
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(disconnected).toBe(true), APNS_REQUEST_WAIT_OPTIONS)
  } finally {
    gate.resolve()
    reauthorize.resolve()
    await Promise.allSettled([pending, enrollment, ...lane.mock.results.map(result => result.value)])
  }
  expect((await enrollment).status).toBe(200)
}

describe('authenticated mobile push HTTP protocol', () => {
  it('requires an authenticated session for public config and exposes no private snapshot data', async () => {
    const { gateway, headers } = await fixture()
    const anonymous = await request(gateway.address().port, `/mobile-access/push/config?installationId=${installationId}`, {
      headers: { ...headers, cookie: '' },
    })
    expect(anonymous.status).toBe(401)

    const authenticated = await request(gateway.address().port, `/mobile-access/push/config?installationId=${installationId}`, { headers })
    expect(authenticated.status).toBe(200)
    const config = JSON.parse(authenticated.body) as Record<string, unknown>
    expect(config).toMatchObject({ available: true, installationId, ownerGeneration: 3, registrationGeneration: 4, status: 'enabled' })
    expect(authenticated.body).not.toMatch(/privateKey|ownerGenerationFloor|endpoint|subscription/i)
  })

  it('serves only fixed credential-free push assets before pairing while config remains authenticated', async () => {
    const { gateway, headers } = await fixture()
    const anonymous = { ...headers, cookie: '' }
    const manifest = await request(gateway.address().port, '/mobile-access/push/manifest.webmanifest', { headers: anonymous })
    expect(manifest.status).toBe(200)
    expect(manifest.headers['set-cookie']).toBeUndefined()
    expect(manifest.headers['content-type']).toContain('application/manifest+json')
    const metadata = JSON.parse(manifest.body) as Record<string, unknown>
    expect(metadata).toMatchObject({ id: '/', start_url: '/', scope: '/', display: 'standalone' })
    expect(manifest.body).not.toMatch(/token|credential|mobile-push=|reference/i)
    for (const [path, size] of [
      ['/mobile-access/push/icon-180.png', 180],
      ['/mobile-access/push/icon-192.png', 192],
      ['/mobile-access/push/icon-512.png', 512],
    ] as const) {
      const icon = await request(gateway.address().port, path, { headers: anonymous })
      expect(icon.status).toBe(200)
      expect(icon.headers['set-cookie']).toBeUndefined()
      expect(icon.headers['content-type']).toBe('image/png')
      expect(icon.rawBody.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      expect(icon.rawBody.readUInt32BE(16)).toBe(size)
      expect(icon.rawBody.readUInt32BE(20)).toBe(size)
    }
    const config = await request(gateway.address().port, `/mobile-access/push/config?installationId=${installationId}`, { headers: anonymous })
    expect(config.status).toBe(401)
  })

  it('rejects wrong Host, wrong Origin and missing CSRF before invoking a push mutation', async () => {
    const { gateway, push, paired, headers } = await fixture()
    const path = '/mobile-access/push/disable'
    const body = JSON.stringify({ installationId })
    const wrongHost = await request(gateway.address().port, path, {
      method: 'POST', headers: { ...headers, host: 'attacker.example', ...csrf(paired.csrf) }, body,
    })
    expect(wrongHost.status).toBe(403)
    const wrongOrigin = await request(gateway.address().port, path, {
      method: 'POST', headers: { ...headers, origin: 'https://attacker.example', ...csrf(paired.csrf) }, body,
    })
    expect(wrongOrigin.status).toBe(403)
    const noCsrf = await request(gateway.address().port, path, { method: 'POST', headers, body })
    expect(noCsrf.status).toBe(403)
    expect(push.disable).not.toHaveBeenCalled()
  })

  it('FCM enrollment without same-origin CSRF never changes consent', async () => {
    const { gateway, paired, headers, owner, enrollment, store, resolve, dial } = await consentFixture()
    const port = gateway.address().port
    const path = '/mobile-access/push/subscription'
    const configPath = `/mobile-access/push/config?installationId=${installationId}`
    const body = JSON.stringify(enrollment)
    const before = store.inspect()
    for (const supplied of [headers, { ...headers, ...csrf(paired.csrf), origin: 'https://other.example' }]) {
      const denied = await request(port, path, { method: 'POST', headers: supplied, body })
      expect(denied.status).toBe(403)
      expect(store.inspect()).toEqual(before)
    }
    // The same valid DTO must actually reach the durable registry when the guard passes.
    const accepted = await request(port, path, { method: 'POST', headers: { ...headers, ...csrf(paired.csrf) }, body })
    expect(accepted.status).toBe(200)
    expect(store.inspect().registrations).toMatchObject([{ ...owner, installationId, enabled: true, subscription: enrollment.subscription }])
    const config = await request(port, configPath, { headers })
    expect(config.status).toBe(200)
    const { p256dh, auth } = enrollment.subscription.keys
    const fingerprint = createHash('sha256').update(`["https://fcm.googleapis.com/wp/device:token","${p256dh}","${auth}"]`, 'utf8').digest('hex')
    expect(JSON.parse(config.body)).toMatchObject({ status: 'enabled', subscriptionFingerprint: fingerprint })
    for (const privateValue of [enrollment.subscription.endpoint, p256dh, auth]) expect(config.body).not.toContain(privateValue)

    const pairing = await gateway.access.openPairing()
    const second = await request(port, '/mobile-access/auth/pair', {
      method: 'POST', headers: { ...headers, cookie: '' },
      body: JSON.stringify({ token: pairing.token, label: 'Other device' }),
    })
    expect(second.status).toBe(201)
    const otherSession = cookies(second.headers).get(SESSION_COOKIE)
    expect(otherSession).toBeTruthy()
    const otherConfig = await request(port, configPath, { headers: { ...headers, cookie: `${SESSION_COOKIE}=${otherSession}` } })
    expect(otherConfig.status).toBe(200)
    expect(JSON.parse(otherConfig.body)).toMatchObject({ installationId, status: 'disabled' })
    expect(JSON.parse(otherConfig.body)).not.toHaveProperty('subscriptionFingerprint')
    for (const privateValue of [enrollment.subscription.endpoint, p256dh, auth]) expect(otherConfig.body).not.toContain(privateValue)
    expect(resolve).not.toHaveBeenCalled()
    expect(dial).not.toHaveBeenCalled()
  })

  it('forwards a durable device removal to the push service as a bound method call', async () => {
    // A class-method service reads `this`; a detached copy would throw and only emit a warning,
    // leaving the revoked device's notification references in place.
    const receivers: unknown[] = []
    const invalidateDevices = vi.fn(async function (this: unknown, _scopeId: string, _deviceIds: readonly string[]) {
      receivers.push(this)
    })
    const { gateway, push, paired } = await fixture({ invalidateDevices })
    await gateway.access.revokeDevice(paired.deviceId)
    await vi.waitFor(() => expect(invalidateDevices).toHaveBeenCalledTimes(1))
    expect(invalidateDevices).toHaveBeenCalledWith(gateway.config.stateFile, [paired.deviceId])
    // The receiver is the service instance itself, not a copy of its method.
    expect(receivers).toHaveLength(1)
    expect(receivers[0]).toBe(push)
  })

  it('rejects an unsupported push provider with a sanitized enrollment error', async () => {
    const { gateway, headers, paired, enrollment, store } = await consentFixture()
    const endpoint = 'https://other-push.example/private-token'
    const result = await request(gateway.address().port, '/mobile-access/push/subscription', {
      method: 'POST', headers: { ...headers, ...csrf(paired.csrf) },
      body: JSON.stringify({ ...enrollment, subscription: { ...enrollment.subscription, endpoint } }),
    })
    expect(result.status).toBe(400)
    expect(JSON.parse(result.body)).toEqual({ error: 'push_provider_unsupported' })
    expect(store.inspect().registrations).toEqual([])
  })

  it('enrolling a retired subscription answers 409 push_subscription_retired and config carries the retired fingerprint', async () => {
    const { gateway, paired, headers, owner, enrollment, store, registry, resolve, dial } = await consentFixture()
    const configPath = `/mobile-access/push/config?installationId=${installationId}`
    const send = (body: unknown) => request(gateway.address().port, '/mobile-access/push/subscription', {
      method: 'POST', headers: { ...headers, ...csrf(paired.csrf) }, body: JSON.stringify(body),
    })
    const read = async () => JSON.parse((await request(gateway.address().port, configPath, { headers })).body) as Record<string, unknown>

    expect(await read()).not.toHaveProperty('retiredSubscriptionFingerprints')
    expect((await send(enrollment)).status).toBe(200)
    const enabled = await read()
    expect(enabled).toMatchObject({ status: 'enabled', subscriptionFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u) })
    // The provider retires the subscription (404/410): the record is written and the row removed.
    const registration = store.inspect().registrations.find(row => row.installationId === installationId)!
    await registry.settleRecipient({ ...owner, installationId }, registration.generation, 'gone')
    const retired = await read()
    expect(retired).toMatchObject({ status: 'disabled', retiredSubscriptionFingerprints: [enabled.subscriptionFingerprint] })
    expect(retired).not.toHaveProperty('subscriptionFingerprint')
    for (const privateValue of [enrollment.subscription.endpoint, enrollment.subscription.keys.p256dh, enrollment.subscription.keys.auth]) {
      expect(JSON.stringify(retired)).not.toContain(privateValue)
    }

    // The same subscription is refused again with the named 409 code, before any guard check, and nothing changes.
    const refused = await send(enrollment)
    expect(refused.status).toBe(409)
    expect(JSON.parse(refused.body)).toEqual({ error: 'push_subscription_retired' })
    expect(store.inspect().registrations).toEqual([])
    // A fresh subscription still enrolls under the current guards, which clears the record and the list.
    const fresh = await send({
      ...enrollment, ownerGeneration: retired.ownerGeneration, registrationGeneration: retired.registrationGeneration,
      subscription: { ...enrollment.subscription, endpoint: 'https://fcm.googleapis.com/wp/device:fresh' },
    })
    expect(fresh.status).toBe(200)
    expect(await read()).not.toHaveProperty('retiredSubscriptionFingerprints')
    expect(resolve).not.toHaveBeenCalled()
    expect(dial).not.toHaveBeenCalled()
  })

  it('rejects request-supplied owner, scope, origin and unknown fields rather than accepting an ownership override', async () => {
    const { gateway, push, paired, headers } = await fixture()
    const response = await request(gateway.address().port, '/mobile-access/push/disable', {
      method: 'POST', headers: { ...headers, ...csrf(paired.csrf) },
      body: JSON.stringify({ installationId, deviceId: 'attacker-device', scopeId: 'attacker-scope', origin: 'https://attacker.example' }),
    })
    expect(response.status).toBe(400)
    expect(push.disable).not.toHaveBeenCalled()
  })

  it('bounds actual HTTP bodies and requires JSON content type on mutation routes', async () => {
    const { gateway, push, paired, headers } = await fixture()
    const route = '/mobile-access/push/preferences'
    const missingContentType = await request(gateway.address().port, route, {
      method: 'POST', headers: { ...headers, 'content-type': 'text/plain', ...csrf(paired.csrf) }, body: '{}',
    })
    expect(missingContentType.status).toBe(415)
    const malformed = await request(gateway.address().port, route, {
      method: 'POST', headers: { ...headers, ...csrf(paired.csrf) }, body: '{broken',
    })
    expect(malformed.status).toBe(400)
    const oversized = await request(gateway.address().port, route, {
      method: 'POST', headers: { ...headers, ...csrf(paired.csrf) }, body: JSON.stringify({ padding: 'x'.repeat(16 * 1024) }),
    })
    expect(oversized.status).toBe(413)
    expect(push.preferences).not.toHaveBeenCalled()
  })

  it('persists push disable before logout cookies are cleared', async () => {
    const disableError = new Error('private store path /private/push.json failed')
    const { gateway, push, paired, headers } = await fixture({ logout: vi.fn(async () => { throw disableError }) })
    const response = await request(gateway.address().port, '/mobile-access/auth/logout', {
      method: 'POST', headers: { ...headers, ...csrf(paired.csrf) }, body: '{}',
    })
    expect(push.logout).toHaveBeenCalledTimes(1)
    expect(response.status).toBe(500)
    expect(response.headers['set-cookie']).toBeUndefined()
    expect(response.body).not.toContain(disableError.message)
  })

  it('dispatches an enrollment under the authenticated owner and preserves owned-write versus idempotent results', async () => {
    const enroll = vi.fn(async (owner: PushOwner, input: PushEnrollment) => ({
      registration: registration(owner, input),
      ...(enroll.mock.calls.length === 1 ? { mutationGeneration: 5 } : {}),
    }))
    const { gateway, paired, headers } = await fixture({ enroll })
    const path = '/mobile-access/push/subscription'
    const sendEnrollment = () => request(gateway.address().port, path, {
      method: 'POST', headers: { ...headers, ...csrf(paired.csrf), 'x-forwarded-host': 'attacker.example' },
      body: JSON.stringify(validEnrollment),
    })

    const first = await sendEnrollment()
    expect([200, 201]).toContain(first.status)
    expect(JSON.parse(first.body)).toMatchObject({ mutationGeneration: 5, registration: { installationId, enabled: true } })
    const owner = enroll.mock.calls[0]?.[0]
    expect(owner).toMatchObject({ deviceId: paired.deviceId, origin: gateway.address().origin })
    expect(owner?.scopeId).toBe(gateway.config.stateFile)

    const repeated = await sendEnrollment()
    expect([200, 201]).toContain(repeated.status)
    expect(JSON.parse(repeated.body)).toMatchObject({ registration: { installationId, enabled: true } })
    expect(JSON.parse(repeated.body)).not.toHaveProperty('mutationGeneration')
    expect(enroll).toHaveBeenCalledTimes(2)
  })

  it('keeps enrollment failures generic and does not leak endpoint ownership details', async () => {
    const endpointConflict = new Error('subscription endpoint is already owned by device secret-device-id')
    const enroll = vi.fn(async () => { throw endpointConflict })
    const { gateway, paired, headers } = await fixture({ enroll })
    const response = await request(gateway.address().port, '/mobile-access/push/subscription', {
      method: 'POST', headers: { ...headers, ...csrf(paired.csrf) }, body: JSON.stringify(validEnrollment),
    })
    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(response.status).toBeLessThan(600)
    expect(enroll).toHaveBeenCalledTimes(1)
    expect(response.body).not.toContain(endpointConflict.message)
    expect(response.body).not.toContain('secret-device-id')
  })

  it('applies preferences with the submitted generation guard and rejects replay without changing the body', async () => {
    const stale = new Error('stale push mutation generation')
    const preferences = vi.fn(async (_owner: PushOwner, _installationId: string, _value: PushPreferences, _guard: PushMutationGuard): Promise<PushRegistration> => { throw stale })
    const { gateway, paired, headers } = await fixture({ preferences })
    const body = { installationId, preferences: pushPreferences, ownerGeneration: 3, registrationGeneration: 4 }
    const response = await request(gateway.address().port, '/mobile-access/push/preferences', {
      method: 'POST', headers: { ...headers, ...csrf(paired.csrf) }, body: JSON.stringify(body),
    })
    expect(response.status).toBe(409)
    expect(response.body).not.toContain(stale.message)
    expect(preferences).toHaveBeenCalledTimes(1)
    expect(preferences.mock.calls[0]?.[1]).toBe(installationId)
    expect(preferences.mock.calls[0]?.[2]).toEqual(pushPreferences)
    expect(preferences.mock.calls[0]?.[3]).toEqual({ ownerGeneration: 3, registrationGeneration: 4 })
  })

  it('makes explicit disable unconditional, and only forwards a generation for conditional cleanup', async () => {
    const disable = vi.fn(async (_owner: PushOwner, _installationId: string, _ifGeneration?: number) => undefined)
    const { gateway, paired, headers } = await fixture({ disable })
    const send = (body: Record<string, unknown>) => request(gateway.address().port, '/mobile-access/push/disable', {
      method: 'POST', headers: { ...headers, ...csrf(paired.csrf) }, body: JSON.stringify(body),
    })
    const explicit = await send({ installationId })
    expect(explicit.status).toBe(200)
    expect(disable.mock.calls[0]).toEqual([expect.objectContaining({ deviceId: paired.deviceId }), installationId, undefined])

    const cleanup = await send({ installationId, ifGeneration: 12 })
    expect(cleanup.status).toBe(200)
    expect(disable.mock.calls[1]?.[1]).toBe(installationId)
    expect(disable.mock.calls[1]?.[2]).toBe(12)
    expect(disable).toHaveBeenCalledTimes(2)
  })

  it('waits for the provider-accepted test send and throttles overlapping attempts per installation', async () => {
    let release!: () => void
    const accepted = new Promise<void>(resolve => { release = resolve })
    const testPush = vi.fn(async () => accepted)
    const { gateway, paired, headers } = await fixture({ test: testPush })
    const send = () => request(gateway.address().port, '/mobile-access/push/test', {
      method: 'POST', headers: { ...headers, ...csrf(paired.csrf) }, body: JSON.stringify({ installationId }),
    })
    const first = send()
    await vi.waitFor(() => expect(testPush).toHaveBeenCalledTimes(1), { timeout: 250 })
    const second = await send()
    expect(second.status).toBe(429)
    let completed = false
    void first.then(() => { completed = true })
    await Promise.resolve()
    expect(completed).toBe(false)
    release()
    expect((await first).status).toBe(200)
    expect(testPush).toHaveBeenCalledTimes(1)
  })

  it('returns a neutral missing result for a reference not owned by the authenticated device', async () => {
    const resolve = vi.fn(async (_owner: PushOwner, _reference: string) => undefined)
    const { gateway, paired, headers } = await fixture({ resolve })
    const secondWindow = await gateway.access.openPairing()
    const secondPair = await request(gateway.address().port, '/mobile-access/auth/pair', {
      method: 'POST', headers: { ...headers, cookie: '', 'content-type': 'application/json' },
      body: JSON.stringify({ token: secondWindow.token, label: 'Other device' }),
    })
    expect(secondPair.status).toBe(201)
    const anotherDevice = cookies(secondPair.headers).get(SESSION_COOKIE)
    const denied = await request(gateway.address().port, '/mobile-access/push/resolve', {
      method: 'POST',
      headers: { ...headers, cookie: `${SESSION_COOKIE}=${anotherDevice}`, ...csrf(JSON.parse(secondPair.body).csrfToken as string) },
      body: JSON.stringify({ reference: 'opaque-reference-secret' }),
    })
    const missing = await request(gateway.address().port, '/mobile-access/push/resolve', {
      method: 'POST', headers: { ...headers, ...csrf(paired.csrf) },
      body: JSON.stringify({ reference: 'opaque-reference-secret' }),
    })
    expect(denied.status).toBe(404)
    expect(missing.status).toBe(404)
    expect(denied.body).not.toContain('opaque-reference-secret')
    expect(denied.body).not.toContain(paired.deviceId)
    expect(JSON.parse(denied.body)).toEqual(JSON.parse(missing.body))
    expect(resolve).toHaveBeenCalledTimes(2)
    expect(resolve.mock.calls[0]?.[0].deviceId).not.toBe(paired.deviceId)
  })

  it('rejects push HTTP requests from a disallowed source CIDR even with a valid session', async () => {
    const { gateway, paired, headers } = await fixture({}, {
      allowedCidrs: ['192.0.2.0/24'], pairFromDisallowedAddress: true,
    })
    const response = await request(gateway.address().port, `/mobile-access/push/config?installationId=${installationId}`, { headers })
    expect(response.status).toBe(403)
    expect(response.body).not.toContain(paired.deviceId)
  })

  it('scopes opaque references to the exact canonical origin when authorization scope is shared', async () => {
    let originWithReference: string | undefined
    const resolve = vi.fn(async (owner: PushOwner, _reference: string) => owner.origin === originWithReference
      ? { sessionId: 'owned-session', interaction: 'current' as const }
      : undefined)
    const first = await fixture({ resolve })
    originWithReference = first.gateway.address().origin
    const firstResult = await request(first.gateway.address().port, '/mobile-access/push/resolve', {
      method: 'POST', headers: { ...first.headers, ...csrf(first.paired.csrf) },
      body: JSON.stringify({ reference: 'same-opaque-reference' }),
    })
    expect(firstResult.status).toBe(200)
    expect(firstResult.body).toContain('owned-session')

    const second = await fixture({ resolve }, { stateFile: first.gateway.config.stateFile })
    expect(second.gateway.address().origin).not.toBe(first.gateway.address().origin)
    const secondResult = await request(second.gateway.address().port, '/mobile-access/push/resolve', {
      method: 'POST', headers: { ...second.headers, ...csrf(second.paired.csrf) },
      body: JSON.stringify({ reference: 'same-opaque-reference' }),
    })
    expect(secondResult.status).toBe(404)
    expect(secondResult.body).not.toContain('owned-session')
    expect(secondResult.body).not.toContain('same-opaque-reference')
    expect(JSON.parse(secondResult.body)).toEqual({ error: 'not_found' })
    expect(resolve.mock.calls[0]?.[0].scopeId).toBe(resolve.mock.calls[1]?.[0].scopeId)
    expect(resolve.mock.calls[0]?.[0].origin).not.toBe(resolve.mock.calls[1]?.[0].origin)
  })

  it('apns_phone_routes_require_current_session_origin_and_csrf', async () => {
    const spies = {
      apnsConfig: vi.fn(async (): Promise<ApnsConfigView> => ({ available: true, configured: true, ownerGeneration: 0 })),
      apnsEnroll: vi.fn(async (): Promise<ApnsEnrollmentResult> => ({
        ownerGeneration: 0,
        registration: { generation: 1, preferences: pushPreferences, enabled: true, health: 'ready', tokenDigest: apnsTokenDigest, environment: 'sandbox' },
      })),
      apnsRefreshToken: vi.fn(async (): Promise<{ registration: ApnsRegistrationView }> => ({
        registration: { generation: 1, preferences: pushPreferences, enabled: true, health: 'ready', tokenDigest: apnsTokenNextDigest, environment: 'sandbox' },
      })),
      apnsPreferences: vi.fn(async (): Promise<ApnsRegistrationView> => ({
        generation: 2, preferences: pushPreferences, enabled: true, health: 'ready', tokenDigest: apnsTokenNextDigest, environment: 'sandbox',
      })),
      apnsDisable: vi.fn(async () => undefined),
      apnsTest: vi.fn(async () => undefined),
    }
    const { gateway, paired, headers } = await fixture(spies)
    const port = gateway.address().port
    const postRoutes: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ['/mobile-access/push/apns/enroll', validApnsEnrollment as unknown as Record<string, unknown>],
      ['/mobile-access/push/apns/token', validApnsTokenInput as unknown as Record<string, unknown>],
      ['/mobile-access/push/apns/preferences', { installationId, preferences: pushPreferences, guard: { ownerGeneration: 0, registrationGeneration: 1 } }],
      ['/mobile-access/push/apns/disable', { installationId }],
      ['/mobile-access/push/apns/test', { installationId }],
    ]
    const configPath = `/mobile-access/push/apns/config?installationId=${installationId}`

    // Missing session cookie and bearer-only auth (cookie-only existing owner) never reach the service.
    expect((await request(port, configPath, { headers: { ...headers, cookie: '' } })).status).toBe(401)
    expect((await request(port, configPath, {
      headers: { ...headers, cookie: '', authorization: `Bearer ${paired.session}` },
    })).status).toBe(401)
    // Wrong Origin on GET config, wrong HTTP verbs, missing/repeated/extra installationId.
    expect((await request(port, configPath, { headers: { ...headers, origin: 'https://attacker.example' } })).status).toBe(403)
    for (const verb of ['POST', 'HEAD', 'DELETE']) {
      const res = await request(port, configPath, {
        method: verb,
        headers: { ...headers, ...(verb === 'HEAD' ? {} : csrf(paired.csrf)) },
        ...(verb === 'HEAD' ? {} : { body: '{}' }),
      })
      expect(res.status).toBe(405)
    }
    for (const badConfigPath of [
      '/mobile-access/push/apns/config',
      `/mobile-access/push/apns/config?installationId=${installationId}&installationId=${installationId}`,
      `/mobile-access/push/apns/config?installationId=${installationId}&installationId=22222222-2222-4222-8222-222222222222`,
      `/mobile-access/push/apns/config?installationId=${installationId}&scopeId=attacker`,
      '/mobile-access/push/apns/config?installationId=not-a-uuid',
    ]) {
      expect((await request(port, badConfigPath, { headers })).status).toBe(400)
    }
    expect((await request(port, '/mobile-access/push/apns/unknown', { headers })).status).toBe(404)

    // Every POST route enforces cookie session, exact Origin, Host, CSRF, verb, no query string, bounded JSON, and exact keys.
    for (const [route, payload] of postRoutes) {
      const body = JSON.stringify(payload)
      expect((await request(port, route, { method: 'POST', headers: { ...headers, cookie: '', ...csrf(paired.csrf) }, body })).status).toBe(401)
      expect((await request(port, route, {
        method: 'POST', headers: { ...headers, cookie: '', authorization: `Bearer ${paired.session}`, ...csrf(paired.csrf) }, body,
      })).status).toBe(401)
      expect((await request(port, route, { method: 'POST', headers, body })).status).toBe(403)
      expect((await request(port, route, { method: 'POST', headers: { ...headers, ...csrf('wrong-csrf') }, body })).status).toBe(403)
      expect((await request(port, route, { method: 'POST', headers: { ...headers, origin: 'https://attacker.example', ...csrf(paired.csrf) }, body })).status).toBe(403)
      const headersWithoutOrigin = { ...headers, ...csrf(paired.csrf) }
      delete (headersWithoutOrigin as Record<string, string | undefined>).origin
      expect((await request(port, route, { method: 'POST', headers: headersWithoutOrigin, body })).status).toBe(403)
      expect((await request(port, route, { method: 'POST', headers: { ...headers, host: 'attacker.example', ...csrf(paired.csrf) }, body })).status).toBe(403)
      expect((await request(port, route, { method: 'GET', headers })).status).toBe(405)
      expect((await request(port, route, { method: 'PUT', headers: { ...headers, ...csrf(paired.csrf) }, body })).status).toBe(405)
      expect((await request(port, `${route}?installationId=${installationId}`, { method: 'POST', headers: { ...headers, ...csrf(paired.csrf) }, body })).status).toBe(400)
      expect((await request(port, route, { method: 'POST', headers: { ...headers, 'content-type': 'text/plain', ...csrf(paired.csrf) }, body })).status).toBe(415)
      expect((await request(port, route, { method: 'POST', headers: { ...headers, ...csrf(paired.csrf) }, body: '{broken' })).status).toBe(400)
      expect((await request(port, route, { method: 'POST', headers: { ...headers, ...csrf(paired.csrf) }, body: JSON.stringify({ ...payload, deviceId: 'attacker', scopeId: 'attacker', origin: 'https://attacker.example' }) })).status).toBe(400)
    }
    // Oversized body, extra nested keys, invalid token/environment/locale/ifGeneration.
    expect((await request(port, '/mobile-access/push/apns/enroll', {
      method: 'POST', headers: { ...headers, ...csrf(paired.csrf) },
      body: JSON.stringify({ ...validApnsEnrollment, padding: 'x'.repeat(16 * 1024) }),
    })).status).toBe(413)
    for (const [route, badPayload] of [
      ['/mobile-access/push/apns/enroll', { ...validApnsEnrollment, preferences: { ...pushPreferences, extra: true } }],
      ['/mobile-access/push/apns/enroll', { ...validApnsEnrollment, environment: 'auto' }],
      ['/mobile-access/push/apns/enroll', { ...validApnsEnrollment, deviceToken: 'not-hex' }],
      ['/mobile-access/push/apns/enroll', { ...validApnsEnrollment, bundleId: '../bad' }],
      ['/mobile-access/push/apns/enroll', { ...validApnsEnrollment, locale: 'zh' }],
      ['/mobile-access/push/apns/token', { ...validApnsTokenInput, locale: 'en' }],
      ['/mobile-access/push/apns/preferences', { installationId, preferences: pushPreferences, guard: { ownerGeneration: 0, registrationGeneration: 1, extra: 2 } }],
      ['/mobile-access/push/apns/preferences', { installationId, preferences: { ...pushPreferences, extra: true }, guard: { ownerGeneration: 0, registrationGeneration: 1 } }],
      ['/mobile-access/push/apns/disable', { installationId, ifGeneration: 0 }],
      ['/mobile-access/push/apns/disable', { installationId, ifGeneration: null }],
      ['/mobile-access/push/apns/disable', { installationId, ifOwnerGeneration: 0 }],
      ['/mobile-access/push/apns/disable', { installationId, ifGeneration: 1, ifOwnerGeneration: -1 }],
      ['/mobile-access/push/apns/disable', { installationId, ifGeneration: 1, ifOwnerGeneration: null }],
    ] as const) {
      expect((await request(port, route, {
        method: 'POST', headers: { ...headers, ...csrf(paired.csrf) }, body: JSON.stringify(badPayload),
      })).status).toBe(400)
    }
    for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled()
  })

  it('rejects stale APNs Repair on the wire without withdrawing the source or weakening explicit Disable', async () => {
    const fx = await apnsFixture()
    const port = fx.gateway.address().port
    const post = (route: string, body: unknown) => request(port, `/mobile-access/push/apns/${route}`, {
      method: 'POST', headers: { ...fx.headers, ...csrf(fx.paired.csrf) }, body: JSON.stringify(body),
    })
    const enrolled = await post('enroll', validApnsEnrollment)
    expect(enrolled.status).toBe(200)
    const { registration, ownerGeneration } = JSON.parse(enrolled.body) as ApnsEnrollmentResult
    const guarded = { installationId, ifGeneration: registration.generation, ifOwnerGeneration: ownerGeneration }
    await fx.apnsRegistry.invalidateDevices('unrelated', ['other'])
    const stale = await post('disable', guarded)
    expect(stale.status).toBe(409)
    expect(JSON.parse(stale.body)).toEqual({ error: 'push_conflict' })
    expect(fx.apnsRegistry.snapshot().registrations[0]?.enabled).toBe(true)
    const config = await request(port, `/mobile-access/push/apns/config?installationId=${installationId}`, { headers: fx.headers })
    expect((await post('disable', { ...guarded, ifOwnerGeneration: JSON.parse(config.body).ownerGeneration })).status).toBe(200)
    expect(fx.apnsRegistry.snapshot().registrations[0]?.enabled).toBe(false)
    expect((await post('disable', { installationId })).status).toBe(200)
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('enforces exact APNs mismatch/not-enrolled/conflict codes, digest-only DTOs, no key echo, and real tap resolution', async () => {
    const fx = await apnsFixture({ initialApnsConfig: makeApnsConfig({ environment: 'production' }) })
    const port = fx.gateway.address().port
    const post = (route: string, body: unknown, extraHeaders: Record<string, string> = {}) => request(port, `/mobile-access/push/apns/${route}`, {
      method: 'POST',
      headers: { ...fx.headers, ...csrf(fx.paired.csrf), 'x-forwarded-host': 'spoofed.example', ...extraHeaders },
      body: JSON.stringify(body),
    })
    const getConfig = () => request(port, `/mobile-access/push/apns/config?installationId=${installationId}`, { headers: fx.headers })
    const secretPem = fx.currentConfig()!.p8PrivateKey

    // Initial config before enrollment.
    const initialCfg = await getConfig()
    expect(initialCfg.status).toBe(200)
    expect(JSON.parse(initialCfg.body)).toEqual({ available: true, configured: true, ownerGeneration: 0 })
    expect(initialCfg.body).not.toContain(secretPem)

    // Refresh before enrollment returns exact 404 apns_not_enrolled.
    const missingRefresh = await post('token', { ...validApnsTokenInput, environment: 'production' })
    expect(missingRefresh.status).toBe(404)
    expect(JSON.parse(missingRefresh.body)).toEqual({ error: 'apns_not_enrolled' })

    // Bundle mismatch returns exact 400 apns_bundle_mismatch.
    const bundleMismatch = await post('enroll', { ...validApnsEnrollment, bundleId: 'io.other.app', environment: 'production' })
    expect(bundleMismatch.status).toBe(400)
    expect(JSON.parse(bundleMismatch.body)).toEqual({ error: 'apns_bundle_mismatch' })

    // Environment mismatch returns exact 400 apns_environment_mismatch.
    const envMismatch = await post('enroll', { ...validApnsEnrollment, environment: 'sandbox' })
    expect(envMismatch.status).toBe(400)
    expect(JSON.parse(envMismatch.body)).toEqual({ error: 'apns_environment_mismatch' })

    // Successful enroll normalizes uppercase token, returns digest-only registration, and echoes no token or private key.
    const enrolled = await post('enroll', { ...validApnsEnrollment, environment: 'production' })
    expect(enrolled.status).toBe(200)
    const enrolledBody = JSON.parse(enrolled.body) as ApnsEnrollmentResult
    expect(enrolledBody).toEqual({
      ownerGeneration: 0,
      registration: {
        generation: 1,
        preferences: pushPreferences,
        enabled: true,
        health: 'ready',
        tokenDigest: apnsTokenDigest,
        environment: 'production',
      },
    })
    for (const secret of [apnsTokenRaw, apnsTokenLower, secretPem, 'TEAM000001', 'KEY0000001', fx.paired.deviceId]) {
      expect(enrolled.body).not.toContain(secret)
    }

    // Refresh token updates digest in-place without bumping generation and returns digest-only view.
    const refreshed = await post('token', { ...validApnsTokenInput, deviceToken: apnsTokenNext.toUpperCase(), environment: 'production' })
    expect(refreshed.status).toBe(200)
    expect(JSON.parse(refreshed.body)).toEqual({
      registration: {
        generation: 1,
        preferences: pushPreferences,
        enabled: true,
        health: 'ready',
        tokenDigest: apnsTokenNextDigest,
        environment: 'production',
      },
    })
    expect(refreshed.body).not.toContain(apnsTokenNext)
    expect(refreshed.body).not.toContain(secretPem)

    // Preferences update honors exact nested guard and returns digest-only view; stale replay returns 409.
    const nextPreferences: PushPreferences = { ...pushPreferences, plan: true, goal: true }
    const updated = await post('preferences', {
      installationId,
      preferences: nextPreferences,
      guard: { ownerGeneration: 0, registrationGeneration: 1 },
    })
    expect(updated.status).toBe(200)
    expect(JSON.parse(updated.body)).toEqual({
      generation: 2,
      preferences: nextPreferences,
      enabled: true,
      health: 'ready',
      tokenDigest: apnsTokenNextDigest,
      environment: 'production',
    })
    expect(updated.body).not.toContain(apnsTokenNext)
    const stale = await post('preferences', {
      installationId,
      preferences: pushPreferences,
      guard: { ownerGeneration: 0, registrationGeneration: 1 },
    })
    expect(stale.status).toBe(409)
    expect(JSON.parse(stale.body)).toEqual({ error: 'push_conflict' })

    // GET config exposes only digest-only registration.
    const loaded = await getConfig()
    expect(loaded.status).toBe(200)
    expect(JSON.parse(loaded.body)).toEqual({
      available: true,
      configured: true,
      ownerGeneration: 0,
      registration: {
        generation: 2,
        preferences: nextPreferences,
        enabled: true,
        health: 'ready',
        tokenDigest: apnsTokenNextDigest,
        environment: 'production',
      },
    })
    expect(loaded.body).not.toContain(apnsTokenNext)
    expect(loaded.body).not.toContain(secretPem)

    // Test push succeeds via local HTTP/2 server.
    const tested = await post('test', { installationId })
    expect(tested.status).toBe(200)
    expect(JSON.parse(tested.body)).toEqual({ accepted: true })
    expect(fx.apnsRequests).toHaveLength(1)
    const testedPayload = JSON.parse(fx.apnsRequests[0]!.body) as {
      aps: { alert: Record<string, unknown>; 'thread-id': string }
      navigate: string
      recipient?: string
    }
    expect(Object.keys(testedPayload).sort()).toEqual(['aps', 'navigate', 'recipient'])
    expect(testedPayload.aps['thread-id']).toBe('test')
    expect(testedPayload.navigate).toBe('/')
    expect(testedPayload.recipient).toBe(installationId)
    expect('recipient' in testedPayload.aps).toBe(false)
    expect('recipient' in testedPayload.aps.alert).toBe(false)

    // Real host notification emits an APNs tap reference resolved through existing /mobile-access/push/resolve.
    const now = Date.now()
    fx.emitSource({
      sourceId: 'src-apns-tap-1',
      sessionId: 'sess-apns-1',
      targetSessionId: 'sess-apns-1',
      category: 'question',
      createdAt: now,
      expiresAt: now + 60_000,
      lifetime: 'live',
    })
    await vi.waitFor(() => expect(fx.apnsRequests).toHaveLength(2), APNS_REQUEST_WAIT_OPTIONS)
    const delivered = JSON.parse(fx.apnsRequests[1]!.body) as {
      aps: { alert: Record<string, unknown>; 'thread-id': string }
      navigate: string
      recipient?: string
    }
    expect(Object.keys(delivered).sort()).toEqual(['aps', 'navigate', 'recipient'])
    expect(delivered.recipient).toBe(installationId)
    expect('recipient' in delivered.aps).toBe(false)
    expect('recipient' in delivered.aps.alert).toBe(false)
    const match = /^\/\?mobile-push=([A-Za-z0-9_-]+)$/u.exec(delivered.navigate)
    expect(match?.[1]).toBeTruthy()
    const resolved = await request(port, '/mobile-access/push/resolve', {
      method: 'POST', headers: { ...fx.headers, ...csrf(fx.paired.csrf) },
      body: JSON.stringify({ reference: match![1] }),
    })
    expect(resolved.status).toBe(200)
    expect(JSON.parse(resolved.body)).toEqual({ sessionId: 'sess-apns-1', interaction: 'current' })

    // Custom notification over the same HTTP-enrolled registration emits the exact recipient and resolves via /mobile-access/push/resolve.
    const customQueued = await fx.coordinator.notifyCustom({
      sessionId: 'sess-apns-custom',
      title: 'Custom gateway alert',
      body: 'Recipient bound via HTTP enroll',
    })
    expect(customQueued.queued).toBe(1)
    await vi.waitFor(() => expect(fx.apnsRequests).toHaveLength(3), APNS_REQUEST_WAIT_OPTIONS)
    const customDelivered = JSON.parse(fx.apnsRequests[2]!.body) as {
      aps: { alert: { title: string; body: string }; 'thread-id': string }
      navigate: string
      recipient?: string
    }
    expect(Object.keys(customDelivered).sort()).toEqual(['aps', 'navigate', 'recipient'])
    expect(customDelivered.aps.alert).toEqual({ title: 'Custom gateway alert', body: 'Recipient bound via HTTP enroll' })
    expect(customDelivered.recipient).toBe(installationId)
    expect('recipient' in customDelivered.aps).toBe(false)
    expect('recipient' in customDelivered.aps.alert).toBe(false)
    const customMatch = /^\/\?mobile-push=([A-Za-z0-9_-]+)$/u.exec(customDelivered.navigate)
    expect(customMatch?.[1]).toBeTruthy()
    const customResolved = await request(port, '/mobile-access/push/resolve', {
      method: 'POST', headers: { ...fx.headers, ...csrf(fx.paired.csrf) },
      body: JSON.stringify({ reference: customMatch![1] }),
    })
    expect(customResolved.status).toBe(200)
    expect(JSON.parse(customResolved.body)).toEqual({ sessionId: 'sess-apns-custom', interaction: 'current' })

    // Conditional disable with stale generation keeps row enabled; unconditional disable disables it.
    const staleDisable = await post('disable', { installationId, ifGeneration: 1 })
    expect(staleDisable.status).toBe(200)
    expect(JSON.parse(staleDisable.body)).toEqual({ disabled: true })
    expect(JSON.parse((await getConfig()).body).registration.enabled).toBe(true)

    const explicitDisable = await post('disable', { installationId })
    expect(explicitDisable.status).toBe(200)
    expect(JSON.parse(explicitDisable.body)).toEqual({ disabled: true })
    expect(JSON.parse((await getConfig()).body).registration.enabled).toBe(false)

    // Refresh token on disabled registration returns 409 push_conflict.
    const disabledRefresh = await post('token', { ...validApnsTokenInput, environment: 'production' })
    expect(disabledRefresh.status).toBe(409)
    expect(JSON.parse(disabledRefresh.body)).toEqual({ error: 'push_conflict' })

    // Auto environment accepts both sandbox and production enrollments, and refresh enforces matching bundle/env.
    fx.setApnsConfig(makeApnsConfig({ environment: 'auto' }))
    const sandboxId = '22222222-2222-4222-8222-222222222222'
    const prodId = '33333333-3333-4333-8333-333333333333'
    expect((await post('enroll', { ...validApnsEnrollment, installationId: sandboxId, environment: 'sandbox' })).status).toBe(200)
    expect((await post('enroll', { ...validApnsEnrollment, installationId: prodId, environment: 'production' })).status).toBe(200)
    const refreshBundleMismatch = await post('token', { ...validApnsTokenInput, installationId: sandboxId, bundleId: 'io.other.app', environment: 'sandbox' })
    expect(refreshBundleMismatch.status).toBe(400)
    expect(JSON.parse(refreshBundleMismatch.body)).toEqual({ error: 'apns_bundle_mismatch' })
    const refreshEnvMismatch = await post('token', { ...validApnsTokenInput, installationId: sandboxId, environment: 'production' })
    expect(refreshEnvMismatch.status).toBe(400)
    expect(JSON.parse(refreshEnvMismatch.body)).toEqual({ error: 'apns_environment_mismatch' })
  }, APNS_WIN_LONG_TEST_TIMEOUT_MS)

  it('binds HTTP-enrolled uppercase UUID recipients as lowercase on loopback APNs test, normal, and custom captures', async () => {
    const fx = await apnsFixture({ initialApnsConfig: makeApnsConfig({ environment: 'auto' }) })
    const port = fx.gateway.address().port
    const upperInstallationId = 'A1B2C3D4-E5F6-4789-ABCD-EF0123456789'
    const expectedRecipient = upperInstallationId.toLowerCase()
    const post = (route: string, body: unknown) => request(port, `/mobile-access/push/apns/${route}`, {
      method: 'POST',
      headers: { ...fx.headers, ...csrf(fx.paired.csrf) },
      body: JSON.stringify(body),
    })

    const enrolled = await post('enroll', {
      ...validApnsEnrollment,
      installationId: upperInstallationId,
      environment: 'sandbox',
    })
    expect(enrolled.status).toBe(200)

    const tested = await post('test', { installationId: upperInstallationId })
    expect(tested.status).toBe(200)
    expect(fx.apnsRequests).toHaveLength(1)

    const now = Date.now()
    fx.emitSource({
      sourceId: 'src-apns-upper-1',
      sessionId: 'sess-apns-upper',
      targetSessionId: 'sess-apns-upper',
      category: 'question',
      createdAt: now,
      expiresAt: now + 60_000,
      lifetime: 'live',
    })
    await vi.waitFor(() => expect(fx.apnsRequests).toHaveLength(2), APNS_REQUEST_WAIT_OPTIONS)

    const custom = await fx.coordinator.notifyCustom({
      sessionId: 'sess-apns-upper-custom',
      title: 'Upper UUID custom',
      body: 'Normalized on wire',
    })
    expect(custom.queued).toBe(1)
    await vi.waitFor(() => expect(fx.apnsRequests).toHaveLength(3), APNS_REQUEST_WAIT_OPTIONS)

    for (const [index, req] of fx.apnsRequests.entries()) {
      const payload = JSON.parse(req.body) as {
        aps: { alert: Record<string, unknown>; 'thread-id': string }
        navigate: string
        recipient?: string
      }
      expect(Object.keys(payload).sort()).toEqual(['aps', 'navigate', 'recipient'])
      expect(payload.recipient).toBe(expectedRecipient)
      expect('recipient' in payload.aps).toBe(false)
      expect('recipient' in payload.aps.alert).toBe(false)
      if (index === 0) expect(payload.navigate).toBe('/')
      else expect(payload.navigate).toMatch(/^\/\?mobile-push=[A-Za-z0-9_-]+$/u)
      for (const forbidden of [apnsTokenRaw, apnsTokenLower, fx.paired.deviceId, fx.gateway.address().host, 'sess-apns-upper']) {
        expect(req.body).not.toContain(forbidden)
      }
    }
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('projects digest-only APNs DTOs, maps unavailable/unexpected errors safely, and enforces fresh device authorization', async () => {
    // 1. No push service: GET config returns unavailable defaults and POSTs return 503.
    const noService = await fixture({}, { omitPushService: true })
    const noSvcCfg = await request(noService.gateway.address().port, `/mobile-access/push/apns/config?installationId=${installationId}`, {
      headers: noService.headers,
    })
    expect(noSvcCfg.status).toBe(200)
    expect(JSON.parse(noSvcCfg.body)).toEqual({ available: false, configured: false, ownerGeneration: 0 })
    for (const [route, payload] of [
      ['enroll', validApnsEnrollment],
      ['token', validApnsTokenInput],
      ['preferences', { installationId, preferences: pushPreferences, guard: { ownerGeneration: 0, registrationGeneration: 1 } }],
      ['disable', { installationId }],
      ['test', { installationId }],
    ] as const) {
      const res = await request(noService.gateway.address().port, `/mobile-access/push/apns/${route}`, {
        method: 'POST', headers: { ...noService.headers, ...csrf(noService.paired.csrf) }, body: JSON.stringify(payload),
      })
      expect(res.status).toBe(503)
      expect(JSON.parse(res.body)).toEqual({ error: 'push_unavailable' })
    }

    // 1b. Web-Push-only service (optional APNs methods omitted): APNs config reports unavailable, Web Push remains healthy.
    const webOnly = await fixture()
    const webOnlyApnsCfg = await request(webOnly.gateway.address().port, `/mobile-access/push/apns/config?installationId=${installationId}`, {
      headers: webOnly.headers,
    })
    expect(webOnlyApnsCfg.status).toBe(200)
    expect(JSON.parse(webOnlyApnsCfg.body)).toEqual({ available: false, configured: false, ownerGeneration: 0 })
    const webOnlyWebCfg = await request(webOnly.gateway.address().port, `/mobile-access/push/config?installationId=${installationId}`, {
      headers: webOnly.headers,
    })
    expect(webOnlyWebCfg.status).toBe(200)
    expect(JSON.parse(webOnlyWebCfg.body)).toMatchObject({ available: true, status: 'enabled' })
    const webOnlyEnroll = await request(webOnly.gateway.address().port, '/mobile-access/push/apns/enroll', {
      method: 'POST', headers: { ...webOnly.headers, ...csrf(webOnly.paired.csrf) }, body: JSON.stringify(validApnsEnrollment),
    })
    expect(webOnlyEnroll.status).toBe(503)
    expect(JSON.parse(webOnlyEnroll.body)).toEqual({ error: 'push_unavailable' })

    // 1c. Unconfigured APNs coordinator: GET config reports configured: false; mutations return 503.
    const unconfigured = await apnsFixture({ initialApnsConfig: undefined })
    const unconfiguredCfg = await request(unconfigured.gateway.address().port, `/mobile-access/push/apns/config?installationId=${installationId}`, {
      headers: unconfigured.headers,
    })
    expect(unconfiguredCfg.status).toBe(200)
    expect(JSON.parse(unconfiguredCfg.body)).toEqual({ available: true, configured: false, ownerGeneration: 0 })
    const unconfiguredEnroll = await request(unconfigured.gateway.address().port, '/mobile-access/push/apns/enroll', {
      method: 'POST', headers: { ...unconfigured.headers, ...csrf(unconfigured.paired.csrf) }, body: JSON.stringify(validApnsEnrollment),
    })
    expect(unconfiguredEnroll.status).toBe(503)
    expect(JSON.parse(unconfiguredEnroll.body)).toEqual({ error: 'push_unavailable' })

    // 1d. Disallowed CIDR blocks APNs config and mutations without reaching the service.
    const apnsConfigSpy = vi.fn(async (): Promise<ApnsConfigView> => ({ available: true, configured: true, ownerGeneration: 0 }))
    const apnsEnrollSpy = vi.fn(async (): Promise<ApnsEnrollmentResult> => { throw new Error('must not be called') })
    const disallowed = await fixture({ apnsConfig: apnsConfigSpy, apnsEnroll: apnsEnrollSpy }, {
      allowedCidrs: ['192.0.2.0/24'], pairFromDisallowedAddress: true,
    })
    expect((await request(disallowed.gateway.address().port, `/mobile-access/push/apns/config?installationId=${installationId}`, {
      headers: disallowed.headers,
    })).status).toBe(403)
    expect((await request(disallowed.gateway.address().port, '/mobile-access/push/apns/enroll', {
      method: 'POST', headers: { ...disallowed.headers, ...csrf(disallowed.paired.csrf) }, body: JSON.stringify(validApnsEnrollment),
    })).status).toBe(403)
    expect(apnsConfigSpy).not.toHaveBeenCalled()
    expect(apnsEnrollSpy).not.toHaveBeenCalled()

    // 2. Service leaking extra secret fields is stripped at the gateway DTO boundary; errors are sanitized.
    const leakyRegistration = {
      generation: 3, preferences: { ...pushPreferences, leakedPref: 'secret' }, enabled: true, health: 'ready' as const,
      tokenDigest: apnsTokenDigest, environment: 'sandbox' as const,
      deviceToken: apnsTokenLower, p8PrivateKey: '-----BEGIN PRIVATE KEY-----SECRET', configFingerprint: 'f'.repeat(64),
      scopeId: '/private/state.json', deviceId: 'secret-device', origin: 'https://secret.example',
    }
    const deviceStore = new MemoryDeviceStore()
    const leaky = await fixture({
      apnsConfig: vi.fn(async () => ({ available: true, configured: true, ownerGeneration: 1, registration: leakyRegistration, p8PrivateKey: 'secret-top' } as unknown as ApnsConfigView)),
      apnsEnroll: vi.fn(async () => ({ ownerGeneration: 1, registration: leakyRegistration, secret: 'nope' } as unknown as ApnsEnrollmentResult)),
      apnsRefreshToken: vi.fn(async () => { throw new ApnsAdminError('apns_admin_unavailable') }),
      apnsPreferences: vi.fn(async () => { throw new Error('unexpected sqlite /private/key.p8 failure') }),
      apnsTest: vi.fn(async () => { throw new Error('push_test_rate_limited') }),
    }, { deviceStore })
    const leakyPort = leaky.gateway.address().port
    const cleanCfg = await request(leakyPort, `/mobile-access/push/apns/config?installationId=${installationId}`, { headers: leaky.headers })
    expect(cleanCfg.status).toBe(200)
    expect(JSON.parse(cleanCfg.body)).toEqual({
      available: true, configured: true, ownerGeneration: 1,
      registration: { generation: 3, preferences: pushPreferences, enabled: true, health: 'ready', tokenDigest: apnsTokenDigest, environment: 'sandbox' },
    })
    expect(cleanCfg.body).not.toMatch(/deviceToken|BEGIN PRIVATE KEY|configFingerprint|secret-top|leakedPref|scopeId/u)

    const cleanEnroll = await request(leakyPort, '/mobile-access/push/apns/enroll', {
      method: 'POST', headers: { ...leaky.headers, ...csrf(leaky.paired.csrf) }, body: JSON.stringify(validApnsEnrollment),
    })
    expect(cleanEnroll.status).toBe(200)
    expect(cleanEnroll.body).not.toMatch(/deviceToken|BEGIN PRIVATE KEY|configFingerprint|secret/u)

    const unavailable = await request(leakyPort, '/mobile-access/push/apns/token', {
      method: 'POST', headers: { ...leaky.headers, ...csrf(leaky.paired.csrf) }, body: JSON.stringify(validApnsTokenInput),
    })
    expect(unavailable.status).toBe(503)
    expect(JSON.parse(unavailable.body)).toEqual({ error: 'push_unavailable' })

    const unexpected = await request(leakyPort, '/mobile-access/push/apns/preferences', {
      method: 'POST', headers: { ...leaky.headers, ...csrf(leaky.paired.csrf) },
      body: JSON.stringify({ installationId, preferences: pushPreferences, guard: { ownerGeneration: 1, registrationGeneration: 3 } }),
    })
    expect(unexpected.status).toBe(500)
    expect(JSON.parse(unexpected.body)).toEqual({ error: 'internal_error' })
    expect(unexpected.body).not.toContain('key.p8')

    const rateLimited = await request(leakyPort, '/mobile-access/push/apns/test', {
      method: 'POST', headers: { ...leaky.headers, ...csrf(leaky.paired.csrf) }, body: JSON.stringify({ installationId }),
    })
    expect(rateLimited.status).toBe(429)
    expect(JSON.parse(rateLimited.body)).toEqual({ error: 'rate_limited' })

    // 3. Fresh durable device authorization check: removing device directly from DeviceStore rejects even with live in-memory session.
    await deviceStore.save({ version: 2, devices: [] })
    const revokedCfg = await request(leakyPort, `/mobile-access/push/apns/config?installationId=${installationId}`, { headers: leaky.headers })
    expect(revokedCfg.status).toBe(401)
    const revokedEnroll = await request(leakyPort, '/mobile-access/push/apns/enroll', {
      method: 'POST', headers: { ...leaky.headers, ...csrf(leaky.paired.csrf) }, body: JSON.stringify(validApnsEnrollment),
    })
    expect(revokedEnroll.status).toBe(401)
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('withholds a delayed APNs config response after short-session logout even when the pairing survives', async () => {
    const release = deferred<void>()
    const apnsConfig = vi.fn(async (): Promise<ApnsConfigView> => {
      await release.promise
      return { available: true, configured: true, ownerGeneration: 7 }
    })
    const { gateway, paired, headers } = await fixture({ apnsConfig })
    const port = gateway.address().port
    const read = request(port, `/mobile-access/push/apns/config?installationId=${installationId}`, { headers })
    void read.catch(() => undefined)
    try {
      await vi.waitFor(() => expect(apnsConfig).toHaveBeenCalledTimes(1), APNS_WIN_WAIT_OPTIONS)
      const logout = await request(port, '/mobile-access/auth/logout', {
        method: 'POST', headers: { ...headers, ...csrf(paired.csrf) }, body: '{}',
        signal: AbortSignal.timeout(APNS_WIN_WAIT_OPTIONS?.timeout ?? 2_000),
      })
      expect(logout.status).toBe(200)
      expect((await gateway.access.authorizedDevices()).some(device => device.id === paired.deviceId)).toBe(true)
    } finally {
      release.resolve()
      await Promise.allSettled([read])
    }
    const response = await read
    expect(response.status).toBe(401)
    expect(JSON.parse(response.body)).toEqual({ error: 'authentication_failed' })
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('coalesces overlapping APNs Test requests separately from Web Push Test requests', async () => {
    const testId = 'AF111111-1111-4111-8111-111111111111'
    const webGate = deferred<void>()
    const apnsGate = deferred<void>()
    cleanups.push(async () => { webGate.resolve(); apnsGate.resolve() })
    const webTest = vi.fn(async () => webGate.promise)
    const apnsTest = vi.fn(async (_owner: PushOwner, _id: string): Promise<void> => {}).mockImplementationOnce(() => apnsGate.promise)
    const { gateway, paired, headers } = await fixture({ test: webTest, apnsTest })
    const port = gateway.address().port
    const sendWeb = () => request(port, '/mobile-access/push/test', {
      method: 'POST', headers: { ...headers, ...csrf(paired.csrf) }, body: JSON.stringify({ installationId: testId }),
    })
    const sendApns = (id = testId) => request(port, '/mobile-access/push/apns/test', {
      method: 'POST', headers: { ...headers, ...csrf(paired.csrf) }, body: JSON.stringify({ installationId: id }),
    })

    // Web Push Test in flight does NOT block APNs Test for the same installationId.
    const firstWeb = sendWeb()
    void firstWeb.catch(() => undefined)
    await vi.waitFor(() => expect(webTest).toHaveBeenCalledTimes(1))
    const firstApns = sendApns()
    void firstApns.catch(() => undefined)
    await vi.waitFor(() => expect(apnsTest).toHaveBeenCalledTimes(1))
    expect(apnsTest.mock.calls[0]?.[1]).toBe(testId)

    // Overlapping APNs Test on the same installationId IS throttled with 429.
    const overlappingApns = await sendApns()
    expect(overlappingApns.status).toBe(429)
    expect(JSON.parse(overlappingApns.body)).toEqual({ error: 'rate_limited' })
    expect((await sendApns(testId.toLowerCase())).status).toBe(429)
    expect(apnsTest).toHaveBeenCalledTimes(1)

    // Release Web Push first; APNs still in flight does NOT block a subsequent Web Push Test.
    webGate.resolve()
    expect((await firstWeb).status).toBe(200)
    const secondWeb = await sendWeb()
    expect(secondWeb.status).toBe(200)
    expect(webTest).toHaveBeenCalledTimes(2)

    // Release APNs Test; next APNs Test can proceed.
    apnsGate.resolve()
    expect((await firstApns).status).toBe(200)
    const secondApns = await sendApns()
    expect(secondApns.status).toBe(200)
    expect(apnsTest).toHaveBeenCalledTimes(2)
  })

  it('prevents a held APNs enroll from recreating consent after explicit short-session logout (hold-before-admission)', async () => {
    let enrollCalls = 0
    let preferencesCalls = 0
    const fx = await apnsFixture({
      wrapService: coordinator => ({
        attachOrigin: binding => coordinator.attachOrigin(binding),
        invalidateDevices: (scopeId, ids) => coordinator.invalidateDevices(scopeId, ids),
        config: (owner, id) => coordinator.config(owner, id),
        enroll: (owner, input) => coordinator.enroll(owner, input),
        preferences: (owner, id, value, guard) => coordinator.preferences(owner, id, value, guard),
        disable: (owner, id, ifGeneration) => coordinator.disable(owner, id, ifGeneration),
        logout: owner => coordinator.logout(owner),
        test: (owner, id) => coordinator.test(owner, id),
        resolve: (owner, ref) => coordinator.resolve(owner, ref),
        apnsConfig: (owner, id) => coordinator.apnsConfig(owner, id),
        apnsEnroll: (owner, input) => { enrollCalls += 1; return coordinator.apnsEnroll(owner, input) },
        apnsRefreshToken: (owner, input) => coordinator.apnsRefreshToken(owner, input),
        apnsPreferences: (owner, id, value, guard) => { preferencesCalls += 1; return coordinator.apnsPreferences(owner, id, value, guard) },
        apnsDisable: (owner, id, ifGeneration) => coordinator.apnsDisable(owner, id, ifGeneration),
        apnsTest: (owner, id) => coordinator.apnsTest(owner, id),
      }),
    })
    const port = fx.gateway.address().port
    const csrfSpy = vi.spyOn(fx.gateway.access, 'assertCsrf')

    // Start enroll and hold its HTTP body AFTER outer session + CSRF authorization already succeeded.
    const heldEnroll = startHeldPost(
      port, '/mobile-access/push/apns/enroll',
      { ...fx.headers, ...csrf(fx.paired.csrf) },
      JSON.stringify(validApnsEnrollment),
    )
    void heldEnroll.response.catch(() => undefined)
    cleanups.push(async () => { heldEnroll.release(); await heldEnroll.response.catch(() => undefined) })
    await heldEnroll.sentPrefix
    await vi.waitFor(() => expect(csrfSpy).toHaveBeenCalledTimes(1), APNS_WIN_WAIT_OPTIONS)

    // Complete explicit short-session logout while persistent device pairing remains active.
    const logout = await request(port, '/mobile-access/auth/logout', {
      method: 'POST', headers: { ...fx.headers, ...csrf(fx.paired.csrf) }, body: '{}',
    })
    expect(logout.status).toBe(200)
    expect(JSON.parse(logout.body)).toEqual({ loggedOut: true })
    // Persistent device authorization is still intact; only the short session was ended.
    expect((await fx.gateway.access.authorizedDevices()).some(device => device.id === fx.paired.deviceId)).toBe(true)

    // Release the blocked enroll; inside-lane session+CSRF reauthorization must reject it.
    heldEnroll.release()
    const enrollResponse = await heldEnroll.response
    expect(enrollResponse.status).toBe(401)
    expect(JSON.parse(enrollResponse.body)).toEqual({ error: 'authentication_failed' })
    expect(enrollCalls).toBe(0)
    expect(fx.apnsRegistry.snapshot().registrations.filter(row => row.enabled)).toEqual([])

    // Emitting a live notification source must produce zero APNs deliveries.
    const now = Date.now()
    fx.emitSource({
      sourceId: 'src-after-logout-1', sessionId: 'sess-1', targetSessionId: 'sess-1',
      category: 'question', createdAt: now, expiresAt: now + 60_000, lifetime: 'live',
    })
    expect((await fx.apnsDelivery.notifyCustom({ sessionId: 'sess-1', title: 'Check', body: 'No recipient' })).queued).toBe(0)
    expect(fx.apnsRequests).toHaveLength(0)

    // Re-verify inside-lane CSRF rejection (not only session expiry) blocks dispatch on a fresh session.
    const freshWindow = await fx.gateway.access.openPairing()
    const freshPair = await request(port, '/mobile-access/auth/pair', {
      method: 'POST', headers: { ...fx.headers, cookie: '' },
      body: JSON.stringify({ token: freshWindow.token, label: 'Fresh phone' }),
    })
    expect(freshPair.status).toBe(201)
    const freshCsrf = (JSON.parse(freshPair.body) as { csrfToken: string }).csrfToken
    const freshSession = cookies(freshPair.headers).get(SESSION_COOKIE) ?? ''
    const freshHeaders = { ...fx.headers, cookie: `${SESSION_COOKIE}=${freshSession}`, ...csrf(freshCsrf) }
    csrfSpy.mockRestore()
    const originalAssertCsrf = fx.gateway.access.assertCsrf.bind(fx.gateway.access)
    let csrfAttempt = 0
    const innerCsrfSpy = vi.spyOn(fx.gateway.access, 'assertCsrf').mockImplementation((auth, token) => {
      csrfAttempt += 1
      if (csrfAttempt === 2) throw new AccessError(403, 'forbidden')
      originalAssertCsrf(auth, token)
    })
    const heldPrefs = startHeldPost(
      port, '/mobile-access/push/apns/preferences',
      freshHeaders,
      JSON.stringify({ installationId, preferences: pushPreferences, guard: { ownerGeneration: 0, registrationGeneration: 1 } }),
    )
    void heldPrefs.response.catch(() => undefined)
    cleanups.push(async () => { heldPrefs.release(); await heldPrefs.response.catch(() => undefined) })
    await heldPrefs.sentPrefix
    await vi.waitFor(() => expect(csrfAttempt).toBe(1), APNS_WIN_WAIT_OPTIONS)
    heldPrefs.release()
    const prefsResponse = await heldPrefs.response
    expect(prefsResponse.status).toBe(403)
    expect(JSON.parse(prefsResponse.body)).toEqual({ error: 'forbidden' })
    expect(preferencesCalls).toBe(0)
    // Restore real assertCsrf and confirm a held preferences write released after logout is rejected 401 without dispatch.
    innerCsrfSpy.mockRestore()
    const csrfSpyFresh = vi.spyOn(fx.gateway.access, 'assertCsrf')
    const heldPrefsLogout = startHeldPost(
      port, '/mobile-access/push/apns/preferences',
      freshHeaders,
      JSON.stringify({ installationId, preferences: pushPreferences, guard: { ownerGeneration: 0, registrationGeneration: 1 } }),
    )
    void heldPrefsLogout.response.catch(() => undefined)
    cleanups.push(async () => { heldPrefsLogout.release(); await heldPrefsLogout.response.catch(() => undefined) })
    await heldPrefsLogout.sentPrefix
    await vi.waitFor(() => expect(csrfSpyFresh).toHaveBeenCalledTimes(1), APNS_WIN_WAIT_OPTIONS)
    expect((await request(port, '/mobile-access/auth/logout', { method: 'POST', headers: freshHeaders, body: '{}' })).status).toBe(200)
    heldPrefsLogout.release()
    expect((await heldPrefsLogout.response).status).toBe(401)
    expect(preferencesCalls).toBe(0)
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it.each(['queued', 'reauthorizing'])('does not enable APNs after the caller disconnects while %s', async phase => {
    const fx = await apnsFixture()
    const path = '/mobile-access/push/apns/enroll'
    const secondId = '22222222-2222-4222-8222-222222222222'
    const body = JSON.stringify({ ...validApnsEnrollment, installationId: secondId, deviceToken: apnsTokenNext })
    await disconnectPushPost(fx, path, body, phase === 'reauthorizing')
    expect(fx.apnsRegistry.snapshot().registrations).toMatchObject([{ installationId, enabled: true }])

    const retry = await request(fx.gateway.address().port, path, {
      method: 'POST', headers: { ...fx.headers, ...csrf(fx.paired.csrf) }, body,
    })
    expect(retry.status).toBe(200)
    expect(fx.apnsRegistry.snapshot().registrations).toContainEqual(expect.objectContaining({ installationId: secondId, enabled: true }))
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it.each(['queued', 'reauthorizing'])('does not enable Web Push after the caller disconnects while %s', async phase => {
    const fx = await apnsFixture()
    const { gateway, headers, paired, coordinator, webStore } = fx
    const port = gateway.address().port
    const config = await request(port, `/mobile-access/push/config?installationId=${installationId}`, { headers })
    expect(config.status).toBe(200)
    const { ownerGeneration, registrationGeneration, keyFingerprint } = JSON.parse(config.body) as PushEnrollment
    const body = JSON.stringify({ ...validEnrollment, ownerGeneration, registrationGeneration, keyFingerprint })
    const path = '/mobile-access/push/subscription'
    const enroll = vi.spyOn(coordinator, 'enroll')
    await disconnectPushPost(fx, path, body, phase === 'reauthorizing')
    expect(webStore.inspect().registrations).toEqual([])
    expect(enroll).not.toHaveBeenCalled()

    const retry = await request(port, path, { method: 'POST', headers: { ...headers, ...csrf(paired.csrf) }, body })
    expect(retry.status).toBe(200)
    expect(webStore.inspect().registrations).toMatchObject([{ enabled: true }])
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('still withdraws consent and ends the session for a disconnected queued logout', async () => {
    const fx = await apnsFixture()
    await disconnectPushPost(fx, '/mobile-access/auth/logout', '{}')
    expect(fx.apnsRegistry.snapshot().registrations).toMatchObject([{ enabled: false }])
    const read = await request(fx.gateway.address().port, `/mobile-access/push/config?installationId=${installationId}`, { headers: fx.headers })
    expect(read.status).toBe(401)
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it.each(['disable', 'preferences'])('drains an admitted Web Push %s write on close without waiting for Test', async route => {
    const { gateway, paired, headers, enrollment, store, push } = await consentFixture()
    const port = gateway.address().port
    const post = (path: string, body: unknown) => request(port, `/mobile-access/push/${path}`, {
      method: 'POST', headers: { ...headers, ...csrf(paired.csrf) }, body: JSON.stringify(body),
    })
    expect((await post('subscription', enrollment)).status).toBe(200)
    const initial = store.inspect().registrations[0]!
    const gate = deferred<void>()
    const save = store.save.bind(store)
    const write = vi.spyOn(store, 'save').mockImplementationOnce(async snapshot => {
      await gate.promise
      await save(snapshot)
    })
    const testGate = deferred<void>()
    const test = vi.spyOn(push, 'test').mockImplementationOnce(() => testGate.promise)
    const preferences = { ...pushPreferences, question: false }
    const mutation = post(route, route === 'disable' ? { installationId } : {
      installationId, preferences, ownerGeneration: enrollment.ownerGeneration, registrationGeneration: initial.generation,
    })
    const requests = Promise.allSettled([mutation, post('test', { installationId })])
    try {
      await vi.waitFor(() => {
        expect(write).toHaveBeenCalledOnce()
        expect(test).toHaveBeenCalledOnce()
      }, APNS_REQUEST_WAIT_OPTIONS)
      const { server } = gateway as unknown as { server: Server }
      const stopped = once(server, 'close')
      const atClose = gateway.close().then(() => store.inspect().registrations[0])
      void atClose.catch(() => undefined)
      await stopped
      expect((await requests).map(result => result.status)).toEqual(['rejected', 'rejected'])
      expect(store.inspect().registrations[0]).toEqual(initial)
      gate.resolve()
      expect(await atClose).toMatchObject(route === 'disable' ? { enabled: false } : { preferences })
    } finally {
      gate.resolve()
      testGate.resolve()
      await Promise.allSettled([requests, write.mock.results[0]?.value, test.mock.results[0]?.value])
    }
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('drains an authorized push write on close, rejects queued work and does not wait for Test sends', async () => {
    const fx = await apnsFixture()
    const { gate, enrollment, port, postHeaders, lane } = await holdApnsEnrollment(fx)
    const disable = vi.spyOn(fx.coordinator, 'apnsDisable')
    const testGate = deferred<void>()
    const test = vi.spyOn(fx.coordinator, 'apnsTest').mockImplementationOnce(() => testGate.promise)
    const post = (route: string) => request(port, `/mobile-access/push/apns/${route}`, {
      method: 'POST', headers: postHeaders, body: JSON.stringify({ installationId }),
    })
    const requests = Promise.allSettled([enrollment, post('disable'), post('test')])
    try {
      await vi.waitFor(() => {
        expect(lane).toHaveBeenCalledOnce()
        expect(test).toHaveBeenCalledOnce()
      }, APNS_REQUEST_WAIT_OPTIONS)
      const { server } = fx.gateway as unknown as { server: Server }
      const stopped = once(server, 'close')
      const atClose = fx.gateway.close().then(() => fx.apnsRegistry.snapshot().registrations)
      void atClose.catch(() => undefined)
      await stopped
      expect((await requests).map(result => result.status)).toEqual(['rejected', 'rejected', 'rejected'])
      expect(fx.apnsRegistry.snapshot().registrations).toEqual([])
      gate.resolve()
      expect(await atClose).toMatchObject([{ enabled: true }])
      await expect(lane.mock.results[0]?.value).rejects.toMatchObject({ status: 503 })
      expect(disable).not.toHaveBeenCalled()
    } finally {
      gate.resolve()
      testGate.resolve()
      await Promise.allSettled([requests, ...lane.mock.results.map(result => result.value)])
    }
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('rejects a Web Push Enable with fresh guards queued during the APNs half of logout', async () => {
    const { gateway, paired, headers, coordinator, apnsRegistry, webStore } = await apnsFixture()
    const port = gateway.address().port
    const signal = AbortSignal.timeout(APNS_WIN_WAIT_OPTIONS?.timeout ?? 3_000)
    type EnrollmentGuards = Pick<PushEnrollment, 'ownerGeneration' | 'registrationGeneration' | 'keyFingerprint'>
    const config = async (): Promise<EnrollmentGuards> => {
      const result = await request(port, `/mobile-access/push/config?installationId=${installationId}`, { headers, signal })
      expect(result.status).toBe(200)
      return JSON.parse(result.body)
    }
    const enable = ({ ownerGeneration, registrationGeneration, keyFingerprint }: EnrollmentGuards) =>
      request(port, '/mobile-access/push/subscription', {
        method: 'POST', headers: { ...headers, ...csrf(paired.csrf) }, signal,
        body: JSON.stringify({ ...validEnrollment, ownerGeneration, registrationGeneration, keyFingerprint }),
      })
    const initial = await config()
    expect((await enable(initial)).status).toBe(200)
    expect(webStore.inspect().registrations).toMatchObject([{ enabled: true }])

    const release = deferred<void>()
    const withdraw = apnsRegistry.logout.bind(apnsRegistry)
    const apnsLogout = vi.spyOn(apnsRegistry, 'logout').mockImplementationOnce(async owner => {
      await release.promise
      return withdraw(owner)
    })
    const logout = request(port, '/mobile-access/auth/logout', {
      method: 'POST', headers: { ...headers, ...csrf(paired.csrf) }, body: '{}', signal,
    })
    void logout.catch(() => undefined)
    let retry: Promise<HttpResult> | undefined
    try {
      await vi.waitFor(() => {
        expect(apnsLogout).toHaveBeenCalledOnce()
        expect(webStore.inspect().registrations).toMatchObject([{ enabled: false }])
      }, APNS_WIN_WAIT_OPTIONS)
      const fresh = await config()
      expect(fresh.ownerGeneration).toBeGreaterThan(initial.ownerGeneration)
      const enroll = vi.spyOn(coordinator, 'enroll')
      // Observe actual admission, not just a POST whose body may not have arrived.
      const lane = vi.spyOn(gateway as unknown as { runInPushOwnerLane(key: string, kind: string): unknown }, 'runInPushOwnerLane')
      retry = enable(fresh)
      void retry.catch(() => undefined)
      await vi.waitFor(() => expect(lane.mock.calls.some(([, kind]) => kind === 'mutation') || enroll.mock.calls.length > 0).toBe(true), APNS_WIN_WAIT_OPTIONS)
    } finally {
      release.resolve()
      await Promise.allSettled([logout, retry])
    }
    expect((await logout).status).toBe(200)
    expect(webStore.inspect().registrations).toMatchObject([{ enabled: false }])
    expect((await retry)?.status).toBe(401)
    expect(coordinator.enroll).not.toHaveBeenCalled()
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('serializes concurrent logout and APNs enroll in both lane orderings with zero enabled rows or deliveries', async () => {
    // Ordering 1: logout enters the lane first and holds in persistent withdrawal while enroll queues behind it.
    const logoutEntered = deferred<void>()
    const releaseLogout = deferred<void>()
    let enrollCallsOrder1 = 0
    const fx1 = await apnsFixture({
      wrapService: coordinator => ({
        attachOrigin: binding => coordinator.attachOrigin(binding),
        invalidateDevices: (scopeId, ids) => coordinator.invalidateDevices(scopeId, ids),
        config: (owner, id) => coordinator.config(owner, id),
        enroll: (owner, input) => coordinator.enroll(owner, input),
        preferences: (owner, id, value, guard) => coordinator.preferences(owner, id, value, guard),
        disable: (owner, id, ifGeneration) => coordinator.disable(owner, id, ifGeneration),
        logout: async owner => {
          logoutEntered.resolve()
          await releaseLogout.promise
          return coordinator.logout(owner)
        },
        test: (owner, id) => coordinator.test(owner, id),
        resolve: (owner, ref) => coordinator.resolve(owner, ref),
        apnsConfig: (owner, id) => coordinator.apnsConfig(owner, id),
        apnsEnroll: (owner, input) => { enrollCallsOrder1 += 1; return coordinator.apnsEnroll(owner, input) },
        apnsRefreshToken: (owner, input) => coordinator.apnsRefreshToken(owner, input),
        apnsPreferences: (owner, id, value, guard) => coordinator.apnsPreferences(owner, id, value, guard),
        apnsDisable: (owner, id, ifGeneration) => coordinator.apnsDisable(owner, id, ifGeneration),
        apnsTest: (owner, id) => coordinator.apnsTest(owner, id),
      }),
    })
    // Release held lane work before the fixture's gateway close drains it.
    cleanups.push(async () => { releaseLogout.resolve() })
    const csrfSpy1 = vi.spyOn(fx1.gateway.access, 'assertCsrf')
    const logout1 = request(fx1.gateway.address().port, '/mobile-access/auth/logout', {
      method: 'POST', headers: { ...fx1.headers, ...csrf(fx1.paired.csrf) }, body: '{}',
    })
    void logout1.catch(() => undefined)
    await logoutEntered.promise
    const csrfBeforeEnroll1 = csrfSpy1.mock.calls.length
    const enroll1 = request(fx1.gateway.address().port, '/mobile-access/push/apns/enroll', {
      method: 'POST', headers: { ...fx1.headers, ...csrf(fx1.paired.csrf) }, body: JSON.stringify(validApnsEnrollment),
    })
    void enroll1.catch(() => undefined)
    await vi.waitFor(() => expect(csrfSpy1.mock.calls.length).toBeGreaterThan(csrfBeforeEnroll1), APNS_WIN_WAIT_OPTIONS)
    expect(enrollCallsOrder1).toBe(0)
    releaseLogout.resolve()
    expect((await logout1).status).toBe(200)
    expect((await enroll1).status).toBe(401)
    expect(enrollCallsOrder1).toBe(0)
    expect(fx1.apnsRegistry.snapshot().registrations.filter(row => row.enabled)).toEqual([])

    // Ordering 2: enroll enters the lane first and holds inside apnsEnroll while explicit logout arrives concurrently.
    const enrollEntered = deferred<void>()
    const releaseEnroll = deferred<void>()
    let logoutEnteredOrder2 = false
    const fx2 = await apnsFixture({
      wrapService: coordinator => ({
        attachOrigin: binding => coordinator.attachOrigin(binding),
        invalidateDevices: (scopeId, ids) => coordinator.invalidateDevices(scopeId, ids),
        config: (owner, id) => coordinator.config(owner, id),
        enroll: (owner, input) => coordinator.enroll(owner, input),
        preferences: (owner, id, value, guard) => coordinator.preferences(owner, id, value, guard),
        disable: (owner, id, ifGeneration) => coordinator.disable(owner, id, ifGeneration),
        logout: async owner => {
          logoutEnteredOrder2 = true
          return coordinator.logout(owner)
        },
        test: (owner, id) => coordinator.test(owner, id),
        resolve: (owner, ref) => coordinator.resolve(owner, ref),
        apnsConfig: (owner, id) => coordinator.apnsConfig(owner, id),
        apnsEnroll: async (owner, input) => {
          enrollEntered.resolve()
          await releaseEnroll.promise
          return coordinator.apnsEnroll(owner, input)
        },
        apnsRefreshToken: (owner, input) => coordinator.apnsRefreshToken(owner, input),
        apnsPreferences: (owner, id, value, guard) => coordinator.apnsPreferences(owner, id, value, guard),
        apnsDisable: (owner, id, ifGeneration) => coordinator.apnsDisable(owner, id, ifGeneration),
        apnsTest: (owner, id) => coordinator.apnsTest(owner, id),
      }),
    })
    cleanups.push(async () => { releaseEnroll.resolve() })
    const csrfSpy2 = vi.spyOn(fx2.gateway.access, 'assertCsrf')
    const enroll2 = request(fx2.gateway.address().port, '/mobile-access/push/apns/enroll', {
      method: 'POST', headers: { ...fx2.headers, ...csrf(fx2.paired.csrf) }, body: JSON.stringify(validApnsEnrollment),
    })
    void enroll2.catch(() => undefined)
    await enrollEntered.promise
    const csrfBeforeLogout2 = csrfSpy2.mock.calls.length
    const logout2 = request(fx2.gateway.address().port, '/mobile-access/auth/logout', {
      method: 'POST', headers: { ...fx2.headers, ...csrf(fx2.paired.csrf) }, body: '{}',
    })
    void logout2.catch(() => undefined)
    await vi.waitFor(() => expect(csrfSpy2.mock.calls.length).toBeGreaterThan(csrfBeforeLogout2), APNS_WIN_WAIT_OPTIONS)
    // Logout must wait in the same per-owner lane until the active enroll completes.
    expect(logoutEnteredOrder2).toBe(false)
    releaseEnroll.resolve()
    expect((await enroll2).status).toBe(200)
    expect((await logout2).status).toBe(200)
    expect(logoutEnteredOrder2).toBe(true)
    // After logout finishes, the row created by enroll is disabled, short session is dead, and no deliveries happen.
    expect(fx2.apnsRegistry.snapshot().registrations.filter(row => row.enabled)).toEqual([])
    const afterLogout = await request(fx2.gateway.address().port, `/mobile-access/push/apns/config?installationId=${installationId}`, {
      headers: fx2.headers,
    })
    expect(afterLogout.status).toBe(401)
    const now = Date.now()
    fx2.emitSource({
      sourceId: 'src-after-order2', sessionId: 'sess-2', targetSessionId: 'sess-2',
      category: 'question', createdAt: now, expiresAt: now + 60_000, lifetime: 'live',
    })
    expect((await fx2.apnsDelivery.notifyCustom({ sessionId: 'sess-2', title: 'Check', body: 'No recipient' })).queued).toBe(0)
    expect(fx2.apnsRequests).toHaveLength(0)
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('bounds per-owner pending serialized APNs work without starving logout or other paired devices', async () => {
    const firstEntered = deferred<void>()
    const releaseFirst = deferred<void>()
    let enrollIndex = 0
    const fx = await apnsFixture({
      wrapService: coordinator => ({
        attachOrigin: binding => coordinator.attachOrigin(binding),
        invalidateDevices: (scopeId, ids) => coordinator.invalidateDevices(scopeId, ids),
        config: (owner, id) => coordinator.config(owner, id),
        enroll: (owner, input) => coordinator.enroll(owner, input),
        preferences: (owner, id, value, guard) => coordinator.preferences(owner, id, value, guard),
        disable: (owner, id, ifGeneration) => coordinator.disable(owner, id, ifGeneration),
        logout: owner => coordinator.logout(owner),
        test: (owner, id) => coordinator.test(owner, id),
        resolve: (owner, ref) => coordinator.resolve(owner, ref),
        apnsConfig: (owner, id) => coordinator.apnsConfig(owner, id),
        apnsEnroll: async (owner, input) => {
          if (owner.deviceId === fx.paired.deviceId && ++enrollIndex === 1) {
            firstEntered.resolve()
            await releaseFirst.promise
          }
          return coordinator.apnsEnroll(owner, input)
        },
        apnsRefreshToken: (owner, input) => coordinator.apnsRefreshToken(owner, input),
        apnsPreferences: (owner, id, value, guard) => coordinator.apnsPreferences(owner, id, value, guard),
        apnsDisable: (owner, id, ifGeneration) => coordinator.apnsDisable(owner, id, ifGeneration),
        apnsTest: (owner, id) => coordinator.apnsTest(owner, id),
      }),
    })
    cleanups.push(async () => { releaseFirst.resolve() })
    const port = fx.gateway.address().port
    // Pair a second independent device to confirm per-owner isolation.
    const secondWindow = await fx.gateway.access.openPairing()
    const secondPair = await request(port, '/mobile-access/auth/pair', {
      method: 'POST', headers: { ...fx.headers, cookie: '' },
      body: JSON.stringify({ token: secondWindow.token, label: 'Second iPhone' }),
    })
    expect(secondPair.status).toBe(201)
    const secondCsrf = (JSON.parse(secondPair.body) as { csrfToken: string }).csrfToken
    const secondSession = cookies(secondPair.headers).get(SESSION_COOKIE) ?? ''
    const secondHeaders = { ...fx.headers, cookie: `${SESSION_COOKIE}=${secondSession}`, ...csrf(secondCsrf) }

    // Hold the first mutation in owner A's lane, then fill up to the per-owner cap.
    const pending: Array<Promise<HttpResult>> = []
    const firstRequest = request(port, '/mobile-access/push/apns/enroll', {
      method: 'POST', headers: { ...fx.headers, ...csrf(fx.paired.csrf) }, body: JSON.stringify(validApnsEnrollment),
    })
    void firstRequest.catch(() => undefined)
    pending.push(firstRequest)
    const earlyResult = await Promise.race([
      firstEntered.promise.then(() => undefined),
      firstRequest.then(result => result.status),
    ])
    expect(earlyResult).toBeUndefined()

    // Send 11 more concurrent mutations (total 12 > per-owner cap of 8): 4 must reject immediately with 429 busy.
    const rejected: HttpResult[] = []
    for (let index = 0; index < 11; index += 1) {
      const next = request(port, '/mobile-access/push/apns/disable', {
        method: 'POST', headers: { ...fx.headers, ...csrf(fx.paired.csrf) }, body: JSON.stringify({ installationId }),
      })
      void next.then(result => { if (result.status === 429) rejected.push(result) }, () => undefined)
      pending.push(next)
    }
    await vi.waitFor(() => expect(rejected.length).toBe(4), APNS_WIN_WAIT_OPTIONS)
    for (const item of rejected) expect(JSON.parse(item.body)).toEqual({ error: 'busy' })

    // Second device is unaffected by owner A's saturated lane.
    const secondEnroll = await request(port, '/mobile-access/push/apns/enroll', {
      method: 'POST', headers: secondHeaders, body: JSON.stringify(validApnsEnrollment),
    })
    expect(secondEnroll.status).toBe(200)

    // Explicit logout for owner A is NOT starved by owner A's full APNs mutation queue.
    const csrfSpy = vi.spyOn(fx.gateway.access, 'assertCsrf')
    const logout = request(port, '/mobile-access/auth/logout', {
      method: 'POST', headers: { ...fx.headers, ...csrf(fx.paired.csrf) }, body: '{}',
    })
    void logout.catch(() => undefined)
    await vi.waitFor(() => expect(csrfSpy).toHaveBeenCalledTimes(1), APNS_WIN_WAIT_OPTIONS)
    releaseFirst.resolve()
    const settledPending = await Promise.all(pending)
    expect(settledPending.filter(result => result.status === 200)).toHaveLength(8)
    expect(settledPending.filter(result => result.status === 429)).toHaveLength(4)
    expect((await logout).status).toBe(200)
    expect(fx.apnsRegistry.snapshot().registrations.filter(row => row.deviceId === fx.paired.deviceId && row.enabled)).toEqual([])
    expect(fx.apnsRegistry.snapshot().registrations.filter(row => row.deviceId !== fx.paired.deviceId && row.enabled)).toHaveLength(1)
  }, APNS_WIN_LONG_TEST_TIMEOUT_MS)
})
