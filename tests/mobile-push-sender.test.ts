import { execFile } from 'node:child_process'
import { createECDH, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { Readable } from 'node:stream'
import type { RequestOptions as HttpsRequestOptions } from 'node:https'
import type { ClientRequest, IncomingMessage } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import { buildDeclarativePayload } from '../src/mobile-push/payload.js'
import { createVapidKeys, PushSender } from '../src/mobile-push/sender.js'
import { canonicalPushEndpoint, resolvePushEndpoint, validatePushSubscription } from '../src/mobile-push/endpoint.js'
import { MAX_PAYLOAD_BYTES, type PushRegistration } from '../src/mobile-push/contracts.js'

const GENERATOR_POINT = 'BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU'
const AUTH_KEY = 'AAAAAAAAAAAAAAAAAAAAAA'
const ENDPOINT = 'https://web.push.apple.com/opaque-token'
const FCM_ENDPOINT = 'https://fcm.googleapis.com/fcm/send/device:token'
const FCM_WP_ENDPOINT = 'https://fcm.googleapis.com/wp/device:token'
const subscription = { endpoint: ENDPOINT, keys: { p256dh: GENERATOR_POINT, auth: AUTH_KEY } }

class FakeRequest extends EventEmitter {
  destroyed = false
  body: Buffer | undefined
  response: Readable | undefined
  constructor(private readonly onEnd: (request: FakeRequest) => void) { super() }
  end(body?: Buffer): this { this.body = body; this.onEnd(this); return this }
  destroy(error?: Error): this {
    this.destroyed = true
    this.response?.destroy(error)
    if (error) this.emit('error', error)
    return this
  }
}

function response(statusCode: number, headers: IncomingMessage['headers'] = {}, chunks: readonly Buffer[] = []): Readable {
  const result = new Readable({ read() {} })
  Object.defineProperties(result, { statusCode: { value: statusCode }, headers: { value: headers } })
  queueMicrotask(() => { for (const chunk of chunks) result.push(chunk); result.push(null) })
  return result
}

const failedAdmissionCases: readonly (readonly [string, (signal: AbortSignal) => Promise<boolean>])[] = [
  ['denied', async () => false],
  ['unavailable', async () => undefined as unknown as boolean],
  ['throws', async () => { throw new Error('private authorization detail') }],
]

const registration = {
  scopeId: 'scope', deviceId: 'device', installationId: 'install', origin: 'https://100.64.0.5',
  subscription, locale: 'en',
  preferences: { question: true, plan: true, approval: true, response: true, goal: true, failure: true },
  generation: 1, keyFingerprint: 'fingerprint', enabled: true, health: 'ready',
} satisfies PushRegistration

function input(signal = new AbortController().signal) {
  return {
    registration,
    payload: buildDeclarativePayload('question', 'en', '/?mobile-push=opaque-123', 'test-tag'),
    ttlSeconds: 60,
    subject: '',
    keys: createVapidKeys(),
    signal,
  }
}

function senderFor(status: number, headers: IncomingMessage['headers'] = {}, body: readonly Buffer[] = [], options: { timeout?: number } = {}) {
  let requestCount = 0
  let lastUrl: URL | undefined
  let lastOptions: HttpsRequestOptions | undefined
  let lastRequest: FakeRequest | undefined
  const sender = new PushSender({
    ...(options.timeout === undefined ? {} : { attemptTimeoutMs: options.timeout }),
    resolve: async () => [{ address: '8.8.8.8', family: 4 }],
    request: (url, requestOptions) => {
      requestCount++
      lastUrl = url
      lastOptions = requestOptions
      lastRequest = new FakeRequest(request => {
        request.response = response(status, headers, body)
        queueMicrotask(() => request.emit('response', request.response))
      })
      return lastRequest as unknown as ClientRequest
    },
  })
  return { sender, requestCount: () => requestCount, get url() { return lastUrl }, get options() { return lastOptions }, get request() { return lastRequest } }
}

function respondingRequest(status: number, onRequest: () => void = () => {}): (url: URL, options: HttpsRequestOptions) => ClientRequest {
  return () => {
    onRequest()
    const request = new FakeRequest(current => {
      current.response = response(status)
      queueMicrotask(() => current.emit('response', current.response))
    })
    return request as unknown as ClientRequest
  }
}

function findExternalizedSenderModule(directory: string): string | undefined {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      const nested = findExternalizedSenderModule(path)
      if (nested) return nested
    } else if ((entry.name.endsWith('.mjs') || entry.name.endsWith('.js'))
      && readFileSync(path, 'utf8').includes('web-push')) {
      return path
    }
  }
  return undefined
}

describe('native Node ESM sender packaging', () => {
  // The tsdown build and native Node import run in separate, sequential processes.
  const packagingTimeout = process.platform === 'win32' ? 45_000 : 10_000
  const execute = promisify(execFile)

  it('loads the compiled sender with web-push externalized in a native Node ESM loader', async () => {
    const root = resolve(process.cwd())
    // Give both children one budget and reserve time to reap the last child and clean up.
    const deadline = performance.now() + packagingTimeout - 1_000
    const runNode = (args: string[]) => {
      const timeout = Math.floor(deadline - performance.now())
      if (timeout <= 0) throw new Error('Sender packaging deadline exceeded')
      return execute(process.execPath, args, { cwd: root, timeout, killSignal: 'SIGKILL' })
    }
    const temporary = mkdtempSync(join(root, '.tmp-push-sender-esm-'))
    try {
      await runNode([
        resolve(root, 'node_modules/tsdown/dist/run.mjs'),
        'src/mobile-push/sender.ts',
        '--no-config',
        '--format', 'esm',
        '--deps.never-bundle', 'web-push',
        '--out-dir', temporary,
        '--root', root,
        '--target', 'node22',
        '--logLevel', 'error',
      ])
      const output = findExternalizedSenderModule(temporary)
      expect(output).toBeDefined()
      await runNode([
        '--input-type=module',
        '-e',
        `await import(${JSON.stringify(pathToFileURL(output!).href)})`,
      ])
    } finally {
      const target = resolve(temporary)
      if (dirname(target) !== root || !basename(target).startsWith('.tmp-push-sender-esm-')) {
        throw new Error('refusing to remove unexpected temporary sender build path')
      }
      rmSync(target, { recursive: true, force: true })
    }
  }, packagingTimeout)
})

describe('Apple Web Push endpoint validation', () => {
  it('canonicalizes WHATWG URL identity without applying push policy', () => {
    expect(canonicalPushEndpoint('https://PUSH.APPLE.COM:443/opaque-token')).toBe('https://push.apple.com/opaque-token')
    expect(canonicalPushEndpoint('https://other.example:443')).toBe('https://other.example/')
    let errorMessage = ''
    try { canonicalPushEndpoint('not a URL with sensitive text') } catch (error) { errorMessage = (error as Error).message }
    expect(errorMessage).toBe('push_endpoint_invalid')
  })

  it('accepts a valid Apple endpoint and canonical uncompressed P-256 subscription keys', () => {
    expect(validatePushSubscription(subscription)).toEqual(subscription)
  })

  it('normalizes endpoint identity for WHATWG-equivalent Apple URLs', () => {
    for (const endpoint of [
      'https://WEB.PUSH.APPLE.COM/opaque-token',
      'https://web.push.apple.com:443/opaque-token',
    ]) {
      expect(validatePushSubscription({ ...subscription, endpoint }).endpoint).toBe(ENDPOINT)
    }
  })

  it('rejects non-Apple, non-HTTPS, ambiguous and oversized endpoint URLs', () => {
    const invalid = [
      'http://web.push.apple.com/token',
      'https://127.0.0.1/token',
      'https://user:pass@web.push.apple.com/token',
      'https://@web.push.apple.com/token',
      'https://web.push.apple.com/token#',
      'https://web.push.apple.com:444/token',
      'https://web.push.apple.com/token#fragment',
      'https://push.apple.com/token',
      'https://web.push.apple.com.attacker.example/token',
      'https://attackerpush.apple.com/token',
      'https://web.push.apple.com',
      `https://web.push.apple.com/${'a'.repeat(2048)}`,
      `https://web.push.apple.com/${'é'.repeat(350)}`,
    ]
    for (const endpoint of invalid) expect(() => validatePushSubscription({ ...subscription, endpoint })).toThrow()
  })

  it('rejects every non-global DNS answer, including IPv4-mapped IPv6', async () => {
    const forbidden = [
      { address: '127.0.0.1', family: 4 },
      { address: '10.1.2.3', family: 4 },
      { address: '169.254.1.2', family: 4 },
      { address: '203.0.113.4', family: 4 },
      { address: '::1', family: 6 },
      { address: 'fc00::1', family: 6 },
      { address: 'fe80::1', family: 6 },
      { address: '::ffff:127.0.0.1', family: 6 },
      { address: '2001:db8::1', family: 6 },
      { address: '2001::1', family: 6 },
      { address: '2002::1', family: 6 },
      { address: '3fff::1', family: 6 },
    ] as const
    for (const answer of forbidden) {
      await expect(resolvePushEndpoint(ENDPOINT, async () => [answer])).rejects.toThrow()
    }
    const vetted = await resolvePushEndpoint(ENDPOINT, async () => [
      { address: '17.0.0.1', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ])
    expect(vetted.addresses).toHaveLength(2)
  })

  it('rejects malformed base64url, off-curve or wrong-length P-256 keys and invalid auth keys', () => {
    const malformed = [
      { p256dh: 'not+base64/', auth: AUTH_KEY },
      { p256dh: Buffer.from([4, ...new Array(64).fill(0)]).toString('base64url'), auth: AUTH_KEY },
      { p256dh: Buffer.alloc(64, 1).toString('base64url'), auth: AUTH_KEY },
      { p256dh: GENERATOR_POINT, auth: 'not-base64url' },
      { p256dh: GENERATOR_POINT, auth: Buffer.alloc(15, 1).toString('base64url') },
      { p256dh: GENERATOR_POINT, auth: Buffer.alloc(17, 1).toString('base64url') },
    ]
    for (const keys of malformed) expect(() => validatePushSubscription({ endpoint: ENDPOINT, keys })).toThrow()
  })
})

describe('bounded Apple Web Push sender', () => {
  it('encrypts and signs with web-push, and pins the vetted connection while preserving Apple TLS identity', async () => {
    const fixture = senderFor(201)
    const result = await fixture.sender.send(input())
    expect(result).toEqual({ kind: 'accepted' })
    expect(fixture.requestCount()).toBe(1)
    expect(fixture.url?.hostname).toBe('web.push.apple.com')
    expect(fixture.options?.servername).toBe('web.push.apple.com')
    expect(fixture.options?.rejectUnauthorized).toBe(true)
    expect(fixture.options?.agent).toBe(false)
    const headers = fixture.options?.headers as Record<string, string>
    expect(headers.Authorization).toMatch(/^vapid /iu)
    expect(headers['Content-Encoding']).toBe('aes128gcm')
    expect(fixture.request?.body).toBeInstanceOf(Buffer)
    expect(fixture.request?.body?.toString('utf8')).not.toContain('Input requested')
    const pinned = await new Promise<string>((resolve, reject) => {
      const lookup = fixture.options?.lookup as (host: string, options: object, callback: (error: Error | null, address?: string) => void) => void
      lookup('web.push.apple.com', {}, (error, address) => error ? reject(error) : resolve(address!))
    })
    expect(pinned).toBe('8.8.8.8')
    await expect(new Promise<void>((resolve, reject) => {
      const lookup = fixture.options?.lookup as (host: string, options: object, callback: (error: Error | null) => void) => void
      lookup('attacker.example', {}, error => error ? resolve() : reject(new Error('unvetted hostname accepted')))
    })).resolves.toBeUndefined()
  })

  it.each([
    [200, 'accepted'], [404, 'gone'], [410, 'gone'], [401, 'suspended'], [403, 'suspended'],
    [429, 'retry'], [500, 'retry'], [302, 'permanent'], [400, 'permanent'],
  ] as const)('maps HTTP %i to a redacted %s result', async (status, kind) => {
    const fixture = senderFor(status, { 'content-type': 'text/plain' }, [Buffer.from('private response detail')])
    const result = await fixture.sender.send(input())
    expect(result).toEqual({ kind })
    expect(JSON.stringify(result)).not.toContain('private response detail')
    expect(fixture.requestCount()).toBe(1)
  })

  it('does not follow a redirect to an attacker-controlled URL', async () => {
    const fixture = senderFor(307, { location: 'http://127.0.0.1/admin' })
    expect(await fixture.sender.send(input())).toEqual({ kind: 'permanent' })
    expect(fixture.requestCount()).toBe(1)
  })

  it('rejects an unsafe DNS answer before invoking the HTTPS request boundary', async () => {
    const request = vi.fn()
    const sender = new PushSender({ resolve: async () => [{ address: '127.0.0.1', family: 4 }], request })
    expect(await sender.send(input())).toEqual({ kind: 'permanent' })
    expect(request).not.toHaveBeenCalled()
  })

  it('honors Retry-After only when it fits the original remaining freshness', async () => {
    const valid = senderFor(429, { 'retry-after': '15' })
    expect(await valid.sender.send(input())).toEqual({ kind: 'retry', retryAfterMs: 15_000 })
    const beyondTtl = senderFor(429, { 'retry-after': '61' })
    expect(await beyondTtl.sender.send(input())).toEqual({ kind: 'permanent' })
  })

  it('aborts a slow-trickling response at the absolute deadline and destroys its owned request', async () => {
    let request: FakeRequest | undefined
    const sender = new PushSender({
      attemptTimeoutMs: 60,
      resolve: async () => [{ address: '8.8.8.8', family: 4 }],
      request: () => {
        request = new FakeRequest(current => {
          const stream = new Readable({ read() {} })
          Object.defineProperties(stream, { statusCode: { value: 200 }, headers: { value: {} } })
          current.response = stream
          queueMicrotask(() => current.emit('response', stream))
          const timer = setInterval(() => stream.push(Buffer.from('x')), 8)
          stream.once('close', () => clearInterval(timer))
        })
        return request as unknown as ClientRequest
      },
    })
    const started = Date.now()
    const result = await sender.send(input())
    expect(result).toEqual({ kind: 'retry' })
    expect(Date.now() - started).toBeLessThan(500)
    expect(request?.destroyed).toBe(true)
  })

  it('cancels before opening a socket when the caller aborts during DNS resolution', async () => {
    const request = vi.fn()
    let finishLookup!: () => void
    const sender = new PushSender({
      resolve: () => new Promise(resolve => { finishLookup = () => resolve([{ address: '8.8.8.8', family: 4 }]) }),
      request,
    })
    const controller = new AbortController()
    const pending = sender.send(input(controller.signal))
    controller.abort()
    expect(await pending).toEqual({ kind: 'retry' })
    finishLookup()
    expect(request).not.toHaveBeenCalled()
  })

  it('accepts the exact bare-root test navigation and still rejects deceptive or external navigate forms', async () => {
    const rootFixture = senderFor(201)
    const rootInput = input()
    rootInput.payload = JSON.stringify({ web_push: 8030, notification: { title: 'Test notification', body: 'Your notification settings are working.', lang: 'en', navigate: '/', tag: 'test-tag' } })
    expect(await rootFixture.sender.send(rootInput)).toEqual({ kind: 'accepted' })
    expect(rootFixture.requestCount()).toBe(1)

    // The sender is category-free: only the exact root or the existing opaque-reference route pass.
    const unused = senderFor(200)
    for (const navigate of ['', '/ ', '/?x=1', '/sessions/opaque-123', '/#fragment', '//attacker.example/', 'https://attacker.example/']) {
      const rejected = input()
      rejected.payload = JSON.stringify({ web_push: 8030, notification: { title: 'x', body: 'y', lang: 'en', navigate, tag: 't' } })
      expect(await unused.sender.send(rejected), navigate).toEqual({ kind: 'permanent' })
    }
    expect(unused.requestCount()).toBe(0)
  })

  it('rejects oversized payloads and caps response streams without losing 2xx acceptance', async () => {
    const oversizedPayload = input()
    oversizedPayload.payload = JSON.stringify({ web_push: 8030, notification: { title: 'x', body: 'z'.repeat(3100), lang: 'en', navigate: '/?mobile-push=x', tag: 't' } })
    const unused = senderFor(200)
    expect(await unused.sender.send(oversizedPayload)).toEqual({ kind: 'permanent' })
    expect(unused.requestCount()).toBe(0)

    const forbiddenSchema = input()
    forbiddenSchema.payload = JSON.stringify({ web_push: 8030, notification: { title: 'x', body: 'y', lang: 'en', navigate: '/?mobile-push=x', tag: 't', badge: '/badge.png' } })
    expect(await unused.sender.send(forbiddenSchema)).toEqual({ kind: 'permanent' })
    expect(unused.requestCount()).toBe(0)

    const relativeNavigation = input()
    relativeNavigation.payload = JSON.stringify({ web_push: 8030, notification: { title: 'x', body: 'y', lang: 'en', navigate: '?mobile-push=x', tag: 't' } })
    expect(await unused.sender.send(relativeNavigation)).toEqual({ kind: 'permanent' })
    expect(unused.requestCount()).toBe(0)

    const oversizedResponse = senderFor(201, {}, [Buffer.alloc(8193)])
    const accepted = await oversizedResponse.sender.send(input())
    expect(oversizedResponse.request?.destroyed).toBe(true)
    expect(oversizedResponse.request?.response?.destroyed).toBe(true)
    expect(accepted).toEqual({ kind: 'accepted' })
  })

  it.each([
    [404, 'gone'], [410, 'gone'], [401, 'suspended'], [403, 'suspended'],
    [429, 'retry'], [500, 'retry'], [400, 'permanent'],
  ] as const)('preserves HTTP %i result mapping when the capped response body is oversized', async (status, kind) => {
    const fixture = senderFor(status, {}, [Buffer.alloc(8193)])
    const result = await fixture.sender.send(input())
    expect(fixture.request?.destroyed).toBe(true)
    expect(fixture.request?.response?.destroyed).toBe(true)
    expect(result).toEqual({ kind })
  })

  it('terminates stalled DNS and stalled TLS/response phases at the same absolute budget', async () => {
    let finishLookup!: () => void
    const unusedRequest = vi.fn()
    const dnsSender = new PushSender({
      attemptTimeoutMs: 45,
      resolve: () => new Promise(resolve => { finishLookup = () => resolve([{ address: '8.8.8.8', family: 4 }]) }),
      request: unusedRequest,
    })
    const dnsStarted = performance.now()
    expect(await dnsSender.send(input())).toEqual({ kind: 'retry' })
    expect(performance.now() - dnsStarted).toBeLessThan(500)
    finishLookup()
    expect(unusedRequest).not.toHaveBeenCalled()

    let stalledRequest: FakeRequest | undefined
    const handshakeSender = new PushSender({
      attemptTimeoutMs: 45,
      resolve: async () => [{ address: '8.8.8.8', family: 4 }],
      request: () => {
        stalledRequest = new FakeRequest(() => {})
        return stalledRequest as unknown as ClientRequest
      },
    })
    const handshakeStarted = performance.now()
    expect(await handshakeSender.send(input())).toEqual({ kind: 'retry' })
    expect(performance.now() - handshakeStarted).toBeLessThan(500)
    expect(stalledRequest?.destroyed).toBe(true)
  })

  it('re-runs per-call admission after held DNS and cancels before creating a request', async () => {
    let finishLookup!: (addresses: readonly { address: string; family: 4 }[]) => void
    let lookupEntered!: () => void
    const entered = new Promise<void>(resolve => { lookupEntered = resolve })
    const calls = vi.fn()
    const sender = new PushSender({
      resolve: () => new Promise(resolve => { finishLookup = resolve; lookupEntered() }),
      request: respondingRequest(201, calls),
    })
    let stillAuthorized = true
    const sending = sender.send({ ...input(), beforeRequest: async () => stillAuthorized })
    await entered
    stillAuthorized = false
    finishLookup([{ address: '8.8.8.8', family: 4 }])
    expect(await sending).toEqual({ kind: 'cancelled' })
    expect(calls).not.toHaveBeenCalled()
  })

  it.each(failedAdmissionCases)('fails closed when per-call admission %s', async (_case, beforeRequest) => {
    const calls = vi.fn()
    const sender = new PushSender({
      resolve: async () => [{ address: '8.8.8.8', family: 4 }],
      request: respondingRequest(201, calls),
    })
    expect(await sender.send({ ...input(), beforeRequest })).toEqual({ kind: 'cancelled' })
    expect(calls).not.toHaveBeenCalled()
  })

  it('cancels a guard that remains pending through the absolute deadline and ignores a late allow', async () => {
    let allowLate!: (allowed: boolean) => void
    let guardSignal!: AbortSignal
    let guardEntered!: () => void
    const entered = new Promise<void>(resolve => { guardEntered = resolve })
    const calls = vi.fn()
    const sender = new PushSender({
      attemptTimeoutMs: 45,
      resolve: async () => [{ address: '8.8.8.8', family: 4 }],
      request: respondingRequest(201, calls),
    })
    const started = Date.now()
    const sending = sender.send({
      ...input(),
      beforeRequest: (signal: AbortSignal) => {
        guardSignal = signal
        return new Promise<boolean>(resolve => { allowLate = resolve; guardEntered() })
      },
    })
    const phase = await Promise.race([entered.then(() => 'guard'), sending.then(() => 'finished')])
    expect(phase).toBe('guard')
    expect(await sending).toEqual({ kind: 'cancelled' })
    expect(Date.now() - started).toBeLessThan(500)
    expect(guardSignal.aborted).toBe(true)
    allowLate(true)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(calls).not.toHaveBeenCalled()
  })

  it('cancels a pending guard on caller abort and ignores a late allow', async () => {
    let allowLate!: (allowed: boolean) => void
    let guardEntered!: () => void
    const entered = new Promise<void>(resolve => { guardEntered = resolve })
    const calls = vi.fn()
    const controller = new AbortController()
    const sender = new PushSender({
      resolve: async () => [{ address: '8.8.8.8', family: 4 }],
      request: respondingRequest(201, calls),
    })
    const sending = sender.send({
      ...input(controller.signal),
      beforeRequest: (_signal: AbortSignal) => new Promise<boolean>(resolve => { allowLate = resolve; guardEntered() }),
    })
    const phase = await Promise.race([entered.then(() => 'guard'), sending.then(() => 'finished')])
    expect(phase).toBe('guard')
    controller.abort()
    expect(await sending).toEqual({ kind: 'cancelled' })
    allowLate(true)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(calls).not.toHaveBeenCalled()
  })

  it('preserves provider status after an allowed per-call admission check', async () => {
    const calls = vi.fn()
    const allowed = vi.fn(async () => true)
    const sender = new PushSender({
      resolve: async () => [{ address: '8.8.8.8', family: 4 }],
      request: respondingRequest(410, calls),
    })
    expect(await sender.send({ ...input(), beforeRequest: allowed })).toEqual({ kind: 'gone' })
    expect(allowed).toHaveBeenCalledOnce()
    expect(calls).toHaveBeenCalledOnce()
  })

  it('uses a canonical HTTPS app-origin subject by default and rejects localhost subjects', async () => {
    const fixture = senderFor(201)
    const sendInput = input()
    expect(await fixture.sender.send(sendInput)).toEqual({ kind: 'accepted' })
    const authorization = (fixture.options?.headers as Record<string, string>).Authorization!
    expect(authorization).toMatch(/^vapid /iu)
    const jwt = /t=([^,]+)/u.exec(authorization)?.[1]
    expect(jwt).toBeDefined()
    const claims = JSON.parse(Buffer.from(jwt!.split('.')[1]!, 'base64url').toString('utf8')) as { sub?: string }
    expect(claims.sub).toBe('https://100.64.0.5/')

    for (const subject of ['https://localhost/', 'https://127.0.0.1/', 'https://[::1]/']) {
      expect(await fixture.sender.send({ ...input(), subject })).toEqual({ kind: 'permanent' })
    }
  })
})

describe('stable Chrome Web Push sender', () => {
  it('accepts only stable FCM endpoint paths', () => {
    for (const endpoint of [FCM_ENDPOINT, FCM_WP_ENDPOINT]) {
      expect(validatePushSubscription({ ...subscription, endpoint }).endpoint).toBe(endpoint)
    }
    expect(validatePushSubscription({ ...subscription, endpoint: 'https://fcm.googleapis.com:443/wp/device:token' }).endpoint).toBe(FCM_WP_ENDPOINT)
    for (const endpoint of [
      'https://fcm.googleapis.com/preprod/wp/device',
      'https://fcm.googleapis.com/fcm/send/',
      'https://fcm.googleapis.com/wp/',
      'https://fcm.googleapis.com/wp/device/token',
      'https://fcm.googleapis.com.evil.example/wp/device',
      'https://fcm.googleapis.com./wp/device',
      'https://%66cm.googleapis.com/wp/device',
      'https://fcm.googleapis.com/wp/device%3Atoken',
      'https://fcm.googleapis.com/wp/device%2Ftoken',
      'https://fcm.googleapis.com/wp/../wp/device:token',
      'https://fcm.googleapis.com/other/../wp/device:token',
      'https://fcm.googleapis.com/wp\\device:token',
      'https://fcm.googleapis.com/wp/devi\tce:token',
      `${FCM_WP_ENDPOINT} `,
      `${FCM_WP_ENDPOINT}?`, `${FCM_WP_ENDPOINT}?query=1`,
      `${FCM_WP_ENDPOINT}#`, `${FCM_WP_ENDPOINT}#fragment`,
      'https://user:pass@fcm.googleapis.com/wp/device',
      'https://@fcm.googleapis.com/wp/device',
      'https://fcm.googleapis.com:444/wp/device',
    ]) {
      expect(() => validatePushSubscription({ ...subscription, endpoint }), endpoint).toThrow()
    }
  })

  it('pins FCM TLS and does not follow redirects', async () => {
    const fixture = senderFor(307, { location: 'https://fcm.googleapis.com/wp/different-device' })
    const result = await fixture.sender.send({ ...input(), registration: { ...registration, subscription: { ...subscription, endpoint: FCM_WP_ENDPOINT } } })
    expect(result).toEqual({ kind: 'permanent' })
    expect(fixture.requestCount()).toBe(1)
    expect(fixture.url?.href).toBe(FCM_WP_ENDPOINT)
    expect(fixture.url?.host).toBe('fcm.googleapis.com')
    expect(fixture.options).toMatchObject({ method: 'POST', servername: 'fcm.googleapis.com', rejectUnauthorized: true, agent: false })
    expect(fixture.request?.destroyed).toBe(true)
    expect(fixture.request?.response?.destroyed).toBe(true)
    const lookupAll = (host: string) => new Promise<unknown>((resolve, reject) => {
      const lookup = fixture.options?.lookup as (host: string, options: object, callback: (error: Error | null, addresses?: unknown) => void) => void
      lookup(host, { all: true }, (error, addresses) => error ? reject(error) : resolve(addresses))
    })
    await expect(lookupAll('fcm.googleapis.com')).resolves.toEqual([{ address: '8.8.8.8', family: 4 }])
    await expect(lookupAll('unvetted.example')).rejects.toThrow('push_dns_pin_mismatch')
  })

  it('rejects an FCM resolution if even one DNS answer is non-global', async () => {
    const resolve = vi.fn(async () => [{ address: '8.8.8.8', family: 4 }, { address: 'fc00::1', family: 6 }] as const)
    const request = vi.fn()
    const sender = new PushSender({ resolve, request })
    expect(await sender.send({ ...input(), registration: { ...registration, subscription: { ...subscription, endpoint: FCM_ENDPOINT } } })).toEqual({ kind: 'permanent' })
    expect(resolve).toHaveBeenCalledExactlyOnceWith('fcm.googleapis.com')
    expect(request).not.toHaveBeenCalled()
  })

  it.each([
    [404, { kind: 'gone' }], [410, { kind: 'gone' }], [403, { kind: 'suspended' }],
    [429, { kind: 'retry', retryAfterMs: 15_000 }], [503, { kind: 'retry' }],
  ] as const)('maps FCM HTTP %i to a redacted result', async (status, expected) => {
    const fixture = senderFor(status, { 'retry-after': '15' }, [Buffer.from('private response detail')])
    expect(await fixture.sender.send({ ...input(), registration: { ...registration, subscription: { ...subscription, endpoint: FCM_ENDPOINT } } })).toEqual(expected)
    expect(fixture.requestCount()).toBe(1)
  })

  // Pin only: the sender does not change. Only these two statuses make the registry retire a
  // Chrome subscription (tests/mobile-push-registry.test.ts records it); every other answer
  // suspends, retries or keeps the row.
  it.each([
    [404, 'gone'], [410, 'gone'], [401, 'suspended'], [403, 'suspended'], [400, 'permanent'], [201, 'accepted'],
  ] as const)('retires on 404 and 410 only: 401/403 suspend and 400 stays permanent for an FCM endpoint (HTTP %i)', async (status, kind) => {
    const sender = new PushSender({ resolve: async () => [{ address: '8.8.8.8', family: 4 }], request: respondingRequest(status) })
    expect(await sender.send({ ...input(), registration: { ...registration, subscription: { ...subscription, endpoint: FCM_WP_ENDPOINT } } })).toEqual({ kind })
  })
})

interface WireNotification { title?: unknown; body?: unknown; lang?: unknown; navigate?: unknown; tag?: unknown }
interface WirePayload { web_push?: unknown; notification?: WireNotification }

// The only fakes in this block are DNS and the final HTTPS request boundary: the captured body is
// decrypted with the packed http_ece exactly like a real push provider would.
const WIRE_ORIGIN = 'https://mobile.example:8443'
const packageRequire = createRequire(resolve(process.cwd(), 'package.json'))
const installedHttpEcePath = createRequire(packageRequire.resolve('web-push')).resolve('http_ece')
interface HttpEce { decrypt(body: Buffer, params: { privateKey: ReturnType<typeof createECDH>; authSecret: string; version: string }): Buffer }
const httpEce = createRequire(installedHttpEcePath)(installedHttpEcePath) as HttpEce
const wireReceiver = createECDH('prime256v1')
wireReceiver.generateKeys()
const wireAuthSecret = randomBytes(16).toString('base64url')
const wireSubscription = {
  endpoint: ENDPOINT,
  keys: { p256dh: wireReceiver.getPublicKey(undefined, 'uncompressed').toString('base64url'), auth: wireAuthSecret },
}

function decryptWireBody(body: Buffer | undefined): WirePayload {
  expect(body).toBeInstanceOf(Buffer)
  const plaintext = httpEce.decrypt(body!, { privateKey: wireReceiver, authSecret: wireAuthSecret, version: 'aes128gcm' })
  return JSON.parse(plaintext.toString('utf8')) as WirePayload
}

function wireInput(payload: string, origin: string = WIRE_ORIGIN, signal: AbortSignal = new AbortController().signal) {
  return {
    registration: { ...registration, origin, subscription: wireSubscription } satisfies PushRegistration,
    payload,
    ttlSeconds: 60,
    subject: '',
    keys: createVapidKeys(),
    signal,
  }
}

describe('encrypted wire navigation binding', () => {
  it('sends encrypted FCM payload with an origin-bound opaque target', async () => {
    const payload = buildDeclarativePayload('question', 'en', '/?mobile-push=opaque-123', 'test-tag')
    const sendInput = wireInput(payload)
    const fixture = senderFor(201)
    expect(await fixture.sender.send({
      ...sendInput,
      registration: { ...sendInput.registration, subscription: { ...wireSubscription, endpoint: FCM_ENDPOINT } },
    })).toEqual({ kind: 'accepted' })
    expect(fixture.requestCount()).toBe(1)
    expect(fixture.url?.href).toBe(FCM_ENDPOINT)
    const headers = fixture.options?.headers as Record<string, string>
    expect(headers['Content-Encoding']).toBe('aes128gcm')
    expect(headers.Authorization).toMatch(/^vapid t=[^,]+, k=/u)
    const jwt = /t=([^,]+)/u.exec(headers.Authorization!)![1]!
    expect(JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString('utf8'))).toMatchObject({
      aud: 'https://fcm.googleapis.com', sub: 'https://mobile.example:8443/',
    })
    expect(decryptWireBody(fixture.request?.body)).toEqual({
      web_push: 8030,
      notification: { ...JSON.parse(payload).notification, navigate: 'https://mobile.example:8443/?mobile-push=opaque-123' },
    })
    expect(fixture.request?.body?.toString('utf8')).not.toContain('mobile-push=opaque-123')
  })

  it.each([
    ['test root', 'test', '/', 'https://mobile.example:8443/', ''],
    ['question opaque reference', 'question', '/?mobile-push=opaque-123', 'https://mobile.example:8443/?mobile-push=opaque-123', '?mobile-push=opaque-123'],
  ] as const)('encrypts the %s route as an absolute same-origin URL parsable without a base', async (_case, category, navigate, expectedHref, expectedSearch) => {
    const payload = buildDeclarativePayload(category, 'en', navigate, 'test-tag')
    const fixture = senderFor(201)
    expect(await fixture.sender.send(wireInput(payload))).toEqual({ kind: 'accepted' })
    expect(fixture.requestCount()).toBe(1)
    const decrypted = decryptWireBody(fixture.request?.body)
    const sent = JSON.parse(payload) as WirePayload
    // WebKit's declarative parser resolves `navigate` with a null base URL, so this single-argument
    // parse must succeed on the decrypted wire value exactly as the device would apply it.
    const wireNavigate = new URL(String(decrypted.notification?.navigate))
    expect(wireNavigate.href).toBe(expectedHref)
    expect(wireNavigate.origin).toBe(WIRE_ORIGIN)
    expect(wireNavigate.pathname).toBe('/')
    expect(wireNavigate.search).toBe(expectedSearch)
    expect(wireNavigate.hash).toBe('')
    expect(decrypted).toEqual({ web_push: 8030, notification: { ...sent.notification, navigate: expectedHref } })
    // Nothing route- or text-identifying may appear outside the encryption envelope. These probes
    // deliberately use long, meaningful strings; a lone '/' could occur in any ciphertext.
    const wire = fixture.request?.body?.toString('utf8') ?? ''
    expect(wire).not.toContain(WIRE_ORIGIN)
    expect(wire).not.toContain('mobile-push')
    if (navigate !== '/') expect(wire).not.toContain(navigate)
    expect(wire).not.toContain(String(sent.notification?.title))
    expect(wire).not.toContain(String(sent.notification?.body))
  })

  it('re-checks the serialized wire byte budget after origin binding', async () => {
    const longOrigin = `https://${'m'.repeat(48)}.example:8443`
    const originBytes = Buffer.byteLength(longOrigin, 'utf8')
    const internalBytes = (targetBytes: number): string => {
      const make = (bodyLength: number): string => JSON.stringify({
        web_push: 8030,
        notification: { title: 'x', body: 'b'.repeat(bodyLength), lang: 'en', navigate: '/', tag: 't' },
      })
      let bodyLength = Math.max(1, targetBytes - 96)
      let payload = make(bodyLength)
      while (Buffer.byteLength(payload, 'utf8') < targetBytes) payload = make(++bodyLength)
      return payload
    }

    const exactPayload = internalBytes(MAX_PAYLOAD_BYTES - originBytes)
    expect(Buffer.byteLength(exactPayload, 'utf8')).toBe(MAX_PAYLOAD_BYTES - originBytes)
    const exact = senderFor(201)
    expect(await exact.sender.send(wireInput(exactPayload, longOrigin))).toEqual({ kind: 'accepted' })
    expect(exact.requestCount()).toBe(1)
    expect(new URL(String(decryptWireBody(exact.request?.body).notification?.navigate)).href).toBe(`${longOrigin}/`)

    const overPayload = internalBytes(MAX_PAYLOAD_BYTES - originBytes + 1)
    expect(Buffer.byteLength(overPayload, 'utf8')).toBe(MAX_PAYLOAD_BYTES - originBytes + 1)
    const over = senderFor(200)
    expect(await over.sender.send(wireInput(overPayload, longOrigin))).toEqual({ kind: 'permanent' })
    expect(over.requestCount()).toBe(0)
  })

  it.each([
    ['absolute same-origin', 'https://mobile.example:8443/'],
    ['absolute off-origin', 'https://attacker.example/'],
    ['scheme-relative', '//attacker.example/'],
    ['credential-bearing', 'https://user:pass@mobile.example:8443/'],
    ['backslash host', '\\\\attacker.example\\'],
    ['backslash path', '/\\attacker.example'],
    ['fragment', '/#fragment'],
    ['opaque reference with fragment', '/?mobile-push=opaque-123#f'],
  ])('rejects the %s navigation route before any request', async (_case, navigate) => {
    const fixture = senderFor(200)
    const payload = JSON.stringify({ web_push: 8030, notification: { title: 'x', body: 'y', lang: 'en', navigate, tag: 't' } })
    expect(await fixture.sender.send(wireInput(payload))).toEqual({ kind: 'permanent' })
    expect(fixture.requestCount()).toBe(0)
  })

  it.each([
    ['plain HTTP', 'http://mobile.example:8443'],
    ['trailing slash', 'https://mobile.example:8443/'],
    ['path suffix', 'https://mobile.example:8443/path'],
    ['query suffix', 'https://mobile.example:8443?q=1'],
    ['fragment suffix', 'https://mobile.example:8443#f'],
    ['embedded credentials', 'https://user:pass@mobile.example:8443'],
    ['non-canonical host case', 'https://Mobile.Example:8443'],
  ])('rejects the %s registration origin before any request', async (_case, origin) => {
    const fixture = senderFor(200)
    const payload = buildDeclarativePayload('question', 'en', '/?mobile-push=opaque-123', 'test-tag')
    expect(await fixture.sender.send(wireInput(payload, origin))).toEqual({ kind: 'permanent' })
    expect(fixture.requestCount()).toBe(0)
  })
})
