import { createHash, X509Certificate } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import {
  createServer,
  request as requestHttp,
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import { request as requestHttps } from 'node:https'
import { isAbsolute, join, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { connect, Socket, type AddressInfo } from 'node:net'
import { runInNewContext, Script } from 'node:vm'
import { gunzipSync, gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseGatewayConfig } from '../src/config.js'
import { MobileAccessGatewayController } from '../src/control.js'
import { assertPortReleased, startWithOccupiedDiscoveryPort, type OccupiedDiscovery } from './helpers/loopback-lifecycle.js'
import {
  bindFailureHint,
  startFailureHint,
  explainBindFailure,
  MobileAccessGateway,
  splitMobileBootBatch,
  type ApiLatencyEntry,
  type AuthFailureEntry,
} from '../src/gateway.js'
import { BlockedUpgradePathLog } from '../src/websocket-paths.js'
import { CSRF_COOKIE, CSRF_HEADER, DEVICE_COOKIE, SESSION_COOKIE } from '../src/http-security.js'
import { HOST_CSRF_COOKIE, HOST_DEVICE_COOKIE, HOST_SESSION_COOKIE } from '../src/browser-auth-cookies.js'
import { MemoryDeviceStore } from '../src/storage.js'
import { DSH_MOBILE_VERSION, MINIMUM_ANDROID_APP_VERSION } from '../src/version.js'
import { createTestTlsChain } from './tls-fixtures.js'
import { startWithLoopbackDiscoveryAnnouncements, startWithMappedUdpDiscovery } from './udp-discovery-fixture.js'

interface HttpResult {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly body: string
  readonly rawBody: Buffer
}

interface UpstreamObservation {
  readonly method: string
  readonly url: string
  readonly headers: IncomingHttpHeaders
  readonly body: string
}

type BatchedBundleResponder = (
  request: IncomingMessage,
  response: ServerResponse,
) => boolean | Promise<boolean>

type UpstreamCookieExchange = (request: IncomingMessage, response: ServerResponse) => void | Promise<void>

const cleanups: Array<() => Promise<void>> = []
const TEST_FAILED_START_PORT = 38081
const COMPRESSIBLE_SCRIPT = 'globalThis.__compressionProbe = true;\n'.repeat(256)
const UPSTREAM_LAUNCH_TOKEN = 'test-launch-token'
const UPSTREAM_BROWSER_COOKIE = 'dsh-auth-test=v1.signed-cookie'

/** Header classification used by the published dsh-web-startup-auth 0.1.12/0.1.13 minting hop. */
function navigationAwareCookieExchange(incoming: IncomingMessage, response: ServerResponse): void {
  const mode = incoming.headers['sec-fetch-mode']
  const navigation = mode === undefined
    ? incoming.headers.accept?.includes('text/html') === true
    : typeof mode !== 'string' || mode === 'navigate' || mode === 'nested-navigate'
  const cookie = `${UPSTREAM_BROWSER_COOKIE}; Max-Age=1800; Path=/; HttpOnly; SameSite=Strict`
  response.writeHead(navigation ? 200 : 303, {
    ...(navigation ? { 'content-type': 'text/html; charset=utf-8' } : { location: '/' }),
    'set-cookie': cookie,
  })
  response.end(navigation ? '<!doctype html><meta http-equiv="refresh" content="0;url=/">' : undefined)
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  return (server.address() as AddressInfo).port
}

async function closeServer(server: Server, sockets: Set<Socket> = new Set()): Promise<void> {
  for (const socket of sockets) socket.destroy()
  if (!server.listening) return
  server.closeAllConnections()
  await new Promise<void>(resolve => { server.close(() => resolve()) })
}

function beginRequest(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string; deferEnd?: boolean } = {},
): { readonly outgoing: ClientRequest; readonly result: Promise<HttpResult> } {
  let outgoing!: ClientRequest
  const result = new Promise<HttpResult>((resolve, reject) => {
    const body = options.body
    const headers = { ...options.headers }
    if (body !== undefined && headers['content-length'] === undefined) headers['content-length'] = String(Buffer.byteLength(body))
    outgoing = requestHttp({
      host: '127.0.0.1',
      port,
      path,
      method: options.method ?? 'GET',
      headers,
      agent: false,
    }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', chunk => { chunks.push(Buffer.from(chunk)) })
      response.once('error', reject)
      response.once('end', () => {
        const rawBody = Buffer.concat(chunks)
        resolve({ status: response.statusCode ?? 0, headers: response.headers, body: rawBody.toString('utf8'), rawBody })
      })
    })
    outgoing.once('error', reject)
    if (!options.deferEnd) outgoing.end(body)
    else if (body !== undefined) outgoing.write(body)
  })
  return { outgoing, result }
}

async function request(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<HttpResult> {
  return beginRequest(port, path, options).result
}

async function udpDiscovery(instance: MobileAccessGateway, port: number): Promise<Record<string, unknown>> {
  const client = createSocket('udp4')
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    let settled = false
    let retry: ReturnType<typeof setInterval> | undefined
    const finish = (complete: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (retry !== undefined) clearInterval(retry)
      client.close()
      complete()
    }
    const timer = setTimeout(() => finish(() => reject(new Error('UDP discovery timed out'))), 5_000)
    const send = (): void => {
      client.send(Buffer.from('DSH_MOBILE_DISCOVER_V1', 'ascii'), port, '127.0.0.1', error => {
        if (error !== null) finish(() => reject(error))
      })
    }
    client.once('error', error => finish(() => reject(error)))
    client.once('message', (message) => {
      try {
        const payload = JSON.parse(message.toString('utf8')) as Record<string, unknown>
        finish(() => resolve(payload))
      } catch (error) {
        finish(() => reject(error))
      }
    })
    client.bind(0, '127.0.0.1', () => {
      if (settled) return
      send()
      retry = setInterval(send, 250)
    })
  }).catch(error => {
    throw new Error(`UDP discovery failed on transport ${port}, HTTP ${instance.address().port}: ${JSON.stringify(instance.discoveryStatus())}`, { cause: error })
  })
}

async function trustedHttpsRequest(port: number, path: string, rootCert: string): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const outgoing = requestHttps({
      host: '127.0.0.1',
      port,
      path,
      method: 'GET',
      ca: rootCert,
      rejectUnauthorized: true,
      agent: false,
    }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', chunk => { chunks.push(Buffer.from(chunk)) })
      response.once('end', () => {
        const rawBody = Buffer.concat(chunks)
        resolve({ status: response.statusCode ?? 0, headers: response.headers, body: rawBody.toString('utf8'), rawBody })
      })
    })
    outgoing.once('error', reject)
    outgoing.end()
  })
}

async function tlsFixtureFiles(): Promise<{
  readonly leaf: string
  readonly fullchain: string
  readonly intermediate: string
  readonly root: string
  readonly rootCert: string
  readonly key: string
}> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-access-tls-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const chain = createTestTlsChain()
  const files = {
    leaf: join(directory, 'leaf.pem'),
    fullchain: join(directory, 'fullchain.pem'),
    intermediate: join(directory, 'intermediate.pem'),
    root: join(directory, 'root.pem'),
    key: join(directory, 'leaf-key.pem'),
  }
  await Promise.all([
    writeFile(files.leaf, chain.leafCert, 'utf8'),
    writeFile(files.fullchain, `${chain.leafCert}${chain.intermediateCert}`, 'utf8'),
    writeFile(files.intermediate, chain.intermediateCert, 'utf8'),
    writeFile(files.root, chain.rootCert, 'utf8'),
    writeFile(files.key, chain.leafKey, { encoding: 'utf8', mode: 0o600 }),
  ])
  return { ...files, rootCert: chain.rootCert }
}

function cookiesByName(headers: IncomingHttpHeaders): Map<string, string> {
  const result = new Map<string, string>()
  for (const line of headers['set-cookie'] ?? []) {
    const pair = line.split(';', 1)[0]
    if (pair === undefined) continue
    const equals = pair.indexOf('=')
    if (equals > 0) result.set(pair.slice(0, equals), pair.slice(equals + 1))
  }
  return result
}

function websocketAccept(key: string): string {
  return createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`, 'ascii').digest('base64')
}

function websocketBinaryFrame(payload: Buffer): Buffer {
  if (payload.length > 0xffff) throw new Error('test WebSocket payload is too large')
  const frame = Buffer.allocUnsafe(payload.length + 4)
  frame[0] = 0x82
  frame[1] = 126
  frame.writeUInt16BE(payload.length, 2)
  payload.copy(frame, 4)
  return frame
}

async function upstream(
  boot: 'legacy' | 'batched' | 'batched-relative' | 'batched-relative-invalid' | 'remote-settings' = 'legacy',
  requireAuthentication: boolean | UpstreamCookieExchange = false,
  upgradeBurst: Buffer = Buffer.alloc(0),
  upgradeHeaderLines: string[] = [],
  upgradeHeaderBytes?: number,
  batchedBundleResponder?: BatchedBundleResponder,
  extraBatchedEntries = 0,
  secondApplicationBatchEntries = 0,
  bundleUrlOverride?: (id: string, url: string) => string,
  extraHeadLinks = '',
  /** Repeats an unmasked upstream frame this often, so data keeps arriving during a close grace. */
  upgradeFrameIntervalMs = 0,
): Promise<{
  port: number
  observations: UpstreamObservation[]
  upgradeObservations: IncomingHttpHeaders[]
  upgradeResponseBytes: number[]
  closedHolds: string[]
  releaseHold: () => void
  setBatchEntriesReversed: (reversed: boolean) => void
}> {
  const observations: UpstreamObservation[] = []
  const upgradeObservations: IncomingHttpHeaders[] = []
  const upgradeResponseBytes: number[] = []
  const held: Array<() => void> = []
  const closedHolds: string[] = []
  let batchEntriesReversed = false
  const upgraded = new Set<Socket>()
  const server = createServer(async (incoming, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of incoming) chunks.push(Buffer.from(chunk))
    observations.push({
      method: incoming.method ?? '',
      url: incoming.url ?? '',
      headers: incoming.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    })
    if (requireAuthentication && incoming.url === `/?token=${UPSTREAM_LAUNCH_TOKEN}`) {
      if (typeof requireAuthentication === 'function') {
        await requireAuthentication(incoming, response)
        return
      }
      response.writeHead(303, {
        location: '/',
        'set-cookie': `${UPSTREAM_BROWSER_COOKIE}; Max-Age=1800; Path=/; HttpOnly; SameSite=Strict`,
      })
      response.end()
      return
    }
    if (requireAuthentication && incoming.headers.cookie !== UPSTREAM_BROWSER_COOKIE) {
      response.writeHead(401, { 'content-type': 'text/plain' })
      response.end('authentication required')
      return
    }
    if (incoming.url?.startsWith('/plugins/sse-fixture') === true || incoming.url?.startsWith('/api/sse-fixture') === true) {
      // Same media type on a static and a non-static path: the static contract is
      // unchanged, while a non-static event stream must stay incremental.
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.write('data: probe\n\n')
      response.end()
      return
    }
    if (incoming.url === '/api/stream-hold') {
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.write('first')
      response.once('close', () => { closedHolds.push(incoming.url!) })
      held.push(() => { response.end('last') })
      return
    }
    if (incoming.url?.startsWith('/api/payload') === true) {
      const body = JSON.stringify({
        items: Array.from({ length: 400 }, (_, index) => ({ id: index, label: 'payload-row'.repeat(6) })),
      })
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
      response.end(body)
      return
    }
    if (incoming.url?.startsWith('/api/slow-latency') === true) {
      await new Promise(resolve => { setTimeout(resolve, 3_200) })
      const body = JSON.stringify({ ok: true })
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
      response.end(body)
      return
    }
    if (incoming.url?.startsWith('/api/chunked') === true) {
      // No declared length: the gateway must not assume a complete representation.
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      for (let index = 0; index < 8; index++) {
        response.write(`{"row":${String(index)},"label":"${'chunk-row-'.repeat(20)}"}\n`)
      }
      response.end()
      return
    }
    if (incoming.url === '/hold' || incoming.url === '/api' || incoming.url === '/api/hold') {
      response.once('close', () => { closedHolds.push(incoming.url!) })
      held.push(() => { response.writeHead(200); response.end('released') })
      return
    }
    if (incoming.url === '/sidebar/html/preview.html') {
      const body = '<!doctype html><html><head><title>Plugin preview</title></head><body>owned preview</body></html>'
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(body) })
      response.end(body)
      return
    }
    if (incoming.url === '/sidebar/html/missing.html') {
      response.writeHead(404, { 'content-type': 'text/html; charset=utf-8' })
      response.end('<html><body>missing preview</body></html>')
      return
    }
    const documentPath = new URL(incoming.url ?? '/', 'http://upstream.invalid').pathname
    if ((documentPath === '/' || documentPath === '/index.html') && incoming.headers.accept?.includes('text/html')) {
      const pluginUrl = (id: string, name: string, rev: string): string => {
        if (boot === 'batched-relative-invalid' && id === 'feature') return 'plugins/../api/secret'
        const url = boot === 'batched-relative' || boot === 'batched-relative-invalid'
          ? `plugins/??${id}/client.js&rev=${rev}`
          : `/plugins/${name}.js?rev=${rev}`
        return bundleUrlOverride?.(id, url) ?? url
      }
      const entries = boot === 'legacy'
        ? [
            { id: '@deepseek-ai/dsh-client-ui-layout', url: '/plugins/layout.js', rev: 'stock-layout', inject: ['@deepseek-ai/dsh-client-runtime', '@deepseek-ai/dsh-client-ui-theme'] },
            { id: 'feature', url: '/plugins/feature.js', rev: 'feature' },
          ]
        : [
            { id: '@deepseek-ai/dsh-client-ui-renderer', url: pluginUrl('@deepseek-ai/dsh-client-ui-renderer', 'renderer', 'renderer'), rev: 'renderer' },
            {
              id: '@deepseek-ai/dsh-client-ui-layout',
              url: pluginUrl('@deepseek-ai/dsh-client-ui-layout', 'layout', 'layout'),
              rev: 'layout',
              inject: ['@deepseek-ai/dsh-client-locale', '@deepseek-ai/dsh-client-ui-renderer', '@deepseek-ai/dsh-client-ui-session', '@deepseek-ai/dsh-client-ui-theme'],
            },
            { id: 'feature', url: pluginUrl('feature', 'feature', 'feature'), rev: 'feature' },
            ...Array.from({ length: extraBatchedEntries }, (_, index) => ({
              id: `feature-${String(index)}`,
              url: pluginUrl(`feature-${String(index)}`, `feature-${String(index)}`, `feature-${String(index)}`),
              rev: `feature-${String(index)}`,
            })),
          ]
      if (boot === 'remote-settings') entries.push(
        { id: '@deepseek-ai/dsh-client-connection', url: '/plugins/connection.js?rev=connection', rev: 'connection', inject: [] },
        { id: '@deepseek-ai/dsh-api-gateway', url: '/plugins/gateway.js?rev=gateway', rev: 'gateway', inject: ['@deepseek-ai/dsh-client-connection'] },
        { id: '@deepseek-ai/dsh-api-remotes', url: '/plugins/remotes.js?rev=remotes', rev: 'remotes', inject: ['@deepseek-ai/dsh-api-gateway'] },
        { id: '@deepseek-ai/dsh-client-ui-settings', url: '/plugins/settings.js?rev=settings', rev: 'settings', inject: ['@deepseek-ai/dsh-api-remotes'] },
        { id: 'dsh-mobile', url: '/plugins/mobile.js?rev=mobile', rev: 'mobile', inject: ['@deepseek-ai/dsh-client-connection', '@deepseek-ai/dsh-client-ui-sidebar'] },
      )
      const batchEntryIds = entries.map(entry => entry.id)
      if (batchEntriesReversed) batchEntryIds.reverse()
      const applicationBatchUrl = boot === 'batched-relative' || boot === 'batched-relative-invalid'
        ? 'plugins/??feature/client.js&rev=stock' : '/plugins/application.js?rev=stock'
      const applicationBatches = secondApplicationBatchEntries === 0
        ? [{ phase: 'application', url: applicationBatchUrl, rev: 'stock-batch', entries: batchEntryIds }]
        : [
            { phase: 'application', url: applicationBatchUrl, rev: 'stock-batch', entries: batchEntryIds.slice(0, -secondApplicationBatchEntries) },
            { phase: 'application', url: '/plugins/application-2.js?rev=stock', rev: 'stock-batch-2', entries: batchEntryIds.slice(-secondApplicationBatchEntries) },
          ]
      const graph = boot === 'legacy'
        ? { rev: 'stock', entries }
        : { rev: 'stock', entries, batches: applicationBatches }
      const preload = boot === 'legacy' ? '' : applicationBatches
        .map(batch => `<link rel="preload" as="script" href="${batch.url.replaceAll('&', '&amp;')}">`).join('')
      const body = `<!doctype html><html><head>${extraHeadLinks}${preload}<script>globalThis["__DSH_BOOT__"] = ${JSON.stringify(graph)};</script></head><body></body></html>`
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(body) })
      response.end(body)
      return
    }
    if ((boot === 'batched' || boot === 'batched-relative' || boot === 'batched-relative-invalid') && incoming.url?.startsWith('/plugins/') === true) {
      if (await batchedBundleResponder?.(incoming, response) === true) return
      const body = `globalThis.__loadedMobileFixture ??= []; globalThis.__loadedMobileFixture.push(${JSON.stringify(incoming.url)});\n`
      response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'content-length': Buffer.byteLength(body) })
      response.end(body)
      return
    }
    // A stale `rev` (the host restarted and re-issued a fresh nonce) and a
    // vanished build hash both end here: a bare rejection with no cache-control,
    // exactly as upstream DSH answers them.
    if (incoming.url?.startsWith('/plugins/stale-revision.js') === true) {
      const body = 'unknown revision\n'
      response.writeHead(404, {
        'content-type': 'text/plain; charset=utf-8',
        'content-length': Buffer.byteLength(body),
      })
      response.end(body)
      return
    }
    if (incoming.url?.startsWith('/assets/stale-') === true) {
      const body = 'not found\n'
      response.writeHead(404, {
        'content-type': 'text/plain; charset=utf-8',
        'content-length': Buffer.byteLength(body),
      })
      response.end(body)
      return
    }
    if (incoming.url?.startsWith('/plugins/compressible.js') === true) {
      if (incoming.headers['if-match'] !== undefined && incoming.headers['if-match'] !== '*'
        && incoming.headers['if-match'] !== '"compressible-script"') {
        response.writeHead(412, { 'content-type': 'text/plain' })
        response.end('precondition failed')
        return
      }
      if (incoming.headers['if-none-match'] === '"compressible-script"'
        || incoming.headers['if-none-match'] === 'W/"compressible-script"') {
        response.writeHead(304, {
          etag: '"compressible-script"',
          'last-modified': 'Tue, 06 Oct 2026 00:00:00 GMT',
          'content-length': Buffer.byteLength(COMPRESSIBLE_SCRIPT),
          'accept-ranges': 'bytes',
          'cache-control': 'public, max-age=31536000, immutable',
        })
        response.end()
        return
      }
      response.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'content-length': Buffer.byteLength(COMPRESSIBLE_SCRIPT),
        'cache-control': 'no-store',
        etag: '"compressible-script"',
        'last-modified': 'Tue, 06 Oct 2026 00:00:00 GMT',
      })
      response.end(COMPRESSIBLE_SCRIPT)
      return
    }
    const body = `${JSON.stringify({ ok: true, method: incoming.method, url: incoming.url })}\n`
    response.writeHead(200, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'public, max-age=3600',
      'expires': 'Wed, 21 Oct 2099 07:28:00 GMT',
      'pragma': 'cache',
      'set-cookie': 'upstream-secret=must-not-pass',
      'x-powered-by': 'hidden',
    })
    response.end(body)
  })
  server.on('upgrade', (incoming, socket) => {
    const networkSocket = socket as Socket
    upgraded.add(networkSocket)
    networkSocket.on('error', () => { networkSocket.destroy() })
    networkSocket.once('close', () => { upgraded.delete(networkSocket) })
    upgradeObservations.push(incoming.headers)
    if (requireAuthentication && incoming.headers.cookie !== UPSTREAM_BROWSER_COOKIE) {
      networkSocket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      return
    }
    const key = incoming.headers['sec-websocket-key']
    if (typeof key !== 'string') {
      networkSocket.destroy()
      return
    }
    const responseLines = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${websocketAccept(key)}`,
      'Set-Cookie: upstream-secret=must-not-pass',
      ...upgradeHeaderLines,
      '',
      '',
    ]
    let response = Buffer.from(responseLines.join('\r\n'), 'latin1')
    if (upgradeHeaderBytes !== undefined) {
      const paddingOverhead = Buffer.byteLength('X-Padding: \r\n', 'latin1')
      const paddingBytes = upgradeHeaderBytes - response.length - paddingOverhead
      if (paddingBytes < 0) {
        networkSocket.destroy(new Error('requested WebSocket response header is too small'))
        return
      }
      responseLines.splice(-2, 0, `X-Padding: ${'x'.repeat(paddingBytes)}`)
      response = Buffer.from(responseLines.join('\r\n'), 'latin1')
    }
    upgradeResponseBytes.push(response.length)
    networkSocket.write(Buffer.concat([response, upgradeBurst]))
    if (upgradeFrameIntervalMs > 0) {
      // Server frames are unmasked and keep flowing, so a gateway that only writes the
      // Close frame but leaves the proxy pipe attached shows data frames after it.
      const streaming = setInterval(() => {
        if (!networkSocket.destroyed) networkSocket.write(websocketBinaryFrame(Buffer.from('upstream-live')))
      }, upgradeFrameIntervalMs)
      streaming.unref()
      networkSocket.once('close', () => { clearInterval(streaming) })
    } else {
      networkSocket.pipe(networkSocket)
    }
  })
  const port = await listen(server)
  cleanups.push(() => closeServer(server, upgraded))
  return {
    port,
    observations,
    upgradeObservations,
    upgradeResponseBytes,
    closedHolds,
    releaseHold: () => { for (const release of held.splice(0)) release() },
    setBatchEntriesReversed: (reversed) => { batchEntriesReversed = reversed },
  }
}

async function gateway(
  upstreamPort: number,
  overrides: Record<string, unknown> = {},
  testSessionTtlMs?: number,
  upstreamAuthenticatedUrl?: string | (() => string | undefined),
  extraWebSocketPaths: readonly string[] = [],
  blockedUpgradeLog?: BlockedUpgradePathLog,
  onDiscoveryDegraded?: (source: 'broadcast' | 'mdns', code: string) => void,
  startForTest?: (instance: MobileAccessGateway) => Promise<void>,
  authFailureLog?: (entry: AuthFailureEntry) => void,
  apiLatencyLog?: (entry: ApiLatencyEntry) => void,
): Promise<MobileAccessGateway> {
  const resolved = parseGatewayConfig({
    listenHost: '127.0.0.1',
    listenPort: 0,
    upstreamOrigin: `http://127.0.0.1:${String(upstreamPort)}`,
    publicAuthorities: ['127.0.0.1'],
    allowedCidrs: ['127.0.0.0/8'],
    stateFile: join(tmpdir(), `dsh-mobile-access-${crypto.randomUUID()}.json`),
    tls: { mode: 'disabled' },
    ...overrides,
  })
  const effective = testSessionTtlMs === undefined ? resolved : Object.freeze({ ...resolved, sessionTtlMs: testSessionTtlMs })
  const extra = new Set(extraWebSocketPaths)
  const instance = new MobileAccessGateway(
    effective, new MemoryDeviceStore(), undefined, upstreamAuthenticatedUrl,
    { has: (pathname: string) => extra.has(pathname) }, blockedUpgradeLog, onDiscoveryDegraded,
    undefined, authFailureLog, undefined, undefined, apiLatencyLog,
  )
  if (startForTest === undefined) await instance.start()
  else await startForTest(instance)
  cleanups.push(() => instance.close())
  return instance
}

function browserHeaders(instance: MobileAccessGateway): Record<string, string> {
  const origin = instance.address().origin
  return {
    host: new URL(origin).host,
    origin,
    'sec-fetch-site': 'same-origin',
  }
}

async function remoteCookieGateway(upstreamPort: number, sessionTtlMs = 30_000): Promise<MobileAccessGateway> {
  const config = parseGatewayConfig({
    listenHost: '127.0.0.1', listenPort: 0,
    upstreamOrigin: `http://127.0.0.1:${String(upstreamPort)}`,
    publicAuthorities: ['127.0.0.1'], allowedCidrs: ['127.0.0.0/8'],
    stateFile: join(tmpdir(), `dsh-mobile-cookie-${crypto.randomUUID()}.json`),
    tls: { mode: 'disabled' },
  })
  // Remote providers terminate HTTPS outside the loopback gateway.
  const instance = new MobileAccessGateway(Object.freeze({ ...config, publicTls: true, sessionTtlMs }), new MemoryDeviceStore())
  await instance.start()
  cleanups.push(() => instance.close())
  return instance
}

async function pair(instance: MobileAccessGateway): Promise<{
  deviceId: string
  session: string
  device: string
  csrf: string
}> {
  const opened = await instance.access.openPairing()
  const result = await request(instance.address().port, '/mobile-access/auth/pair', {
    method: 'POST',
    headers: { ...browserHeaders(instance), 'content-type': 'application/json' },
    body: JSON.stringify({ token: opened.token, label: 'Test phone' }),
  })
  expect(result.status).toBe(201)
  const body = JSON.parse(result.body) as { deviceId: string; csrfToken: string }
  const cookies = cookiesByName(result.headers)
  return {
    deviceId: body.deviceId,
    session: cookies.get(SESSION_COOKIE) ?? '',
    device: cookies.get(DEVICE_COOKIE) ?? '',
    csrf: body.csrfToken,
  }
}

async function mobileBatchFixture(responder?: BatchedBundleResponder): Promise<{
  readonly inner: Awaited<ReturnType<typeof upstream>>
  readonly instance: MobileAccessGateway
  readonly headers: Record<string, string>
  readonly path: string
}> {
  const inner = await upstream('batched', false, Buffer.alloc(0), [], undefined, responder)
  const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-batched-layout-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const mobileLayoutFile = join(directory, 'mobile-layout.js')
  await writeFile(mobileLayoutFile, 'globalThis.__dedicatedMobileLayout = true;\n', 'utf8')
  const instance = await gateway(inner.port, { mobileLayoutFile })
  const paired = await pair(instance)
  const headers = {
    ...browserHeaders(instance),
    accept: 'text/html,application/xhtml+xml',
    cookie: `${SESSION_COOKIE}=${paired.session}`,
  }
  const mobile = await request(instance.address().port, '/', { headers })
  expect(mobile.status).toBe(200)
  const match = /"url":"(\/mobile-access\/mobile-boot\/[a-f\d]{64}\.js)"/u.exec(mobile.body)
  expect(match?.[1]).toBeDefined()
  return { inner, instance, headers, path: match![1]! }
}

function activeRequestCount(instance: MobileAccessGateway): number {
  return (instance as unknown as { readonly activeRequests: ReadonlyMap<number, unknown> }).activeRequests.size
}

function activeMobileBatchTask(instance: MobileAccessGateway): Promise<{ readonly body: Buffer; readonly etag: string }> | undefined {
  const batches = (instance as unknown as {
    readonly mobileBootBatches: ReadonlyMap<string, { readonly assembly?: { readonly task: Promise<{ readonly body: Buffer; readonly etag: string }> } }>
  }).mobileBootBatches
  return [...batches.values()].find(batch => batch.assembly !== undefined)?.assembly?.task
}

async function openWebSocket(
  instance: MobileAccessGateway,
  path: string,
  session: string,
  origin?: string,
  fetchSite: string | undefined = 'same-origin',
  minimumRemainderBytes = 0,
): Promise<{
  socket: Socket
  response: string
  remainder: Buffer
}> {
  const address = instance.address()
  const key = Buffer.from('0123456789abcdef').toString('base64')
  return new Promise((resolve, reject) => {
    const socket = connect(address.port, '127.0.0.1')
    let buffer = Buffer.alloc(0)
    const timeout = setTimeout(() => { socket.destroy(); reject(new Error('WebSocket handshake timed out')) }, 3_000)
    socket.once('error', reject)
    socket.once('close', () => {
      clearTimeout(timeout)
      reject(new Error('WebSocket closed before handshake'))
    })
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      const end = buffer.indexOf('\r\n\r\n')
      if (end < 0) return
      const remainder = buffer.subarray(end + 4)
      if (remainder.length < minimumRemainderBytes) return
      clearTimeout(timeout)
      resolve({ socket, response: buffer.subarray(0, end).toString('latin1'), remainder })
    })
    socket.once('connect', () => {
      socket.write([
        `GET ${path} HTTP/1.1`,
        `Host: ${new URL(address.origin).host}`,
        `Origin: ${origin ?? address.origin}`,
        ...(fetchSite === undefined ? [] : [`Sec-Fetch-Site: ${fetchSite}`]),
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        `Cookie: ${SESSION_COOKIE}=${session}; ${DEVICE_COOKIE}=must-strip; attacker=outside`,
        '',
        '',
      ].join('\r\n'))
    })
  })
}

/** Parse the unmasked server→client WebSocket frames out of a byte stream. */
function websocketServerFrames(stream: Buffer): { readonly opcode: number; readonly payload: Buffer }[] {
  const frames: { opcode: number; payload: Buffer }[] = []
  let offset = 0
  while (offset + 2 <= stream.length) {
    const opcode = stream[offset]! & 0x0f
    const second = stream[offset + 1]!
    // Server frames are never masked; a masked length byte means the stream desynchronized.
    if ((second & 0x80) !== 0) break
    let length = second & 0x7f
    let cursor = offset + 2
    if (length === 126) {
      if (cursor + 2 > stream.length) break
      length = stream.readUInt16BE(cursor)
      cursor += 2
    } else if (length === 127) {
      if (cursor + 8 > stream.length) break
      const wide = stream.readBigUInt64BE(cursor)
      if (wide > BigInt(Number.MAX_SAFE_INTEGER)) break
      length = Number(wide)
      cursor += 8
    }
    if (cursor + length > stream.length) break
    frames.push({ opcode, payload: stream.subarray(cursor, cursor + length) })
    offset = cursor + length
  }
  return frames
}

/** Collect a handed-over WebSocket stream until the peer closes it. */
async function collectWebSocketStream(socket: Socket, remainder: Buffer): Promise<Buffer> {
  const chunks: Buffer[] = [remainder]
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.destroy()
      reject(new Error('WebSocket stream collection timed out'))
    }, 2_000)
    socket.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    socket.once('error', () => { /* the close event below settles the assertion */ })
    socket.once('close', () => { clearTimeout(timeout); resolve(Buffer.concat(chunks)) })
  })
}

describe('HTTP gateway', () => {
  it('rebinds the same loopback LAN port across rapid toggles and controller reload (#493)', async () => {
    const inner = await upstream()
    // Releasing and rebinding is the subject here. Isolate this listener from
    // parallel ephemeral binds on 127.0.0.1 during those intentional gaps.
    // macOS only configures 127.0.0.1 on loopback by default.
    const host = process.platform === 'linux' || process.platform === 'win32' ? '127.0.0.2' : '127.0.0.1'
    let port = 0
    let enabled = true
    const create = () => new MobileAccessGatewayController({
      load: async () => ({ version: 1, enabled }),
      save: async state => { enabled = state.enabled },
    }, async () => {
      const instance = await gateway(inner.port, {
        listenHost: host, listenPort: port, publicAuthorities: [host], allowedCidrs: ['127.0.0.0/8'],
      })
      port = instance.address().port
      return instance
    })
    for (let generation = 0; generation < 2; generation++) {
      const owner = create()
      try {
        await owner.initialize()
        expect(owner.isRunning()).toBe(true)
        const assigned = port
        for (let cycle = 0; cycle < 4; cycle++) {
          await Promise.all([owner.setRunning(false), owner.setRunning(true)])
          expect(port).toBe(assigned)
          const response = await fetch(`http://${host}:${port}/mobile-access/health`, {
            headers: { connection: 'close' }, signal: AbortSignal.timeout(3000),
          })
          await response.body?.cancel()
          expect(response.status).toBe(200)
        }
      } finally { await owner.close() }
      await assertPortReleased(port, host)
    }
  })

  it('passes through modules with zero-byte size probes instead of collapsing them into one batch', () => {
    const entries = Array.from({ length: 12 }, (_, index) => ({
      id: `module-${String(index)}`,
      url: `/plugins/module-${String(index)}.js?rev=${String(index)}`,
      rev: String(index),
    }))
    const split = splitMobileBootBatch(entries, new Map(entries.map(entry => [entry.url, 0])), new Set())
    expect(split.plans).toEqual([])
    expect(split.rows).toHaveLength(entries.length)
    expect(split.rows.every(row => row.entries.length === 1 && row.url.startsWith('/plugins/'))).toBe(true)
  })

  it('resolves query-only and relative upstream redirects against the actual request', async () => {
    const upstream = createServer((incoming, response) => {
      if (incoming.url === '/api/file?path=%2Fexample&load=11') {
        response.writeHead(302, { location: '?path=%2Fexample&v=7' }).end()
      } else if (incoming.url === '/api/file?path=%2Fexample&v=7') {
        response.writeHead(200, { 'content-type': 'image/png' })
        response.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
      } else if (incoming.url === '/api/external-redirect') {
        response.writeHead(302, { location: 'https://example.invalid/elsewhere' }).end()
      } else {
        response.writeHead(404).end()
      }
    })
    await new Promise<void>((resolve, reject) => {
      upstream.once('error', reject)
      upstream.listen(0, '127.0.0.1', () => resolve())
    })
    cleanups.push(() => closeServer(upstream))
    const address = upstream.address() as AddressInfo
    const instance = await gateway(address.port)
    const paired = await pair(instance)
    const headers = { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}` }

    const queryRedirect = await request(instance.address().port, '/api/file?path=%2Fexample&load=11', { headers })
    expect(queryRedirect.status).toBe(302)
    expect(queryRedirect.headers.location).toBe('/api/file?path=%2Fexample&v=7')
    const image = await request(instance.address().port, queryRedirect.headers.location!, { headers })
    expect(image.status).toBe(200)
    expect(image.headers['content-type']).toBe('image/png')
    expect(image.rawBody.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true)

    const external = await request(instance.address().port, '/api/external-redirect', { headers })
    expect(external.headers.location).toBe('https://example.invalid/elsewhere')
  })

  it('serves authenticated computer image browsing without proxying filesystem paths', async () => {
    const inner = await upstream()
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-computer-files-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    await mkdir(join(directory, 'album'))
    await writeFile(join(directory, 'photo.png'), 'mobile-image')
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const headers = {
      ...browserHeaders(instance),
      cookie: `${SESSION_COOKIE}=${paired.session}`,
    }
    const listing = await request(instance.address().port, `/mobile-access/computer-images?path=${encodeURIComponent(directory)}`, { headers })
    expect(listing.status).toBe(200)
    expect(JSON.parse(listing.body)).toMatchObject({ entries: [
      { kind: 'directory', name: 'album' },
      { kind: 'image', name: 'photo.png' },
    ] })
    const image = await request(instance.address().port, `/mobile-access/computer-image?path=${encodeURIComponent(join(directory, 'photo.png'))}`, { headers })
    expect(image.status).toBe(200)
    expect(image.headers['content-type']).toBe('image/png')
    expect(image.rawBody.toString()).toBe('mobile-image')
    expect(inner.observations).toHaveLength(0)
    const unauthenticated = await request(instance.address().port, `/mobile-access/computer-images?path=${encodeURIComponent(directory)}`, {
      headers: browserHeaders(instance),
    })
    expect(unauthenticated.status).toBe(401)
  })

  it('serves the latest authenticated mobile Web assets with revalidating cache', async () => {
    const inner = await upstream()
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-css-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const customCssFile = join(directory, 'mobile.css')
    const customScriptFile = join(directory, 'mobile.js')
    const mobileLayoutFile = join(directory, 'mobile-layout.js')
    const mobileCompatibilityFile = join(directory, 'mobile-compat.js')
    await writeFile(mobileCompatibilityFile, 'globalThis.__compatibilityProbe = true;\n', 'utf8')
    await writeFile(customCssFile, ':root { --preview: first; }\n', 'utf8')
    await writeFile(customScriptFile, 'window.dshMobile.register(() => undefined)\n', 'utf8')
    await writeFile(mobileLayoutFile, 'window.__ModuleLoader__.load({ id: "@deepseek-ai/dsh-client-ui-layout" })\n', 'utf8')
    const instance = await gateway(inner.port, { customCssFile, customScriptFile, mobileLayoutFile, mobileCompatibilityFile })
    const paired = await pair(instance)
    const headers = {
      ...browserHeaders(instance),
      cookie: `${SESSION_COOKIE}=${paired.session}`,
    }

    const first = await request(instance.address().port, '/mobile-access/custom.css', { headers })
    expect(first.status).toBe(200)
    expect(first.headers['cache-control']).toBe('private, no-cache')
    expect(first.headers.etag).toMatch(/^"[a-f0-9]{64}"$/u)
    expect(first.headers['last-modified']).toBeDefined()
    expect(first.body).toContain('--preview: first')

    const cached = await request(instance.address().port, '/mobile-access/custom.css', {
      method: 'HEAD',
      headers: { ...headers, 'if-none-match': `"unrelated", W/${String(first.headers.etag)}` },
    })
    expect(cached.status).toBe(304)
    expect(cached.body).toBe('')
    expect(cached.headers.etag).toBe(first.headers.etag)
    expect(cached.headers['last-modified']).toBe(first.headers['last-modified'])
    expect(cached.headers['cache-control']).toBe('private, no-cache')
    const wildcard = await request(instance.address().port, '/mobile-access/custom.css', {
      headers: { ...headers, 'if-none-match': '*' },
    })
    expect(wildcard.status).toBe(304)
    const missingAuthorization = await request(instance.address().port, '/mobile-access/custom.css', {
      headers: { ...browserHeaders(instance), 'if-none-match': '*' },
    })
    expect(missingAuthorization.status).toBe(401)
    const invalidCondition = await request(instance.address().port, '/mobile-access/custom.css', {
      headers: { ...headers, 'if-none-match': `${String(first.headers.etag)}, invalid` },
    })
    expect(invalidCondition.status).toBe(200)
    const head = await request(instance.address().port, '/mobile-access/custom.css', { method: 'HEAD', headers })
    expect(head.status).toBe(200)
    expect(head.body).toBe('')
    expect(head.headers.etag).toBe(first.headers.etag)
    expect(head.headers['content-length']).toBe(first.headers['content-length'])

    const script = await request(instance.address().port, '/mobile-access/custom.js', { headers })
    expect(script.status).toBe(200)
    expect(script.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(script.headers['cache-control']).toBe('private, no-cache')
    expect(script.body).toContain('dshMobile.register')
    await writeFile(customScriptFile, 'window.dshMobile.register(() => "updated")\n', 'utf8')
    const updatedScript = await request(instance.address().port, '/mobile-access/custom.js', {
      headers: { ...headers, 'if-none-match': String(script.headers.etag) },
    })
    expect(updatedScript.status).toBe(200)
    expect(updatedScript.headers.etag).not.toBe(script.headers.etag)
    expect(updatedScript.body).toContain('"updated"')

    const layout = await request(instance.address().port, '/mobile-access/mobile-layout.js', { headers })
    expect(layout.status).toBe(200)
    expect(layout.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(layout.body).toContain('@deepseek-ai/dsh-client-ui-layout')

    const compatibility = await request(instance.address().port, '/mobile-access/compat.js', { headers })
    expect(compatibility.status).toBe(200)
    expect(compatibility.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(compatibility.headers['cache-control']).toBe('private, no-cache')
    expect(compatibility.headers['x-content-type-options']).toBe('nosniff')
    expect(compatibility.body).toContain('__compatibilityProbe = true')
    const cachedCompatibility = await request(instance.address().port, '/mobile-access/compat.js', {
      headers: { ...headers, 'if-none-match': String(compatibility.headers.etag) },
    })
    expect(cachedCompatibility.status).toBe(304)
    expect(cachedCompatibility.headers['cache-control']).toBe('private, no-cache')
    expect(cachedCompatibility.body).toBe('')
    await writeFile(mobileCompatibilityFile, 'globalThis.__compatibilityProbe = "updated";\n', 'utf8')
    const updatedCompatibility = await request(instance.address().port, '/mobile-access/compat.js', {
      headers: { ...headers, 'if-none-match': String(compatibility.headers.etag) },
    })
    expect(updatedCompatibility.status).toBe(200)
    expect(updatedCompatibility.headers.etag).not.toBe(compatibility.headers.etag)
    expect(updatedCompatibility.body).toContain('__compatibilityProbe = "updated"')

    await writeFile(customCssFile, ':root { --preview: second; }\n', 'utf8')
    const second = await request(instance.address().port, '/mobile-access/custom.css', {
      headers: { ...headers, 'if-none-match': String(first.headers.etag) },
    })
    expect(second.status).toBe(200)
    expect(second.headers.etag).not.toBe(first.headers.etag)
    expect(second.body).toContain('--preview: second')
    expect(inner.observations).toHaveLength(0)
    expect(await instance.access.revokeDevice(paired.deviceId)).toBe(true)
    const revoked = await request(instance.address().port, '/mobile-access/custom.css', {
      headers: { ...headers, 'if-none-match': '*' },
    })
    expect(revoked.status).toBe(401)
  })

  it('gzips owned assets for clients that accept it, with a representation-specific validator', async () => {
    const inner = await upstream()
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-owned-gzip-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const mobileCompatibilityFile = join(directory, 'mobile-compat.js')
    const customCssFile = join(directory, 'mobile.css')
    const repeated = 'globalThis.__compatibilityProbe = true;\n'.repeat(64)
    await writeFile(mobileCompatibilityFile, repeated, 'utf8')
    await writeFile(customCssFile, ':root { --preview: tiny; }\n', 'utf8')
    const instance = await gateway(inner.port, { mobileCompatibilityFile, customCssFile })
    const paired = await pair(instance)
    const headers = { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}` }

    const identity = await request(instance.address().port, '/mobile-access/compat.js', { headers })
    expect(identity.status).toBe(200)
    expect(identity.headers['content-encoding']).toBeUndefined()
    expect(identity.headers.vary).toBe('Accept-Encoding')
    expect(identity.body).toBe(repeated)

    const compressed = await request(instance.address().port, '/mobile-access/compat.js', {
      headers: { ...headers, 'accept-encoding': 'gzip' },
    })
    expect(compressed.status).toBe(200)
    expect(compressed.headers['content-encoding']).toBe('gzip')
    expect(compressed.headers.vary).toBe('Accept-Encoding')
    expect(compressed.headers['cache-control']).toBe('private, no-cache')
    expect(compressed.headers['content-length']).toBe(String(compressed.rawBody.byteLength))
    expect(compressed.rawBody.byteLength).toBeLessThan(identity.rawBody.byteLength)
    expect(gunzipSync(compressed.rawBody).toString('utf8')).toBe(repeated)
    // A representation gets its own validator, so the two encodings cannot collide.
    expect(compressed.headers.etag).toBe(`"${String(identity.headers.etag).slice(1, -1)}-gzip"`)

    const head = await request(instance.address().port, '/mobile-access/compat.js', {
      method: 'HEAD',
      headers: { ...headers, 'accept-encoding': 'gzip' },
    })
    expect(head.status).toBe(200)
    expect(head.body).toBe('')
    expect(head.headers.etag).toBe(compressed.headers.etag)
    expect(head.headers['content-length']).toBe(compressed.headers['content-length'])

    const revalidated = await request(instance.address().port, '/mobile-access/compat.js', {
      headers: { ...headers, 'accept-encoding': 'gzip', 'if-none-match': String(compressed.headers.etag) },
    })
    expect(revalidated.status).toBe(304)
    expect(revalidated.body).toBe('')
    // The identity validator must not match the gzip representation.
    const crossRepresentation = await request(instance.address().port, '/mobile-access/compat.js', {
      headers: { ...headers, 'accept-encoding': 'gzip', 'if-none-match': String(identity.headers.etag) },
    })
    expect(crossRepresentation.status).toBe(200)
    expect(crossRepresentation.headers['content-encoding']).toBe('gzip')

    const refused = await request(instance.address().port, '/mobile-access/compat.js', {
      headers: { ...headers, 'accept-encoding': 'gzip;q=0, identity' },
    })
    expect(refused.status).toBe(200)
    expect(refused.headers['content-encoding']).toBeUndefined()
    expect(refused.headers.etag).toBe(identity.headers.etag)

    // Below the compression floor the asset stays identity and is not varied.
    const small = await request(instance.address().port, '/mobile-access/custom.css', {
      headers: { ...headers, 'accept-encoding': 'gzip' },
    })
    expect(small.status).toBe(200)
    expect(small.headers['content-encoding']).toBeUndefined()
    expect(small.headers.vary).toBeUndefined()
    expect(small.headers['content-length']).toBe(String(small.rawBody.byteLength))
  })

  it('keeps a 304 to validators and Vary, and does not compress a body it discards', async () => {
    const inner = await upstream()
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-owned-gzip-304-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const mobileCompatibilityFile = join(directory, 'mobile-compat.js')
    const repeated = 'globalThis.__compatibilityProbe = true;\n'.repeat(64)
    await writeFile(mobileCompatibilityFile, repeated, 'utf8')
    const instance = await gateway(inner.port, { mobileCompatibilityFile })
    const paired = await pair(instance)
    const headers = { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}` }

    const compressed = await request(instance.address().port, '/mobile-access/compat.js', {
      headers: { ...headers, 'accept-encoding': 'gzip' },
    })
    expect(compressed.status).toBe(200)
    expect(compressed.headers['content-encoding']).toBe('gzip')

    const revalidated = await request(instance.address().port, '/mobile-access/compat.js', {
      headers: { ...headers, 'accept-encoding': 'gzip', 'if-none-match': String(compressed.headers.etag) },
    })
    expect(revalidated.status).toBe(304)
    expect(revalidated.body).toBe('')
    // Validators and the negotiation key stay; representation metadata for a body
    // this response does not carry does not.
    expect(revalidated.headers.etag).toBe(compressed.headers.etag)
    expect(revalidated.headers.vary).toBe('Accept-Encoding')
    expect(revalidated.headers['cache-control']).toBe('private, no-cache')
    expect(revalidated.headers['content-encoding']).toBeUndefined()
    expect(revalidated.headers['content-type']).toBeUndefined()
    expect(revalidated.headers['content-length']).toBeUndefined()

    // The identity representation revalidates separately and also omits the body headers.
    const identity = await request(instance.address().port, '/mobile-access/compat.js', { headers })
    expect(identity.status).toBe(200)
    expect(identity.headers['content-encoding']).toBeUndefined()
    const identityRevalidated = await request(instance.address().port, '/mobile-access/compat.js', {
      headers: { ...headers, 'if-none-match': String(identity.headers.etag) },
    })
    expect(identityRevalidated.status).toBe(304)
    expect(identityRevalidated.headers.etag).toBe(identity.headers.etag)
    expect(identityRevalidated.headers['content-encoding']).toBeUndefined()

    // A HEAD still reports the representation it would send, without a body.
    const head = await request(instance.address().port, '/mobile-access/compat.js', {
      method: 'HEAD',
      headers: { ...headers, 'accept-encoding': 'gzip' },
    })
    expect(head.status).toBe(200)
    expect(head.headers['content-encoding']).toBe('gzip')
    expect(head.headers['content-length']).toBe(compressed.headers['content-length'])
    expect(head.body).toBe('')
  })

  it('requests the compatibility bundle by content revision and serves it immutable', async () => {
    const inner = await upstream()
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-compat-revision-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const mobileCompatibilityFile = join(directory, 'compat.js')
    await writeFile(mobileCompatibilityFile, 'globalThis.__compatibilityProbe = "first";\n', 'utf8')
    const instance = await gateway(inner.port, { mobileCompatibilityFile })
    const paired = await pair(instance)
    const pageHeaders = { ...browserHeaders(instance), accept: 'text/html', cookie: `${SESSION_COOKIE}=${paired.session}` }
    const assetHeaders = { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}` }
    const revisionPattern = /src="(\/mobile-access\/compat-[a-f\d]{64}\.js)"/u

    const page = await request(instance.address().port, '/', { headers: pageHeaders })
    const revisioned = revisionPattern.exec(page.body)?.[1]
    expect(revisioned).toBeDefined()
    // The document never names the un-revisioned path, so a reload cannot revalidate it.
    expect(page.body).not.toContain('src="/mobile-access/compat.js"')

    const immutableResponse = await request(instance.address().port, revisioned!, { headers: assetHeaders })
    expect(immutableResponse.status).toBe(200)
    expect(immutableResponse.headers['cache-control']).toBe('private, max-age=31536000, immutable')
    expect(immutableResponse.body).toContain('__compatibilityProbe = "first"')

    // Documents delivered before this change keep a working, revalidating path.
    const plain = await request(instance.address().port, '/mobile-access/compat.js', { headers: assetHeaders })
    expect(plain.status).toBe(200)
    expect(plain.headers['cache-control']).toBe('private, no-cache')
    expect(plain.body).toContain('__compatibilityProbe = "first"')

    // A new bundle gets a new revision, and the retired one is refused rather than
    // answered with different bytes under an immutable URL.
    await writeFile(mobileCompatibilityFile, 'globalThis.__compatibilityProbe = "second";\n', 'utf8')
    const nextPage = await request(instance.address().port, '/', { headers: pageHeaders })
    const nextRevision = revisionPattern.exec(nextPage.body)?.[1]
    expect(nextRevision).toBeDefined()
    expect(nextRevision).not.toBe(revisioned)
    const stale = await request(instance.address().port, revisioned!, { headers: assetHeaders })
    expect(stale.status).toBe(404)
    const fresh = await request(instance.address().port, nextRevision!, { headers: assetHeaders })
    expect(fresh.status).toBe(200)
    expect(fresh.body).toContain('__compatibilityProbe = "second"')
  })

  it('never hands the start document a revision the bundle no longer matches', async () => {
    const inner = await upstream()
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-compat-revision-mtime-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const mobileCompatibilityFile = join(directory, 'compat.js')
    // Two bodies of the exact same length, so only the bytes differ.
    const firstBody = 'globalThis.__compatibilityProbe = "aaaa";\n'
    const secondBody = 'globalThis.__compatibilityProbe = "bbbb";\n'
    expect(firstBody).toHaveLength(secondBody.length)
    await writeFile(mobileCompatibilityFile, firstBody, 'utf8')
    const pinned = new Date('2020-05-01T00:00:00Z')
    await utimes(mobileCompatibilityFile, pinned, pinned)

    const instance = await gateway(inner.port, { mobileCompatibilityFile })
    const paired = await pair(instance)
    const pageHeaders = { ...browserHeaders(instance), accept: 'text/html', cookie: `${SESSION_COOKIE}=${paired.session}` }
    const assetHeaders = { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}` }
    const revisionPattern = /src="(\/mobile-access\/compat-[a-f\d]{64}\.js)"/u

    const firstPage = await request(instance.address().port, '/', { headers: pageHeaders })
    const firstRevision = revisionPattern.exec(firstPage.body)?.[1]
    expect(firstRevision).toBeDefined()
    expect((await request(instance.address().port, firstRevision!, { headers: assetHeaders })).status).toBe(200)

    // Replace the bundle with different bytes of the same length, and restore the
    // previous modification time: a signature of mtime+size cannot see this edit.
    await writeFile(mobileCompatibilityFile, secondBody, 'utf8')
    await utimes(mobileCompatibilityFile, pinned, pinned)

    const nextPage = await request(instance.address().port, '/', { headers: pageHeaders })
    const nextRevision = revisionPattern.exec(nextPage.body)?.[1]
    expect(nextRevision).toBeDefined()
    // The document must name the bytes the bundle actually has now. If it kept the
    // old revision, the page would load a 404 script and lose the compatibility shim
    // on exactly the old WebViews this bundle exists for.
    const served = await request(instance.address().port, nextRevision!, { headers: assetHeaders })
    expect(served.status).toBe(200)
    expect(served.body).toBe(secondBody)
    expect(nextRevision).not.toBe(firstRevision)
  })

  it('authenticates a revisioned bundle request before answering it or its 304', async () => {
    const inner = await upstream()
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-compat-revision-auth-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const mobileCompatibilityFile = join(directory, 'compat.js')
    const body = 'globalThis.__compatibilityProbe = "auth";\n'
    await writeFile(mobileCompatibilityFile, body, 'utf8')
    const instance = await gateway(inner.port, { mobileCompatibilityFile })
    const paired = await pair(instance)
    const pageHeaders = { ...browserHeaders(instance), accept: 'text/html', cookie: `${SESSION_COOKIE}=${paired.session}` }
    const assetHeaders = { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}` }
    const revisionPattern = /src="(\/mobile-access\/compat-[a-f\d]{64}\.js)"/u

    const page = await request(instance.address().port, '/', { headers: pageHeaders })
    const revision = revisionPattern.exec(page.body)?.[1]
    expect(revision).toBeDefined()
    const etag = (await request(instance.address().port, revision!, { headers: assetHeaders })).headers.etag
    expect(etag).toBeDefined()

    // Content addressing is not authentication: an unpaired request gets 401, and a
    // foreign Origin is still refused, for both the body and the conditional form.
    const anonymous = await request(instance.address().port, revision!, { headers: browserHeaders(instance) })
    expect(anonymous.status).toBe(401)
    const anonymousConditional = await request(instance.address().port, revision!, {
      headers: { ...browserHeaders(instance), 'if-none-match': String(etag) },
    })
    expect(anonymousConditional.status).toBe(401)
    const crossOrigin = await request(instance.address().port, revision!, {
      headers: { ...assetHeaders, origin: 'https://untrusted.example', 'sec-fetch-site': 'cross-site' },
    })
    expect(crossOrigin.status).toBe(403)

    // Revoking the device closes the revisioned path too.
    expect(await instance.access.revokeDevice(paired.deviceId)).toBe(true)
    const revoked = await request(instance.address().port, revision!, { headers: assetHeaders })
    expect(revoked.status).toBe(401)
    // No bundle request ever reached the upstream: the only observation is the page.
    expect(inner.observations.filter(entry => entry.url.startsWith('/mobile-access/'))).toHaveLength(0)
  })

  it('falls back to the revalidating path when the bundle is missing or unreadable', async () => {
    const inner = await upstream()
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-compat-revision-missing-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const mobileCompatibilityFile = join(directory, 'compat.js')
    const instance = await gateway(inner.port, { mobileCompatibilityFile })
    const paired = await pair(instance)
    const pageHeaders = { ...browserHeaders(instance), accept: 'text/html', cookie: `${SESSION_COOKIE}=${paired.session}` }
    const assetHeaders = { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}` }

    // The document must never name a revision for a bundle it could not hash: a
    // content-addressed URL would then 404 and drop the shim silently.
    const page = await request(instance.address().port, '/', { headers: pageHeaders })
    expect(page.status).toBe(200)
    expect(page.body).toContain('src="/mobile-access/compat.js"')
    expect(page.body).not.toMatch(/compat-[a-f\d]{64}\.js/u)
    const plain = await request(instance.address().port, '/mobile-access/compat.js', { headers: assetHeaders })
    expect(plain.status).toBe(503)
    expect(JSON.parse(plain.body)).toMatchObject({ error: 'mobile_frontend_unavailable' })

    // A revision the running bundle cannot satisfy is refused rather than answered
    // with different bytes under an `immutable` URL. A missing file is the ordinary
    // unavailable case (503); a present file with a different digest is a 404.
    const unknown = await request(instance.address().port, `/mobile-access/compat-${'0'.repeat(64)}.js`, { headers: assetHeaders })
    expect(unknown.status).toBe(503)
    await writeFile(mobileCompatibilityFile, 'globalThis.__compatibilityProbe = "present";\n', 'utf8')
    const mismatched = await request(instance.address().port, `/mobile-access/compat-${'0'.repeat(64)}.js`, { headers: assetHeaders })
    expect(mismatched.status).toBe(404)
    expect(inner.observations.filter(entry => entry.url.startsWith('/mobile-access/'))).toHaveLength(0)
  })

  it.each([
    ['/mobile-access/custom.css', 'customCssFile'],
    ['/mobile-access/custom.js', 'customScriptFile'],
    ['/mobile-access/mobile-layout.js', 'mobileLayoutFile'],
    ['/mobile-access/compat.js', 'mobileCompatibilityFile'],
  ])('checks current authorization before GET/HEAD revalidation of %s', async (path, setting) => {
    const inner = await upstream()
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-owned-revalidate-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const file = join(directory, 'asset.txt')
    await writeFile(file, 'owned content\n', 'utf8')
    const instance = await gateway(inner.port, { [setting]: file })
    const paired = await pair(instance)
    const browser = browserHeaders(instance)
    const headers = { ...browser, cookie: `${SESSION_COOKIE}=${paired.session}` }
    const first = await request(instance.address().port, path, { headers })
    expect(first.status).toBe(200)
    expect(first.headers.etag).toMatch(/^"[a-f0-9]{64}"$/u)
    const condition = `"unrelated", W/${String(first.headers.etag)}`

    for (const method of ['GET', 'HEAD']) {
      const matching = await request(instance.address().port, path, {
        method, headers: { ...headers, 'if-none-match': condition },
      })
      expect(matching.status).toBe(304)
      expect(matching.rawBody.byteLength).toBe(0)
      expect(matching.headers['cache-control']).toBe('private, no-cache')
      expect(matching.headers.etag).toBe(first.headers.etag)
      const anonymous = await request(instance.address().port, path, {
        method, headers: { ...browser, 'if-none-match': condition },
      })
      expect(anonymous.status).toBe(401)
      expect(anonymous.headers['cache-control']).toBe('no-store')
      expect(anonymous.headers.etag).toBeUndefined()
    }

    expect(await instance.access.revokeDevice(paired.deviceId)).toBe(true)
    for (const method of ['GET', 'HEAD']) {
      const revoked = await request(instance.address().port, path, {
        method, headers: { ...headers, 'if-none-match': condition },
      })
      expect(revoked.status).toBe(401)
      expect(revoked.headers['cache-control']).toBe('no-store')
      expect(revoked.headers.etag).toBeUndefined()
    }
    expect(inner.observations).toHaveLength(0)
  })

  it('keeps Session-bound start documents non-storable even for conditional requests', async () => {
    const inner = await upstream('remote-settings')
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const headers = {
      ...browserHeaders(instance), accept: 'text/html',
      cookie: `${SESSION_COOKIE}=${paired.session}`,
    }
    const first = await request(instance.address().port, '/', { headers })
    expect(first.status).toBe(200)
    expect(first.headers['cache-control']).toBe('no-store')
    expect(first.headers.etag).toBeUndefined()
    const firstView = /headers\.set\("x-dsh-mobile-view","([a-f0-9]{32})"\)/u.exec(first.body)?.[1]
    expect(firstView).toMatch(/^[a-f0-9]{32}$/u)

    const conditional = await request(instance.address().port, '/', {
      headers: { ...headers, 'if-none-match': '*', 'if-modified-since': 'Wed, 14 Oct 2026 00:00:00 GMT' },
    })
    expect(conditional.status).toBe(200)
    expect(conditional.headers['cache-control']).toBe('no-store')
    expect(conditional.headers.etag).toBeUndefined()
    const nextView = /headers\.set\("x-dsh-mobile-view","([a-f0-9]{32})"\)/u.exec(conditional.body)?.[1]
    expect(nextView).toMatch(/^[a-f0-9]{32}$/u)
    expect(nextView).not.toBe(firstView)
    const pageRequests = inner.observations.filter(entry => entry.url === '/')
    expect(pageRequests).toHaveLength(2)
    for (const observed of pageRequests) {
      expect(observed.headers['if-none-match']).toBeUndefined()
      expect(observed.headers['if-modified-since']).toBeUndefined()
    }
  })

  it('forwards plugin x-dsh-* headers on a paired write while excluding internal and account markers', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const headers = {
      ...browserHeaders(instance), accept: 'application/json', 'content-type': 'application/json',
      cookie: `${SESSION_COOKIE}=${paired.session}`,
      'x-dsh-im-connect-client': '1',
      'x-dsh-custom-marker': 'abc123',
      'x-dsh-auth-token': 'must-not-forward',
      [CSRF_HEADER]: paired.csrf,
    }
    const body = '{"channel":"im-1"}'
    const result = await request(instance.address().port, '/api/plugins/im-connect/sessions/ensure', {
      method: 'POST', headers, body,
    })
    expect(result.status).toBe(200)
    const observed = inner.observations.find(entry => entry.url === '/api/plugins/im-connect/sessions/ensure')
    expect(observed?.method).toBe('POST')
    expect(observed?.body).toBe(body)
    expect(observed?.headers['x-dsh-im-connect-client']).toBe('1')
    expect(observed?.headers['x-dsh-custom-marker']).toBe('abc123')
    expect(observed?.headers['x-dsh-auth-token']).toBeUndefined()
    expect(observed?.headers[CSRF_HEADER]).toBeUndefined()
  })

  it('forwards plugin x-dsh-* headers on a paired read while excluding internal and account markers', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const headers = {
      ...browserHeaders(instance), accept: 'application/json',
      cookie: `${SESSION_COOKIE}=${paired.session}`,
      'x-dsh-im-connect-client': '1',
      'x-dsh-custom-marker': 'abc123',
      'x-dsh-auth-token': 'must-not-forward',
      // Internal gateway markers: a read request must not relay them upstream either.
      [CSRF_HEADER]: paired.csrf,
      'x-dsh-mobile-catalog': 'miss-passthrough',
    }
    const result = await request(instance.address().port, '/api/plugins/im-connect/state', { method: 'GET', headers })
    expect(result.status).toBe(200)
    const observed = inner.observations.find(entry => entry.url === '/api/plugins/im-connect/state')
    expect(observed?.method).toBe('GET')
    expect(observed?.headers['x-dsh-im-connect-client']).toBe('1')
    expect(observed?.headers['x-dsh-custom-marker']).toBe('abc123')
    expect(observed?.headers['x-dsh-auth-token']).toBeUndefined()
    expect(observed?.headers[CSRF_HEADER]).toBeUndefined()
    expect(observed?.headers['x-dsh-mobile-catalog']).toBeUndefined()
  })

  it('forwards a duplicated plugin header as the joined value node presents instead of one arbitrary half', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const headers = {
      ...browserHeaders(instance), accept: 'application/json',
      cookie: `${SESSION_COOKIE}=${paired.session}`,
      'x-dsh-custom-marker': ['first', 'second'],
    } as unknown as Record<string, string>
    const result = await request(instance.address().port, '/api/plugins/im-connect/state', { method: 'GET', headers })
    expect(result.status).toBe(200)
    const observed = inner.observations.find(entry => entry.url === '/api/plugins/im-connect/state')
    // Node joins duplicate request headers with ', ' before the gateway reads them,
    // so sanitizeRequestHeaders never sees an array for x-dsh-* and drops no value.
    expect(observed?.headers['x-dsh-custom-marker']).toBe('first, second')
  })

  it('protects compatibility assets and refuses missing, oversized, or non-GET requests', async () => {
    const inner = await upstream()
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-compat-route-'))
    cleanups.push(async () => {
      const withinTemp = relative(tmpdir(), directory)
      if (!withinTemp || withinTemp.startsWith('..') || isAbsolute(withinTemp)) throw new Error('unsafe test cleanup path')
      await rm(directory, { recursive: true, force: true })
    })
    const mobileCompatibilityFile = join(directory, 'compat.js')
    const instance = await gateway(inner.port, { mobileCompatibilityFile })
    const paired = await pair(instance)
    const headers = { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}` }

    const anonymous = await request(instance.address().port, '/mobile-access/compat.js', { headers: browserHeaders(instance) })
    expect(anonymous.status).toBe(401)
    const crossOrigin = await request(instance.address().port, '/mobile-access/compat.js', {
      headers: { ...headers, origin: 'https://untrusted.example', 'sec-fetch-site': 'cross-site' },
    })
    expect(crossOrigin.status).toBe(403)
    const missing = await request(instance.address().port, '/mobile-access/compat.js', {
      headers: { ...headers, 'if-none-match': '*' },
    })
    expect(missing.status).toBe(503)
    expect(JSON.parse(missing.body)).toMatchObject({ error: 'mobile_frontend_unavailable' })
    await writeFile(mobileCompatibilityFile, 'x'.repeat(256 * 1024 + 1), 'utf8')
    const oversized = await request(instance.address().port, '/mobile-access/compat.js', { headers })
    expect(oversized.status).toBe(413)
    const mutation = await request(instance.address().port, '/mobile-access/compat.js', {
      method: 'POST', headers: { ...headers, [CSRF_HEADER]: paired.csrf },
    })
    expect(mutation.status).toBe(404)
    expect(inner.observations).toHaveLength(0)
  })

  it('serves the dedicated layout at the authenticated root while retaining stock metadata and escape hatch', async () => {
    const upstreamMetadata = '<link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" sizes="192x192" href="/upstream-icon.png"><link rel="icon" href="/favicon.ico">'
    const inner = await upstream('legacy', false, Buffer.alloc(0), [], undefined, undefined, 0, 0, undefined, upstreamMetadata)
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const headers = {
      ...browserHeaders(instance),
      accept: 'text/html,application/xhtml+xml',
      cookie: `${SESSION_COOKIE}=${paired.session}`,
    }

    const mobile = await request(instance.address().port, '/', { headers })
    expect(mobile.status).toBe(200)
    expect(mobile.body).toContain('window.__DSH_MOBILE_FRONTEND__="dedicated"')
    expect(mobile.body).toContain('<meta name="dsh-mobile-gateway" content="authenticated">')
    expect(mobile.body).toContain('/mobile-access/mobile-layout.js')
    expect(mobile.body).toContain('/plugins/feature.js')
    expect(mobile.body).toContain('<script src="/mobile-access/compat.js"></script>')
    expect(mobile.body).toContain('<link rel="manifest" href="/mobile-access/push/manifest.webmanifest">')
    expect(mobile.body).toContain('<link rel="apple-touch-icon" sizes="180x180" href="/mobile-access/push/icon-180.png">')
    expect(mobile.body).toContain('<link rel="apple-touch-icon" sizes="192x192" href="/mobile-access/push/icon-192.png">')
    expect(mobile.body).not.toContain('href="/manifest.webmanifest"')
    expect(mobile.body).not.toContain('/upstream-icon.png')
    expect(mobile.body).toContain('<link rel="icon" href="/favicon.ico">')
    expect(mobile.body.match(/rel="manifest"/gu)).toHaveLength(1)
    expect(mobile.body.indexOf('/mobile-access/compat.js')).toBeLessThan(mobile.body.indexOf('__DSH_BOOT__'))

    const deepLink = await request(instance.address().port, '/?sessionId=example', { headers })
    expect(deepLink.status).toBe(200)
    expect(deepLink.body).toContain('window.__DSH_MOBILE_FRONTEND__="dedicated"')
    expect(deepLink.body.indexOf('/mobile-access/compat.js')).toBeGreaterThan(0)
    expect(deepLink.body.indexOf('/mobile-access/compat.js')).toBeLessThan(deepLink.body.indexOf('__DSH_BOOT__'))

    const index = await request(instance.address().port, '/index.html?sessionId=example', {
      headers: { ...headers, 'sec-fetch-dest': 'iframe' },
    })
    expect(index.status).toBe(200)
    expect(index.body).toContain('window.__DSH_MOBILE_FRONTEND__="dedicated"')
    expect(inner.observations.map(entry => entry.url)).toContain('/?sessionId=example')
    expect(inner.observations.map(entry => entry.url)).toContain('/index.html?sessionId=example')

    const stock = await request(instance.address().port, '/?frontend=stock', { headers })
    expect(stock.status).toBe(200)
    expect(stock.body).not.toContain('__DSH_MOBILE_FRONTEND__')
    expect(stock.body).toContain('<meta name="dsh-mobile-gateway" content="authenticated">')
    expect(stock.body).toContain('/plugins/layout.js')
    expect(stock.body).toContain(upstreamMetadata)
    expect(stock.body).not.toContain('/mobile-access/push/manifest.webmanifest')
    expect(stock.body).not.toContain('/mobile-access/push/icon-192.png')
    expect(stock.body).not.toContain('/mobile-access/compat.js')
    const conditionalStock = await request(instance.address().port, '/?frontend=stock', {
      headers: { ...headers, 'if-none-match': '"old-upstream-html"', 'if-modified-since': 'Wed, 14 Oct 2026 00:00:00 GMT' },
    })
    expect(conditionalStock.status).toBe(200)
    expect(conditionalStock.body).toContain('<meta name="dsh-mobile-gateway" content="authenticated">')
    expect(inner.observations.at(-1)?.headers['if-none-match']).toBeUndefined()
    expect(inner.observations.at(-1)?.headers['if-modified-since']).toBeUndefined()
    const stockIndex = await request(instance.address().port, '/index.html?frontend=stock', { headers })
    expect(stockIndex.status).toBe(200)
    expect(stockIndex.body).toContain('<meta name="dsh-mobile-gateway" content="authenticated">')
    expect(stockIndex.body).not.toContain('__DSH_MOBILE_FRONTEND__')
    const unpairedStock = await request(instance.address().port, '/?frontend=stock', { headers: { ...headers, cookie: '' } })
    expect(unpairedStock.status).toBe(302)
    expect(unpairedStock.body).not.toContain('dsh-mobile-gateway')
  })

  it('localizes browser pairing and reauthentication pages from Accept-Language', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    await instance.access.openPairing()
    const base = browserHeaders(instance)

    const chinesePair = await request(instance.address().port, '/mobile-access/pair', {
      headers: { ...base, accept: 'text/html', 'accept-language': 'zh-CN,zh;q=0.9' },
    })
    expect(chinesePair.status).toBe(200)
    expect(chinesePair.body).toContain('<html lang="zh-CN">')
    expect(chinesePair.body).toContain('配对码')
    expect(chinesePair.headers.vary).toBe('Accept-Language, Cookie')

    const italianScript = await request(instance.address().port, '/mobile-access/pair.js', {
      headers: { ...base, accept: 'text/javascript', 'accept-language': 'it-IT' },
    })
    expect(italianScript.status).toBe(200)
    expect(italianScript.body).toContain('Abbinamento non riuscito')

    // An unsupported language falls back to English; `fr` is supported now.
    const englishLogin = await request(instance.address().port, '/mobile-access/login', {
      headers: { ...base, accept: 'text/html', 'accept-language': 'nl-NL' },
    })
    expect(englishLogin.status).toBe(200)
    expect(englishLogin.body).toContain('Reconnect this device')
  })

  it.each([
    ['en', 'zh-HK,en;q=0.8', ['Pair this device', 'Pairing failed.', 'Reconnect this device', 'The computer is unavailable.']],
    ['zh', 'en-US', ['配对此设备', '配对失败', '重新连接此设备', '电脑当前不可用']],
    ['it', 'en-US', ['Abbina questo dispositivo', 'Abbinamento non riuscito', 'Riconnetti questo dispositivo', 'Il computer non è disponibile']],
  ])('uses remembered %s across pairing and reconnect HTML and scripts', async (locale, language, copy) => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    await instance.access.openPairing()
    const headers = { ...browserHeaders(instance), 'accept-language': language as string, cookie: `dsh_ma_ui_locale=${locale}` }
    for (const [index, route] of ['pair', 'pair.js', 'login', 'login.js'].entries()) {
      const result = await request(instance.address().port, `/mobile-access/${route}`, { headers })
      expect(result.status).toBe(200)
      expect(result.body).toContain(copy![index])
      expect(result.headers['cache-control']).toBe('no-store')
      expect(result.headers.vary).toBe('Accept-Language, Cookie')
    }
    const protectedPage = await request(instance.address().port, '/', { headers: { ...headers, accept: 'text/html' } })
    expect(protectedPage.status).toBe(302)
    expect(protectedPage.body).not.toContain('dsh-mobile-gateway')
  })

  it('keeps remembered locale failures separate from authentication and browser fallback', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const authenticated = await pair(instance)
    for (const preference of ['', 'dsh_ma_ui_locale=%65n', 'dsh_ma_ui_locale=en; dsh_ma_ui_locale=it']) {
      const headers = { ...browserHeaders(instance), 'accept-language': 'zh-HK,en;q=0.8', cookie: preference }
      for (const route of ['login', 'login.js']) {
        const result = await request(instance.address().port, `/mobile-access/${route}`, { headers })
        expect(result.status).toBe(200)
        expect(result.body).toContain(route.endsWith('.js') ? '电脑当前不可用' : '重新连接此设备')
      }
      const page = await request(instance.address().port, '/', { headers: { ...headers, cookie: `${SESSION_COOKIE}=${authenticated.session}; ${preference}` } })
      expect(page.status).toBe(200)
    }
  })

  it('uses the authenticated HTTP carrier for dedicated-page uploads, but not stock pages', async () => {
    const inner = await upstream('remote-settings')
    const instance = await gateway(inner.port)
    const browser = { ...browserHeaders(instance), accept: 'text/html' }
    const anonymous = await request(instance.address().port, '/', { headers: browser })
    expect(anonymous.status).toBe(302)
    expect(anonymous.body).not.toContain('__DSH_TRANSPORT__')
    expect(anonymous.body).not.toContain('__DSH_FILE_UPLOAD__')
    expect(inner.observations).toHaveLength(0)
    const login = await request(instance.address().port, '/mobile-access/login', { headers: browser })
    expect(login.status).toBe(200)
    expect(login.body).not.toContain('__DSH_TRANSPORT__')
    expect(login.body).not.toContain('__DSH_FILE_UPLOAD__')

    const paired = await pair(instance)
    const headers = { ...browser, cookie: `${SESSION_COOKIE}=${paired.session}` }
    const dedicated = await request(instance.address().port, '/', { headers })
    expect(dedicated.status).toBe(200)
    expect(dedicated.body).toContain('window.__DSH_TRANSPORT__={fetch:')
    expect(dedicated.body).toContain('ownsHost:true')
    expect(dedicated.body).toContain('window.__DSH_FILE_UPLOAD__={fetch:')
    expect(dedicated.body).toContain('window.__DSH_MOBILE_FRONTEND__="dedicated"')
    const bootstrapStart = dedicated.body.indexOf('(()=>{if(window.__DSH_TRANSPORT__')
    const bootstrapEnd = dedicated.body.indexOf('</script>', bootstrapStart)
    expect(bootstrapStart).toBeGreaterThan(-1)
    expect(bootstrapEnd).toBeGreaterThan(bootstrapStart)
    const nativeFetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const requestHeaders = new Headers(init?.headers)
      requestHeaders.set('cookie', `${SESSION_COOKIE}=${paired.session}`)
      requestHeaders.set('origin', instance.address().origin)
      requestHeaders.set('sec-fetch-site', 'same-origin')
      return fetch(new URL(String(input), instance.address().origin), { ...init, headers: requestHeaders })
    })
    const page: {
      fetch: typeof fetch
      __DSH_FILE_UPLOAD__?: { fetch: typeof fetch }
    } = { fetch: nativeFetch }
    const pageLocation = { href: `${instance.address().origin}/`, origin: instance.address().origin }
    runInNewContext(dedicated.body.slice(bootstrapStart, bootstrapEnd), {
      window: page, document: { cookie: `${CSRF_COOKIE}=${paired.csrf}` }, location: pageLocation, Request, Headers, URL,
    })
    const uploadBody = new Blob(['%PDF-1.7\nmobile upload\n%%EOF\n'], { type: 'application/pdf' })
    const upload = await page.__DSH_FILE_UPLOAD__?.fetch('/api/session/uploadFileBinary?sessionId=test', {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: uploadBody,
    })
    expect(upload?.status).toBe(200)
    const forwarded = inner.observations.at(-1)
    expect(forwarded?.url).toBe('/api/session/uploadFileBinary?sessionId=test')
    expect(forwarded?.body).toBe('%PDF-1.7\nmobile upload\n%%EOF\n')
    expect(forwarded?.headers['content-type']).toBe('application/octet-stream')
    expect(forwarded?.headers.cookie).toBeUndefined()
    expect(forwarded?.headers[CSRF_HEADER]).toBeUndefined()
    expect(nativeFetch).toHaveBeenCalledOnce()
    const stock = await request(instance.address().port, '/?frontend=stock', { headers })
    expect(stock.status).toBe(200)
    expect(stock.body).not.toContain('__DSH_TRANSPORT__')
    expect(stock.body).not.toContain('__DSH_FILE_UPLOAD__')
    expect(stock.body).not.toContain('__DSH_MOBILE_FRONTEND__')
  })

  it('filters history through the live dedicated carrier without crossing a rebind', async () => {
    const inner = await upstream('remote-settings')
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const headers = { ...browserHeaders(instance), accept: 'text/html', cookie: `${SESSION_COOKIE}=${paired.session}` }
    const { body } = await request(instance.address().port, '/', { headers })
    const start = body.indexOf('(()=>{if(window.__DSH_TRANSPORT__')
    const end = body.indexOf('</script>', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    type Filter = (input: string, init: RequestInit, response: Response) => Promise<Response>
    const page: {
      fetch: typeof fetch
      __DSH_TRANSPORT__?: { fetch: typeof fetch; bindMobileHistory?: (filter: Filter) => () => void }
    } = { fetch: vi.fn() }
    const { origin } = instance.address()
    runInNewContext(body.slice(start, end), {
      window: page, document: { cookie: '' }, location: { origin, href: `${origin}/` }, Request, Headers, URL,
    })
    const carrier = page.__DSH_TRANSPORT__!
    expect(carrier.bindMobileHistory).toBeTypeOf('function')
    const reply = new Response('page')
    const send = vi.fn<typeof fetch>().mockResolvedValue(reply)
    page.fetch = send
    const route = 'api/session/page'
    const init = { method: 'POST', signal: new AbortController().signal }
    const first = vi.fn<Filter>()
    const unbind = carrier.bindMobileHistory!(first)
    const inFlight = carrier.fetch(route, init)
    expect(send).toHaveBeenCalledWith(route, init)
    const filtered = new Response('filtered')
    const second = vi.fn<Filter>().mockResolvedValue(filtered)
    const stop = carrier.bindMobileHistory!(second)
    unbind()
    expect(await inFlight).toBe(reply)
    expect(first).not.toHaveBeenCalled()
    expect(second).not.toHaveBeenCalled()
    expect(await carrier.fetch(route, init)).toBe(filtered)
    expect(second).toHaveBeenCalledWith(route, init, reply)
    expect(await carrier.fetch('api/session/prompt', init)).toBe(reply)
    // DSH 0.4.0-alpha.1 removed session/page and kept only session/events, so the
    // carrier has to intercept both spellings of the history page.
    expect(await carrier.fetch('api/session/events', init)).toBe(filtered)
    expect(second).toHaveBeenCalledWith('api/session/events', init, reply)
    const reason = new Error('cancelled')
    send.mockRejectedValueOnce(reason)
    await expect(carrier.fetch(route, init)).rejects.toBe(reason)
    stop()
    expect(await carrier.fetch(route, init)).toBe(reply)
    // The count is compared, not fixed: the carrier sees one call per history
    // endpoint, and an unbound filter must stop seeing any.
    const bound = second.mock.calls.length
    expect(await carrier.fetch(route, init)).toBe(reply)
    expect(second.mock.calls.length).toBe(bound)
  })

  it('serves a DSH 0.1.2 mobile application batch without the stock layout factory', async () => {
    const inner = await upstream('batched')
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-batched-layout-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const mobileLayoutFile = join(directory, 'mobile-layout.js')
    await writeFile(mobileLayoutFile, 'globalThis.__dedicatedMobileLayout = true;\n', 'utf8')
    const instance = await gateway(inner.port, { mobileLayoutFile })
    const paired = await pair(instance)
    const headers = {
      ...browserHeaders(instance),
      accept: 'text/html,application/xhtml+xml',
      cookie: `${SESSION_COOKIE}=${paired.session}`,
    }

    const mobile = await request(instance.address().port, '/', { headers })
    expect(mobile.status).toBe(200)
    const match = /"url":"(\/mobile-access\/mobile-boot\/[a-f\d]{64}\.js)"/u.exec(mobile.body)
    expect(match?.[1]).toBeDefined()
    const path = match![1]!
    expect(mobile.body).not.toContain('href="/plugins/application.js?rev=stock"')
    expect(mobile.body).toContain(`<link rel="preload" as="script" href="${path}">`)
    const batch = await request(instance.address().port, path, { headers })
    expect(batch.status).toBe(200)
    expect(batch.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(batch.headers.etag).toMatch(/^"[a-f\d]{64}"$/u)
    expect(batch.body).toContain('/plugins/renderer.js?rev=renderer')
    expect(batch.body).toContain('__dedicatedMobileLayout = true')
    expect(batch.body).toContain('/plugins/feature.js?rev=feature')
    expect(batch.body).not.toContain('/plugins/layout.js?rev=layout')
    // A merged batch only registers each module's factory
    // (`window.__ModuleLoader__.load({ id, factory })`); `require` runs at
    // materialization and dependencies resolve through `inject`, so the order of
    // the concatenated bodies carries no contract. It is canonical (entry ids
    // sorted) all the same, so the batch key and its `ETag` stay stable when
    // upstream re-lists an unchanged module set in a different order.
    expect(batch.body.indexOf('__dedicatedMobileLayout')).toBeLessThan(batch.body.indexOf('renderer.js'))
    expect(batch.body.indexOf('renderer.js')).toBeLessThan(batch.body.indexOf('feature.js'))

    const compressed = await request(instance.address().port, path, {
      headers: { ...headers, 'accept-encoding': 'gzip' },
    })
    expect(compressed.status).toBe(200)
    expect(compressed.headers['content-encoding']).toBe('gzip')
    expect(compressed.headers.vary).toBe('Accept-Encoding')
    expect(compressed.headers.etag).toMatch(/^"[a-f\d]{64}-gzip"$/u)
    expect(gunzipSync(compressed.rawBody)).toEqual(batch.rawBody)
    expect(compressed.rawBody.byteLength).toBeLessThan(batch.rawBody.byteLength)

    const compressedCached = await request(instance.address().port, path, {
      headers: {
        ...headers,
        'accept-encoding': 'gzip',
        'if-none-match': `"other", W/${String(compressed.headers.etag)}`,
      },
    })
    expect(compressedCached.status).toBe(304)
    expect(compressedCached.headers.vary).toBe('Accept-Encoding')
    expect(compressedCached.headers.etag).toBe(compressed.headers.etag)
    expect(compressedCached.headers['cache-control']).toBe('private, max-age=30, must-revalidate')
    expect(compressedCached.body).toBe('')

    const cached = await request(instance.address().port, path, {
      headers: { ...headers, 'if-none-match': String(batch.headers.etag) },
    })
    expect(cached.status).toBe(304)
    const identityWithGzipTag = await request(instance.address().port, path, {
      headers: { ...headers, 'if-none-match': String(compressed.headers.etag) },
    })
    expect(identityWithGzipTag.status).toBe(200)
    expect(identityWithGzipTag.headers.etag).toBe(batch.headers.etag)
    const gzipWithIdentityTag = await request(instance.address().port, path, {
      headers: { ...headers, 'accept-encoding': 'gzip', 'if-none-match': String(batch.headers.etag) },
    })
    expect(gzipWithIdentityTag.status).toBe(200)
    const cachedHead = await request(instance.address().port, path, {
      method: 'HEAD', headers: { ...headers, 'accept-encoding': 'gzip', 'if-none-match': '*' },
    })
    expect(cachedHead.status).toBe(304)
    expect(cachedHead.body).toBe('')
    expect(cachedHead.headers.etag).toBe(compressed.headers.etag)
    const unauthenticated = await request(instance.address().port, path, {
      headers: { ...browserHeaders(instance), 'if-none-match': '*' },
    })
    expect(unauthenticated.status).toBe(401)
    expect(inner.observations.map(observation => observation.url)).toContain('/plugins/renderer.js?rev=renderer')
    expect(inner.observations.map(observation => observation.url)).toContain('/plugins/feature.js?rev=feature')
    expect(inner.observations.map(observation => observation.url)).not.toContain('/plugins/layout.js?rev=layout')
    expect(inner.observations.map(observation => observation.url)).not.toContain('/plugins/application.js?rev=stock')
  })

  it('preserves upstream history constants in direct and merged client resources', async () => {
    const source = 'const HISTORY_PAGE_OPTIONS = { maxMessages: 500,\nturnWindow: { minMessages: 50, minTurns: 2 } };\n'
    const sourcePath = '/plugins/@deepseek-ai/dsh-api-session-controller/client.js?rev=history'
    const inner = await upstream('batched', false, Buffer.alloc(0), [], undefined, (incoming, response) => {
      if (incoming.url !== sourcePath) return false
      response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'content-length': Buffer.byteLength(source) })
      response.end(incoming.method === 'HEAD' ? undefined : source)
      return true
    }, 0, 0, (id, url) => id === 'feature' ? sourcePath : url)
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-history-bytes-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const mobileLayoutFile = join(directory, 'mobile-layout.js')
    await writeFile(mobileLayoutFile, 'globalThis.__dedicatedMobileLayout = true;\n', 'utf8')
    const instance = await gateway(inner.port, { mobileLayoutFile })
    const paired = await pair(instance)
    const headers = { ...browserHeaders(instance), accept: 'text/html', cookie: `${SESSION_COOKIE}=${paired.session}` }
    const page = await request(instance.address().port, '/', { headers })
    const batchPath = /"url":"(\/mobile-access\/mobile-boot\/[a-f\d]{64}\.js)"/u.exec(page.body)?.[1]
    expect(batchPath).toBeDefined()
    const direct = await request(instance.address().port, sourcePath, { headers })
    expect(direct.status).toBe(200)
    expect(direct.rawBody).toEqual(Buffer.from(source))
    const batch = await request(instance.address().port, batchPath!, { headers })
    expect(batch.status).toBe(200)
    expect(batch.body).toContain(source)
  })

  it('revalidates the same boot URL when an owned layout file changes', async () => {
    const inner = await upstream('batched')
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-layout-revalidation-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const mobileLayoutFile = join(directory, 'mobile-layout.js')
    await writeFile(mobileLayoutFile, 'globalThis.__layoutRevision = "first";\n', 'utf8')
    await utimes(mobileLayoutFile, new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'))
    const instance = await gateway(inner.port, { mobileLayoutFile })
    const paired = await pair(instance)
    const headers = { ...browserHeaders(instance), accept: 'text/html', cookie: `${SESSION_COOKIE}=${paired.session}` }
    const page = await request(instance.address().port, '/', { headers })
    const batchPath = /"url":"(\/mobile-access\/mobile-boot\/[a-f\d]{64}\.js)"/u.exec(page.body)?.[1]
    expect(batchPath).toBeDefined()
    const first = await request(instance.address().port, batchPath!, { headers })
    expect(first.status).toBe(200)
    expect(first.headers['cache-control']).toBe('private, max-age=30, must-revalidate')
    await writeFile(mobileLayoutFile, 'globalThis.__layoutRevision = "second";\n', 'utf8')
    await utimes(mobileLayoutFile, new Date('2020-01-02T00:00:00Z'), new Date('2020-01-02T00:00:00Z'))
    const next = await request(instance.address().port, batchPath!, { headers: { ...headers, 'if-none-match': String(first.headers.etag) } })
    expect(next.status).toBe(200)
    expect(next.headers['cache-control']).toBe('private, max-age=30, must-revalidate')
    expect(next.headers.etag).not.toBe(first.headers.etag)
    expect(next.body).toContain('globalThis.__layoutRevision = "second";')
    expect(next.body).not.toContain('globalThis.__layoutRevision = "first";')
    const current = await request(instance.address().port, batchPath!, { headers: { ...headers, 'if-none-match': String(next.headers.etag) } })
    expect(current.status).toBe(304)
  })

  it('omits an optional module from the served graph, size probes, and assembled mobile batch only', async () => {
    const inner = await upstream('batched')
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-exclusion-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const mobileLayoutFile = join(directory, 'mobile-layout.js')
    await writeFile(mobileLayoutFile, 'globalThis.__dedicatedMobileLayout = true;\n', 'utf8')
    const instance = await gateway(inner.port, { excludedClientModules: ['feature'], mobileLayoutFile })
    const paired = await pair(instance)
    const headers = {
      ...browserHeaders(instance),
      accept: 'text/html,application/xhtml+xml',
      cookie: `${SESSION_COOKIE}=${paired.session}`,
    }
    const page = await request(instance.address().port, '/', { headers })
    expect(page.status).toBe(200)
    expect(page.body).not.toContain('"id":"feature"')
    const path = /"url":"(\/mobile-access\/mobile-boot\/[a-f\d]{64}\.js)"/u.exec(page.body)?.[1]
    expect(path).toBeDefined()
    expect(page.body).not.toContain('href="/plugins/application.js?rev=stock"')
    expect(page.body).toContain(`<link rel="preload" as="script" href="${path}">`)
    const batch = await request(instance.address().port, path!, { headers })
    expect(batch.status).toBe(200)
    expect(batch.body).not.toContain('/plugins/feature.js?rev=feature')
    expect(inner.observations.map(observation => observation.url)).not.toContain('/plugins/feature.js?rev=feature')

    const stock = await request(instance.address().port, '/?frontend=stock', { headers })
    expect(stock.status).toBe(200)
    expect(stock.body).toContain('"id":"feature"')
  })

  it('reassembles a partially excluded second application batch without fetching its old preload', async () => {
    const inner = await upstream('batched', false, Buffer.alloc(0), [], undefined, undefined, 1, 2)
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-second-batch-exclusion-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const mobileLayoutFile = join(directory, 'mobile-layout.js')
    await writeFile(mobileLayoutFile, 'globalThis.__dedicatedMobileLayout = true;\n', 'utf8')
    const instance = await gateway(inner.port, { excludedClientModules: ['feature'], mobileLayoutFile })
    const paired = await pair(instance)
    const headers = {
      ...browserHeaders(instance), accept: 'text/html', cookie: `${SESSION_COOKIE}=${paired.session}`,
    }
    const page = await request(instance.address().port, '/', { headers })
    expect(page.status).toBe(200)
    expect(page.body).not.toContain('"id":"feature"')
    expect(page.body).not.toContain('href="/plugins/application.js?rev=stock"')
    expect(page.body).not.toContain('href="/plugins/application-2.js?rev=stock"')
    const paths = [...page.body.matchAll(/"url":"(\/mobile-access\/mobile-boot\/[a-f\d]{64}\.js)"/gu)].map(match => match[1]!)
    expect(paths).toHaveLength(2)
    const bodies: string[] = []
    for (const path of paths) {
      expect(page.body).toContain(`<link rel="preload" as="script" href="${path}">`)
      const batch = await request(instance.address().port, path, { headers })
      expect(batch.status).toBe(200)
      expect(batch.body).not.toContain('/plugins/feature.js?rev=feature')
      bodies.push(batch.body)
    }
    expect(bodies.some(body => body.includes('/plugins/feature-0.js?rev=feature-0'))).toBe(true)
    expect(bodies.some(body => body.includes('__dedicatedMobileLayout = true'))).toBe(true)
    expect(inner.observations.map(observation => observation.url)).toContain('/plugins/feature-0.js?rev=feature-0')
    expect(inner.observations.map(observation => observation.url)).not.toContain('/plugins/feature.js?rev=feature')
    expect(inner.observations.map(observation => observation.url)).not.toContain('/plugins/application-2.js?rev=stock')
  })

  it('offers recovery for a missing profile-selected module without serving a partial boot graph', async () => {
    const inner = await upstream('batched')
    const instance = await gateway(inner.port, { excludedClientModules: ['feature-missing'] })
    const paired = await pair(instance)
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    try {
      const headers = { ...browserHeaders(instance), accept: 'text/html', cookie: `${SESSION_COOKIE}=${paired.session}` }
      const page = await request(instance.address().port, '/', { headers })
      expect(page.status).toBe(200)
      expect(page.headers['content-type']).toContain('text/html')
      expect(page.headers['cache-control']).toBe('no-store')
      expect(page.headers['x-frame-options']).toBe('DENY')
      expect(page.body).toContain('id="load-all-modules"')
      expect(page.body).not.toContain('__DSH_BOOT__')
      expect(page.body).not.toContain('feature-missing')
      expect(page.body).not.toContain(paired.session)
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('module feature-missing is not installed'), {
        code: 'DSH_MOBILE_MODULE_EXCLUSION_INVALID',
      })
      const repeated = await request(instance.address().port, '/', { headers })
      expect(repeated.status).toBe(200)
      expect(repeated.body).toContain('id="load-all-modules"')
      expect(warning).toHaveBeenCalledTimes(1)
    } finally {
      warning.mockRestore()
    }
  })

  it('keeps its merged plans available while overflow modules use individual resources', async () => {
    const inner = await upstream('batched', false, Buffer.alloc(0), [], undefined, undefined, 30)
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-boot-budget-availability-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const mobileLayoutFile = join(directory, 'mobile-layout.js')
    await writeFile(mobileLayoutFile, 'globalThis.__availableMobileLayout = true;\n')
    const instance = await gateway(inner.port, { mobileLayoutFile })
    Object.defineProperty(instance, 'upstreamBundleSize', { value: async () => 5 * 1024 * 1024 })
    const paired = await pair(instance)
    const headers = { ...browserHeaders(instance), accept: 'text/html', cookie: `${SESSION_COOKIE}=${paired.session}` }
    const page = await request(instance.address().port, '/', {
      headers,
    })
    expect(page.status).toBe(200)
    const assignment = /globalThis\["__DSH_BOOT__"\]\s*=\s*(\{.*\});/u.exec(page.body)
    expect(assignment?.[1]).toBeDefined()
    const graph = JSON.parse(assignment![1]!) as {
      entries: Array<{ id: string }>; batches: Array<{ url: string; entries: string[] }>
    }
    expect(graph.batches.flatMap(batch => batch.entries).sort()).toEqual(graph.entries.map(entry => entry.id).sort())
    const merged = graph.batches.filter(batch => batch.url.startsWith('/mobile-access/mobile-boot/'))
    expect(merged).toHaveLength(16)
    expect(graph.batches.some(batch => batch.url.startsWith('/plugins/') && batch.entries.length === 1)).toBe(true)
    for (const batch of merged) expect((await request(instance.address().port, batch.url, { headers })).status).toBe(200)
  })

  it('keeps the mobile boot resource and ETag stable when upstream batch entries reorder', async () => {
    const inner = await upstream('batched')
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-batch-order-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const mobileLayoutFile = join(directory, 'mobile-layout.js')
    await writeFile(mobileLayoutFile, 'globalThis.__dedicatedMobileLayout = true;\n', 'utf8')

    const firstGateway = await gateway(inner.port, { mobileLayoutFile })
    const firstPairing = await pair(firstGateway)
    const firstHeaders = {
      ...browserHeaders(firstGateway),
      accept: 'text/html,application/xhtml+xml',
      cookie: `${SESSION_COOKIE}=${firstPairing.session}`,
    }
    const firstPage = await request(firstGateway.address().port, '/', { headers: firstHeaders })
    const firstPath = /"url":"(\/mobile-access\/mobile-boot\/[a-f\d]{64}\.js)"/u.exec(firstPage.body)?.[1]
    expect(firstPath).toBeDefined()
    const firstBatch = await request(firstGateway.address().port, firstPath!, { headers: firstHeaders })
    expect(firstBatch.status).toBe(200)

    inner.setBatchEntriesReversed(true)
    const secondGateway = await gateway(inner.port, { mobileLayoutFile })
    const secondPairing = await pair(secondGateway)
    const secondHeaders = {
      ...browserHeaders(secondGateway),
      accept: 'text/html,application/xhtml+xml',
      cookie: `${SESSION_COOKIE}=${secondPairing.session}`,
    }
    const secondPage = await request(secondGateway.address().port, '/', { headers: secondHeaders })
    const secondPath = /"url":"(\/mobile-access\/mobile-boot\/[a-f\d]{64}\.js)"/u.exec(secondPage.body)?.[1]
    expect(secondPath).toBe(firstPath)
    const cached = await request(secondGateway.address().port, secondPath!, {
      headers: { ...secondHeaders, 'if-none-match': String(firstBatch.headers.etag) },
    })
    expect(cached.status).toBe(304)
    expect(cached.rawBody).toHaveLength(0)
    const secondBatch = await request(secondGateway.address().port, secondPath!, { headers: secondHeaders })
    expect(secondBatch.status).toBe(200)
    expect(secondBatch.rawBody).toEqual(firstBatch.rawBody)
    expect(secondBatch.headers.etag).toBe(firstBatch.headers.etag)
  })

  it('serves a DSH 0.1.7 mobile application batch with document-relative plugin URLs', async () => {
    const inner = await upstream('batched-relative')
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-relative-layout-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const mobileLayoutFile = join(directory, 'mobile-layout.js')
    await writeFile(mobileLayoutFile, 'globalThis.__dedicatedMobileLayout = true;\n', 'utf8')
    const instance = await gateway(inner.port, { mobileLayoutFile })
    const paired = await pair(instance)
    const headers = {
      ...browserHeaders(instance),
      accept: 'text/html,application/xhtml+xml',
      cookie: `${SESSION_COOKIE}=${paired.session}`,
    }

    const mobile = await request(instance.address().port, '/', { headers })
    expect(mobile.status).toBe(200)
    const path = /"url":"(\/mobile-access\/mobile-boot\/[a-f\d]{64}\.js)"/u.exec(mobile.body)?.[1]
    expect(path).toBeDefined()
    const batch = await request(instance.address().port, path!, { headers })
    expect(batch.status).toBe(200)
    expect(batch.body).toContain('/plugins/??@deepseek-ai/dsh-client-ui-renderer/client.js&rev=renderer')
    expect(batch.body).toContain('__dedicatedMobileLayout = true')
    expect(batch.body).toContain('/plugins/??feature/client.js&rev=feature')
    expect(batch.body).not.toContain('/plugins/??@deepseek-ai/dsh-client-ui-layout/client.js&rev=layout')
    expect(inner.observations.filter(entry => entry.headers['x-dsh-mobile-size-probe'] === '1').map(entry => entry.url))
      .toContain('/plugins/??@deepseek-ai/dsh-client-ui-renderer/client.js&rev=renderer')
  })

  it('does not pass through a document-relative plugin URL that escapes /plugins', async () => {
    const inner = await upstream('batched-relative-invalid')
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-invalid-layout-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const mobileLayoutFile = join(directory, 'mobile-layout.js')
    await writeFile(mobileLayoutFile, 'globalThis.__dedicatedMobileLayout = true;\n', 'utf8')
    const instance = await gateway(inner.port, { mobileLayoutFile })
    const paired = await pair(instance)
    const headers = {
      ...browserHeaders(instance),
      accept: 'text/html,application/xhtml+xml',
      cookie: `${SESSION_COOKIE}=${paired.session}`,
    }

    const mobile = await request(instance.address().port, '/', { headers })
    expect(mobile.status).toBe(200)
    const path = /"url":"(\/mobile-access\/mobile-boot\/[a-f\d]{64}\.js)"/u.exec(mobile.body)?.[1]
    expect(path).toBeDefined()
    const batch = await request(instance.address().port, path!, { headers })
    expect(batch.status).toBe(502)
    expect(inner.observations.map(entry => entry.url)).not.toContain('/api/secret')
  })

  it('does not retry a deterministic bundle response and permits the next assembly to recover', async () => {
    let rejectRenderer = true
    const fixture = await mobileBatchFixture((incoming, response) => {
      if (incoming.headers['x-dsh-mobile-size-probe'] !== undefined) return false
      if (!rejectRenderer || incoming.method !== 'GET' || incoming.url !== '/plugins/renderer.js?rev=renderer') return false
      response.writeHead(503, { 'content-type': 'text/plain' })
      response.end('temporarily unavailable')
      return true
    })

    const failed = await request(fixture.instance.address().port, fixture.path, { headers: fixture.headers })
    expect(failed.status).toBe(502)
    expect(JSON.parse(failed.body)).toEqual({ error: 'upstream_unavailable' })
    expect(fixture.inner.observations.filter(entry => entry.method === 'GET' && entry.headers['x-dsh-mobile-size-probe'] === undefined && entry.url === '/plugins/renderer.js?rev=renderer')).toHaveLength(1)

    rejectRenderer = false
    const recovered = await request(fixture.instance.address().port, fixture.path, { headers: fixture.headers })
    expect(recovered.status).toBe(200)
    expect(recovered.body).toContain('/plugins/renderer.js?rev=renderer')
    expect(fixture.inner.observations.filter(entry => entry.method === 'GET' && entry.headers['x-dsh-mobile-size-probe'] === undefined && entry.url === '/plugins/renderer.js?rev=renderer')).toHaveLength(2)
  })

  it('retries a transient upstream reset while assembling a mobile batch', async () => {
    let resetRenderer = true
    const fixture = await mobileBatchFixture((incoming) => {
      if (incoming.headers['x-dsh-mobile-size-probe'] !== undefined) return false
      if (!resetRenderer || incoming.method !== 'GET' || incoming.url !== '/plugins/renderer.js?rev=renderer') return false
      resetRenderer = false
      incoming.socket.destroy()
      return true
    })

    const batch = await request(fixture.instance.address().port, fixture.path, { headers: fixture.headers })
    expect(batch.status).toBe(200)
    expect(batch.body).toContain('/plugins/renderer.js?rev=renderer')
    expect(fixture.inner.observations.filter(entry => entry.method === 'GET' && entry.headers['x-dsh-mobile-size-probe'] === undefined && entry.url === '/plugins/renderer.js?rev=renderer')).toHaveLength(2)
  })

  it('reuses one in-flight assembly for concurrent mobile batch requests', async () => {
    let releaseBundles!: () => void
    const bundlesReleased = new Promise<void>(resolve => { releaseBundles = resolve })
    const fixture = await mobileBatchFixture(async (incoming) => {
      if (incoming.headers['x-dsh-mobile-size-probe'] !== undefined || incoming.method !== 'GET') return false
      await bundlesReleased
      return false
    })

    const first = beginRequest(fixture.instance.address().port, fixture.path, { headers: fixture.headers })
    await vi.waitFor(() => {
      expect(fixture.inner.observations.filter(entry => entry.method === 'GET' && entry.headers['x-dsh-mobile-size-probe'] === undefined && entry.url.startsWith('/plugins/'))).toHaveLength(2)
    })
    const second = beginRequest(fixture.instance.address().port, fixture.path, { headers: fixture.headers })
    await vi.waitFor(() => { expect(activeRequestCount(fixture.instance)).toBe(2) })

    releaseBundles()
    const [firstResult, secondResult] = await Promise.all([first.result, second.result])
    expect(firstResult.status).toBe(200)
    expect(secondResult.status).toBe(200)
    expect(secondResult.rawBody).toEqual(firstResult.rawBody)
    expect(fixture.inner.observations.filter(entry => entry.method === 'GET' && entry.headers['x-dsh-mobile-size-probe'] === undefined && entry.url.startsWith('/plugins/'))).toHaveLength(2)
  })

  it('keeps a shared mobile batch assembly alive when its first requester disconnects', async () => {
    let releaseBundles!: () => void
    const bundlesReleased = new Promise<void>(resolve => { releaseBundles = resolve })
    const fixture = await mobileBatchFixture(async (incoming) => {
      if (incoming.headers['x-dsh-mobile-size-probe'] !== undefined || incoming.method !== 'GET') return false
      await bundlesReleased
      return false
    })

    const first = beginRequest(fixture.instance.address().port, fixture.path, { headers: fixture.headers })
    await vi.waitFor(() => {
      expect(fixture.inner.observations.filter(entry => entry.method === 'GET' && entry.headers['x-dsh-mobile-size-probe'] === undefined && entry.url.startsWith('/plugins/'))).toHaveLength(2)
    })
    first.outgoing.destroy(new Error('test requester disconnected'))
    await first.result.catch(() => undefined)
    await vi.waitFor(() => { expect(activeRequestCount(fixture.instance)).toBe(0) })

    const second = beginRequest(fixture.instance.address().port, fixture.path, { headers: fixture.headers })
    await vi.waitFor(() => { expect(activeRequestCount(fixture.instance)).toBe(1) })
    releaseBundles()
    const result = await second.result
    expect(result.status).toBe(200)
    expect(result.body).toContain('/plugins/renderer.js?rev=renderer')
    expect(fixture.inner.observations.filter(entry => entry.method === 'GET' && entry.headers['x-dsh-mobile-size-probe'] === undefined && entry.url.startsWith('/plugins/'))).toHaveLength(2)
  })

  it('aborts an assembly during retry teardown without issuing another upstream request', async () => {
    let reportReset!: () => void
    const resetObserved = new Promise<void>(resolve => { reportReset = resolve })
    const fixture = await mobileBatchFixture((incoming) => {
      if (incoming.headers['x-dsh-mobile-size-probe'] !== undefined || incoming.method !== 'GET' || incoming.url !== '/plugins/renderer.js?rev=renderer') return false
      reportReset()
      incoming.socket.destroy()
      return true
    })

    const pending = beginRequest(fixture.instance.address().port, fixture.path, { headers: fixture.headers })
    await resetObserved
    const assembly = activeMobileBatchTask(fixture.instance)
    expect(assembly).toBeDefined()
    await fixture.instance.close()
    await expect(assembly).rejects.toBeDefined()
    await pending.result.catch(() => undefined)
    expect(fixture.inner.observations.filter(entry => entry.method === 'GET' && entry.headers['x-dsh-mobile-size-probe'] === undefined && entry.url === '/plugins/renderer.js?rev=renderer')).toHaveLength(1)
  })

  it('passes an oversized entry through its own batch while merging the rest', async () => {
    const layoutId = '@deepseek-ai/dsh-client-ui-layout'
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-oversized-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const mobileLayoutFile = join(directory, 'mobile-layout.js')
    await writeFile(mobileLayoutFile, 'globalThis.__dedicatedMobileLayout = true;\n', 'utf8')
    const oversizedBytes = 9 * 1024 * 1024
    const graph = {
      rev: 'stock',
      entries: [
        { id: 'small', url: '/plugins/small.js?rev=small', rev: 'small' },
        { id: 'huge', url: '/plugins/huge.js?rev=huge', rev: 'huge' },
        { id: layoutId, url: '/plugins/layout.js?rev=layout', rev: 'layout', inject: ['@deepseek-ai/dsh-client-locale', '@deepseek-ai/dsh-client-ui-renderer', '@deepseek-ai/dsh-client-ui-session', '@deepseek-ai/dsh-client-ui-theme'] },
        { id: 'feature', url: '/plugins/feature.js?rev=feature', rev: 'feature' },
      ],
      batches: [{ phase: 'application', url: '/plugins/application.js?rev=stock', rev: 'stock-batch', entries: ['small', 'huge', layoutId, 'feature'] }],
    }
    const inner = createServer((incoming, response) => {
      if (incoming.url === '/' && incoming.headers.accept?.includes('text/html')) {
        const body = `<!doctype html><html><head><script>globalThis["__DSH_BOOT__"] = ${JSON.stringify(graph)};</script></head><body></body></html>`
        response.writeHead(200, { 'content-type': 'text/html', 'content-length': Buffer.byteLength(body) })
        response.end(body)
        return
      }
      if (incoming.url === '/plugins/huge.js?rev=huge' && incoming.headers['x-dsh-mobile-size-probe'] !== undefined) {
        response.writeHead(200, { 'content-type': 'text/javascript' })
        response.end(Buffer.alloc(oversizedBytes, 0x78))
        return
      }
      if (incoming.url?.startsWith('/plugins/') === true) {
        const body = `globalThis.__loadedMobile = ${JSON.stringify(incoming.url)};\n`
        response.writeHead(200, { 'content-type': 'text/javascript', 'content-length': Buffer.byteLength(body) })
        response.end(body)
        return
      }
      response.writeHead(404)
      response.end()
    })
    const port = await listen(inner)
    cleanups.push(() => closeServer(inner))
    const instance = await gateway(port, { mobileLayoutFile })
    const paired = await pair(instance)
    const headers = {
      ...browserHeaders(instance),
      accept: 'text/html,application/xhtml+xml',
      cookie: `${SESSION_COOKIE}=${paired.session}`,
    }

    const mobile = await request(instance.address().port, '/', { headers })
    expect(mobile.status).toBe(200)
    const bootMatch = /globalThis\["__DSH_BOOT__"\]\s*=\s*(\{.*\});/u.exec(mobile.body)
    expect(bootMatch?.[1]).toBeDefined()
    const rewritten = JSON.parse(bootMatch![1]!) as { entries: Array<{ id: string; url: string }>; batches: Array<{ phase: string; url: string; entries: string[] }> }
    const rows = rewritten.batches.filter(batch => batch.phase === 'application')
    const merged = rows.find(row => row.url.startsWith('/mobile-access/mobile-boot/'))
    const solo = rows.find(row => row.url === '/plugins/huge.js?rev=huge')
    expect(merged?.entries).toEqual(expect.arrayContaining(['small', layoutId, 'feature']))
    expect(merged?.entries).not.toContain('huge')
    expect(solo?.entries).toEqual(['huge'])
    expect(solo?.url).toBe('/plugins/huge.js?rev=huge')

    const batch = await request(instance.address().port, merged!.url, { headers })
    expect(batch.status).toBe(200)
    expect(batch.body).toContain('/plugins/small.js?rev=small')
    expect(batch.body).toContain('__dedicatedMobileLayout = true')
    expect(batch.body).toContain('/plugins/feature.js?rev=feature')
    expect(batch.body).not.toContain('/plugins/huge.js?rev=huge')
  })

  it('retries a transient upstream reset when proxying a pass-through client bundle', async () => {
    const layoutId = '@deepseek-ai/dsh-client-ui-layout'
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-passthrough-retry-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const mobileLayoutFile = join(directory, 'mobile-layout.js')
    await writeFile(mobileLayoutFile, 'globalThis.__dedicatedMobileLayout = true;\n', 'utf8')
    const oversizedBytes = 9 * 1024 * 1024
    let resetNext = true
    const passthroughObservations: string[] = []
    const graph = {
      rev: 'stock',
      entries: [
        { id: layoutId, url: '/plugins/layout.js?rev=layout', rev: 'layout', inject: ['@deepseek-ai/dsh-client-locale', '@deepseek-ai/dsh-client-ui-renderer', '@deepseek-ai/dsh-client-ui-session', '@deepseek-ai/dsh-client-ui-theme'] },
        { id: 'huge', url: '/plugins/huge.js?rev=huge', rev: 'huge' },
      ],
      batches: [{ phase: 'application', url: '/plugins/application.js?rev=stock', rev: 'stock-batch', entries: [layoutId, 'huge'] }],
    }
    const inner = createServer((incoming, response) => {
      if (incoming.url === '/' && incoming.headers.accept?.includes('text/html')) {
        const body = `<!doctype html><html><head><script>globalThis["__DSH_BOOT__"] = ${JSON.stringify(graph)};</script></head><body></body></html>`
        response.writeHead(200, { 'content-type': 'text/html', 'content-length': Buffer.byteLength(body) })
        response.end(body)
        return
      }
      if (incoming.url === '/plugins/huge.js?rev=huge' && incoming.headers['x-dsh-mobile-size-probe'] !== undefined) {
        response.writeHead(200, { 'content-type': 'text/javascript' })
        response.end(Buffer.alloc(oversizedBytes, 0x78))
        return
      }
      if (incoming.url === '/plugins/huge.js?rev=huge' && incoming.method === 'GET') {
        passthroughObservations.push('GET')
        if (resetNext) {
          resetNext = false
          incoming.socket.destroy()
          return
        }
        const body = 'globalThis.__loadedHuge = true;\n'
        response.writeHead(200, { 'content-type': 'text/javascript', 'content-length': Buffer.byteLength(body) })
        response.end(body)
        return
      }
      if (incoming.url?.startsWith('/plugins/') === true) {
        const body = `globalThis.__loadedMobile = ${JSON.stringify(incoming.url)};\n`
        response.writeHead(200, { 'content-type': 'text/javascript', 'content-length': Buffer.byteLength(body) })
        response.end(body)
        return
      }
      response.writeHead(404)
      response.end()
    })
    const port = await listen(inner)
    cleanups.push(() => closeServer(inner))
    const instance = await gateway(port, { mobileLayoutFile })
    const paired = await pair(instance)
    const headers = {
      ...browserHeaders(instance),
      accept: 'text/html,application/xhtml+xml',
      cookie: `${SESSION_COOKIE}=${paired.session}`,
    }

    const mobile = await request(instance.address().port, '/', { headers })
    expect(mobile.status).toBe(200)
    const passthrough = await request(instance.address().port, '/plugins/huge.js?rev=huge', {
      headers: { ...headers, accept: '*/*' },
    })
    expect(passthrough.status).toBe(200)
    expect(passthrough.body).toContain('__loadedHuge = true')
    expect(passthroughObservations).toEqual(['GET', 'GET'])
  })

  it('retries a transient upstream reset when proxying a hashed asset', async () => {
    let resetNext = true
    const assetObservations: string[] = []
    const inner = createServer((incoming, response) => {
      if (incoming.url === '/assets/index-5SrrfWpU.js' && incoming.method === 'GET') {
        assetObservations.push('GET')
        if (resetNext) {
          resetNext = false
          incoming.socket.destroy()
          return
        }
        const body = 'globalThis.__loadedAsset = true;\n'
        response.writeHead(200, { 'content-type': 'text/javascript', 'content-length': Buffer.byteLength(body) })
        response.end(body)
        return
      }
      response.writeHead(404)
      response.end()
    })
    const port = await listen(inner)
    cleanups.push(() => closeServer(inner))
    const instance = await gateway(port)
    const paired = await pair(instance)
    const headers = {
      ...browserHeaders(instance),
      accept: '*/*',
      cookie: `${SESSION_COOKIE}=${paired.session}`,
    }

    const asset = await request(instance.address().port, '/assets/index-5SrrfWpU.js', { headers })
    expect(asset.status).toBe(200)
    expect(asset.body).toContain('__loadedAsset = true')
    expect(assetObservations).toEqual(['GET', 'GET'])
  })

  it.each(['stock', 'navigation-aware'] as const)('keeps the %s upstream browser-auth cookie inside the authenticated mobile gateway', async mode => {
    const inner = await upstream('batched', mode === 'stock' ? true : navigationAwareCookieExchange)
    const authenticatedUrl = `http://127.0.0.1:${String(inner.port)}/?token=${UPSTREAM_LAUNCH_TOKEN}`
    const instance = await gateway(inner.port, {}, undefined, authenticatedUrl)
    const paired = await pair(instance)
    const headers = {
      ...browserHeaders(instance),
      accept: 'text/html,application/xhtml+xml',
      cookie: `${SESSION_COOKIE}=${paired.session}`,
    }

    const mobile = await request(instance.address().port, '/', { headers })
    expect(mobile.status).toBe(200)
    expect(mobile.headers['set-cookie']).toBeUndefined()
    const asset = await request(instance.address().port, '/assets/app.js', { headers })
    expect(asset.status).toBe(200)
    expect(asset.headers['set-cookie']).toBeUndefined()
    const opened = await openWebSocket(instance, '/api/remote.mux', paired.session)
    expect(opened.response).toContain('101 Switching Protocols')
    opened.socket.destroy()

    expect(inner.observations.filter(observation => observation.url?.includes('token=')).length).toBe(1)
    expect(inner.observations.find(observation => observation.url.includes('token='))?.headers['sec-fetch-mode']).toBe('same-origin')
    for (const observed of inner.observations.filter(observation => !observation.url.includes('token='))) {
      expect(observed.headers.cookie).toBe(UPSTREAM_BROWSER_COOKIE)
    }
    expect(inner.upgradeObservations).toHaveLength(1)
    expect(inner.upgradeObservations[0]?.cookie).toBe(UPSTREAM_BROWSER_COOKIE)
  })

  it('distinguishes a navigation bounce from a non-navigation upstream cookie exchange', async () => {
    const inner = await upstream('legacy', navigationAwareCookieExchange)
    const path = `/?token=${UPSTREAM_LAUNCH_TOKEN}`
    const headers = { host: `127.0.0.1:${String(inner.port)}`, accept: 'text/html' }
    const navigation = await request(inner.port, path, { headers })
    expect(navigation.status).toBe(200)
    expect(navigation.body).toContain('http-equiv="refresh"')
    expect(navigation.headers['set-cookie']?.[0]).toContain(UPSTREAM_BROWSER_COOKIE)
    const exchange = await request(inner.port, path, { headers: { ...headers, 'sec-fetch-mode': 'same-origin' } })
    expect(exchange.status).toBe(303)
    expect(exchange.body).toBe('')
    expect(exchange.headers['set-cookie']?.[0]).toContain(UPSTREAM_BROWSER_COOKIE)
  })

  it.each([
    { label: 'an unexpected HTML 200 with a valid-looking cookie', status: 200, cookie: `${UPSTREAM_BROWSER_COOKIE}; Max-Age=1800` },
    { label: 'a 303 without a cookie', status: 303, cookie: undefined },
    { label: 'a malformed cookie pair', status: 303, cookie: 'not-a-cookie; Max-Age=1800' },
    { label: 'a cookie without Max-Age', status: 303, cookie: UPSTREAM_BROWSER_COOKIE },
    { label: 'an expired cookie', status: 303, cookie: `${UPSTREAM_BROWSER_COOKIE}; Max-Age=0` },
    { label: 'an overflowing cookie expiry', status: 303, cookie: `${UPSTREAM_BROWSER_COOKIE}; Max-Age=999999999999999999999` },
    { label: 'a 401 even when it supplies a cookie', status: 401, cookie: `${UPSTREAM_BROWSER_COOKIE}; Max-Age=1800` },
    { label: 'a 403 even when it supplies a cookie', status: 403, cookie: `${UPSTREAM_BROWSER_COOKIE}; Max-Age=1800` },
  ])('rejects upstream cookie exchange with $label', async ({ status, cookie }) => {
    const inner = await upstream('legacy', (_incoming, response) => {
      response.writeHead(status, { 'content-type': 'text/html', ...(cookie === undefined ? {} : { 'set-cookie': cookie }) })
      response.end('<!doctype html><title>Authentication did not complete</title>')
    })
    const authenticatedUrl = `http://127.0.0.1:${String(inner.port)}/?token=${UPSTREAM_LAUNCH_TOKEN}`
    const instance = await gateway(inner.port, {}, undefined, authenticatedUrl)
    const paired = await pair(instance)
    const result = await request(instance.address().port, '/api/exchange-probe', {
      headers: { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}` },
    })
    expect(result.status).toBe(502)
    expect(JSON.parse(result.body)).toEqual({ error: 'upstream_unavailable' })
    expect(result.headers['set-cookie']).toBeUndefined()
    expect(inner.observations).toHaveLength(1)
    expect(inner.observations[0]?.headers['sec-fetch-mode']).toBe('same-origin')
  })

  it('shares one held upstream cookie exchange across admitted requests and reuses the cookie', async () => {
    let entered!: () => void
    let release!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    const inner = await upstream('legacy', async (incoming, response) => {
      entered()
      await held
      navigationAwareCookieExchange(incoming, response)
    })
    const authenticatedUrl = `http://127.0.0.1:${String(inner.port)}/?token=${UPSTREAM_LAUNCH_TOKEN}`
    const instance = await gateway(inner.port, {}, undefined, authenticatedUrl)
    cleanups.push(async () => { release() })
    const paired = await pair(instance)
    const authorize = vi.spyOn(instance.access, 'authorizeSession')
    cleanups.push(async () => { authorize.mockRestore() })
    const headers = { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}` }
    const requests = Promise.all(['/api/first', '/api/second', '/api/third'].map(path => request(instance.address().port, path, { headers })))
    void requests.catch(() => {})
    await started
    await vi.waitFor(() => { expect(authorize).toHaveBeenCalledTimes(3) })
    expect(inner.observations).toHaveLength(1)
    release()
    expect((await requests).map(result => result.status)).toEqual([200, 200, 200])
    const later = await request(instance.address().port, '/api/later', { headers })
    expect(later.status).toBe(200)
    expect(inner.observations.filter(observation => observation.url.includes('token='))).toHaveLength(1)
    for (const observation of inner.observations.filter(observation => !observation.url.includes('token='))) {
      expect(observation.headers.cookie).toBe(UPSTREAM_BROWSER_COOKIE)
    }
  })

  it('redeems a late launch URL without restarting the paired gateway', async () => {
    const inner = await upstream('batched', true)
    let login: string | undefined
    const instance = await gateway(inner.port, {}, undefined, () => login)
    const paired = await pair(instance)
    const headers = { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}` }
    const before = await request(instance.address().port, '/', { headers })
    expect(before.status).toBe(502)
    expect(inner.observations.filter(({ url }) => url.includes('token='))).toHaveLength(0)

    login = `http://127.0.0.1:${String(inner.port)}/?token=${UPSTREAM_LAUNCH_TOKEN}`
    const after = await request(instance.address().port, '/', { headers })
    expect(after.status).toBe(200)
    expect(after.headers['set-cookie']).toBeUndefined()
    login = undefined
    const cached = await request(instance.address().port, '/assets/app.js', { headers })
    expect(cached.status).toBe(200)
    expect(inner.observations.filter(({ url }) => url.includes('token='))).toHaveLength(1)
  })

  it('hides launch URL provider exceptions and does not contact the upstream', async () => {
    const inner = await upstream('legacy', true)
    let resolutions = 0
    const instance = await gateway(inner.port, {}, undefined, () => {
      resolutions += 1
      throw new Error('private provider details')
    })
    const paired = await pair(instance)
    const result = await request(instance.address().port, '/api/exchange-probe', {
      headers: { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}` },
    })
    expect(result.status).toBe(502)
    expect(JSON.parse(result.body)).toEqual({ error: 'upstream_unavailable' })
    expect(resolutions).toBe(1)
    expect(inner.observations).toEqual([])
  })

  it('retries a rejected upstream cookie exchange only when another caller explicitly requests access', async () => {
    let exchanges = 0
    const inner = await upstream('legacy', (incoming, response) => {
      exchanges += 1
      if (exchanges === 1) { response.writeHead(401); response.end(); return }
      navigationAwareCookieExchange(incoming, response)
    })
    const authenticatedUrl = `http://127.0.0.1:${String(inner.port)}/?token=${UPSTREAM_LAUNCH_TOKEN}`
    const instance = await gateway(inner.port, {}, undefined, authenticatedUrl)
    const paired = await pair(instance)
    const headers = { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}` }
    const failed = await request(instance.address().port, '/api/first', { headers })
    expect(failed.status).toBe(502)
    expect(exchanges).toBe(1)
    const retried = await request(instance.address().port, '/api/retry', { headers })
    expect(retried.status).toBe(200)
    expect(exchanges).toBe(2)
  })

  it('keeps pairing and device management on a loopback Host-fenced route', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const route = instance.localAdminRoute()
    const adminServer = createServer((incoming, response) => {
      void route.handler(incoming, response)
    })
    const adminPort = await listen(adminServer)
    cleanups.push(() => closeServer(adminServer))
    const host = `127.0.0.1:${String(adminPort)}`

    const rebound = await request(adminPort, '/api/mobile-access/status', {
      headers: { host: 'attacker.example' },
    })
    expect(rebound.status).toBe(403)
    const opened = await request(adminPort, '/api/mobile-access/pairing/open', {
      method: 'POST',
      headers: { host, origin: `http://${host}`, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: '{}',
    })
    expect(opened.status).toBe(201)
    const pairing = JSON.parse(opened.body) as { token: string; appKey: string; pairUrl: string; appPairUrl: string; qrSvg?: string }
    expect(pairing.token).toMatch(/^[\w-]{43}$/)
    expect(pairing.appKey).toBe(`dsh1.${instance.config.instanceId}.${pairing.token}`)
    expect(pairing.pairUrl).toBe(`${instance.address().origin}/mobile-access/pair#instance=${instance.config.instanceId}&token=${pairing.token}`)
    expect(pairing.pairUrl).not.toContain(`?token=${pairing.token}`)
    expect(pairing.appPairUrl).toBe(pairing.pairUrl)
    expect(pairing.qrSvg).toContain('<svg')

    const paired = await request(instance.address().port, '/mobile-access/auth/pair', {
      method: 'POST',
      headers: {
        ...browserHeaders(instance),
        'content-type': 'application/json',
        // A phone's browser names the platform and the browser; the name field is optional and
        // almost never filled, so this header is what the device list has to work from.
        'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15'
          + ' (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      },
      body: JSON.stringify({ token: pairing.token, label: 'Managed phone' }),
    })
    expect(paired.status).toBe(201)
    const pairedBody = JSON.parse(paired.body) as { deviceId: string }
    const listed = await request(adminPort, '/api/mobile-access/devices', { headers: { host } })
    expect(listed.status).toBe(200)
    expect(listed.body).toContain('Managed phone')
    // The description is recorded even when a name was supplied, so the row can show both.
    const listedBody = JSON.parse(listed.body) as { devices: { label: string, client?: string }[] }
    expect(listedBody.devices.find(device => device.label === 'Managed phone')?.client)
      .toBe('iPhone · Safari')
    expect(listed.body).not.toContain('tokenDigest')
    expect(listed.body).not.toContain(pairing.token)

    const revoked = await request(adminPort, '/api/mobile-access/devices/revoke', {
      method: 'POST',
      headers: { host, origin: `http://${host}`, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: pairedBody.deviceId }),
    })
    expect(revoked.status).toBe(200)
    const resetWithoutConfirmation = await request(adminPort, '/api/mobile-access/devices/reset', {
      method: 'POST',
      headers: { host, origin: `http://${host}`, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: '{}',
    })
    expect(resetWithoutConfirmation.status).toBe(400)
    const reset = await request(adminPort, '/api/mobile-access/devices/reset', {
      method: 'POST',
      headers: { host, origin: `http://${host}`, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: '{"confirm":true}',
    })
    expect(reset.status).toBe(200)
  })

  it('reports the pairing deadline and rejects expired, consumed and superseded codes over native HTTP', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    try {
      const inner = await upstream()
      const instance = await gateway(inner.port)
      const route = instance.localAdminRoute()
      const server = createServer((incoming, response) => { void route.handler(incoming, response) })
      const port = await listen(server)
      cleanups.push(() => closeServer(server))
      const host = `127.0.0.1:${port}`
      const open = async (): Promise<{ token: string; expiresAt: number }> => {
        const response = await request(port, '/api/mobile-access/pairing/open', { method: 'POST',
          headers: { host, origin: `http://${host}`, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }, body: '{}' })
        expect(response.status).toBe(201)
        return JSON.parse(response.body) as { token: string; expiresAt: number }
      }
      const use = (token: string) => request(instance.address().port, '/mobile-access/auth/native-pair', { method: 'POST',
        headers: { ...browserHeaders(instance), 'content-type': 'application/json' }, body: JSON.stringify({ token, label: 'Expiry fixture' }) })
      const first = await open()
      expect(first.expiresAt).toBe(Date.now() + instance.config.pairingTtlMs)
      const second = await open()
      expect((await use(first.token)).status).toBe(401)
      expect((await use(second.token)).status).toBe(201)
      expect((await use(second.token)).status).toBe(401)
      const third = await open()
      clock.mockReturnValue(third.expiresAt)
      expect((await use(third.token)).status).toBe(401)
      const fresh = await open()
      expect((await use(fresh.token)).status).toBe(201)
    } finally { clock.mockRestore() }
  })

  it('never trusts X-Forwarded-For for pairing rate-limit identity', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port, { maxPairingAttempts: 2 })
    const statuses: number[] = []
    for (const forwarded of ['203.0.113.1', '203.0.113.2', '203.0.113.3']) {
      const attempted = await request(instance.address().port, '/mobile-access/auth/pair', {
        method: 'POST',
        headers: {
          ...browserHeaders(instance),
          'content-type': 'application/json',
          'x-forwarded-for': forwarded,
        },
        body: JSON.stringify({ token: 'invalid' }),
      })
      statuses.push(attempted.status)
    }
    expect(statuses).toEqual([401, 401, 429])
  })

  it('discovers one instance and renews a native long-lived device credential', async () => {
    const inner = await upstream()
    const instanceId = 'a'.repeat(64)
    let udpPort = 0
    const instance = await gateway(inner.port, { instanceId }, undefined, undefined, [], undefined, undefined, async candidate => {
      udpPort = await startWithMappedUdpDiscovery(candidate)
    })
    const discovered = await request(instance.address().port, '/mobile-access/discovery', {
      headers: { host: new URL(instance.address().origin).host },
    })
    expect(discovered.status).toBe(200)
    expect(JSON.parse(discovered.body)).toEqual({
      deviceName: expect.any(String),
      origin: instance.address().origin,
      port: instance.address().port,
      protocol: 1,
      instanceId,
    })
    const discovery = await udpDiscovery(instance, udpPort)
    expect(discovery).toEqual({
      deviceName: expect.any(String),
      origin: instance.address().origin,
      port: instance.address().port,
      protocol: 1,
      instanceId,
    })

    const opened = await instance.access.openPairing()
    const paired = await request(instance.address().port, '/mobile-access/auth/native-pair', {
      method: 'POST',
      headers: { ...browserHeaders(instance), 'content-type': 'application/json' },
      body: JSON.stringify({ token: opened.token, label: 'DeepSeek Harness Android' }),
    })
    expect(paired.status).toBe(201)
    expect(paired.headers['set-cookie']).toBeUndefined()
    const credential = JSON.parse(paired.body) as { instanceId: string; deviceId: string; deviceToken: string; sessionToken: string }
    expect(credential.instanceId).toBe(instanceId)
    expect(credential.deviceToken).toMatch(/^[\w-]{43}$/u)
    expect(credential.sessionToken).toMatch(/^[\w-]{43}$/u)

    const sessionsBeforeProbe = instance.access.metrics().sessions
    const probe = await request(instance.address().port, '/mobile-access/auth/native-probe', {
      method: 'POST',
      headers: { ...browserHeaders(instance), 'content-type': 'application/json' },
      body: JSON.stringify({ deviceToken: credential.deviceToken }),
    })
    expect(probe.status).toBe(200)
    expect(JSON.parse(probe.body)).toEqual({ instanceId, deviceId: expect.any(String), deviceExpiresAt: expect.any(Number) })
    expect(instance.access.metrics().sessions).toBe(sessionsBeforeProbe)
    const unknownProbe = await request(instance.address().port, '/mobile-access/auth/native-probe', {
      method: 'POST',
      headers: { ...browserHeaders(instance), 'content-type': 'application/json' },
      body: JSON.stringify({ deviceToken: 'Z'.repeat(43) }),
    })
    expect(unknownProbe.status).toBe(401)
    expect(JSON.parse(unknownProbe.body)).toEqual({ error: 'authentication_failed' })

    const renewed = await request(instance.address().port, '/mobile-access/auth/native-renew', {
      method: 'POST',
      headers: { ...browserHeaders(instance), 'content-type': 'application/json' },
      body: JSON.stringify({ deviceToken: credential.deviceToken }),
    })
    expect(renewed.status).toBe(200)
    expect(JSON.parse(renewed.body)).toMatchObject({ instanceId, deviceId: expect.any(String) })
    expect(await instance.access.revokeDevice(credential.deviceId)).toBe(true)
    const revokedProbe = await request(instance.address().port, '/mobile-access/auth/native-probe', {
      method: 'POST',
      headers: { ...browserHeaders(instance), 'content-type': 'application/json' },
      body: JSON.stringify({ deviceToken: credential.deviceToken }),
    })
    expect(revokedProbe.status).toBe(401)
    expect(JSON.parse(revokedProbe.body)).toEqual({ error: 'authentication_failed' })
  })

  it('starts and serves when the discovery port cannot be bound for UDP', async () => {
    // Windows keeps separate TCP and UDP port-exclusion tables, so the port the OS handed
    // the TCP listener can be unavailable for the discovery socket, and another process may
    // already hold it. Broadcast discovery is a convenience: degrading must not fail start.
    // TCP does not reserve the same UDP number, so an instance-local hook in front of the
    // discovery start holds the port the listening TCP server actually reports before the
    // production discovery bind runs (reuseAddr off, so the occupant really blocks the bind).
    // A fixed port would instead expose the TCP listener itself to whatever else holds it.
    const inner = await upstream()
    let held: OccupiedDiscovery | undefined
    const instance = await gateway(inner.port, {}, undefined, undefined, [], undefined, undefined, async candidate => {
      held = await startWithOccupiedDiscoveryPort(candidate)
    })
    if (held === undefined) throw new Error('Discovery occupant did not run')
    const occupant = held
    cleanups.push(() => occupant.close())
    const port = instance.address().port
    expect(port).toBeGreaterThan(0)
    // One discovery start, for the TCP port, while the owned occupant held it.
    expect(occupant.ports).toEqual([port])
    expect(occupant.occupant).toEqual({ address: '127.0.0.1', family: 'IPv4', port })
    const discovered = await request(instance.address().port, '/mobile-access/discovery', {
      headers: { host: new URL(instance.address().origin).host },
    })
    expect(discovered.status).toBe(200)
    expect(JSON.parse(discovered.body)).toMatchObject({ port, protocol: 1 })
    // Assert the degraded state itself. Checking only that the page still serves would keep
    // passing if the bind silently started succeeding, and the whole point of the
    // degradation is that it stays observable. The status route lives on the loopback
    // admin surface, not the public listener.
    const route = instance.localAdminRoute()
    const adminServer = createServer((incoming, response) => { void route.handler(incoming, response) })
    const adminPort = await listen(adminServer)
    cleanups.push(() => closeServer(adminServer))
    const status = await request(adminPort, '/api/mobile-access/status', {
      headers: { host: `127.0.0.1:${String(adminPort)}` },
    })
    expect(status.status).toBe(200)
    expect(JSON.parse(status.body)).toMatchObject({
      discovery: { broadcast: false, mdns: true, errorCode: 'discovery_broadcast_EADDRINUSE' },
    })
    // Release the owned competitor and await its UDP close.
    await occupant.close()
  })

  it('keeps the gateway alive when Bonjour reports a multicast response failure', async () => {
    const inner = await upstream()
    const degraded: string[] = []
    const instance = await gateway(inner.port, {}, undefined, undefined, [], undefined, (source, code) => {
      degraded.push(`${source}:${code}`)
    }, startWithLoopbackDiscoveryAnnouncements)
    const bonjour = (instance as unknown as {
      bonjour?: { server: { errorCallback: (error: Error) => void } }
    }).bonjour
    expect(bonjour).toBeDefined()
    expect(() => bonjour!.server.errorCallback(Object.assign(new Error('network changed'), { code: 'ENETUNREACH' })))
      .not.toThrow()
    expect(instance.discoveryStatus()).toMatchObject({ mdns: false, mdnsErrorCode: 'discovery_mdns_ENETUNREACH' })
    expect(degraded).toEqual(['mdns:ENETUNREACH'])
    expect((await request(instance.address().port, '/mobile-access/discovery', {
      headers: { host: new URL(instance.address().origin).host },
    })).status).toBe(200)
  })

  it('keeps the gateway alive when multicast-dns emits an error', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const bonjour = (instance as unknown as {
      bonjour?: { server: { mdns: { emit(event: string, error: Error): boolean } } }
    }).bonjour
    expect(bonjour).toBeDefined()
    expect(() => bonjour!.server.mdns.emit('error', Object.assign(new Error('address in use'), { code: 'EADDRINUSE' })))
      .not.toThrow()
    expect(instance.discoveryStatus()).toMatchObject({ mdns: false, mdnsErrorCode: 'discovery_mdns_EADDRINUSE' })
    const route = instance.localAdminRoute()
    const adminServer = createServer((incoming, response) => { void route.handler(incoming, response) })
    const adminPort = await listen(adminServer)
    cleanups.push(() => closeServer(adminServer))
    const status = await request(adminPort, '/api/mobile-access/status', {
      headers: { host: `127.0.0.1:${String(adminPort)}` },
    })
    expect(JSON.parse(status.body)).toMatchObject({
      discovery: { mdns: false, mdnsErrorCode: 'discovery_mdns_EADDRINUSE' },
    })
  })

  it('keeps HTTP and mDNS alive after a running broadcast socket fails', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port, {}, undefined, undefined, [], undefined, undefined, startWithLoopbackDiscoveryAnnouncements)
    const socket = (instance as unknown as { discoverySocket?: ReturnType<typeof createSocket> }).discoverySocket
    if (socket === undefined) {
      // Some Windows hosts refuse UDP on the port assigned to the TCP listener.
      // That startup degradation is covered above; only a bound socket can emit
      // the running-socket error exercised here on hosts where binding succeeds.
      expect(instance.discoveryStatus()).toMatchObject({ broadcast: false, errorCode: expect.any(String) })
      return
    }
    expect(() => socket.emit('error', Object.assign(new Error('network changed'), { code: 'ENETDOWN' }))).not.toThrow()
    expect(instance.discoveryStatus()).toMatchObject({ broadcast: false, mdns: true, errorCode: 'discovery_broadcast_ENETDOWN' })
    expect((await request(instance.address().port, '/mobile-access/discovery', {
      headers: { host: new URL(instance.address().origin).host },
    })).status).toBe(200)
  })

  it('reports a missing bundled mobile asset instead of leaving a silent 503 subresource', async () => {
    // The served index references the compatibility bundle, so a missing file would
    // otherwise only show up as a failed subresource while the page itself looks fine.
    const inner = await upstream()
    const instance = await gateway(inner.port, {
      mobileCompatibilityFile: join(tmpdir(), `dsh-mobile-absent-${crypto.randomUUID()}.js`),
    })
    const route = instance.localAdminRoute()
    const adminServer = createServer((incoming, response) => { void route.handler(incoming, response) })
    const adminPort = await listen(adminServer)
    cleanups.push(() => closeServer(adminServer))
    const status = await request(adminPort, '/api/mobile-access/status', {
      headers: { host: `127.0.0.1:${String(adminPort)}` },
    })
    // Assert containment rather than an exact value: the layout asset resolves
    // differently under the test runner than in the built package.
    const reported = (JSON.parse(status.body) as { discovery?: { mobileAssetsErrorCode?: string } }).discovery?.mobileAssetsErrorCode
    expect(reported).toContain('mobile_assets_missing_')
    expect(reported).toContain('compatibility')
  })

  it('keeps discovery metadata-only and offers the CA on a separate endpoint', async () => {
    const inner = await upstream()
    const files = await tlsFixtureFiles()
    const root = new X509Certificate(await readFile(files.root))
    const instanceId = root.fingerprint256.replaceAll(':', '').toLowerCase()
    let udpPort = 0
    const instance = await gateway(inner.port, {
      instanceId,
      pairingCaFile: files.root,
      tls: { mode: 'provided', certFile: files.leaf, keyFile: files.key, caFile: files.intermediate },
    }, undefined, undefined, [], undefined, undefined, async candidate => {
      udpPort = await startWithMappedUdpDiscovery(candidate)
    })
    const discovered = await udpDiscovery(instance, udpPort)
    expect(Object.keys(discovered).sort()).toEqual(['deviceName', 'instanceId', 'origin', 'port', 'protocol'])
    expect(discovered.port).toBe(instance.address().port)
    expect(discovered.origin).toBe(instance.address().origin)
    const certificate = await trustedHttpsRequest(instance.address().port, '/mobile-access/ca.cer', await readFile(files.root, 'utf8'))
    expect(certificate.status).toBe(200)
    expect(certificate.headers['content-type']).toBe('application/pkix-cert')
    expect(certificate.rawBody).toEqual(root.raw)
  })

  it('publishes version compatibility separately from the stable discovery protocol', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const metadata = await request(instance.address().port, '/mobile-access/metadata', {
      headers: { host: new URL(instance.address().origin).host },
    })

    expect(metadata.status).toBe(200)
    expect(JSON.parse(metadata.body)).toEqual({
      version: 1,
      pluginVersion: DSH_MOBILE_VERSION,
      minimumAndroidAppVersion: MINIMUM_ANDROID_APP_VERSION,
      discoveryProtocol: 1,
    })
  })

  it('pairs only from the exact origin, hides local admin, and preserves authenticated remote authority', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const opened = await instance.access.openPairing()
    const base = browserHeaders(instance)

    const wrongHost = await request(instance.address().port, '/mobile-access/auth/pair', {
      method: 'POST',
      headers: { ...base, host: 'attacker.example', 'content-type': 'application/json' },
      body: JSON.stringify({ token: opened.token }),
    })
    expect(wrongHost.status).toBe(403)
    const wrongOrigin = await request(instance.address().port, '/mobile-access/auth/pair', {
      method: 'POST',
      headers: { ...base, origin: 'http://attacker.example', 'content-type': 'application/json' },
      body: JSON.stringify({ token: opened.token }),
    })
    expect(wrongOrigin.status).toBe(403)

    const paired = await request(instance.address().port, '/mobile-access/auth/pair', {
      method: 'POST',
      headers: { ...base, 'content-type': 'application/json' },
      body: JSON.stringify({ token: opened.token, label: 'Phone' }),
    })
    expect(paired.status).toBe(201)
    expect(paired.headers['strict-transport-security']).toBeUndefined()
    expect(paired.headers['content-security-policy']).toContain("default-src 'self'")
    expect(paired.headers['content-security-policy']).toContain("script-src 'self' 'unsafe-inline' 'unsafe-eval'")
    expect(paired.headers['content-security-policy']).toContain("style-src 'self' 'unsafe-inline'")
    const body = JSON.parse(paired.body) as { csrfToken: string }
    const cookies = cookiesByName(paired.headers)
    const session = cookies.get(SESSION_COOKIE) ?? ''

    const admin = await request(instance.address().port, '/api/mobile-access/status', { headers: base })
    expect(admin.status).toBe(404)
    const anonymous = await request(instance.address().port, '/', { headers: base })
    expect(anonymous.status).toBe(401)
    const rejectedPost = await request(instance.address().port, '/api/run', {
      method: 'POST',
      headers: { host: base.host!, cookie: `${SESSION_COOKIE}=${session}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(rejectedPost.status).toBe(403)

    const rejectedPluginPost = await request(instance.address().port, '/dsh-market/update', {
      method: 'POST',
      headers: { ...base, cookie: `${SESSION_COOKIE}=${session}`, 'content-type': 'application/json' },
      body: '{"name":"dshmarket"}',
    })
    expect(rejectedPluginPost.status).toBe(403)

    const proxied = await request(instance.address().port, '/api/run?value=1', {
      method: 'POST',
      headers: {
        ...base,
        authorization: 'Bearer must-strip',
        cookie: `${SESSION_COOKIE}=${session}; ${DEVICE_COOKIE}=must-strip; upstream=must-strip`,
        'content-type': 'application/json',
        [CSRF_HEADER]: body.csrfToken,
        'x-forwarded-for': '203.0.113.5',
      },
      body: '{"task":"test"}',
    })
    expect(proxied.status).toBe(200)
    expect(proxied.headers['set-cookie']).toBeUndefined()
    expect(proxied.headers['x-powered-by']).toBeUndefined()
    expect(proxied.headers['cache-control']).toBe('no-store')
    expect(proxied.headers.expires).toBeUndefined()
    expect(proxied.headers.pragma).toBeUndefined()
    expect(inner.observations).toHaveLength(1)
    const observed = inner.observations[0]!
    expect(observed.headers.host).toBe(`127.0.0.1:${String(inner.port)}`)
    expect(observed.headers.origin).toBe(`http://127.0.0.1:${String(inner.port)}`)
    expect(observed.headers.authorization).toBeUndefined()
    expect(observed.headers.cookie).toBeUndefined()
    expect(observed.headers['x-forwarded-for']).toBeUndefined()
    expect(observed.body).toBe('{"task":"test"}')

    const pluginPost = await request(instance.address().port, '/dsh-market/update', {
      method: 'POST',
      headers: {
        ...base,
        cookie: `${SESSION_COOKIE}=${session}`,
        'content-type': 'application/json',
        [CSRF_HEADER]: body.csrfToken,
      },
      body: '{"name":"dshmarket"}',
    })
    expect(pluginPost.status).toBe(200)
    expect(inner.observations.at(-1)).toMatchObject({
      method: 'POST',
      url: '/dsh-market/update',
      body: '{"name":"dshmarket"}',
    })

    const staticAsset = await request(instance.address().port, '/assets/app.js', {
      headers: {
        ...base,
        authorization: 'Bearer must-strip',
        cookie: `${SESSION_COOKIE}=${session}; ${DEVICE_COOKIE}=must-strip; upstream=must-strip`,
        'x-forwarded-host': 'attacker.example',
      },
    })
    expect(staticAsset.status).toBe(200)
    expect(inner.observations).toHaveLength(3)
    const staticObservation = inner.observations.at(-1)!
    expect(staticObservation.headers.host).toBe(`127.0.0.1:${String(inner.port)}`)
    expect(staticObservation.headers.origin).toBe(`http://127.0.0.1:${String(inner.port)}`)
    expect(staticObservation.headers.cookie).toBeUndefined()
    expect(staticObservation.headers.authorization).toBeUndefined()
    expect(staticObservation.headers['x-forwarded-host']).toBeUndefined()

    const rejectedCount = inner.observations.length
    const rejectedHost = await request(instance.address().port, '/api/run', {
      method: 'POST',
      headers: {
        ...base,
        host: 'attacker.example',
        cookie: `${SESSION_COOKIE}=${session}`,
        'content-type': 'application/json',
        [CSRF_HEADER]: body.csrfToken,
      },
      body: '{}',
    })
    expect(rejectedHost.status).toBe(403)
    const rejectedOrigin = await request(instance.address().port, '/api/run', {
      method: 'POST',
      headers: {
        ...base,
        origin: 'http://attacker.example',
        cookie: `${SESSION_COOKIE}=${session}`,
        'content-type': 'application/json',
        [CSRF_HEADER]: body.csrfToken,
      },
      body: '{}',
    })
    expect(rejectedOrigin.status).toBe(403)
    expect(inner.observations).toHaveLength(rejectedCount)

    const duplicateCookie = await request(instance.address().port, '/', {
      headers: { ...base, cookie: `${SESSION_COOKIE}=${session}; ${SESSION_COOKIE}=${session}` },
    })
    expect(duplicateCookie.status).toBe(200)
  })

  it.each(['PUT', 'PATCH', 'DELETE'])('forwards authenticated %s requests to ordinary third-party DSH routes without browser credentials', async method => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const body = JSON.stringify({ size: 'large', label: '手机设置' })
    const saved = await request(instance.address().port, '/dsh-whale/size.json?profile=current', {
      method,
      headers: {
        ...browserHeaders(instance), 'content-type': 'application/json',
        cookie: `${SESSION_COOKIE}=${paired.session}; ${DEVICE_COOKIE}=${paired.device}`,
        authorization: 'Bearer must-not-forward', [CSRF_HEADER]: paired.csrf,
        'x-forwarded-for': '203.0.113.10',
      },
      body,
    })
    expect(saved.status).toBe(200)
    expect(inner.observations).toHaveLength(1)
    expect(inner.observations[0]).toMatchObject({
      method, url: '/dsh-whale/size.json?profile=current', body,
      headers: { host: `127.0.0.1:${String(inner.port)}`, origin: `http://127.0.0.1:${String(inner.port)}`, 'content-type': 'application/json' },
    })
    const headers = inner.observations[0]!.headers
    expect(headers.cookie).toBeUndefined()
    expect(headers.authorization).toBeUndefined()
    expect(headers[CSRF_HEADER]).toBeUndefined()
    expect(headers['x-forwarded-for']).toBeUndefined()
  })

  it.each(['PUT', 'PATCH', 'DELETE'])('rejects unauthenticated, cross-origin, and CSRF-invalid %s writes before forwarding', async method => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const headers: Record<string, string> = {
      ...browserHeaders(instance), 'content-type': 'application/json',
      cookie: `${SESSION_COOKIE}=${paired.session}`, [CSRF_HEADER]: paired.csrf,
    }
    const { cookie: _session, ...withoutSession } = headers
    const { origin: _origin, ...withoutOrigin } = headers
    const { [CSRF_HEADER]: _csrf, ...withoutCsrf } = headers
    for (const [rejectedHeaders, status] of [
      [withoutSession, 401],
      [{ ...headers, cookie: `${SESSION_COOKIE}=invalid` }, 401],
      [withoutCsrf, 403],
      [{ ...headers, [CSRF_HEADER]: 'invalid' }, 403],
      [withoutOrigin, 403],
      [{ ...headers, origin: 'https://foreign.example' }, 403],
      [{ ...headers, host: 'foreign.example' }, 403],
    ] as const) {
      const rejected = await request(instance.address().port, '/dsh-whale/size.json', {
        method, headers: rejectedHeaders, body: '{}',
      })
      expect(rejected.status).toBe(status)
    }
    const admin = await request(instance.address().port, '/api/mobile-access/devices/reset', {
      method, headers, body: '{}',
    })
    expect(admin.status).toBe(404)
    expect(inner.observations).toHaveLength(0)
  })

  it.each(['OPTIONS', 'TRACE', 'PROPFIND'])('keeps ordinary-route %s requests rejected', async method => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const rejected = await request(instance.address().port, '/dsh-whale/size.json', {
      method,
      headers: { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}`, [CSRF_HEADER]: paired.csrf },
    })
    expect(rejected.status).toBe(405)
    expect(inner.observations).toHaveLength(0)
  })

  it('keeps CONNECT requests disconnected before they can reach an ordinary DSH route', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    await expect(request(instance.address().port, '/dsh-whale/size.json', {
      method: 'CONNECT',
      headers: { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}`, [CSRF_HEADER]: paired.csrf },
    })).rejects.toThrow()
    expect(inner.observations).toHaveLength(0)
  })

  it.each(['PUT', 'PATCH', 'DELETE'])('retains request body limits for ordinary-route %s writes', async method => {
    const inner = await upstream()
    const instance = await gateway(inner.port, { maxBodyBytes: 1024 })
    const paired = await pair(instance)
    const rejected = await request(instance.address().port, '/dsh-whale/size.json', {
      method,
      headers: { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}`, [CSRF_HEADER]: paired.csrf },
      body: 'x'.repeat(1025),
    })
    expect(rejected.status).toBe(413)
    expect(inner.observations).toHaveLength(0)
    expect(instance.access.metrics().sessions).toBe(1)
  })

  it('retains the active-request limit while a third-party PUT response is pending', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port, { maxActiveRequests: 1 })
    const paired = await pair(instance)
    const headers = { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}`, [CSRF_HEADER]: paired.csrf }
    const held = beginRequest(instance.address().port, '/hold', { method: 'PUT', headers, body: '{}' })
    try {
      await vi.waitFor(() => expect(inner.observations).toHaveLength(1))
      const busy = await request(instance.address().port, '/dsh-whale/size.json', { method: 'PATCH', headers, body: '{}' })
      expect(busy.status).toBe(429)
      expect(JSON.parse(busy.body)).toEqual({ error: 'busy' })
      expect(inner.observations).toHaveLength(1)
    } finally {
      inner.releaseHold()
      expect((await held.result).status).toBe(200)
    }
  })

  it('keeps the proxied GUI frameable by itself and by the sidebar browser, while gateway pages stay unframeable', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const base = browserHeaders(instance)
    const sessionHeaders = { ...base, cookie: `${SESSION_COOKIE}=${paired.session}` }

    // The proxied GUI document and its routes: the GUI must be able to frame
    // its own preview routes (frame-ancestors 'self' + the legacy SAMEORIGIN
    // twin) and the sidebar browser tab must be able to embed external http(s)
    // pages and blob: PDF previews (frame-src). A plain `default-src 'self'`
    // with no frame-src refuses all of them.
    const document = await request(instance.address().port, '/', {
      headers: { ...sessionHeaders, accept: 'text/html', 'sec-fetch-dest': 'document' },
    })
    expect(document.status).toBe(200)
    const csp = document.headers['content-security-policy'] ?? ''
    expect(csp).toContain("frame-ancestors 'self'")
    expect(csp).not.toContain("frame-ancestors 'none'")
    expect(csp).toContain("frame-src 'self' blob: https: http:")
    expect(csp).toContain("default-src 'self'")
    expect(document.headers['x-frame-options']).toBe('SAMEORIGIN')

    const route = await request(instance.address().port, '/sidebar/html/preview.html', {
      headers: { ...sessionHeaders, accept: 'text/html,application/xhtml+xml', 'sec-fetch-dest': 'iframe' },
    })
    expect(route.status).toBe(200)
    const routeCsp = route.headers['content-security-policy'] ?? ''
    expect(routeCsp).toContain("frame-ancestors 'self'")
    expect(routeCsp).toContain("frame-src 'self' blob: https: http:")
    expect(route.headers['x-frame-options']).toBe('SAMEORIGIN')
    expect(route.body).toContain('<body>owned preview</body>')
    expect(route.body).not.toContain('__DSH_MOBILE_FRONTEND__')
    expect(route.body).not.toContain('__DSH_BOOT__')
    expect(inner.observations.map(entry => entry.url)).toEqual(['/', '/sidebar/html/preview.html'])

    // Gateway-owned surfaces (the login document is the one a browser actually
    // renders) keep refusing every frame, including same-origin ones.
    const login = await request(instance.address().port, '/mobile-access/login', { headers: base })
    expect(login.status).toBe(200)
    const loginCsp = login.headers['content-security-policy'] ?? ''
    expect(loginCsp).toContain("frame-ancestors 'none'")
    expect(loginCsp).not.toContain('frame-src')
    expect(login.headers['x-frame-options']).toBe('DENY')
  })

  it('retains a plugin HTML error and does not turn an unknown document route into the DSH homepage', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const headers = {
      ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}`,
      accept: 'text/html,application/xhtml+xml', 'sec-fetch-dest': 'document',
    }
    const missing = await request(instance.address().port, '/sidebar/html/missing.html', { headers })
    expect(missing.status).toBe(404)
    expect(missing.body).toBe('<html><body>missing preview</body></html>')
    expect(missing.headers['x-frame-options']).toBe('SAMEORIGIN')
    const unknown = await request(instance.address().port, '/sessions/example', { headers })
    expect(unknown.status).toBe(200)
    expect(JSON.parse(unknown.body)).toMatchObject({ url: '/sessions/example' })
    expect(inner.observations.map(entry => entry.url)).toEqual(['/sidebar/html/missing.html', '/sessions/example'])
    expect(missing.body + unknown.body).not.toContain('__DSH_MOBILE_FRONTEND__')
  })

  it('rejects a malformed DSH entry document instead of silently serving its unadapted shell', async () => {
    const inner = createServer((_incoming, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end('<html><head><script>globalThis["__DSH_BOOT__"] = {"rev":"broken","entries":[]};</script></head><body>broken shell</body></html>')
    })
    const port = await listen(inner)
    cleanups.push(() => closeServer(inner))
    const instance = await gateway(port)
    const paired = await pair(instance)
    const document = await request(instance.address().port, '/index.html?view=conversation', {
      headers: {
        ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}`,
        accept: 'text/html', 'sec-fetch-dest': 'document',
      },
    })
    expect(document.status).toBe(502)
    expect(JSON.parse(document.body)).toEqual({ error: 'upstream_unavailable' })
    expect(document.body).not.toContain('broken shell')
  })

  it('compresses text assets when the authenticated client accepts gzip', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const headers = {
      ...browserHeaders(instance),
      cookie: `${SESSION_COOKIE}=${paired.session}`,
    }

    const compressed = await request(instance.address().port, '/plugins/compressible.js', {
      headers: { ...headers, 'accept-encoding': 'br, gzip, deflate' },
    })
    expect(compressed.status).toBe(200)
    expect(compressed.headers['content-encoding']).toBe('gzip')
    expect(compressed.headers['content-length']).toBeUndefined()
    expect(compressed.headers.etag).toBe('W/"compressible-script"')
    expect(compressed.headers.vary).toBe('Accept-Encoding')
    expect(gunzipSync(compressed.rawBody).toString('utf8')).toBe(COMPRESSIBLE_SCRIPT)
    expect(compressed.rawBody.length).toBeLessThan(Buffer.byteLength(COMPRESSIBLE_SCRIPT) / 4)

    const identity = await request(instance.address().port, '/plugins/compressible.js', {
      headers: { ...headers, 'accept-encoding': 'gzip;q=0, identity' },
    })
    expect(identity.status).toBe(200)
    expect(identity.headers['content-encoding']).toBeUndefined()
    expect(identity.headers['cache-control']).toBe('no-store')
    expect(identity.headers.etag).toBe('"compressible-script"')
    expect(identity.headers.vary).toBe('Accept-Encoding')
    expect(identity.headers['last-modified']).toBe(compressed.headers['last-modified'])
    expect(identity.body).toBe(COMPRESSIBLE_SCRIPT)

    const revisioned = await request(instance.address().port, '/plugins/compressible.js?rev=content_1234', {
      headers: { ...headers, 'accept-encoding': 'gzip' },
    })
    expect(revisioned.status).toBe(200)
    expect(revisioned.headers['cache-control']).toBe('private, max-age=31536000, immutable')
    expect(gunzipSync(revisioned.rawBody).toString('utf8')).toBe(COMPRESSIBLE_SCRIPT)
  })

  it('never marks a rejected revision or hashed asset as immutable', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const headers = {
      ...browserHeaders(instance),
      cookie: `${SESSION_COOKIE}=${paired.session}`,
    }

    // `rev` is a per-host-start nonce, so a URL the page already holds keeps its
    // shape after a restart while its revision is gone. Upstream answers such a
    // request with a bare 404 and no cache-control; the gateway must not upgrade
    // that into a year-long `immutable` entry, or the WebView pins the rejection
    // and the plugin stays broken across every later boot.
    const stalePlugin = await request(instance.address().port, '/plugins/stale-revision.js?rev=6cc8c4a085f17d9c-50', { headers })
    expect(stalePlugin.status).toBe(404)
    expect(stalePlugin.headers['cache-control']).toBe('no-store')

    const staleAsset = await request(instance.address().port, '/assets/stale-chunk-a1b2c3d4.js', { headers })
    expect(staleAsset.status).toBe(404)
    expect(staleAsset.headers['cache-control']).toBe('no-store')

    // A rejected revision stays uncacheable, while the identical URL that the
    // host actually serves keeps its immutable directive.
    const served = await request(instance.address().port, '/plugins/compressible.js?rev=content_1234', { headers })
    expect(served.status).toBe(200)
    expect(served.headers['cache-control']).toBe('private, max-age=31536000, immutable')
  })

  it('revalidates gateway-compressed static resources without buffering their bodies', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const headers = { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}`, 'accept-encoding': 'gzip' }
    const path = '/plugins/compressible.js?rev=content_1234'
    const initial = await request(instance.address().port, path, { headers })
    expect(initial.headers.etag).toBe('W/"compressible-script"')
    expect(initial.headers['content-length']).toBeUndefined()
    expect(initial.headers['transfer-encoding']).toBe('chunked')
    expect(gunzipSync(initial.rawBody).toString('utf8')).toBe(COMPRESSIBLE_SCRIPT)

    for (const method of ['GET', 'HEAD']) {
      const cached = await request(instance.address().port, path, {
        method, headers: { ...headers, 'if-none-match': String(initial.headers.etag) },
      })
      expect(cached.status).toBe(304)
      expect(cached.body).toBe('')
      expect(cached.headers.etag).toBe(initial.headers.etag)
      expect(cached.headers['last-modified']).toBe(initial.headers['last-modified'])
      expect(cached.headers['cache-control']).toBe('private, max-age=31536000, immutable')
      expect(cached.headers.vary).toBe('Accept-Encoding')
      expect(cached.headers['content-length']).toBeUndefined()
      expect(cached.headers['accept-ranges']).toBeUndefined()
      expect(inner.observations.at(-1)?.headers['if-none-match']).toBe(initial.headers.etag)
    }
    const identity = await request(instance.address().port, path, {
      headers: { ...headers, 'accept-encoding': 'identity', 'if-none-match': String(initial.headers.etag) },
    })
    expect(identity.status).toBe(304)
    expect(identity.headers.etag).toBe('"compressible-script"')
    expect(identity.headers['content-encoding']).toBeUndefined()
    expect(identity.headers.vary).toBe('Accept-Encoding')
    expect(identity.headers['content-length']).toBe(String(Buffer.byteLength(COMPRESSIBLE_SCRIPT)))
    expect(identity.headers['accept-ranges']).toBe('bytes')
    const head = await request(instance.address().port, path, { method: 'HEAD', headers })
    expect(head.status).toBe(200)
    expect(head.headers.etag).toBe(initial.headers.etag)
    expect(head.headers['content-encoding']).toBe('gzip')
    expect(head.headers.vary).toBe('Accept-Encoding')
    expect(head.body).toBe('')
    const changed = await request(instance.address().port, path, {
      headers: { ...headers, 'if-none-match': 'W/"changed"', 'if-modified-since': 'Mon, 05 Oct 2026 00:00:00 GMT' },
    })
    expect(changed.status).toBe(200)
    expect(inner.observations.at(-1)?.headers['if-modified-since']).toBe('Mon, 05 Oct 2026 00:00:00 GMT')
    const dynamic = await request(instance.address().port, '/plugins/compressible.js', {
      headers: { ...headers, 'if-none-match': String(initial.headers.etag) },
    })
    expect(dynamic.status).toBe(304)
    expect(dynamic.headers['cache-control']).toBe('no-store')
    const beforeAnonymous = inner.observations.length
    const anonymous = await request(instance.address().port, path, {
      headers: { ...browserHeaders(instance), 'if-none-match': String(initial.headers.etag) },
    })
    expect(anonymous.status).toBe(401)
    expect(inner.observations).toHaveLength(beforeAnonymous)
    const strongPrecondition = await request(instance.address().port, path, {
      headers: { ...headers, 'if-match': String(initial.headers.etag) },
    })
    expect(strongPrecondition.status).toBe(412)
    expect(strongPrecondition.body).toBe('precondition failed')
    expect(strongPrecondition.headers['cache-control']).toBe('no-store')
    expect(inner.observations.at(-1)?.headers['if-match']).toBe(initial.headers.etag)
  })

  it('keeps encoded validators, partial responses and missing validators under their existing policies', async () => {
    const compressedBody = gzipSync(COMPRESSIBLE_SCRIPT)
    let partialHeaders: IncomingHttpHeaders | undefined
    const inner = createServer((incoming, response) => {
      const path = incoming.url?.split('?', 1)[0]
      if (path === '/plugins/precompressed.js') {
        if (incoming.headers['if-none-match'] === '"upstream-gzip"') {
          response.writeHead(304, {
            'content-encoding': 'gzip', etag: '"upstream-gzip"', vary: 'Accept-Encoding',
            'content-length': compressedBody.byteLength, 'accept-ranges': 'bytes',
          })
          response.end()
          return
        }
        response.writeHead(200, {
          'content-type': 'text/javascript', 'content-encoding': 'gzip',
          'content-length': compressedBody.byteLength, etag: '"upstream-gzip"', vary: 'Accept-Encoding',
        })
        response.end(compressedBody)
      } else if (path === '/plugins/partial.js') {
        if (incoming.headers['if-match'] !== undefined && incoming.headers['if-match'] !== '"partial"') {
          response.writeHead(412)
          response.end()
          return
        }
        partialHeaders = incoming.headers
        response.writeHead(206, {
          'content-type': 'text/javascript', 'content-length': 4,
          'content-range': 'bytes 0-3/10', 'accept-ranges': 'bytes', etag: '"partial"',
        })
        response.end('part')
      } else if (path === '/api/conditional') {
        response.writeHead(304, { etag: '"api"', 'cache-control': 'public, max-age=31536000, immutable' })
        response.end()
      } else if (path === '/plugins/missing.js' || path === '/assets/failure-abcdefgh.js') {
        response.writeHead(path === '/plugins/missing.js' ? 404 : 503, { 'content-type': 'text/plain' })
        response.end('unavailable')
      } else {
        response.writeHead(200, {
          'content-type': 'text/javascript',
          ...(path === '/plugins/invalid-tag.js' ? { etag: 'unquoted' } : {}),
        })
        response.end(COMPRESSIBLE_SCRIPT)
      }
    })
    const port = await listen(inner)
    cleanups.push(() => closeServer(inner))
    const instance = await gateway(port)
    const paired = await pair(instance)
    const headers = { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}`, 'accept-encoding': 'gzip' }
    const encoded = await request(instance.address().port, '/plugins/precompressed.js?rev=current', { headers })
    expect(encoded.headers.etag).toBe('"upstream-gzip"')
    expect(encoded.rawBody).toEqual(compressedBody)
    expect(encoded.headers['content-length']).toBe(String(compressedBody.byteLength))
    const encodedCached = await request(instance.address().port, '/plugins/precompressed.js?rev=current', {
      headers: { ...headers, 'if-none-match': String(encoded.headers.etag) },
    })
    expect(encodedCached.status).toBe(304)
    expect(encodedCached.headers.etag).toBe(encoded.headers.etag)
    expect(encodedCached.headers['content-encoding']).toBe('gzip')
    expect(encodedCached.headers.vary).toBe('Accept-Encoding')
    expect(encodedCached.headers['content-length']).toBe(String(compressedBody.byteLength))
    expect(encodedCached.headers['accept-ranges']).toBe('bytes')
    expect(encodedCached.body).toBe('')
    const partial = await request(instance.address().port, '/plugins/partial.js?rev=current', {
      headers: { ...headers, range: 'bytes=0-3', 'if-range': '"partial"', 'if-match': '"partial"' },
    })
    expect(partial.status).toBe(206)
    expect(partial.body).toBe('part')
    expect(partial.headers.etag).toBe('"partial"')
    expect(partial.headers['content-encoding']).toBeUndefined()
    expect(partial.headers['cache-control']).toBe('no-store')
    expect(partialHeaders?.range).toBe('bytes=0-3')
    expect(partialHeaders?.['if-range']).toBe('"partial"')
    expect(partialHeaders?.['if-match']).toBe('"partial"')
    for (const path of ['/plugins/no-validator.js?rev=current', '/plugins/invalid-tag.js?rev=current']) {
      const result = await request(instance.address().port, path, { headers: { ...headers, 'if-none-match': '*' } })
      expect(result.status).toBe(200)
      expect(result.headers.etag).toBeUndefined()
      expect(gunzipSync(result.rawBody).toString('utf8')).toBe(COMPRESSIBLE_SCRIPT)
    }
    for (const [path, status] of [['/plugins/missing.js?rev=current', 404], ['/assets/failure-abcdefgh.js', 503]] as const) {
      const result = await request(instance.address().port, path, { headers: { ...headers, 'if-none-match': '*' } })
      expect(result.status).toBe(status)
      expect(result.headers['cache-control']).toBe('no-store')
    }
    const api = await request(instance.address().port, '/api/conditional?rev=current', {
      headers: { ...headers, 'if-none-match': '"api"' },
    })
    expect(api.status).toBe(304)
    expect(api.headers.etag).toBe('"api"')
    expect(api.headers['cache-control']).toBe('no-store')
    expect(api.headers.vary).toBeUndefined()
  })

  it('streams authenticated JSON bodies without rewriting history budgets', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const headers = {
      ...browserHeaders(instance),
      cookie: `${SESSION_COOKIE}=${paired.session}`,
      [CSRF_HEADER]: paired.csrf,
      'content-type': 'application/json',
      'accept-encoding': 'gzip',
    }
    const path = '/api/session.history'
    const body = '{\n  "method": "session.history", "payload": { "sessionId": "旧会话", "maxMessages": 500 }\n}\n'
    const forwarded = await request(instance.address().port, path, {
      method: 'POST',
      headers,
      body,
    })
    expect(forwarded.status).toBe(200)
    expect(forwarded.headers['content-encoding']).toBeUndefined()
    const observed = inner.observations.at(-1)
    expect(observed?.url).toBe(path)
    expect(observed?.body).toBe(body)
    expect(observed?.headers['content-length']).toBe(String(Buffer.byteLength(body)))
  })

  it('renews, logs out, and revokes without exposing the persistent credential to the app path', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const base = browserHeaders(instance)

    const renewed = await request(instance.address().port, '/mobile-access/auth/renew', {
      method: 'POST',
      headers: { ...base, cookie: `${DEVICE_COOKIE}=${paired.device}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(renewed.status).toBe(200)
    const renewedBody = JSON.parse(renewed.body) as { csrfToken: string }
    const renewedSession = cookiesByName(renewed.headers).get(SESSION_COOKIE) ?? ''

    const logout = await request(instance.address().port, '/mobile-access/auth/logout', {
      method: 'POST',
      headers: {
        ...base,
        cookie: `${SESSION_COOKIE}=${renewedSession}`,
        'content-type': 'application/json',
        [CSRF_HEADER]: renewedBody.csrfToken,
      },
      body: '{}',
    })
    expect(logout.status).toBe(200)
    const afterLogout = await request(instance.address().port, '/', {
      headers: { ...base, cookie: `${SESSION_COOKIE}=${renewedSession}` },
    })
    expect(afterLogout.status).toBe(401)

    const landing = await request(instance.address().port, '/workspace/current', {
      headers: {
        ...base,
        accept: 'text/html',
        'sec-fetch-dest': 'document',
      },
    })
    expect(landing.status).toBe(302)
    expect(landing.headers.location).toBe('/mobile-access/login?return=%2Fworkspace%2Fcurrent')
    const login = await request(instance.address().port, landing.headers.location!, { headers: base })
    expect(login.status).toBe(200)
    expect(login.body).toContain('open Mobile Access in DSH and start a new pairing window')
    expect(login.body).toContain('href="/mobile-access/pair"')
    const loginScript = await request(instance.address().port, '/mobile-access/login.js', { headers: base })
    expect(loginScript.status).toBe(200)
    expect(() => new Script(loginScript.body)).not.toThrow()
    expect(loginScript.body).toContain('resolved.origin === location.origin')

    expect(await instance.access.revokeDevice(paired.deviceId)).toBe(true)
    const afterRevoke = await request(instance.address().port, '/mobile-access/auth/renew', {
      method: 'POST',
      headers: { ...base, cookie: `${DEVICE_COOKIE}=${paired.device}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(afterRevoke.status).toBe(401)
    expect(afterRevoke.headers['set-cookie']).toBeUndefined()
    expect(JSON.stringify(instance.devices())).not.toContain('tokenDigest')
  })

  it('keeps valid browser credentials usable beside stale and unrelated parent-domain cookies', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const base = browserHeaders(instance)
    for (const values of [
      `${SESSION_COOKIE}=stale; ${SESSION_COOKIE}=${paired.session}`,
      `${SESSION_COOKIE}=${paired.session}; ${SESSION_COOKIE}=stale`,
    ]) {
      const document = await request(instance.address().port, '/', {
        headers: { ...base, cookie: `analytics=first%20value; analytics="older value"; ${values}` },
      })
      expect(document.status).toBe(200)
    }
    const sessions = instance.access.metrics().sessions
    const renewed = await request(instance.address().port, '/mobile-access/auth/renew', {
      method: 'POST',
      headers: {
        ...base, 'content-type': 'application/json',
        cookie: `analytics=one; analytics=two; ${DEVICE_COOKIE}=stale; ${DEVICE_COOKIE}=${paired.device}; ${DEVICE_COOKIE}=${paired.device}`,
      },
      body: '{}',
    })
    expect(renewed.status).toBe(200)
    expect(JSON.parse(renewed.body)).toMatchObject({ deviceId: paired.deviceId })
    expect(instance.access.metrics().sessions).toBe(sessions + 1)
  })

  it('rejects ambiguous valid legacy credentials without allocating extra Sessions or deleting cookies', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const first = await pair(instance)
    const second = await pair(instance)
    const base = browserHeaders(instance)
    const sessions = instance.access.metrics().sessions
    const document = await request(instance.address().port, '/', {
      headers: { ...base, cookie: `${SESSION_COOKIE}=${first.session}; ${SESSION_COOKIE}=${second.session}` },
    })
    expect(document.status).toBe(401)
    const renewal = await request(instance.address().port, '/mobile-access/auth/renew', {
      method: 'POST',
      headers: { ...base, 'content-type': 'application/json', cookie: `${DEVICE_COOKIE}=${first.device}; ${DEVICE_COOKIE}=${second.device}` },
      body: '{}',
    })
    expect(renewal.status).toBe(401)
    expect(renewal.headers['set-cookie']).toBeUndefined()
    expect(instance.access.metrics().sessions).toBe(sessions)
    expect(inner.observations).toHaveLength(0)
  })

  it('issues protected HTTPS browser cookies while keeping the persistent credential on the renewal path', async () => {
    const inner = await upstream()
    const instance = await remoteCookieGateway(inner.port)
    const opened = await instance.access.openPairing()
    const paired = await request(instance.address().port, '/mobile-access/auth/pair', {
      method: 'POST', headers: { ...browserHeaders(instance), 'content-type': 'application/json' },
      body: JSON.stringify({ token: opened.token }),
    })
    expect(paired.status).toBe(201)
    const lines = paired.headers['set-cookie'] ?? []
    const values = cookiesByName(paired.headers)
    expect(values.get(HOST_DEVICE_COOKIE)).toBe(JSON.parse(paired.body).deviceId)
    expect(values.get(HOST_SESSION_COOKIE)).toBe(values.get(SESSION_COOKIE))
    expect(values.get(HOST_CSRF_COOKIE)).toBe(values.get(CSRF_COOKIE))
    for (const name of [HOST_SESSION_COOKIE, HOST_CSRF_COOKIE, HOST_DEVICE_COOKIE]) {
      const line = lines.find(value => value.startsWith(`${name}=`)) ?? ''
      expect(line).toContain('Path=/;')
      expect(line).toContain('Secure')
      expect(line).toContain('SameSite=Strict')
      expect(line).not.toContain('Domain=')
      expect(line.includes('HttpOnly')).toBe(name !== HOST_CSRF_COOKIE)
    }
    const persistent = lines.find(value => value.startsWith(`${DEVICE_COOKIE}=`)) ?? ''
    expect(persistent).toContain('Path=/mobile-access/auth/renew;')
    expect(persistent).toContain('HttpOnly')
    expect(persistent).toContain('Secure')
  })

  it('recovers by re-pairing beside two valid legacy credentials and renews the selected device after Session expiry', async () => {
    const inner = await upstream()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    try {
      const instance = await remoteCookieGateway(inner.port)
      const first = await pair(instance)
      const second = await pair(instance)
      const base = browserHeaders(instance)
      const cookieHeader = `${SESSION_COOKIE}=${first.session}; ${SESSION_COOKIE}=${second.session}; ${HOST_SESSION_COOKIE}=${second.session}; ${HOST_DEVICE_COOKIE}=${second.deviceId}; ${DEVICE_COOKIE}=${first.device}; ${DEVICE_COOKIE}=${second.device}`
      const recovered = await request(instance.address().port, '/', { headers: { ...base, cookie: cookieHeader } })
      expect(recovered.status).toBe(200)
      clock.mockReturnValue(Date.now() + 30_001)
      expect(() => instance.access.authorizeSession(second.session)).toThrow()
      const renewed = await request(instance.address().port, '/mobile-access/auth/renew', {
        method: 'POST', headers: { ...base, 'content-type': 'application/json', cookie: cookieHeader }, body: '{}',
      })
      expect(renewed.status).toBe(200)
      expect(JSON.parse(renewed.body)).toMatchObject({ deviceId: second.deviceId })
      expect(instance.access.authorizeSession(cookiesByName(renewed.headers).get(HOST_SESSION_COOKIE) ?? '').deviceId).toBe(second.deviceId)
    } finally {
      clock.mockRestore()
    }
  })

  it('does not use a browser identity or invalid protected Session as an authorization credential', async () => {
    const inner = await upstream()
    const instance = await remoteCookieGateway(inner.port)
    const paired = await pair(instance)
    const base = browserHeaders(instance)
    const invalidPreferred = await request(instance.address().port, '/', {
      headers: { ...base, cookie: `${HOST_SESSION_COOKIE}=invalid; ${SESSION_COOKIE}=${paired.session}` },
    })
    expect(invalidPreferred.status).toBe(401)
    const idOnly = await request(instance.address().port, '/mobile-access/auth/renew', {
      method: 'POST', headers: { ...base, 'content-type': 'application/json', cookie: `${HOST_DEVICE_COOKIE}=${paired.deviceId}` }, body: '{}',
    })
    expect(idOnly.status).toBe(401)
    const wrongIdentity = await request(instance.address().port, '/mobile-access/auth/renew', {
      method: 'POST', headers: { ...base, 'content-type': 'application/json', cookie: `${HOST_DEVICE_COOKIE}=wrong-device; ${DEVICE_COOKIE}=${paired.device}` }, body: '{}',
    })
    expect(wrongIdentity.status).toBe(401)
    expect(wrongIdentity.headers['set-cookie']).toBeUndefined()
  })

  it('upgrades a single valid legacy credential to protected browser cookies on renewal', async () => {
    const inner = await upstream()
    const instance = await remoteCookieGateway(inner.port)
    const paired = await pair(instance)
    const renewal = await request(instance.address().port, '/mobile-access/auth/renew', {
      method: 'POST', headers: { ...browserHeaders(instance), 'content-type': 'application/json', cookie: `${DEVICE_COOKIE}=${paired.device}` }, body: '{}',
    })
    expect(renewal.status).toBe(200)
    expect(cookiesByName(renewal.headers).get(HOST_DEVICE_COOKIE)).toBe(paired.deviceId)
    expect(cookiesByName(renewal.headers).has(HOST_SESSION_COOKIE)).toBe(true)
  })

  it('keeps native pairing, renewal, and authenticated HTML responses free of browser cookie migrations', async () => {
    const inner = await upstream('remote-settings')
    const instance = await remoteCookieGateway(inner.port)
    const opened = await instance.access.openPairing()
    const base = { ...browserHeaders(instance), 'user-agent': 'Android WebView DSHMobile/0.5.3' }
    const paired = await request(instance.address().port, '/mobile-access/auth/native-pair', {
      method: 'POST', headers: { ...base, 'content-type': 'application/json' }, body: JSON.stringify({ token: opened.token }),
    })
    expect(paired.status).toBe(201)
    expect(paired.headers['set-cookie']).toBeUndefined()
    const native = JSON.parse(paired.body) as { deviceToken: string }
    expect(Object.keys(native).sort()).toEqual(['instanceId', 'deviceId', 'deviceToken', 'deviceExpiresAt', 'sessionToken', 'csrfToken', 'sessionExpiresAt'].sort())
    const renewed = await request(instance.address().port, '/mobile-access/auth/native-renew', {
      method: 'POST', headers: { ...base, 'content-type': 'application/json' }, body: JSON.stringify({ deviceToken: native.deviceToken }),
    })
    expect(renewed.status).toBe(200)
    expect(renewed.headers['set-cookie']).toBeUndefined()
    const session = JSON.parse(renewed.body) as { sessionToken: string; csrfToken: string }
    expect(Object.keys(session).sort()).toEqual(['instanceId', 'deviceId', 'sessionToken', 'csrfToken', 'sessionExpiresAt'].sort())
    const document = await request(instance.address().port, '/', {
      headers: { ...base, accept: 'text/html', cookie: `${SESSION_COOKIE}=${session.sessionToken}; ${CSRF_COOKIE}=${session.csrfToken}` },
    })
    expect(document.status).toBe(200)
    expect(document.headers['set-cookie']).toBeUndefined()
    expect(document.body).toContain(`const prefix="${CSRF_COOKIE}="`)
  })

  it('uses the CSRF cookie from the selected Session family and clears both families on logout', async () => {
    const inner = await upstream('remote-settings')
    const instance = await remoteCookieGateway(inner.port)
    const paired = await pair(instance)
    const base = browserHeaders(instance)
    const legacy = await request(instance.address().port, '/', {
      headers: { ...base, accept: 'text/html', cookie: `${SESSION_COOKIE}=${paired.session}; ${HOST_CSRF_COOKIE}=unrelated` },
    })
    expect(legacy.status).toBe(200)
    expect(legacy.body).toContain(`const prefix="${CSRF_COOKIE}="`)
    const protectedDocument = await request(instance.address().port, '/', {
      headers: { ...base, accept: 'text/html', cookie: `${HOST_SESSION_COOKIE}=${paired.session}; ${SESSION_COOKIE}=stale` },
    })
    expect(protectedDocument.status).toBe(200)
    expect(protectedDocument.body).toContain(`const prefix="${HOST_CSRF_COOKIE}="`)
    const logout = await request(instance.address().port, '/mobile-access/auth/logout', {
      method: 'POST', headers: { ...base, 'content-type': 'application/json', cookie: `${HOST_SESSION_COOKIE}=${paired.session}`, [CSRF_HEADER]: paired.csrf }, body: '{}',
    })
    expect(logout.status).toBe(200)
    const lines = logout.headers['set-cookie'] ?? []
    for (const name of [SESSION_COOKIE, CSRF_COOKIE, HOST_SESSION_COOKIE, HOST_CSRF_COOKIE]) {
      expect(lines.some(value => value.startsWith(`${name}=;`) && value.includes('Max-Age=0'))).toBe(true)
    }
    expect(lines.some(value => value.startsWith(`${DEVICE_COOKIE}=`) || value.startsWith(`${HOST_DEVICE_COOKIE}=`))).toBe(false)
  })

  it('uses the login landing to renew an expired Session without widening the device Cookie', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port, {}, 80)
    const base = browserHeaders(instance)
    const initial = await request(instance.address().port, '/', {
      headers: { ...base, accept: 'text/html', 'sec-fetch-dest': 'document' },
    })
    expect(initial.status).toBe(302)
    expect(initial.headers.location).toBe('/mobile-access/login?return=%2F')
    const noDevice = await request(instance.address().port, '/mobile-access/auth/renew', {
      method: 'POST',
      headers: { ...base, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(noDevice.status).toBe(401)

    const paired = await pair(instance)
    await new Promise(resolve => setTimeout(resolve, 100))
    const expired = await request(instance.address().port, '/', {
      headers: {
        ...base,
        accept: 'text/html',
        cookie: `${SESSION_COOKIE}=${paired.session}`,
        'sec-fetch-dest': 'document',
      },
    })
    expect(expired.status).toBe(302)
    const apiDoesNotRedirect = await request(instance.address().port, '/api/session.list', {
      headers: { ...base, accept: 'text/html', cookie: `${SESSION_COOKIE}=${paired.session}` },
    })
    expect(apiDoesNotRedirect.status).toBe(401)
    expect(apiDoesNotRedirect.headers.location).toBeUndefined()

    const renewed = await request(instance.address().port, '/mobile-access/auth/renew', {
      method: 'POST',
      headers: { ...base, cookie: `${DEVICE_COOKIE}=${paired.device}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(renewed.status).toBe(200)
    const session = cookiesByName(renewed.headers).get(SESSION_COOKIE) ?? ''
    const restored = await request(instance.address().port, '/', {
      headers: { ...base, cookie: `${SESSION_COOKIE}=${session}` },
    })
    expect(restored.status).toBe(200)
  })

  it.each([
    ['an appended intermediate file', (files: Awaited<ReturnType<typeof tlsFixtureFiles>>) => ({
      mode: 'provided' as const,
      certFile: files.leaf,
      keyFile: files.key,
      caFile: files.intermediate,
    })],
    ['a fullchain certificate file', (files: Awaited<ReturnType<typeof tlsFixtureFiles>>) => ({
      mode: 'provided' as const,
      certFile: files.fullchain,
      keyFile: files.key,
    })],
  ])('serves a root-trusted TLS chain from %s without requiring a client certificate', async (_name, tls) => {
    const inner = await upstream()
    const files = await tlsFixtureFiles()
    const instance = await gateway(inner.port, { tls: tls(files) })
    const response = await trustedHttpsRequest(instance.address().port, '/mobile-access/health', files.rootCert)
    expect(response.status).toBe(200)
    expect(JSON.parse(response.body)).toEqual({ ok: true })
    expect(response.headers['strict-transport-security']).toBe('max-age=31536000')
  })

  it('rejects a self-signed root in the appended server chain', async () => {
    const inner = await upstream()
    const files = await tlsFixtureFiles()
    await expect(gateway(inner.port, {
      tls: {
        mode: 'provided',
        certFile: files.fullchain,
        keyFile: files.key,
        caFile: files.root,
      },
    })).rejects.toThrow(/must not include a self-signed root/)
  })

  it('fails closed when TLS material cannot be loaded', async () => {
    const inner = await upstream()
    const resolved = parseGatewayConfig({
      listenHost: '127.0.0.1',
      listenPort: TEST_FAILED_START_PORT,
      upstreamOrigin: `http://127.0.0.1:${String(inner.port)}`,
      publicAuthorities: ['127.0.0.1'],
      allowedCidrs: ['127.0.0.0/8'],
      stateFile: join(tmpdir(), `dsh-mobile-access-${crypto.randomUUID()}.json`),
      tls: {
        mode: 'provided',
        certFile: join(tmpdir(), `missing-${crypto.randomUUID()}.crt`),
        keyFile: join(tmpdir(), `missing-${crypto.randomUUID()}.key`),
      },
    })
    const instance = new MobileAccessGateway(resolved, new MemoryDeviceStore())
    await expect(instance.start()).rejects.toMatchObject({ code: 'ENOENT' })
    await instance.close()
  })

  it('names the address and the likely cause when the port is taken', async () => {
    const inner = await upstream()
    // Hold a port the way a second DSH instance would.
    const blocker = createServer(() => {})
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject)
      blocker.listen(0, '127.0.0.1', () => { resolve() })
    })
    const blockedPort = (blocker.address() as AddressInfo).port
    try {
      const resolved = parseGatewayConfig({
        listenHost: '127.0.0.1',
        listenPort: blockedPort,
        upstreamOrigin: `http://127.0.0.1:${String(inner.port)}`,
        publicAuthorities: ['127.0.0.1'],
        allowedCidrs: ['127.0.0.0/8'],
        stateFile: join(tmpdir(), `dsh-mobile-access-${crypto.randomUUID()}.json`),
        tls: { mode: 'disabled' },
      })
      const instance = new MobileAccessGateway(resolved, new MemoryDeviceStore())
      // The bare errno named neither the address nor the setting that moves it.
      const failure = await instance.start().catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(Error)
      const message = (failure as Error).message
      expect(message).toContain(`already listening on 127.0.0.1:${String(blockedPort)}`)
      expect(message).toMatch(/second DSH instance|different listenPort/)
    // The hint names the command, so an operator does not have to know it.
    expect(message).toMatch(process.platform === 'win32'
      ? /netstat -ano \| findstr ":\d+ ?"/u
      : /lsof -nP -iTCP:\d+ -sTCP:LISTEN/u)
      await instance.close()
    } finally {
      await new Promise<void>(resolve => { blocker.close(() => resolve()) })
    }
  })

describe('a refused bind explains itself without duplicating the failure', () => {
  const address = '192.168.0.108:3443'

  it('does not tell a reader with a 3443 port to use a port above 1023', () => {
    // The LAN gateway listens on 3443, so the old advice named something already true.
    for (const platform of ['win32', 'linux', 'darwin']) {
      const hint = bindFailureHint('EACCES', address, platform)
      expect(hint).toBeDefined()
      expect(hint).not.toMatch(/above 1023/u)
      expect(hint).toContain(address)
    }
  })

  it('names the reserved-range command on Windows', () => {
    // A high port needs no privileges on Windows; Hyper-V, WSL and Docker hold ranges.
    const hint = bindFailureHint('EACCES', address, 'win32')
    expect(hint).toContain('netsh interface ipv4 show excludedportrange protocol=tcp')
    expect(hint).toContain('Hyper-V')
  })

  it('names the sysctl on Linux and not on macOS', () => {
    // `net.ipv4.ip_unprivileged_port_start` is a Linux sysctl; pointing a Mac reader at
    // it sends them to a command that reports an unknown oid.
    expect(bindFailureHint('EACCES', address, 'linux')).toContain('net.ipv4.ip_unprivileged_port_start')
    const mac = bindFailureHint('EACCES', address, 'darwin') ?? ''
    expect(mac).not.toContain('net.ipv4.ip_unprivileged_port_start')
    // macOS has no reserved-range concept at all.
    expect(mac).not.toContain('excludedportrange')
    expect(mac).toContain(address)
  })

  it('sends every platform to the entry point that can actually move the bind', () => {
    // No UI edits the gateway's port — the panel edits 3444 and 8443, and 3443 belongs to
    // the gateway — so "set a listenPort" named an operation the reader cannot perform.
    for (const platform of ['win32', 'linux', 'darwin']) {
      const hint = bindFailureHint('EACCES', address, platform) ?? ''
      expect(hint).toContain('Change network')
      expect(hint).not.toMatch(/set a different listenPort|set a listenPort/u)
    }
  })

  it('does not explain a certificate read denial as a port problem', () => {
    const read = Object.assign(new Error("EACCES: permission denied, open 'server-cert.pem'"), { code: 'EACCES', syscall: 'open' })
    const listen = Object.assign(new Error('listen EACCES'), { code: 'EACCES', syscall: 'listen' })
    expect(startFailureHint(read, '127.0.0.1:3443')).toBeUndefined()
    expect(startFailureHint(listen, '127.0.0.1:3443')).toBe(bindFailureHint('EACCES', '127.0.0.1:3443'))
    expect(startFailureHint('listen failed', '127.0.0.1:3443')).toBeUndefined()
  })

  it('explains EPERM the way it explains EACCES', () => {
    // macOS reports EPERM where Linux reports EACCES for a privileged port.
    for (const platform of ['darwin', 'linux', 'win32']) {
      expect(bindFailureHint('EPERM', address, platform)).toBe(bindFailureHint('EACCES', address, platform))
    }
  })

  it('keeps the in-use hint and its finder command', () => {
    const windows = bindFailureHint('EADDRINUSE', address, 'win32') ?? ''
    expect(windows).toContain(`netstat -ano | findstr ":3443 "`)
    expect(windows).toContain('already listening on')
    const unix = bindFailureHint('EADDRINUSE', address, 'linux') ?? ''
    expect(unix).toContain('lsof -nP -iTCP:3443 -sTCP:LISTEN')
    expect(unix).toContain('ss -ltnp')
  })

  it('explains an address that is no longer on this machine', () => {
    // The address is gone, not the port: Tailscale disconnecting is the common case, and it hands out
    // 100.64.0.0/10 addresses.
    const address = '100.104.155.29:3443'
    const hint = bindFailureHint('EADDRNOTAVAIL', address, 'win32') ?? ''
    expect(hint).toContain(address)
    expect(hint).toContain('is not available on this machine')
    expect(hint).toMatch(/VPN|interface/u)
    expect(hint).toContain('Change network')
    // Advice about a taken port or a reserved range would send the reader to check something that is
    // not the cause.
    expect(hint).not.toContain('already listening')
    expect(hint).not.toContain('excludedportrange')
  })

  it('leaves a code it cannot explain alone', () => {
    // Unknown errno must reach the caller untouched, not wrapped in generic advice.
    expect(bindFailureHint(undefined, address)).toBeUndefined()
    expect(bindFailureHint('ENOTFOUND', address)).toBeUndefined()
    expect(bindFailureHint('EPROTO', address)).toBeUndefined()
  })

  it('never leaves a cause for the logger to expand', () => {
    // Cordis logs `err.cause` before the error that carries it. A wrapper with a cause
    // reached the logger twice and opened two Sentry issues for one refused bind, so this
    // property is the fix, not a detail: restoring a cause restores the duplicate.
    const original = Object.assign(new Error('listen EACCES: permission denied'), { code: 'EACCES' })
    const explained = explainBindFailure(original, 'This account cannot listen on it.', 'EACCES')
    expect((explained as { cause?: unknown }).cause).toBeUndefined()
  })

  it('advises the same entry point for a taken port as for a refused one', () => {
    // Two hints in one function disagreeing about what the reader can do is worse than
    // either being vague.
    for (const code of ['EADDRINUSE', 'EACCES', 'EADDRNOTAVAIL']) {
      const hint = bindFailureHint(code, address, 'linux') ?? ''
      expect(hint).toContain('Change network')
      expect(hint).not.toMatch(/set a different listenPort|set a listenPort/u)
    }
  })

  it('reuses the failure instead of wrapping it', () => {
    // A wrapper is a second Error for one fault, so the logger reports both and the
    // same failure lands in Sentry twice — 54 and 35 events for one refused bind.
    const original = Object.assign(new Error('listen EACCES: permission denied'), { code: 'EACCES' })
    const explained = explainBindFailure(original, 'This account cannot listen on it.')
    expect(explained).toBe(original)
    expect(explained.message).toBe('This account cannot listen on it.')
    expect((explained as NodeJS.ErrnoException).code).toBe('EACCES')
  })

  it('keeps the code the failure already carries when none is passed', () => {
    // Reusing the failure made this reachable: writing an absent code would erase the
    // one callers read to tell a taken port from an unreachable address.
    const original = Object.assign(new Error('boom'), { code: 'EADDRINUSE' })
    const explained = explainBindFailure(original, 'Another process holds it.')
    expect((explained as NodeJS.ErrnoException).code).toBe('EADDRINUSE')
  })

  it('still explains a throw that is not an Error', () => {
    const explained = explainBindFailure('listen failed', 'This account cannot listen.', 'EACCES')
    expect(explained).toBeInstanceOf(Error)
    expect(explained.message).toBe('This account cannot listen.')
    expect((explained as NodeJS.ErrnoException).code).toBe('EACCES')
  })
})

  it('aborts an in-flight proxy request and waits for listener teardown', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const pending = request(instance.address().port, '/hold', {
      headers: { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}` },
    }).catch(error => error as Error)
    await vi.waitFor(() => { expect(inner.observations.some(entry => entry.url === '/hold')).toBe(true) })
    await expect(instance.close()).resolves.toBeUndefined()
    await expect(Promise.race([
      pending,
      new Promise((_, reject) => setTimeout(() => reject(new Error('request remained open')), 2_000)),
    ])).resolves.toBeInstanceOf(Error)
    inner.releaseHold()
  })

  it.each(['/api', '/api/hold'])('lets authenticated %s responses outlive the transport budget by default', async path => {
    const inner = await upstream()
    const instance = await gateway(inner.port, { upstreamTimeoutMs: 1_000 })
    const paired = await pair(instance)
    let completed = false
    const pending = request(instance.address().port, path, {
      method: 'POST', headers: { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}`, [CSRF_HEADER]: paired.csrf }, body: '{}',
    }).then(result => { completed = true; return result })
    await vi.waitFor(() => { expect(inner.observations.some(entry => entry.url === path)).toBe(true) })
    await new Promise(resolve => setTimeout(resolve, 1_150))
    expect(completed).toBe(false)
    inner.releaseHold()
    await expect(pending).resolves.toMatchObject({ status: 200, body: 'released' })
    expect(inner.observations.filter(entry => entry.url === path)).toHaveLength(1)
  })

  it('keeps static response waits bounded and names an upstream timeout', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port, { upstreamTimeoutMs: 1_000 })
    const paired = await pair(instance)
    const result = await request(instance.address().port, '/hold', {
      headers: { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}` },
    })
    expect(result.status).toBe(504)
    expect(JSON.parse(result.body)).toEqual({ error: 'upstream_timeout' })
    expect(result.headers['cache-control']).toBe('no-store')
    expect(inner.observations.filter(entry => entry.url === '/hold')).toHaveLength(1)
  })

  it('starts the optional API response budget only after the upload finishes', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port, { upstreamTimeoutMs: 1_000, upstreamApiTimeoutMs: 40 })
    const paired = await pair(instance)
    const pending = beginRequest(instance.address().port, '/api/hold', {
      method: 'POST', deferEnd: true,
      headers: { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}`, [CSRF_HEADER]: paired.csrf, 'content-length': '2' },
      body: '{',
    })
    let completed = false
    void pending.result.then(() => { completed = true }, () => { completed = true })
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(completed).toBe(false)
    pending.outgoing.end('}')
    const result = await pending.result
    expect(result.status).toBe(504)
    expect(JSON.parse(result.body)).toEqual({ error: 'upstream_timeout' })
    expect(inner.observations.filter(entry => entry.url === '/api/hold')).toHaveLength(1)
  })

  it('keeps unfinished API uploads under the transport budget when the response deadline is disabled', async () => {
    let notifyAborted: (() => void) | undefined
    const aborted = new Promise<void>(resolve => { notifyAborted = resolve })
    const inner = createServer((incoming, response) => {
      if (incoming.url !== '/api/upload') { response.end('probe'); return }
      incoming.once('aborted', () => { notifyAborted?.() })
      incoming.on('error', () => undefined)
      incoming.resume()
    })
    const upstreamPort = await listen(inner)
    cleanups.push(() => closeServer(inner))
    const instance = await gateway(upstreamPort, { upstreamTimeoutMs: 1_000, maxActiveRequests: 1 })
    const paired = await pair(instance)
    const headers = { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}` }
    const pending = beginRequest(instance.address().port, '/api/upload', {
      method: 'POST', deferEnd: true, body: '{',
      headers: { ...headers, [CSRF_HEADER]: paired.csrf, 'content-length': '2' },
    })
    const result = await pending.result
    expect(result.status).toBe(504)
    expect(JSON.parse(result.body)).toEqual({ error: 'upstream_timeout' })
    await aborted
    await expect(request(instance.address().port, '/assets/probe.js', { headers })).resolves.toMatchObject({ status: 200, body: 'probe' })
  })

  it('destroys an abandoned API upstream and frees its request slot without a response deadline', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port, { maxActiveRequests: 1 })
    const paired = await pair(instance)
    const headers = { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}` }
    const pending = beginRequest(instance.address().port, '/api/hold', { headers })
    const cancelled = pending.result.catch(error => error as Error)
    await vi.waitFor(() => { expect(inner.observations.some(entry => entry.url === '/api/hold')).toBe(true) })
    await expect(request(instance.address().port, '/assets/probe.js', { headers })).resolves.toMatchObject({ status: 429 })
    pending.outgoing.destroy()
    await expect(cancelled).resolves.toBeInstanceOf(Error)
    await vi.waitFor(() => { expect(inner.closedHolds).toContain('/api/hold') })
    await expect(request(instance.address().port, '/assets/probe.js', { headers })).resolves.toMatchObject({ status: 200 })
  })

  it('closes an API stream that reaches its configured idle budget without writing another response', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port, { upstreamApiTimeoutMs: 40, maxActiveRequests: 1 })
    const paired = await pair(instance)
    const headers = { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}` }
    const pending = beginRequest(instance.address().port, '/api/stream-hold', { headers })
    await expect(pending.result).rejects.toThrow()
    await vi.waitFor(() => { expect(inner.closedHolds).toContain('/api/stream-hold') })
    await expect(request(instance.address().port, '/assets/probe.js', { headers })).resolves.toMatchObject({ status: 200 })
  })

  it('rejects a disallowed client CIDR before opening upstream work', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port, { allowedCidrs: ['192.0.2.0/24'] })
    const opened = await instance.access.openPairing()
    const paired = await instance.access.pair('test', opened.token)
    const rejected = await request(instance.address().port, '/api/run', {
      method: 'POST',
      headers: {
        ...browserHeaders(instance),
        cookie: `${SESSION_COOKIE}=${paired.sessionToken}`,
        'content-type': 'application/json',
        [CSRF_HEADER]: paired.csrfToken,
      },
      body: '{}',
    })
    expect(rejected.status).toBe(403)
    expect(inner.observations).toHaveLength(0)
  })
})

describe('WebSocket gateway', () => {
  it('guards an upgrade socket before validation or asynchronous work begins', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const server = (instance as unknown as { server?: Server }).server
    expect(server).toBeDefined()
    const socket = new Socket()
    const incoming = {
      method: 'GET',
      url: '/api/events.mux',
      headers: {},
      socket,
    } as IncomingMessage

    expect(() => server!.emit('upgrade', incoming, socket, Buffer.alloc(0))).not.toThrow()
    expect(() => socket.emit('error', Object.assign(new Error('stale connection reset'), { code: 'ECONNRESET' })))
      .not.toThrow()
    await Promise.resolve()
    expect(socket.destroyed).toBe(true)
  })

  it('forwards a large first frame delivered with the upstream upgrade response', async () => {
    const firstFrame = websocketBinaryFrame(Buffer.alloc(26 * 1024, 0x5a))
    const inner = await upstream('legacy', false, firstFrame)
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const opened = await openWebSocket(
      instance,
      '/api/events.mux',
      paired.session,
      undefined,
      undefined,
      firstFrame.length,
    )

    expect(opened.response).toContain('101 Switching Protocols')
    expect(opened.remainder).toEqual(firstFrame)
    opened.socket.destroy()
  })

  it('accepts an upstream WebSocket response whose headers exactly meet the header limit', async () => {
    const inner = await upstream('legacy', false, Buffer.alloc(0), [], 16 * 1024)
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const opened = await openWebSocket(instance, '/api/events.mux', paired.session)

    expect(inner.upgradeResponseBytes).toEqual([16 * 1024])
    expect(opened.response).toContain('101 Switching Protocols')
    opened.socket.destroy()
  })

  it('rejects an upstream WebSocket response one byte beyond the header limit', async () => {
    const inner = await upstream('legacy', false, Buffer.alloc(0), [], 16 * 1024 + 1)
    const instance = await gateway(inner.port)
    const paired = await pair(instance)

    await expect(openWebSocket(instance, '/api/events.mux', paired.session)).rejects.toThrow()
    expect(inner.upgradeResponseBytes).toEqual([16 * 1024 + 1])
  })

  it('accepts an exact-origin Android WebView upgrade without Fetch Metadata', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const opened = await openWebSocket(instance, '/api/events.mux', paired.session, undefined, undefined)
    expect(opened.response).toContain('101 Switching Protocols')
    opened.socket.destroy()
  })

  it('keeps the gateway alive when a mobile WebSocket resets abruptly', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const opened = await openWebSocket(instance, '/api/events.mux', paired.session)
    expect(opened.response).toContain('101 Switching Protocols')
    opened.socket.resetAndDestroy()
    await new Promise(resolve => setTimeout(resolve, 50))

    const response = await request(instance.address().port, '/assets/app.js', {
      headers: {
        ...browserHeaders(instance),
        cookie: `${SESSION_COOKIE}=${paired.session}`,
      },
    })
    expect(response.status).toBe(200)
  })

  it('allows the known DSH event and Remote paths, forwards only the Session Cookie, and closes all on revocation', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port, { maxWebSockets: 4 })
    const paired = await pair(instance)
    const first = await openWebSocket(instance, '/api/events.mux', paired.session)
    const second = await openWebSocket(instance, '/api/events.host', paired.session)
    const third = await openWebSocket(instance, '/api/remote.mux', paired.session)
    const terminal = await openWebSocket(instance, '/sidebar/ws/terminal?sessionId=s1&tab=t1', paired.session)
    expect(first.response).toContain('101 Switching Protocols')
    expect(second.response).toContain('101 Switching Protocols')
    expect(third.response).toContain('101 Switching Protocols')
    expect(terminal.response).toContain('101 Switching Protocols')
    expect(inner.upgradeObservations).toHaveLength(4)
    for (const observed of inner.upgradeObservations) {
      expect(observed.cookie).toBeUndefined()
      expect(observed.origin).toBe(`http://127.0.0.1:${String(inner.port)}`)
      expect(observed.host).toBe(`127.0.0.1:${String(inner.port)}`)
    }

    const firstClosed = new Promise<void>(resolve => { first.socket.once('close', () => resolve()) })
    const secondClosed = new Promise<void>(resolve => { second.socket.once('close', () => resolve()) })
    const thirdClosed = new Promise<void>(resolve => { third.socket.once('close', () => resolve()) })
    await instance.access.revokeDevice(paired.deviceId)
    await Promise.all([firstClosed, secondClosed, thirdClosed])

    const unknown = await openWebSocket(instance, '/api/events.unknown', paired.session)
    expect(unknown.response).toContain('404')
    unknown.socket.destroy()
  })

  it('proxies an admin-approved third-party path with its query string', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port, {}, undefined, undefined, ['/ext/demo.ws'])
    const paired = await pair(instance)
    const opened = await openWebSocket(instance, '/ext/demo.ws?sessionId=s1&tab=t1', paired.session)
    expect(opened.response).toContain('101 Switching Protocols')
    opened.socket.destroy()
    const core = await openWebSocket(instance, '/api/events.mux?generation=2', paired.session)
    expect(core.response).toContain('101 Switching Protocols')
    core.socket.destroy()
  })

  it('records rejected upgrade paths for one-click approval', async () => {
    const inner = await upstream()
    const log = new BlockedUpgradePathLog()
    const instance = await gateway(inner.port, {}, undefined, undefined, [], log)
    const paired = await pair(instance)
    const blocked = await openWebSocket(instance, '/ext/demo.ws?sessionId=s1', paired.session)
    expect(blocked.response).toContain('404')
    blocked.socket.destroy()
    expect(instance.blockedUpgradePathReport()).toMatchObject([{ path: '/ext/demo.ws', attempts: 1 }])
  })

  it('still rejects unlisted paths and their query strings', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port, {}, undefined, undefined, ['/sidebar/ws/terminal'])
    const paired = await pair(instance)
    const unknown = await openWebSocket(instance, '/api/events.unknown', paired.session)
    expect(unknown.response).toContain('404')
    unknown.socket.destroy()
    const unlistedQuery = await openWebSocket(instance, '/sidebar/ws/other?sessionId=s1', paired.session)
    expect(unlistedQuery.response).toContain('404')
    unlistedQuery.socket.destroy()
    expect(inner.upgradeObservations).toHaveLength(0)
  })

  it('rejects a wrong WebSocket Origin on every allowed path before opening upstream work', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port, {}, undefined, undefined, ['/sidebar/ws/terminal'])
    const paired = await pair(instance)
    for (const path of ['/api/events.mux', '/api/events.host', '/api/remote.mux', '/sidebar/ws/terminal?sessionId=s1']) {
      const rejected = await openWebSocket(instance, path, paired.session, 'http://attacker.example')
      expect(rejected.response).toContain('403')
      rejected.socket.destroy()
    }
    expect(inner.upgradeObservations).toHaveLength(0)
  })

  it('closes an established WebSocket when its short Session expires', async () => {
    const inner = await upstream()
    const instance = await gateway(inner.port, {}, 80)
    const paired = await pair(instance)
    const opened = await openWebSocket(instance, '/api/events.mux', paired.session)
    expect(opened.response).toContain('101 Switching Protocols')
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('expired WebSocket remained open')), 1_000)
      opened.socket.once('close', () => { clearTimeout(timeout); resolve() })
    })
    await vi.waitFor(() => {
      expect(() => instance.access.authorizeSession(paired.session)).toThrow()
    })
  })

  it('ends an expired WebSocket with a 1000 close frame and no data frame after it', async () => {
    const inner = await upstream('legacy', false, Buffer.alloc(0), [], undefined, undefined, 0, 0, undefined, '', 5)
    const instance = await gateway(inner.port, {}, 150)
    const paired = await pair(instance)
    const opened = await openWebSocket(instance, '/api/events.mux', paired.session)
    expect(opened.response).toContain('101 Switching Protocols')
    const stream = await collectWebSocketStream(opened.socket, opened.remainder)
    const frames = websocketServerFrames(stream)
    const closeIndex = frames.findIndex(frame => frame.opcode === 0x8)
    expect(closeIndex, `opcodes: ${frames.map(frame => frame.opcode.toString(16)).join(',')}`).toBeGreaterThanOrEqual(0)
    const close = frames[closeIndex]!.payload
    expect(close.length).toBeGreaterThanOrEqual(2)
    expect(close.readUInt16BE(0)).toBe(1000)
    // RFC 6455 §5.5.1: nothing may follow the Close frame except its own continuation.
    expect(frames.slice(closeIndex + 1).filter(frame => frame.opcode === 0x1 || frame.opcode === 0x2)).toEqual([])
  })

  it('ends an expired compressed WebSocket with a 1000 close frame and no data frame after it', async () => {
    const inner = await upstream('legacy', false, Buffer.alloc(0), [], undefined, undefined, 0, 0, undefined, '', 5)
    const instance = await gateway(inner.port, { websocketCompression: { paths: ['/api/remote.mux'] } }, 150)
    const paired = await pair(instance)
    const opened = await openWebSocket(instance, '/api/remote.mux', paired.session)
    expect(opened.response).toContain('101 Switching Protocols')
    const stream = await collectWebSocketStream(opened.socket, opened.remainder)
    const frames = websocketServerFrames(stream)
    const closeIndex = frames.findIndex(frame => frame.opcode === 0x8)
    expect(closeIndex, `opcodes: ${frames.map(frame => frame.opcode.toString(16)).join(',')}`).toBeGreaterThanOrEqual(0)
    const close = frames[closeIndex]!.payload
    expect(close.length).toBeGreaterThanOrEqual(2)
    expect(close.readUInt16BE(0)).toBe(1000)
    expect(frames.slice(closeIndex + 1).filter(frame => frame.opcode === 0x1 || frame.opcode === 0x2)).toEqual([])
  })
})

describe('auth failure recording', () => {
  it('records a rejected authorization and a rejected mutation without reflecting credentials', async () => {
    const entries: AuthFailureEntry[] = []
    const instance = new MobileAccessGateway(
      parseGatewayConfig({
        listenHost: '127.0.0.1',
        listenPort: 0,
        upstreamOrigin: 'http://127.0.0.1:1',
        publicAuthorities: ['127.0.0.1'],
        allowedCidrs: ['127.0.0.0/8'],
        stateFile: join(tmpdir(), `dsh-mobile-auth-failure-${crypto.randomUUID()}.json`),
        tls: { mode: 'disabled' },
      }),
      new MemoryDeviceStore(),
      undefined, undefined, undefined, undefined, undefined, undefined,
      entry => { entries.push(entry) },
    )
    await instance.start()
    cleanups.push(() => instance.close())

    // No session cookie: rejected before the CSRF gate is reached.
    const anonymous = await request(instance.address().port, '/mobile-access/compat.js', {
      headers: { ...browserHeaders(instance), origin: `${instance.address().origin.toUpperCase()}, undefined` },
    })
    expect(anonymous.status).toBe(401)

    // Paired, but a mutation that carries no CSRF header.
    const paired = await pair(instance)
    const rejected = await request(instance.address().port, '/api/session/prompt', {
      method: 'POST',
      headers: {
        ...browserHeaders(instance),
        cookie: `${SESSION_COOKIE}=${paired.session}; ${CSRF_COOKIE}=${paired.csrf}`,
      },
    })
    expect(rejected.status).toBe(403)

    expect(entries.map(entry => [entry.kind, entry.status])).toEqual([['authorize', 401], ['csrf', 403]])
    expect(entries[0]).toMatchObject({ method: 'GET', path: '/mobile-access/compat.js', sessionCookie: false, csrfHeader: false })
    expect(entries[0]?.origin).toBe(instance.address().origin)
    expect(entries[1]).toMatchObject({ method: 'POST', path: '/api/session/prompt', sessionCookie: true, csrfHeader: false, device: paired.deviceId.slice(0, 8) })

    // Presence flags only: neither credential may reach the log.
    const serialized = JSON.stringify(entries)
    expect(serialized).not.toContain(paired.session)
    expect(serialized).not.toContain(paired.csrf)
  })

  it('retains 401, 403 and 302 responses when the diagnostic observer throws, without replaying a mutation', async () => {
    const inner = await upstream()
    const observer = vi.fn(() => { throw new Error('isolated diagnostic failure') })
    for (const expected of [401, 403, 302]) {
      const instance = await gateway(inner.port, {}, undefined, undefined, [], undefined, undefined, undefined, observer)
      const base = browserHeaders(instance)
      const path = expected === 302 ? '/workspace/private-document?token=private-query' : '/api/session/prompt'
      const paired = expected === 403 ? await pair(instance) : undefined
      const rejected = await request(instance.address().port, path, {
        method: paired === undefined ? 'GET' : 'POST',
        headers: {
          ...base,
          ...(expected === 302 ? { accept: 'text/html', 'sec-fetch-dest': 'document' } : {}),
          ...(paired === undefined ? {} : { cookie: `${SESSION_COOKIE}=${paired.session}` }),
        },
      })
      expect(rejected.status).toBe(expected)
      if (expected === 302) {
        expect(rejected.headers.location).toBe(`/mobile-access/login?return=${encodeURIComponent(path)}`)
      }
    }
    expect(observer).toHaveBeenCalledTimes(3)
    expect(inner.observations).toHaveLength(0)
  })

  it('bounds real unauthenticated request logs even when each path and cookie value changes', async () => {
    const entries: AuthFailureEntry[] = []
    const instance = await gateway(1, {}, undefined, undefined, [], undefined, undefined, undefined, entry => { entries.push(entry) })
    for (let index = 0; index < 32; index += 1) {
      const rejected = await request(instance.address().port, `/api/private-file-${index}?token=private-${index}`, {
        headers: { ...browserHeaders(instance), cookie: `unrelated=${CSRF_COOKIE}; ${SESSION_COOKIE}_other=private-${index}` },
      })
      expect(rejected.status).toBe(401)
    }
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ path: '/api/*', sessionCookie: false, csrfCookies: 0 })
    expect(JSON.stringify(entries)).not.toContain('private-')
  })

  it('counts duplicate host and ordinary CSRF cookie names, but not substrings, on an actual rejected mutation', async () => {
    const entries: AuthFailureEntry[] = []
    const instance = await gateway(1, {}, undefined, undefined, [], undefined, undefined, undefined, entry => { entries.push(entry) })
    const paired = await pair(instance)
    const rejected = await request(instance.address().port, '/api/session/prompt', {
      method: 'POST',
      headers: {
        ...browserHeaders(instance),
        cookie: `${SESSION_COOKIE}=${paired.session}; unrelated=${CSRF_COOKIE}; ${CSRF_COOKIE}_other=no; ${CSRF_COOKIE}=${paired.csrf}; ${HOST_CSRF_COOKIE}=${paired.csrf}; ${CSRF_COOKIE}=`,
      },
    })
    expect(rejected.status).toBe(403)
    expect(entries[0]).toMatchObject({ csrfCookies: 3, csrfHeader: false, sessionCookie: true })
    expect(JSON.stringify(entries)).not.toContain(paired.csrf)
  })
})
describe('compressible proxied text and slow API diagnostics', () => {
  it('compresses oversized API JSON and keeps tiny responses identity', async () => {
    const inner = await upstream('remote-settings')
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const headers = { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}` }

    const plain = await request(instance.address().port, '/api/payload', { headers })
    expect(plain.status).toBe(200)
    expect(plain.headers['content-encoding']).toBeUndefined()
    expect(plain.rawBody.byteLength).toBeGreaterThan(1_024)

    const compressed = await request(instance.address().port, '/api/payload', {
      headers: { ...headers, 'accept-encoding': 'gzip' },
    })
    expect(compressed.status).toBe(200)
    expect(compressed.headers['content-encoding']).toBe('gzip')
    expect(compressed.headers.vary).toBe('Accept-Encoding')
    expect(compressed.rawBody.byteLength).toBeLessThan(plain.rawBody.byteLength)
    expect(gunzipSync(compressed.rawBody)).toEqual(plain.rawBody)

    // A tiny body costs more to gzip than it saves on the wire, so it stays identity.
    const tiny = await request(instance.address().port, '/api/sessions', {
      headers: { ...headers, 'accept-encoding': 'gzip' },
    })
    expect(tiny.status).toBe(200)
    expect(tiny.headers['content-encoding']).toBeUndefined()

    // An unknown-length stream may be consumed incrementally, so it is not compressed.
    const chunked = await request(instance.address().port, '/api/chunked', {
      headers: { ...headers, 'accept-encoding': 'gzip' },
    })
    expect(chunked.status).toBe(200)
    expect(chunked.headers['content-encoding']).toBeUndefined()
    expect(chunked.rawBody.byteLength).toBeGreaterThan(1_024)
  })

  it('samples one slow API request without retaining its query string', async () => {
    const samples: ApiLatencyEntry[] = []
    const inner = await upstream('remote-settings')
    const instance = await gateway(
      inner.port, {}, undefined, undefined, [], undefined, undefined, undefined, undefined,
      entry => samples.push(entry),
    )
    const paired = await pair(instance)
    const headers = { ...browserHeaders(instance), cookie: `${SESSION_COOKIE}=${paired.session}` }

    const slow = await request(instance.address().port, '/api/slow-latency?sessionId=secret-session', { headers })
    expect(slow.status).toBe(200)
    // Fast traffic stays out of the log entirely.
    await request(instance.address().port, '/api/sessions', { headers })
    await vi.waitFor(() => { expect(samples).toHaveLength(1) }, { timeout: 2_000 })

    expect(samples[0]).toMatchObject({
      kind: 'api', method: 'GET', path: '/api/other', status: 200,
    })
    expect(samples[0]!.durationMs).toBeGreaterThanOrEqual(3_000)
    expect(JSON.stringify(samples)).not.toContain('secret-session')
  })
})

describe('compression contract boundaries', () => {
  it('keeps the static contract and leaves non-static event streams uncompressed', async () => {
    const inner = await upstream('remote-settings')
    const instance = await gateway(inner.port)
    const paired = await pair(instance)
    const headers = {
      ...browserHeaders(instance),
      cookie: `${SESSION_COOKIE}=${paired.session}`,
      'accept-encoding': 'gzip',
    }

    // `/plugins/` handled the same media type before this change; a regression here
    // broke DSH 0.1.7 boot ordering in CI, so the contract is pinned explicitly.
    const staticStream = await request(instance.address().port, '/plugins/sse-fixture', { headers })
    expect(staticStream.status).toBe(200)
    expect(staticStream.headers['content-encoding']).toBe('gzip')

    const apiStream = await request(instance.address().port, '/api/sse-fixture', { headers })
    expect(apiStream.status).toBe(200)
    expect(apiStream.headers['content-encoding']).toBeUndefined()
  })
})

describe('mobile document compression', () => {
  it('gzips the gateway-assembled mobile document when the client accepts gzip', async () => {
    const inner = await upstream('batched')
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-doc-gzip-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const mobileLayoutFile = join(directory, 'mobile-layout.js')
    await writeFile(mobileLayoutFile, 'globalThis.__documentGzipProbe = true;\n', 'utf8')
    const instance = await gateway(inner.port, { mobileLayoutFile })
    const paired = await pair(instance)
    const headers = {
      ...browserHeaders(instance),
      accept: 'text/html,application/xhtml+xml',
      cookie: `${SESSION_COOKIE}=${paired.session}`,
    }

    const plain = await request(instance.address().port, '/', { headers })
    expect(plain.status).toBe(200)
    expect(plain.headers['content-encoding']).toBeUndefined()
    expect(plain.headers.vary).toBe('Accept-Encoding')
    expect(plain.headers['cache-control']).toBe('no-store')
    expect(plain.headers.etag).toBeUndefined()

    const compressed = await request(instance.address().port, '/', {
      headers: { ...headers, 'accept-encoding': 'gzip' },
    })
    expect(compressed.status).toBe(200)
    expect(compressed.headers['content-encoding']).toBe('gzip')
    expect(compressed.headers.vary).toBe('Accept-Encoding')
    expect(compressed.headers['cache-control']).toBe('no-store')
    expect(compressed.headers.etag).toBeUndefined()
    expect(gunzipSync(compressed.rawBody)).toEqual(plain.rawBody)
    expect(compressed.rawBody.byteLength).toBeLessThan(plain.rawBody.byteLength)

    const conditional = await request(instance.address().port, '/', {
      headers: { ...headers, 'accept-encoding': 'gzip', 'if-none-match': '*' },
    })
    expect(conditional.status).toBe(200)
    expect(conditional.headers['cache-control']).toBe('no-store')
    expect(conditional.headers.etag).toBeUndefined()
    expect(gunzipSync(conditional.rawBody)).toEqual(plain.rawBody)
  })
})

describe('HTTP gateway catalog SWR cache', () => {
  const CATALOG_MARKER = 'x-dsh-mobile-catalog'
  const modelCatalogRoute = '/api/session/modelCatalog'

  interface CatalogRoute {
    readonly status?: number
    readonly body?: string
    readonly contentType?: string
    readonly setCookie?: string
    readonly chunkedBytes?: number
    readonly delayMs?: number
    readonly trickle?: boolean
  }

  const envelopeFor = (rpcId: string, model = 'composer-model-0'): string =>
    JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value: { default: { provider: 'p', model } } } })

  const catalogBody = (method: string, rpcId: string, args: unknown = {}): string =>
    JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } })

  async function catalogUpstream(route: (url: string) => CatalogRoute | undefined): Promise<{
    port: number
    observations: UpstreamObservation[]
    cookieGenerations: number
    socketCloses: () => number
  }> {
    const observations: UpstreamObservation[] = []
    let cookieGenerations = 0
    let socketCloses = 0
    const fillSockets = new WeakSet<Socket>()
    const server = createServer((incoming, response) => {
      const chunks: Buffer[] = []
      incoming.on('data', chunk => chunks.push(Buffer.from(chunk)))
      incoming.on('end', () => {
        const requestBody = Buffer.concat(chunks).toString('utf8')
        observations.push({
          method: incoming.method ?? '',
          url: incoming.url ?? '',
          headers: incoming.headers,
          body: requestBody,
        })
        if (incoming.url?.startsWith('/?token=') === true) {
          cookieGenerations += 1
          response.writeHead(303, {
            location: '/',
            'set-cookie': `dsh-upstream-v${cookieGenerations}=gen${cookieGenerations}; Max-Age=70; Path=/; HttpOnly; SameSite=Strict`,
          })
          response.end()
          return
        }
        const configured = route(incoming.url ?? '')
        if (configured === undefined) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end('{}')
          return
        }
        const respond = (): void => {
          const headers: Record<string, string> = { 'content-type': configured.contentType ?? 'application/json' }
          if (configured.setCookie !== undefined) headers['set-cookie'] = configured.setCookie
          const incomingRpcId = /"rpcId":"([^"]+)"/u.exec(requestBody)?.[1]
          if (configured.trickle === true && (incomingRpcId ?? '').startsWith('dsh-mobile-catalog-')) {
            fillSockets.add(incoming.socket)
            response.writeHead(configured.status ?? 200, headers)
            const drip = setInterval(() => { response.write('x') }, 150)
            response.once('close', () => clearInterval(drip))
            return
          }
          if (configured.chunkedBytes !== undefined) {
            response.writeHead(configured.status ?? 200, headers)
            const filler = 'x'.repeat(65_536)
            for (let written = 0; written < configured.chunkedBytes; written += filler.length) response.write(filler)
            response.end()
            return
          }
          const body = configured.body?.replaceAll('<echo>', incomingRpcId ?? 'none') ?? configured.body
          response.writeHead(configured.status ?? 200, headers)
          response.end(body)
        }
        if (configured.delayMs !== undefined) setTimeout(respond, configured.delayMs)
        else respond()
      })
    })
    server.on('connection', socket => { socket.once('close', () => { if (fillSockets.has(socket)) socketCloses += 1 }) })
    await listen(server)
    cleanups.push(() => new Promise<void>((resolve, reject) => server.close(error => { if (error === undefined) resolve(); else reject(error) })))
    return { port: (server.address() as AddressInfo).port, observations, cookieGenerations, socketCloses: () => socketCloses }
  }

  const authedHeaders = (instance: MobileAccessGateway, paired: Awaited<ReturnType<typeof pair>>): Record<string, string> => ({
    ...browserHeaders(instance),
    cookie: `${SESSION_COOKIE}=${paired.session}; ${DEVICE_COOKIE}=${paired.device}; ${CSRF_COOKIE}=${paired.csrf}`,
    [CSRF_HEADER]: paired.csrf,
    'content-type': 'application/json',
  })

  it('serves a cold fill as replay, then hits with per-caller rpcIds and one upstream call', async () => {
    const host = await catalogUpstream(url => url === modelCatalogRoute ? { body: envelopeFor('<echo>') } : undefined)
    const instance = await gateway(host.port)
    const paired = await pair(instance)
    const headers = authedHeaders(instance, paired)
    const first = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: catalogBody('session/modelCatalog', 'caller-1') })
    expect(first.status).toBe(200)
    expect(first.headers[CATALOG_MARKER]).toBe('replay')
    expect((JSON.parse(first.body) as { rpcId: string }).rpcId).toBe('caller-1')
    const second = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: catalogBody('session/modelCatalog', 'caller-2') })
    expect(second.headers[CATALOG_MARKER]).toBe('hit')
    expect((JSON.parse(second.body) as { rpcId: string }).rpcId).toBe('caller-2')
    const fills = host.observations.filter(observation => observation.url === modelCatalogRoute)
    expect(fills).toHaveLength(1)
    expect((JSON.parse(fills[0]?.body ?? '{}') as { rpcId: string }).rpcId).not.toBe('caller-1')
  })

  it('keeps cached bytes unreachable without authentication or CSRF', async () => {
    const canary = envelopeFor('<echo>', 'canary-model')
    const host = await catalogUpstream(url => url === modelCatalogRoute ? { body: canary } : undefined)
    const instance = await gateway(host.port)
    const paired = await pair(instance)
    const primed = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers: authedHeaders(instance, paired), body: catalogBody('session/modelCatalog', 'caller-1') })
    expect(primed.headers[CATALOG_MARKER]).toBe('replay')
    const anonymous = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers: browserHeaders(instance), body: catalogBody('session/modelCatalog', 'anon') })
    expect(anonymous.status).toBe(401)
    expect(anonymous.body).not.toContain('canary-model')
    const csrfMissing = await request(instance.address().port, modelCatalogRoute, {
      method: 'POST',
      headers: { ...authedHeaders(instance, paired), [CSRF_HEADER]: '' },
      body: catalogBody('session/modelCatalog', 'no-csrf'),
    })
    expect([401, 403]).toContain(csrfMissing.status)
    expect(csrfMissing.body).not.toContain('canary-model')
    expect(host.observations.filter(observation => observation.url === modelCatalogRoute)).toHaveLength(1)
  })

  it('starts no fallback for a disconnected waiter whose fill is unshareable', async () => {
    const host = await catalogUpstream(url => url === modelCatalogRoute ? { status: 500, body: 'late-failure', delayMs: 300 } : undefined)
    const instance = await gateway(host.port)
    const paired = await pair(instance)
    const aborted = beginRequest(instance.address().port, modelCatalogRoute, { method: 'POST', headers: authedHeaders(instance, paired), body: catalogBody('session/modelCatalog', 'gone') })
    await new Promise(resolve => setTimeout(resolve, 80))
    aborted.outgoing.destroy()
    await aborted.result.catch(() => undefined)
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(host.observations.filter(observation => observation.url === modelCatalogRoute)).toHaveLength(1)
  })

  it('serves gzip when accepted with correct length and Vary', async () => {
    const padded = (rpcId: string): string => JSON.stringify({
      type: 'server-response', rpcId,
      result: { ok: true, value: { default: { provider: 'p', model: 'composer-model-0' }, filler: 'y'.repeat(2_048) } },
    })
    const host = await catalogUpstream(url => url === modelCatalogRoute ? { body: padded('<echo>') } : undefined)
    const instance = await gateway(host.port)
    const paired = await pair(instance)
    const headers = { ...authedHeaders(instance, paired), 'accept-encoding': 'gzip' }
    const first = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: catalogBody('session/modelCatalog', 'caller-1') })
    const second = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: catalogBody('session/modelCatalog', 'caller-2') })
    expect(second.headers[CATALOG_MARKER]).toBe('hit')
    expect(second.headers['content-encoding']).toBe('gzip')
    expect(second.headers['content-length']).toBe(String(second.rawBody.length))
    expect(second.headers.vary).toContain('Accept-Encoding')
    expect((JSON.parse(gunzipSync(second.rawBody).toString('utf8')) as { rpcId: string }).rpcId).toBe('caller-2')
    const plain = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers: authedHeaders(instance, paired), body: catalogBody('session/modelCatalog', 'caller-3') })
    expect(plain.headers['content-encoding']).toBeUndefined()
    expect((JSON.parse(plain.body) as { rpcId: string }).rpcId).toBe('caller-3')
  })

  it('collapses concurrent callers into one fill with correct per-caller ids', async () => {
    const host = await catalogUpstream(url => url === modelCatalogRoute ? { body: envelopeFor('<echo>') } : undefined)
    const instance = await gateway(host.port)
    const paired = await pair(instance)
    const headers = authedHeaders(instance, paired)
    const results = await Promise.all([1, 2, 3].map(index =>
      request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: catalogBody('session/modelCatalog', `concurrent-${index}`) })))
    for (const [index, result] of results.entries()) {
      expect(result.status).toBe(200)
      expect((JSON.parse(result.body) as { rpcId: string }).rpcId).toBe(`concurrent-${index + 1}`)
    }
    expect(host.observations.filter(observation => observation.url === modelCatalogRoute)).toHaveLength(1)
  })

  it('invalidates on mutation-set 2xx responses but not on reads or failed mutations', async () => {
    const host = await catalogUpstream(url => {
      if (url === modelCatalogRoute) return { body: envelopeFor('<echo>') }
      if (url === '/api/credentials/unset') return { status: 500, body: '{"error":"no"}' }
      return undefined
    })
    const instance = await gateway(host.port)
    const paired = await pair(instance)
    const headers = authedHeaders(instance, paired)
    await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: catalogBody('session/modelCatalog', 'caller-1') })
    expect((await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: catalogBody('session/modelCatalog', 'caller-2') })).headers[CATALOG_MARKER]).toBe('hit')
    await request(instance.address().port, '/api/session/list', { method: 'POST', headers, body: catalogBody('session/list', 'read-1', { request: {} }) })
    expect((await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: catalogBody('session/modelCatalog', 'caller-3') })).headers[CATALOG_MARKER]).toBe('hit')
    await request(instance.address().port, '/api/credentials/unset', { method: 'POST', headers, body: catalogBody('credentials/unset', 'mut-1') })
    expect((await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: catalogBody('session/modelCatalog', 'caller-4') })).headers[CATALOG_MARKER]).toBe('hit')
    await request(instance.address().port, '/api/credentials/set', { method: 'POST', headers, body: catalogBody('credentials/set', 'mut-2') })
    const after = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: catalogBody('session/modelCatalog', 'caller-5') })
    expect(after.headers[CATALOG_MARKER]).toBe('replay')
    expect(host.observations.filter(observation => observation.url === modelCatalogRoute)).toHaveLength(2)
  })

  it('misses again after an upstream identity change', async () => {
    const host = await catalogUpstream(url => url === modelCatalogRoute ? { body: envelopeFor('<echo>') } : undefined)
    const instance = await gateway(host.port, {}, undefined, `http://127.0.0.1:${String(host.port)}/?token=test-launch-token`)
    const paired = await pair(instance)
    const headers = authedHeaders(instance, paired)
    expect((await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: catalogBody('session/modelCatalog', 'caller-1') })).headers[CATALOG_MARKER]).toBe('replay')
    expect((await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: catalogBody('session/modelCatalog', 'caller-2') })).headers[CATALOG_MARKER]).toBe('hit')
    host.observations.length = 0
    // Past the refresh margin the next snapshot exchanges a fresh upstream
    // cookie; the new identity digest must drop the warmed entry.
    vi.useFakeTimers({ now: Date.now() + 65_000, toFake: ['Date'] })
    try {
      // The renewal-triggering request itself takes the ordinary path once
      // (its snapshot was superseded mid-acquisition); the next request
      // fills under the new identity.
      const transition = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: catalogBody('session/modelCatalog', 'caller-3') })
      expect(transition.headers[CATALOG_MARKER]).toBe('miss-passthrough')
      expect((await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: catalogBody('session/modelCatalog', 'caller-4') })).headers[CATALOG_MARKER]).toBe('replay')
    } finally {
      vi.useRealTimers()
    }
  })

  it('falls back per caller with the original bytes when the fill is unshareable', async () => {
    const host = await catalogUpstream(url => url === modelCatalogRoute ? { status: 500, body: 'boom-upstream' } : undefined)
    const instance = await gateway(host.port)
    const paired = await pair(instance)
    const body = catalogBody('session/modelCatalog', 'caller-1')
    const result = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers: authedHeaders(instance, paired), body })
    expect(result.status).toBe(500)
    expect(result.body).toBe('boom-upstream')
    expect(result.headers[CATALOG_MARKER]).toBe('miss-passthrough')
    const calls = host.observations.filter(observation => observation.url === modelCatalogRoute)
    expect(calls).toHaveLength(2)
    expect(calls[1]?.body).toBe(body)
  })

  it('never caches or shares a fill that carries Set-Cookie', async () => {
    let visits = 0
    const host = await catalogUpstream(url => url === modelCatalogRoute
      ? { body: envelopeFor('<echo>'), setCookie: 'renewal=1; Path=/' }
      : undefined)
    const instance = await gateway(host.port)
    const paired = await pair(instance)
    const result = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers: authedHeaders(instance, paired), body: catalogBody('session/modelCatalog', 'caller-1') })
    expect(result.headers['set-cookie']).toBeUndefined()
    expect(result.headers[CATALOG_MARKER]).toBe('miss-passthrough')
    expect(host.observations.filter(observation => observation.url === modelCatalogRoute)).toHaveLength(2)
  })

  it('aborts an oversize chunked fill at the streaming cap and falls back', async () => {
    const host = await catalogUpstream(url => url === modelCatalogRoute ? { chunkedBytes: 3_145_728 } : undefined)
    const instance = await gateway(host.port)
    const paired = await pair(instance)
    const result = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers: authedHeaders(instance, paired), body: catalogBody('session/modelCatalog', 'caller-1') })
    expect(result.status).toBe(200)
    expect(result.headers[CATALOG_MARKER]).toBe('miss-passthrough')
    expect(result.body.length).toBe(3_145_728)
    expect(host.observations.filter(observation => observation.url === modelCatalogRoute)).toHaveLength(2)
  })

  it('falls back when the fill envelope does not echo its own rpcId', async () => {
    const host = await catalogUpstream(url => url === modelCatalogRoute ? { body: envelopeFor('someone-else') } : undefined)
    const instance = await gateway(host.port)
    const paired = await pair(instance)
    const result = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers: authedHeaders(instance, paired), body: catalogBody('session/modelCatalog', 'caller-1') })
    expect(result.status).toBe(200)
    expect(result.headers[CATALOG_MARKER]).toBe('miss-passthrough')
    // The ordinary path is verbatim: the upstream's mismatched id reaches the caller untouched.
    expect((JSON.parse(result.body) as { rpcId: string }).rpcId).toBe('someone-else')
    expect(host.observations.filter(observation => observation.url === modelCatalogRoute)).toHaveLength(2)
  })

  it('bypasses the cache entirely when disabled or when a document view is requested', async () => {
    const host = await catalogUpstream(url => url === modelCatalogRoute ? { body: envelopeFor('<echo>') } : undefined)
    const disabled = await gateway(host.port, { catalogCache: false })
    const pairedDisabled = await pair(disabled)
    const headersDisabled = authedHeaders(disabled, pairedDisabled)
    await request(disabled.address().port, modelCatalogRoute, { method: 'POST', headers: headersDisabled, body: catalogBody('session/modelCatalog', 'a') })
    const second = await request(disabled.address().port, modelCatalogRoute, { method: 'POST', headers: headersDisabled, body: catalogBody('session/modelCatalog', 'b') })
    expect(second.headers[CATALOG_MARKER]).toBeUndefined()
    expect(host.observations.filter(observation => observation.url === modelCatalogRoute)).toHaveLength(2)
    host.observations.length = 0
    const instance = await gateway(host.port)
    const paired = await pair(instance)
    const viewRejected = await request(instance.address().port, modelCatalogRoute, {
      method: 'POST',
      headers: { ...authedHeaders(instance, paired), 'x-dsh-mobile-view': 'not-a-view' },
      body: catalogBody('session/modelCatalog', 'c'),
    })
    expect(viewRejected.status).toBeGreaterThanOrEqual(400)
    expect(viewRejected.status).toBeLessThan(500)
    expect(host.observations).toHaveLength(0)
  })

  it('forwards ineligible candidate bodies byte-for-byte through the ordinary path', async () => {
    const host = await catalogUpstream(url => url === modelCatalogRoute ? { body: envelopeFor('<echo>') } : undefined)
    const instance = await gateway(host.port)
    const paired = await pair(instance)
    const body = JSON.stringify({ type: 'client-request', rpcId: 'caller-1', method: 'session/modelCatalog', payload: { args: { extra: 1 } }, trailing: 'ignored' })
    const result = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers: authedHeaders(instance, paired), body })
    expect(result.status).toBe(200)
    expect(result.headers[CATALOG_MARKER]).toBeUndefined()
    expect(host.observations.find(observation => observation.url === modelCatalogRoute)?.body).toBe(body)
  })

  it('keeps a fill alive after its leading caller disconnects', async () => {
    const host = await catalogUpstream(url => url === modelCatalogRoute ? { body: envelopeFor('<echo>'), delayMs: 250 } : undefined)
    const instance = await gateway(host.port)
    const paired = await pair(instance)
    const headers = authedHeaders(instance, paired)
    const aborted = beginRequest(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: catalogBody('session/modelCatalog', 'gone') })
    await new Promise(resolve => setTimeout(resolve, 50))
    aborted.outgoing.destroy()
    await aborted.result.catch(() => undefined)
    await new Promise(resolve => setTimeout(resolve, 400))
    const later = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: catalogBody('session/modelCatalog', 'later') })
    expect(later.headers[CATALOG_MARKER]).toBe('hit')
    expect(host.observations.filter(observation => observation.url === modelCatalogRoute)).toHaveLength(1)
  })

  it('aborts owned fills on gateway shutdown without unhandled rejections', async () => {
    const host = await catalogUpstream(url => url === modelCatalogRoute ? { body: envelopeFor('<echo>'), delayMs: 5_000 } : undefined)
    const instance = await gateway(host.port)
    const paired = await pair(instance)
    const rejections: unknown[] = []
    const capture = (reason: unknown): void => { rejections.push(reason) }
    process.on('unhandledRejection', capture)
    try {
      const pending = request(instance.address().port, modelCatalogRoute, { method: 'POST', headers: authedHeaders(instance, paired), body: catalogBody('session/modelCatalog', 'caller-1') })
      await vi.waitFor(() => expect(host.observations.some(observation => observation.url === modelCatalogRoute)).toBe(true), { timeout: 5_000 })
      const closed = instance.close()
      await Promise.allSettled([pending, closed])
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(rejections).toEqual([])
    } finally {
      process.off('unhandledRejection', capture)
    }
  })

  it('aborts a trickling fill at the absolute deadline and releases its slot', async () => {
    const host = await catalogUpstream(url => url === modelCatalogRoute
      ? { body: envelopeFor('fill-id'), trickle: true }
      : undefined)
    const instance = await gateway(host.port, { upstreamTimeoutMs: 1_000 })
    const paired = await pair(instance)
    const headers = authedHeaders(instance, paired)
    const started = Date.now()
    const first = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: catalogBody('session/modelCatalog', 'caller-1') })
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(first.headers[CATALOG_MARKER]).toBe('miss-passthrough')
    const second = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: catalogBody('session/modelCatalog', 'caller-2') })
    expect(second.status).toBe(200)
  })

  it('discards a pending fill when the upstream identity changes mid-flight', async () => {
    const host = await catalogUpstream(url => url === modelCatalogRoute ? { body: envelopeFor('<echo>'), delayMs: 400 } : undefined)
    const instance = await gateway(host.port, {}, undefined, `http://127.0.0.1:${String(host.port)}/?token=test-launch-token`)
    const paired = await pair(instance)
    const headers = authedHeaders(instance, paired)
    const firstPending = request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: catalogBody('session/modelCatalog', 'caller-1') })
    await new Promise(resolve => setTimeout(resolve, 100))
    vi.useFakeTimers({ now: Date.now() + 65_000, toFake: ['Date'] })
    let second: HttpResult | undefined
    try {
      const secondPending = request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: catalogBody('session/modelCatalog', 'caller-2') })
      const first = await firstPending
      second = await secondPending
      vi.useRealTimers()
      expect(first.headers[CATALOG_MARKER]).toBe('miss-passthrough')
      // The request that triggered the renewal runs ordinary once; a follow-up
      // fills under the new identity.
      expect(second.headers[CATALOG_MARKER]).toBe('miss-passthrough')
      const after = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: catalogBody('session/modelCatalog', 'caller-3') })
      expect(after.headers[CATALOG_MARKER]).toBe('replay')
      expect((JSON.parse(after.body) as { rpcId: string }).rpcId).toBe('caller-3')
    } finally {
      vi.useRealTimers()
    }
    void second
  })

  it('sends the captured identity snapshot cookie with the fill', async () => {
    const host = await catalogUpstream(url => url === modelCatalogRoute ? { body: envelopeFor('<echo>') } : undefined)
    const instance = await gateway(host.port, {}, undefined, `http://127.0.0.1:${String(host.port)}/?token=test-launch-token`)
    const paired = await pair(instance)
    await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers: authedHeaders(instance, paired), body: catalogBody('session/modelCatalog', 'caller-1') })
    const fill = host.observations.find(observation => observation.url === modelCatalogRoute)
    expect(fill?.headers.cookie).toBe('dsh-upstream-v1=gen1')
  })

  it('serves llm/listProviders replays and hits through the gateway', async () => {
    const host = await catalogUpstream(url => url === '/api/llm/listProviders' ? { body: envelopeFor('<echo>') } : undefined)
    const instance = await gateway(host.port)
    const paired = await pair(instance)
    const headers = authedHeaders(instance, paired)
    const first = await request(instance.address().port, '/api/llm/listProviders', { method: 'POST', headers, body: catalogBody('llm/listProviders', 'caller-1') })
    expect(first.headers[CATALOG_MARKER]).toBe('replay')
    const second = await request(instance.address().port, '/api/llm/listProviders', { method: 'POST', headers, body: catalogBody('llm/listProviders', 'caller-2') })
    expect(second.headers[CATALOG_MARKER]).toBe('hit')
    expect((JSON.parse(second.body) as { rpcId: string }).rpcId).toBe('caller-2')
  })

  it('falls back on a non-JSON media type without caching', async () => {
    const host = await catalogUpstream(url => url === modelCatalogRoute ? { body: 'plain-not-json', contentType: 'text/plain' } : undefined)
    const instance = await gateway(host.port)
    const paired = await pair(instance)
    const result = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers: authedHeaders(instance, paired), body: catalogBody('session/modelCatalog', 'caller-1') })
    expect(result.status).toBe(200)
    expect(result.body).toBe('plain-not-json')
    expect(result.headers[CATALOG_MARKER]).toBe('miss-passthrough')
    expect(result.headers['content-type']).toContain('text/plain')
  })

  it('starts no fallback request for a waiter that disconnects while blocked on a fill', async () => {
    const host = await catalogUpstream(url => url === modelCatalogRoute ? { body: envelopeFor('<echo>'), delayMs: 300 } : undefined)
    const instance = await gateway(host.port)
    const paired = await pair(instance)
    const aborted = beginRequest(instance.address().port, modelCatalogRoute, { method: 'POST', headers: authedHeaders(instance, paired), body: catalogBody('session/modelCatalog', 'gone') })
    await new Promise(resolve => setTimeout(resolve, 80))
    aborted.outgoing.destroy()
    await aborted.result.catch(() => undefined)
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(host.observations.filter(observation => observation.url === modelCatalogRoute)).toHaveLength(1)
  })

  it('destroys the fill socket when headers are unshareable', async () => {
    const host = await catalogUpstream(url => url === modelCatalogRoute
      ? { status: 500, body: 'nope', trickle: true }
      : undefined)
    const instance = await gateway(host.port)
    const paired = await pair(instance)
    const result = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers: authedHeaders(instance, paired), body: catalogBody('session/modelCatalog', 'caller-1') })
    expect(result.status).toBe(500)
    expect(result.headers[CATALOG_MARKER]).toBe('miss-passthrough')
    // The rejected fill's socket must be torn down, not left trickling untracked.
    await vi.waitFor(() => expect(host.socketCloses()).toBeGreaterThan(0), { timeout: 3_000 })
  })

  it('enforces the configured body limit on candidate cache requests', async () => {
    const host = await catalogUpstream(url => url === modelCatalogRoute ? { body: envelopeFor('<echo>') } : undefined)
    const instance = await gateway(host.port, { maxBodyBytes: 1_024 })
    const paired = await pair(instance)
    const headers = authedHeaders(instance, paired)
    // Trailing whitespace keeps the envelope eligible while exceeding the
    // configured limit, so only the candidate reader can reject it.
    const padded = `${catalogBody('session/modelCatalog', 'caller-1')}\n${' '.repeat(2_048)}`
    const first = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: padded })
    expect(first.status).toBe(413)
    const primed = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: catalogBody('session/modelCatalog', 'caller-2') })
    expect(primed.headers[CATALOG_MARKER]).toBe('replay')
    const warm = await request(instance.address().port, modelCatalogRoute, { method: 'POST', headers, body: padded })
    expect(warm.status).toBe(413)
  })

  it('defaults catalogCache to true, accepts false, and rejects invalid values', () => {
    const base = {
      listenHost: '127.0.0.1',
      listenPort: 0,
      upstreamOrigin: 'http://127.0.0.1:1',
      publicAuthorities: ['127.0.0.1'],
      allowedCidrs: ['127.0.0.0/8'],
      stateFile: join(tmpdir(), `dsh-mobile-catalog-config-${crypto.randomUUID()}.json`),
      tls: { mode: 'disabled' as const },
    }
    expect(parseGatewayConfig(base).catalogCache).toBe(true)
    expect(parseGatewayConfig({ ...base, catalogCache: false }).catalogCache).toBe(false)
    expect(() => parseGatewayConfig({ ...base, catalogCache: 'yes' })).toThrow()
  })
})

describe('gateway performance caches and streams', () => {
  it('keeps one batch representation, expires idle batches, and clears caches on close', async () => {
    const fixture = await mobileBatchFixture()
    const { inner, instance, headers, path } = fixture
    const identity = await request(instance.address().port, path, { headers })
    expect(identity.status).toBe(200)
    const compressed = await request(instance.address().port, path, {
      headers: { ...headers, 'accept-encoding': 'gzip' },
    })
    expect(compressed.status).toBe(200)
    expect(compressed.headers['content-encoding']).toBe('gzip')
    expect(gunzipSync(compressed.rawBody)).toEqual(identity.rawBody)

    const batches = (instance as unknown as {
      readonly mobileBootBatches: Map<string, {
        body?: Buffer
        gzipBody?: Buffer
        lastAccessAt: number
        plan: { key: string }
      }>
    }).mobileBootBatches
    const stored = [...batches.values()][0]!
    expect(stored.body).toBeInstanceOf(Buffer)
    expect('gzipBody' in stored).toBe(false)

    // An idle batch past its TTL is dropped rather than served from stale memory.
    stored.lastAccessAt = Date.now() - 6 * 60_000
    const expired = await request(instance.address().port, path, { headers })
    expect(expired.status).toBe(404)
    expect(batches.size).toBe(0)

    // Re-requesting the page re-registers the plan; closing clears plans and sizes.
    const again = await request(instance.address().port, '/', { headers })
    expect(again.status).toBe(200)
    const batchAgain = await request(instance.address().port, path, { headers })
    expect(batchAgain.status).toBe(200)
    const cache = (instance as unknown as {
      readonly bootEntrySizeCache: Map<string, unknown>
    }).bootEntrySizeCache
    expect(batches.size).toBeGreaterThan(0)
    expect(cache.size).toBeGreaterThan(0)
    await instance.close()
    expect(batches.size).toBe(0)
    expect(cache.size).toBe(0)
    expect(inner.observations.length).toBeGreaterThan(0)
  })

  it('evicts least-recently-used batch bodies to stay within the total byte budget', async () => {
    const fixture = await mobileBatchFixture()
    const { instance } = fixture
    const batches = (instance as unknown as {
      readonly mobileBootBatches: Map<string, {
        body?: Buffer
        etag?: string
        layoutMtimeMs?: number
        lastAccessAt: number
      }>
    }).mobileBootBatches
    const remember = (instance as unknown as {
      rememberMobileBootBatch(plan: { key: string; path: string; entries: [] }): void
    }).rememberMobileBootBatch.bind(instance)
    batches.clear()
    const tenMegabytes = 10 * 1024 * 1024
    for (const key of ['a', 'b', 'c', 'd']) {
      remember({ key, path: `/mobile-access/mobile-boot/${key}.js`, entries: [] })
      const stored = batches.get(key)!
      stored.body = Buffer.alloc(tenMegabytes, 1)
      stored.etag = key
      stored.layoutMtimeMs = 1
      stored.lastAccessAt = Date.now()
    }
    // Adding another plan trims the oldest assembled body first, keeping its plan.
    remember({ key: 'e', path: '/mobile-access/mobile-boot/e.js', entries: [] })
    const cachedBytes = [...batches.values()].reduce((total, stored) => total + (stored.body?.byteLength ?? 0), 0)
    expect(cachedBytes).toBeLessThanOrEqual(32 * 1024 * 1024)
    expect(batches.get('a')?.body).toBeUndefined()
    expect(batches.get('a')).toBeDefined()
    expect(batches.get('d')?.body).toBeInstanceOf(Buffer)
  })

  it('returns 404 instead of an undefined ETag when the revision changes during batch assembly', async () => {
    let releaseBundles!: () => void
    const bundlesReleased = new Promise<void>(resolve => { releaseBundles = resolve })
    const fixture = await mobileBatchFixture(async (incoming) => {
      if (incoming.headers['x-dsh-mobile-size-probe'] !== undefined || incoming.method !== 'GET') return false
      await bundlesReleased
      return false
    })
    const pending = beginRequest(fixture.instance.address().port, fixture.path, { headers: fixture.headers })
    await vi.waitFor(() => {
      expect(fixture.inner.observations.filter(
        entry => entry.method === 'GET' && entry.headers['x-dsh-mobile-size-probe'] === undefined && entry.url.startsWith('/plugins/'),
      )).toHaveLength(2)
    })
    const internals = fixture.instance as unknown as { syncMobileBootRevision(revision: string): void }
    internals.syncMobileBootRevision('changed-during-assembly')
    releaseBundles()
    const result = await pending.result
    expect(result.status).toBe(404)
    expect(JSON.parse(result.body)).toEqual({ error: 'not_found' })
    expect(result.headers.etag).toBeUndefined()
  })

  it('returns 404 instead of a stale batch when the cache is cleared during assembly', async () => {
    let releaseBundles!: () => void
    const bundlesReleased = new Promise<void>(resolve => { releaseBundles = resolve })
    const fixture = await mobileBatchFixture(async (incoming) => {
      if (incoming.headers['x-dsh-mobile-size-probe'] !== undefined || incoming.method !== 'GET') return false
      await bundlesReleased
      return false
    })
    const pending = beginRequest(fixture.instance.address().port, fixture.path, { headers: fixture.headers })
    await vi.waitFor(() => {
      expect(fixture.inner.observations.filter(
        entry => entry.method === 'GET' && entry.headers['x-dsh-mobile-size-probe'] === undefined && entry.url.startsWith('/plugins/'),
      )).toHaveLength(2)
    })
    const internals = fixture.instance as unknown as { clearMobileBootBatches(): void }
    internals.clearMobileBootBatches()
    releaseBundles()
    const result = await pending.result
    expect(result.status).toBe(404)
    expect(JSON.parse(result.body)).toEqual({ error: 'not_found' })
    expect(result.headers.etag).toBeUndefined()
  })

  it('keys entry sizes by revision, reuses assembled body lengths, and bounds the size cache', async () => {
    const fixture = await mobileBatchFixture()
    const { inner, instance, headers, path } = fixture
    const probes = (): number => inner.observations.filter(
      observation => observation.headers['x-dsh-mobile-size-probe'] === '1',
    ).length
    const initialProbes = probes()
    expect(initialProbes).toBeGreaterThan(0)

    const sizeCache = (instance as unknown as {
      readonly bootEntrySizeCache: Map<string, { at: number }>
      rememberBootEntrySize(source: string, rev: string | undefined, size: number): void
      resolveMobileBootSizes(entries: readonly { id: string; url: string; rev: string }[], signal?: AbortSignal): Promise<{
        sizes: Map<string, number>
        passThrough: Set<string>
      }>
      readonly mobileBootBatches: Map<string, { plan: { entries: readonly { id: string; url: string; rev: string }[] } }>
    }).bootEntrySizeCache
    for (const entry of sizeCache.values()) entry.at -= 60_000

    // A revision-keyed size stays valid past the legacy 30 second TTL.
    const repeated = await request(instance.address().port, '/', { headers })
    expect(repeated.status).toBe(200)
    expect(probes()).toBe(initialProbes)

    // Clearing for a new upstream revision forces a fresh probe.
    const internals = instance as unknown as { syncMobileBootRevision(revision: string): void }
    internals.syncMobileBootRevision('next-revision')
    const afterRevision = await request(instance.address().port, '/', { headers })
    expect(afterRevision.status).toBe(200)
    expect(probes()).toBeGreaterThan(initialProbes)

    // After an assembled batch reads the bundles, projection reuses those lengths.
    sizeCache.clear()
    const batch = await request(instance.address().port, path, { headers })
    expect(batch.status).toBe(200)
    const probesAfterBatch = probes()
    const entries = [...(instance as unknown as {
      readonly mobileBootBatches: Map<string, { plan: { entries: readonly { id: string; url: string; rev: string }[] } }>
    }).mobileBootBatches.values()][0]!.plan.entries
    const resolved = await (instance as unknown as {
      resolveMobileBootSizes(entries: readonly { id: string; url: string; rev: string }[], signal?: AbortSignal): Promise<{
        sizes: Map<string, number>
      }>
    }).resolveMobileBootSizes(entries, new AbortController().signal)
    expect(probes()).toBe(probesAfterBatch)
    expect(resolved.sizes.size).toBeGreaterThan(0)

    // The size cache has a hard LRU bound.
    const internalsWithSize = instance as unknown as {
      rememberBootEntrySize(source: string, rev: string | undefined, size: number): void
    }
    for (let index = 0; index < 300; index++) {
      internalsWithSize.rememberBootEntrySize(`/plugins/extra-${String(index)}.js`, `rev-${String(index)}`, 10)
    }
    expect(sizeCache.size).toBe(256)
    expect([...sizeCache.keys()][0]).not.toContain('extra-0.js')
  })

  it('refreshes MRU on assembly completion and still serves a batch whose body was trimmed under budget', async () => {
    let releaseBundles!: () => void
    const bundlesReleased = new Promise<void>(resolve => { releaseBundles = resolve })
    const fixture = await mobileBatchFixture(async (incoming) => {
      if (incoming.headers['x-dsh-mobile-size-probe'] !== undefined || incoming.method !== 'GET') return false
      await bundlesReleased
      return false
    })
    const internals = fixture.instance as unknown as {
      readonly mobileBootBatches: Map<string, {
        body?: Buffer
        etag?: string
        layoutMtimeMs?: number
        lastAccessAt: number
      }>
      rememberMobileBootBatch(plan: { key: string; path: string; entries: [] }): void
      trimMobileBootBatchCache(): void
    }
    const batches = internals.mobileBootBatches
    const targetKey = [...batches.keys()][0]!
    const targetStored = batches.get(targetKey)!
    const pending = beginRequest(fixture.instance.address().port, fixture.path, { headers: fixture.headers })
    await vi.waitFor(() => {
      expect(fixture.inner.observations.filter(
        entry => entry.method === 'GET' && entry.headers['x-dsh-mobile-size-probe'] === undefined && entry.url.startsWith('/plugins/'),
      )).toHaveLength(2)
    })

    // Fill the cache above 32 MiB after the target started assembling so target is older
    // in Map order, and age target's lastAccessAt past the TTL while assembly is in flight.
    targetStored.lastAccessAt = Date.now() - 10 * 60_000
    const twelveMegabytes = 12 * 1024 * 1024
    for (const filler of ['fill-1', 'fill-2', 'fill-3']) {
      internals.rememberMobileBootBatch({ key: filler, path: `/mobile-access/mobile-boot/${filler}.js`, entries: [] })
      const stored = batches.get(filler)!
      stored.body = Buffer.alloc(twelveMegabytes, 1)
      stored.etag = filler
      stored.layoutMtimeMs = 1
      stored.lastAccessAt = Date.now()
    }
    internals.trimMobileBootBatchCache()
    // An in-flight assembly must not be TTL-evicted.
    expect(batches.get(targetKey)).toBe(targetStored)

    releaseBundles()
    const result = await pending.result
    expect(result.status).toBe(200)
    expect(result.headers.etag).toMatch(/^"[0-9a-f]{64}"$/u)
    expect(result.body.length).toBeGreaterThan(0)
    // Assembly completion moved the target to MRU before trimming, so it stayed resident.
    expect([...batches.keys()].at(-1)).toBe(targetKey)
    expect(batches.get(targetKey)?.body).toBeInstanceOf(Buffer)
    expect(batches.get('fill-1')?.body).toBeUndefined()
  })

  it('delivers 200 with ETag when a live entry body is trimmed right before the waiter resumes', async () => {
    let releaseBundles!: () => void
    const bundlesReleased = new Promise<void>(resolve => { releaseBundles = resolve })
    const fixture = await mobileBatchFixture(async (incoming) => {
      if (incoming.headers['x-dsh-mobile-size-probe'] !== undefined || incoming.method !== 'GET') return false
      await bundlesReleased
      return false
    })
    const batches = (fixture.instance as unknown as {
      readonly mobileBootBatches: Map<string, {
        body?: Buffer
        etag?: string
        layoutMtimeMs?: number
        assembly?: { readonly task: Promise<{ readonly body: Buffer; readonly etag: string }> }
      }>
    }).mobileBootBatches
    const targetKey = [...batches.keys()][0]!
    const targetStored = batches.get(targetKey)!
    const pending = beginRequest(fixture.instance.address().port, fixture.path, { headers: fixture.headers })
    await vi.waitFor(() => {
      expect(targetStored.assembly).toBeDefined()
    })
    // Simulate another entry trimming this live entry's resident body/etag after
    // assembly resolves but before serveMobileBootBatch continues its microtask.
    targetStored.assembly!.task.then(() => {
      delete targetStored.body
      delete targetStored.etag
      delete targetStored.layoutMtimeMs
    })
    releaseBundles()
    const result = await pending.result
    expect(result.status).toBe(200)
    expect(result.headers.etag).toMatch(/^"[0-9a-f]{64}"$/u)
    expect(result.body.length).toBeGreaterThan(0)
    expect(batches.get(targetKey)).toBe(targetStored)
    expect(targetStored.body).toBeUndefined()
  })
})
