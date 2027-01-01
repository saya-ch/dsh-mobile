import { Context, type Message } from '@deepseek-ai/cordis'
import type { WebRoute, WebServer } from '@deepseek-ai/dsh-host-webserver'
import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import { createHash, X509Certificate } from 'node:crypto'
import { generateKeyPairSync, verify as verifySignature } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { createTestTlsChain } from './tls-fixtures.js'
import { createServer, request as requestHttp, type IncomingHttpHeaders, type IncomingMessage } from 'node:http'
import { connect as connectHttp2, createServer as createHttp2Server, type ServerHttp2Session, type ServerHttp2Stream } from 'node:http2'
import { request as requestHttps } from 'node:https'
import { chmod, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { connect, type AddressInfo } from 'node:net'
import { checkServerIdentity, connect as connectTls } from 'node:tls'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { generate } from 'selfsigned'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Config, parseGatewayConfig, type PluginConfig } from '../src/config.js'
import { JsonMobileAccessControlStore, MobileAccessGatewayController } from '../src/control.js'
import { parseCidr, RequestTrustPolicy } from '../src/network.js'
import * as network from '../src/network.js'
import * as managedSetup from '../src/managed-setup.js'
import * as lanRebind from '../src/lan-rebind.js'
import { MobileAccessReconfigurationError } from '../src/control.js'
import { ApnsOwnerManager, apply, awaitOptionalReadiness, awaitStartupGate, createStartupGate, frpIngressGatewayConfig, inject, originGatewayConfig, remoteChannelDiagnostic, remoteGatewayConfig, resolveTrustedStateDirectory, settleCleanupSteps, upstreamAuthenticatedUrl } from '../src/plugin.js'
import { parseOriginSettings } from '../src/origin-proxy-config.js'
import { parseFrpSettings } from '../src/frp-config.js'
import { ensureFrpIngressCertificate } from '../src/frp-ingress.js'
import { DSH_MOBILE_VERSION, MINIMUM_ANDROID_APP_VERSION } from '../src/version.js'
import { DESKTOP_ADMIN_HEADER, DESKTOP_ADMIN_MARKER, WEB_ADMIN_HEADER, WEB_ADMIN_MARKER } from '../src/local-admin-host.js'
import { AccessController } from '../src/access.js'
import { SESSION_COOKIE } from '../src/http-security.js'
import { buildExtensionWorkerEntry } from './helpers/extension-worker-build.js'
import { assertListenerStopped, captureGatewayListener, type CapturedListener } from './helpers/loopback-lifecycle.js'
import { parseUnavailableExtensionHosts } from '../src/extension-recovery-ui.js'
import { CaddyComponentManager, CADDY_VERSION, type CaddyArtifact } from '../src/caddy-component.js'
import * as cloudflared from '../src/cloudflared-component.js'
import * as cpolar from '../src/cpolar-component.js'
import * as frp from '../src/frp-component.js'
import * as iroh from '../src/iroh-component.js'
import { IrohController } from '../src/iroh.js'
import { CaddyController } from '../src/caddy.js'
import { ManagedOriginController } from '../src/managed-origin.js'
import { PluginReleaseManager } from '../src/release-update.js'
import { RemoteProviderCoordinator } from '../src/remote.js'
import { FunnelController, type FunnelControllerOptions } from '../src/funnel.js'
import { FrpController, type FrpControllerOptions } from '../src/frp.js'
import { MobileAccessGateway } from '../src/gateway.js'
import { TaskProgressTracker, TASK_PROGRESS_RETENTION_MS, type TaskProgressSnapshot } from '../src/task-progress.js'
import { TaskEventHub } from '../src/task-events.js'
import { PushGatewayCoordinator, type PushGatewayOriginBinding, type PushGatewayService } from '../src/mobile-push/gateway.js'
import { PushDelivery } from '../src/mobile-push/delivery.js'
import { PushRegistry, vapidFingerprint } from '../src/mobile-push/registry.js'
import { JsonPushStore } from '../src/mobile-push/store.js'
import { createVapidKeys, PushSender } from '../src/mobile-push/sender.js'
import { ApnsConfigStore, apnsConfigFingerprint, type ApnsConfig } from '../src/mobile-push/apns-config.js'
import { ApnsAdminError } from '../src/mobile-push/apns-contracts.js'
import { ApnsDelivery } from '../src/mobile-push/apns-delivery.js'
import { writeApnsPrivateFile } from '../src/mobile-push/apns-private-io.js'
import { ApnsRegistry } from '../src/mobile-push/apns-registry.js'
import { ApnsSender } from '../src/mobile-push/apns-sender.js'
import type { PushHost, PushOwner, PushPreferences } from '../src/mobile-push/contracts.js'

const contexts: Context[] = []
const temporaryDirectories: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await Promise.all(contexts.splice(0).map(context => context.fiber.dispose()))
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

async function invoke(
  route: WebRoute,
  method: 'GET' | 'POST' | 'DELETE' | 'PUT' | 'OPTIONS',
  path: string,
  body = '',
  hostHostname = '127.0.0.1',
  requestHeaders?: Record<string, string>,
  directPeer?: string,
  admittedPeer?: object,
): Promise<{ status: number; body: string; headers: IncomingHttpHeaders }> {
  const server = createServer((request, response) => {
    // Controlled admission fixture; the transport itself remains on loopback.
    if (directPeer !== undefined) Object.defineProperty(request.socket, 'remoteAddress', { value: directPeer })
    void Reflect.apply(route.handler, route, [request, response, admittedPeer])
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const port = (server.address() as AddressInfo).port
  const authority = `${hostHostname}:${String(port)}`
  try {
    return await new Promise((resolve, reject) => {
      const request = requestHttp({
        host: '127.0.0.1',
        port,
        method,
        path,
        // Keep-alive sockets parked in the global agent hold loopback ports from
        // the same ephemeral range this fixture probes for the origin listener.
        agent: false,
        headers: {
          host: authority,
          ...(method === 'POST' ? {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
          } : {}),
          ...(requestHeaders ?? (method === 'POST' ? {
            origin: `http://${authority}`,
            'sec-fetch-site': 'same-origin',
          } : {})),
        },
      }, (response) => {
        const chunks: Buffer[] = []
        response.on('data', chunk => chunks.push(Buffer.from(chunk)))
        response.on('end', () => resolve({
          status: response.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
          headers: response.headers,
        }))
      })
      request.once('error', reject)
      if (body !== '') request.write(body)
      request.end()
    })
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()) })
  }
}

async function frpProxyNameFromRoute(route: WebRoute): Promise<string> {
  const result = await invoke(route, 'GET', '/api/mobile-access/remote/control')
  expect(result.status).toBe(200)
  const payload = JSON.parse(result.body) as { providers: { frp: { configuration: { proxyName: string } } } }
  return payload.providers.frp.configuration.proxyName
}

async function mount(
  initiallyEnabled = false,
  webServerPort = 3080,
  config: Partial<PluginConfig> = {},
  requestRejection: ((request: IncomingMessage) => 401 | 403 | undefined) | 'admitted-peer' = () => 401,
  indexInjections: readonly { kind: string; text?: string }[] = [],
  pushHostAvailable = false,
  blockPushStoreDirectory = false,
  scopedPushHostServices = false,
  loaderMobileInjection = false,
  waitForPushRuntime = true,
  authenticationUrl?: (base: string) => string,
  getOrigin?: (this: { readonly port: number }) => string,
  beforePushObservation?: (sessionId: string) => Promise<void>,
  onRouteRegistered?: (route: WebRoute) => void,
  onRouteUnregistered?: () => void,
  onContextCreated?: (context: Context) => void,
  beforeApply?: (directory: string) => Promise<void>,
): Promise<{
  context: Context; route: WebRoute; command: CommandDefinition; upstreamBase: string | undefined; directory: string;
  pushProjectionDisposer: (() => void) | undefined; pushProjectionRegistered: Promise<void>;
  disposeInitialScopedPushHost: (() => Promise<void>) | undefined;
  installPushHostServices: () => Promise<{ dispose: () => Promise<void>; projectionDisposer: () => void; registered: Promise<void> }>
}> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-plugin-'))
  temporaryDirectories.push(directory)
  if (blockPushStoreDirectory) await writeFile(join(directory, 'mobile-push'), 'not-a-directory')
  let route: WebRoute | undefined
  let command: CommandDefinition | undefined
  let upstreamBase: string | undefined
  let pushProjectionDisposer: (() => void) | undefined
  const context = new Context()
  contexts.push(context)
  onContextCreated?.(context)
  context.provide('webServer', {
    port: webServerPort,
    ...(getOrigin === undefined ? {} : { getOrigin }),
    collectIndexInjections: () => indexInjections,
    register(candidate: WebRoute) {
      route = candidate
      onRouteRegistered?.(candidate)
      return () => {
        if (route === candidate) {
          route = undefined
          onRouteUnregistered?.()
        }
      }
    },
  } as WebServer)
  context.provide('commands', {
    register(definition: CommandDefinition) {
      command = definition
      return () => { if (command === definition) command = undefined }
    },
  } as never)
  context.provide('connection', (requestRejection === 'admitted-peer' ? {} : {
    authenticatedUrl(baseUrl: string) {
      upstreamBase = baseUrl
      return authenticationUrl === undefined ? `${baseUrl}/?token=test-launch-token` : authenticationUrl(baseUrl)
    },
    requestRejection,
  }) as never)
  let resolvePushProjectionRegistered!: () => void
  const pushProjectionRegistered = new Promise<void>(resolve => { resolvePushProjectionRegistered = resolve })
  let pushHostProviderSequence = 0
  const providePushHostServices = (hostContext: Context, projectionDisposer: () => void, onRegistered: () => void): void => {
    hostContext.provide('userQuestions', { pending: () => [] } as never)
    hostContext.provide('approval', {} as never)
    hostContext.provide('sessionProjections', {
      stateOf: () => undefined,
      snapshot: () => ({ asOfSeq: 0, values: {} }),
      register: () => {
        resolvePushProjectionRegistered()
        onRegistered()
        return projectionDisposer
      },
    } as never)
    hostContext.provide('sessionQuery', {
      observeSession: async (sessionId: string) => {
        if (beforePushObservation !== undefined) await beforePushObservation(sessionId)
        return { source: 'prepared', [Symbol.dispose]: () => undefined }
      },
    } as never)
    hostContext.provide('agents', { get: () => undefined, list: () => [], roots: () => [], isOwnedBy: () => false } as never)
  }
  const installPushHostServices = async (): Promise<{ dispose: () => Promise<void>; projectionDisposer: () => void; registered: Promise<void> }> => {
    let resolveRegistered!: () => void
    const registered = new Promise<void>(resolve => { resolveRegistered = resolve })
    const projectionDisposer = vi.fn()
    const providerFiber = context.plugin({
      name: `test-push-host-services-${++pushHostProviderSequence}`,
      apply: hostContext => providePushHostServices(hostContext, projectionDisposer, resolveRegistered),
    })
    await providerFiber
    pushProjectionDisposer = projectionDisposer
    return { dispose: () => providerFiber.dispose(), projectionDisposer, registered }
  }
  let disposeInitialScopedPushHost: (() => Promise<void>) | undefined
  if (pushHostAvailable) {
    if (scopedPushHostServices) disposeInitialScopedPushHost = (await installPushHostServices()).dispose
    else {
      const projectionDisposer = vi.fn()
      pushProjectionDisposer = projectionDisposer
      providePushHostServices(context, projectionDisposer, () => undefined)
    }
  }
  if (beforeApply !== undefined) await beforeApply(directory)
  await context.plugin({ Config, inject: loaderMobileInjection ? ['webServer', 'connection'] : inject, apply }, {
    listenPort: 0,
    stateFile: join(directory, 'devices.json'),
    controlFile: join(directory, 'control.json'),
    customCssFile: join(directory, 'mobile.css'),
    customScriptFile: join(directory, 'mobile.js'),
    initiallyEnabled,
    tls: { mode: 'disabled' },
    ...config,
  })
  if (pushHostAvailable && !blockPushStoreDirectory && waitForPushRuntime) {
    const stateDir = config.stateFile === undefined ? directory : dirname(config.stateFile)
    const pushStatePath = join(stateDir, 'mobile-push', 'push-state.json')
    await vi.waitFor(async () => {
      const pushState = JSON.parse(await readFile(pushStatePath, 'utf8')) as { keys?: { fingerprint: string } }
      expect(pushState.keys?.fingerprint).toMatch(/^[0-9a-f]{64}$/u)
    })
  }
  if (route === undefined) throw new Error('plugin did not register its control route')
  if (command === undefined) throw new Error('plugin did not register its /mobile command')
  return {
    context, route, command, upstreamBase, directory, pushProjectionRegistered, installPushHostServices, disposeInitialScopedPushHost,
    get pushProjectionDisposer() { return pushProjectionDisposer },
  }
}

async function mountModernAdminGateway(config: Partial<PluginConfig> = {}): Promise<{ route: WebRoute; gateway: MobileAccessGateway }> {
  const start = MobileAccessGateway.prototype.start
  let gateway: MobileAccessGateway | undefined
  vi.spyOn(MobileAccessGateway.prototype, 'start').mockImplementation(function (this: MobileAccessGateway) {
    gateway = this
    return start.call(this)
  })
  const { route } = await mount(true, 3080, config, 'admitted-peer')
  if (gateway === undefined) throw new Error('plugin did not start its LAN gateway')
  return { route, gateway }
}

async function unusedOriginPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const port = (server.address() as AddressInfo).port
  await new Promise<void>(resolve => { server.close(() => resolve()) })
  return port
}

async function pairOriginBackend(port: number, token: string): Promise<number> {
  const body = JSON.stringify({ token, label: 'Origin plugin test' })
  return new Promise((resolve, reject) => {
    const request = requestHttp({ host: '127.0.0.1',
      port,
      path: '/mobile-access/auth/pair',
      method: 'POST',
      // Pairing reuses the origin port, so it must not borrow a pooled socket either.
      agent: false,
      headers: {
        host: 'phone.example.com:8815', origin: 'https://phone.example.com:8815',
        'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
      } }, response => { response.resume(); response.once('end', () => { resolve(response.statusCode ?? 0) }) })
    request.once('error', reject)
    request.end(body)
  })
}

interface GatewayTestTrust { readonly ca: string; readonly hostname: string }

async function rejectGatewayPrompt(port: number, origin: string, trust?: GatewayTestTrust): Promise<number> {
  return new Promise((resolve, reject) => {
    const options = {
      host: '127.0.0.1', port, path: '/api/session/prompt', method: 'POST', agent: false as const,
      headers: { host: new URL(origin).host, origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'content-length': '2' },
      ...(trust === undefined ? {} : {
        ca: trust.ca,
        checkServerIdentity: (_hostname: string, certificate: Parameters<typeof checkServerIdentity>[1]) => checkServerIdentity(trust.hostname, certificate),
      }),
    }
    const request = (trust === undefined ? requestHttp : requestHttps)(options, response => {
      response.resume()
      response.once('error', reject)
      response.once('end', () => resolve(response.statusCode ?? 0))
    })
    request.once('error', reject)
    request.setTimeout(5_000, () => request.destroy(new Error('Owned rejection request timed out')))
    request.end('{}')
  })
}

async function overflowGatewayHeaders(port: number, origin: string, trust?: GatewayTestTrust): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = trust === undefined
      ? connect(port, '127.0.0.1')
      : connectTls({
          host: '127.0.0.1', port, ca: trust.ca,
          checkServerIdentity: (_hostname, certificate) => checkServerIdentity(trust.hostname, certificate),
        })
    const chunks: Buffer[] = []
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('Owned parser rejection timed out')) }, 5_000)
    socket.on('data', chunk => { chunks.push(Buffer.from(chunk)) })
    socket.once('error', reject)
    socket.once('close', () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('utf8')) })
    socket.once(trust === undefined ? 'connect' : 'secureConnect', () => {
      socket.write([
        'POST /api/session/prompt HTTP/1.1', `Host: ${new URL(origin).host}`,
        `X-Private: ${'prompt-private-header-secret-234'.repeat(1_000)}`,
        'Content-Length: 2', 'Connection: close', '', '{}',
      ].join('\r\n'))
    })
  })
}

function observePluginWarnings(context: Context): Message[] {
  const messages: Message[] = []
  context.logger.exporter({
    levels: { default: -1, 'dsh-mobile': 3 },
    export(message) { if (message.name === 'dsh-mobile' && message.type === 'warn') messages.push(message) },
  })
  return messages
}

async function assertGatewayDiagnosticComposition(
  messages: Message[], port: number, origin: string, trust?: GatewayTestTrust,
): Promise<void> {
  const before = messages.length
  expect(await rejectGatewayPrompt(port, origin, trust)).toBe(401)
  const overflow = await overflowGatewayHeaders(port, origin, trust)
  expect(overflow).toContain('HTTP/1.1 431 Request Header Fields Too Large')
  expect(overflow).toContain('{"error":"headers_too_large"}\n')
  const actual = messages.slice(before)
  expect(actual.filter(message => message.args[0] === 'auth failure %s')).toEqual([
    expect.objectContaining({ args: ['auth failure %s', JSON.stringify({
      kind: 'authorize', status: 401, method: 'POST', path: '/api/session/prompt',
      sessionCookie: false, csrfHeader: false, csrfCookies: 0, origin, site: 'same-origin',
    })] }),
  ])
  expect(actual.filter(message => message.args[0] === 'http failure %s')).toEqual([
    expect.objectContaining({ args: ['http failure %s', JSON.stringify({ kind: 'parser', status: 431, code: 'HPE_HEADER_OVERFLOW' })] }),
  ])
  expect(JSON.stringify(actual)).not.toContain('prompt-private-header-secret-234')
}

/** Sends protocol requests only to the owned loopback listener behind the selected Origin. */
async function nativeGatewayRequest(
  port: number,
  origin: string,
  path: string,
  data?: Record<string, string>,
  ca?: string,
  capability = 'installation-id',
): Promise<{ status: number; body: Record<string, unknown> }> {
  const body = data === undefined ? undefined : JSON.stringify(data)
  return new Promise((resolve, reject) => {
    const request = (ca === undefined ? requestHttp : requestHttps)({ host: '127.0.0.1', port, path,
      ...(ca === undefined ? {} : { ca }),
      method: body === undefined ? 'GET' : 'POST', agent: false,
      headers: { host: new URL(origin).host,
        ...(capability === '' ? {} : { 'X-DSH-Mobile-Capabilities': capability }),
        ...(body === undefined ? {} : { origin, 'sec-fetch-site': 'same-origin',
          'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }),
      },
    }, response => {
      const chunks: Buffer[] = []
      response.on('data', chunk => chunks.push(Buffer.from(chunk)))
      response.once('error', reject)
      response.once('end', () => {
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Native response must be an object')
          resolve({ status: response.statusCode ?? 0, body: parsed as Record<string, unknown> })
        } catch (error) { reject(error) }
      })
    })
    request.setTimeout(5000, () => { request.destroy(new Error('Owned native request timed out')) })
    request.once('error', reject)
    request.end(body)
  })
}

async function mobileGatewayRequest(
  port: number,
  origin: string,
  path: string,
  options: { method?: 'GET' | 'POST'; body?: Record<string, unknown>; cookie?: string; csrf?: string } = {},
): Promise<{ status: number; headers: IncomingHttpHeaders; body: Record<string, unknown> }> {
  const body = options.body === undefined ? undefined : JSON.stringify(options.body)
  return new Promise((resolve, reject) => {
    const request = requestHttp({
      host: '127.0.0.1', port, path, method: options.method ?? 'GET', agent: false,
      headers: {
        host: new URL(origin).host,
        origin,
        'sec-fetch-site': 'same-origin',
        ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
        ...(options.csrf === undefined ? {} : { 'x-dsh-mobile-csrf': options.csrf }),
        ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }),
      },
    }, response => {
      const chunks: Buffer[] = []
      response.on('data', chunk => chunks.push(Buffer.from(chunk)))
      response.once('error', reject)
      response.once('end', () => {
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Mobile Gateway response must be an object')
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body: parsed as Record<string, unknown> })
        } catch (error) { reject(error) }
      })
    })
    request.setTimeout(5000, () => { request.destroy(new Error('Owned Mobile Gateway request timed out')) })
    request.once('error', reject)
    request.end(body)
  })
}

function responseString(body: Record<string, unknown>, field: string): string {
  const value = body[field]
  if (typeof value !== 'string') throw new Error(`Expected response field ${field}`)
  return value
}

async function pairForLogout(route: WebRoute) {
  const control = await invoke(route, 'GET', '/api/mobile-access/lan/control')
  const origin = responseString(JSON.parse(control.body) as Record<string, unknown>, 'origin')
  const port = Number(new URL(origin).port)
  const opened = await invoke(route, 'POST', '/api/mobile-access/lan/pairing/open', '{}')
  const token = responseString(JSON.parse(opened.body) as Record<string, unknown>, 'token')
  const paired = await mobileGatewayRequest(port, origin, '/mobile-access/auth/pair', { method: 'POST', body: { token } })
  expect(paired.status).toBe(201)
  const cookie = paired.headers['set-cookie']?.map(value => value.split(';', 1)[0] ?? '').join('; ')
  if (cookie === undefined) throw new Error('Owned logout fixture did not receive pairing cookies')
  const csrf = responseString(paired.body, 'csrfToken')
  const logout = () => mobileGatewayRequest(port, origin, '/mobile-access/auth/logout', { method: 'POST', body: {}, cookie, csrf })
  const config = () => mobileGatewayRequest(port, origin, '/mobile-access/push/config?installationId=11111111-1111-4111-8111-111111111111', { cookie })
  return { origin, paired, logout, config }
}

async function nativePairFromRoute(
  route: WebRoute,
  mode: 'lan' | 'remote',
  port: number,
  origin: string,
  instanceId: string,
  ca?: string,
): Promise<Record<string, unknown>> {
  const discovery = await nativeGatewayRequest(port, origin, '/mobile-access/discovery', undefined, ca)
  expect(discovery.status).toBe(200)
  expect(discovery.body.instanceId).toBe(instanceId)
  expect(discovery.body).not.toHaveProperty('installationId')
  const pairing = await invoke(route, 'POST', `/api/mobile-access/${mode}/pairing/open`, '{}')
  expect(pairing.status).toBe(201)
  const opened = JSON.parse(pairing.body) as Record<string, unknown>
  const token = responseString(opened, 'token')
  expect(opened.appKey).toBe(`dsh1.${instanceId}.${token}`)
  const paired = await nativeGatewayRequest(port, origin, '/mobile-access/auth/native-pair', { token, label: 'Owned composition phone' }, ca)
  expect(paired.status).toBe(201)
  expect(Object.keys(paired.body).sort()).toEqual(['csrfToken', 'deviceExpiresAt', 'deviceId', 'deviceToken', 'installationId', 'instanceId', 'sessionExpiresAt', 'sessionToken'])
  expect(paired.body.instanceId).toBe(instanceId)
  return paired.body
}

async function checkNativeCredential(port: number, origin: string, token: string, instanceId: string, deviceId: string, installationId: string, ca?: string): Promise<void> {
  const probe = await nativeGatewayRequest(port, origin, '/mobile-access/auth/native-probe', { deviceToken: token }, ca)
  expect(probe.status).toBe(200)
  expect(Object.keys(probe.body).sort()).toEqual(['deviceExpiresAt', 'deviceId', 'installationId', 'instanceId'])
  expect(probe.body).toMatchObject({ instanceId, deviceId, installationId })
  const renewed = await nativeGatewayRequest(port, origin, '/mobile-access/auth/native-renew', { deviceToken: token }, ca)
  expect(renewed.status).toBe(200)
  expect(Object.keys(renewed.body).sort()).toEqual(['csrfToken', 'deviceId', 'installationId', 'instanceId', 'sessionExpiresAt', 'sessionToken'])
  expect(renewed.body).toMatchObject({ instanceId, deviceId, installationId })
}

/**
 * One initial port probe plus up to two re-probes when the operating system
 * handed the released port to an unrelated loopback socket in the meantime.
 */
const ORIGIN_PORT_ATTEMPTS = 3

/**
 * Configure and start the private origin listener on a freshly probed port.
 *
 * `unusedOriginPort` has to release its probe socket before the plugin binds the
 * same number, so the port can be taken in between. The plugin then reports the
 * genuine `origin_listen_port_in_use` collision; this fixture re-probes and
 * retries within a bound instead of failing the run on host port churn. Every
 * other outcome is returned untouched so the assertions stay authoritative.
 */
async function startOriginOnFreePort(route: WebRoute): Promise<{
  port: number
  form: { publicOrigin: string; listenPort: number }
  configured: { status: number; body: string }
  started: { status: number; body: string }
}> {
  for (let attempt = 0; ; attempt += 1) {
    const port = await unusedOriginPort()
    const form = { publicOrigin: 'https://phone.example.com:8815', listenPort: port }
    const configured = await invoke(route, 'POST', '/api/mobile-access/remote/origin/configure', JSON.stringify(form))
    const started = await invoke(route, 'POST', '/api/mobile-access/remote/control', JSON.stringify({ running: true }))
    const collided = (JSON.parse(started.body) as { errorCode?: string }).errorCode === 'origin_listen_port_in_use'
    if (collided && attempt < ORIGIN_PORT_ATTEMPTS - 1) continue
    return { port, form, configured, started }
  }
}

async function managedSetupFile(upstreamOrigin: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-managed-plugin-'))
  temporaryDirectories.push(directory)
  const generated = await generate([{ name: 'commonName', value: 'DSH Mobile test CA' }], {
    keyType: 'ec',
    curve: 'P-256',
    algorithm: 'sha256',
    extensions: [{ name: 'basicConstraints', cA: true, critical: true }],
  })
  const caCertFile = join(directory, 'ca.pem')
  await writeFile(caCertFile, generated.cert)
  await writeFile(join(directory, 'ca-key.pem'), generated.private)
  const setupFile = join(directory, 'setup.json')
  await writeFile(setupFile, JSON.stringify({
    version: 2,
    networkInterface: 'unused-while-disabled',
    listenPort: 3443,
    upstreamOrigin,
    tls: {
      mode: 'managed',
      caCertFile,
      caKeyFile: join(directory, 'ca-key.pem'),
      certFile: join(directory, 'server.pem'),
      keyFile: join(directory, 'server-key.pem'),
    },
  }))
  return setupFile
}

describe('remote channel diagnostics', () => {
  it('writes the channel diagnostic through the plugin logger', () => {
    const warns: unknown[][] = []
    const report = remoteChannelDiagnostic({ warn: (...args: unknown[]) => { warns.push(args) } })
    report('the cpolar gateway could not start (EADDRINUSE, port 3443)')
    // `%s` keeps a value the plugin does not control out of the format string.
    expect(warns).toEqual([['%s', 'the cpolar gateway could not start (EADDRINUSE, port 3443)']])
  })

  it('constructs both remote controllers with the reporter', async () => {
    // No channel component is installed here, so a start failure cannot be staged.
    // Without this guard the two wirings could be deleted with every other test still
    // green, and the diagnostic would never reach the log in production.
    const source = await readFile(join(import.meta.dirname, '..', 'src', 'plugin.ts'), 'utf8')
    const built = source.slice(source.indexOf('const remoteControllers'))
    expect(built.match(/onDiagnostic: remoteChannelDiagnostic\(logger\)/gu)).toHaveLength(2)
  })
})

describe('managed LAN rebind HTTP route', () => {
  it('blocks enabling an uncertain configuration until an explicit successful rebind', async () => {
    const networks = [
      { name: 'unused-while-disabled', address: '10.0.0.5', cidr: '10.0.0.0/24' },
      { name: 'Ethernet', address: '10.1.0.5', cidr: '10.1.0.0/24' },
    ]
    vi.spyOn(managedSetup, 'availableLanNetworks').mockReturnValue(networks)
    vi.spyOn(managedSetup, 'selectLanNetwork').mockImplementation((_address, name) => {
      const selected = networks.find(item => name === undefined || item.name === name)
      if (selected === undefined) throw new Error('Unavailable interface')
      return selected
    })
    const setupFile = await managedSetupFile('http://127.0.0.1:3080')
    const mounted = await mount(false, 3080, { setupFile })
    const original = lanRebind.rebindManagedLan
    const change = vi.spyOn(lanRebind, 'rebindManagedLan').mockRejectedValue(new MobileAccessReconfigurationError(false, new Error('Owned recovery failure')))
    expect((await invoke(mounted.route, 'POST', '/api/mobile-access/lan/rebind', '{"networkInterface":"Ethernet"}')).status).toBe(500)
    const uncertain = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    expect(JSON.parse(uncertain.body)).toMatchObject({ running: false, recoveryRequired: true })
    const enable = await invoke(mounted.route, 'POST', '/api/mobile-access/lan/control', '{"running":true}')
    expect(enable.status).toBe(409)
    expect(enable.body).toContain('lan_rebind_recovery_required')
    change.mockImplementation(original)
    // Reapplying the original selection is allowed as an explicit recovery action.
    expect((await invoke(mounted.route, 'POST', '/api/mobile-access/lan/rebind', '{"networkInterface":"unused-while-disabled"}')).status).toBe(200)
    const restored = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    expect(JSON.parse(restored.body)).toMatchObject({ running: false })
    expect(JSON.parse(restored.body)).not.toHaveProperty('recoveryRequired')
  })

  it('preserves stopped state and trusted networks through repeated changes and returns the current interface', async () => {
    const networks = [
      { name: 'unused-while-disabled', address: '10.0.0.5', cidr: '10.0.0.0/24' },
      { name: 'Ethernet', address: '10.1.0.5', cidr: '10.1.0.0/24' },
    ]
    vi.spyOn(managedSetup, 'availableLanNetworks').mockReturnValue(networks)
    vi.spyOn(managedSetup, 'preferredLanInterfaceNames').mockResolvedValue([])
    vi.spyOn(managedSetup, 'selectLanNetwork').mockImplementation((_address, name) => {
      const selected = networks.find(item => name === undefined || item.name === name)
      if (selected === undefined) throw new Error('Unavailable interface')
      return selected
    })
    const setupFile = await managedSetupFile('http://127.0.0.1:3080')
    const current = managedSetup.parseManagedSetup(JSON.parse(await readFile(setupFile, 'utf8')))
    await writeFile(setupFile, JSON.stringify({ ...current, extraAllowedCidrs: ['10.80.0.0/16'] }))
    const mounted = await mount(false, 3080, { setupFile })
    const caBefore = await readFile(current.tls.caCertFile, 'utf8')
    const path = '/api/mobile-access/lan/rebind'
    for (const name of ['Ethernet', 'unused-while-disabled', 'Ethernet']) {
      expect((await invoke(mounted.route, 'POST', path, JSON.stringify({ networkInterface: name }))).status).toBe(200)
      const saved = managedSetup.parseManagedSetup(JSON.parse(await readFile(setupFile, 'utf8')))
      expect(saved.networkInterface).toBe(name)
      expect(saved.extraAllowedCidrs).toEqual(['10.80.0.0/16'])
      expect(saved.tls).toEqual(current.tls)
      expect(await readFile(current.tls.caCertFile, 'utf8')).toBe(caBefore)
      const status = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
      expect(JSON.parse(status.body)).toMatchObject({ running: false, rebindSupported: true })
      const listed = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/networks')
      expect(JSON.parse(listed.body).currentInterface).toBe(name)
      expect((await invoke(mounted.route, 'POST', path, JSON.stringify({ networkInterface: name }))).status).toBe(409)
    }
    const invalid = await invoke(mounted.route, 'POST', path, JSON.stringify({ networkInterface: 'Ethernet', ignored: true }))
    expect(invalid.status).toBe(400)
    const foreign = await invoke(mounted.route, 'POST', path, '{"networkInterface":"Ethernet"}', '127.0.0.1',
      { origin: 'https://foreign.invalid', 'sec-fetch-site': 'cross-site' })
    expect(foreign.status).toBe(403)
    await writeFile(setupFile, '{broken configuration')
    const corrupt = await invoke(mounted.route, 'POST', path, '{"networkInterface":"unused-while-disabled"}')
    expect(corrupt.status).toBe(409)
    expect(corrupt.body).toContain('lan_rebind_configuration_invalid')
    expect(await readFile(setupFile, 'utf8')).toBe('{broken configuration')
  })
})

describe('upstream browser authentication', () => {
  const upstreamOrigin = new URL('http://127.0.0.1:3080')
  // Both access paths, because the function reads through the reflection layer rather than the proxy: the
  // proxy throws `cannot get property "connection" without inject` when the service is considered
  // uninjected, which is what happened while a gateway was resolving a cookie. The plain property stays so
  // the fixture still resembles a real context.
  const withConnection = (connection: unknown): Context => ({
    connection,
    reflect: { get: () => connection },
  } as unknown as Context)

  it('keeps the launch-token URL a stock DSH connection returns', () => {
    const authenticatedUrl = upstreamAuthenticatedUrl(withConnection({
      authenticatedUrl: (baseUrl: string) => `${baseUrl}/?token=launch-token`,
    }), upstreamOrigin)
    expect(authenticatedUrl).toBe('http://127.0.0.1:3080/?token=launch-token')
  })

  it('reports no upstream URL when browser authentication is disabled, so the gateway proxies without a cookie', () => {
    // dsh-lan-access `noAuth: true` replaces `authenticatedUrl` with one that
    // returns the bare origin. Handing that URL to the gateway made its cookie
    // exchange reject every proxied route with `upstream_unavailable`.
    const authenticatedUrl = upstreamAuthenticatedUrl(withConnection({
      authenticatedUrl: (baseUrl: string) => baseUrl,
    }), upstreamOrigin)
    expect(authenticatedUrl).toBeUndefined()
  })

  it('reports no upstream URL when the connection service exposes no browser authentication', () => {
    expect(upstreamAuthenticatedUrl(withConnection(undefined), upstreamOrigin)).toBeUndefined()
    expect(upstreamAuthenticatedUrl(withConnection({}), upstreamOrigin)).toBeUndefined()
    expect(upstreamAuthenticatedUrl(withConnection({ authenticatedUrl: 'not-a-function' }), upstreamOrigin)).toBeUndefined()
  })

  it('reports no upstream URL when the connection service returns a malformed URL', () => {
    expect(upstreamAuthenticatedUrl(withConnection({
      authenticatedUrl: () => 'not a url',
    }), upstreamOrigin)).toBeUndefined()
  })

  const withEntryUrls = (urls: (base: string) => string[], connection?: unknown): Context => {
    const webServer = {}
    return {
      connection, webServer,
      emit(thisArg: unknown, event: string, base: string, entries: { url: string }[]) {
        if (thisArg === webServer && event === 'webserver/entry-url') {
          entries.push(...urls(base).map(url => ({ url, label: 'test provider', open: true })))
        }
      },
    } as unknown as Context
  }

  it('uses the scoped entry URL event and ignores invalid candidates even before a valid one', () => {
    const ctx = withEntryUrls(base => [
      'not a url', 'http://127.0.0.1:9999/?token=launch-token',
      `${base}/?other=value`, `${base}/?token=`, `${base}/not-root?token=wrong`,
      `${base}/?token=wrong#fragment`, 'http://user:pass@127.0.0.1:3080/?token=wrong',
      `${base}/?token=launch-token`,
    ])
    expect(upstreamAuthenticatedUrl(ctx, upstreamOrigin)).toBe('http://127.0.0.1:3080/?token=launch-token')
  })

  it('keeps modern authentication on the exact bound LAN origin and rejects another audience', () => {
    const boundOrigin = new URL('http://192.168.50.23:28000')
    const entries = vi.fn((base: string) => [
      'http://127.0.0.1:28000/?token=wrong-loopback-audience',
      'http://192.168.50.23:28001/?token=wrong-port',
      `${base}/?token=bound-launch-token`,
    ])
    expect(upstreamAuthenticatedUrl(withEntryUrls(entries), boundOrigin))
      .toBe('http://192.168.50.23:28000/?token=bound-launch-token')
    expect(entries).toHaveBeenCalledExactlyOnceWith(boundOrigin.origin)
  })

  it('rebuilds a remote-channel token for a loopback upstream origin', () => {
    // cpolar/FRP/own-reverse-proxy publish the advertised public origin through
    // webserver/entry-url, while the gateway authenticates the loopback WebServer.
    const ctx = withEntryUrls(() => ['https://phone.example.com/?token=remote-launch-token'])
    expect(upstreamAuthenticatedUrl(ctx, upstreamOrigin))
      .toBe('http://127.0.0.1:3080/?token=remote-launch-token')
  })

  it('prefers an exact-origin entry over a remote-channel token', () => {
    const ctx = withEntryUrls(() => [
      'https://phone.example.com/?token=remote-token',
      'http://127.0.0.1:3080/?token=exact-token',
    ])
    expect(upstreamAuthenticatedUrl(ctx, upstreamOrigin))
      .toBe('http://127.0.0.1:3080/?token=exact-token')
  })

  it('keeps the strict audience check when the upstream is bound to a non-loopback origin', () => {
    const boundOrigin = new URL('http://192.168.50.23:28000')
    const ctx = withEntryUrls(() => ['https://phone.example.com/?token=remote-token'])
    expect(upstreamAuthenticatedUrl(ctx, boundOrigin)).toBeUndefined()
  })

  it('ignores remote-channel entries that are not clean root token URLs', () => {
    const ctx = withEntryUrls(() => [
      'https://user:pass@phone.example.com/?token=credentials',
      'https://phone.example.com/not-root?token=wrong-path',
      'https://phone.example.com/?token=wrong#fragment',
      'https://phone.example.com/?other=value',
      'https://phone.example.com/?token=usable-token',
    ])
    expect(upstreamAuthenticatedUrl(ctx, upstreamOrigin))
      .toBe('http://127.0.0.1:3080/?token=usable-token')
  })

  it('rebuilds a remote-channel token for localhost and IPv6 loopback upstream origins', () => {
    const ctx = withEntryUrls(() => ['https://phone.example.com/?token=remote-launch-token'])
    expect(upstreamAuthenticatedUrl(ctx, new URL('http://localhost:3080')))
      .toBe('http://localhost:3080/?token=remote-launch-token')
    const ctx6 = withEntryUrls(() => ['https://phone.example.com/?token=remote-launch-token'])
    expect(upstreamAuthenticatedUrl(ctx6, new URL('http://[::1]:3080')))
      .toBe('http://[::1]:3080/?token=remote-launch-token')
  })

  it('does not replay a token originally minted for another loopback origin', () => {
    const ctx = withEntryUrls(() => ['http://127.0.0.1:9999/?token=other-loopback-token'])
    expect(upstreamAuthenticatedUrl(ctx, upstreamOrigin)).toBeUndefined()
  })

  it('preserves token characters when rebuilding the upstream URL', () => {
    const ctx = withEntryUrls(() => ['https://phone.example.com/?token=a%2Bb%20c%25d'])
    expect(upstreamAuthenticatedUrl(ctx, upstreamOrigin))
      .toBe('http://127.0.0.1:3080/?token=a%2Bb+c%25d')
  })

  it('fails closed for a loopback upstream when no entry carries a token', () => {
    const ctx = withEntryUrls(() => ['https://phone.example.com/?other=value', 'http://127.0.0.1:9999/'])
    expect(upstreamAuthenticatedUrl(ctx, upstreamOrigin)).toBeUndefined()
  })

  it('does not silently downgrade to unauthenticated access if a modern entry listener throws', () => {
    const ctx = withEntryUrls(() => { throw new Error('provider unavailable') })
    expect(() => upstreamAuthenticatedUrl(ctx, upstreamOrigin)).toThrow('provider unavailable')
  })

  it('preserves a legacy provider decision when the event is also available', () => {
    const event = () => { throw new Error('event must not be called') }
    const withLegacy = (authenticatedUrl: (base: string) => string) => withEntryUrls(event, { authenticatedUrl })
    expect(upstreamAuthenticatedUrl(withLegacy(base => `${base}/?legacy=value`), upstreamOrigin))
      .toBe('http://127.0.0.1:3080/?legacy=value')
    expect(upstreamAuthenticatedUrl(withLegacy(base => base), upstreamOrigin)).toBeUndefined()
    expect(upstreamAuthenticatedUrl(withLegacy(() => 'invalid URL'), upstreamOrigin)).toBeUndefined()
  })

  it('does not swallow a reflection layer that throws', () => {
    // `reflect.get` returning `undefined` means "the service is not visible"; a *throw* means the lookup
    // itself failed. Treating the second as the first would report no upstream URL, and the gateway would then
    // proxy without a cookie — a silent downgrade to unauthenticated access.
    const ctx = {
      reflect: { get: () => { throw new Error('reflection unavailable') } },
    } as unknown as Context
    expect(() => upstreamAuthenticatedUrl(ctx, upstreamOrigin)).toThrow('reflection unavailable')
  })

  it('finds the connection service through the plain property when there is no reflection layer', () => {
    // A host that passes a partial context has no `reflect`; the cookie path must still find the service rather
    // than concluding there is no browser authentication.
    const ctx = {
      connection: { authenticatedUrl: (baseUrl: string) => `${baseUrl}/?token=launch-token` },
    } as unknown as Context
    expect(upstreamAuthenticatedUrl(ctx, upstreamOrigin)).toBe('http://127.0.0.1:3080/?token=launch-token')
  })

  it('does not swallow a failing connection service', () => {
    // Only parsing the returned URL is guarded. A broken connection service must
    // keep failing plugin activation instead of silently proxying unauthenticated.
    expect(() => upstreamAuthenticatedUrl(withConnection({
      authenticatedUrl: () => { throw new Error('connection unavailable') },
    }), upstreamOrigin)).toThrow('connection unavailable')
  })
})

describe('remote Funnel gateway configuration', () => {
  it('propagates an independent installation identity to public, own-Origin and pinned FRP entries', () => {
    const installationId = 'd'.repeat(64)
    const template = { ...parseGatewayConfig({ stateFile: join(tmpdir(), 'installation-config-template.json'), listenPort: 0, tls: { mode: 'disabled' } }), installationId }
    const stateFile = join(tmpdir(), 'installation-config-devices.json')
    const publicConfig = remoteGatewayConfig(template, 'https://phone.example.com', stateFile, 'a'.repeat(64))
    const originConfig = originGatewayConfig(template, parseOriginSettings({ publicOrigin: 'https://phone.example.com', listenHost: '127.0.0.1', allowedCidrs: ['127.0.0.0/8'] }), stateFile, 'b'.repeat(64), 0)
    const frpConfig = frpIngressGatewayConfig(template, parseFrpSettings({ serverAddress: '1.2.3.4', serverPort: 7000, token: '0123456789abcdef0123456789abcdef', publicOrigin: 'https://1.2.3.4', mode: 'attach', entryTls: 'self-signed' }), stateFile, {
      caFingerprint: 'c'.repeat(64),
      paths: { directory: tmpdir(), caCertFile: 'ca.pem', caKeyFile: 'ca-key.pem', certFile: 'cert.pem', keyFile: 'key.pem', statusFile: 'status.json' },
    })
    expect([publicConfig, originConfig, frpConfig].map(config => config.installationId)).toEqual([installationId, installationId, installationId])
    expect([publicConfig, originConfig, frpConfig].map(config => config.instanceId)).toEqual(['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)])
    expect(frpConfig.pairingCaFile).toBe('ca.pem')
    expect(remoteGatewayConfig(parseGatewayConfig({ stateFile: join(tmpdir(), 'installation-config-template.json'), listenPort: 0, tls: { mode: 'disabled' } }), 'https://phone.example.com', stateFile, 'a'.repeat(64))).not.toHaveProperty('installationId')
  })

  it('keeps public HTTPS on 443 when the private listener uses an ephemeral port', () => {
    const template = parseGatewayConfig({
      listenHost: '127.0.0.1',
      listenPort: 0,
      publicAuthorities: ['127.0.0.1'],
      allowedCidrs: ['127.0.0.0/8'],
      stateFile: join(tmpdir(), 'dsh-mobile-remote-template.json'),
      tls: { mode: 'disabled' },
    })
    const publicHost = 'dsh-14a71b788377-1.tail775400.ts.net'
    const config = remoteGatewayConfig(
      template,
      `https://${publicHost}`,
      join(tmpdir(), 'dsh-mobile-remote-devices.json'),
      'a'.repeat(64),
    )
    const policy = new RequestTrustPolicy(
      config.authorities,
      58_916,
      [parseCidr('127.0.0.0/8')],
      config.publicTls,
    )

    expect(config.authorities).toEqual([{ hostname: publicHost, port: 443 }])
    expect([...policy.origins]).toEqual([`https://${publicHost}`])
    expect(policy.acceptsHost(publicHost)).toBe(true)
    expect(policy.acceptsOrigin(`https://${publicHost}`)).toBe(true)
    expect(policy.acceptsHost(`${publicHost}:58916`)).toBe(false)
    expect(policy.acceptsOrigin(`https://${publicHost}:58916`)).toBe(false)
  })

  it('allows a transport-owned fixed loopback port without changing the public authority', () => {
    const template = parseGatewayConfig({
      listenHost: '127.0.0.1',
      listenPort: 0,
      publicAuthorities: ['127.0.0.1'],
      allowedCidrs: ['127.0.0.0/8'],
      stateFile: join(tmpdir(), 'dsh-mobile-remote-template.json'),
      excludedClientModules: ['@example/optional-client'],
      tls: { mode: 'disabled' },
    })
    const config = remoteGatewayConfig(
      template,
      'https://example.r8.cpolar.cn',
      join(tmpdir(), 'dsh-mobile-cpolar-devices.json'),
      'b'.repeat(64),
      45_321,
    )

    expect(config.listenPort).toBe(45_321)
    expect(config.authorities).toEqual([{ hostname: 'example.r8.cpolar.cn', port: 443 }])
    expect(config.excludedClientModules).toEqual(['@example/optional-client'])
  })
})

describe('private HTTP origin gateway configuration', () => {
  it('preserves a non-default public TLS port without inheriting LAN trust or certificates', () => {
    const template = parseGatewayConfig({
      listenHost: '127.0.0.1', listenPort: 3443, publicAuthorities: ['127.0.0.1:3443'],
      allowedCidrs: ['127.0.0.0/8'], stateFile: join(tmpdir(), 'origin-lan-template.json'), tls: { mode: 'disabled' },
    })
    const settings = parseOriginSettings({
      publicOrigin: 'https://phone.example.com:8815', listenHost: '192.168.10.20',
      allowedCidrs: ['192.168.10.1/32'],
    })
    const config = originGatewayConfig({ ...template, pairingCaFile: join(tmpdir(), 'unused-lan-ca.pem') }, settings,
      join(tmpdir(), 'origin-remote-devices.json'), 'c'.repeat(64))
    expect(config).toMatchObject({ listenHost: '192.168.10.20', listenPort: 3444, tls: { mode: 'disabled' }, publicTls: true, discovery: false })
    expect(config.pairingCaFile).toBeUndefined()
    expect(config.allowedCidrs.map(cidr => cidr.source)).toEqual(['192.168.10.1/32'])
    const policy = new RequestTrustPolicy(config.authorities, 3444, config.allowedCidrs, config.publicTls)
    expect([...policy.origins]).toEqual(['https://phone.example.com:8815'])
    expect(policy.acceptsHost('phone.example.com:8815')).toBe(true)
    expect(policy.acceptsHost('phone.example.com')).toBe(false)
    expect(policy.acceptsHost('192.168.10.20:3444')).toBe(false)
    expect(policy.acceptsOrigin('http://phone.example.com:8815')).toBe(false)
    expect(template.listenPort).toBe(3443)
  })
})

describe('stock DSH lifecycle', () => {
  it.each(['lan', 'own-Origin'] as const)('records real auth and HTTP parser failures through the %s Gateway factory', async mode => {
    const mounted = await mount(mode === 'lan')
    const messages = observePluginWarnings(mounted.context)
    let port: number
    let origin: string
    if (mode === 'lan') {
      const status = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
      origin = responseString(JSON.parse(status.body) as Record<string, unknown>, 'origin')
      port = Number(new URL(origin).port)
    } else {
      const selected = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/provider', '{"provider":"origin"}')
      expect(selected.status).toBe(200)
      const started = await startOriginOnFreePort(mounted.route)
      expect(JSON.parse(started.started.body)).toMatchObject({ provider: 'origin', running: true, state: 'ready' })
      port = started.port
      origin = started.form.publicOrigin
    }
    await assertGatewayDiagnosticComposition(messages, port, origin)
    await mounted.context.fiber.dispose()
    const log = await readFile(join(mounted.directory, 'logs', 'dsh-mobile.log'), 'utf8')
    expect(log).toContain('auth failure')
    expect(log).toContain('http failure')
    expect(log).toContain('HPE_HEADER_OVERFLOW')
    expect(log).not.toContain('prompt-private-header-secret-234')
  })

  it('records both diagnostics through the actual ordinary remote and self-signed FRP factories without launching a tunnel', async () => {
    const factories: {
      remote?: FunnelControllerOptions['createGateway']
      frp?: FrpControllerOptions['createGateway']
    } = {}
    const initializeFunnel = FunnelController.prototype.initialize
    const initializeFrp = FrpController.prototype.initialize
    vi.spyOn(FunnelController.prototype, 'initialize').mockImplementation(function (this: FunnelController, initialState) {
      const options = Reflect.get(this, 'options') as FunnelControllerOptions
      factories.remote = options.createGateway
      return initializeFunnel.call(this, initialState)
    })
    vi.spyOn(FrpController.prototype, 'initialize').mockImplementation(function (this: FrpController, initialState) {
      const options = Reflect.get(this, 'options') as FrpControllerOptions
      factories.frp = options.createGateway
      return initializeFrp.call(this, initialState)
    })
    const mounted = await mount()
    const messages = observePluginWarnings(mounted.context)
    if (factories.remote === undefined || factories.frp === undefined) throw new Error('Plugin did not compose both remote Gateway factories')
    const gateways: MobileAccessGateway[] = []
    try {
      const remote = await factories.remote('https://gateway-fixture.example.com')
      gateways.push(remote)
      await assertGatewayDiagnosticComposition(messages, remote.address().port, remote.address().origin)
      const settings = parseFrpSettings({
        mode: 'attach', entryTls: 'self-signed', publicPort: 33_080,
        publicOrigin: 'https://1.2.3.4', serverAddress: '1.2.3.4', serverPort: 7000,
        token: '0123456789abcdef0123456789abcdef',
      })
      // Invoke only the injected Gateway factory. No frpc launch, public DNS,
      // remote listener, vhost exposure check or public discovery probe runs.
      const ingress = await factories.frp('https://1.2.3.4:33080', settings)
      gateways.push(ingress)
      const caFile = ingress.config.pairingCaFile
      if (caFile === undefined) throw new Error('FRP ingress did not retain its pairing CA')
      await assertGatewayDiagnosticComposition(messages, ingress.address().port, ingress.address().origin, {
        ca: await readFile(caFile, 'utf8'), hostname: '1.2.3.4',
      })
    } finally {
      await Promise.all(gateways.map(gateway => gateway.close()))
    }
    await mounted.context.fiber.dispose()
    const log = await readFile(join(mounted.directory, 'logs', 'dsh-mobile.log'), 'utf8')
    expect(log.match(/http failure/gu)).toHaveLength(2)
    expect(log.match(/auth failure/gu)).toHaveLength(2)
    expect(log).not.toContain('prompt-private-header-secret-234')
  })

  it('loads LAN and the selected remote preference while handing prepared states to inactive providers', async () => {
    const load = vi.spyOn(JsonMobileAccessControlStore.prototype, 'load')
    const disable = vi.spyOn(JsonMobileAccessControlStore.prototype, 'disableIfPresent')
    await mount(false)
    expect(disable).toHaveBeenCalledTimes(5)
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('requires the WebServer, commands, and Connection services', () => {
    expect(inject).toEqual(['webServer', 'commands', 'connection'])
  })

  it('rejects late admin reads and writes after the plugin generation closes', async () => {
    const mounted = await mount()
    await mounted.context.fiber.dispose()
    const status = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    expect(status.status).toBe(503)
    const saved = await invoke(mounted.route, 'POST', '/api/mobile-access/lan/trusted-networks', JSON.stringify({ extraAllowedCidrs: ['10.80.0.0/24'] }))
    expect(saved.status).toBe(503)
  })

  it('exposes the loopback tunnel as managed-only and refuses a non-boolean value', async () => {
    // Fixed mode has no durable setup record to hold the switch, so the route reports
    // unsupported and every write is refused rather than silently ignored.
    const fixed = await mount()
    const read = await invoke(fixed.route, 'GET', '/api/mobile-access/lan/loopback-tunnel')
    expect(read.status).toBe(200)
    expect(JSON.parse(read.body).supported).toBe(false)
    const write = await invoke(fixed.route, 'POST', '/api/mobile-access/lan/loopback-tunnel', JSON.stringify({ enabled: true }))
    expect(write.status).toBe(409)
  })

  it('saves the loopback tunnel opt-in and reports the pending restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-loopback-route-'))
    temporaryDirectories.push(directory)
    const setupFile = join(directory, 'setup.json')
    await writeFile(setupFile, JSON.stringify({
      version: 2, networkInterface: 'en0', listenPort: 3443, upstreamOrigin: 'http://127.0.0.1:3080',
      tls: { mode: 'managed', caCertFile: join(directory, 'ca.pem'), caKeyFile: join(directory, 'ca-key.pem'),
        certFile: join(directory, 'cert.pem'), keyFile: join(directory, 'key.pem') },
    }))
    await managedSetup.ensureManagedCa({
      mode: 'managed', caCertFile: join(directory, 'ca.pem'), caKeyFile: join(directory, 'ca-key.pem'),
      certFile: join(directory, 'cert.pem'), keyFile: join(directory, 'key.pem'),
    })
    const managed = await mount(false, 3080, { setupFile })
    const before = JSON.parse((await invoke(managed.route, 'GET', '/api/mobile-access/lan/loopback-tunnel')).body)
    expect(before).toMatchObject({ supported: true, enabled: false, listenPort: 3443, restartRequired: false })
    // A stringified boolean must not be accepted; the persisted flag decides a security boundary.
    const invalid = await invoke(managed.route, 'POST', '/api/mobile-access/lan/loopback-tunnel', JSON.stringify({ enabled: 'true' }))
    expect(invalid.status).toBe(400)
    const saved = await invoke(managed.route, 'POST', '/api/mobile-access/lan/loopback-tunnel', JSON.stringify({ enabled: true }))
    expect(saved.status).toBe(200)
    expect(JSON.parse(saved.body)).toMatchObject({ supported: true, enabled: true, restartRequired: true })
    const after = JSON.parse((await invoke(managed.route, 'GET', '/api/mobile-access/lan/loopback-tunnel')).body)
    expect(after).toMatchObject({ enabled: true, restartRequired: true })
  })

  it('stores, reports and rejects the loopback tunnel port through the route', async () => {
    // Regression for a defect that shipped green: the route parsed only `enabled`, so the
    // port never reached the record and the payload could not report it. Asserting both the
    // write and the read is what makes removing either half fail.
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-loopback-port-'))
    temporaryDirectories.push(directory)
    const setupFile = join(directory, 'setup.json')
    const tls = {
      mode: 'managed' as const, caCertFile: join(directory, 'ca.pem'), caKeyFile: join(directory, 'ca-key.pem'),
      certFile: join(directory, 'cert.pem'), keyFile: join(directory, 'key.pem'),
    }
    await writeFile(setupFile, JSON.stringify({
      version: 2, networkInterface: 'en0', listenPort: 3443, upstreamOrigin: 'http://127.0.0.1:3080', tls,
    }))
    await managedSetup.ensureManagedCa(tls)
    const managed = await mount(false, 3080, { setupFile })
    const route = '/api/mobile-access/lan/loopback-tunnel'

    const before = JSON.parse((await invoke(managed.route, 'GET', route)).body)
    // Absent customisation reports the listener port, so the panel has a value to show.
    expect(before).toMatchObject({ supported: true, tunnelPort: 3443 })

    const saved = await invoke(managed.route, 'POST', route, JSON.stringify({ enabled: true, port: 6000 }))
    expect(saved.status).toBe(200)
    expect(JSON.parse(saved.body)).toMatchObject({ enabled: true, tunnelPort: 6000 })
    // The record is the security boundary, so assert what was persisted, not only the reply.
    const persisted = JSON.parse(await readFile(setupFile, 'utf8'))
    expect(persisted).toMatchObject({ loopbackTunnel: true, loopbackTunnelPort: 6000 })

    // Toggling without a port keeps the saved one instead of dropping back to the listener.
    const toggled = await invoke(managed.route, 'POST', route, JSON.stringify({ enabled: true }))
    expect(JSON.parse(toggled.body)).toMatchObject({ enabled: true, tunnelPort: 6000 })


    // After the restart that applies those values, re-saving them must not claim the listener
    // is stale again: the prompt is only honest when what it accepts actually changed.
    const restarted = await mount(false, 3080, { setupFile })
    const repeat = await invoke(restarted.route, 'POST', route, JSON.stringify({ enabled: true, port: 6000 }))
    expect(JSON.parse(repeat.body)).toMatchObject({ enabled: true, tunnelPort: 6000, restartRequired: false })
    // Changing only the port is a real change even though the switch stays on.
    const moved = await invoke(restarted.route, 'POST', route, JSON.stringify({ enabled: true, port: 7000 }))
    expect(JSON.parse(moved.body)).toMatchObject({ enabled: true, tunnelPort: 7000, restartRequired: true })
    for (const port of [0, 65536, 1.5, '6000', null]) {
      const rejected = await invoke(managed.route, 'POST', route, JSON.stringify({ enabled: true, port }))
      expect(rejected.status).toBe(400)
    }
  })

  it('rejects the loopback tunnel route once the plugin generation closes', async () => {
    const mounted = await mount()
    await mounted.context.fiber.dispose()
    const read = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/loopback-tunnel')
    expect(read.status).toBe(503)
  })

  it('saves private routed access addresses through the managed-only admin route', async () => {
    const fixed = await mount()
    const route = '/api/mobile-access/lan/access-addresses'
    expect(JSON.parse((await invoke(fixed.route, 'GET', route)).body).supported).toBe(false)
    expect((await invoke(fixed.route, 'POST', route, JSON.stringify({ extraAccessAddresses: ['10.233.233.33'] }))).status).toBe(409)

    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-routed-route-'))
    temporaryDirectories.push(directory)
    const setupFile = join(directory, 'setup.json')
    const tls = {
      mode: 'managed' as const, caCertFile: join(directory, 'ca.pem'), caKeyFile: join(directory, 'ca-key.pem'),
      certFile: join(directory, 'cert.pem'), keyFile: join(directory, 'key.pem'),
    }
    await writeFile(setupFile, JSON.stringify({
      version: 2, networkInterface: 'en0', listenPort: 3443, upstreamOrigin: 'http://127.0.0.1:3080', tls,
    }))
    await managedSetup.ensureManagedCa(tls)
    const managed = await mount(false, 3080, { setupFile })
    expect(JSON.parse((await invoke(managed.route, 'GET', route)).body)).toMatchObject({
      supported: true, extraAccessAddresses: [], restartRequired: false,
    })
    const persistedBefore = await readFile(setupFile, 'utf8')
    for (const bad of [['8.8.8.8'], ['127.0.0.1'], ['10.233.233.33:3443'], ['10.233.233.33/32'], '10.233.233.33']) {
      expect((await invoke(managed.route, 'POST', route, JSON.stringify({ extraAccessAddresses: bad }))).status).toBe(400)
    }
    expect(await readFile(setupFile, 'utf8')).toBe(persistedBefore)

    const saved = await invoke(managed.route, 'POST', route, JSON.stringify({ extraAccessAddresses: ['10.233.233.33', 'fd00::1'] }))
    expect(saved.status).toBe(200)
    expect(JSON.parse(saved.body)).toMatchObject({
      supported: true, extraAccessAddresses: ['10.233.233.33', 'fd00::1'], restartRequired: true,
    })
    expect(JSON.parse(await readFile(setupFile, 'utf8'))).toMatchObject({
      extraAccessAddresses: ['10.233.233.33', 'fd00::1'],
    })

    // A fresh activation rebuilt the leaf and allowlist from the saved setup.
    const restarted = await mount(false, 3080, { setupFile })
    const repeated = await invoke(restarted.route, 'POST', route, JSON.stringify({ extraAccessAddresses: ['10.233.233.33', 'FD00::1'] }))
    expect(JSON.parse(repeated.body)).toMatchObject({ extraAccessAddresses: ['10.233.233.33', 'fd00::1'], restartRequired: false })
    const cleared = await invoke(restarted.route, 'POST', route, JSON.stringify({ extraAccessAddresses: [] }))
    expect(JSON.parse(cleared.body)).toMatchObject({ extraAccessAddresses: [], restartRequired: true })
  })

  it('continues ordered teardown after failures and aggregates them', async () => {
    const completed: string[] = []
    let failure: unknown
    try {
      await settleCleanupSteps([
        () => { completed.push('route') },
        async () => { completed.push('remote'); throw new Error('remote close failed') },
        async () => { completed.push('lan') },
        async () => { completed.push('extensions'); throw new Error('extension close failed') },
        () => { completed.push('builtin') },
      ])
    } catch (error) { failure = error }
    expect(completed).toEqual(['route', 'remote', 'lan', 'extensions', 'builtin'])
    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).errors).toHaveLength(2)
  })

  it('owns an admitted Caddy installation until unload aborts and drains its actual download', async () => {
    const bytes = Buffer.from('owned plugin component fixture')
    const hash = createHash('sha256').update(bytes).digest('hex')
    const artifact: CaddyArtifact = {
      version: CADDY_VERSION, platform: process.platform, arch: process.arch,
      downloadUrl: 'https://example.com/fixture/caddy', downloadBytes: bytes.length, downloadSha256: hash,
      executableName: process.platform === 'win32' ? 'caddy.exe' : 'caddy', executableBytes: bytes.length,
      executableSha256: hash, dnsPluginVersion: 'v0.4.3',
    }
    let enter!: (signal: AbortSignal) => void
    let release!: (value: Uint8Array) => void
    const entered = new Promise<AbortSignal>(resolve => { enter = resolve })
    const download = new Promise<Uint8Array>(resolve => { release = resolve })
    const inspect = vi.fn(async () => ({ version: 'v' + CADDY_VERSION + ' h1:fixture',
      modules: 'dns.providers.tencentcloud v0.4.3\nNon-standard modules: 1\n' }))
    const install = CaddyComponentManager.prototype.install
    vi.spyOn(CaddyComponentManager.prototype, 'install').mockImplementation(function (this: CaddyComponentManager) {
      // Only the download/inspection inputs are fixtures; the actual manager queue and close remain in use.
      Object.defineProperties(this, {
        artifact: { value: artifact },
        fetchArtifact: { value: async (_url: string, signal: AbortSignal) => { enter(signal); return download } },
        inspectExecutable: { value: inspect },
      })
      return install.call(this)
    })
    const mounted = await mount(false, 3080, {}, () => undefined)
    const installing = invoke(mounted.route, 'POST', '/api/mobile-access/remote/caddy/component/install', '{"confirm":true}')
    const signal = await entered
    const aborted = new Promise<'aborted'>(resolve => { signal.addEventListener('abort', () => resolve('aborted'), { once: true }) })
    let completed = false
    const disposing = mounted.context.fiber.dispose().then(() => { completed = true; return 'disposed' as const })
    try {
      expect(await Promise.race([aborted, disposing])).toBe('aborted')
      expect(completed).toBe(false)
      expect((await invoke(mounted.route, 'POST', '/api/mobile-access/remote/caddy/component/install', '{"confirm":true}')).status).toBe(503)
    } finally {
      release(bytes)
      await Promise.all([installing, disposing])
    }
    expect(completed).toBe(true)
    expect((await installing).status).not.toBe(200)
    expect(inspect).not.toHaveBeenCalled()
    await expect(lstat(join(mounted.directory, 'components', 'caddy', CADDY_VERSION))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each(['cpolar', 'cloudflared', 'frp', 'iroh'])('aborts and drains the active %s download without starting a queued install on unload', async component => {
    // Test cancellation, not the host's release catalog. All four managers have Linux x64 pins.
    const target = { platform: 'linux', arch: 'x64' } as const
    class FixtureCpolar extends cpolar.CpolarComponentManager {
      constructor(options: { stateDirectory: string }) { super({ ...options, ...target }) }
    }
    class FixtureCloudflared extends cloudflared.CloudflaredComponentManager {
      constructor(options: { stateDirectory: string }) { super({ ...options, ...target }) }
    }
    class FixtureFrp extends frp.FrpComponentManager {
      constructor(options: { stateDirectory: string }) { super({ ...options, ...target }) }
    }
    class FixtureIroh extends iroh.IrohComponentManager {
      constructor(options: iroh.IrohComponentManagerOptions) {
        super({ ...options, ...target, locateCompanionRoots: () => [] })
      }
    }
    vi.spyOn(cpolar, 'CpolarComponentManager').mockImplementation(FixtureCpolar)
    vi.spyOn(cloudflared, 'CloudflaredComponentManager').mockImplementation(FixtureCloudflared)
    vi.spyOn(frp, 'FrpComponentManager').mockImplementation(FixtureFrp)
    vi.spyOn(iroh, 'IrohComponentManager').mockImplementation(FixtureIroh)
    const mounted = await mount()
    const release = deferredSignal()
    const download = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      // Hold settlement even after abort so returning early from disposal is observable.
      await release.promise
      init?.signal?.throwIfAborted()
      return new Response(null, { status: 404 })
    })
    const mutations = vi.spyOn(RemoteProviderCoordinator.prototype, 'mutate')
    const queuedRejection = vi.fn()
    // Later cleanup can itself delay disposal, so observe the first step after the provider drain.
    const nextCleanup = vi.spyOn(PluginReleaseManager.prototype, 'dispose')
    const install = () => invoke(mounted.route, 'POST', `/api/mobile-access/remote/${component}/component/install`, '{"confirm":true}')
    const active = install()
    let queued: ReturnType<typeof install> | undefined
    let disposing: Promise<void> | undefined
    try {
      const signal = await vi.waitUntil(() => download.mock.calls[0]?.[1]?.signal, { timeout: 3000 })
      expect(signal.aborted).toBe(false)
      queued = install()
      const admission = await vi.waitUntil(() => mutations.mock.results[1])
      if (admission.type !== 'return') throw new Error('Second install did not enter the provider queue')
      void admission.value.catch(queuedRejection)
      disposing = mounted.context.fiber.dispose()
      expect((await install()).status).toBe(503)
      expect(signal.aborted).toBe(true)
      expect(nextCleanup).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await Promise.all([active, queued, disposing])
    }
    expect(queuedRejection).toHaveBeenCalledWith(expect.objectContaining({ message: 'remote_provider_closed' }))
    expect(nextCleanup).toHaveBeenCalledOnce()
    expect(queuedRejection).toHaveBeenCalledBefore(nextCleanup)
    expect(JSON.parse((await active).body)).toEqual({ error: `${component}_download_cancelled` })
    expect(download).toHaveBeenCalledTimes(1)
  })

  it('keeps a loopback control route available while the LAN listener is stopped', async () => {
    const mounted = await mount()
    expect(mounted.route).toMatchObject({ kind: 'prefix', path: '/api/mobile-access' })
    const status = await invoke(mounted.route, 'GET', '/api/mobile-access/control')
    expect(status.status).toBe(200)
    expect(JSON.parse(status.body)).toEqual({ running: false, rebindSupported: false })
    const remote = await invoke(mounted.route, 'GET', '/api/mobile-access/remote/control')
    expect(remote.status).toBe(200)
    const remoteBody = JSON.parse(remote.body) as Record<string, unknown>
    expect(remoteBody.macosHost).toBe(process.platform === 'darwin' ? true : undefined)
    expect(remoteBody).toMatchObject({
      provider: 'tailscale',
      running: false,
      state: 'off',
      providers: {
        tailscale: { bundled: true, running: false, state: 'off' },
        cpolar: {
          bundled: false,
          running: false,
          state: 'off',
          component: { installed: false, configured: false },
        },
        frp: {
          bundled: false,
          running: false,
          state: 'off',
          component: { supported: true, installed: false, version: '0.70.1' },
          configuration: { configured: false, vhostHttpPort: 7080 },
        },
      },
    })
    const diagnostics = await invoke(mounted.route, 'GET', '/api/mobile-access/diagnostics')
    expect(diagnostics.status).toBe(200)
    expect(JSON.parse(diagnostics.body)).toMatchObject({
      version: 1,
      overall: expect.stringMatching(/^(?:ok|attention|error)$/),
      versions: { plugin: DSH_MOBILE_VERSION, minimumAndroidApp: MINIMUM_ANDROID_APP_VERSION },
      checks: expect.any(Array),
      report: expect.stringContaining('DSH Mobile 诊断报告'),
    })
  })

  it('does not label another component launch failure as an frpc failure', async () => {
    const mounted = await mount()
    vi.spyOn(CaddyComponentManager.prototype, 'install').mockRejectedValueOnce(new Error('spawn UNKNOWN'))
    const failed = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/caddy/component/install', '{"confirm":true}')
    expect(failed.status).toBe(409)
    expect(JSON.parse(failed.body)).toEqual({ error: 'component_launch_failed' })
  })

  it('returns a cpolar download-stage error instead of a generic 500', async () => {
    const mounted = await mount()
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('fetch failed')))
    const failed = await invoke(
      mounted.route, 'POST', '/api/mobile-access/remote/cpolar/component/install',
      JSON.stringify({ confirm: true }),
    )
    expect(failed.status).toBe(409)
    expect(JSON.parse(failed.body)).toEqual({ error: 'cpolar_download_failed' })
  })

  it('follows the active WebServer port when no setup upstream is configured', async () => {
    const mounted = await mount(false, 43120)
    expect(mounted.upstreamBase).toBe('http://127.0.0.1:43120')
  })

  it.each(['fixed', 'managed'] as const)('uses one bound WebServer origin for initial authentication and the %s LAN gateway parse', async kind => {
    const upstreamOrigin = 'http://192.168.50.23:28000'
    const getOrigin = vi.fn(function (this: { readonly port: number }) {
      return `http://192.168.50.23:${String(this.port)}`
    })
    const setupFile = kind === 'managed' ? await managedSetupFile('http://127.0.0.1:3080') : undefined
    if (kind === 'managed') {
      vi.spyOn(managedSetup, 'selectLanNetwork').mockReturnValue({
        name: 'unused-while-disabled', address: '127.0.0.1', cidr: '127.0.0.0/8',
      })
      // Own only a loopback listener; the concrete LAN address is an upstream
      // parser input and is never contacted by this start/stop regression.
      vi.spyOn(managedSetup, 'materializeManagedSetup').mockResolvedValue({
        listenHost: '127.0.0.1', listenPort: 0, publicAuthorities: ['127.0.0.1'],
        allowedCidrs: ['127.0.0.0/8'], tls: { mode: 'disabled' },
      })
    }
    const start = MobileAccessGateway.prototype.start
    const startedOrigins: string[] = []
    vi.spyOn(MobileAccessGateway.prototype, 'start').mockImplementation(function (this: MobileAccessGateway) {
      startedOrigins.push(this.config.upstreamOrigin.origin)
      return start.call(this)
    })
    const authenticate = vi.fn((base: string) => `${base}/?token=owned-bound-origin-token`)
    const mounted = await mount(false, 28000, {
      upstreamOrigin: 'http://127.0.0.1:3080', ...(setupFile === undefined ? {} : { setupFile }),
    }, undefined, [], false, false, false, false, true, authenticate, getOrigin)

    expect(mounted.upstreamBase).toBe(upstreamOrigin)
    expect(authenticate).toHaveBeenCalledExactlyOnceWith(upstreamOrigin)
    expect(getOrigin).toHaveBeenCalledTimes(1)
    expect(startedOrigins).toEqual([])
    const started = await invoke(mounted.route, 'POST', '/api/mobile-access/lan/control', '{"running":true}')
    expect(started.status).toBe(200)
    expect(JSON.parse(started.body)).toMatchObject({ running: true })
    expect(startedOrigins).toEqual([upstreamOrigin])
    expect(getOrigin).toHaveBeenCalledTimes(1)
    if (setupFile !== undefined) {
      expect(managedSetup.parseManagedSetup(JSON.parse(await readFile(setupFile, 'utf8'))).upstreamOrigin).toBe(upstreamOrigin)
    }
    const stopped = await invoke(mounted.route, 'POST', '/api/mobile-access/lan/control', '{"running":false}')
    expect(stopped.status).toBe(200)
    expect(JSON.parse(stopped.body)).toMatchObject({ running: false })
  })

  it('keeps scoped entry-url authentication available after mounting with a bound WebServer origin', async () => {
    const upstreamOrigin = 'http://192.168.50.23:28000'
    const mounted = await mount(false, 3080, {}, 'admitted-peer', [], false, false, false, false, true,
      undefined, () => upstreamOrigin)
    const entry = vi.fn(function (this: unknown, base: string, entries: { url: string; label: string; open: boolean }[]) {
      expect(this).toBe(mounted.context.webServer)
      entries.push({ url: `${base}/?token=owned-modern-entry-token`, label: 'Owned authentication', open: true })
    })
    const onEntry = mounted.context.on as unknown as (event: string, listener: typeof entry) => () => boolean
    onEntry.call(mounted.context, 'webserver/entry-url', entry)

    expect(upstreamAuthenticatedUrl(mounted.context, new URL(upstreamOrigin)))
      .toBe(`${upstreamOrigin}/?token=owned-modern-entry-token`)
    expect(entry).toHaveBeenCalledExactlyOnceWith(upstreamOrigin, expect.any(Array))
  })

  it.each([
    ['frp_component_launch_failed', 'frp_component_launch_failed'],
    ['frp_component_verify_failed', 'frp_component_verify_failed'],
    [undefined, 'frp_config_verify_failed'],
    ['frp_component_invalid', 'frp_config_verify_failed'],
  ])('refreshes FRP executable diagnostics for config verification failure (%s)', async (freshCode, expectedCode) => {
    const mounted = await mount()
    await invoke(mounted.route, 'POST', '/api/mobile-access/remote/provider', JSON.stringify({ provider: 'frp' }))
    vi.spyOn(FrpController.prototype, 'status').mockReturnValue({ enabled: true, state: 'error', errorCode: 'frp_config_verify_failed' })
    const status = frp.FrpComponentManager.prototype.status
    // The startup observation is stale; only the result of this request's inspection counts.
    let componentCode: string | undefined = 'frp_component_launch_failed'
    vi.spyOn(frp.FrpComponentManager.prototype, 'status').mockImplementation(function (this: frp.FrpComponentManager) {
      const { errorCode: _staleCode, ...metadata } = status.call(this)
      return { ...metadata, ...(componentCode === undefined ? {} : { errorCode: componentCode }) }
    })
    const inspect = vi.spyOn(frp.FrpComponentManager.prototype, 'refreshStatus').mockImplementation(async function (this: frp.FrpComponentManager) { componentCode = freshCode; return this.status() })
    const response = await invoke(mounted.route, 'GET', '/api/mobile-access/diagnostics')
    expect(response.status).toBe(200)
    expect(inspect).toHaveBeenCalledTimes(1)
    expect(JSON.parse(response.body).checks).toContainEqual(expect.objectContaining({
      id: 'remote', reason: 'remote-controller-error', facts: { provider: 'frp', controllerCode: expectedCode },
      ...(freshCode === 'frp_component_launch_failed' ? { action: expect.stringContaining('不要反复重装') } : {}),
      ...(freshCode === 'frp_component_verify_failed' ? { action: expect.stringContaining('官方固定版本') } : {}),
    }))
  })

  it.each(['frp_server_unreachable', 'frp_cleanup_failed'])('does not inspect a component over the actionable controller error %s', async errorCode => {
    const mounted = await mount()
    await invoke(mounted.route, 'POST', '/api/mobile-access/remote/provider', JSON.stringify({ provider: 'frp' }))
    vi.spyOn(FrpController.prototype, 'status').mockReturnValue({ enabled: true, state: 'error', errorCode })
    const inspect = vi.spyOn(frp.FrpComponentManager.prototype, 'refreshStatus')
    const response = await invoke(mounted.route, 'GET', '/api/mobile-access/diagnostics')
    expect(inspect).not.toHaveBeenCalled()
    expect(JSON.parse(response.body).checks).toContainEqual(expect.objectContaining({ id: 'remote', facts: { provider: 'frp', controllerCode: errorCode } }))
  })

  it('preserves a controller failure that changes during FRP component inspection', async () => {
    const mounted = await mount()
    await invoke(mounted.route, 'POST', '/api/mobile-access/remote/provider', JSON.stringify({ provider: 'frp' }))
    const controllerStatus = vi.spyOn(FrpController.prototype, 'status').mockReturnValue({ enabled: true, state: 'error', errorCode: 'frp_config_verify_failed' })
    const status = frp.FrpComponentManager.prototype.status
    vi.spyOn(frp.FrpComponentManager.prototype, 'status').mockImplementation(function (this: frp.FrpComponentManager) {
      return { ...status.call(this), errorCode: 'frp_component_launch_failed' }
    })
    vi.spyOn(frp.FrpComponentManager.prototype, 'refreshStatus').mockImplementation(async function (this: frp.FrpComponentManager) {
      controllerStatus.mockReturnValue({ enabled: true, state: 'error', errorCode: 'frp_cleanup_failed' })
      return this.status()
    })
    const response = await invoke(mounted.route, 'GET', '/api/mobile-access/diagnostics')
    expect(JSON.parse(response.body).checks).toContainEqual(expect.objectContaining({ id: 'remote', facts: { provider: 'frp', controllerCode: 'frp_cleanup_failed' } }))
  })

  it('reports a live third-party remote boot conflict through the desktop diagnostic route', async () => {
    const mounted = await mount(false, 3080, {}, undefined, [
      { kind: 'script', text: '(function(){w["__DSH_REMOTE_CHANNEL_BOOT__"]=seat})();' },
    ])
    const response = await invoke(mounted.route, 'GET', '/api/mobile-access/diagnostics')
    expect(response.status).toBe(200)
    expect(JSON.parse(response.body)).toMatchObject({
      checks: expect.arrayContaining([expect.objectContaining({ reason: 'competing-remote-channel', status: 'warning' })]),
    })
  })

  it('uses the active WebServer owner for diagnostics without a second admission on peer-aware hosts', async () => {
    const mounted = await mount(false, 3080, {}, 'admitted-peer')
    const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const admit = vi.fn(() => { throw new Error('duplicate admission') })
    const collect = vi.fn(() => [])
    Object.assign(mounted.context.get('connection')!, { admit })
    Object.assign(mounted.context.webServer, { collectIndexInjections: collect })
    const result = await invoke(mounted.route, 'GET', '/api/mobile-access/diagnostics', '', '127.0.0.1', {}, undefined, owner)
    expect(result.status).toBe(200)
    expect(collect).toHaveBeenCalledExactlyOnceWith(owner)
    expect(admit).not.toHaveBeenCalled()
  })

  it('passes the admitted request Peer to newer index collectors without creating another Peer', async () => {
    const mounted = await mount()
    const peer = Object.freeze({ fixture: 'opaque request peer' })
    const admit = vi.fn(() => ({ peer }))
    Object.assign(mounted.context.get('connection')!, { admit })
    const collect = vi.fn((received?: object) => {
      if (received !== peer) throw new Error('Missing admitted Peer')
      return [{ kind: 'script', text: 'window.__DSH_REMOTE_CHANNEL_BOOT__=true' }]
    })
    Object.assign(mounted.context.webServer, { collectIndexInjections: collect })
    const response = await invoke(mounted.route, 'GET', '/api/mobile-access/diagnostics')
    expect(response.status).toBe(200)
    expect(admit).toHaveBeenCalledTimes(1)
    expect(collect).toHaveBeenCalledExactlyOnceWith(peer)
    expect(JSON.parse(response.body).checks).toContainEqual(expect.objectContaining({ reason: 'competing-remote-channel' }))
  })

  it('preserves a newer admission rejection instead of inspecting injections under a fabricated Peer', async () => {
    const mounted = await mount()
    Object.assign(mounted.context.get('connection')!, { admit: () => ({ rejection: 403 }) })
    const collect = vi.fn(() => [])
    Object.assign(mounted.context.webServer, { collectIndexInjections: collect })
    const response = await invoke(mounted.route, 'GET', '/api/mobile-access/diagnostics')
    expect(response.status).toBe(403)
    expect(collect).not.toHaveBeenCalled()
  })

  it('contains a failed optional script inspection without reporting no conflict or leaking its error', async () => {
    const mounted = await mount()
    Object.assign(mounted.context.webServer, { collectIndexInjections: () => { throw new Error('private hook data and token') } })
    const response = await invoke(mounted.route, 'GET', '/api/mobile-access/diagnostics')
    expect(response.status).toBe(200)
    const report = JSON.parse(response.body)
    expect(report.checks).toContainEqual(expect.objectContaining({ reason: 'plugin-inspection-unavailable', status: 'warning' }))
    expect(report.checks).toContainEqual(expect.objectContaining({ reason: 'versions-current' }))
    expect(response.body).not.toContain('private hook data')
  })

  it('allows a private LAN Host on the loopback desktop admin route', async () => {
    const mounted = await mount()
    const allowed = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control', '', '192.168.50.23')
    expect(allowed.status).toBe(200)
    expect(JSON.parse(allowed.body)).toMatchObject({ running: false })
  })

  it('binds optional push Host services across the scoped Loader boundary', async () => {
    const mounted = await mount(false, 3080, {}, () => 401, [], true, false, true, true)
    const pushState = JSON.parse(await readFile(join(mounted.directory, 'mobile-push', 'push-state.json'), 'utf8')) as {
      keys?: { fingerprint: string }
    }
    expect(pushState.keys?.fingerprint).toMatch(/^[0-9a-f]{64}$/u)
    expect(mounted.pushProjectionDisposer).toBeDefined()
    await mounted.context.fiber.dispose()
    expect(mounted.pushProjectionDisposer).toHaveBeenCalledTimes(1)
  })

  it('keeps an already-running Gateway attached across late Host and Registry readiness', async () => {
    const requestRejection = vi.fn(() => undefined)
    const mounted = await mount(true, 3080, {}, requestRejection, [], false, false, false, true)
    let releaseRegistryInit!: () => void
    const registryInitGate = new Promise<void>(resolve => { releaseRegistryInit = resolve })
    let registryInitStarted!: () => void
    const registryInitStartedPromise = new Promise<void>(resolve => { registryInitStarted = resolve })
    const originalInitialize = PushRegistry.prototype.initialize
    const initialize = vi.spyOn(PushRegistry.prototype, 'initialize').mockImplementation(async function (this: PushRegistry) {
      registryInitStarted()
      await registryInitGate
      return originalInitialize.call(this)
    })
    try {
      const status = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
      const origin = responseString(JSON.parse(status.body) as Record<string, unknown>, 'origin')
      const port = Number(new URL(origin).port)
      const installationId = '11111111-1111-4111-8111-111111111111'
      const opened = await invoke(mounted.route, 'POST', '/api/mobile-access/lan/pairing/open', '{}')
      expect(opened.status).toBe(201)
      const token = responseString(JSON.parse(opened.body) as Record<string, unknown>, 'token')
      const paired = await mobileGatewayRequest(port, origin, '/mobile-access/auth/pair', {
        method: 'POST', body: { token, label: 'Late push composition test' },
      })
      expect(paired.status).toBe(201)
      const sessionCookie = paired.headers['set-cookie']?.map(value => value.split(';', 1)[0] ?? '')
        .find(value => value.startsWith(`${SESSION_COOKIE}=`))
      if (sessionCookie === undefined) throw new Error('Owned Gateway pairing did not issue a session cookie')

      const before = await mobileGatewayRequest(port, origin, `/mobile-access/push/config?installationId=${encodeURIComponent(installationId)}`, { cookie: sessionCookie })
      expect(before.status).toBe(200)
      expect(before.body).toMatchObject({ available: false, installationId, status: 'disabled' })

      await mounted.installPushHostServices()
      await mounted.pushProjectionRegistered
      await registryInitStartedPromise
      const configPendingOnReadiness = mobileGatewayRequest(port, origin, `/mobile-access/push/config?installationId=${encodeURIComponent(installationId)}`, { cookie: sessionCookie })
      releaseRegistryInit()
      const after = await configPendingOnReadiness
      expect(initialize).toHaveBeenCalledTimes(1)
      expect(after.status).toBe(200)
      expect(after.body).toMatchObject({ available: true, installationId, status: 'disabled' })
      expect(after.body.publicKey).toMatch(/^[A-Za-z0-9_-]+$/u)
      expect(after.body.keyFingerprint).toMatch(/^[0-9a-f]{64}$/u)
    } finally {
      releaseRegistryInit()
      await mounted.context.fiber.dispose()
    }
  })

  it('fails logout closed after 5s of pending Web Push startup and retries with the same session', async () => {
    const mounted = await mount(true)
    const { logout, config } = await pairForLogout(mounted.route)
    const release = deferredSignal()
    const originalInitialize = PushRegistry.prototype.initialize
    const initialize = vi.spyOn(PushRegistry.prototype, 'initialize').mockImplementation(async function (this: PushRegistry) {
      await release.promise
      return originalInitialize.call(this)
    })
    const apnsLogout = vi.spyOn(ApnsOwnerManager.prototype, 'logout')
    let pending: ReturnType<typeof logout> | undefined
    try {
      await mounted.installPushHostServices()
      await vi.waitFor(() => expect(initialize).toHaveBeenCalledTimes(1), { timeout: APNS_WIN_WAIT_TIMEOUT_MS })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        let settled = false
        pending = logout().finally(() => { settled = true })
        void pending.catch(() => undefined)
        // Wait via real microtasks/setImmediate without calling vi.waitFor() (which schedules
        // its own fake timer) or spying on globalThis.setTimeout (which afterEach would restore).
        const baselineTimers = vi.getTimerCount()
        const deadline = Date.now() + APNS_WIN_WAIT_TIMEOUT_MS
        while (vi.getTimerCount() <= baselineTimers && !settled && Date.now() < deadline) {
          await new Promise<void>(resolve => { setImmediate(resolve) })
        }
        expect(vi.getTimerCount()).toBeGreaterThan(baselineTimers)
        expect(settled).toBe(false)
        await vi.advanceTimersByTimeAsync(4_999)
        expect(settled).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        const settledDeadline = Date.now() + APNS_WIN_WAIT_TIMEOUT_MS
        while (!settled && Date.now() < settledDeadline) {
          await new Promise<void>(resolve => { setImmediate(resolve) })
        }
        expect(settled).toBe(true)
      } finally {
        vi.clearAllTimers()
        vi.useRealTimers()
      }
      const result = await pending
      expect(result.status).toBe(503)
      expect(result.body).toEqual({ error: 'push_unavailable' })
      expect(result.headers['set-cookie']).toBeUndefined()
      expect(initialize).toHaveBeenCalledTimes(1)
      expect(apnsLogout).not.toHaveBeenCalled()

      release.resolve()
      expect(await config()).toMatchObject({ status: 200, body: { available: true } })
      const retry = await logout()
      expect(retry).toMatchObject({ status: 200, body: { loggedOut: true } })
      expect(retry.headers['set-cookie']).toContainEqual(expect.stringContaining('Max-Age=0'))
      expect((await config()).status).toBe(401)
      expect(initialize).toHaveBeenCalledTimes(1)
    } finally {
      release.resolve()
      await pending?.catch(() => undefined)
      await mounted.context.fiber.dispose()
    }
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('drains push initialization before parent disposal and cannot resurrect the runtime', async () => {
    const mounted = await mount()
    let releaseRegistryInit!: () => void
    const registryInitGate = new Promise<void>(resolve => { releaseRegistryInit = resolve })
    let registryInitStarted!: () => void
    const registryInitStartedPromise = new Promise<void>(resolve => { registryInitStarted = resolve })
    const originalInitialize = PushRegistry.prototype.initialize
    const initialize = vi.spyOn(PushRegistry.prototype, 'initialize').mockImplementation(async function (this: PushRegistry) {
      registryInitStarted()
      await registryInitGate
      return originalInitialize.call(this)
    })
    const closeCoordinator = vi.spyOn(PushGatewayCoordinator.prototype, 'close')
    const closeDelivery = vi.spyOn(PushDelivery.prototype, 'close')
    const closeRegistry = vi.spyOn(PushRegistry.prototype, 'close')
    let disposed = false
    try {
      await mounted.installPushHostServices()
      await mounted.pushProjectionRegistered
      await registryInitStartedPromise
      const disposal = mounted.context.fiber.dispose().then(() => { disposed = true })
      await Promise.resolve()
      expect(disposed).toBe(false)
      releaseRegistryInit()
      await disposal

      expect(initialize).toHaveBeenCalledTimes(1)
      expect(closeCoordinator).not.toHaveBeenCalled()
      expect(closeDelivery).not.toHaveBeenCalled()
      expect(closeRegistry).toHaveBeenCalledTimes(1)
      expect(mounted.pushProjectionDisposer).toHaveBeenCalledTimes(1)
    } finally {
      releaseRegistryInit()
      if (!disposed) await mounted.context.fiber.dispose()
    }
  })

  it('drains replaced Host generation A before publishing generation B', async () => {
    const mounted = await mount(true)
    let releaseGenerationA!: () => void
    const generationAGate = new Promise<void>(resolve => { releaseGenerationA = resolve })
    let generationAStarted!: () => void
    const generationAStartedPromise = new Promise<void>(resolve => { generationAStarted = resolve })
    let generationBStarted!: () => void
    const generationBStartedPromise = new Promise<void>(resolve => { generationBStarted = resolve })
    const originalInitialize = PushRegistry.prototype.initialize
    const originalClose = PushRegistry.prototype.close
    const activeRegistries = new Set<PushRegistry>()
    let maxConcurrentRegistries = 0
    let initializeCount = 0
    const initialize = vi.spyOn(PushRegistry.prototype, 'initialize').mockImplementation(async function (this: PushRegistry) {
      const attempt = ++initializeCount
      activeRegistries.add(this)
      maxConcurrentRegistries = Math.max(maxConcurrentRegistries, activeRegistries.size)
      if (attempt === 1) {
        generationAStarted()
        await generationAGate
      } else if (attempt === 2) {
        generationBStarted()
      }
      return originalInitialize.call(this)
    })
    vi.spyOn(PushRegistry.prototype, 'close').mockImplementation(async function (this: PushRegistry) {
      try { await originalClose.call(this) } finally { activeRegistries.delete(this) }
    })
    const closeCoordinator = vi.spyOn(PushGatewayCoordinator.prototype, 'close')
    let resolveOriginAttached!: () => void
    const originAttached = new Promise<void>(resolve => { resolveOriginAttached = resolve })
    const originalAttachOrigin = PushGatewayCoordinator.prototype.attachOrigin
    const attachOrigin = vi.spyOn(PushGatewayCoordinator.prototype, 'attachOrigin').mockImplementation(function (
      this: PushGatewayCoordinator,
      binding: PushGatewayOriginBinding,
    ) {
      const detach = originalAttachOrigin.call(this, binding)
      resolveOriginAttached()
      return detach
    })
    let providerA: Awaited<ReturnType<typeof mounted.installPushHostServices>> | undefined
    let providerB: Awaited<ReturnType<typeof mounted.installPushHostServices>> | undefined
    try {
      providerA = await mounted.installPushHostServices()
      await providerA.registered
      await generationAStartedPromise
      const losingA = providerA.dispose()
      providerB = await mounted.installPushHostServices()
      releaseGenerationA()
      await losingA
      await providerB.registered
      await generationBStartedPromise
      await originAttached

      expect(initialize).toHaveBeenCalledTimes(2)
      expect(maxConcurrentRegistries).toBe(1)
      expect(activeRegistries.size).toBe(1)
      expect(providerA.projectionDisposer).toHaveBeenCalledTimes(1)
      expect(providerB.projectionDisposer).not.toHaveBeenCalled()
      expect(attachOrigin).toHaveBeenCalledTimes(1)
      expect(closeCoordinator).not.toHaveBeenCalled()

      await mounted.context.fiber.dispose()
      expect(closeCoordinator).toHaveBeenCalledTimes(1)
      expect(providerB.projectionDisposer).toHaveBeenCalledTimes(1)
      expect(activeRegistries.size).toBe(0)
    } finally {
      releaseGenerationA()
      if (providerB !== undefined) await providerB.dispose()
      if (providerA !== undefined) await providerA.dispose()
      await mounted.context.fiber.dispose()
    }
  })

  it('keeps ordinary Mobile active when optional push Host services are absent', async () => {
    const mounted = await mount()
    expect(mounted.command.name).toBe('mobile')
    const localControl = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    expect(localControl.status).toBe(200)
    expect(JSON.parse(localControl.body)).toMatchObject({ running: false })
    await expect(readFile(join(mounted.directory, 'mobile-push', 'push-state.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each([false, true])('checks saved push consent before logout without optional Host services (enabled=%s)', async enabled => {
    const mounted = await mount(true)
    const { origin, paired, logout, config } = await pairForLogout(mounted.route)
    const keys = createVapidKeys()
    const fingerprint = vapidFingerprint(keys)
    const store = new JsonPushStore(join(mounted.directory, 'mobile-push', 'push-state.json'))
    await store.save({
      version: 1, keys: { ...keys, fingerprint }, ownerGenerations: [], pending: [], receipts: [], references: [],
      registrations: [{
        scopeId: join(mounted.directory, 'devices.json'), deviceId: responseString(paired.body, 'deviceId'), origin,
        installationId: '11111111-1111-4111-8111-111111111111',
        subscription: { endpoint: 'https://web.push.apple.com/owned-logout-test', keys: { p256dh: keys.publicKey, auth: Buffer.alloc(16).toString('base64url') } },
        locale: 'en', preferences: { question: true, plan: true, approval: true, response: true, goal: true, failure: true },
        generation: 1, keyFingerprint: fingerprint, enabled, health: 'ready',
      }],
    })
    const result = await logout()
    expect(result.status).toBe(enabled ? 503 : 200)
    if (enabled) {
      expect(result.body).toEqual({ error: 'push_unavailable' })
      expect(result.headers['set-cookie']).toBeUndefined()
      const stillAuthenticated = await config()
      expect(stillAuthenticated.status).toBe(200)
    } else expect(result.body).toEqual({ loggedOut: true })
    expect((await store.load()).registrations[0]?.enabled).toBe(enabled)
  }, 60_000)

  it('closes the single push runtime on normal plugin unload', async () => {
    vi.useFakeTimers()
    const closeCoordinator = vi.spyOn(PushGatewayCoordinator.prototype, 'close')
    const closeDelivery = vi.spyOn(PushDelivery.prototype, 'close')
    const closeRegistry = vi.spyOn(PushRegistry.prototype, 'close')
    try {
      const mounted = await mount(false, 3080, {}, () => 401, [], true)
      const pushState = JSON.parse(await readFile(join(mounted.directory, 'mobile-push', 'push-state.json'), 'utf8')) as {
        keys?: { fingerprint: string }
      }
      expect(pushState.keys?.fingerprint).toMatch(/^[0-9a-f]{64}$/u)
      expect(mounted.pushProjectionDisposer).toBeDefined()

      await mounted.context.fiber.dispose()
      expect(closeCoordinator).toHaveBeenCalledTimes(1)
      expect(closeDelivery).toHaveBeenCalledTimes(1)
      expect(closeRegistry).toHaveBeenCalledTimes(1)
      expect(mounted.pushProjectionDisposer).toHaveBeenCalledTimes(1)
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('resets the shared push key registry through the trusted Desktop route', async () => {
    const requestRejection = vi.fn((request: IncomingMessage) => request.headers.cookie === 'dsh-session=valid' ? undefined : 401)
    const mounted = await mount(false, 3080, {}, requestRejection, [], true)
    const before = JSON.parse(await readFile(join(mounted.directory, 'mobile-push', 'push-state.json'), 'utf8')) as {
      keys?: { fingerprint: string }; registrations: unknown[]; pending: unknown[]; references: unknown[]
    }
    const response = await invoke(mounted.route, 'POST', '/api/mobile-access/push/reset', JSON.stringify({ confirm: 'reset-web-push' }), '127.0.0.1', {
      [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER, cookie: 'dsh-session=valid',
    })
    expect(response.status).toBe(200)
    expect(JSON.parse(response.body)).toEqual({ reset: true })
    const after = JSON.parse(await readFile(join(mounted.directory, 'mobile-push', 'push-state.json'), 'utf8')) as {
      keys?: { fingerprint: string }; registrations: unknown[]; pending: unknown[]; references: unknown[]
    }
    expect(after.keys?.fingerprint).not.toBe(before.keys?.fingerprint)
    expect(after.registrations).toEqual([])
    expect(after.pending).toEqual([])
    expect(after.references).toEqual([])
  })

  it('keeps Mobile controls alive when only push state initialization fails', async () => {
    const requestRejection = vi.fn((request: IncomingMessage) => request.headers.cookie === 'dsh-session=valid' ? undefined : 401)
    const mounted = await mount(false, 3080, {}, requestRejection, [], true, true)

    expect(mounted.command).toBeDefined()
    const control = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    expect(control.status).toBe(200)
    const reset = await invoke(mounted.route, 'POST', '/api/mobile-access/push/reset', JSON.stringify({ confirm: 'reset-web-push' }), '127.0.0.1', {
      [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER, cookie: 'dsh-session=valid',
    })
    expect(reset.status).toBe(503)
    expect(JSON.parse(reset.body)).toEqual({ error: 'push_unavailable' })
  })

  it('protects the explicit local push key reset with Desktop trust, exact confirmation, and bounded JSON', async () => {
    const requestRejection = vi.fn((request: IncomingMessage) => request.headers.cookie === 'dsh-session=valid' ? undefined : 401)
    const mounted = await mount(false, 3080, {}, requestRejection)
    const path = '/api/mobile-access/push/reset'
    const marker = { [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER }
    const valid = JSON.stringify({ confirm: 'reset-web-push' })

    const unmarked = await invoke(mounted.route, 'POST', path, valid, '127.0.0.1', { 'content-type': 'application/json' })
    expect(unmarked.status).toBe(403)
    const unauthenticated = await invoke(mounted.route, 'POST', path, valid, '127.0.0.1', marker)
    expect(unauthenticated.status).toBe(403)
    const wrongConfirmation = await invoke(mounted.route, 'POST', path, JSON.stringify({ confirm: true }), '127.0.0.1', {
      ...marker, cookie: 'dsh-session=valid',
    })
    expect(wrongConfirmation.status).toBe(400)
    const extraFields = await invoke(mounted.route, 'POST', path, JSON.stringify({ confirm: 'reset-web-push', installationId: 'attacker' }), '127.0.0.1', {
      ...marker, cookie: 'dsh-session=valid',
    })
    expect(extraFields.status).toBe(400)
    const validButUnavailable = await invoke(mounted.route, 'POST', path, valid, '127.0.0.1', {
      ...marker, cookie: 'dsh-session=valid',
    })
    expect(validButUnavailable.status).toBe(503)
    expect(JSON.parse(validButUnavailable.body)).toEqual({ error: 'push_unavailable' })
    expect(requestRejection).toHaveBeenCalled()
  })

  it('wires explicit management networks to authenticated DSH requests without changing defaults', async () => {
    const authenticate = vi.fn((request: IncomingMessage) => request.headers.cookie === 'dsh-session=valid' ? undefined : 401)
    const mounted = await mount(false, 3080, { adminAllowedCidrs: ['192.168.50.23/32'] }, authenticate)
    const path = '/api/mobile-access/lan/control'
    expect((await invoke(mounted.route, 'GET', path, '', '192.168.50.8', {}, '192.168.50.23')).status).toBe(401)
    expect((await invoke(mounted.route, 'GET', path, '', '192.168.50.8', { cookie: 'dsh-session=valid' }, '192.168.50.23')).status).toBe(200)
    expect((await invoke(mounted.route, 'GET', path, '', '192.168.50.8', { cookie: 'dsh-session=valid', 'x-forwarded-for': '192.168.50.23' }, '192.168.50.24')).status).toBe(403)
    const defaultMount = await mount(false, 3080, {}, authenticate)
    expect((await invoke(defaultMount.route, 'GET', path, '', '192.168.50.8', { cookie: 'dsh-session=valid' }, '192.168.50.23')).status).toBe(403)
  })

  it.each([
    (base: string) => base,
    (_base: string) => 'https://foreign.example/?token=not-ours',
    (base: string) => `${base}/?other=not-a-token`,
  ])('does not open network management when upstream authentication is disabled or unsupported', async authenticationUrl => {
    const mounted = await mount(false, 3080, { adminAllowedCidrs: ['192.168.50.23/32'] }, () => undefined, [], false, false, false, false, true, authenticationUrl)
    const path = '/api/mobile-access/lan/control'
    expect((await invoke(mounted.route, 'GET', path, '', '192.168.50.8', {}, '192.168.50.23')).status).toBe(401)
    expect((await invoke(mounted.route, 'GET', path)).status).toBe(200)
  })

  it('keeps the destructive push key reset loopback-only while admitted NAS management stays available', async () => {
    const authenticate = vi.fn((request: IncomingMessage) => request.headers.cookie === 'dsh-session=valid' ? undefined : 401)
    const mounted = await mount(false, 3080, { adminAllowedCidrs: ['192.168.50.23/32'] }, authenticate, [], false, false, false, false, true,
      base => `${base}/?token=test-launch-token`)
    // The same explicitly admitted, Core-authenticated NAS peer keeps ordinary management…
    expect((await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control', '', '192.168.50.8', { cookie: 'dsh-session=valid' }, '192.168.50.23')).status).toBe(200)
    // …but must not reach the state-destroying notification-key reset.
    const reset = await invoke(mounted.route, 'POST', '/api/mobile-access/push/reset', JSON.stringify({ confirm: 'reset-web-push' }), '192.168.50.8', {
      cookie: 'dsh-session=valid', 'content-type': 'application/json', [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER,
    }, '192.168.50.23')
    expect(reset.status).toBe(403)
    // Loopback admission is unchanged; the unavailable-service response proves the guard admitted this caller.
    const loopback = await invoke(mounted.route, 'POST', '/api/mobile-access/push/reset', JSON.stringify({ confirm: 'reset-web-push' }), '127.0.0.1', {
      cookie: 'dsh-session=valid', 'content-type': 'application/json', [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER,
    })
    expect(loopback.status).toBe(503)
    expect(JSON.parse(loopback.body)).toEqual({ error: 'push_unavailable' })
  })

  it('requires an authenticated Host session for official Desktop Origin-less writes', async () => {
    const requestRejection = vi.fn((request: IncomingMessage) => request.headers.cookie === 'dsh-session=valid' ? undefined : 401)
    const mounted = await mount(false, 3080, {}, requestRejection)
    const path = '/api/mobile-access/remote/provider'
    const body = JSON.stringify({ provider: 'cpolar' })
    const desktopHeaders = { [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER, cookie: 'dsh-session=valid' }

    const unmarked = await invoke(mounted.route, 'POST', path, body, '127.0.0.1', { cookie: 'dsh-session=valid' })
    expect(unmarked.status).toBe(403)
    const unauthenticated = await invoke(mounted.route, 'POST', path, body, '127.0.0.1', { [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER })
    expect(unauthenticated.status).toBe(403)
    const browserMetadata = await invoke(mounted.route, 'POST', path, body, '127.0.0.1', { ...desktopHeaders, 'sec-fetch-site': 'same-origin' })
    expect(browserMetadata.status).toBe(403)
    const allowed = await invoke(mounted.route, 'POST', path, body, '127.0.0.1', desktopHeaders)
    expect(allowed.status).toBe(200)
    expect(JSON.parse(allowed.body)).toMatchObject({ provider: 'cpolar' })
    expect(requestRejection).toHaveBeenCalledTimes(2)
  })

  it.each([
    '/api/mobile-access/lan/pairing/open',
    '/api/mobile-access/pairing/open',
  ])('keeps authenticated official Desktop writes trusted through %s', async path => {
    const requestRejection = vi.fn((request: IncomingMessage) => request.headers.cookie === 'dsh-session=valid' ? undefined : 401)
    const mounted = await mount(true, 3080, {}, requestRejection)
    const invalidBody = JSON.stringify({ ttlMs: 'not a duration' })
    const marker = { [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER }

    const unmarked = await invoke(mounted.route, 'POST', path, invalidBody, '127.0.0.1', { cookie: 'dsh-session=valid' })
    expect(unmarked.status).toBe(403)
    const unauthenticated = await invoke(mounted.route, 'POST', path, invalidBody, '127.0.0.1', { ...marker, cookie: 'dsh-session=invalid' })
    expect(unauthenticated.status).toBe(403)
    const allowed = await invoke(mounted.route, 'POST', path, invalidBody, '127.0.0.1', { ...marker, cookie: 'dsh-session=valid' })
    expect(allowed.status).toBe(400)
    expect(JSON.parse(allowed.body)).toEqual({ error: 'bad_request' })
  })

  it('accepts marked Origin-less Web JSON pairing without using Desktop authentication', async () => {
    const openPairing = vi.spyOn(AccessController.prototype, 'openPairing')
    const requestRejection = vi.fn(() => 401 as const)
    const mounted = await mount(true, 3080, {}, requestRejection)
    const path = '/api/mobile-access/lan/pairing/open'
    const marker = { [WEB_ADMIN_HEADER]: WEB_ADMIN_MARKER }
    for (const headers of [
      {},
      { ...marker, 'content-type': 'text/plain' },
      { ...marker, origin: 'http://evil.example' },
      { ...marker, 'sec-fetch-site': 'same-site' },
      { ...marker, [WEB_ADMIN_HEADER]: `${WEB_ADMIN_MARKER}, ${WEB_ADMIN_MARKER}` },
    ]) {
      const rejected = await invoke(mounted.route, 'POST', path, '{}', '192.168.50.23', headers)
      expect(rejected.status).toBe(403)
      expect(JSON.parse(rejected.body)).toEqual({ error: 'forbidden' })
    }
    const preflight = await invoke(mounted.route, 'OPTIONS', path, '', '192.168.50.23', {
      'access-control-request-method': 'POST', 'access-control-request-headers': WEB_ADMIN_HEADER,
    })
    expect(preflight.status).toBe(403)
    expect(openPairing).not.toHaveBeenCalled()
    for (const source of [{}, { 'sec-fetch-site': 'same-origin' }]) {
      const allowed = await invoke(mounted.route, 'POST', path, '{}', '192.168.50.23', { ...marker, ...source })
      expect(allowed.status).toBe(201)
      expect(JSON.parse(allowed.body)).toMatchObject({ token: expect.any(String) })
    }
    expect(openPairing).toHaveBeenCalledTimes(2)
    expect(requestRejection).not.toHaveBeenCalled()
  })

  it('admits explicit management CIDRs for modern owner delegated LAN status', async () => {
    const { route } = await mount(true, 3080, { adminAllowedCidrs: ['192.168.50.23/32'] }, 'admitted-peer')
    const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const result = await invoke(route, 'GET', '/api/mobile-access/lan/status', '', '192.168.50.9', {}, '192.168.50.23', owner)
    expect(result.status).toBe(200)
    expect(JSON.parse(result.body)).toMatchObject({ gateway: expect.any(Object), deviceCount: 0 })
  })

  it.each([
    '/api/mobile-access/status',
    '/api/mobile-access/devices',
  ])('admits explicit management CIDRs for modern owner delegated %s', async path => {
    const { route } = await mount(true, 3080, { adminAllowedCidrs: ['192.168.50.23/32'] }, 'admitted-peer')
    const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const result = await invoke(route, 'GET', path, '', '192.168.50.9', {}, '192.168.50.23', owner)
    expect(result.status).toBe(200)
    expect(JSON.parse(result.body)).toMatchObject(path.endsWith('/devices') ? { devices: [] } : { gateway: expect.any(Object), deviceCount: 0 })
  })

  it('forwards explicit management CIDRs through every delegated gateway prefix', async () => {
    const { route, gateway } = await mountModernAdminGateway({ adminAllowedCidrs: ['192.168.50.23/32'] })
    // Select an owned, running gateway for remote delegation without launching a tunnel.
    vi.spyOn(FunnelController.prototype, 'gateway').mockReturnValue(gateway)
    const localAdminRoute = vi.spyOn(MobileAccessGateway.prototype, 'localAdminRoute')
    const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    for (const prefix of ['/api/mobile-access/remote', '/api/mobile-access/lan', '/api/mobile-access']) {
      const result = await invoke(route, 'GET', `${prefix}/status`, '', '192.168.50.9', {}, '192.168.50.23', owner)
      expect(result.status).toBe(200)
      expect(JSON.parse(result.body)).toMatchObject({ gateway: expect.any(Object), deviceCount: 0 })
      expect(localAdminRoute).toHaveBeenLastCalledWith(prefix, expect.any(Function), gateway.config.adminAllowedCidrs)
    }
  })

  it.each([
    '/api/mobile-access/lan/status',
    '/api/mobile-access/status',
    '/api/mobile-access/devices',
    '/api/mobile-access/remote/status',
    '/api/mobile-access/diagnostics',
  ])('rejects invalid modern owners before delegating management through %s', async path => {
    const { route } = await mount(true, 3080, { adminAllowedCidrs: ['192.168.50.23/32'] }, 'admitted-peer')
    const localAdminRoute = vi.spyOn(MobileAccessGateway.prototype, 'localAdminRoute')
    for (const peer of [undefined,
      { principal: { kind: 'device' }, signal: new AbortController().signal },
      { principal: { kind: 'owner' }, signal: AbortSignal.abort() },
    ]) {
      for (const directPeer of ['127.0.0.1', '192.168.50.23']) {
        const result = await invoke(route, 'GET', path, '', '192.168.50.9', {}, directPeer, peer)
        expect(result.status).toBe(401)
        expect(JSON.parse(result.body)).toEqual({ error: 'admin_authentication_required' })
      }
    }
    expect(localAdminRoute).not.toHaveBeenCalled()
  })

  it.each([
    '/api/mobile-access/lan/status',
    '/api/mobile-access/status',
    '/api/mobile-access/devices',
    '/api/mobile-access/remote/status',
  ])('keeps modern delegated management subject to CIDR, Host and Origin through %s', async path => {
    const { route } = await mount(true, 3080, { adminAllowedCidrs: ['192.168.50.23/32'] }, 'admitted-peer')
    const localAdminRoute = vi.spyOn(MobileAccessGateway.prototype, 'localAdminRoute')
    const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const attempts: { host: string; headers: Record<string, string>; peer: string }[] = [
      { host: '192.168.50.9', headers: { 'x-forwarded-for': '192.168.50.23' }, peer: '192.168.50.24' },
      { host: 'evil.example', headers: {}, peer: '192.168.50.23' },
      { host: '8.8.8.8', headers: {}, peer: '192.168.50.23' },
      { host: '192.168.50.9', headers: { origin: 'http://evil.example' }, peer: '192.168.50.23' },
      { host: '192.168.50.9', headers: { 'sec-fetch-site': 'cross-site' }, peer: '192.168.50.23' },
    ]
    for (const attempt of attempts) {
      const result = await invoke(route, 'GET', path, '', attempt.host, attempt.headers, attempt.peer, owner)
      expect(result.status).toBe(403)
      expect(JSON.parse(result.body)).toEqual({ error: 'forbidden' })
    }
    expect(localAdminRoute).not.toHaveBeenCalled()
  })

  it('keeps modern delegated management loopback-only without an explicit CIDR', async () => {
    const { route } = await mount(true, 3080, {}, 'admitted-peer')
    const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    for (const path of ['/api/mobile-access/lan/status', '/api/mobile-access/status', '/api/mobile-access/devices']) {
      expect((await invoke(route, 'GET', path, '', '192.168.50.9', {}, '192.168.50.23', owner)).status).toBe(403)
      expect((await invoke(route, 'GET', path, '', '127.0.0.1', {}, '127.0.0.1', owner)).status).toBe(200)
    }
  })

  it('keeps delegated gateway trust opt-in and checks the authenticated source and browser authority', async () => {
    const { gateway } = await mountModernAdminGateway({ adminAllowedCidrs: ['192.168.50.23/32'] })
    const authenticate = vi.fn((request: IncomingMessage) => request.headers.cookie === 'dsh-session=valid')
    const defaultRoute = gateway.localAdminRoute('/api/mobile-access', authenticate)
    const headers = { cookie: 'dsh-session=valid' }
    expect((await invoke(defaultRoute, 'GET', '/api/mobile-access/status', '', '192.168.50.9', headers, '192.168.50.23')).status).toBe(403)
    expect((await invoke(defaultRoute, 'GET', '/api/mobile-access/status')).status).toBe(200)

    const admittedRoute = gateway.localAdminRoute('/api/mobile-access', authenticate, gateway.config.adminAllowedCidrs)
    expect((await invoke(admittedRoute, 'GET', '/api/mobile-access/status', '', '192.168.50.9', headers, '192.168.50.23')).status).toBe(200)
    expect((await invoke(admittedRoute, 'GET', '/api/mobile-access/status', '', '192.168.50.9', {}, '192.168.50.23')).status).toBe(401)
    expect((await invoke(admittedRoute, 'GET', '/api/mobile-access/status', '', '192.168.50.9', { ...headers, 'x-forwarded-for': '192.168.50.23' }, '192.168.50.24')).status).toBe(403)
    expect((await invoke(admittedRoute, 'GET', '/api/mobile-access/status', '', 'evil.example', headers, '192.168.50.23')).status).toBe(403)
    expect((await invoke(admittedRoute, 'GET', '/api/mobile-access/status', '', '192.168.50.9', { ...headers, origin: 'http://evil.example' }, '192.168.50.23')).status).toBe(403)
  })

  it('keeps push reset loopback-only after modern owner delegated LAN status is admitted', async () => {
    const { route } = await mount(true, 3080, { adminAllowedCidrs: ['192.168.50.23/32'] }, 'admitted-peer')
    const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const marker = { [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER }
    expect((await invoke(route, 'GET', '/api/mobile-access/lan/status', '', '192.168.50.9', {}, '192.168.50.23', owner)).status).toBe(200)
    const reset = await invoke(route, 'POST', '/api/mobile-access/push/reset', '{"confirm":"reset-web-push"}', '192.168.50.9', marker, '192.168.50.23', owner)
    expect(reset.status).toBe(403)
    expect(JSON.parse(reset.body)).toEqual({ error: 'forbidden' })
    const loopback = await invoke(route, 'POST', '/api/mobile-access/push/reset', '{"confirm":"reset-web-push"}', '127.0.0.1', marker, '127.0.0.1', owner)
    expect(loopback.status).toBe(503)
    expect(JSON.parse(loopback.body)).toEqual({ error: 'push_unavailable' })
  })

  it('uses a modern admitted owner Peer for delegated desktop pairing and explicit LAN management', async () => {
    const { route } = await mount(true, 3080, { adminAllowedCidrs: ['192.168.50.23/32'] }, 'admitted-peer')
    const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const marker = { [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER }
    const paired = await invoke(route, 'POST', '/api/mobile-access/pairing/open', '{}', '127.0.0.1', marker, undefined, owner)
    expect(paired.status).toBe(201)
    const control = await invoke(route, 'GET', '/api/mobile-access/lan/control', '', '192.168.50.9', {}, '192.168.50.23', owner)
    expect(control.status).toBe(200)
  })

  it('rejects missing, non-owner and retired modern Peers even on loopback', async () => {
    const { route } = await mount(false, 3080, {}, 'admitted-peer')
    for (const peer of [undefined,
      { principal: { kind: 'device' }, signal: new AbortController().signal },
      { principal: { kind: 'owner' }, signal: AbortSignal.abort() },
    ]) {
      const result = await invoke(route, 'GET', '/api/mobile-access/lan/control', '', '127.0.0.1', {}, undefined, peer)
      expect(result.status).toBe(401)
    }
  })

  it('keeps the modern owner subject to the Host, Origin, CIDR and loopback reset fences', async () => {
    const { route } = await mount(false, 3080, { adminAllowedCidrs: ['192.168.50.23/32'] }, 'admitted-peer')
    const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const control = '/api/mobile-access/lan/control'
    expect((await invoke(route, 'GET', control, '', 'evil.example', {}, undefined, owner)).status).toBe(403)
    expect((await invoke(route, 'POST', control, '{}', '127.0.0.1', { origin: 'http://evil.example' }, undefined, owner)).status).toBe(403)
    expect((await invoke(route, 'GET', control, '', '192.168.50.9', {}, '192.168.50.24', owner)).status).toBe(403)
    expect((await invoke(route, 'POST', '/api/mobile-access/push/reset', '{"confirm":"reset-web-push"}', '192.168.50.9', undefined, '192.168.50.23', owner)).status).toBe(403)
  })

  it('rejects DNS-rebinding and public Host values on the desktop admin route', async () => {
    const mounted = await mount()
    const rebound = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control', '', 'evil.example')
    expect(rebound.status).toBe(403)
    expect(JSON.parse(rebound.body)).toEqual({ error: 'forbidden' })
    const publicHost = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control', '', '8.8.8.8')
    expect(publicHost.status).toBe(403)
    const cgnat = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control', '', '100.64.1.8')
    expect(cgnat.status).toBe(403)
  })

  it('does not present the loopback fallback as LAN access when managed setup is missing', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-unconfigured-plugin-'))
    temporaryDirectories.push(directory)
    const mounted = await mount(false, 3080, { setupFile: join(directory, 'missing-setup.json') })
    expect(await readFile(join(mounted.directory, 'installation-id'), 'utf8')).toMatch(/^[a-f0-9]{64}\n$/u)

    const status = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    expect(status.status).toBe(200)
    expect(JSON.parse(status.body)).toMatchObject({ configured: false, restartRequired: false, running: false })
    expect(status.body).not.toContain('127.0.0.1:3443')

    const setup = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/setup')
    expect(setup.status).toBe(200)
    expect(JSON.parse(setup.body)).toMatchObject({ configured: false, listenPort: 3443, networks: expect.any(Array) })

    const started = await invoke(mounted.route, 'POST', '/api/mobile-access/lan/control', JSON.stringify({ running: true }))
    expect(started.status).toBe(409)
    expect(JSON.parse(started.body)).toEqual({ error: 'lan_setup_required' })
  })

  it('follows the active WebServer port instead of a managed setup snapshot', async () => {
    const setupFile = await managedSetupFile('http://127.0.0.1:3080')
    const mounted = await mount(false, 43120, { setupFile })
    expect(mounted.upstreamBase).toBe('http://127.0.0.1:43120')
    expect(await readFile(join(mounted.directory, 'installation-id'), 'utf8')).toMatch(/^[a-f0-9]{64}\n$/u)
  })

  it('ignores a legacy setup upstream snapshot when DSH selects another port', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-legacy-plugin-'))
    temporaryDirectories.push(directory)
    const setupFile = join(directory, 'setup.json')
    await writeFile(setupFile, JSON.stringify({ version: 1, upstreamOrigin: 'http://127.0.0.1:3080' }))
    const mounted = await mount(false, 43120, { setupFile })
    expect(mounted.upstreamBase).toBe('http://127.0.0.1:43120')
  })

  it('starts and stops the gateway through the local control route', async () => {
    const mounted = await mount()
    const started = await invoke(mounted.route, 'POST', '/api/mobile-access/control', JSON.stringify({ running: true }))
    expect(started.status).toBe(200)
    expect(JSON.parse(started.body)).toMatchObject({ running: true })
    const stopped = await invoke(mounted.route, 'POST', '/api/mobile-access/control', JSON.stringify({ running: false }))
    expect(stopped.status).toBe(200)
    expect(JSON.parse(stopped.body)).toEqual({ running: false, rebindSupported: false })
  })

  it('advertises and binds the persisted installation identity through the default fixed gateway', async () => {
    const mounted = await mount(true)
    const instanceId = (await readFile(join(mounted.directory, 'installation-id'), 'utf8')).trim()
    expect(instanceId).toMatch(/^[a-f0-9]{64}$/u)
    const status = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    expect(status.status).toBe(200)
    const origin = responseString(JSON.parse(status.body) as Record<string, unknown>, 'origin')
    const port = Number(new URL(origin).port)
    const paired = await nativePairFromRoute(mounted.route, 'lan', port, origin, instanceId)
    expect(paired.installationId).toBe(instanceId)
    await checkNativeCredential(port, origin, responseString(paired, 'deviceToken'), instanceId, responseString(paired, 'deviceId'), responseString(paired, 'installationId'))
    const state = JSON.parse(await readFile(join(mounted.directory, 'devices.json'), 'utf8')) as { version: number; devices: { nativeInstanceId?: string }[] }
    expect(state.version).toBe(2)
    expect(state.devices.map(device => device.nativeInstanceId)).toEqual([instanceId])
  })

  it('keeps exact legacy native wire keys on plugin gateways unless installation identity is explicitly negotiated', async () => {
    const mounted = await mount(true)
    const status = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    const origin = responseString(JSON.parse(status.body) as Record<string, unknown>, 'origin')
    const port = Number(new URL(origin).port)
    const installationId = (await readFile(join(mounted.directory, 'installation-id'), 'utf8')).trim()
    for (const capability of ['', 'unknown-feature', 'installation-id']) {
      const opened = await invoke(mounted.route, 'POST', '/api/mobile-access/lan/pairing/open', '{}')
      expect(opened.status).toBe(201)
      const token = responseString(JSON.parse(opened.body) as Record<string, unknown>, 'token')
      const paired = await nativeGatewayRequest(port, origin, '/mobile-access/auth/native-pair', { token }, undefined, capability)
      expect(paired.status).toBe(201)
      const optionalKeys = capability === 'installation-id' ? ['installationId'] : []
      expect(Object.keys(paired.body).sort()).toEqual(['csrfToken', 'deviceExpiresAt', 'deviceId', 'deviceToken', 'instanceId', 'sessionExpiresAt', 'sessionToken', ...optionalKeys].sort())
      const deviceToken = responseString(paired.body, 'deviceToken')
      const probe = await nativeGatewayRequest(port, origin, '/mobile-access/auth/native-probe', { deviceToken }, undefined, capability)
      expect(probe.status).toBe(200)
      expect(Object.keys(probe.body).sort()).toEqual(['deviceExpiresAt', 'deviceId', 'instanceId', ...optionalKeys].sort())
      const renewed = await nativeGatewayRequest(port, origin, '/mobile-access/auth/native-renew', { deviceToken }, undefined, capability)
      expect(renewed.status).toBe(200)
      expect(Object.keys(renewed.body).sort()).toEqual(['csrfToken', 'deviceId', 'instanceId', 'sessionExpiresAt', 'sessionToken', ...optionalKeys].sort())
      if (capability === 'installation-id') {
        for (const body of [paired.body, probe.body, renewed.body]) expect(body.installationId).toBe(installationId)
      }
    }
    for (const action of ['native-pair', 'native-probe', 'native-renew']) {
      const denied = await nativeGatewayRequest(port, origin, `/mobile-access/auth/${action}`, { token: 'X'.repeat(43), deviceToken: 'X'.repeat(43) })
      expect(denied.status).toBe(401)
      expect(denied.body).toEqual({ error: 'authentication_failed' })
    }
  })

  it('shares the persisted installation identity across independently paired CA-backed LAN and own-Origin entries after restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-plugin-ca-grouping-'))
    temporaryDirectories.push(directory)
    const chain = createTestTlsChain()
    const caCertFile = join(directory, 'ca.pem')
    const certFile = join(directory, 'server.pem')
    const keyFile = join(directory, 'server-key.pem')
    await writeFile(caCertFile, chain.rootCert)
    await writeFile(certFile, chain.leafCert + chain.intermediateCert)
    await writeFile(keyFile, chain.leafKey)
    const caId = new X509Certificate(chain.rootCert).fingerprint256.replaceAll(':', '').toLowerCase()
    // Fixed CA-backed config exercises the real plugin LAN factory without
    // requiring a machine-specific interface or managed-certificate renewal.
    const config: Partial<PluginConfig> = {
      stateFile: join(directory, 'devices.json'), controlFile: join(directory, 'control.json'),
      instanceId: caId, pairingCaFile: caCertFile, tls: { mode: 'provided', certFile, keyFile },
    }
    const mounted = await mount(true, 3080, config)
    const installationId = (await readFile(join(directory, 'installation-id'), 'utf8')).trim()
    expect(installationId).not.toBe(caId)
    const lanStatus = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    const lanOrigin = responseString(JSON.parse(lanStatus.body) as Record<string, unknown>, 'origin')
    const lanPort = Number(new URL(lanOrigin).port)
    const lanPair = await nativePairFromRoute(mounted.route, 'lan', lanPort, lanOrigin, caId, chain.rootCert)
    expect(lanPair.installationId).toBe(installationId)
    const selected = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/provider', '{"provider":"origin"}')
    expect(selected.status).toBe(200)
    const remote = await startOriginOnFreePort(mounted.route)
    expect(remote.started.status).toBe(200)
    const remotePair = await nativePairFromRoute(mounted.route, 'remote', remote.port, remote.form.publicOrigin, caId)
    expect(remotePair.installationId).toBe(installationId)
    const lanToken = responseString(lanPair, 'deviceToken')
    const remoteToken = responseString(remotePair, 'deviceToken')
    expect(lanToken).not.toBe(remoteToken)
    const lanDevice = responseString(lanPair, 'deviceId')
    const remoteDevice = responseString(remotePair, 'deviceId')
    await checkNativeCredential(lanPort, lanOrigin, lanToken, caId, lanDevice, installationId, chain.rootCert)
    await checkNativeCredential(remote.port, remote.form.publicOrigin, remoteToken, caId, remoteDevice, installationId)
    // Shared identity is a hint, not interchangeable LAN/remote authorization.
    const wrongChannel = await nativeGatewayRequest(remote.port, remote.form.publicOrigin, '/mobile-access/auth/native-probe', { deviceToken: lanToken })
    expect(wrongChannel.status).toBe(401)
    expect(wrongChannel.body).toEqual({ error: 'authentication_failed' })
    await mounted.context.fiber.dispose()
    contexts.splice(contexts.indexOf(mounted.context), 1)
    const restarted = await mount(true, 3080, config)
    expect((await readFile(join(directory, 'installation-id'), 'utf8')).trim()).toBe(installationId)
    const nextLanStatus = await invoke(restarted.route, 'GET', '/api/mobile-access/lan/control')
    const nextLanOrigin = responseString(JSON.parse(nextLanStatus.body) as Record<string, unknown>, 'origin')
    const nextRemote = await startOriginOnFreePort(restarted.route)
    expect(nextRemote.started.status).toBe(200)
    await checkNativeCredential(Number(new URL(nextLanOrigin).port), nextLanOrigin, lanToken, caId, lanDevice, installationId, chain.rootCert)
    await checkNativeCredential(nextRemote.port, nextRemote.form.publicOrigin, remoteToken, caId, remoteDevice, installationId)
  })

  it('preserves legacy native credentials beside installation-bound own-Origin pairings after plugin restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-plugin-legacy-identity-'))
    temporaryDirectories.push(directory)
    const stateFile = join(directory, 'devices.json')
    const legacyId = parseGatewayConfig({ stateFile, listenPort: 0, tls: { mode: 'disabled' } }).instanceId
    const token = 'L'.repeat(43)
    const deviceId = 'd'.repeat(32)
    const now = Date.now()
    await mkdir(join(directory, 'remote'), { recursive: true })
    await writeFile(join(directory, 'remote', 'devices.json'), JSON.stringify({ version: 1, devices: [{
      id: deviceId, label: 'Legacy composition phone', tokenDigest: createHash('sha256').update(token).digest('hex'),
      createdAt: now - 1000, lastSeenAt: now - 1000, expiresAt: now + 3_600_000,
    }] }), { mode: 0o600 })
    const mounted = await mount(false, 3080, { stateFile })
    const instanceId = (await readFile(join(directory, 'installation-id'), 'utf8')).trim()
    expect(instanceId).not.toBe(legacyId)
    const selected = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/provider', '{"provider":"origin"}')
    expect(selected.status).toBe(200)
    const first = await startOriginOnFreePort(mounted.route)
    expect(first.configured.status).toBe(200)
    expect(JSON.parse(first.started.body)).toMatchObject({ provider: 'origin', running: true, state: 'ready' })
    await checkNativeCredential(first.port, first.form.publicOrigin, token, legacyId, deviceId, instanceId)
    const paired = await nativePairFromRoute(mounted.route, 'remote', first.port, first.form.publicOrigin, instanceId)
    const freshToken = responseString(paired, 'deviceToken')
    const freshDevice = responseString(paired, 'deviceId')
    await checkNativeCredential(first.port, first.form.publicOrigin, freshToken, instanceId, freshDevice, instanceId)
    const stopped = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/control', '{"running":false}')
    expect(JSON.parse(stopped.body)).toMatchObject({ running: false, state: 'off' })
    await mounted.context.fiber.dispose()
    contexts.splice(contexts.indexOf(mounted.context), 1)
    const restarted = await mount(false, 3080, { stateFile })
    expect((await readFile(join(directory, 'installation-id'), 'utf8')).trim()).toBe(instanceId)
    const second = await startOriginOnFreePort(restarted.route)
    expect(JSON.parse(second.started.body)).toMatchObject({ provider: 'origin', running: true, state: 'ready' })
    await checkNativeCredential(second.port, second.form.publicOrigin, token, legacyId, deviceId, instanceId)
    await checkNativeCredential(second.port, second.form.publicOrigin, freshToken, instanceId, freshDevice, instanceId)
  })

  it('retains the explicit operator identity for fixed and own-Origin native entries', async () => {
    const instanceId = 'a'.repeat(64)
    const mounted = await mount(true, 3080, { instanceId })
    expect((await readFile(join(mounted.directory, 'installation-id'), 'utf8')).trim()).not.toBe(instanceId)
    const status = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    const origin = responseString(JSON.parse(status.body) as Record<string, unknown>, 'origin')
    const paired = await nativePairFromRoute(mounted.route, 'lan', Number(new URL(origin).port), origin, instanceId)
    await checkNativeCredential(Number(new URL(origin).port), origin, responseString(paired, 'deviceToken'), instanceId, responseString(paired, 'deviceId'), responseString(paired, 'installationId'))
    const stopped = await invoke(mounted.route, 'POST', '/api/mobile-access/lan/control', '{"running":false}')
    expect(JSON.parse(stopped.body)).toMatchObject({ running: false })
    const selected = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/provider', '{"provider":"origin"}')
    expect(selected.status).toBe(200)
    const remote = await startOriginOnFreePort(mounted.route)
    expect(JSON.parse(remote.started.body)).toMatchObject({ provider: 'origin', running: true, state: 'ready' })
    const remotePair = await nativePairFromRoute(mounted.route, 'remote', remote.port, remote.form.publicOrigin, instanceId)
    const installationId = (await readFile(join(mounted.directory, 'installation-id'), 'utf8')).trim()
    expect(paired.installationId).toBe(installationId)
    expect(remotePair.installationId).toBe(installationId)
    expect(installationId).not.toBe(instanceId)
    await checkNativeCredential(remote.port, remote.form.publicOrigin, responseString(remotePair, 'deviceToken'), instanceId, responseString(remotePair, 'deviceId'), installationId)
  })

  it('switches remote providers without changing the LAN runtime', async () => {
    const mounted = await mount()
    const selected = await invoke(
      mounted.route,
      'POST',
      '/api/mobile-access/remote/provider',
      JSON.stringify({ provider: 'cpolar' }),
    )
    expect(selected.status).toBe(200)
    expect(JSON.parse(selected.body)).toMatchObject({ provider: 'cpolar', running: false, state: 'off' })
    const lan = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    expect(JSON.parse(lan.body)).toEqual({ running: false, rebindSupported: false })
  })

  it('reports a provider mismatch even when disabling FRP fails, without exposing cleanup details', async () => {
    const { route } = await mount()
    const selected = vi.spyOn(FunnelController.prototype, 'setEnabled').mockRejectedValue(new Error('unexpected activation'))
    const inactive = vi.spyOn(FrpController.prototype, 'setEnabled').mockRejectedValueOnce(new Error('private cleanup detail'))
    const response = await invoke(route, 'POST', '/api/mobile-access/remote/control', '{"provider":"frp","running":true}')
    expect(selected).not.toHaveBeenCalled()
    expect(inactive.mock.calls).toEqual([[false]])
    expect(response.status).toBe(409)
    expect(JSON.parse(response.body)).toEqual({ error: 'remote_provider_changed' })
    expect(JSON.parse((await invoke(route, 'GET', '/api/mobile-access/remote/control')).body)).toMatchObject({ provider: 'tailscale', running: false })
  })

  it('does not classify incidental cleanup errors as provider mismatches', async () => {
    const { route } = await mount()
    const incidental = new Error('remote_provider_changed')
    const inactive = vi.spyOn(FrpController.prototype, 'setEnabled')
    for (const failure of [incidental, new AggregateError([incidental], 'remote provider operation failed')]) {
      inactive.mockClear().mockRejectedValueOnce(failure)
      const response = await invoke(route, 'POST', '/api/mobile-access/remote/control', '{"provider":"tailscale","running":false}')
      expect(inactive.mock.calls).toEqual([[false]])
      expect(inactive.mock.settledResults).toEqual([{ type: 'rejected', value: failure }])
      expect(response.status).toBe(500)
      expect(JSON.parse(response.body)).toEqual({ error: 'internal_error' })
    }
  })

  it('does not create control files for remote providers that were never enabled', async () => {
    const mounted = await mount()
    for (const provider of ['cpolar', 'cloudflared', 'frp', 'origin', 'iroh']) {
      await expect(lstat(join(mounted.directory, 'remote', provider, 'control.json')))
        .rejects.toMatchObject({ code: 'ENOENT' })
    }
  })

  it('saves and enables only the selected cloudflared provider in one queued operation', async () => {
    const mounted = await mount()
    expect((await invoke(mounted.route, 'POST', '/api/mobile-access/remote/provider', JSON.stringify({ provider: 'cloudflared' }))).status).toBe(200)
    expect((await invoke(mounted.route, 'POST', '/api/mobile-access/remote/cloudflared/tunnel', JSON.stringify({ mode: 'quick', connect: 'yes' }))).status).toBe(400)
    const configured = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/cloudflared/tunnel', JSON.stringify({ mode: 'quick', connect: true }))
    expect(configured.status).toBe(200)
    expect(JSON.parse(configured.body)).toMatchObject({ provider: 'cloudflared', running: true, state: 'unavailable', errorCode: 'cloudflared_component_missing' })
    expect((await invoke(mounted.route, 'POST', '/api/mobile-access/remote/control', JSON.stringify({ provider: 'cloudflared', running: false }))).status).toBe(200)
    expect(JSON.parse((await invoke(mounted.route, 'GET', '/api/mobile-access/remote/control')).body)).toMatchObject({ running: false })
  })

  it('cancels a managed probe before the external mode request reaches the provider queue', async () => {
    const mounted = await mount()
    const post = (path: string, body: object) => invoke(mounted.route, 'POST', `/api/mobile-access/remote/${path}`, JSON.stringify(body))
    expect((await post('provider', { provider: 'origin' })).status).toBe(200)
    expect((await post('control', { running: true })).status).toBe(200)
    const status = CaddyComponentManager.prototype.status
    vi.spyOn(CaddyComponentManager.prototype, 'status').mockImplementation(function (this: CaddyComponentManager) {
      return { ...status.call(this), installed: true }
    })
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const enable = CaddyController.prototype.setEnabled
    vi.spyOn(CaddyController.prototype, 'setEnabled').mockImplementation(async function (this: CaddyController, enabled) {
      if (enabled) {
        entered.resolve()
        await release.promise
      }
      return enable.call(this, enabled)
    })
    const cancel = vi.spyOn(CaddyController.prototype, 'cancelPendingStart').mockImplementation(() => release.resolve())
    const switching = post('origin/mode', { mode: 'managed' })
    let external: ReturnType<typeof post> | undefined
    try {
      await entered.promise
      cancel.mockClear()
      expect((await post('origin/mode', { mode: 'invalid' })).status).toBe(400)
      expect(cancel).not.toHaveBeenCalled()
      external = post('origin/mode', { mode: 'external' })
      await vi.waitFor(() => expect(cancel).toHaveBeenCalled())
      expect((await external).status).toBe(200)
      expect(JSON.parse((await post('origin/mode', { mode: 'external' })).body).originMode).toBe('external')
    } finally {
      release.resolve()
      await Promise.all([switching, external])
    }
  })

  it('refuses to open an iroh window when disabling an inactive provider fails', async () => {
    const mounted = await mount()
    expect((await invoke(mounted.route, 'POST', '/api/mobile-access/remote/provider', '{"provider":"iroh"}')).status).toBe(200)
    const begin = vi.spyOn(IrohController.prototype, 'beginPairing').mockRejectedValue(new Error('iroh_not_ready'))
    vi.spyOn(ManagedOriginController.prototype, 'setEnabled').mockRejectedValueOnce(new Error('injected write failure'))
    const response = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/pairing/begin', '{}')
    expect(response.status).toBe(409)
    expect(begin).not.toHaveBeenCalled()
  })

  it('selects iroh and fails closed without a sidecar', async () => {
    // Pin the companion lookup away from the checkout siblings so the
    // absence below holds on machines with a neighbouring companion clone.
    // The download is stubbed at the network edge so the install failure is
    // hermetic: no test may fetch the real pinned release.
    const previousCompanion = process.env.DSH_MOBILE_IROH_COMPANION
    process.env.DSH_MOBILE_IROH_COMPANION = join(tmpdir(), 'dsh-mobile-no-companion-fixture')
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('too short', { status: 200 }))
    let mounted: Awaited<ReturnType<typeof mount>>
    try {
      mounted = await mount()
    const selected = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/provider', JSON.stringify({ provider: 'iroh' }))
    expect(selected.status).toBe(200)
    expect(JSON.parse(selected.body)).toMatchObject({ provider: 'iroh', running: false, state: 'off' })
    const control = await invoke(mounted.route, 'GET', '/api/mobile-access/remote/control')
    expect(JSON.parse(control.body)).toMatchObject({
      providers: { iroh: { bundled: false, running: false, state: 'off', component: { supported: expect.any(Boolean), installed: false } } },
    })
    const refused = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/component/install', '{}')
    expect(refused.status).toBe(400)
    const confirmed = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/component/install', JSON.stringify({ confirm: true }))
    expect(confirmed.status).toBe(409)
    expect(JSON.parse(confirmed.body)).toEqual({ error: 'iroh_download_size_mismatch' })
    expect(fetch).toHaveBeenCalled()
    fetch.mockRejectedValue(new TypeError('fetch failed'))
    const offline = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/component/install', JSON.stringify({ confirm: true }))
    expect(offline.status).toBe(409)
    expect(JSON.parse(offline.body)).toEqual({ error: 'iroh_download_failed' })
    const started = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/control', JSON.stringify({ running: true }))
    expect(started.status).toBe(200)
    expect(JSON.parse(started.body)).toMatchObject({ provider: 'iroh', running: true, state: 'unavailable', errorCode: 'iroh_companion_missing' })
    const refusedPurge = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/component/purge', JSON.stringify({ confirm: true }))
    expect(refusedPurge.status).toBe(409)
    expect(JSON.parse(refusedPurge.body)).toEqual({ error: 'iroh_component_running' })
    const pairing = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/pairing/begin', '{}')
    expect(pairing.status).toBe(409)
    expect(JSON.parse(pairing.body)).toEqual({ error: 'iroh_not_ready' })
    expect((await invoke(mounted.route, 'POST', '/api/mobile-access/remote/control', JSON.stringify({ running: false, provider: 'iroh' }))).status).toBe(200)
    expect((await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/component/purge', '{}')).status).toBe(400)
    const purged = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/component/purge', JSON.stringify({ confirm: true }))
    expect(purged.status).toBe(200)
    expect(JSON.parse(purged.body)).toMatchObject({ running: false, providers: { iroh: { component: { installed: false } } } })
    expect((await invoke(mounted.route, 'POST', '/api/mobile-access/remote/control', JSON.stringify({ running: true, provider: 'cloudflared' }))).status).toBe(409)
    expect((await invoke(mounted.route, 'POST', '/api/mobile-access/remote/cloudflared/tunnel', JSON.stringify({ mode: 'quick', connect: true }))).status).toBe(409)
    expect(JSON.parse((await invoke(mounted.route, 'GET', '/api/mobile-access/remote/control')).body)).toMatchObject({ provider: 'iroh', running: false })
    } finally {
      if (previousCompanion === undefined) delete process.env.DSH_MOBILE_IROH_COMPANION
      else process.env.DSH_MOBILE_IROH_COMPANION = previousCompanion
    }
  })

  it('stores the iroh relay choice and refuses one the pinned sidecar cannot carry', async () => {
    const previousCompanion = process.env.DSH_MOBILE_IROH_COMPANION
    process.env.DSH_MOBILE_IROH_COMPANION = join(tmpdir(), 'dsh-mobile-no-companion-fixture')
    let mounted: Awaited<ReturnType<typeof mount>>
    try {
      mounted = await mount()
      const readConfiguration = async (): Promise<Record<string, unknown>> => {
        const control = await invoke(mounted.route, 'GET', '/api/mobile-access/remote/control')
        const providers = JSON.parse(control.body).providers as Record<string, Record<string, unknown>>
        return providers.iroh?.configuration as Record<string, unknown>
      }
      // The default (n0) choice needs no sidecar support and is always accepted.
      const chosen = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/relay', JSON.stringify({ mode: 'default' }))
      expect(chosen.status).toBe(200)
      expect(await readConfiguration()).toMatchObject({ mode: 'default', urls: [] })
      // The panel sends only the mode for a non-custom choice; the empty list
      // it used to send is the same request and must not be rejected as an
      // invalid relay. The pinned sidecar still cannot carry it.
      const official = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/relay', JSON.stringify({ mode: 'official' }))
      expect(official.status).toBe(409)
      expect(JSON.parse(official.body)).toEqual({ error: 'iroh_relay_sidecar_required' })
      const officialWithEmptyList = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/relay', JSON.stringify({ mode: 'official', urls: [] }))
      expect(officialWithEmptyList.status).toBe(409)
      expect(JSON.parse(officialWithEmptyList.body)).toEqual({ error: 'iroh_relay_sidecar_required' })
      const custom = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/relay', JSON.stringify({ mode: 'custom', urls: ['https://relay.example.com/'] }))
      expect(custom.status).toBe(409)
      expect(JSON.parse(custom.body)).toEqual({ error: 'iroh_relay_sidecar_required' })
      const invalid = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/relay', JSON.stringify({ mode: 'custom', urls: ['http://relay.example.com/'] }))
      expect(invalid.status).toBe(400)
      expect(JSON.parse(invalid.body)).toEqual({ error: 'iroh_relay_invalid' })
      const literal = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/relay', JSON.stringify({ mode: 'custom', urls: ['https://192.0.2.7/'] }))
      expect(literal.status).toBe(400)
      expect(JSON.parse(literal.body)).toEqual({ error: 'iroh_relay_invalid' })
      // A numeric host is an address shorthand, not a relay domain name.
      const numeric = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/relay', JSON.stringify({ mode: 'custom', urls: ['https://2130706433/'] }))
      expect(numeric.status).toBe(400)
      expect(JSON.parse(numeric.body)).toEqual({ error: 'iroh_relay_invalid' })
      // The relay list has to fit the pairing descriptor, so its total size is
      // bounded before it is stored.
      const oversized = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/relay', JSON.stringify({
        mode: 'custom',
        urls: Array.from({ length: 6 }, (_, index) => `https://relay-${index}-${'n'.repeat(60)}.example.com/`),
      }))
      expect(oversized.status).toBe(400)
      expect(JSON.parse(oversized.body)).toEqual({ error: 'iroh_relay_invalid' })
      // A rejected request never changes the stored choice.
      expect(await readConfiguration()).toMatchObject({ mode: 'default', urls: [] })
    } finally {
      if (previousCompanion === undefined) delete process.env.DSH_MOBILE_IROH_COMPANION
      else process.env.DSH_MOBILE_IROH_COMPANION = previousCompanion
    }
  })

  it('refuses destructive strict relay transitions until the operator explicitly confirms re-pairing', async () => {
    vi.spyOn(iroh.IrohComponentManager.prototype, 'status').mockReturnValue({
      supported: true, installed: true, version: '0.1.0-alpha.5', downloadBytes: 0, installedBytes: 0, sourceUrl: '', releasePage: '', storagePath: '',
    })
    const mounted = await mount()
    const post = (value: unknown) => invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/relay', JSON.stringify(value))
    const a = { mode: 'custom', policy: 'relay-only', urls: ['https://a.example.com/'] }
    expect((await post(a)).status).toBe(409)
    expect((await post({ ...a, confirmRePair: true })).status).toBe(200)
    expect((await post({ ...a, urls: [...a.urls, 'https://b.example.com/'] })).status).toBe(200)
    const denied = await post({ ...a, urls: ['https://b.example.com/'] })
    expect(denied.status).toBe(409)
    expect(JSON.parse(denied.body)).toEqual({ error: 'iroh_relay_repair_required' })
    expect((await post({ mode: 'default' })).status).toBe(409)
    expect((await post({ mode: 'default', confirmRePair: true })).status).toBe(200)
  })

  it('stores the official and custom iroh relays once the sidecar understands them', async () => {
    // A sidecar that understands --relay-url can carry the chosen relays.
    const componentStatus = vi.spyOn(iroh.IrohComponentManager.prototype, 'status').mockReturnValue({
      supported: true, installed: true, version: '0.1.0-alpha.3',
      downloadBytes: 0, installedBytes: 0, sourceUrl: '', releasePage: '', storagePath: '',
    })
    try {
      const mounted = await mount()
      const readConfiguration = async (): Promise<Record<string, unknown>> => {
        const control = await invoke(mounted.route, 'GET', '/api/mobile-access/remote/control')
        const providers = JSON.parse(control.body).providers as Record<string, Record<string, unknown>>
        return providers.iroh?.configuration as Record<string, unknown>
      }
      // The panel sends the mode alone for the official relay.
      const official = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/relay', JSON.stringify({ mode: 'official' }))
      expect(official.status).toBe(200)
      expect(await readConfiguration()).toMatchObject({
        mode: 'official', urls: ['https://relay.saya.work/'], relaySupported: true,
      })
      const custom = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/relay', JSON.stringify({
        mode: 'custom', urls: ['https://relay.example.com/', 'https://relay.example.org/'],
      }))
      expect(custom.status).toBe(200)
      expect(await readConfiguration()).toMatchObject({
        mode: 'custom', urls: ['https://relay.example.com/', 'https://relay.example.org/'],
      })
      // An address is still refused even with a capable sidecar.
      const literal = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/relay', JSON.stringify({ mode: 'custom', urls: ['https://192.0.2.7/'] }))
      expect(literal.status).toBe(400)
      expect(JSON.parse(literal.body)).toEqual({ error: 'iroh_relay_invalid' })
      expect(await readConfiguration()).toMatchObject({ mode: 'custom' })
    } finally {
      componentStatus.mockRestore()
    }
  })

  it('restarts a running iroh provider when the relay choice changes', async () => {
    const mounted = await mount()
    // The restart is observed, not performed: the pinned sidecar is absent here.
    const reconnect = vi.spyOn(IrohController.prototype, 'reconnect').mockResolvedValue(undefined as never)
    try {
      const selected = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/provider', JSON.stringify({ provider: 'iroh' }))
      expect(selected.status).toBe(200)
      const enabled = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/control', JSON.stringify({ running: true, provider: 'iroh' }))
      expect(enabled.status).toBe(200)
      const saved = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/relay', JSON.stringify({ mode: 'default' }))
      expect(saved.status).toBe(200)
      // Saving an unchanged relay selection must not interrupt existing devices.
      expect(reconnect).not.toHaveBeenCalled()
    } finally {
      reconnect.mockRestore()
    }
  })

  it('restores the saved relay selection when activating a changed configuration rejects', async () => {
    vi.spyOn(iroh.IrohComponentManager.prototype, 'status').mockReturnValue({
      supported: true, installed: true, version: '0.1.0-alpha.5', downloadBytes: 0, installedBytes: 0, sourceUrl: '', releasePage: '', storagePath: '',
    })
    vi.spyOn(IrohController.prototype, 'status').mockReturnValue({ enabled: true, state: 'ready', relay: { mode: 'default', urls: [] } } as never)
    const reconnect = vi.spyOn(IrohController.prototype, 'reconnect')
      .mockRejectedValueOnce(new Error('iroh_start_failed')).mockResolvedValueOnce(undefined as never)
    const mounted = await mount()
    const response = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/relay', JSON.stringify({ mode: 'official' }))
    expect(response.status).not.toBe(200)
    expect(reconnect).toHaveBeenCalledTimes(2)
    const control = await invoke(mounted.route, 'GET', '/api/mobile-access/remote/control')
    expect(JSON.parse(control.body).providers.iroh.configuration).toMatchObject({ mode: 'default', urls: [] })
  })

  it('reconnects an enabled iroh channel after a component update changes the sidecar version', async () => {
    const mounted = await mount()
    let currentVersion = '0.1.0-alpha.2'
    const statusSpy = vi.spyOn(iroh.IrohComponentManager.prototype, 'status').mockImplementation(() => ({
      supported: true, installed: true, version: currentVersion, targetVersion: '0.1.0-alpha.3',
      updateAvailable: currentVersion !== '0.1.0-alpha.3',
      downloadBytes: 0, installedBytes: 0, sourceUrl: '', releasePage: '', storagePath: '',
    }))
    const installSpy = vi.spyOn(iroh.IrohComponentManager.prototype, 'install').mockImplementation(async () => {
      currentVersion = '0.1.0-alpha.3'
      return {
        supported: true, installed: true, version: currentVersion, targetVersion: '0.1.0-alpha.3',
        updateAvailable: false,
        downloadBytes: 0, installedBytes: 0, sourceUrl: '', releasePage: '', storagePath: '',
      }
    })
    const reconnect = vi.spyOn(IrohController.prototype, 'reconnect').mockResolvedValue(undefined as never)
    try {
      expect((await invoke(mounted.route, 'POST', '/api/mobile-access/remote/provider', JSON.stringify({ provider: 'iroh' }))).status).toBe(200)
      expect((await invoke(mounted.route, 'POST', '/api/mobile-access/remote/control', JSON.stringify({ running: true, provider: 'iroh' }))).status).toBe(200)
      const updated = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/component/install', JSON.stringify({ confirm: true }))
      expect(updated.status).toBe(200)
      expect(installSpy).toHaveBeenCalledTimes(1)
      expect(reconnect).toHaveBeenCalledTimes(1)
    } finally {
      statusSpy.mockRestore()
      installSpy.mockRestore()
      reconnect.mockRestore()
    }
  })

  it('still returns 200 after a component update when reconnecting the running iroh channel throws', async () => {
    const mounted = await mount()
    let currentVersion = '0.1.0-alpha.2'
    const statusSpy = vi.spyOn(iroh.IrohComponentManager.prototype, 'status').mockImplementation(() => ({
      supported: true, installed: true, version: currentVersion, targetVersion: '0.1.0-alpha.3',
      updateAvailable: currentVersion !== '0.1.0-alpha.3',
      downloadBytes: 0, installedBytes: 0, sourceUrl: '', releasePage: '', storagePath: '',
    }))
    const installSpy = vi.spyOn(iroh.IrohComponentManager.prototype, 'install').mockImplementation(async () => {
      currentVersion = '0.1.0-alpha.3'
      return {
        supported: true, installed: true, version: currentVersion, targetVersion: '0.1.0-alpha.3',
        updateAvailable: false,
        downloadBytes: 0, installedBytes: 0, sourceUrl: '', releasePage: '', storagePath: '',
      }
    })
    const reconnect = vi.spyOn(IrohController.prototype, 'reconnect').mockRejectedValue(new Error('iroh controller is unavailable'))
    try {
      expect((await invoke(mounted.route, 'POST', '/api/mobile-access/remote/provider', JSON.stringify({ provider: 'iroh' }))).status).toBe(200)
      expect((await invoke(mounted.route, 'POST', '/api/mobile-access/remote/control', JSON.stringify({ running: true, provider: 'iroh' }))).status).toBe(200)
      const updated = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/component/install', JSON.stringify({ confirm: true }))
      expect(updated.status).toBe(200)
      expect(JSON.parse(updated.body).providers.iroh.component.version).toBe('0.1.0-alpha.3')
      expect(reconnect).toHaveBeenCalledTimes(1)
    } finally {
      statusSpy.mockRestore()
      installSpy.mockRestore()
      reconnect.mockRestore()
    }
  })

  it('keeps the plugin usable when relay.json is corrupt while failing iroh closed until repaired', async () => {
    const componentStatus = vi.spyOn(iroh.IrohComponentManager.prototype, 'status').mockReturnValue({
      supported: true, installed: true, version: '0.1.0-alpha.5',
      downloadBytes: 0, installedBytes: 0, sourceUrl: '', releasePage: '', storagePath: '',
    })
    const ensureAvailable = vi.spyOn(iroh.IrohComponentManager.prototype, 'ensureAvailable').mockResolvedValue({
      supported: true, installed: true, version: '0.1.0-alpha.5',
      downloadBytes: 0, installedBytes: 0, sourceUrl: '', releasePage: '', storagePath: process.execPath,
    })
    const reconnect = vi.spyOn(IrohController.prototype, 'reconnect').mockResolvedValue(undefined as never)
    try {
      const mounted = await mount(
        false, 3080, {}, () => 401, [], false, false, false, false, true,
        undefined, undefined, undefined, undefined, undefined, undefined,
        async directory => {
          const relayDir = join(directory, 'remote', 'iroh')
          await mkdir(relayDir, { recursive: true })
          await writeFile(join(relayDir, 'relay.json'), '{"version":1,"mode":"custom","urls":["http://bad/"]}')
        },
      )
      const control = await invoke(mounted.route, 'GET', '/api/mobile-access/remote/control')
      expect(control.status).toBe(200)
      const initialProviders = JSON.parse(control.body).providers as Record<string, Record<string, unknown>>
      expect(initialProviders.iroh?.configuration).toMatchObject({ invalid: true })
      expect((await invoke(mounted.route, 'POST', '/api/mobile-access/remote/provider', JSON.stringify({ provider: 'iroh' }))).status).toBe(200)
      const failedEnable = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/control', JSON.stringify({ running: true, provider: 'iroh' }))
      expect(failedEnable.status).toBe(200)
      const failedBody = JSON.parse(failedEnable.body) as Record<string, unknown>
      const failedProviders = failedBody.providers as Record<string, Record<string, unknown>>
      expect(failedBody).toMatchObject({ state: 'error', errorCode: 'iroh_relay_invalid' })
      expect(failedProviders.iroh).toMatchObject({ state: 'error' })
      expect(failedProviders.iroh?.relay).toBeUndefined()
      // Repairing through the authenticated local admin route restores normal relay settings.
      const repaired = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/relay', JSON.stringify({
        mode: 'custom', policy: 'custom-only', urls: ['https://relay.example.com/'],
      }))
      expect(repaired.status).toBe(200)
      expect(reconnect).toHaveBeenCalledTimes(1)
      const after = await invoke(mounted.route, 'GET', '/api/mobile-access/remote/control')
      const providers = JSON.parse(after.body).providers as Record<string, Record<string, unknown>>
      const afterConfig = providers.iroh?.configuration as Record<string, unknown>
      expect(afterConfig).toMatchObject({
        mode: 'custom', policy: 'custom-only', urls: ['https://relay.example.com/'],
      })
      expect(afterConfig.invalid).toBeUndefined()
    } finally {
      reconnect.mockRestore()
      ensureAvailable.mockRestore()
      componentStatus.mockRestore()
    }
  })

  it('keeps the stored iroh relay choice when the state file cannot be written', async () => {
    const componentStatus = vi.spyOn(iroh.IrohComponentManager.prototype, 'status').mockReturnValue({
      supported: true, installed: true, version: '0.1.0-alpha.3',
      downloadBytes: 0, installedBytes: 0, sourceUrl: '', releasePage: '', storagePath: '',
    })
    try {
      const mounted = await mount()
      const first = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/relay', JSON.stringify({ mode: 'official' }))
      expect(first.status).toBe(200)
      // A directory in place of the state file: the store refuses to write
      // over anything that is not a regular file.
      const stateFile = join(mounted.directory, 'remote', 'iroh', 'relay.json')
      await rm(stateFile, { force: true })
      await mkdir(stateFile, { recursive: true })
      const failed = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/relay', JSON.stringify({ mode: 'custom', urls: ['https://relay.example.com/'] }))
      expect(failed.status).toBe(500)
      // The choice that could not be written never replaces the stored one.
      const control = await invoke(mounted.route, 'GET', '/api/mobile-access/remote/control')
      const providers = JSON.parse(control.body).providers as Record<string, Record<string, unknown>>
      expect(providers.iroh?.configuration).toMatchObject({ mode: 'official', urls: ['https://relay.saya.work/'] })
    } finally {
      componentStatus.mockRestore()
    }
  })

  it('wires iroh device listing, forget validation, and reset cleanup of paired.json', async () => {
    const peerId = 'd'.repeat(64)
    const sample = [{ id: peerId, name: 'Phone', paired_at: '2026-01-01T00:00:00Z', online: true }]
    const listSpy = vi.spyOn(IrohController.prototype, 'listDevices').mockResolvedValue(sample)
    const forgetSpy = vi.spyOn(IrohController.prototype, 'forgetDevice').mockResolvedValue([])
    try {
      const mounted = await mount()
      expect((await invoke(mounted.route, 'POST', '/api/mobile-access/remote/provider', JSON.stringify({ provider: 'iroh' }))).status).toBe(200)
      const listed = await invoke(mounted.route, 'GET', '/api/mobile-access/remote/iroh/devices')
      expect(listed.status).toBe(200)
      expect(JSON.parse(listed.body)).toEqual({ devices: sample })
      expect(listSpy).toHaveBeenCalledTimes(1)

      const invalid = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/devices/forget', JSON.stringify({ id: 'bad' }))
      expect(invalid.status).toBe(400)
      expect(JSON.parse(invalid.body)).toEqual({ error: 'bad_request' })
      expect(forgetSpy).not.toHaveBeenCalled()

      const forgotten = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/iroh/devices/forget', JSON.stringify({ id: peerId }))
      expect(forgotten.status).toBe(200)
      expect(JSON.parse(forgotten.body)).toEqual({ devices: [] })
      expect(forgetSpy).toHaveBeenCalledWith(peerId)

      const sidecarDir = join(mounted.directory, 'remote', 'iroh', 'sidecar')
      await mkdir(sidecarDir, { recursive: true })
      await writeFile(join(sidecarDir, 'paired.json'), '[]')
      await writeFile(join(sidecarDir, 'identity.key'), 'keep-identity')
      const reset = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/reset', JSON.stringify({ confirm: true }))
      expect(reset.status).toBe(200)
      await expect(readFile(join(sidecarDir, 'paired.json'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(join(sidecarDir, 'identity.key'), 'utf8')).toBe('keep-identity')
    } finally {
      listSpy.mockRestore()
      forgetSpy.mockRestore()
    }
  })

  it.each([
    { kind: 'enabled', contents: '{"version":1,"enabled":true}' },
    { kind: 'malformed', contents: 'invalid JSON' },
    { kind: 'oversized', contents: 'x'.repeat(4097) },
  ])('disables an existing $kind nonselected provider before initialization', async ({ contents }) => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-stale-remote-'))
    temporaryDirectories.push(directory)
    const file = join(directory, 'remote', 'cpolar', 'control.json')
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, contents)
    const mounted = await mount(false, 3080, { stateFile: join(directory, 'devices.json') })
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 1, enabled: false })
    const status = await invoke(mounted.route, 'GET', '/api/mobile-access/remote/control')
    expect(JSON.parse(status.body)).toMatchObject({ provider: 'tailscale', providers: { cpolar: { running: false, state: 'off' } } })
  })

  it('runs and purges the origin independently of LAN while keeping shared remote pairings', async () => {
    // Capture each listener the plugin starts, keyed by port, before anything tears it down.
    const listeners = new Map<number, CapturedListener>()
    const start = MobileAccessGateway.prototype.start
    vi.spyOn(MobileAccessGateway.prototype, 'start').mockImplementation(async function (this: MobileAccessGateway) {
      await start.call(this)
      listeners.set(this.address().port, captureGatewayListener(this))
    })
    const mounted = await mount(true)
    const lanBefore = JSON.parse((await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')).body)
    const selected = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/provider', JSON.stringify({ provider: 'origin' }))
    expect(JSON.parse(selected.body)).toMatchObject({ provider: 'origin', running: false, state: 'off' })
    const { port, form, configured, started } = await startOriginOnFreePort(mounted.route)
    expect(configured.status).toBe(200)
    const metadata = JSON.parse(configured.body).providers.origin.configuration as { storagePath: string }
    expect(JSON.parse(configured.body)).toMatchObject({ providers: { origin: { configuration: {
      configured: true, publicOrigin: form.publicOrigin, listenHost: '127.0.0.1', listenPort: port,
      allowedCidrs: ['127.0.0.0/8'], backendOrigin: 'http://127.0.0.1:' + String(port),
    } } } })
    expect(JSON.parse(started.body)).toMatchObject({ provider: 'origin', running: true, state: 'ready', origin: form.publicOrigin,
      backendOrigin: 'http://127.0.0.1:' + String(port) })
    const pairing = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/pairing/open', '{}')
    expect(pairing.status).toBe(201)
    const opened = JSON.parse(pairing.body) as { token: string; appKey: string; pairUrl: string; appPairUrl: string }
    expect(opened.pairUrl).toMatch(/^https:\/\/phone\.example\.com:8815\/mobile-access\/pair#/u)
    expect(opened.appKey).toMatch(/^dsh1\.[a-f0-9]{64}\.[A-Za-z0-9_-]{43}$/u)
    expect(opened.pairUrl).toContain('#instance=')
    expect(opened.appPairUrl).toBe(opened.pairUrl)
    expect(await pairOriginBackend(port, opened.token)).toBe(201)
    const originListener = listeners.get(port)
    if (originListener === undefined) throw new Error('Origin listener was not captured before the purge')
    expect(originListener.original.listening).toBe(true)
    const devices = JSON.parse((await invoke(mounted.route, 'GET', '/api/mobile-access/remote/devices')).body).devices
    expect(devices).toHaveLength(1)
    const deviceFile = join(metadata.storagePath, '..', '..', 'devices.json')
    const persistedDevices = JSON.parse(await readFile(deviceFile, 'utf8'))
    const refused = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/origin/purge', '{}')
    expect(refused.status).toBe(400)
    const purged = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/origin/purge', JSON.stringify({ confirm: true }))
    expect(JSON.parse(purged.body)).toMatchObject({ running: false, state: 'off', providers: { origin: { configuration: { configured: false } } } })
    expect(JSON.parse(await readFile(deviceFile, 'utf8'))).toEqual(persistedDevices)
    await expect(readFile(join(metadata.storagePath, 'settings.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    // The purge stopped this exact origin listener: its own close event fired. Whether the released
    // number still refuses connections is availability of the number, not release — another
    // loopback socket can take it and answer with a reset instead.
    await assertListenerStopped(originListener)
    // Stopping the captured socket is not the whole claim: a listener started again on the same port
    // during the purge would have replaced this entry and still be serving.
    expect(listeners.get(port)).toBe(originListener)
    const lanAfter = JSON.parse((await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')).body)
    expect(lanAfter).toEqual(lanBefore)
    await invoke(mounted.route, 'POST', '/api/mobile-access/remote/origin/configure', JSON.stringify(form))
    await invoke(mounted.route, 'POST', '/api/mobile-access/remote/control', JSON.stringify({ running: true }))
    const restored = JSON.parse((await invoke(mounted.route, 'GET', '/api/mobile-access/remote/devices')).body).devices
    expect(restored).toHaveLength(1)
  })

  it('reports a real port collision without disturbing the existing LAN listener', async () => {
    const mounted = await mount(true)
    const lanBefore = JSON.parse((await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')).body)
    await invoke(mounted.route, 'POST', '/api/mobile-access/remote/provider', JSON.stringify({ provider: 'origin' }))
    const occupiedPort = Number(new URL(lanBefore.origin as string).port)
    expect(occupiedPort).toBeGreaterThan(0)
    const configured = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/origin/configure', JSON.stringify({
      publicOrigin: 'https://phone.example.com:8815', listenPort: occupiedPort,
    }))
    expect(configured.status).toBe(200)
    const started = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/control', JSON.stringify({ running: true }))
    expect(JSON.parse(started.body)).toMatchObject({ running: true, state: 'error', errorCode: 'origin_listen_port_in_use' })
    const stopped = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/control', JSON.stringify({ running: false }))
    expect(JSON.parse(stopped.body)).toMatchObject({ running: false, state: 'off' })
    expect(JSON.parse((await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')).body)).toEqual(lanBefore)
  })

  it.each([
    [{ publicOrigin: 'http://phone.example.com' }, 'origin_public_origin_invalid'],
    [{ listenHost: '0.0.0.0' }, 'origin_listen_host_invalid'],
    [{ listenHost: '8.8.8.8' }, 'origin_listen_host_invalid'],
    [{ listenPort: 0 }, 'origin_listen_port_invalid'],
    [{ listenPort: 3443 }, 'origin_listen_port_reserved'],
    [{ allowedCidrs: ['0.0.0.0/0'] }, 'origin_allowed_cidrs_invalid'],
    [{ listenHost: '192.168.10.20' }, 'origin_allowed_cidrs_invalid'],
  ])('rejects unsafe origin settings at the local API: %j', async (override, error) => {
    const mounted = await mount()
    const result = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/origin/configure', JSON.stringify({
      publicOrigin: 'https://phone.example.com:8815', ...override,
    }))
    expect(result.status).toBe(400)
    expect(JSON.parse(result.body)).toEqual({ error })
  })

  it('stores restricted FRP settings without returning the token', async () => {
    const mounted = await mount()
    const selected = await invoke(
      mounted.route,
      'POST',
      '/api/mobile-access/remote/provider',
      JSON.stringify({ provider: 'frp' }),
    )
    expect(selected.status).toBe(200)
    const token = '0123456789abcdef0123456789abcdef'
    const configured = await invoke(
      mounted.route,
      'POST',
      '/api/mobile-access/remote/frp/configure',
      JSON.stringify({
        serverAddress: 'frp.example.com',
        serverPort: 7000,
        token,
        publicOrigin: 'https://dsh.example.com',
      }),
    )
    expect(configured.status).toBe(200)
    expect(configured.body).not.toContain(token)
    expect(JSON.parse(configured.body)).toMatchObject({
      provider: 'frp',
      providers: {
        frp: {
          configuration: {
            configured: true,
            serverAddress: 'frp.example.com',
            serverPort: 7000,
            publicOrigin: 'https://dsh.example.com',
          },
        },
      },
    })
  })

  it('keeps distinct FRP proxy names when fixed setups provide the same gateway identity', async () => {
    const instanceId = 'a'.repeat(64)
    const first = await mount(false, 3080, { instanceId })
    const second = await mount(false, 3080, { instanceId })
    const firstName = await frpProxyNameFromRoute(first.route)
    const secondName = await frpProxyNameFromRoute(second.route)
    expect(firstName).toMatch(/^dsh-mobile-[a-f0-9]{12}$/u)
    expect(secondName).not.toBe(firstName)
    expect(await readFile(join(first.directory, 'installation-id'), 'utf8')).toMatch(/^[a-f0-9]{64}\n$/u)
    expect(await readFile(join(second.directory, 'installation-id'), 'utf8')).toMatch(/^[a-f0-9]{64}\n$/u)

    const purged = await invoke(first.route, 'POST', '/api/mobile-access/remote/frp/component/purge', '{"confirm":true}')
    expect(purged.status).toBe(200)
    expect(await frpProxyNameFromRoute(first.route)).toBe(firstName)
    expect(await readFile(join(first.directory, 'installation-id'), 'utf8')).toMatch(/^[a-f0-9]{64}\n$/u)
  })

  it('rewrites a stale managed upstream snapshot to the active DSH port', async () => {
    const setupFile = await managedSetupFile('http://127.0.0.1:11111')
    await mount(false, 57_725, { setupFile })
    const rewritten = JSON.parse(await readFile(setupFile, 'utf8')) as { upstreamOrigin: string; listenPort: number }
    expect(rewritten.upstreamOrigin).toBe('http://127.0.0.1:57725')
    expect(rewritten.listenPort).toBe(3443)
  })

  it('keeps the FRP proxy name when an unconfigured setup becomes managed after restart', async () => {
    const setupDirectory = await mkdtemp(join(tmpdir(), 'dsh-mobile-frp-setup-'))
    temporaryDirectories.push(setupDirectory)
    const setupFile = join(setupDirectory, 'setup.json')
    const before = await mount(false, 3080, { setupFile })
    const proxyName = await frpProxyNameFromRoute(before.route)
    const marker = await readFile(join(before.directory, 'installation-id'), 'utf8')

    await before.context.fiber.dispose()
    contexts.splice(contexts.indexOf(before.context), 1)
    const managed = await managedSetupFile('http://127.0.0.1:3080')
    await writeFile(setupFile, await readFile(managed, 'utf8'))
    const after = await mount(false, 3080, { setupFile, stateFile: join(before.directory, 'devices.json') })
    expect(await frpProxyNameFromRoute(after.route)).toBe(proxyName)
    expect(await readFile(join(before.directory, 'installation-id'), 'utf8')).toBe(marker)
  })

  it('registers a /mobile command that steers the agent with the customization guide', async () => {
    const mounted = await mount()
    expect(mounted.command).toMatchObject({
      name: 'mobile',
      description: '定制手机界面或添加电脑能力',
      input: { hint: expect.any(String) },
    })
    const steered: { text: string; source: unknown }[] = []
    const agent = {
      steer: (message: { content: readonly { readonly text?: string }[]; source: unknown }) => {
        steered.push({ text: message.content[0]?.text ?? '', source: message.source })
      },
      whenIdle: async (): Promise<void> => undefined,
    }
    const invoke = (rawInput: string) => mounted.command.handler({
      agent,
      commandId: 'id' as never,
      signal: new AbortController().signal,
      rawInput,
    } as never)
    const empty = await invoke('  ')
    expect(empty).toMatchObject({ kind: 'error' })
    expect(steered).toEqual([])
    const result = await invoke(' 把手机端改成深色主题')
    expect(result).toMatchObject({ kind: 'success' })
    expect(steered.length).toBe(1)
    const [steeredMessage] = steered
    expect(steeredMessage).toBeDefined()
    expect(steeredMessage!.text).toContain('mobile-access')
    expect(steeredMessage!.text).toContain('把手机端改成深色主题')
    // The guide rides as a plugin-source context injection, not a user bubble.
    expect(steeredMessage!.source).toMatchObject({
      kind: 'plugin:dsh-mobile',
      form: 'notice',
      summary: '/mobile 把手机端改成深色主题',
    })
  })
})



describe('remote factory live task progress', () => {
  async function fixture() {
    let create: FunnelControllerOptions['createGateway'] | undefined
    let tracker: TaskProgressTracker | undefined
    const initialize = FunnelController.prototype.initialize
    const snapshot = TaskProgressTracker.prototype.snapshot
    vi.spyOn(FunnelController.prototype, 'initialize').mockImplementation(function (this: FunnelController, initialState) {
      create = (Reflect.get(this, 'options') as FunnelControllerOptions).createGateway
      return initialize.call(this, initialState)
    })
    vi.spyOn(TaskProgressTracker.prototype, 'snapshot').mockImplementation(function (this: TaskProgressTracker) {
      tracker = this
      return snapshot.call(this)
    })
    const mounted = await mount()
    if (create === undefined || tracker === undefined) throw new Error('Plugin did not compose remote progress tracking')
    return { create, tracker, mounted }
  }

  function latest(gateway: MobileAccessGateway): TaskProgressSnapshot | undefined {
    return Reflect.get(gateway, 'latestTaskProgress') as TaskProgressSnapshot | undefined
  }

  it('subscribes before gateway start, updates without controller publication, and detaches on close', async () => {
    const { create, tracker } = await fixture()
    let candidate: MobileAccessGateway | undefined
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(MobileAccessGateway.prototype, 'start').mockImplementation(function (this: MobileAccessGateway) {
      candidate = this
      return held
    })
    const opening = create('https://progress-fixture.example.com')
    try {
      await vi.waitFor(() => expect(candidate).toBeDefined())
      const gateway = candidate!
      expect(latest(gateway)).toMatchObject({ version: 1, tasks: [] })
      const progress = vi.spyOn(gateway, 'broadcastTaskProgress')
      const completion = vi.spyOn(gateway, 'broadcastTaskEvent')
      tracker.observe({ id: 'live-root' }, { type: 'turn/start', data: { turn: 1 } })
      await vi.waitFor(() => expect(latest(gateway)?.tasks).toMatchObject([{ sessionId: 'live-root', state: 'running' }]), { timeout: 2_000 })
      expect(progress).toHaveBeenCalledTimes(1)
      expect(completion).not.toHaveBeenCalled()
      release()
      expect(await opening).toBe(gateway)
      await gateway.close()
      progress.mockClear()
      const emitted = vi.spyOn(TaskEventHub.prototype, 'broadcastProgress')
      tracker.observe({ id: 'live-root' }, { type: 'tool/call', data: { turn: 1, step: 1, name: 'ask_user' } })
      await vi.waitFor(() => expect(emitted).toHaveBeenCalled(), { timeout: 2_000 })
      expect(progress).not.toHaveBeenCalled()
    } finally {
      release()
      await (await opening).close()
    }
  })

  it('removes the progress subscription when gateway start fails', async () => {
    const { create, tracker } = await fixture()
    let candidate: MobileAccessGateway | undefined
    vi.spyOn(MobileAccessGateway.prototype, 'start').mockImplementation(function (this: MobileAccessGateway) {
      candidate = this
      return Promise.reject(new Error('fixture-start-failed'))
    })
    await expect(create('https://progress-fixture.example.com')).rejects.toThrow('fixture-start-failed')
    expect(candidate).toBeDefined()
    const progress = vi.spyOn(candidate!, 'broadcastTaskProgress')
    const emitted = vi.spyOn(TaskEventHub.prototype, 'broadcastProgress')
    tracker.observe({ id: 'after-failure' }, { type: 'turn/start', data: { turn: 1 } })
    await vi.waitFor(() => expect(emitted).toHaveBeenCalled(), { timeout: 2_000 })
    expect(progress).not.toHaveBeenCalled()
  })

  it('freshly seeds a replacement gateway after settled tasks expire from the tracker', async () => {
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const { create, tracker } = await fixture()
    const emitted = vi.spyOn(TaskEventHub.prototype, 'broadcastProgress')
    tracker.observe({ id: 'settled-root' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await vi.waitFor(() => expect(emitted).toHaveBeenCalledWith(expect.objectContaining({ tasks: [expect.objectContaining({ state: 'completed' })] })), { timeout: 2_000 })
    now += TASK_PROGRESS_RETENTION_MS + 1
    vi.spyOn(MobileAccessGateway.prototype, 'start').mockResolvedValue()
    const gateway = await create('https://progress-fixture.example.com')
    try {
      expect(latest(gateway)).toEqual({ version: 1, generatedAt: now, tasks: [] })
    } finally {
      await gateway.close()
    }
  })
})

describe('local worker recovery control routes', () => {
  it('uses authenticated exact-origin admin routes and recovers an unchanged stopped worker', async () => {
    const mounted = await mount(false, 3080, { hostExecution: { mode: 'worker', extensions: ['recoverable'], maxWorkers: 2 } })
    const extensionRoot = join(mounted.directory, 'extensions')
    const directory = join(extensionRoot, 'recoverable'); await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'extension.json'), JSON.stringify({ schemaVersion: 1, id: 'recoverable', name: 'Recoverable', version: '1' }))
    await writeFile(join(directory, 'host.mjs'), 'export default api => { api.action("probe", {run: () => ({ok:true})}) }')
    await mounted.context.mobileAccess.startLocal(extensionRoot, mounted.context, { hostExecution: { mode: 'worker', extensions: ['recoverable'], maxWorkers: 2, workerModule: await buildExtensionWorkerEntry() } })
    const active = mounted.context.mobileAccess.extension('recoverable') as { readonly worker: {terminate(reason: string): Promise<void>} }
    const running = await invoke(mounted.route, 'GET', '/api/mobile-access/extensions/hosts')
    expect(running.status).toBe(200)
    expect(JSON.parse(running.body)).toMatchObject({hosts:[{id:'recoverable', mode:'worker', state:'ready'}], limits:{workers:1,maxWorkers:2}})
    expect(parseUnavailableExtensionHosts(JSON.parse(running.body))).toEqual([])
    expect(running.body).not.toContain(directory)
    const ready = await invoke(mounted.route, 'POST', '/api/mobile-access/extensions/recover', JSON.stringify({id:'recoverable',confirm:true}))
    expect(ready.status).toBe(409)
    expect(JSON.parse(ready.body)).toEqual({error:'extension_host_running'})
    await active.worker.terminate('test-offline')
    const stopped = await invoke(mounted.route, 'GET', '/api/mobile-access/extensions/hosts')
    expect(parseUnavailableExtensionHosts(JSON.parse(stopped.body))).toEqual([{ id: 'recoverable', name: 'Recoverable', generation: expect.stringMatching(/^[a-f\d]{64}$/u) }])
    const blocked = await invoke(mounted.route, 'POST', '/api/mobile-access/extensions/recover', JSON.stringify({id:'recoverable',confirm:true}), '127.0.0.1', {origin:'https://evil.example','sec-fetch-site':'cross-site'})
    expect(blocked.status).toBe(403)
    expect(mounted.context.mobileAccess.hostStatus().hosts[0]?.state).toBe('unavailable')
    const noConfirmation = await invoke(mounted.route, 'POST', '/api/mobile-access/extensions/recover', JSON.stringify({id:'recoverable'}))
    expect(noConfirmation.status).toBe(400)
    const recovered = await invoke(mounted.route, 'POST', '/api/mobile-access/extensions/recover', JSON.stringify({id:'recoverable',confirm:true}))
    expect(recovered.status).toBe(200)
    expect(JSON.parse(recovered.body)).toMatchObject({hosts:[{id:'recoverable',state:'ready'}]})
    expect(parseUnavailableExtensionHosts(JSON.parse(recovered.body))).toEqual([])
  })
})

describe('attach-mode control routes', () => {
  it('previews the attach runbook over loopback without installing anything', async () => {
    const mounted = await mount()
    const planRequest = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/frp/attach-plan', JSON.stringify({
      serverAddress: '1.2.3.4',
      serverPort: 7000,
      token: '0123456789abcdef0123456789abcdef',
      publicOrigin: 'https://1.2.3.4',
      mode: 'attach',
      entryTls: 'self-signed',
      publicPort: 33_080,
    }))
    expect(planRequest.status).toBe(200)
    const parsed = JSON.parse(planRequest.body) as { frpAttachPlan: Record<string, unknown>; frpAttachTemplate: string }
    expect(parsed.frpAttachPlan).toMatchObject({ mode: 'attach', entryTls: 'self-signed', publicPort: 33_080 })
    expect(parsed.frpAttachPlan.vps as unknown[]).toHaveLength(3)
    expect(parsed.frpAttachTemplate).toContain('type = "tcp"')
    expect(parsed.frpAttachTemplate).toContain('remotePort = 33080')
    expect(parsed.frpAttachTemplate).toContain('ufw allow 33080/tcp')
    // A preview must not persist anything.
    const status = await invoke(mounted.route, 'GET', '/api/mobile-access/remote/control')
    expect(status.body).not.toContain('0123456789abcdef0123456789abcdef')
  })

  it('reports the documented error codes for attach-mode misconfiguration', async () => {
    const mounted = await mount()
    const missingVhost = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/frp/configure', JSON.stringify({
      serverAddress: '1.2.3.4',
      serverPort: 7000,
      token: '0123456789abcdef0123456789abcdef',
      publicOrigin: 'https://1.2.3.4',
      mode: 'attach',
    }))
    expect(missingVhost.status).toBe(409)
    expect(missingVhost.body).toContain('frp_attach_mode_requires_vhost_port')
    const badEntryTls = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/frp/configure', JSON.stringify({
      serverAddress: '1.2.3.4',
      serverPort: 7000,
      token: '0123456789abcdef0123456789abcdef',
      publicOrigin: 'https://1.2.3.4',
      mode: 'deploy',
      entryTls: 'self-signed',
    }))
    expect(badEntryTls.status).toBe(409)
    expect(badEntryTls.body).toContain('frp_entry_tls_invalid')
  })

  it('exposes the self-signed certificate state and reachability on demand', async () => {
    const probe = vi.spyOn(network, 'probeTcpReachable').mockResolvedValue(false)
    const mounted = await mount()
    const configured = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/frp/configure', JSON.stringify({
      serverAddress: '127.0.0.1',
      serverPort: 1,
      token: '0123456789abcdef0123456789abcdef',
      publicOrigin: 'https://8.8.8.8',
      mode: 'attach',
      entryTls: 'self-signed',
      publicPort: 33_080,
    }))
    expect(configured.status).toBe(200)
    expect(configured.body).not.toContain('0123456789abcdef0123456789abcdef')
    const check = await invoke(mounted.route, 'GET', '/api/mobile-access/remote/frp/self-check')
    expect(check.status).toBe(200)
    const parsed = JSON.parse(check.body) as { frpSelfCheck: Record<string, unknown> }
    expect(parsed.frpSelfCheck).toMatchObject({
      mode: 'attach',
      entryTls: 'self-signed',
      publicPort: 33_080,
      // Nothing is listening and the certificate does not exist until the channel
      // starts: both facts are reported instead of throwing.
      frpsReachable: false,
      entryReachable: false,
      inbound: { listenHost: '127.0.0.1', allowedCidrs: ['127.0.0.0/8'] },
    })
    expect((parsed.frpSelfCheck.certificate as Record<string, unknown>).state).toBe('unknown')
    expect(probe).toHaveBeenCalledWith('127.0.0.1', 1)
    expect(probe).toHaveBeenCalledWith('8.8.8.8', 33_080)
    // Never leak the token, key material, or private paths through the self-check.
    expect(check.body).not.toContain('0123456789abcdef0123456789abcdef')
    expect(check.body).not.toContain('ca-key.pem')
  })

  it('checks the public-certificate HTTPS entry instead of the self-signed port', async () => {
    const probe = vi.spyOn(network, 'probeTcpReachable').mockImplementation(async (host, port) => host === '8.8.8.8' && port === 443)
    const mounted = await mount()
    const configured = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/frp/configure', JSON.stringify({
      serverAddress: '127.0.0.1', serverPort: 1, token: '0123456789abcdef0123456789abcdef',
      publicOrigin: 'https://8.8.8.8', mode: 'attach', entryTls: 'public-ip-cert', vhostHttpPort: 7080,
    }))
    expect(configured.status).toBe(200)
    const check = await invoke(mounted.route, 'GET', '/api/mobile-access/remote/frp/self-check')
    expect(check.status).toBe(200)
    expect(JSON.parse(check.body).frpSelfCheck).toMatchObject({ frpsReachable: false, entryReachable: true })
    expect(probe).toHaveBeenCalledWith('8.8.8.8', 443)
    expect(probe).not.toHaveBeenCalledWith('127.0.0.1', 33_080)
  })

  it('purges the FRP-owned CA key, leaf key, and identity marker through the control route', async () => {
    const mounted = await mount()
    const settings = parseFrpSettings({
      serverAddress: '1.2.3.4', serverPort: 7000,
      token: '0123456789abcdef0123456789abcdef',
      publicOrigin: 'https://1.2.3.4', mode: 'attach', entryTls: 'self-signed',
    })
    const stateFile = join(mounted.directory, 'remote', 'devices.json')
    const ingress = await ensureFrpIngressCertificate(settings, stateFile)
    const configured = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/frp/configure', JSON.stringify(settings))
    expect(configured.status).toBe(200)
    const purged = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/frp/component/purge', '{"confirm":true}')
    expect(purged.status).toBe(200)
    for (const file of [ingress.paths.caCertFile, ingress.paths.caKeyFile, ingress.paths.certFile, ingress.paths.keyFile, ingress.paths.statusFile]) {
      await expect(lstat(file)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  })

  it('keeps the managed deploy routes untouched for the default mode', async () => {
    const mounted = await mount()
    const configured = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/frp/configure', JSON.stringify({
      serverAddress: 'frp.example.com',
      serverPort: 7000,
      token: '0123456789abcdef0123456789abcdef',
      publicOrigin: 'https://dsh.example.com',
    }))
    expect(configured.status).toBe(200)
    const parsed = JSON.parse(configured.body) as { providers: { frp: { configuration: Record<string, unknown> } } }
    // A legacy configuration must not gain the new keys in the status payload.
    expect(parsed.providers.frp.configuration).toMatchObject({
      configured: true,
      vhostHttpPort: 7080,
    })
    expect(parsed.providers.frp.configuration).not.toHaveProperty('mode')
    expect(parsed.providers.frp.configuration).not.toHaveProperty('entryTls')
    expect(parsed.providers.frp.configuration).not.toHaveProperty('publicPort')
  })

  it('never returns a saved FRP token from the attach preview, even on a reveal request', async () => {
    const mounted = await mount()
    const token = '0123456789abcdef0123456789abcdef'
    const request = {
      serverAddress: '1.2.3.4',
      serverPort: 7000,
      token,
      publicOrigin: 'https://1.2.3.4',
      mode: 'attach',
      entryTls: 'self-signed',
      publicPort: 33_080,
      user: 'shared-user',
    }
    const masked = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/frp/attach-plan', JSON.stringify(request))
    expect(masked.status).toBe(200)
    const maskedParsed = JSON.parse(masked.body) as {
      frpAttachPlan: { local: { frpcToml: string; tokenMasked: boolean } }
      frpAttachTemplate: string
    }
    // The default preview is masked in both artefacts the panel can copy.
    expect(maskedParsed.frpAttachPlan.local.frpcToml).toContain('auth.token = "***"')
    expect(maskedParsed.frpAttachPlan.local.frpcToml).toContain('user = "shared-user"')
    expect(maskedParsed.frpAttachPlan.local.tokenMasked).toBe(true)
    expect(maskedParsed.frpAttachTemplate).not.toContain(token)
    expect(masked.body).not.toContain(token)
    const configured = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/frp/configure', JSON.stringify(request))
    expect(configured.status).toBe(200)
    // A same-origin script can send this body without a user gesture. The
    // saved token must remain unreadable even when the request asks to reveal it.
    const requestedReveal = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/frp/attach-plan',
      JSON.stringify({ ...request, token: '', revealToken: true }))
    expect(requestedReveal.status).toBe(200)
    const revealedParsed = JSON.parse(requestedReveal.body) as {
      frpAttachPlan: { local: { frpcToml: string; tokenMasked: boolean } }
      frpAttachTemplate: string
    }
    expect(revealedParsed.frpAttachPlan.local.frpcToml).toContain('auth.token = "***"')
    expect(revealedParsed.frpAttachPlan.local.tokenMasked).toBe(true)
    expect(revealedParsed.frpAttachTemplate).not.toContain(token)
    expect(requestedReveal.body).not.toContain(token)
    // The control snapshot also keeps the saved token private.
    const status = await invoke(mounted.route, 'GET', '/api/mobile-access/remote/control')
    expect(status.body).not.toContain(token)
    for (const endpoint of [{ serverAddress: '2.3.4.5' }, { serverPort: 7001 }]) {
      const changedServer = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/frp/configure',
        JSON.stringify({ ...request, ...endpoint, token: '', user: '' }))
      expect(changedServer.status).toBe(400)
      expect(JSON.parse(changedServer.body)).toEqual({ error: 'frp_token_invalid' })
    }
    const cleared = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/frp/configure',
      JSON.stringify({ ...request, token: '', user: '' }))
    expect(cleared.status).toBe(200)
    expect(JSON.parse(cleared.body).providers.frp.configuration).not.toHaveProperty('user')
    expect(cleared.body).not.toContain(token)
    const previewAfterClear = await invoke(mounted.route, 'POST', '/api/mobile-access/remote/frp/attach-plan', '{}')
    expect(previewAfterClear.status).toBe(200)
    expect(JSON.parse(previewAfterClear.body).frpAttachPlan.local.frpcToml).toContain('auth.token = "***"')
    expect(JSON.parse(previewAfterClear.body).frpAttachPlan.local.frpcToml).not.toContain('user =')
  })
})

const APNS_ALL_PREFERENCES: PushPreferences = {
  question: true,
  plan: true,
  approval: true,
  response: true,
  goal: true,
  failure: true,
}
const APNS_WIN_WAIT_TIMEOUT_MS = process.platform === 'win32' ? 30_000 : 1_000
const APNS_WIN_TEST_TIMEOUT_MS = process.platform === 'win32' ? 45_000 : undefined
const APNS_WIN_LONG_TEST_TIMEOUT_MS = process.platform === 'win32' ? 90_000 : undefined
const APNS_WIN_ROTATE_TEST_TIMEOUT_MS = process.platform === 'win32' ? 120_000 : undefined

function syntheticApnsKeyPair(): { readonly privateKeyPem: string; readonly publicKeyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  return {
    privateKeyPem: String(privateKey.export({ type: 'pkcs8', format: 'pem' })),
    publicKeyPem: String(publicKey.export({ type: 'spki', format: 'pem' })),
  }
}

function syntheticDeviceToken(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex')
}

function deferredSignal<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

describe('APNs loopback-only key administration and plugin lifecycle', () => {
  it.each([
    ['POST', 'team/topic'], ['POST', 'key-only'], ['DELETE', 'team/topic'], ['DELETE', 'key-only'],
  ] as const)('rejects stale APNs %s after a competing %s change without touching config or enrollments', async (method, rotation) => {
    const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const desktopMarker = { [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER }
    const path = '/api/mobile-access/push/apns'
    const originalKey = syntheticApnsKeyPair().privateKeyPem
    const replacementKey = syntheticApnsKeyPair().privateKeyPem
    const original = { teamId: 'TEAM000001', keyId: 'KEY0000001', bundleId: 'io.example.original', environment: 'auto' }
    const next = rotation === 'team/topic'
      ? { ...original, teamId: 'TEAM000002', bundleId: 'io.example.changed' }
      : original
    let coordinator: PushGatewayCoordinator | undefined
    const attachOrigin = PushGatewayCoordinator.prototype.attachOrigin
    vi.spyOn(PushGatewayCoordinator.prototype, 'attachOrigin').mockImplementation(function (this: PushGatewayCoordinator, binding) {
      coordinator = this
      return attachOrigin.call(this, binding)
    })
    const mounted = await mount(true, 3080, {}, 'admitted-peer', [], true)
    const get = () => invoke(mounted.route, 'GET', path, '', '127.0.0.1', {}, '127.0.0.1', owner)
    const post = (body: Record<string, unknown>) => invoke(mounted.route, 'POST', path, JSON.stringify(body), '127.0.0.1', desktopMarker, '127.0.0.1', owner)
    const remove = (revision: string) => invoke(mounted.route, 'DELETE', path, '', '127.0.0.1', {
      ...desktopMarker, 'x-dsh-mobile-apns-edit-revision': revision,
    }, '127.0.0.1', owner)
    const configureSpy = vi.spyOn(ApnsOwnerManager.prototype, 'configure')
    const removeSpy = vi.spyOn(ApnsOwnerManager.prototype, 'remove')
    const setup = await post({ ...original, p8PrivateKey: originalKey })
    expect(setup.status).toBe(200)
    const manager = configureSpy.mock.contexts[0] as ApnsOwnerManager
    configureSpy.mockClear()
    const aRead = await get()
    expect(aRead.status).toBe(200)
    const { editRevision } = JSON.parse(aRead.body)

    const lanControl = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control', '', '127.0.0.1', {}, '127.0.0.1', owner)
    const origin = responseString(JSON.parse(lanControl.body), 'origin')
    const port = Number(new URL(origin).port)
    const opened = await invoke(mounted.route, 'POST', '/api/mobile-access/lan/pairing/open', '{}', '127.0.0.1', desktopMarker, '127.0.0.1', owner)
    const token = responseString(JSON.parse(opened.body), 'token')
    const paired = await mobileGatewayRequest(port, origin, '/mobile-access/auth/pair', { method: 'POST', body: { token, label: 'APNs E1' } })
    expect(paired.status).toBe(201)
    const pushOwner = { scopeId: join(mounted.directory, 'devices.json'), deviceId: responseString(paired.body, 'deviceId'), origin }
    const enroll = async () => {
      expect(coordinator).toBeDefined()
      await coordinator!.apnsEnroll(pushOwner, {
        installationId: 'stale-save-installation', deviceToken: syntheticDeviceToken('stale-save-token'),
        bundleId: next.bundleId, environment: 'production', locale: 'en', preferences: APNS_ALL_PREFERENCES,
      })
    }
    const directory = join(await resolveTrustedStateDirectory(mounted.directory), 'mobile-push')
    const configFile = join(directory, 'apns-config.json')
    const registryFile = join(directory, 'apns-registrations.json')
    const staleEdit = () => method === 'DELETE' ? remove(editRevision) : post({ ...original, environment: 'sandbox', editRevision })
    let bSaved: Awaited<ReturnType<typeof post>>
    let aSaved: Awaited<ReturnType<typeof post>>
    let configBeforeRefusal: Buffer | undefined
    let registryBeforeRefusal: Buffer

    if (rotation === 'team/topic') {
      bSaved = await post({ ...next, editRevision })
      expect(bSaved.status).toBe(200)
      await enroll()
      configBeforeRefusal = await readFile(configFile)
      registryBeforeRefusal = await readFile(registryFile)
      aSaved = await staleEdit()
    } else {
      await enroll()
      registryBeforeRefusal = await readFile(registryFile)
      // An unrelated owner operation holds the queue, so both panels enter the manager
      // before B updates the revision. Only an in-queue check rejects A after B runs.
      const entered = deferredSignal()
      const release = deferredSignal()
      const barrier = manager.runWithConfiguration(async () => {
        entered.resolve()
        await release.promise
      })
      const requests: Array<ReturnType<typeof post>> = []
      try {
        await Promise.race([entered.promise, barrier.then(() => { throw new Error('Preceding operation did not hold the queue') })])
        const b = post({ ...next, p8PrivateKey: replacementKey, editRevision })
        requests.push(b)
        await vi.waitFor(() => expect(configureSpy).toHaveBeenCalledTimes(1), { timeout: APNS_WIN_WAIT_TIMEOUT_MS })
        const a = staleEdit()
        requests.push(a)
        await vi.waitFor(() => expect(configureSpy.mock.calls.length + removeSpy.mock.calls.length).toBe(2), { timeout: APNS_WIN_WAIT_TIMEOUT_MS })
        expect(manager.activeConfigSnapshot().value?.p8PrivateKey === originalKey).toBe(true)
        release.resolve()
        const results = await Promise.all([b, a])
        bSaved = results[0]
        aSaved = results[1]
      } finally {
        release.resolve()
        await Promise.allSettled([barrier, ...requests])
      }
    }

    expect(bSaved.status).toBe(200)
    expect(aSaved.status).toBe(409)
    expect(JSON.parse(aSaved.body)).toEqual({ error: 'apns_config_conflict' })
    if (configBeforeRefusal !== undefined) {
      expect((await readFile(configFile)).equals(configBeforeRefusal), 'private config bytes unchanged').toBe(true)
    }
    expect((await readFile(registryFile)).equals(registryBeforeRefusal), 'registration bytes unchanged').toBe(true)
    const bRead = await get()
    const fresh = JSON.parse(bRead.body)
    expect(fresh).toMatchObject({ ...next, configured: true, hasPrivateKey: true, editRevision: expect.any(String) })
    expect(fresh.editRevision).not.toBe(editRevision)
    expect(fresh.editRevision).toBe(JSON.parse(bSaved.body).editRevision)
    const onDisk = JSON.parse(await readFile(configFile, 'utf8'))
    expect(Object.keys(onDisk).sort()).toEqual(['bundleId', 'environment', 'keyId', 'p8PrivateKey', 'teamId', 'version'])
    expect(onDisk.p8PrivateKey === (rotation === 'key-only' ? replacementKey : originalKey)).toBe(true)
    for (const response of [setup, aRead, bSaved, aSaved, bRead]) {
      expect(response.body).not.toMatch(/p8PrivateKey|BEGIN PRIVATE KEY/u)
      expect(response.headers['cache-control']).toBe('no-store')
    }

    if (method === 'DELETE') {
      expect((await remove('invalid')).status).toBe(400)
      expect(JSON.parse((await get()).body)).toEqual(fresh)
      expect((await remove(fresh.editRevision)).status).toBe(200)
      expect(JSON.parse((await get()).body).configured).toBe(false)
      expect(JSON.parse(await readFile(registryFile, 'utf8')).registrations).toEqual([])
      return
    }
    // Explicitly resubmitting from a fresh read succeeds and still keeps the saved key.
    const freshSave = await post({ ...next, environment: 'production', editRevision: fresh.editRevision })
    expect(freshSave.status).toBe(200)
    expect(JSON.parse(freshSave.body)).toMatchObject({ ...next, environment: 'production' })
    expect(JSON.parse(await readFile(configFile, 'utf8')).p8PrivateKey === onDisk.p8PrivateKey).toBe(true)
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('enforces strict loopback socket/host, independent modern/legacy auth, and POST/DELETE source proofs without widening ordinary routes', async () => {
    const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const key1 = syntheticApnsKeyPair()
    const validBody = JSON.stringify({
      teamId: 'TEAM000001',
      keyId: 'KEY0000001',
      bundleId: 'io.example.dshmobile',
      environment: 'auto',
      p8PrivateKey: key1.privateKeyPem,
    })
    const path = '/api/mobile-access/push/apns'
    const desktopMarker = { [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER }
    const webJsonMarker = { [WEB_ADMIN_HEADER]: WEB_ADMIN_MARKER, 'content-type': 'application/json' }

    // 1. Modern admission mode with explicit NAS adminAllowedCidrs configured.
    const modern = await mount(false, 3080, { adminAllowedCidrs: ['192.168.50.23/32'] }, 'admitted-peer')
    // Ordinary route still admits the configured NAS CIDR + private Host.
    expect((await invoke(modern.route, 'GET', '/api/mobile-access/lan/control', '', '192.168.50.8', {}, '192.168.50.23', owner)).status).toBe(200)
    expect((await invoke(modern.route, 'GET', '/api/mobile-access/lan/control', '', '192.168.50.8', {}, '127.0.0.1', owner)).status).toBe(200)

    // Initial loopback GET returns redacted unconfigured status with no-store and no CORS.
    const initialGet = await invoke(modern.route, 'GET', path, '', '127.0.0.1', {}, '127.0.0.1', owner)
    expect(initialGet.status).toBe(200)
    expect(JSON.parse(initialGet.body)).toEqual({ configured: false, hasPrivateKey: false, editRevision: expect.any(String) })
    expect(initialGet.headers['cache-control']).toBe('no-store')
    expect(initialGet.headers['access-control-allow-origin']).toBeUndefined()

    // Valid loopback POST via Desktop forwarding (no Origin, no Sec-Fetch-Site) persists config.
    const saved = await invoke(modern.route, 'POST', path, validBody, 'localhost', desktopMarker, '::1', owner)
    expect(saved.status).toBe(200)
    const savedRevision = JSON.parse(saved.body).editRevision
    expect(JSON.parse(saved.body)).toEqual({
      configured: true,
      teamId: 'TEAM000001',
      keyId: 'KEY0000001',
      bundleId: 'io.example.dshmobile',
      environment: 'auto',
      hasPrivateKey: true,
      editRevision: expect.any(String),
    })
    expect(saved.body).not.toContain('BEGIN PRIVATE KEY')
    expect(saved.headers['cache-control']).toBe('no-store')
    expect(savedRevision).not.toBe(JSON.parse(initialGet.body).editRevision)
    const noOp = await invoke(modern.route, 'POST', path, JSON.stringify({
      ...JSON.parse(validBody), p8PrivateKey: '', editRevision: savedRevision,
    }), '127.0.0.1', desktopMarker, '127.0.0.1', owner)
    expect(noOp.status).toBe(200)
    expect(JSON.parse(noOp.body)).toEqual(JSON.parse(saved.body))

    const configFile = join(await resolveTrustedStateDirectory(modern.directory), 'mobile-push', 'apns-config.json')
    const bytesBeforeRefusals = await readFile(configFile)

    // Non-loopback valid owner inside adminAllowedCidrs + Forwarded loopback claims must be refused on GET/POST/DELETE.
    const forgedForwarded = {
      forwarded: 'for=127.0.0.1;host=127.0.0.1:3080',
      'x-forwarded-for': '127.0.0.1',
      'x-forwarded-host': '127.0.0.1:3080',
    }
    for (const [method, body, headers] of [
      ['GET', '', forgedForwarded],
      ['POST', validBody, { ...desktopMarker, ...forgedForwarded }],
      ['DELETE', '', { ...desktopMarker, ...forgedForwarded }],
      ['DELETE', '', { ...webJsonMarker, ...forgedForwarded }],
    ] as const) {
      const res = await invoke(modern.route, method, path, body, '127.0.0.1', headers, '192.168.50.23', owner)
      expect(res.status, `non-loopback ${method}`).toBe(403)
      expect(JSON.parse(res.body)).toEqual({ error: 'forbidden' })
    }

    // Private Host via a local loopback proxy must be refused on GET/POST/DELETE.
    for (const [method, body, headers] of [
      ['GET', '', forgedForwarded],
      ['POST', validBody, { ...desktopMarker, ...forgedForwarded }],
      ['DELETE', '', { ...desktopMarker, ...forgedForwarded }],
    ] as const) {
      const res = await invoke(modern.route, method, path, body, '192.168.50.8', headers, '127.0.0.1', owner)
      expect(res.status, `private-host ${method}`).toBe(403)
      expect(JSON.parse(res.body)).toEqual({ error: 'forbidden' })
    }

    // Modern unauthenticated / non-owner / aborted owner rejected on GET/POST/DELETE even on loopback.
    for (const badPeer of [
      undefined,
      { principal: { kind: 'device' }, signal: new AbortController().signal },
      { principal: { kind: 'owner' }, signal: AbortSignal.abort() },
    ]) {
      expect((await invoke(modern.route, 'GET', path, '', '127.0.0.1', {}, '127.0.0.1', badPeer)).status).toBe(401)
      expect((await invoke(modern.route, 'POST', path, validBody, '127.0.0.1', webJsonMarker, '127.0.0.1', badPeer)).status).toBe(401)
      expect((await invoke(modern.route, 'DELETE', path, '', '127.0.0.1', webJsonMarker, '127.0.0.1', badPeer)).status).toBe(401)
      expect((await invoke(modern.route, 'POST', path, validBody, '127.0.0.1', desktopMarker, '127.0.0.1', badPeer)).status).toBe(403)
      expect((await invoke(modern.route, 'DELETE', path, '', '127.0.0.1', desktopMarker, '127.0.0.1', badPeer)).status).toBe(403)
    }

    // Missing/foreign source markers, CORS preflight, wrong verb, query string, oversized body.
    expect((await invoke(modern.route, 'POST', path, validBody, '127.0.0.1', {}, '127.0.0.1', owner)).status).toBe(403)
    expect((await invoke(modern.route, 'DELETE', path, '', '127.0.0.1', {}, '127.0.0.1', owner)).status).toBe(403)
    expect((await invoke(modern.route, 'DELETE', path, '', '127.0.0.1', { [WEB_ADMIN_HEADER]: WEB_ADMIN_MARKER }, '127.0.0.1', owner)).status).toBe(403)
    expect((await invoke(modern.route, 'DELETE', path, '', '127.0.0.1', { origin: 'http://evil.example', 'sec-fetch-site': 'cross-site' }, '127.0.0.1', owner)).status).toBe(403)
    expect((await invoke(modern.route, 'OPTIONS', path, '', '127.0.0.1', { 'access-control-request-method': 'DELETE' }, '127.0.0.1', owner)).status).toBe(403)
    expect((await invoke(modern.route, 'PUT', path, validBody, '127.0.0.1', {}, '127.0.0.1', owner)).status).toBe(405)
    expect((await invoke(modern.route, 'GET', `${path}?extra=1`, '', '127.0.0.1', {}, '127.0.0.1', owner)).status).toBe(400)
    expect((await invoke(modern.route, 'POST', path, 'x'.repeat(20_000), '127.0.0.1', webJsonMarker, '127.0.0.1', owner)).status).toBe(413)

    // Validation errors return exact safe codes without mutating persisted config or echoing input.
    const extraKey = await invoke(modern.route, 'POST', path, JSON.stringify({
      teamId: 'TEAM000001', keyId: 'KEY0000001', bundleId: 'io.example.dshmobile', environment: 'auto', extra: true,
    }), '127.0.0.1', desktopMarker, '127.0.0.1', owner)
    expect(extraKey.status).toBe(400)
    expect(JSON.parse(extraKey.body)).toEqual({ error: 'apns_config_invalid' })
    const malformedRevision = await invoke(modern.route, 'POST', path, JSON.stringify({
      ...JSON.parse(validBody), editRevision: 'do-not-echo-invalid-edit-revision',
    }), '127.0.0.1', desktopMarker, '127.0.0.1', owner)
    expect(malformedRevision.status).toBe(400)
    expect(JSON.parse(malformedRevision.body)).toEqual({ error: 'apns_config_invalid' })
    const badPem = await invoke(modern.route, 'POST', path, JSON.stringify({
      teamId: 'TEAM000001', keyId: 'KEY0000001', bundleId: 'io.example.dshmobile', environment: 'auto', p8PrivateKey: 'not-a-real-pem-secret-marker',
    }), '127.0.0.1', desktopMarker, '127.0.0.1', owner)
    expect(badPem.status).toBe(400)
    expect(JSON.parse(badPem.body)).toEqual({ error: 'apns_private_key_invalid' })
    expect(badPem.body).not.toContain('not-a-real-pem-secret-marker')

    // Refused writes preserved previous apns-config.json bytes bit-for-bit.
    expect(await readFile(configFile)).toEqual(bytesBeforeRefusals)

    // Valid DELETE with Desktop forwarding (no Origin, no body) and with Web JSON marker both work.
    const deletedDesktop = await invoke(modern.route, 'DELETE', path, '', '[::1]', desktopMarker, '::1', owner)
    expect(deletedDesktop.status).toBe(200)
    expect(JSON.parse(deletedDesktop.body)).toEqual({ configured: false, hasPrivateKey: false, editRevision: expect.any(String) })
    const preDeleteDraft = await invoke(modern.route, 'POST', path, JSON.stringify({
      ...JSON.parse(validBody), editRevision: savedRevision,
    }), '127.0.0.1', desktopMarker, '127.0.0.1', owner)
    expect(preDeleteDraft.status).toBe(409)
    expect(JSON.parse(preDeleteDraft.body)).toEqual({ error: 'apns_config_conflict' })
    await expect(lstat(configFile)).rejects.toMatchObject({ code: 'ENOENT' })
    const resavedWeb = await invoke(modern.route, 'POST', path, validBody, '127.0.0.1', webJsonMarker, '::ffff:127.0.0.1', owner)
    expect(resavedWeb.status).toBe(200)
    const deletedWeb = await invoke(modern.route, 'DELETE', path, '', '127.0.0.1', webJsonMarker, '127.0.0.1', owner)
    expect(deletedWeb.status).toBe(200)
    expect(JSON.parse(deletedWeb.body)).toEqual({ configured: false, hasPrivateKey: false, editRevision: expect.any(String) })

    // Missing private key on first setup after DELETE returns 400 apns_private_key_required.
    const missingKey = await invoke(modern.route, 'POST', path, JSON.stringify({
      teamId: 'TEAM000001', keyId: 'KEY0000001', bundleId: 'io.example.dshmobile', environment: 'auto',
    }), '127.0.0.1', desktopMarker, '127.0.0.1', owner)
    expect(missingKey.status).toBe(400)
    expect(JSON.parse(missingKey.body)).toEqual({ error: 'apns_private_key_required' })

    // 2. Legacy admission mode: rejects invalid session independently on GET/POST/DELETE even on loopback,
    //    ignores supportsRemoteAdminAuthentication for non-loopback peers, and accepts valid loopback session.
    const legacyAuth = vi.fn((request: IncomingMessage) => {
      if (request.headers.cookie === 'dsh-session=valid') return undefined
      if (request.headers.cookie === 'dsh-session=forbidden') return 403
      return 401
    })
    const legacy = await mount(
      false,
      3080,
      { adminAllowedCidrs: ['192.168.50.23/32'] },
      legacyAuth,
      [],
      false,
      false,
      false,
      false,
      true,
      base => `${base}/?token=test-launch-token`,
    )
    // Ordinary NAS route still admits the valid legacy session in adminAllowedCidrs.
    expect((await invoke(legacy.route, 'GET', '/api/mobile-access/lan/control', '', '192.168.50.8', { cookie: 'dsh-session=valid' }, '192.168.50.23')).status).toBe(200)
    // APNs rejects the same NAS peer on all three verbs.
    expect((await invoke(legacy.route, 'GET', path, '', '127.0.0.1', { cookie: 'dsh-session=valid' }, '192.168.50.23')).status).toBe(403)
    expect((await invoke(legacy.route, 'POST', path, validBody, '127.0.0.1', { ...desktopMarker, cookie: 'dsh-session=valid' }, '192.168.50.23')).status).toBe(403)
    expect((await invoke(legacy.route, 'DELETE', path, '', '127.0.0.1', { ...desktopMarker, cookie: 'dsh-session=valid' }, '192.168.50.23')).status).toBe(403)

    // Legacy invalid session rejected independently on loopback GET, POST (Origin/Web/Desktop), DELETE (Origin/Web/Desktop).
    expect((await invoke(legacy.route, 'GET', path, '', '127.0.0.1', {}, '127.0.0.1')).status).toBe(401)
    expect((await invoke(legacy.route, 'GET', path, '', '127.0.0.1', { cookie: 'dsh-session=forbidden' }, '127.0.0.1')).status).toBe(403)
    expect((await invoke(legacy.route, 'POST', path, validBody, '127.0.0.1', webJsonMarker, '127.0.0.1')).status).toBe(401)
    expect((await invoke(legacy.route, 'POST', path, validBody, '127.0.0.1', undefined, '127.0.0.1')).status).toBe(401)
    expect((await invoke(legacy.route, 'POST', path, validBody, '127.0.0.1', desktopMarker, '127.0.0.1')).status).toBe(403)
    expect((await invoke(legacy.route, 'DELETE', path, '', '127.0.0.1', webJsonMarker, '127.0.0.1')).status).toBe(401)
    expect((await invoke(legacy.route, 'DELETE', path, '', '127.0.0.1', desktopMarker, '127.0.0.1')).status).toBe(403)

    // Valid legacy session on loopback succeeds on all three verbs.
    expect((await invoke(legacy.route, 'GET', path, '', '127.0.0.1', { cookie: 'dsh-session=valid' }, '127.0.0.1')).status).toBe(200)
    expect((await invoke(legacy.route, 'POST', path, validBody, '127.0.0.1', { ...desktopMarker, cookie: 'dsh-session=valid' }, '127.0.0.1')).status).toBe(200)
    expect((await invoke(legacy.route, 'DELETE', path, '', '127.0.0.1', { ...desktopMarker, cookie: 'dsh-session=valid' }, '127.0.0.1')).status).toBe(200)
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('apns_admin_rotates_and_removes_without_unpairing', async () => {
    const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const key1 = syntheticApnsKeyPair()
    const key2 = syntheticApnsKeyPair()
    const path = '/api/mobile-access/push/apns'
    const desktopMarker = { [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER }

    // Capture the live PushGatewayCoordinator constructed by plugin.ts when PushHost mounts.
    let liveCoordinator: PushGatewayCoordinator | undefined
    const originalAttach = PushGatewayCoordinator.prototype.attachOrigin
    vi.spyOn(PushGatewayCoordinator.prototype, 'attachOrigin').mockImplementation(function (this: PushGatewayCoordinator, binding: PushGatewayOriginBinding) {
      liveCoordinator = this
      return originalAttach.call(this, binding)
    })
    const invalidateJwtSpy = vi.spyOn(ApnsSender.prototype, 'invalidateJwt')
    const configChangedSpy = vi.spyOn(ApnsDelivery.prototype, 'configurationChanged')

    // Pre-seed a residual registration BEFORE first APNs config exists (simulating crash after delete or stale state).
    const preDir = await mkdtemp(join(tmpdir(), 'dsh-mobile-apns-rotate-'))
    temporaryDirectories.push(preDir)
    const canonicalPreDir = await realpath(preDir)
    const residualConfig: ApnsConfig = {
      version: 1,
      teamId: 'TEAM000001',
      keyId: 'KEY0000001',
      bundleId: 'io.example.dshmobile',
      environment: 'auto',
      p8PrivateKey: key1.privateKeyPem,
    }
    const seedRegistry = new ApnsRegistry(join(canonicalPreDir, 'mobile-push', 'apns-registrations.json'))
    await seedRegistry.initialize()
    await seedRegistry.upsert(
      { scopeId: join(preDir, 'devices.json'), deviceId: 'residual-device', origin: 'https://residual.example' },
      {
        installationId: 'residual-install',
        deviceToken: syntheticDeviceToken('residual-token'),
        bundleId: 'io.example.dshmobile',
        environment: 'sandbox',
        locale: 'en',
        preferences: APNS_ALL_PREFERENCES,
      },
      residualConfig,
    )
    await seedRegistry.close()

    // Mount plugin on preDir with PushHost + LAN gateway.
    const mounted = await mount(true, 3080, {
      stateFile: join(preDir, 'devices.json'),
      controlFile: join(preDir, 'control.json'),
      customCssFile: join(preDir, 'mobile.css'),
      customScriptFile: join(preDir, 'mobile.js'),
    }, 'admitted-peer', [], true)

    // Pair a real device on the LAN gateway and pin both push-state.json and devices.json raw bytes.
    const control = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control', '', '127.0.0.1', {}, '127.0.0.1', owner)
    const origin = responseString(JSON.parse(control.body) as Record<string, unknown>, 'origin')
    const port = Number(new URL(origin).port)
    const opened = await invoke(mounted.route, 'POST', '/api/mobile-access/lan/pairing/open', '{}', '127.0.0.1', desktopMarker, '127.0.0.1', owner)
    expect(opened.status).toBe(201)
    const token = responseString(JSON.parse(opened.body) as Record<string, unknown>, 'token')
    const paired = await mobileGatewayRequest(port, origin, '/mobile-access/auth/pair', { method: 'POST', body: { token, label: 'iPhone APNs' } })
    expect(paired.status).toBe(201)
    const deviceId = responseString(paired.body, 'deviceId')
    const sessionCookie = paired.headers['set-cookie']?.map(value => value.split(';', 1)[0] ?? '').join('; ') ?? ''
    const scopeId = join(preDir, 'devices.json')
    const pushOwner: PushOwner = { scopeId, deviceId, origin }

    const webPushStateFile = join(preDir, 'mobile-push', 'push-state.json')
    const webPushBytesBefore = await readFile(webPushStateFile)
    const devicesBytesBefore = await readFile(scopeId)
    const apnsConfigFile = join(canonicalPreDir, 'mobile-push', 'apns-config.json')
    const apnsStateFile = join(canonicalPreDir, 'mobile-push', 'apns-registrations.json')

    // 1. First setup (config0) clears residual registrations even when the fingerprint matches.
    const setupRes = await invoke(mounted.route, 'POST', path, JSON.stringify({
      teamId: 'TEAM000001',
      keyId: 'KEY0000001',
      bundleId: 'io.example.dshmobile',
      environment: 'auto',
      p8PrivateKey: key1.privateKeyPem,
    }), '127.0.0.1', desktopMarker, '127.0.0.1', owner)
    expect(setupRes.status).toBe(200)
    expect(setupRes.body).not.toContain('BEGIN PRIVATE KEY')
    const afterSetupState = JSON.parse(await readFile(apnsStateFile, 'utf8')) as { registrations: unknown[]; ownerGenerationFloor?: number }
    expect(afterSetupState.registrations).toEqual([])
    expect((afterSetupState.ownerGenerationFloor ?? 0)).toBeGreaterThanOrEqual(2)
    if (process.platform !== 'win32') expect((await lstat(apnsConfigFile)).mode & 0o077).toBe(0)

    const prodInstallId = '22222222-2222-4222-8222-222222222222'
    // Enroll sandbox, production, and one explicitly repair-required registration through the live coordinator.
    expect(liveCoordinator).toBeDefined()
    await liveCoordinator!.apnsEnroll(pushOwner, {
      installationId: 'inst-sandbox',
      deviceToken: syntheticDeviceToken('tok-sandbox'),
      bundleId: 'io.example.dshmobile',
      environment: 'sandbox',
      locale: 'en',
      preferences: APNS_ALL_PREFERENCES,
    })
    await liveCoordinator!.apnsEnroll(pushOwner, {
      installationId: prodInstallId,
      deviceToken: syntheticDeviceToken('tok-prod'),
      bundleId: 'io.example.dshmobile',
      environment: 'production',
      locale: 'en',
      preferences: APNS_ALL_PREFERENCES,
    })
    const repairEnrolled = await liveCoordinator!.apnsEnroll(pushOwner, {
      installationId: 'inst-repair',
      deviceToken: syntheticDeviceToken('tok-repair'),
      bundleId: 'io.example.dshmobile',
      environment: 'production',
      locale: 'en',
      preferences: APNS_ALL_PREFERENCES,
    })
    // Put inst-repair into explicit repair-required state via the live registry (through delivery settlement).
    const snapBeforeRepair = JSON.parse(await readFile(apnsStateFile, 'utf8')) as { registrations: Array<{ installationId: string; configFingerprint: string; tokenDigest: string }> }
    const repairRowBefore = snapBeforeRepair.registrations.find(row => row.installationId === 'inst-repair')!
    // Use the live coordinator's shared registry via apns-registry prototype capture or settleRecipient:
    // Wait: trigger explicit repair via environment change on a temporary sandbox row? Better: verify BOTH
    // key-only rebind on an explicit repair-required row AND explicit environment mismatch!
    // First mark inst-repair repair-required by switching to sandbox (inst-repair is production), then back to auto:
    const toSandbox = await invoke(mounted.route, 'POST', path, JSON.stringify({
      teamId: 'TEAM000001',
      keyId: 'KEY0000001',
      bundleId: 'io.example.dshmobile',
      environment: 'sandbox',
    }), '127.0.0.1', desktopMarker, '127.0.0.1', owner)
    expect(toSandbox.status).toBe(200)
    const viewAfterSandbox = await liveCoordinator!.apnsConfig(pushOwner, 'inst-repair')
    expect(viewAfterSandbox.registration).toMatchObject({
      enabled: false,
      health: 'repair-required',
      error: 'apns_environment_mismatch',
    })
    expect(repairEnrolled.registration.generation).toBeGreaterThan(0)
    expect(repairRowBefore.configFingerprint).toMatch(/^[0-9a-f]{64}$/u)

    // Re-enroll inst-prod after returning to auto so we have ready sandbox + ready production + explicit repair-required inst-repair.
    expect((await invoke(mounted.route, 'POST', path, JSON.stringify({
      teamId: 'TEAM000001',
      keyId: 'KEY0000001',
      bundleId: 'io.example.dshmobile',
      environment: 'auto',
      p8PrivateKey: '',
    }), '127.0.0.1', desktopMarker, '127.0.0.1', owner)).status).toBe(200)
    // Blank key preserved key1!
    expect((JSON.parse(await readFile(apnsConfigFile, 'utf8')) as ApnsConfig).p8PrivateKey).toBe(key1.privateKeyPem)
    // Returning to auto MUST NOT silently re-enable inst-repair!
    expect((await liveCoordinator!.apnsConfig(pushOwner, 'inst-repair')).registration).toMatchObject({
      enabled: false,
      health: 'repair-required',
      error: 'apns_environment_mismatch',
    })
    await liveCoordinator!.apnsEnroll(pushOwner, {
      installationId: prodInstallId,
      deviceToken: syntheticDeviceToken('tok-prod-2'),
      bundleId: 'io.example.dshmobile',
      environment: 'production',
      locale: 'en',
      preferences: APNS_ALL_PREFERENCES,
    })

    // 2. Omit key & change keyId (KEY0000001 -> KEY0000002): keeps rows, rebinds fingerprint on ready AND explicit-repair rows WITHOUT re-enabling explicit repair!
    invalidateJwtSpy.mockClear()
    configChangedSpy.mockClear()
    const rotatedKeyId = await invoke(mounted.route, 'POST', path, JSON.stringify({
      teamId: 'TEAM000001',
      keyId: 'KEY0000002',
      bundleId: 'io.example.dshmobile',
      environment: 'auto',
    }), '127.0.0.1', desktopMarker, '127.0.0.1', owner)
    expect(rotatedKeyId.status).toBe(200)
    expect(JSON.parse(rotatedKeyId.body)).toMatchObject({ configured: true, keyId: 'KEY0000002', hasPrivateKey: true })
    expect(rotatedKeyId.body).not.toContain('BEGIN PRIVATE KEY')
    expect((JSON.parse(await readFile(apnsConfigFile, 'utf8')) as ApnsConfig).p8PrivateKey).toBe(key1.privateKeyPem)
    expect(invalidateJwtSpy).toHaveBeenCalled()
    expect(configChangedSpy).toHaveBeenCalled()
    const expectedNewFp = apnsConfigFingerprint({
      version: 1,
      teamId: 'TEAM000001',
      keyId: 'KEY0000002',
      bundleId: 'io.example.dshmobile',
      environment: 'auto',
      p8PrivateKey: key1.privateKeyPem,
    })
    const afterKeyIdDisk = JSON.parse(await readFile(apnsStateFile, 'utf8')) as {
      registrations: Array<{ installationId: string; enabled: boolean; health: string; error?: string; configFingerprint: string }>
    }
    expect(afterKeyIdDisk.registrations).toHaveLength(3)
    expect(afterKeyIdDisk.registrations.find(r => r.installationId === 'inst-sandbox')).toMatchObject({
      enabled: true, health: 'ready', configFingerprint: expectedNewFp,
    })
    expect(afterKeyIdDisk.registrations.find(r => r.installationId === prodInstallId)).toMatchObject({
      enabled: true, health: 'ready', configFingerprint: expectedNewFp,
    })
    expect(afterKeyIdDisk.registrations.find(r => r.installationId === 'inst-repair')).toMatchObject({
      enabled: false, health: 'repair-required', error: 'apns_environment_mismatch', configFingerprint: expectedNewFp,
    })

    // 3. p8-only rotation (same teamId/keyId/bundleId/environment, new key2): preserves rows, writes key2, invalidates JWT and notifies delivery!
    invalidateJwtSpy.mockClear()
    configChangedSpy.mockClear()
    const rotatedP8Only = await invoke(mounted.route, 'POST', path, JSON.stringify({
      teamId: 'TEAM000001',
      keyId: 'KEY0000002',
      bundleId: 'io.example.dshmobile',
      environment: 'auto',
      p8PrivateKey: key2.privateKeyPem,
    }), '127.0.0.1', desktopMarker, '127.0.0.1', owner)
    expect(rotatedP8Only.status).toBe(200)
    expect(rotatedP8Only.body).not.toContain('BEGIN PRIVATE KEY')
    expect((JSON.parse(await readFile(apnsConfigFile, 'utf8')) as ApnsConfig).p8PrivateKey).toBe(key2.privateKeyPem)
    expect(invalidateJwtSpy).toHaveBeenCalled()
    expect(configChangedSpy).toHaveBeenCalled()
    expect((JSON.parse(await readFile(apnsStateFile, 'utf8')) as { registrations: unknown[] }).registrations).toHaveLength(3)

    // 4. Explicit environment change (auto -> production) marks sandbox repair-required while keeping production ready.
    const toProduction = await invoke(mounted.route, 'POST', path, JSON.stringify({
      teamId: 'TEAM000001',
      keyId: 'KEY0000002',
      bundleId: 'io.example.dshmobile',
      environment: 'production',
    }), '127.0.0.1', desktopMarker, '127.0.0.1', owner)
    expect(toProduction.status).toBe(200)
    expect((await liveCoordinator!.apnsConfig(pushOwner, prodInstallId)).registration).toMatchObject({ enabled: true, health: 'ready' })
    const phoneApnsConfig = await mobileGatewayRequest(port, origin, `/mobile-access/push/apns/config?installationId=${prodInstallId}`, { cookie: sessionCookie })
    expect(phoneApnsConfig.status).toBe(200)
    expect(phoneApnsConfig.body).toMatchObject({ available: true, configured: true, registration: { enabled: true, health: 'ready', environment: 'production' } })
    expect(JSON.stringify(phoneApnsConfig.body)).not.toContain('BEGIN PRIVATE KEY')
    expect(JSON.stringify(phoneApnsConfig.body)).not.toContain(syntheticDeviceToken('tok-prod-2'))
    expect((await liveCoordinator!.apnsConfig(pushOwner, 'inst-sandbox')).registration).toMatchObject({
      enabled: false, health: 'repair-required', error: 'apns_environment_mismatch',
    })

    // 5. Team ID change clears all APNs registrations.
    const changedTeam = await invoke(mounted.route, 'POST', path, JSON.stringify({
      teamId: 'TEAM000002',
      keyId: 'KEY0000002',
      bundleId: 'io.example.dshmobile',
      environment: 'auto',
    }), '127.0.0.1', desktopMarker, '127.0.0.1', owner)
    expect(changedTeam.status).toBe(200)
    expect((JSON.parse(await readFile(apnsStateFile, 'utf8')) as { registrations: unknown[] }).registrations).toEqual([])

    // Re-enroll then change Bundle ID -> clears all APNs registrations.
    await liveCoordinator!.apnsEnroll(pushOwner, {
      installationId: 'inst-before-bundle',
      deviceToken: syntheticDeviceToken('tok-bundle'),
      bundleId: 'io.example.dshmobile',
      environment: 'production',
      locale: 'en',
      preferences: APNS_ALL_PREFERENCES,
    })
    const changedBundle = await invoke(mounted.route, 'POST', path, JSON.stringify({
      teamId: 'TEAM000002',
      keyId: 'KEY0000002',
      bundleId: 'io.example.dshmobile.alt',
      environment: 'auto',
    }), '127.0.0.1', desktopMarker, '127.0.0.1', owner)
    expect(changedBundle.status).toBe(200)
    expect((JSON.parse(await readFile(apnsStateFile, 'utf8')) as { registrations: unknown[] }).registrations).toEqual([])

    // 6. Re-enroll then DELETE removes apns-config.json and clears apns-registrations.json.
    await liveCoordinator!.apnsEnroll(pushOwner, {
      installationId: 'inst-before-delete',
      deviceToken: syntheticDeviceToken('tok-delete'),
      bundleId: 'io.example.dshmobile.alt',
      environment: 'production',
      locale: 'en',
      preferences: APNS_ALL_PREFERENCES,
    })
    const removed = await invoke(mounted.route, 'DELETE', path, '', '127.0.0.1', desktopMarker, '127.0.0.1', owner)
    expect(removed.status).toBe(200)
    expect(JSON.parse(removed.body)).toEqual({ configured: false, hasPrivateKey: false, editRevision: expect.any(String) })
    await expect(readFile(apnsConfigFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    expect((JSON.parse(await readFile(apnsStateFile, 'utf8')) as { registrations: unknown[] }).registrations).toEqual([])

    // 7. Web Push push-state.json raw bytes and devices.json pairings stayed 100% untouched throughout!
    expect(await readFile(webPushStateFile)).toEqual(webPushBytesBefore)
    expect(await readFile(scopeId)).toEqual(devicesBytesBefore)
    const devicesList = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/devices', '', '127.0.0.1', {}, '127.0.0.1', owner)
    expect(devicesList.status).toBe(200)
    expect((JSON.parse(devicesList.body) as { devices: Array<{ id: string }> }).devices.map(d => d.id)).toEqual([deviceId])

    // 8. Re-configure APNs then trigger Web Push reset -> APNs config/registrations raw bytes remain untouched!
    expect((await invoke(mounted.route, 'POST', path, JSON.stringify({
      teamId: 'TEAM000002',
      keyId: 'KEY0000002',
      bundleId: 'io.example.dshmobile.alt',
      environment: 'auto',
      p8PrivateKey: key2.privateKeyPem,
    }), '127.0.0.1', desktopMarker, '127.0.0.1', owner)).status).toBe(200)
    const apnsConfigBytesBeforeWebReset = await readFile(apnsConfigFile)
    const apnsStateBytesBeforeWebReset = await readFile(apnsStateFile)
    const webReset = await invoke(mounted.route, 'POST', '/api/mobile-access/push/reset', JSON.stringify({ confirm: 'reset-web-push' }), '127.0.0.1', desktopMarker, '127.0.0.1', owner)
    expect(webReset.status).toBe(200)
    expect(await readFile(apnsConfigFile)).toEqual(apnsConfigBytesBeforeWebReset)
    expect(await readFile(apnsStateFile)).toEqual(apnsStateBytesBeforeWebReset)
  }, APNS_WIN_ROTATE_TEST_TIMEOUT_MS)

  it('aborts in-flight APNs send, reconnects HTTP/2 on p8-only save, and fails closed across held/failed second file write and restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-mobile-apns-h2-'))
    temporaryDirectories.push(root)
    const key1 = syntheticApnsKeyPair()
    const key2 = syntheticApnsKeyPair()

    // Owned loopback HTTP/2 server tracking distinct sessions and bearer JWTs.
    const server = createHttp2Server()
    const sessions = new Set<ServerHttp2Session>()
    const sessionList: ServerHttp2Session[] = []
    const received: Array<{ sessionIndex: number; auth: string; aborted: boolean }> = []
    let holdFirstStream = true
    const firstStreamArrived = deferredSignal<void>()
    const firstStreamClosed = deferredSignal<void>()
    server.on('session', session => {
      sessions.add(session)
      sessionList.push(session)
      session.on('error', () => undefined)
      session.once('close', () => sessions.delete(session))
    })
    server.on('stream', (http2Stream, headers) => {
      const stream = http2Stream as ServerHttp2Stream
      const sessionIndex = sessionList.indexOf(stream.session as ServerHttp2Session)
      const entry = { sessionIndex, auth: String(headers.authorization ?? ''), aborted: false }
      received.push(entry)
      stream.on('error', () => undefined)
      stream.resume()
      if (holdFirstStream && received.length === 1) {
        holdFirstStream = false
        stream.once('close', () => {
          entry.aborted = true
          firstStreamClosed.resolve()
        })
        firstStreamArrived.resolve()
        return
      }
      stream.once('end', () => {
        stream.respond({ ':status': 200 })
        stream.end()
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const h2Port = (server.address() as AddressInfo).port

    const host: PushHost = {
      available: true,
      subscribe: () => () => undefined,
      reconcile: async () => 'eligible',
      eligible: async () => true,
      sessionExists: async () => true,
      resolveTarget: async item => ({ sessionId: item.targetSessionId, interaction: 'current' }),
      close: async () => undefined,
    }
    const ownerA: PushOwner = { scopeId: 'scope-h2', deviceId: 'dev-h2', origin: 'https://h2.example.test' }
    const binding: PushGatewayOriginBinding = {
      scopeId: 'scope-h2',
      origin: 'https://h2.example.test',
      authorizedDevices: async () => [{ id: 'dev-h2', expiresAt: Date.now() + 60_000 }],
    }

    const sender1 = new ApnsSender({ connect: () => connectHttp2(`http://127.0.0.1:${h2Port}`) })
    const manager1 = new ApnsOwnerManager(root, { sender: sender1 })
    let delivery1: ApnsDelivery | undefined
    let manager2: ApnsOwnerManager | undefined
    let delivery2: ApnsDelivery | undefined
    let sender2: ApnsSender | undefined
    try {
      await manager1.initialize()
      await manager1.configure({
        teamId: 'TEAM000001',
        keyId: 'KEY0000001',
        bundleId: 'io.example.dshmobile',
        environment: 'auto',
        p8PrivateKey: key1.privateKeyPem,
      })
      delivery1 = manager1.createDelivery(host)
      await delivery1.start()
      manager1.attachDelivery(delivery1)
      const coordinator1 = manager1.coordinatorFor(delivery1)
      const detach1 = delivery1.attachOrigin(binding)

      await coordinator1.registry.upsert(ownerA, {
        installationId: 'inst-h2',
        deviceToken: syntheticDeviceToken('h2-token'),
        bundleId: 'io.example.dshmobile',
        environment: 'sandbox',
        locale: 'en',
        preferences: APNS_ALL_PREFERENCES,
      }, manager1.activeConfigSnapshot().value!)

      // Start a held APNs send on connection #1, then perform a p8-only save!
      const epochBefore = manager1.activeConfigSnapshot().epoch
      const pendingTest1 = delivery1.test({ ...ownerA, installationId: 'inst-h2' })
      const test1Outcome = pendingTest1.then(() => undefined, (error: unknown) => error)
      await firstStreamArrived.promise
      expect(received).toHaveLength(1)
      expect(received[0]!.sessionIndex).toBe(0)

      await manager1.configure({
        teamId: 'TEAM000001',
        keyId: 'KEY0000001',
        bundleId: 'io.example.dshmobile',
        environment: 'auto',
        p8PrivateKey: key2.privateKeyPem,
      })
      await firstStreamClosed.promise
      expect(await test1Outcome).toBeInstanceOf(Error)
      expect((await test1Outcome as Error).message).toBe('push_test_unavailable')
      expect(received[0]!.aborted).toBe(true)
      expect(manager1.activeConfigSnapshot().epoch).toBeGreaterThan(epochBefore)

      // Next send MUST open a NEW HTTP/2 connection and sign with key2!
      const queuedAfterRotate = await delivery1.notifyCustom({
        sessionId: 'sess-h2-2',
        title: 'Rotated key',
        body: 'Fresh session',
      })
      expect(queuedAfterRotate.queued).toBe(1)
      await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: APNS_WIN_WAIT_TIMEOUT_MS })
      expect(received[1]!.sessionIndex).toBeGreaterThan(received[0]!.sessionIndex)
      const jwt = received[1]!.auth.replace(/^bearer /u, '')
      const [hdr, pay, sig] = jwt.split('.')
      expect(verifySignature('sha256', Buffer.from(`${hdr}.${pay}`), { key: key2.publicKeyPem, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig!, 'base64url'))).toBe(true)

      // Now HOLD and FAIL the second file write (registry.reconfigure during keyId rotation)!
      const enteredSecondWrite = deferredSignal<void>()
      const releaseSecondWrite = deferredSignal<void>()
      const reconfigureSpy = vi.spyOn(coordinator1.registry, 'reconfigure').mockImplementationOnce(async () => {
        enteredSecondWrite.resolve()
        await releaseSecondWrite.promise
        throw new ApnsAdminError('apns_admin_unavailable')
      })
      const failingRotation = manager1.configure({
        teamId: 'TEAM000001',
        keyId: 'KEY0000002',
        bundleId: 'io.example.dshmobile',
        environment: 'auto',
      })
      try {
        await Promise.race([enteredSecondWrite.promise, failingRotation])
        // While second write is held, APNs sends are closed!
        expect(manager1.activeConfigSnapshot().value).toBeUndefined()
        expect((await delivery1.notifyCustom({ sessionId: 'sess-held', title: 'Blocked', body: 'During transition' })).queued).toBe(0)
        expect(received).toHaveLength(2)
      } finally {
        releaseSecondWrite.resolve()
        await Promise.allSettled([failingRotation])
      }
      await expect(failingRotation).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
      reconfigureSpy.mockRestore()

      // After a cross-file failure APNs stays latched until an explicit action: omitting p8PrivateKey
      // never reuses the ambiguous cached key, and an authenticated status read revalidates the
      // private stores exactly as a restart would (KEY0000002 on disk, old row fingerprints cannot send).
      expect(manager1.activeConfigSnapshot().value).toBeUndefined()
      await expect(manager1.configure({
        teamId: 'TEAM000001',
        keyId: 'KEY0000002',
        bundleId: 'io.example.dshmobile',
        environment: 'auto',
      })).rejects.toMatchObject({ code: 'apns_private_key_required' })
      expect(await manager1.status()).toMatchObject({ configured: true, keyId: 'KEY0000002' })
      expect(manager1.activeConfigSnapshot().value?.keyId).toBe('KEY0000002')

      detach1()
      manager1.detachDelivery(delivery1)
      await delivery1.close()
      delivery1 = undefined
      await manager1.close()

      // Restart against the same directory: apns-config.json has KEY0000002, apns-registrations.json has KEY0000001 fingerprint.
      // Incompatible fingerprints MUST NOT send!
      sender2 = new ApnsSender({ connect: () => connectHttp2(`http://127.0.0.1:${h2Port}`) })
      manager2 = new ApnsOwnerManager(root, { sender: sender2 })
      await manager2.initialize()
      expect((await manager2.status()).keyId).toBe('KEY0000002')
      delivery2 = manager2.createDelivery(host)
      await delivery2.start()
      manager2.attachDelivery(delivery2)
      const detach2 = delivery2.attachOrigin(binding)
      const afterRestartQueued = await delivery2.notifyCustom({
        sessionId: 'sess-after-restart',
        title: 'Incompatible',
        body: 'Must not send',
      })
      expect(afterRestartQueued.queued).toBe(0)
      expect(received).toHaveLength(2)

      // Also verify held/failed second file write during teamId change (configStore.save after registry.clear):
      // APNs sends stay closed, error is safe, and registrations are already cleared so old-team rows cannot be adopted.
      await manager2.configure({
        teamId: 'TEAM000001',
        keyId: 'KEY0000002',
        bundleId: 'io.example.dshmobile',
        environment: 'auto',
        p8PrivateKey: key2.privateKeyPem,
      })
      const coordinator2 = manager2.coordinatorFor(delivery2)
      await coordinator2.registry.upsert(ownerA, {
        installationId: 'inst-team-change',
        deviceToken: syntheticDeviceToken('team-change-tok'),
        bundleId: 'io.example.dshmobile',
        environment: 'sandbox',
        locale: 'en',
        preferences: APNS_ALL_PREFERENCES,
      }, manager2.activeConfigSnapshot().value!)
      const enteredTeamSave = deferredSignal<void>()
      const releaseTeamSave = deferredSignal<void>()
      const saveSpy = vi.spyOn(coordinator2.configStore, 'save').mockImplementationOnce(async () => {
        enteredTeamSave.resolve()
        await releaseTeamSave.promise
        throw new ApnsAdminError('apns_admin_unavailable')
      })
      const failingTeamChange = manager2.configure({
        teamId: 'TEAM000009',
        keyId: 'KEY0000002',
        bundleId: 'io.example.dshmobile',
        environment: 'auto',
      })
      try {
        await Promise.race([enteredTeamSave.promise, failingTeamChange])
        expect(manager2.activeConfigSnapshot().value).toBeUndefined()
        expect((await delivery2.notifyCustom({ sessionId: 'sess-team-held', title: 'Closed', body: 'Held' })).queued).toBe(0)
      } finally {
        releaseTeamSave.resolve()
        await Promise.allSettled([failingTeamChange])
      }
      await expect(failingTeamChange).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
      saveSpy.mockRestore()
      expect(() => coordinator2.registry.snapshot()).toThrow('apns_admin_unavailable')
      expect((JSON.parse(await readFile(join(await realpath(root), 'mobile-push', 'apns-registrations.json'), 'utf8')) as { registrations: unknown[] }).registrations).toEqual([])
      detach2()
    } finally {
      if (delivery1 !== undefined) await delivery1.close().catch(() => undefined)
      await manager1.close().catch(() => undefined)
      if (delivery2 !== undefined) await delivery2.close().catch(() => undefined)
      if (manager2 !== undefined) await manager2.close().catch(() => undefined)
      if (sender2 !== undefined) await sender2.close().catch(() => undefined)
      for (const session of sessions) session.destroy()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  }, APNS_WIN_LONG_TEST_TIMEOUT_MS)

  it('isolates APNs startup and delivery failures from Web Push and leaves no live subscription on disposal', async () => {
    const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-apns-isolated-'))
    temporaryDirectories.push(dir)
    const canonicalDir = await realpath(dir)
    // Write corrupt apns-config.json beside Web Push state directory.
    await writeApnsPrivateFile(join(canonicalDir, 'mobile-push', 'apns-config.json'), '{not-valid-json', 16_384)

    const mounted = await mount(true, 3080, {
      stateFile: join(dir, 'devices.json'),
      controlFile: join(dir, 'control.json'),
      customCssFile: join(dir, 'mobile.css'),
      customScriptFile: join(dir, 'mobile.js'),
    }, 'admitted-peer', [], true)

    // Web Push initialized cleanly and push-state.json exists.
    const webPush = JSON.parse(await readFile(join(dir, 'mobile-push', 'push-state.json'), 'utf8')) as { keys?: { fingerprint: string } }
    expect(webPush.keys?.fingerprint).toMatch(/^[0-9a-f]{64}$/u)
    // APNs admin fails closed with safe 503 apns_admin_unavailable.
    const apnsGet = await invoke(mounted.route, 'GET', '/api/mobile-access/push/apns', '', '127.0.0.1', {}, '127.0.0.1', owner)
    expect(apnsGet.status).toBe(503)
    expect(JSON.parse(apnsGet.body)).toEqual({ error: 'apns_admin_unavailable' })

    await mounted.context.fiber.dispose()
    expect(mounted.pushProjectionDisposer).toHaveBeenCalledTimes(1)

    // Separate case: ApnsDelivery.start() throws while Web Push starts cleanly and leaves no leaked subscription.
    const closeApnsDeliverySpy = vi.spyOn(ApnsDelivery.prototype, 'close')
    vi.spyOn(ApnsDelivery.prototype, 'start').mockRejectedValueOnce(new Error('apns_delivery_boom'))
    const mounted2 = await mount(false, 3080, {}, 'admitted-peer', [], true)
    const webPush2 = JSON.parse(await readFile(join(mounted2.directory, 'mobile-push', 'push-state.json'), 'utf8')) as { keys?: { fingerprint: string } }
    expect(webPush2.keys?.fingerprint).toMatch(/^[0-9a-f]{64}$/u)
    expect(closeApnsDeliverySpy).toHaveBeenCalledTimes(1)
    await mounted2.context.fiber.dispose()
    expect(mounted2.pushProjectionDisposer).toHaveBeenCalledTimes(1)
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it.each(['attach', 'reject', 'revoke', 'revoke-fail', 'dispose', 'tap', 'timeout', 'rotate-p8', 'rotate-key-id', 'rotate-key-id-committed', 'remove'] as const)('publishes LAN and Web Push before APNs Host observation settles (%s)', async action => {
    const ownerPeer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-apns-held-start-'))
    temporaryDirectories.push(dir)
    const pushDir = join(await realpath(dir), 'mobile-push')
    const stateFile = join(pushDir, 'apns-registrations.json')
    const config = {
      stateFile: join(dir, 'devices.json'), controlFile: join(dir, 'control.json'),
      customCssFile: join(dir, 'mobile.css'), customScriptFile: join(dir, 'mobile.js'),
    }
    const installationId = '11111111-1111-4111-8111-111111111111'
    const apnsCfg: ApnsConfig = {
      version: 1, teamId: 'TEAM000001', keyId: 'KEY0000001', bundleId: 'io.example.dshmobile', environment: 'auto',
      p8PrivateKey: syntheticApnsKeyPair().privateKeyPem,
    }
    await new ApnsConfigStore(join(pushDir, 'apns-config.json')).save(apnsCfg)
    // Only the APNs outbox has work, in an unbound scope that cannot send externally.
    const pendingOwner = { scopeId: join(dir, 'other-devices.json'), deviceId: 'pending-device', origin: 'https://owned.invalid' }
    const tapCase = action !== 'attach' && action !== 'reject' && action !== 'remove'
    const tapCreatedAt = Date.now()
    const tap = {
      reference: 'owned-apns-tap', key: { ...pendingOwner, installationId }, expiresAt: tapCreatedAt + 600_000,
      source: {
        sourceId: 'owned-tap-source', sessionId: 'owned-tap-target', targetSessionId: 'owned-tap-target', category: 'response',
        lifetime: 'committed', createdAt: tapCreatedAt, expiresAt: tapCreatedAt + 600_000, custom: { title: 'Owned', body: 'Tap fixture' },
      },
    } as const
    const seeder = new ApnsRegistry(stateFile)
    await seeder.initialize()
    try {
      const enrolled = await seeder.upsert(pendingOwner, {
        installationId, deviceToken: syntheticDeviceToken('held-start'), bundleId: apnsCfg.bundleId,
        environment: 'sandbox', locale: 'en', preferences: APNS_ALL_PREFERENCES,
      }, apnsCfg)
      const now = Date.now()
      await seeder.transaction(state => ({ ...state, references: tapCase ? [tap] : [], pending: [{
        id: 'pending-apns-start', key: { ...pendingOwner, installationId },
        source: {
          sourceId: 'owned-source', sessionId: 'held-apns-session', targetSessionId: 'held-apns-session',
          category: 'response', lifetime: 'committed', turn: 1, createdAt: now, expiresAt: now + 600_000,
        },
        ownerGeneration: enrolled.ownerGeneration, recipientGeneration: enrolled.registration.generation,
        attempts: 0, nextAttemptAt: now,
      }] }))
    } finally { await seeder.close() }
    if (action === 'tap') {
      const keys = createVapidKeys()
      const fingerprint = vapidFingerprint(keys)
      await new JsonPushStore(join(pushDir, 'push-state.json')).save({
        version: 1, keys: { ...keys, fingerprint }, ownerGenerations: [], pending: [], receipts: [],
        registrations: [{ ...tap.key, locale: 'en', preferences: APNS_ALL_PREFERENCES, enabled: true, health: 'ready',
          generation: 1, keyFingerprint: fingerprint, subscription: {
            endpoint: 'https://web.push.apple.com/owned-held-start-tap', keys: { p256dh: keys.publicKey, auth: Buffer.alloc(16).toString('base64url') },
          },
        }],
        references: [{ ...tap, reference: 'owned-web-tap' }],
      })
    }

    const rotating = action === 'rotate-p8' || action === 'rotate-key-id' || action === 'rotate-key-id-committed'
    let held = false
    let holdObservation = !rotating
    const releaseObservation = deferredSignal()
    const observe = async (sessionId: string) => {
      if (!holdObservation || sessionId !== 'held-apns-session') return
      held = true
      await releaseObservation.promise
      throw Object.assign(new Error('owned session no longer exists'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
    }
    const start = ApnsDelivery.prototype.start
    if (action === 'reject') {
      vi.spyOn(ApnsDelivery.prototype, 'start').mockImplementationOnce(async function (this: ApnsDelivery) {
        await start.call(this)
        throw new Error('owned startup rejection after Host subscription')
      })
    }
    const attachApns = vi.spyOn(ApnsDelivery.prototype, 'attachOrigin')
    const closeApns = vi.spyOn(ApnsDelivery.prototype, 'close')
    const sendApns = vi.spyOn(ApnsSender.prototype, 'send').mockRejectedValue(new Error('unexpected APNs send'))
    const releaseWebSend = deferredSignal()
    const sendWeb = vi.spyOn(PushSender.prototype, 'send').mockImplementation(async ({ signal }) => {
      await releaseWebSend.promise
      return { kind: signal?.aborted ? 'cancelled' : 'accepted' }
    })
    let facade: PushGatewayService | undefined
    const startGateway = MobileAccessGateway.prototype.start
    vi.spyOn(MobileAccessGateway.prototype, 'start').mockImplementation(function (this: MobileAccessGateway) {
      facade = (this as unknown as { pushGateway: PushGatewayService }).pushGateway
      return startGateway.call(this)
    })
    const releaseRevocation = deferredSignal()
    const releaseSave = deferredSignal()
    const wait = { timeout: APNS_WIN_WAIT_TIMEOUT_MS }
    let mounted: Awaited<ReturnType<typeof mount>> | undefined
    let disposing: Promise<void> | undefined
    let rotation: ReturnType<typeof invoke> | undefined
    let webTest: ReturnType<typeof mobileGatewayRequest> | undefined
    let heldTap: ReturnType<PushGatewayService['resolve']> | undefined
    let heldTapSettled = false
    let detachTapOrigin: (() => void) | undefined
    const promptLookups: Array<ReturnType<PushGatewayService['resolve']>> = []
    const mounting = mount(true, 3080, config, 'admitted-peer', [], true, false, true, false, true, undefined, undefined, observe)
      .then(value => { mounted = value; return value })
    // Observe any early rejections before waiting on independent gates.
    void mounting.catch(() => undefined)
    try {
      if (rotating) {
        const live = await mounting
        await vi.waitFor(() => expect(attachApns).toHaveBeenCalledTimes(1), wait)
        await live.disposeInitialScopedPushHost!()
        attachApns.mockClear()
        holdObservation = true
        await live.installPushHostServices()
      }
      await vi.waitFor(() => expect(held, 'nonexpired APNs intent reached Host observation').toBe(true), wait)
      await vi.waitFor(() => expect(mounted, 'LAN is ready while APNs Host observation remains held').toBeDefined(), wait)
      const live = await mounting
      const control = await invoke(live.route, 'GET', '/api/mobile-access/lan/control', '', '127.0.0.1', {}, '127.0.0.1', ownerPeer)
      expect(control.status).toBe(200)
      const origin = responseString(JSON.parse(control.body) as Record<string, unknown>, 'origin')
      const port = Number(new URL(origin).port)
      const opened = await invoke(live.route, 'POST', '/api/mobile-access/lan/pairing/open', '{}', '127.0.0.1',
        { [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER }, '127.0.0.1', ownerPeer)
      const paired = await mobileGatewayRequest(port, origin, '/mobile-access/auth/pair', {
        method: 'POST', body: { token: responseString(JSON.parse(opened.body) as Record<string, unknown>, 'token') },
      })
      expect(paired.status).toBe(201)
      const cookie = paired.headers['set-cookie']?.map(value => value.split(';', 1)[0]).find(value => value?.startsWith(`${SESSION_COOKIE}=`))
      if (cookie === undefined) throw new Error('Owned pairing did not issue a session cookie')
      const csrf = responseString(paired.body, 'csrfToken')
      const getConfig = (channel: '' | 'apns/') => mobileGatewayRequest(port, origin,
        `/mobile-access/push/${channel}config?installationId=${installationId}`, { cookie })
      const web = await getConfig('')
      expect(web).toMatchObject({ status: 200, body: { available: true, status: 'disabled' } })
      expect(await getConfig('apns/')).toMatchObject({ status: 200, body: { available: false, configured: false } })
      expect(attachApns).not.toHaveBeenCalled()

      if (action === 'remove') {
        const path = '/api/mobile-access/push/apns'
        const desktop = { [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER }
        const remove = ApnsConfigStore.prototype.delete
        let deleting = false
        vi.spyOn(ApnsConfigStore.prototype, 'delete').mockImplementationOnce(async function (this: ApnsConfigStore) {
          deleting = true
          await releaseSave.promise
          return remove.call(this)
        })
        rotation = invoke(live.route, 'DELETE', path, '', '127.0.0.1', desktop, '127.0.0.1', ownerPeer)
        void rotation.catch(() => undefined)
        await vi.waitFor(() => expect(deleting).toBe(true), wait)
        releaseObservation.resolve()
        await vi.waitFor(() => expect(closeApns).toHaveBeenCalledTimes(1), wait)
        expect(attachApns).not.toHaveBeenCalled()
        releaseSave.resolve()
        expect((await rotation).status).toBe(200)
        const { teamId, keyId, bundleId, environment, p8PrivateKey } = apnsCfg
        const saved = await invoke(live.route, 'POST', path, JSON.stringify({ teamId, keyId, bundleId, environment, p8PrivateKey }),
          '127.0.0.1', desktop, '127.0.0.1', ownerPeer)
        expect(saved.status).toBe(200)
        await vi.waitFor(() => expect(attachApns).toHaveBeenCalledTimes(1), wait)
        expect(await getConfig('apns/')).toMatchObject({ status: 200, body: { available: true, configured: true } })
        expect(JSON.parse(await readFile(stateFile, 'utf8')).registrations).toEqual([])
        expect(sendApns).not.toHaveBeenCalled()
        return
      }

      let editRevision: string | undefined
      if (rotating) {
        const path = '/api/mobile-access/push/apns'
        const before = await invoke(live.route, 'GET', path, '', '127.0.0.1', {}, '127.0.0.1', ownerPeer)
        expect(before.status).toBe(200)
        editRevision = responseString(JSON.parse(before.body), 'editRevision')
        let saveHeld = false
        if (action === 'rotate-key-id-committed') {
          const reconfigure = ApnsRegistry.prototype.reconfigure
          vi.spyOn(ApnsRegistry.prototype, 'reconfigure').mockImplementationOnce(async function (this: ApnsRegistry, candidate) {
            await reconfigure.call(this, candidate)
            saveHeld = true
            await releaseSave.promise
          })
        } else {
          const save = ApnsConfigStore.prototype.save
          vi.spyOn(ApnsConfigStore.prototype, 'save').mockImplementationOnce(async function (this: ApnsConfigStore, candidate) {
            saveHeld = true
            await releaseSave.promise
            return save.call(this, candidate)
          })
        }
        const { teamId, bundleId, environment } = apnsCfg
        const keyId = action === 'rotate-p8' ? apnsCfg.keyId : 'KEY0000002'
        rotation = invoke(live.route, 'POST', path, JSON.stringify({
          teamId, keyId, bundleId, environment, p8PrivateKey: syntheticApnsKeyPair().privateKeyPem, editRevision,
        }), '127.0.0.1', { [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER }, '127.0.0.1', ownerPeer)
        void rotation.catch(() => undefined)
        await vi.waitFor(() => expect(saveHeld, 'key rotation reached its held write stage after deactivation').toBe(true), wait)
        const snapshot = JSON.parse(await readFile(stateFile, 'utf8'))
        const retainedKeyId = action === 'rotate-key-id-committed' ? keyId : apnsCfg.keyId
        expect(snapshot.registrations).toMatchObject([{ enabled: true, configFingerprint: apnsConfigFingerprint({ ...apnsCfg, keyId: retainedKeyId }) }])
        expect(snapshot.references).toMatchObject([{ reference: tap.reference }])
      }

      if (tapCase) {
        const foreign = { ...pendingOwner, deviceId: 'other-owned-device' }
        detachTapOrigin = facade!.attachOrigin!({ ...pendingOwner, authorizedDevices: async () => [pendingOwner, foreign]
          .map(owner => ({ id: owner.deviceId, expiresAt: Date.now() + 60_000 })) })
        if (action === 'timeout') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        let controls: unknown[] | undefined
        heldTap = facade!.resolve(pendingOwner, tap.reference).finally(() => { heldTapSettled = true })
        void heldTap.catch(() => undefined)
        promptLookups.push(facade!.resolve(foreign, tap.reference), facade!.resolve(pendingOwner, 'unknown-tap'))
        if (action === 'tap') promptLookups.push(facade!.resolve(pendingOwner, 'owned-web-tap'))
        void Promise.all(promptLookups).then(value => { controls = value }, () => undefined)
        await vi.waitFor(() => expect(controls).toBeDefined(), wait)
        expect(controls).toEqual(action === 'tap' ? [undefined, undefined, { sessionId: 'owned-tap-target', interaction: 'resolved' }] : [undefined, undefined])
        expect(heldTapSettled, 'a known APNs tap must not miss before its held startup settles').toBe(false)
        if (action === 'timeout') {
          await vi.advanceTimersByTimeAsync(10_000)
          expect(heldTapSettled, 'tap wait times out while APNs startup remains held').toBe(true)
          await expect(heldTap).resolves.toBeUndefined()
          vi.useRealTimers()
          expect(attachApns).not.toHaveBeenCalled()
        }
      }
      if (rotation !== undefined) {
        releaseSave.resolve()
        const saved = await rotation
        expect(saved.status).toBe(200)
        expect(responseString(JSON.parse(saved.body), 'editRevision')).not.toBe(editRevision)
        expect(await getConfig('apns/')).toMatchObject({ status: 200, body: { available: false } })
        expect(heldTapSettled).toBe(false)
      }

      if (action === 'attach') {
        const subscription = {
          endpoint: 'https://web.push.apple.com/owned-held-start',
          keys: { p256dh: createVapidKeys().publicKey, auth: Buffer.alloc(16).toString('base64url') },
        }
        expect((await mobileGatewayRequest(port, origin, '/mobile-access/push/subscription', {
          method: 'POST', cookie, csrf, body: {
            installationId, subscription, locale: 'en', preferences: APNS_ALL_PREFERENCES,
            keyFingerprint: web.body.keyFingerprint, ownerGeneration: 0, registrationGeneration: 0,
          },
        })).status).toBe(200)
        webTest = mobileGatewayRequest(port, origin, '/mobile-access/push/test', { method: 'POST', cookie, csrf, body: { installationId } })
        void webTest.catch(() => undefined)
        await vi.waitFor(() => expect(sendWeb).toHaveBeenCalledTimes(1), wait)
      } else if (action === 'revoke' || action === 'revoke-fail') {
        const invalidate = ApnsRegistry.prototype.invalidateDevices
        let revocationHeld = false
        vi.spyOn(ApnsRegistry.prototype, 'invalidateDevices')
          .mockRejectedValueOnce(new ApnsAdminError('apns_admin_unavailable'))
          .mockImplementationOnce(async function (this: ApnsRegistry, ...args) {
            revocationHeld = true
            await releaseRevocation.promise
            if (action === 'revoke-fail') throw new ApnsAdminError('apns_admin_unavailable')
            return invalidate.apply(this, args)
          })
        await expect(facade!.invalidateDevices!(pendingOwner.scopeId, [pendingOwner.deviceId])).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
        releaseObservation.resolve()
        await vi.waitFor(() => expect(revocationHeld).toBe(true), wait)
        expect(await getConfig('apns/')).toMatchObject({ status: 200, body: { available: false } })
        expect(attachApns).not.toHaveBeenCalled()
        releaseRevocation.resolve()
      } else if (action === 'dispose') {
        let disposed = false
        const firstProjectionDisposer = live.pushProjectionDisposer
        disposing = live.disposeInitialScopedPushHost!().then(() => { disposed = true })
        void disposing.catch(() => undefined)
        await vi.waitFor(() => expect(closeApns).toHaveBeenCalledTimes(1), wait)
        expect(disposed).toBe(false)
        // Let teardown's promise continuations run without waiting for the tap's fallback deadline.
        await new Promise<void>(resolve => setImmediate(resolve))
        expect(heldTapSettled).toBe(true)
        await expect(heldTap).resolves.toBeUndefined()
        releaseObservation.resolve()
        await disposing
        expect(attachApns).not.toHaveBeenCalled()
        expect(closeApns).toHaveBeenCalledTimes(1)
        expect(firstProjectionDisposer).toHaveBeenCalledTimes(1)
        expect(JSON.parse(await readFile(stateFile, 'utf8')).pending).toHaveLength(1)
        expect(await getConfig('')).toMatchObject({ status: 200, body: { available: false } })
        await live.installPushHostServices()
        await vi.waitFor(() => expect(attachApns).toHaveBeenCalledTimes(2), wait)
        expect(await getConfig('apns/')).toMatchObject({ status: 200, body: { available: true, configured: true } })
        expect(sendApns).not.toHaveBeenCalled()
        return
      }

      releaseObservation.resolve()
      if (heldTap !== undefined) await vi.waitFor(() => expect(heldTapSettled).toBe(true), wait)
      if (action === 'reject' || action === 'revoke-fail') {
        await vi.waitFor(() => expect(closeApns).toHaveBeenCalledTimes(1), wait)
        expect(await getConfig('apns/')).toMatchObject({ status: 200, body: { available: false } })
        expect(attachApns).not.toHaveBeenCalled()
        expect(await getConfig('')).toMatchObject({ status: 200, body: { available: true } })
        if (action === 'revoke-fail') {
          await expect(heldTap).resolves.toBeUndefined()
          expect(JSON.parse(await readFile(stateFile, 'utf8')).registrations).toHaveLength(1)
        }
      } else {
        await vi.waitFor(() => expect(attachApns).toHaveBeenCalledTimes(tapCase ? 2 : 1), wait)
        expect(await getConfig('apns/')).toMatchObject({ status: 200, body: { available: true, configured: true } })
        if (action === 'revoke') {
          expect(JSON.parse(await readFile(stateFile, 'utf8')).registrations).toEqual([])
          await expect(heldTap).resolves.toBeUndefined()
        } else if (action === 'tap' || rotating) {
          await expect(heldTap).resolves.toEqual({ sessionId: 'owned-tap-target', interaction: 'resolved' })
        }
        if (webTest !== undefined) {
          expect(sendWeb.mock.calls[0]?.[0].signal?.aborted).toBe(false)
          releaseWebSend.resolve()
          expect(await webTest).toMatchObject({ status: 200, body: { accepted: true } })
          expect(sendWeb).toHaveBeenCalledTimes(1)
        }
      }
      expect(sendApns).not.toHaveBeenCalled()
    } finally {
      if (action === 'timeout') vi.useRealTimers()
      releaseSave.resolve()
      releaseObservation.resolve()
      releaseRevocation.resolve()
      releaseWebSend.resolve()
      await Promise.allSettled([mounting, disposing, rotation, webTest, heldTap, ...promptLookups])
      detachTapOrigin?.()
      await mounted?.context.fiber.dispose()
    }
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('keeps ApnsSender and ApnsRegistry plugin-owned across optional Host remounts and drains observers/delivery before sender/store on unload', async () => {
    const closeOrder: string[] = []
    const origDeliveryClose = ApnsDelivery.prototype.close
    const origSenderClose = ApnsSender.prototype.close
    const origRegistryClose = ApnsRegistry.prototype.close
    const origRegistryInit = ApnsRegistry.prototype.initialize

    const registryInstances = new Set<ApnsRegistry>()
    const attachApns = vi.spyOn(PushGatewayCoordinator.prototype, 'attachApns')
    const origDeliveryStart = ApnsDelivery.prototype.start
    const startDeliverySpy = vi.spyOn(ApnsDelivery.prototype, 'start').mockImplementation(async function (this: ApnsDelivery) {
      return origDeliveryStart.call(this)
    })
    const initRegistrySpy = vi.spyOn(ApnsRegistry.prototype, 'initialize').mockImplementation(async function (this: ApnsRegistry) {
      registryInstances.add(this)
      return origRegistryInit.call(this)
    })
    const closeDeliverySpy = vi.spyOn(ApnsDelivery.prototype, 'close').mockImplementation(async function (this: ApnsDelivery) {
      closeOrder.push('apns-delivery')
      return origDeliveryClose.call(this)
    })
    const closeSenderSpy = vi.spyOn(ApnsSender.prototype, 'close').mockImplementation(async function (this: ApnsSender) {
      closeOrder.push('apns-sender')
      return origSenderClose.call(this)
    })
    const closeRegistrySpy = vi.spyOn(ApnsRegistry.prototype, 'close').mockImplementation(async function (this: ApnsRegistry) {
      closeOrder.push('apns-registry')
      return origRegistryClose.call(this)
    })

    let closeStartedOnDetach = false
    const attachOwner = vi.spyOn(ApnsOwnerManager.prototype, 'attachDelivery')
    const purge = vi.spyOn(ApnsRegistry.prototype, 'invalidateDevices')
    let revocation: Promise<void> | undefined
    const attachOrigin = ApnsDelivery.prototype.attachOrigin
    vi.spyOn(ApnsDelivery.prototype, 'attachOrigin').mockImplementation(function (this: ApnsDelivery, binding) {
      const detach = attachOrigin.call(this, binding)
      return () => {
        detach()
        // A held retry write or a new device revocation can run as soon as detach yields.
        queueMicrotask(() => {
          closeStartedOnDetach = closeDeliverySpy.mock.calls.length === 1
          if (closeStartedOnDetach) {
            const owner = attachOwner.mock.contexts[0] as ApnsOwnerManager
            revocation = owner.invalidateDevices('scope-revoked', ['late'])
            void revocation.catch(() => undefined)
          }
        })
      }
    })
    const mounted = await mount(true, 3080, {}, 'admitted-peer', [], false, false, true)
    const providerA = await mounted.installPushHostServices()
    await providerA.registered
    await vi.waitFor(() => expect(mounted.pushProjectionDisposer).toBeDefined(), { timeout: APNS_WIN_WAIT_TIMEOUT_MS })
    const webStatePath = join(mounted.directory, 'mobile-push', 'push-state.json')
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(webStatePath, 'utf8'))).toMatchObject({ version: 1 })
    }, { timeout: APNS_WIN_WAIT_TIMEOUT_MS })

    // Remount Host: dispose providerA, mount providerB.
    await vi.waitFor(() => expect(attachApns).toHaveBeenCalledTimes(1), { timeout: APNS_WIN_WAIT_TIMEOUT_MS })
    await providerA.dispose()
    expect(closeStartedOnDetach).toBe(true)
    await revocation
    expect(purge).toHaveBeenCalledWith('scope-revoked', ['late'])
    expect(providerA.projectionDisposer).toHaveBeenCalledTimes(1)
    expect(closeDeliverySpy).toHaveBeenCalledTimes(1)
    expect(closeSenderSpy).not.toHaveBeenCalled()
    expect(closeRegistrySpy).not.toHaveBeenCalled()

    const providerB = await mounted.installPushHostServices()
    await providerB.registered
    await vi.waitFor(() => expect(startDeliverySpy).toHaveBeenCalledTimes(2), { timeout: APNS_WIN_WAIT_TIMEOUT_MS })
    expect(initRegistrySpy).toHaveBeenCalledTimes(1)
    expect(registryInstances.size).toBe(1)

    // Track Host observer disposal order relative to APNs delivery / sender / store on final plugin unload.
    closeOrder.length = 0
    const origDisposerB = providerB.projectionDisposer
    vi.mocked(origDisposerB).mockImplementation(() => { closeOrder.push('host-observer') })
    await mounted.context.fiber.dispose()

    expect(closeDeliverySpy).toHaveBeenCalledTimes(2)
    expect(closeSenderSpy).toHaveBeenCalledTimes(1)
    expect(closeRegistrySpy).toHaveBeenCalledTimes(1)
    expect(closeOrder.indexOf('host-observer')).toBeGreaterThanOrEqual(0)
    expect(closeOrder.indexOf('apns-delivery')).toBeGreaterThanOrEqual(0)
    expect(closeOrder.indexOf('apns-sender')).toBeGreaterThan(closeOrder.indexOf('host-observer'))
    expect(closeOrder.indexOf('apns-sender')).toBeGreaterThan(closeOrder.indexOf('apns-delivery'))
    expect(closeOrder.indexOf('apns-registry')).toBeGreaterThan(closeOrder.indexOf('apns-delivery'))
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it.skipIf(process.platform === 'win32').each([
    { mode: 0o775, fixture: 'missing parent' },
    { mode: 0o775, fixture: 'missing leaf' },
    { mode: 0o775, fixture: 'corrupt leaf' },
    { mode: 0o777, fixture: 'missing leaf' },
  ] as const)('checks APNs consent before no-Host logout under a shared state path ($mode, $fixture)', async ({ mode, fixture }) => {
    const ownerPeer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const desktopMarker = { [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER }
    const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-apns-upg-'))
    temporaryDirectories.push(dir)
    // Neither shared mode allows private APNs I/O. Only the group-writable state
    // ancestor can support logout via a metadata check when the registry is absent.
    await chmod(dir, mode)
    const apnsDirectory = join(dir, 'mobile-push')
    const apnsRegistry = join(apnsDirectory, 'apns-registrations.json')
    if (fixture !== 'missing parent') await mkdir(apnsDirectory, { mode: 0o700 })
    if (fixture === 'corrupt leaf') await writeFile(apnsRegistry, '{not json', { mode: 0o600 })
    const mounted = await mount(true, 3080, {
      stateFile: join(dir, 'devices.json'),
      controlFile: join(dir, 'control.json'),
      customCssFile: join(dir, 'mobile.css'),
      customScriptFile: join(dir, 'mobile.js'),
    }, 'admitted-peer', [], false)
    const control = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control', '', '127.0.0.1', {}, '127.0.0.1', ownerPeer)
    const origin = responseString(JSON.parse(control.body) as Record<string, unknown>, 'origin')
    const port = Number(new URL(origin).port)
    const opened = await invoke(mounted.route, 'POST', '/api/mobile-access/lan/pairing/open', '{}', '127.0.0.1', desktopMarker, '127.0.0.1', ownerPeer)
    const paired = await mobileGatewayRequest(port, origin, '/mobile-access/auth/pair', {
      method: 'POST', body: { token: responseString(JSON.parse(opened.body) as Record<string, unknown>, 'token') },
    })
    expect(paired.status).toBe(201)
    const cookie = paired.headers['set-cookie']?.map(value => value.split(';', 1)[0]).find(value => value?.startsWith(`${SESSION_COOKIE}=`))
    if (cookie === undefined) throw new Error('Owned pairing did not issue a short session cookie')
    const probe = () => mobileGatewayRequest(port, origin, '/mobile-access/push/config?installationId=11111111-1111-4111-8111-111111111111', { cookie })
    expect((await probe()).status).toBe(200)
    const logout = await mobileGatewayRequest(port, origin, '/mobile-access/auth/logout', {
      method: 'POST', body: {}, cookie, csrf: responseString(paired.body, 'csrfToken'),
    })
    if (fixture === 'corrupt leaf' || mode === 0o777) {
      expect(logout.status).toBe(503)
      expect(logout.body).toEqual({ error: 'push_unavailable' })
      expect(logout.headers['set-cookie']).toBeUndefined()
      expect((await probe()).status).toBe(200)
      if (fixture === 'corrupt leaf') expect(await readFile(apnsRegistry, 'utf8')).toBe('{not json')
    } else {
      expect(logout.status).toBe(200)
      expect(logout.body).toEqual({ loggedOut: true })
      expect((await probe()).status).toBe(401)
      await expect(lstat(apnsRegistry)).rejects.toMatchObject({ code: 'ENOENT' })
    }
    const apnsStatus = await invoke(mounted.route, 'GET', '/api/mobile-access/push/apns', '', '127.0.0.1', {}, '127.0.0.1', ownerPeer)
    expect(apnsStatus.status).toBe(503)
    expect(JSON.parse(apnsStatus.body)).toEqual({ error: 'apns_admin_unavailable' })
    await mounted.context.fiber.dispose()
  })

  it.skipIf(process.platform === 'win32')('recovers a latched APNs private store on the next authenticated status read once the directory is usable again', async () => {
    const key = syntheticApnsKeyPair()
    const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-apns-recover-'))
    temporaryDirectories.push(dir)
    const privateDirectory = join(await realpath(dir), 'mobile-push')
    await mkdir(privateDirectory, { mode: 0o700 })
    let recovered = 0
    const manager = new ApnsOwnerManager(dir, { onRecovered: () => { recovered += 1 } })
    await manager.initialize()
    expect(manager.canStartDelivery()).toBe(true)
    const initialEdit = await manager.status(true)
    const failSave = async () => {
      // The privacy check rejects group access even for a privileged process.
      await chmod(privateDirectory, 0o710)
      try {
        await expect(manager.configure({
          teamId: 'TEAM000001', keyId: 'KEY0000001', bundleId: 'io.example.dshmobile', environment: 'auto', p8PrivateKey: key.privateKeyPem,
        })).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
      } finally {
        await chmod(privateDirectory, 0o700)
      }
    }
    // An unsafe private directory fails the first save and latches APNs.
    await failSave()
    // Nothing usable was left behind, so APNs stays latched until the panel's authenticated
    // Refresh revalidates the private stores from disk instead of needing a plugin restart.
    expect(manager.activeConfigSnapshot().value).toBeUndefined()
    expect(manager.canStartDelivery()).toBe(false)
    expect(await manager.status()).toEqual({ configured: false, hasPrivateKey: false })
    const recoveredEdit = await manager.status(true)
    expect(recoveredEdit).toEqual({ configured: false, hasPrivateKey: false, editRevision: expect.any(String) })
    expect(recoveredEdit.editRevision).not.toBe(initialEdit.editRevision)
    expect(recovered).toBe(1)
    expect(manager.canStartDelivery()).toBe(true)
    // Once relatched, an invalid on-disk store keeps status unavailable until corrected.
    await failSave()
    const configFile = join(privateDirectory, 'apns-config.json')
    await writeFile(configFile, '{not json', { mode: 0o600 })
    await expect(manager.status()).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
    await expect(manager.configure({
      teamId: 'TEAM000001', keyId: 'KEY0000001', bundleId: 'io.example.dshmobile', environment: 'auto', p8PrivateKey: key.privateKeyPem,
    }, { editRevision: recoveredEdit.editRevision })).rejects.toMatchObject({ code: 'apns_config_conflict' })
    expect(await readFile(configFile, 'utf8')).toBe('{not json')
    expect(recovered).toBe(1)
    await rm(configFile)
    expect(await manager.status()).toEqual({ configured: false, hasPrivateKey: false })
    expect(recovered).toBe(2)
    await manager.close()
  })

  it('handles no-Host logout by withdrawing APNs consent through the single writer or failing closed', async () => {
    const ownerPeer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const key1 = syntheticApnsKeyPair()
    const desktopMarker = { [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER }

    // Case 1: No Host mounted, persisted enabled APNs registration exists -> single plugin-owned writer disables it and logout succeeds!
    const initSpy = vi.spyOn(ApnsRegistry.prototype, 'initialize')
    const dir1 = await mkdtemp(join(tmpdir(), 'dsh-mobile-apns-nohost-ok-'))
    temporaryDirectories.push(dir1)
    const mounted1 = await mount(true, 3080, {
      stateFile: join(dir1, 'devices.json'),
      controlFile: join(dir1, 'control.json'),
      customCssFile: join(dir1, 'mobile.css'),
      customScriptFile: join(dir1, 'mobile.js'),
    }, 'admitted-peer', [], false)
    expect(initSpy).toHaveBeenCalledTimes(1)

    const control1 = await invoke(mounted1.route, 'GET', '/api/mobile-access/lan/control', '', '127.0.0.1', {}, '127.0.0.1', ownerPeer)
    const origin1 = responseString(JSON.parse(control1.body) as Record<string, unknown>, 'origin')
    const port1 = Number(new URL(origin1).port)
    const opened1 = await invoke(mounted1.route, 'POST', '/api/mobile-access/lan/pairing/open', '{}', '127.0.0.1', desktopMarker, '127.0.0.1', ownerPeer)
    const paired1 = await mobileGatewayRequest(port1, origin1, '/mobile-access/auth/pair', {
      method: 'POST', body: { token: responseString(JSON.parse(opened1.body) as Record<string, unknown>, 'token') },
    })
    expect(paired1.status).toBe(201)
    const device1 = responseString(paired1.body, 'deviceId')
    const scope1 = join(dir1, 'devices.json')
    const canonicalDir1 = await realpath(dir1)
    const apnsStateFile1 = join(canonicalDir1, 'mobile-push', 'apns-registrations.json')

    // Dispose, seed an enabled APNs registration, then remount without Host so the plugin's own single writer loads it.
    await mounted1.context.fiber.dispose()
    const apnsCfg: ApnsConfig = {
      version: 1,
      teamId: 'TEAM000001',
      keyId: 'KEY0000001',
      bundleId: 'io.example.dshmobile',
      environment: 'auto',
      p8PrivateKey: key1.privateKeyPem,
    }
    await new ApnsConfigStore(join(canonicalDir1, 'mobile-push', 'apns-config.json')).save(apnsCfg)
    const seeder1 = new ApnsRegistry(apnsStateFile1)
    await seeder1.initialize()
    await seeder1.upsert({ scopeId: scope1, deviceId: device1, origin: origin1 }, {
      installationId: 'inst-nohost-1',
      deviceToken: syntheticDeviceToken('tok-nohost-1'),
      bundleId: 'io.example.dshmobile',
      environment: 'sandbox',
      locale: 'en',
      preferences: APNS_ALL_PREFERENCES,
    }, apnsCfg)
    await seeder1.close()

    initSpy.mockClear()
    const mounted1b = await mount(true, 3080, {
      stateFile: scope1,
      controlFile: join(dir1, 'control.json'),
      customCssFile: join(dir1, 'mobile.css'),
      customScriptFile: join(dir1, 'mobile.js'),
      listenPort: port1,
    }, 'admitted-peer', [], false)
    expect(initSpy).toHaveBeenCalledTimes(1)
    // Renew session for already-paired device1 so we have a fresh session cookie + CSRF token.
    const deviceCookie1 = paired1.headers['set-cookie']?.map(v => v.split(';', 1)[0] ?? '').find(v => v.startsWith('dsh_ma_device=')) ?? ''
    const renewed1 = await mobileGatewayRequest(port1, origin1, '/mobile-access/auth/renew', { method: 'POST', body: {}, cookie: deviceCookie1 })
    expect(renewed1.status).toBe(200)
    const freshCookie1 = renewed1.headers['set-cookie']?.map(value => value.split(';', 1)[0]).find(value => value?.startsWith(`${SESSION_COOKIE}=`))
    if (freshCookie1 === undefined) throw new Error('Owned renewal did not issue a short session cookie')
    const freshCsrf1 = responseString(renewed1.body, 'csrfToken')

    // Case 1A: Physical write refusal (hardlink) on apns-registrations.json -> no-Host logout FAILS CLOSED (503 push_unavailable)!
    const hardLink = join(canonicalDir1, 'mobile-push', 'apns-logout-lock.json')
    const beforeBlockedLogout = await readFile(apnsStateFile1)
    await link(apnsStateFile1, hardLink)
    try {
      const blockedLogout = await mobileGatewayRequest(port1, origin1, '/mobile-access/auth/logout', {
        method: 'POST', body: {}, cookie: freshCookie1, csrf: freshCsrf1,
      })
      expect(blockedLogout.status).toBe(503)
      expect(blockedLogout.body).toEqual({ error: 'push_unavailable' })
      expect(blockedLogout.headers['set-cookie']).toBeUndefined()
      // Session stayed active (fail closed).
      const stillValid = await mobileGatewayRequest(port1, origin1, '/mobile-access/push/config?installationId=11111111-1111-4111-8111-111111111111', { cookie: freshCookie1 })
      expect(stillValid.status).toBe(200)
      expect(await readFile(apnsStateFile1)).toEqual(beforeBlockedLogout)
    } finally {
      await unlink(hardLink).catch(() => undefined)
    }
    await mounted1b.context.fiber.dispose()

    // Case 1B: Remount cleanly without Host -> single plugin-owned writer withdraws APNs consent and logout returns 200!
    initSpy.mockClear()
    const mounted1c = await mount(true, 3080, {
      stateFile: scope1,
      controlFile: join(dir1, 'control.json'),
      customCssFile: join(dir1, 'mobile.css'),
      customScriptFile: join(dir1, 'mobile.js'),
      listenPort: port1,
    }, 'admitted-peer', [], false)
    expect(initSpy).toHaveBeenCalledTimes(1)
    const renewed1c = await mobileGatewayRequest(port1, origin1, '/mobile-access/auth/renew', { method: 'POST', body: {}, cookie: deviceCookie1 })
    expect(renewed1c.status).toBe(200)
    const freshCookie1c = renewed1c.headers['set-cookie']?.map(value => value.split(';', 1)[0]).find(value => value?.startsWith(`${SESSION_COOKIE}=`))
    if (freshCookie1c === undefined) throw new Error('Owned renewal did not issue a short session cookie')
    const freshCsrf1c = responseString(renewed1c.body, 'csrfToken')
    const okLogout = await mobileGatewayRequest(port1, origin1, '/mobile-access/auth/logout', {
      method: 'POST', body: {}, cookie: freshCookie1c, csrf: freshCsrf1c,
    })
    expect(okLogout.status).toBe(200)
    expect(okLogout.body).toEqual({ loggedOut: true })
    const ended = await mobileGatewayRequest(port1, origin1, '/mobile-access/push/config?installationId=11111111-1111-4111-8111-111111111111', { cookie: freshCookie1c })
    expect(ended.status).toBe(401)
    // Single writer only — no second ApnsRegistry was constructed or initialized during logout!
    expect(initSpy).toHaveBeenCalledTimes(1)
    const persistedAfterLogout = JSON.parse(await readFile(apnsStateFile1, 'utf8')) as { registrations: Array<{ enabled: boolean }> }
    expect(persistedAfterLogout.registrations[0]?.enabled).toBe(false)
    await mounted1c.context.fiber.dispose()

    // Case 2: Both enabled Web Push AND enabled APNs exist without Host -> logout still withdraws APNs consent AND fails closed (503).
    const seeder2 = new ApnsRegistry(apnsStateFile1)
    await seeder2.initialize()
    await seeder2.upsert({ scopeId: scope1, deviceId: device1, origin: origin1 }, {
      installationId: 'inst-nohost-2',
      deviceToken: syntheticDeviceToken('tok-nohost-2'),
      bundleId: 'io.example.dshmobile',
      environment: 'sandbox',
      locale: 'en',
      preferences: APNS_ALL_PREFERENCES,
    }, apnsCfg)
    await seeder2.close()
    const webKeys = createVapidKeys()
    const webFp = vapidFingerprint(webKeys)
    await new JsonPushStore(join(dir1, 'mobile-push', 'push-state.json')).save({
      version: 1,
      keys: { ...webKeys, fingerprint: webFp },
      ownerGenerations: [],
      pending: [],
      receipts: [],
      references: [],
      registrations: [{
        scopeId: scope1,
        deviceId: device1,
        origin: origin1,
        installationId: '11111111-1111-4111-8111-111111111111',
        subscription: { endpoint: 'https://web.push.apple.com/nohost-both-channels', keys: { p256dh: webKeys.publicKey, auth: Buffer.alloc(16).toString('base64url') } },
        locale: 'en',
        preferences: APNS_ALL_PREFERENCES,
        generation: 1,
        keyFingerprint: webFp,
        enabled: true,
        health: 'ready',
      }],
    })
    const mounted2 = await mount(true, 3080, {
      stateFile: scope1,
      controlFile: join(dir1, 'control.json'),
      customCssFile: join(dir1, 'mobile.css'),
      customScriptFile: join(dir1, 'mobile.js'),
      listenPort: port1,
    }, 'admitted-peer', [], false)
    const renewed2 = await mobileGatewayRequest(port1, origin1, '/mobile-access/auth/renew', { method: 'POST', body: {}, cookie: deviceCookie1 })
    const freshCookie2 = [deviceCookie1, ...(renewed2.headers['set-cookie']?.map(v => v.split(';', 1)[0] ?? '') ?? [])].join('; ')
    const freshCsrf2 = responseString(renewed2.body, 'csrfToken')
    const bothFailClosed = await mobileGatewayRequest(port1, origin1, '/mobile-access/auth/logout', {
      method: 'POST', body: {}, cookie: freshCookie2, csrf: freshCsrf2,
    })
    expect(bothFailClosed.status).toBe(503)
    expect(bothFailClosed.body).toEqual({ error: 'push_unavailable' })
    const apnsAfterBoth = JSON.parse(await readFile(apnsStateFile1, 'utf8')) as { registrations: Array<{ installationId: string; enabled: boolean }> }
    expect(apnsAfterBoth.registrations.find(r => r.installationId === 'inst-nohost-2')?.enabled).toBe(false)
    await mounted2.context.fiber.dispose()
  }, 60_000)

  it('retains failed queued device revocations across retries without dropping sibling scopes or withholding Web Push', async () => {
    const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const desktopMarker = { [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER }
    const key1 = syntheticApnsKeyPair()
    const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-apns-revoke-retry-'))
    temporaryDirectories.push(dir)
    const canonicalDir = await realpath(dir)
    const apnsCfg: ApnsConfig = {
      version: 1,
      teamId: 'TEAM000001',
      keyId: 'KEY0000001',
      bundleId: 'io.example.dshmobile',
      environment: 'auto',
      p8PrivateKey: key1.privateKeyPem,
    }
    await new ApnsConfigStore(join(canonicalDir, 'mobile-push', 'apns-config.json')).save(apnsCfg)
    const apnsStateFile = join(canonicalDir, 'mobile-push', 'apns-registrations.json')
    const scopeA = join(dir, 'devices.json')
    const scopeB = join(dir, 'remote', 'devices.json')

    // Observe the whole revocation flush: the HTTP response can precede its completion.
    let capturedFacade: PushGatewayService | undefined
    const origGwStart = MobileAccessGateway.prototype.start
    vi.spyOn(MobileAccessGateway.prototype, 'start').mockImplementation(function (this: MobileAccessGateway) {
      capturedFacade = (this as unknown as { pushGateway?: PushGatewayService }).pushGateway
      return origGwStart.call(this)
    })

    // Mount plugin with LAN gateway (no Host yet) and pair two devices on LAN.
    const mounted = await mount(true, 3080, {
      stateFile: scopeA,
      controlFile: join(dir, 'control.json'),
      customCssFile: join(dir, 'mobile.css'),
      customScriptFile: join(dir, 'mobile.js'),
    }, 'admitted-peer', [], false, false, true)
    const control = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control', '', '127.0.0.1', {}, '127.0.0.1', owner)
    const origin = responseString(JSON.parse(control.body) as Record<string, unknown>, 'origin')
    const port = Number(new URL(origin).port)

    const pairDevice = async (label: string): Promise<string> => {
      const opened = await invoke(mounted.route, 'POST', '/api/mobile-access/lan/pairing/open', '{}', '127.0.0.1', desktopMarker, '127.0.0.1', owner)
      const paired = await mobileGatewayRequest(port, origin, '/mobile-access/auth/pair', {
        method: 'POST', body: { token: responseString(JSON.parse(opened.body) as Record<string, unknown>, 'token'), label },
      })
      return responseString(paired.body, 'deviceId')
    }
    const dev1 = await pairDevice('Device 1')
    const dev2 = await pairDevice('Device 2')

    // Mount Host so we can enroll both devices in APNs and Web Push via the live coordinator.
    let liveCoordinator: PushGatewayCoordinator | undefined
    const originalAttach = PushGatewayCoordinator.prototype.attachOrigin
    vi.spyOn(PushGatewayCoordinator.prototype, 'attachOrigin').mockImplementation(function (this: PushGatewayCoordinator, binding: PushGatewayOriginBinding) {
      liveCoordinator = this
      return originalAttach.call(this, binding)
    })
    const providerA = await mounted.installPushHostServices()
    await providerA.registered
    await vi.waitFor(() => expect(liveCoordinator).toBeDefined(), { timeout: APNS_WIN_WAIT_TIMEOUT_MS })
    for (const id of [dev1, dev2]) {
      await liveCoordinator!.apnsEnroll({ scopeId: scopeA, deviceId: id, origin }, {
        installationId: `inst-${id}`,
        deviceToken: syntheticDeviceToken(id),
        bundleId: 'io.example.dshmobile',
        environment: 'sandbox',
        locale: 'en',
        preferences: APNS_ALL_PREFERENCES,
      })
    }
    // Fail the FIRST APNs invalidateDevices call (when dev1 is revoked), while Web Push succeeds.
    const origApnsInvalidate = ApnsRegistry.prototype.invalidateDevices
    let failedOnce = false
    const apnsInvalidateSpy = vi.spyOn(ApnsRegistry.prototype, 'invalidateDevices').mockImplementation(async function (this: ApnsRegistry, s: string, ids: readonly string[]) {
      if (!failedOnce && s === scopeA && ids.includes(dev1)) {
        failedOnce = true
        throw new ApnsAdminError('apns_admin_unavailable')
      }
      return origApnsInvalidate.call(this, s, ids)
    })
    void scopeB

    const firstFacade = capturedFacade!
    const flushes = vi.spyOn(firstFacade, 'invalidateDevices')
    const waitForFlush = (index: number) => vi.waitFor(() => {
      expect(flushes.mock.settledResults[index]?.type).toBeOneOf(['fulfilled', 'rejected'])
    }, { timeout: APNS_WIN_WAIT_TIMEOUT_MS })

    // Revoke dev1 -> APNs fails once, so dev1 MUST be retained for retry!
    const revoke1 = await invoke(mounted.route, 'POST', '/api/mobile-access/lan/devices/revoke', JSON.stringify({ deviceId: dev1 }), '127.0.0.1', desktopMarker, '127.0.0.1', owner)
    expect(revoke1.status).toBe(200)
    await waitForFlush(0)
    expect(failedOnce).toBe(true)
    expect(flushes.mock.settledResults[0]).toMatchObject({ type: 'rejected', value: { code: 'apns_admin_unavailable' } })
    expect(apnsInvalidateSpy.mock.calls).toEqual([[scopeA, [dev1]]])
    expect(apnsInvalidateSpy.mock.settledResults[0]?.type).toBe('rejected')
    expect((JSON.parse(await readFile(apnsStateFile, 'utf8')) as { registrations: Array<{ deviceId: string }> }).registrations.map(r => r.deviceId)).toContain(dev1)

    // Revoke dev2 later -> BOTH the previously retained dev1 AND the new dev2 MUST be purged from APNs!
    const revoke2 = await invoke(mounted.route, 'POST', '/api/mobile-access/lan/devices/revoke', JSON.stringify({ deviceId: dev2 }), '127.0.0.1', desktopMarker, '127.0.0.1', owner)
    expect(revoke2.status).toBe(200)
    // Poll the operation, not the destination file: an open reader can block replacement on Windows.
    await waitForFlush(1)
    expect(flushes.mock.calls).toEqual([[scopeA, [dev1]], [scopeA, [dev2]]])
    expect(flushes.mock.settledResults[1]?.type).toBe('fulfilled')
    expect(apnsInvalidateSpy.mock.calls).toEqual([[scopeA, [dev1]], [scopeA, [dev1, dev2]]])
    expect(apnsInvalidateSpy.mock.settledResults[1]?.type).toBe('fulfilled')
    const persisted = JSON.parse(await readFile(apnsStateFile, 'utf8')) as { registrations: Array<{ deviceId: string }> }
    expect(persisted.registrations).toEqual([])

    // Also verify Web Push remained working throughout!
    const webPushState = JSON.parse(await readFile(join(dir, 'mobile-push', 'push-state.json'), 'utf8')) as { keys?: { fingerprint: string } }
    expect(webPushState.keys?.fingerprint).toMatch(/^[0-9a-f]{64}$/u)
    await providerA.dispose()

    // Multi-scope queued invalidation before Host mount: failing scopeA on APNs must NOT drop scopeB or withhold Web Push!
    const dirMulti = await mkdtemp(join(tmpdir(), 'dsh-mobile-apns-multiscope-'))
    temporaryDirectories.push(dirMulti)
    const canonicalMulti = await realpath(dirMulti)
    const multiConfigFile = join(canonicalMulti, 'mobile-push', 'apns-config.json')
    const multiStateFile = join(canonicalMulti, 'mobile-push', 'apns-registrations.json')
    await new ApnsConfigStore(multiConfigFile).save(apnsCfg)
    const multiSeed = new ApnsRegistry(multiStateFile)
    await multiSeed.initialize()
    await multiSeed.upsert({ scopeId: 'scope-alpha', deviceId: 'dev-alpha', origin: 'https://alpha.example' }, {
      installationId: 'inst-alpha', deviceToken: syntheticDeviceToken('alpha'), bundleId: 'io.example.dshmobile',
      environment: 'sandbox', locale: 'en', preferences: APNS_ALL_PREFERENCES,
    }, apnsCfg)
    await multiSeed.upsert({ scopeId: 'scope-beta', deviceId: 'dev-beta', origin: 'https://beta.example' }, {
      installationId: 'inst-beta', deviceToken: syntheticDeviceToken('beta'), bundleId: 'io.example.dshmobile',
      environment: 'sandbox', locale: 'en', preferences: APNS_ALL_PREFERENCES,
    }, apnsCfg)
    await multiSeed.close()

    let failAlphaOnce = true
    vi.spyOn(ApnsRegistry.prototype, 'invalidateDevices').mockImplementation(async function (this: ApnsRegistry, s: string, ids: readonly string[]) {
      if (failAlphaOnce && s === 'scope-alpha') {
        failAlphaOnce = false
        throw new ApnsAdminError('apns_admin_unavailable')
      }
      return origApnsInvalidate.call(this, s, ids)
    })
    const mountedMulti = await mount(true, 3080, {
      stateFile: join(dirMulti, 'devices.json'),
      controlFile: join(dirMulti, 'control.json'),
      customCssFile: join(dirMulti, 'mobile.css'),
      customScriptFile: join(dirMulti, 'mobile.js'),
    }, 'admitted-peer', [], false, false, true)
    expect(capturedFacade).not.toBe(firstFacade)
    expect(capturedFacade?.invalidateDevices).toBeDefined()

    // Before Host mounts: scope-alpha fails once on APNs (retained), then scope-beta runs and succeeds (also retrying scope-alpha!).
    await expect(capturedFacade!.invalidateDevices!('scope-alpha', ['dev-alpha'])).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
    // Fail scope-alpha a second time during scope-beta to prove scope-beta STILL succeeds when scope-alpha fails in the same flush!
    failAlphaOnce = true
    await expect(capturedFacade!.invalidateDevices!('scope-beta', ['dev-beta'])).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
    const afterBetaFlush = JSON.parse(await readFile(multiStateFile, 'utf8')) as { registrations: Array<{ deviceId: string }> }
    expect(afterBetaFlush.registrations.map(r => r.deviceId)).toEqual(['dev-alpha'])

    // Now mount Host while scope-alpha is still queued: Web Push MUST mount cleanly AND scope-alpha flushes and clears!
    const firstCoordinator = liveCoordinator
    const providerMulti = await mountedMulti.installPushHostServices()
    await providerMulti.registered
    // Projection registration can precede the new coordinator. It attaches APNs only after the deferred purge.
    await vi.waitFor(() => {
      expect(liveCoordinator !== firstCoordinator && liveCoordinator?.hasApns).toBe(true)
    }, { timeout: APNS_WIN_WAIT_TIMEOUT_MS })
    const webMulti = JSON.parse(await readFile(join(dirMulti, 'mobile-push', 'push-state.json'), 'utf8')) as { keys?: { fingerprint: string } }
    expect(webMulti.keys?.fingerprint).toMatch(/^[0-9a-f]{64}$/u)
    const finalApns = JSON.parse(await readFile(multiStateFile, 'utf8')) as { registrations: unknown[] }
    expect(finalApns.registrations).toEqual([])
    await providerMulti.dispose()
  }, APNS_WIN_LONG_TEST_TIMEOUT_MS)

  it('keeps unstarted Web Push revocations for the next Host when teardown interrupts a multi-scope flush', async () => {
    let facade: PushGatewayService | undefined
    const start = MobileAccessGateway.prototype.start
    vi.spyOn(MobileAccessGateway.prototype, 'start').mockImplementation(function (this: MobileAccessGateway) {
      facade = (this as unknown as { pushGateway: PushGatewayService }).pushGateway
      return start.call(this)
    })
    const attach = vi.spyOn(PushDelivery.prototype, 'attachOrigin')
    const close = vi.spyOn(PushDelivery.prototype, 'close')
    const mounted = await mount(true, 3080, {}, 'admitted-peer', [], true, false, true)
    const wait = { timeout: APNS_WIN_WAIT_TIMEOUT_MS }
    await vi.waitFor(() => expect(attach).toHaveBeenCalledTimes(1), wait)
    const release = deferredSignal()
    const purge = PushRegistry.prototype.purgeDevices
    const purges = vi.spyOn(PushRegistry.prototype, 'purgeDevices')
      .mockRejectedValueOnce(new Error('first purge failed'))
      .mockImplementationOnce(async function (this: PushRegistry, scope, ids) {
        await release.promise
        await purge.call(this, scope, ids)
      })
    await expect(facade!.invalidateDevices!('scope-a', ['a'])).rejects.toThrow('first purge failed')
    const flushing = facade!.invalidateDevices!('scope-b', ['b'])
    void flushing.catch(() => undefined)
    let disposing: Promise<void> | undefined
    try {
      await vi.waitFor(() => expect(purges).toHaveBeenCalledTimes(2), wait)
      disposing = mounted.disposeInitialScopedPushHost!()
      void disposing.catch(() => undefined)
      await vi.waitFor(() => expect(close).toHaveBeenCalled(), wait)
    } finally {
      release.resolve()
      await Promise.allSettled([flushing, disposing])
    }
    await disposing
    await expect(flushing).rejects.toThrow('push_unavailable')
    expect(purges.mock.calls).toEqual([['scope-a', ['a']], ['scope-a', ['a']]])
    const next = await mounted.installPushHostServices()
    await vi.waitFor(() => expect(attach).toHaveBeenCalledTimes(2), wait)
    expect(purges.mock.calls.slice(2)).toEqual([['scope-b', ['b']]])
    await next.dispose()
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('resolves an operator-trusted symlinked state root parent while refusing symlinked mobile-push subdirs and leaves', async () => {
    const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const desktopMarker = { [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER }
    const key1 = syntheticApnsKeyPair()
    const outer = await mkdtemp(join(tmpdir(), 'dsh-mobile-apns-dirsafe-'))
    temporaryDirectories.push(outer)
    const realProfile = join(outer, 'real-profile')
    const symlinkedProfile = join(outer, 'linked-profile')
    const realStateDir = join(realProfile, 'mobile-access')
    const stateDirViaSymlinkedProfile = join(symlinkedProfile, 'mobile-access')
    await mkdir(realStateDir, { recursive: true, mode: 0o700 })
    await symlink(realProfile, symlinkedProfile, process.platform === 'win32' ? 'junction' : 'dir')

    // 1. Operator-trusted symlinked DSH profile parent resolves cleanly so APNs works!
    expect(await resolveTrustedStateDirectory(stateDirViaSymlinkedProfile)).toBe(await realpath(realStateDir))
    const mountedGood = await mount(false, 3080, {
      stateFile: join(stateDirViaSymlinkedProfile, 'devices.json'),
      controlFile: join(stateDirViaSymlinkedProfile, 'control.json'),
      customCssFile: join(stateDirViaSymlinkedProfile, 'mobile.css'),
      customScriptFile: join(stateDirViaSymlinkedProfile, 'mobile.js'),
    }, 'admitted-peer')
    const saveGood = await invoke(mountedGood.route, 'POST', '/api/mobile-access/push/apns', JSON.stringify({
      teamId: 'TEAM000001',
      keyId: 'KEY0000001',
      bundleId: 'io.example.dshmobile',
      environment: 'auto',
      p8PrivateKey: key1.privateKeyPem,
    }), '127.0.0.1', desktopMarker, '127.0.0.1', owner)
    expect(saveGood.status).toBe(200)
    await mountedGood.context.fiber.dispose()

    // 2. Symlinked mobile-push subdir MUST be refused without writing to its target!
    const badSubdirRoot = join(outer, 'bad-subdir-state')
    const escapedTarget = join(outer, 'escaped-subdir')
    await mkdir(badSubdirRoot, { recursive: true, mode: 0o700 })
    await mkdir(escapedTarget, { recursive: true, mode: 0o700 })
    await symlink(escapedTarget, join(badSubdirRoot, 'mobile-push'), process.platform === 'win32' ? 'junction' : 'dir')
    const mountedBadSubdir = await mount(false, 3080, {
      stateFile: join(badSubdirRoot, 'devices.json'),
      controlFile: join(badSubdirRoot, 'control.json'),
      customCssFile: join(badSubdirRoot, 'mobile.css'),
      customScriptFile: join(badSubdirRoot, 'mobile.js'),
    }, 'admitted-peer')
    const getBadSubdir = await invoke(mountedBadSubdir.route, 'GET', '/api/mobile-access/push/apns', '', '127.0.0.1', {}, '127.0.0.1', owner)
    expect(getBadSubdir.status).toBe(503)
    expect(JSON.parse(getBadSubdir.body)).toEqual({ error: 'apns_admin_unavailable' })
    const postBadSubdir = await invoke(mountedBadSubdir.route, 'POST', '/api/mobile-access/push/apns', JSON.stringify({
      teamId: 'TEAM000001',
      keyId: 'KEY0000001',
      bundleId: 'io.example.dshmobile',
      environment: 'auto',
      p8PrivateKey: key1.privateKeyPem,
    }), '127.0.0.1', desktopMarker, '127.0.0.1', owner)
    expect(postBadSubdir.status).toBe(503)
    expect(JSON.parse(postBadSubdir.body)).toEqual({ error: 'apns_admin_unavailable' })
    await expect(readFile(join(escapedTarget, 'apns-config.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await mountedBadSubdir.context.fiber.dispose()

    // 3. Symlinked apns-config.json leaf MUST be refused without reading or overwriting its target!
    const tryFileSymlink = async (target: string, linkPath: string): Promise<boolean> => {
      try {
        await symlink(target, linkPath)
        return true
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) return false
        throw error
      }
    }
    const badLeafRoot = join(outer, 'bad-leaf-state')
    const escapedLeaf = join(outer, 'escaped-leaf.json')
    await mkdir(join(badLeafRoot, 'mobile-push'), { recursive: true, mode: 0o700 })
    await writeFile(escapedLeaf, 'sentinel-untouched', { mode: 0o600 })
    if (await tryFileSymlink(escapedLeaf, join(badLeafRoot, 'mobile-push', 'apns-config.json'))) {
      const mountedBadLeaf = await mount(false, 3080, {
        stateFile: join(badLeafRoot, 'devices.json'),
        controlFile: join(badLeafRoot, 'control.json'),
        customCssFile: join(badLeafRoot, 'mobile.css'),
        customScriptFile: join(badLeafRoot, 'mobile.js'),
      }, 'admitted-peer')
      const getBadLeaf = await invoke(mountedBadLeaf.route, 'GET', '/api/mobile-access/push/apns', '', '127.0.0.1', {}, '127.0.0.1', owner)
      expect(getBadLeaf.status).toBe(503)
      expect(JSON.parse(getBadLeaf.body)).toEqual({ error: 'apns_admin_unavailable' })
      const postBadLeaf = await invoke(mountedBadLeaf.route, 'POST', '/api/mobile-access/push/apns', JSON.stringify({
        teamId: 'TEAM000001',
        keyId: 'KEY0000001',
        bundleId: 'io.example.dshmobile',
        environment: 'auto',
        p8PrivateKey: key1.privateKeyPem,
      }), '127.0.0.1', desktopMarker, '127.0.0.1', owner)
      expect(postBadLeaf.status).toBe(503)
      expect(await readFile(escapedLeaf, 'utf8')).toBe('sentinel-untouched')
      await mountedBadLeaf.context.fiber.dispose()
    }

    // 4. Symlinked apns-registrations.json leaf MUST also be refused without reading or overwriting its target!
    const badRegLeafRoot = join(outer, 'bad-reg-leaf-state')
    const escapedRegLeaf = join(outer, 'escaped-reg-leaf.json')
    await mkdir(join(badRegLeafRoot, 'mobile-push'), { recursive: true, mode: 0o700 })
    await writeFile(escapedRegLeaf, 'sentinel-reg-untouched', { mode: 0o600 })
    if (await tryFileSymlink(escapedRegLeaf, join(badRegLeafRoot, 'mobile-push', 'apns-registrations.json'))) {
      const mountedBadRegLeaf = await mount(false, 3080, {
        stateFile: join(badRegLeafRoot, 'devices.json'),
        controlFile: join(badRegLeafRoot, 'control.json'),
        customCssFile: join(badRegLeafRoot, 'mobile.css'),
        customScriptFile: join(badRegLeafRoot, 'mobile.js'),
      }, 'admitted-peer')
      const getBadRegLeaf = await invoke(mountedBadRegLeaf.route, 'GET', '/api/mobile-access/push/apns', '', '127.0.0.1', {}, '127.0.0.1', owner)
      expect(getBadRegLeaf.status).toBe(503)
      expect(JSON.parse(getBadRegLeaf.body)).toEqual({ error: 'apns_admin_unavailable' })
      const postBadRegLeaf = await invoke(mountedBadRegLeaf.route, 'POST', '/api/mobile-access/push/apns', JSON.stringify({
        teamId: 'TEAM000001',
        keyId: 'KEY0000001',
        bundleId: 'io.example.dshmobile',
        environment: 'auto',
        p8PrivateKey: key1.privateKeyPem,
      }), '127.0.0.1', desktopMarker, '127.0.0.1', owner)
      expect(postBadRegLeaf.status).toBe(503)
      expect(await readFile(escapedRegLeaf, 'utf8')).toBe('sentinel-reg-untouched')
      await mountedBadRegLeaf.context.fiber.dispose()
    }
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('does not drop a second APNs recovery when an earlier recovery attempt fails while in flight', async () => {
    const ownerPeer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const desktopMarker = { [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER }
    const key1 = syntheticApnsKeyPair()
    const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-apns-recovery-rerun-'))
    temporaryDirectories.push(dir)
    const canonicalDir = await realpath(dir)
    const pushDir = join(canonicalDir, 'mobile-push')
    const configFile = join(pushDir, 'apns-config.json')
    await writeApnsPrivateFile(configFile, '{not json', 16_384)

    const mounted = await mount(true, 3080, {
      stateFile: join(dir, 'devices.json'),
      controlFile: join(dir, 'control.json'),
      customCssFile: join(dir, 'mobile.css'),
      customScriptFile: join(dir, 'mobile.js'),
    }, 'admitted-peer', [], false, false, true)

    const control = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control', '', '127.0.0.1', {}, '127.0.0.1', ownerPeer)
    const origin = responseString(JSON.parse(control.body) as Record<string, unknown>, 'origin')
    const port = Number(new URL(origin).port)
    const opened = await invoke(mounted.route, 'POST', '/api/mobile-access/lan/pairing/open', '{}', '127.0.0.1', desktopMarker, '127.0.0.1', ownerPeer)
    const paired = await mobileGatewayRequest(port, origin, '/mobile-access/auth/pair', {
      method: 'POST', body: { token: responseString(JSON.parse(opened.body) as Record<string, unknown>, 'token') },
    })
    expect(paired.status).toBe(201)
    const cookie = paired.headers['set-cookie']?.map(value => value.split(';', 1)[0]).find(value => value?.startsWith(`${SESSION_COOKIE}=`))
    if (cookie === undefined) throw new Error('Owned pairing did not issue a short session cookie')

    const provider = await mounted.installPushHostServices()
    await provider.registered
    await vi.waitFor(async () => {
      const before = await mobileGatewayRequest(port, origin, '/mobile-access/push/config?installationId=11111111-1111-4111-8111-111111111111', { cookie })
      expect(before.status).toBe(200)
      expect(before.body).toMatchObject({ available: true })
    }, { timeout: APNS_WIN_WAIT_TIMEOUT_MS })

    // Write a valid APNs config so GET /push/apns triggers onRecovered.
    await new ApnsConfigStore(configFile).save({
      version: 1,
      teamId: 'TEAM000001',
      keyId: 'KEY0000001',
      bundleId: 'io.example.dshmobile',
      environment: 'auto',
      p8PrivateKey: key1.privateKeyPem,
    })

    const origStart = ApnsDelivery.prototype.start
    let startAttempts = 0
    const releaseStart1 = deferredSignal<void>()
    vi.spyOn(ApnsDelivery.prototype, 'start').mockImplementation(async function (this: ApnsDelivery) {
      startAttempts += 1
      if (startAttempts === 1) {
        await releaseStart1.promise
        throw new Error('transient_recovery_start_failure')
      }
      return origStart.call(this)
    })

    const responses: number[] = []
    const refresh = () => invoke(mounted.route, 'GET', '/api/mobile-access/push/apns', '', '127.0.0.1', {}, '127.0.0.1', ownerPeer)
      .then(response => { responses.push(response.status) })
    const requests = [refresh()]
    void requests[0]!.catch(() => undefined)
    try {
      await vi.waitFor(() => expect(startAttempts).toBe(1), { timeout: APNS_WIN_WAIT_TIMEOUT_MS })
      // The storage response must not wait for the held Host observation.
      await vi.waitFor(() => expect(responses).toEqual([200]), { timeout: APNS_WIN_WAIT_TIMEOUT_MS })
      const configHardLink = join(pushDir, 'apns-config-lock.json')
      await link(configFile, configHardLink)
      try {
        const fault = await invoke(mounted.route, 'POST', '/api/mobile-access/push/apns', JSON.stringify({
          teamId: 'TEAM000001', keyId: 'KEY0000002', bundleId: 'io.example.dshmobile', environment: 'auto',
        }), '127.0.0.1', desktopMarker, '127.0.0.1', ownerPeer)
        expect(fault.status).toBe(503)
      } finally {
        await unlink(configHardLink)
      }
      const recovery2 = refresh()
      requests.push(recovery2)
      void recovery2.catch(() => undefined)
      await vi.waitFor(() => expect(responses).toEqual([200, 200]), { timeout: APNS_WIN_WAIT_TIMEOUT_MS })
      expect(startAttempts).toBe(1)
    } finally {
      releaseStart1.resolve()
      await Promise.allSettled(requests)
    }
    await Promise.all(requests)
    await vi.waitFor(async () => {
      const phoneApns = await mobileGatewayRequest(port, origin, '/mobile-access/push/apns/config?installationId=11111111-1111-4111-8111-111111111111', { cookie })
      expect(phoneApns.status).toBe(200)
      expect(phoneApns.body).toEqual({ available: true, configured: true, ownerGeneration: 0 })
    }, { timeout: APNS_WIN_WAIT_TIMEOUT_MS })
    expect(startAttempts).toBe(2)
    await provider.dispose()
    await mounted.context.fiber.dispose()
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('awaits an in-flight APNs recovery candidate before Host teardown and plugin unload complete', async () => {
    const ownerPeer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const key1 = syntheticApnsKeyPair()
    const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-apns-teardown-race-'))
    temporaryDirectories.push(dir)
    const canonicalDir = await realpath(dir)
    const pushDir = join(canonicalDir, 'mobile-push')
    const configFile = join(pushDir, 'apns-config.json')
    await writeApnsPrivateFile(configFile, '{not json', 16_384)

    const mounted = await mount(false, 3080, {
      stateFile: join(dir, 'devices.json'),
      controlFile: join(dir, 'control.json'),
      customCssFile: join(dir, 'mobile.css'),
      customScriptFile: join(dir, 'mobile.js'),
    }, 'admitted-peer', [], false, false, true)

    const providerA = await mounted.installPushHostServices()
    await providerA.registered
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(join(dir, 'mobile-push', 'push-state.json'), 'utf8'))).toMatchObject({ version: 1 })
    }, { timeout: APNS_WIN_WAIT_TIMEOUT_MS })

    await new ApnsConfigStore(configFile).save({
      version: 1,
      teamId: 'TEAM000001',
      keyId: 'KEY0000001',
      bundleId: 'io.example.dshmobile',
      environment: 'auto',
      p8PrivateKey: key1.privateKeyPem,
    })

    const events: string[] = []
    const origStart = ApnsDelivery.prototype.start
    const origDeliveryClose = ApnsDelivery.prototype.close
    const origSenderClose = ApnsSender.prototype.close
    const origRegistryClose = ApnsRegistry.prototype.close
    const candidateStartEntered = deferredSignal<void>()
    const releaseCandidateStart = deferredSignal<void>()
    vi.spyOn(ApnsDelivery.prototype, 'start').mockImplementation(async function (this: ApnsDelivery) {
      await origStart.call(this)
      candidateStartEntered.resolve()
      await releaseCandidateStart.promise
    })
    vi.spyOn(ApnsDelivery.prototype, 'close').mockImplementation(async function (this: ApnsDelivery) {
      events.push('candidate-close')
      return origDeliveryClose.call(this)
    })
    vi.spyOn(ApnsSender.prototype, 'close').mockImplementation(async function (this: ApnsSender) {
      events.push('apns-sender-close')
      return origSenderClose.call(this)
    })
    vi.spyOn(ApnsRegistry.prototype, 'close').mockImplementation(async function (this: ApnsRegistry) {
      events.push('apns-registry-close')
      return origRegistryClose.call(this)
    })
    vi.mocked(providerA.projectionDisposer).mockImplementation(() => {
      events.push('host-observer-dispose')
    })

    const recoveryReq = invoke(mounted.route, 'GET', '/api/mobile-access/push/apns', '', '127.0.0.1', {}, '127.0.0.1', ownerPeer)
    await candidateStartEntered.promise

    let hostDisposed = false
    const disposingHost = providerA.dispose().then(() => { hostDisposed = true })
    let unloaded = false
    let unloading: Promise<void> | undefined
    try {
      await new Promise<void>(resolve => setImmediate(resolve))
      // Host teardown cancels the candidate synchronously while waiting for start() to settle before closing Host or returning.
      expect(hostDisposed).toBe(false)
      expect(events).toEqual(['candidate-close'])
      unloading = mounted.context.fiber.dispose().then(() => { unloaded = true })
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(unloaded).toBe(false)
      expect(events).toEqual(['candidate-close'])
    } finally {
      releaseCandidateStart.resolve()
    }
    await disposingHost
    await unloading
    await recoveryReq

    expect(events).toContain('candidate-close')
    expect(events).toContain('host-observer-dispose')
    expect(events).toContain('apns-sender-close')
    expect(events).toContain('apns-registry-close')
    expect(events.indexOf('candidate-close')).toBeLessThan(events.indexOf('host-observer-dispose'))
    expect(events.indexOf('candidate-close')).toBeLessThan(events.indexOf('apns-sender-close'))
    expect(events.indexOf('candidate-close')).toBeLessThan(events.indexOf('apns-registry-close'))
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('withdraws APNs consent once when logout spans late APNs attachment, and during Host teardown', async () => {
    const ownerPeer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const desktopMarker = { [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER }
    const key1 = syntheticApnsKeyPair()
    const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-apns-logout-swap-'))
    temporaryDirectories.push(dir)
    const canonicalDir = await realpath(dir)
    const pushDir = join(canonicalDir, 'mobile-push')
    const configFile = join(pushDir, 'apns-config.json')
    const stateFile = join(pushDir, 'apns-registrations.json')
    const scope = join(dir, 'devices.json')
    const apnsCfg: ApnsConfig = {
      version: 1, teamId: 'TEAM000001', keyId: 'KEY0000001', bundleId: 'io.example.dshmobile', environment: 'auto', p8PrivateKey: key1.privateKeyPem,
    }
    await writeApnsPrivateFile(configFile, '{not json', 16_384)

    let capturedFacade: { logout: (owner: PushOwner) => Promise<void> } | undefined
    const origGwStart = MobileAccessGateway.prototype.start
    vi.spyOn(MobileAccessGateway.prototype, 'start').mockImplementation(function (this: MobileAccessGateway) {
      capturedFacade = (this as unknown as { pushGateway?: typeof capturedFacade }).pushGateway
      return origGwStart.call(this)
    })
    const mounted = await mount(true, 3080, {
      stateFile: scope,
      controlFile: join(dir, 'control.json'),
      customCssFile: join(dir, 'mobile.css'),
      customScriptFile: join(dir, 'mobile.js'),
    }, 'admitted-peer', [], false, false, true)
    expect(capturedFacade).toBeDefined()

    const control = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control', '', '127.0.0.1', {}, '127.0.0.1', ownerPeer)
    const origin = responseString(JSON.parse(control.body) as Record<string, unknown>, 'origin')
    const port = Number(new URL(origin).port)
    const opened = await invoke(mounted.route, 'POST', '/api/mobile-access/lan/pairing/open', '{}', '127.0.0.1', desktopMarker, '127.0.0.1', ownerPeer)
    const paired = await mobileGatewayRequest(port, origin, '/mobile-access/auth/pair', {
      method: 'POST', body: { token: responseString(JSON.parse(opened.body) as Record<string, unknown>, 'token') },
    })
    expect(paired.status).toBe(201)
    const deviceId = responseString(paired.body, 'deviceId')
    const pushOwner: PushOwner = { scopeId: scope, deviceId, origin }

    // Seed an enabled APNs registration for pushOwner while config is still corrupt so Host starts Web-Push-only (hasApns=false).
    const seeder = new ApnsRegistry(stateFile)
    await seeder.initialize()
    await seeder.upsert(pushOwner, {
      installationId: 'inst-swap', deviceToken: syntheticDeviceToken('swap'), bundleId: 'io.example.dshmobile',
      environment: 'sandbox', locale: 'en', preferences: APNS_ALL_PREFERENCES,
    }, apnsCfg)
    await seeder.close()

    let liveCoordinator: PushGatewayCoordinator | undefined
    let holdAuthorization = false
    let authorizationEntered = false
    const releaseAuthorization = deferredSignal()
    const attachOrigin = PushGatewayCoordinator.prototype.attachOrigin
    vi.spyOn(PushGatewayCoordinator.prototype, 'attachOrigin').mockImplementation(function (this: PushGatewayCoordinator, binding) {
      liveCoordinator = this
      return attachOrigin.call(this, { ...binding, authorizedDevices: async () => {
        if (holdAuthorization) {
          holdAuthorization = false
          authorizationEntered = true
          await releaseAuthorization.promise
        }
        return binding.authorizedDevices()
      } })
    })
    const provider = await mounted.installPushHostServices()
    await provider.registered
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(join(dir, 'mobile-push', 'push-state.json'), 'utf8'))).toMatchObject({ version: 1 })
    }, { timeout: APNS_WIN_WAIT_TIMEOUT_MS })

    // Hold recovery until Web-only logout has started its authorization read.
    await new ApnsConfigStore(configFile).save(apnsCfg)
    const origStart = ApnsDelivery.prototype.start
    let recoveryStartEntered = false
    const releaseRecoveryStart = deferredSignal<void>()
    vi.spyOn(ApnsDelivery.prototype, 'start').mockImplementationOnce(async function (this: ApnsDelivery) {
      await origStart.call(this)
      recoveryStartEntered = true
      await releaseRecoveryStart.promise
    })

    const recoveryReq = invoke(mounted.route, 'GET', '/api/mobile-access/push/apns', '', '127.0.0.1', {}, '127.0.0.1', ownerPeer)
    void recoveryReq.catch(() => undefined)
    let spanningLogout: Promise<void> | undefined
    try {
      await vi.waitFor(() => expect(recoveryStartEntered).toBe(true), { timeout: APNS_WIN_WAIT_TIMEOUT_MS })
      holdAuthorization = true
      const registryLogout = vi.spyOn(ApnsRegistry.prototype, 'logout')
      spanningLogout = capturedFacade!.logout(pushOwner)
      void spanningLogout.catch(() => undefined)
      await vi.waitFor(() => expect(authorizationEntered).toBe(true), { timeout: APNS_WIN_WAIT_TIMEOUT_MS })
      expect(liveCoordinator?.hasApns).toBe(false)
      releaseRecoveryStart.resolve()
      expect((await recoveryReq).status).toBe(200)
      // Admin GET reports storage readiness, not optional Host attachment.
      await vi.waitFor(() => expect(liveCoordinator?.hasApns).toBe(true), { timeout: APNS_WIN_WAIT_TIMEOUT_MS })
      releaseAuthorization.resolve()
      await spanningLogout
      expect(registryLogout).toHaveBeenCalledTimes(1)
    } finally {
      releaseRecoveryStart.resolve()
      releaseAuthorization.resolve()
      await Promise.allSettled([recoveryReq, spanningLogout])
    }
    const persistedAfterSwap = JSON.parse(await readFile(stateFile, 'utf8')) as { registrations: Array<{ enabled: boolean }> }
    expect(persistedAfterSwap.registrations[0]?.enabled).toBe(false)

    // Re-enroll active APNs consent, then tear down Host (coordinator -> undefined) in the microtask before logout resumes:
    // MUST NOT retain the detached coordinator; MUST withdraw active APNs consent via plugin-owned apnsOwner while Web Push teardown still fails closed.
    const reenrollRes = await mobileGatewayRequest(port, origin, '/mobile-access/push/apns/enroll', {
      method: 'POST',
      body: {
        installationId: '22222222-2222-4222-8222-222222222222',
        deviceToken: syntheticDeviceToken('swap-re-enrolled'),
        bundleId: 'io.example.dshmobile',
        environment: 'sandbox',
        locale: 'en',
        preferences: APNS_ALL_PREFERENCES,
      },
      cookie: paired.headers['set-cookie']?.map(value => value.split(';', 1)[0]).find(value => value?.startsWith(`${SESSION_COOKIE}=`)) ?? '',
      csrf: responseString(paired.body, 'csrfToken'),
    })
    expect(reenrollRes.status).toBe(200)
    expect(liveCoordinator?.hasApns).toBe(true)
    const beforeTeardown = JSON.parse(await readFile(stateFile, 'utf8')) as { registrations: Array<{ installationId: string; enabled: boolean }> }
    expect(beforeTeardown.registrations.find(row => row.installationId === '22222222-2222-4222-8222-222222222222')?.enabled).toBe(true)

    const managerLogoutSpy = vi.spyOn(ApnsOwnerManager.prototype, 'logout')
    const disposing = provider.dispose()
    const teardownLogout = capturedFacade!.logout(pushOwner)
    await expect(teardownLogout).rejects.toThrow('push_unavailable')
    await disposing
    expect(managerLogoutSpy).toHaveBeenCalledTimes(1)
    const persistedAfterTeardown = JSON.parse(await readFile(stateFile, 'utf8')) as { registrations: Array<{ installationId: string; enabled: boolean }> }
    expect(persistedAfterTeardown.registrations.find(row => row.installationId === '22222222-2222-4222-8222-222222222222')?.enabled).toBe(false)
    await mounted.context.fiber.dispose()
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('cancels an unpublished recovery ApnsDelivery candidate synchronously on Host teardown before a held Host reconcile deletes pending intents', async () => {
    const ownerPeer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const key1 = syntheticApnsKeyPair()
    const dir = await mkdtemp(join(tmpdir(), 'dsh-mobile-apns-reconcile-cancel-'))
    temporaryDirectories.push(dir)
    const canonicalDir = await realpath(dir)
    const pushDir = join(canonicalDir, 'mobile-push')
    const configFile = join(pushDir, 'apns-config.json')
    const stateFile = join(pushDir, 'apns-registrations.json')
    const scope = join(dir, 'devices.json')
    const apnsCfg: ApnsConfig = {
      version: 1, teamId: 'TEAM000001', keyId: 'KEY0000001', bundleId: 'io.example.dshmobile', environment: 'auto', p8PrivateKey: key1.privateKeyPem,
    }
    await writeApnsPrivateFile(configFile, '{not json', 16_384)

    // Seed a valid APNs registration and a pending committed-outcome intent that real #reconcilePending() will reconcile against sessionQuery.
    const seeder = new ApnsRegistry(stateFile)
    await seeder.initialize()
    const pushOwner: PushOwner = { scopeId: scope, deviceId: 'dev-reconcile', origin: 'https://reconcile.example.test' }
    const enrolled = await seeder.upsert(pushOwner, {
      installationId: 'inst-reconcile',
      deviceToken: syntheticDeviceToken('reconcile-tok'),
      bundleId: 'io.example.dshmobile',
      environment: 'sandbox',
      locale: 'en',
      preferences: APNS_ALL_PREFERENCES,
    }, apnsCfg)
    const now = Date.now()
    await seeder.transaction(state => ({
      ...state,
      pending: [{
        id: 'pending-reconcile-1',
        key: { ...pushOwner, installationId: 'inst-reconcile' },
        source: {
          sourceId: 'src-reconcile-1',
          sessionId: 'sess-reconcile-target',
          targetSessionId: 'sess-reconcile-target',
          category: 'response',
          createdAt: now,
          expiresAt: now + 600_000,
          lifetime: 'committed',
          turn: 1,
        },
        ownerGeneration: enrolled.ownerGeneration,
        recipientGeneration: enrolled.registration.generation,
        attempts: 0,
        nextAttemptAt: now + 600_000,
      }],
    }))
    await seeder.close()

    const mounted = await mount(false, 3080, {
      stateFile: scope,
      controlFile: join(dir, 'control.json'),
      customCssFile: join(dir, 'mobile.css'),
      customScriptFile: join(dir, 'mobile.js'),
    }, 'admitted-peer', [], false, false, true)

    // Install scoped PushHost services whose REAL sessionQuery.observeSession holds our pending intent's reconcile and returns SESSION_QUERY_SESSION_NOT_FOUND ('stale').
    const reconcileEntered = deferredSignal<void>()
    const releaseReconcile = deferredSignal<void>()
    const projectionDisposer = vi.fn()
    const registered = deferredSignal<void>()
    const providerFiber = mounted.context.plugin({
      name: 'test-push-host-reconcile-cancel',
      apply: hostContext => {
        hostContext.provide('userQuestions', { pending: () => [] } as never)
        hostContext.provide('approval', {} as never)
        hostContext.provide('sessionProjections', {
          stateOf: () => undefined,
          snapshot: () => ({ asOfSeq: 0, values: {} }),
          register: () => {
            registered.resolve()
            return projectionDisposer
          },
        } as never)
        hostContext.provide('sessionQuery', {
          observeSession: async (sessionId: string) => {
            if (sessionId === 'sess-reconcile-target') {
              reconcileEntered.resolve()
              await releaseReconcile.promise
              throw Object.assign(new Error('session gone'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
            }
            return { source: 'prepared', [Symbol.dispose]: () => undefined }
          },
        } as never)
        hostContext.provide('agents', { get: () => undefined, list: () => [], roots: () => [], isOwnedBy: () => false } as never)
      },
    })
    await providerFiber
    await registered.promise
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(join(dir, 'mobile-push', 'push-state.json'), 'utf8'))).toMatchObject({ version: 1 })
    }, { timeout: APNS_WIN_WAIT_TIMEOUT_MS })

    // Restore valid APNs config and trigger recovery; real ApnsDelivery.start() -> #reconcilePending() pauses inside observeSession.
    await new ApnsConfigStore(configFile).save(apnsCfg)
    const closeSpy = vi.spyOn(ApnsDelivery.prototype, 'close')
    const recoveryReq = invoke(mounted.route, 'GET', '/api/mobile-access/push/apns', '', '127.0.0.1', {}, '127.0.0.1', ownerPeer)
    await reconcileEntered.promise

    let hostDisposed = false
    const disposing = providerFiber.dispose().then(() => { hostDisposed = true })
    try {
      await new Promise<void>(resolve => setImmediate(resolve))
      // Host teardown awaits the non-abortable reconcile proof, but MUST have already closed the candidate synchronously.
      expect(hostDisposed).toBe(false)
      expect(closeSpy).toHaveBeenCalledTimes(1)
    } finally {
      releaseReconcile.resolve()
    }
    await disposing
    await recoveryReq

    // Single close call (no duplicate unawaited close) and the pending intent MUST NOT have been deleted by the cancelled candidate!
    expect(closeSpy).toHaveBeenCalledTimes(1)
    const afterDisk = JSON.parse(await readFile(stateFile, 'utf8')) as { pending: Array<{ id: string }> }
    expect(afterDisk.pending.map(row => row.id)).toEqual(['pending-reconcile-1'])
    await mounted.context.fiber.dispose()
  }, APNS_WIN_TEST_TIMEOUT_MS)
})

describe('LAN control route registration while APNs initialization is pending', () => {
  it('registers the admin route immediately, decouples LAN/remote from APNs, and keeps shared websocket paths ungated', async () => {
    let releaseApns!: () => void
    const apnsHeld = new Promise<void>(resolve => { releaseApns = resolve })
    let releaseLan!: () => void
    const lanHeld = new Promise<void>(resolve => { releaseLan = resolve })
    let releaseRemote!: () => void
    const remoteHeld = new Promise<void>(resolve => { releaseRemote = resolve })
    const initializeApnsOriginal = ApnsOwnerManager.prototype.initialize
    const initializeApnsSpy = vi.spyOn(ApnsOwnerManager.prototype, 'initialize')
      .mockImplementation(async function (this: ApnsOwnerManager) {
        await apnsHeld
        return initializeApnsOriginal.call(this)
      })
    const initializeLanOriginal = MobileAccessGatewayController.prototype.initialize
    const initializeLanSpy = vi.spyOn(MobileAccessGatewayController.prototype, 'initialize')
      .mockImplementation(async function (this: MobileAccessGatewayController) {
        await lanHeld
        return initializeLanOriginal.call(this)
      })
    const initializeFunnelOriginal = FunnelController.prototype.initialize
    const initializeFunnelSpy = vi.spyOn(FunnelController.prototype, 'initialize')
      .mockImplementation(async function (this: FunnelController, initialState) {
        await remoteHeld
        return initializeFunnelOriginal.call(this, initialState)
      })
    const statusOriginal = ApnsOwnerManager.prototype.status
    const statusSpy = vi.spyOn(ApnsOwnerManager.prototype, 'status')
      .mockImplementation(async function (this: ApnsOwnerManager, includeEditRevision = false) {
        return statusOriginal.call(this, includeEditRevision)
      })
    const wait = { timeout: APNS_WIN_WAIT_TIMEOUT_MS }
    try {
      let observedRoute: WebRoute | undefined
      let gatedEntered = 0
      const mountedPromise = mount(false, 3080, {}, 'admitted-peer', [], false, false, false, false, false,
        undefined, undefined, undefined, route => {
          observedRoute = route
          const originalHandler = route.handler
          route.handler = async (...args) => {
            const [request] = args
            const pathname = new URL(request.url ?? '/', 'http://x').pathname
            if (pathname === '/api/mobile-access/push/apns'
              || pathname === '/api/mobile-access/lan/control'
              || pathname === '/api/mobile-access/remote/provider') {
              gatedEntered += 1
            }
            return originalHandler.call(route, ...args)
          }
        })
      mountedPromise.catch(() => {})
      await vi.waitFor(() => {
        expect(initializeApnsSpy).toHaveBeenCalledTimes(1)
        expect(initializeLanSpy).toHaveBeenCalledTimes(1)
      }, wait)
      // The route must be registered while startup initialization is still held;
      // otherwise DSH WebServer answers 404 and this assertion fails.
      expect(observedRoute).toBeDefined()
      const route = observedRoute!
      const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }

      // Unauthenticated requests fail immediately with 401 instead of blocking on startup.
      const unauth = await invoke(route, 'GET', '/api/mobile-access/push/apns', '', '127.0.0.1', {}, '127.0.0.1')
      expect(unauth.status).toBe(401)

      // Pre-loaded shared WebSocket policy remains readable while APNs, LAN, and remote are all held.
      const wsPathsRes = await invoke(route, 'GET', '/api/mobile-access/remote/websocket-paths', '', '127.0.0.1', {}, '127.0.0.1', owner)
      expect(wsPathsRes.status).toBe(200)
      expect(Array.isArray(JSON.parse(wsPathsRes.body).paths)).toBe(true)

      const apns = invoke(route, 'GET', '/api/mobile-access/push/apns', '', '127.0.0.1', {}, '127.0.0.1', owner)
      const control = invoke(route, 'GET', '/api/mobile-access/lan/control', '', '127.0.0.1', {}, '127.0.0.1', owner)
      const provider = invoke(
        route,
        'POST',
        '/api/mobile-access/remote/provider',
        JSON.stringify({ provider: 'frp' }),
        '127.0.0.1',
        undefined,
        '127.0.0.1',
        owner,
      )
      let apnsSettled = false
      let controlSettled = false
      let providerSettled = false
      void apns.then(() => { apnsSettled = true }, () => { apnsSettled = true })
      void control.then(() => { controlSettled = true }, () => { controlSettled = true })
      void provider.then(() => { providerSettled = true }, () => { providerSettled = true })
      // gatedEntered === 4 accounts for the unauth APNs request plus the 3 gated requests.
      await vi.waitFor(() => expect(gatedEntered).toBeGreaterThanOrEqual(4), wait)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(apnsSettled).toBe(false)
      expect(controlSettled).toBe(false)
      expect(providerSettled).toBe(false)
      expect(statusSpy).not.toHaveBeenCalled()

      // Release LAN only while APNs and remote stay held: LAN responds 200 immediately.
      releaseLan()
      const controlRes = await control
      expect(controlRes.status).toBe(200)
      expect(JSON.parse(controlRes.body)).toEqual({ running: false, rebindSupported: false })
      await vi.waitFor(() => {
        expect(initializeFunnelSpy).toHaveBeenCalledTimes(1)
      }, wait)
      expect(apnsSettled).toBe(false)
      expect(providerSettled).toBe(false)

      // Release remote while APNs stays held: provider selection succeeds with 200.
      releaseRemote()
      const providerRes = await provider
      expect(providerRes.status).toBe(200)
      expect(JSON.parse(providerRes.body).provider).toBe('frp')
      expect(apnsSettled).toBe(false)

      // Release APNs: APNs answers with 200.
      releaseApns()
      expect((await apns).status).toBe(200)
      expect(statusSpy).toHaveBeenCalledTimes(1)

      const mounted = await mountedPromise
      await mounted.context.fiber.dispose()
      await new Promise<void>(resolve => setImmediate(resolve))
    } finally {
      releaseApns()
      releaseLan()
      releaseRemote()
    }
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('rejects no-Host logout before entering the pending APNs initialization queue', async () => {
    const release = deferredSignal()
    const originalInitialize = ApnsOwnerManager.prototype.initialize
    const initialize = vi.spyOn(ApnsOwnerManager.prototype, 'initialize').mockImplementation(async function (this: ApnsOwnerManager) {
      await release.promise
      return originalInitialize.call(this)
    })
    const apnsLogout = vi.spyOn(ApnsOwnerManager.prototype, 'logout')
    let route: WebRoute | undefined
    const mounting = mount(true, 3080, {}, undefined, [], false, false, false, false, false,
      undefined, undefined, undefined, registered => { route = registered })
    void mounting.catch(() => undefined)
    try {
      await vi.waitFor(() => expect(initialize).toHaveBeenCalledTimes(1), { timeout: APNS_WIN_WAIT_TIMEOUT_MS })
      if (route === undefined) throw new Error('Missing LAN route during APNs startup')
      const { logout } = await pairForLogout(route)
      const result = await logout()
      expect(result.status).toBe(503)
      expect(result.body).toEqual({ error: 'push_unavailable' })
      expect(result.headers['set-cookie']).toBeUndefined()
      expect(apnsLogout).not.toHaveBeenCalled()
      release.resolve()
      await mounting
      expect(await logout()).toMatchObject({ status: 200, body: { loggedOut: true } })
      expect(apnsLogout).toHaveBeenCalledTimes(1)
    } finally {
      release.resolve()
      await mounting
    }
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('unregisters the route and wakes waiting requests with 503 when APNs initialization rejects', async () => {
    let rejectInitialization!: (error: Error) => void
    const initFailure = new Promise<void>((_resolve, reject) => { rejectInitialization = reject })
    const initializeSpy = vi.spyOn(ApnsOwnerManager.prototype, 'initialize')
      .mockImplementation(async () => { await initFailure })
    const wait = { timeout: APNS_WIN_WAIT_TIMEOUT_MS }
    try {
      let observedRoute: WebRoute | undefined
      let unregistered = false
      let entered = 0
      const mountedPromise = mount(false, 3080, {}, 'admitted-peer', [], false, false, false, false, false,
        undefined, undefined, undefined,
        route => {
          observedRoute = route
          const originalHandler = route.handler
          route.handler = async (...args) => {
            const [request] = args
            const pathname = new URL(request.url ?? '/', 'http://x').pathname
            if (pathname === '/api/mobile-access/push/apns'
              || pathname === '/api/mobile-access/release/update') {
              entered += 1
            }
            return originalHandler.call(route, ...args)
          }
        },
        () => { unregistered = true },
      )
      mountedPromise.catch(() => {})
      await vi.waitFor(() => {
        expect(initializeSpy).toHaveBeenCalledTimes(1)
      }, wait)
      expect(observedRoute).toBeDefined()
      const route = observedRoute!
      const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
      const apns = invoke(route, 'GET', '/api/mobile-access/push/apns', '', '127.0.0.1', {}, '127.0.0.1', owner)
      const update = invoke(route, 'POST', '/api/mobile-access/release/update', '{}', '127.0.0.1', undefined, '127.0.0.1', owner)
      let apnsSettled = false
      let updateSettled = false
      void apns.then(() => { apnsSettled = true }, () => { apnsSettled = true })
      void update.then(() => { updateSettled = true }, () => { updateSettled = true })
      await vi.waitFor(() => expect(entered).toBeGreaterThanOrEqual(2), wait)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(apnsSettled).toBe(false)
      expect(updateSettled).toBe(false)

      rejectInitialization(new Error('apns init boom'))
      await expect(mountedPromise).rejects.toThrow('apns init boom')
      expect(unregistered).toBe(true)
      const [apnsRes, updateRes] = await Promise.all([apns, update])
      expect(apnsRes.status).toBe(503)
      expect(JSON.parse(apnsRes.body)).toEqual({ error: 'unavailable' })
      expect(updateRes.status).toBe(503)
      expect(JSON.parse(updateRes.body)).toEqual({ error: 'unavailable' })
    } finally {
      rejectInitialization(new Error('cleanup'))
    }
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('unregisters immediately and wakes waiting requests with 503 when disposed during pending startup', async () => {
    let releaseApns!: () => void
    const apnsHeld = new Promise<void>(resolve => { releaseApns = resolve })
    let releaseLan!: () => void
    const lanHeld = new Promise<void>(resolve => { releaseLan = resolve })
    const initializeApnsOriginal = ApnsOwnerManager.prototype.initialize
    const initializeApnsSpy = vi.spyOn(ApnsOwnerManager.prototype, 'initialize')
      .mockImplementation(async function (this: ApnsOwnerManager) {
        await apnsHeld
        return initializeApnsOriginal.call(this)
      })
    const initializeLanOriginal = MobileAccessGatewayController.prototype.initialize
    const initializeLanSpy = vi.spyOn(MobileAccessGatewayController.prototype, 'initialize')
      .mockImplementation(async function (this: MobileAccessGatewayController) {
        await lanHeld
        return initializeLanOriginal.call(this)
      })
    const initializeFunnelSpy = vi.spyOn(FunnelController.prototype, 'initialize')
    const wait = { timeout: APNS_WIN_WAIT_TIMEOUT_MS }
    try {
      let observedRoute: WebRoute | undefined
      let observedContext: Context | undefined
      let unregistered = false
      let entered = 0
      const mountedPromise = mount(false, 3080, {}, 'admitted-peer', [], false, false, false, false, false,
        undefined, undefined, undefined,
        route => {
          observedRoute = route
          const originalHandler = route.handler
          route.handler = async (...args) => {
            const [request] = args
            const pathname = new URL(request.url ?? '/', 'http://x').pathname
            if (pathname === '/api/mobile-access/push/apns'
              || pathname === '/api/mobile-access/lan/control') {
              entered += 1
            }
            return originalHandler.call(route, ...args)
          }
        },
        () => { unregistered = true },
        context => { observedContext = context },
      )
      mountedPromise.catch(() => {})
      await vi.waitFor(() => {
        expect(initializeApnsSpy).toHaveBeenCalledTimes(1)
        expect(initializeLanSpy).toHaveBeenCalledTimes(1)
      }, wait)
      expect(observedRoute).toBeDefined()
      expect(observedContext).toBeDefined()
      const route = observedRoute!
      const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
      const apns = invoke(route, 'GET', '/api/mobile-access/push/apns', '', '127.0.0.1', {}, '127.0.0.1', owner)
      const control = invoke(route, 'GET', '/api/mobile-access/lan/control', '', '127.0.0.1', {}, '127.0.0.1', owner)
      let apnsSettled = false
      let controlSettled = false
      void apns.then(() => { apnsSettled = true }, () => { apnsSettled = true })
      void control.then(() => { controlSettled = true }, () => { controlSettled = true })
      await vi.waitFor(() => expect(entered).toBeGreaterThanOrEqual(2), wait)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(apnsSettled).toBe(false)
      expect(controlSettled).toBe(false)

      const disposePromise = observedContext!.fiber.dispose()
      await vi.waitFor(() => {
        expect(unregistered).toBe(true)
      }, wait)
      const [apnsRes, controlRes] = await Promise.all([apns, control])
      expect(apnsRes.status).toBe(503)
      expect(JSON.parse(apnsRes.body)).toEqual({ error: 'unavailable' })
      expect(controlRes.status).toBe(503)
      expect(JSON.parse(controlRes.body)).toEqual({ error: 'unavailable' })

      releaseApns()
      releaseLan()
      await disposePromise
      await mountedPromise.catch(() => {})
      expect(initializeFunnelSpy).not.toHaveBeenCalled()
    } finally {
      releaseApns()
      releaseLan()
    }
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('bounds awaitStartupGate on response close, peer abort, and timeout, and skips resolved gates', async () => {
    const resolved = createStartupGate()
    resolved.resolve()
    const resolvedRes = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false })
    await expect(awaitStartupGate(resolved, resolvedRes)).resolves.toBeUndefined()
    expect(resolvedRes.listenerCount('close')).toBe(0)

    const closeGate = createStartupGate()
    const closeRes = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false })
    const closeWait = awaitStartupGate(closeGate, closeRes, undefined, 5_000)
    closeRes.emit('close')
    await expect(closeWait).rejects.toMatchObject({ status: 503, code: 'unavailable' })
    expect(closeRes.listenerCount('close')).toBe(0)

    const abortGate = createStartupGate()
    const abortRes = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false })
    const controller = new AbortController()
    const abortWait = awaitStartupGate(abortGate, abortRes, controller.signal, 5_000)
    controller.abort()
    await expect(abortWait).rejects.toMatchObject({ status: 503, code: 'unavailable' })
    expect(abortRes.listenerCount('close')).toBe(0)

    const timeoutGate = createStartupGate()
    const timeoutRes = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false })
    await expect(awaitStartupGate(timeoutGate, timeoutRes, undefined, 30))
      .rejects.toMatchObject({ status: 503, code: 'unavailable' })
    expect(timeoutRes.listenerCount('close')).toBe(0)

    const rejectedGate = createStartupGate()
    rejectedGate.reject(new Error('boom'))
    const rejectedRes = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false })
    await expect(awaitStartupGate(rejectedGate, rejectedRes, undefined, 5_000))
      .rejects.toMatchObject({ status: 503, code: 'unavailable' })
    expect(rejectedRes.listenerCount('close')).toBe(0)
  })

  it('closes an already-started LAN controller immediately when remote initialization fails while APNs is still pending', async () => {
    let releaseApns!: () => void
    const apnsHeld = new Promise<void>(resolve => { releaseApns = resolve })
    const initializeApnsSpy = vi.spyOn(ApnsOwnerManager.prototype, 'initialize')
      .mockImplementation(async () => { await apnsHeld })
    const initializeFunnelSpy = vi.spyOn(FunnelController.prototype, 'initialize')
      .mockRejectedValue(new Error('funnel init boom'))
    const closeLanSpy = vi.spyOn(MobileAccessGatewayController.prototype, 'close')
    const wait = { timeout: APNS_WIN_WAIT_TIMEOUT_MS }
    try {
      let unregistered = false
      const mountedPromise = mount(false, 3080, {}, 'admitted-peer', [], false, false, false, false, false,
        undefined, undefined, undefined,
        undefined,
        () => { unregistered = true },
      )
      mountedPromise.catch(() => {})
      await vi.waitFor(() => {
        expect(initializeApnsSpy).toHaveBeenCalledTimes(1)
        expect(initializeFunnelSpy).toHaveBeenCalledTimes(1)
        expect(unregistered).toBe(true)
        expect(closeLanSpy).toHaveBeenCalledTimes(1)
      }, wait)

      releaseApns()
      await expect(mountedPromise).rejects.toThrow('funnel init boom')
    } finally {
      releaseApns()
    }
  }, APNS_WIN_TEST_TIMEOUT_MS)

  it('bounds awaitOptionalReadiness on timeout and removes settled waiters', async () => {
    const timeoutWaiters = new Set<(value: string | undefined) => void>()
    await expect(awaitOptionalReadiness(timeoutWaiters, 30)).resolves.toBeUndefined()
    expect(timeoutWaiters.size).toBe(0)

    const readyWaiters = new Set<(value: string | undefined) => void>()
    const pending = awaitOptionalReadiness(readyWaiters, 5_000)
    expect(readyWaiters.size).toBe(1)
    for (const notify of [...readyWaiters]) notify('ready')
    await expect(pending).resolves.toBe('ready')
    expect(readyWaiters.size).toBe(0)
  })
})
