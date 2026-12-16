import { parseJsonText } from './json-file.js'
import type { Context } from '@deepseek-ai/cordis'
import { renderIrohPairingQr } from './iroh-pairing.js'
import { assertManagedParents } from './managed-files.js'
import { privateFileProtection } from './private-file.js'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm/message'
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'plugin:dsh-mobile': {
      kind: 'plugin:dsh-mobile'
      form: 'notice'
      summary: string
    }
  }
}
// Side-effect type import: activates dsh-commands' Context augmentation so
// `ctx.commands` and its handler types resolve without a runtime dependency.
import type {} from '@deepseek-ai/dsh-commands'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage } from 'node:http'
import { createRequire } from 'node:module'
import { X509Certificate } from 'node:crypto'
import { copyFile, lstat, readFile, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isIP } from 'node:net'
import { parseControlFile, parseGatewayConfig, type PluginConfig, type ResolvedGatewayConfig } from './config.js'
import { collectConnectionDiagnostics, hasCompetingRemoteChannelBoot } from './diagnostics.js'
import { MacFileAccessProbe, openMacFullDiskAccessSettings } from './macos-file-access.js'
import { buildMobileGuide, type MobileGuideState } from './mobile-guide.js'
import { createVpsUninstallScript, deployVps, fetchVpsHostKeys, parseVpsDeploymentInput, uninstallVps } from './vps-deploy.js'
import { TaskEventHub, watchTaskCompletions, type TaskEventSink, type TaskProgressSink } from './task-events.js'
import { TaskProgressTracker } from './task-progress.js'
import {
  FollowingMobileAccessRuntime,
  JsonMobileAccessControlStore,
  MobileAccessGatewayController,
  MobileAccessReconfigurationError,
  type MobileAccessRuntime,
} from './control.js'
import { rebindManagedLan, ManagedLanConfigurationError } from './lan-rebind.js'
import { MobileAccessGateway, ClientModuleConflictError } from './gateway.js'
import { ClientModulePreferenceStore } from './client-module-preferences.js'
import { createMobileAccessService, MobileExtensionError, type MobileAccessService } from './extensions.js'
import { listComputerImages, readComputerImage } from './computer-images.js'
import {
  HttpError,
  LOCAL_ADMIN_PREFIX,
  assertLocalAdminTrust,
  parseRequestTarget,
  readJsonObject,
  sendFailure,
  sendJson,
} from './http-security.js'
import { JsonDeviceStore } from './storage.js'
import { BlockedUpgradePathLog, WebSocketPathStore } from './websocket-paths.js'
import { FunnelController, funnelExecutable } from './funnel.js'
import { IrohComponentManager, type IrohComponentStatus } from './iroh-component.js'
import { IrohController } from './iroh.js'
import { ensureIrohTls, irohGatewayConfig, irohTlsPaths } from './iroh-tls.js'
import { CpolarController } from './cpolar.js'
import { CpolarComponentManager, type CpolarComponentStatus } from './cpolar-component.js'
import { CloudflaredComponentManager, type CloudflaredComponentStatus } from './cloudflared-component.js'
import { ComponentInstallTracker } from './component-progress.js'
import { CloudflaredController } from './cloudflared.js'
import {
  CloudflaredTunnelStore,
  mergeSavedCloudflaredTunnelSettings,
  type CloudflaredTunnelStatus,
} from './cloudflared-tunnel.js'
import { FrpComponentManager, type FrpComponentStatus } from './frp-component.js'
import {
  FrpConfigStore,
  frpProxyName,
  isFrpSelfSignedIngress,
  mergeSavedFrpSettings,
  mergeSavedFrpTarget,
  resolveFrpPublicPort,
  resolveFrpEntryProbe,
  resolveFrpVhostHttpPort,
  type FrpConfigurationStatus,
  type FrpSettings,
} from './frp-config.js'
import { createFrpAttachTemplate } from './frp-attach.js'
import { createFrpAttachPlan } from './frp-attach-plan.js'
import { defaultProbeDiscovery, FrpController } from './frp.js'
import { ensureFrpIngressCertificate, frpIngressPaths, frpIngressSelfCheck, purgeFrpIngressCertificates, type FrpIngressCertificate } from './frp-ingress.js'
import { CaddyComponentManager, type CaddyComponentStatus } from './caddy-component.js'
import { CaddyConfigStore } from './caddy-config.js'
import { CaddyController } from './caddy.js'
import { ManagedOriginController, JsonOriginModeStore, createVolatileRemoteControlStore } from './managed-origin.js'
import { OriginConfigStore, parseOriginSettings, validateOriginListenPort, type OriginConfigurationStatus, type OriginSettings } from './origin-proxy-config.js'
import { OriginController } from './origin-proxy.js'
import { PluginReleaseManager, releaseProfileDirectory } from './release-update.js'
import { installMobileFileLogger } from './file-logger.js'
import { createPushHost } from './mobile-push/host.js'
import { JsonPushStore } from './mobile-push/store.js'
import { PushRegistry } from './mobile-push/registry.js'
import { PushDelivery } from './mobile-push/delivery.js'
import { createVapidKeys, PushSender } from './mobile-push/sender.js'
import { PushGatewayCoordinator, type PushGatewayOriginBinding, type PushGatewayService } from './mobile-push/gateway.js'
import { MobilePushService } from './mobile-push/service.js'
import type { ContextLike, PushConfig } from './mobile-push/contracts.js'
import { loadOrCreateInstallationId } from './installation-id.js'
import { withInstallationIdentity } from './gateway-identity.js'
import {
  configuredRemoteProvider,
  JsonRemoteProviderStore,
  prepareDisabledRemoteProviders,
  RemoteProviderCoordinator,
  REMOTE_PROVIDERS,
  type RemoteProvider,
  type RemoteProviderController,
  type RemoteProviderStatus,
} from './remote.js'
import { isLoopbackAddress, parseAuthority, parseCidr, probeTcpReachable } from './network.js'
import {
  availableLanNetworks,
  isNetworkSelectionError,
  materializeManagedSetup,
  refreshManagedUpstreamOrigin,
  parseAdditionalTrustedNetworks,
  parseLoopbackTunnel,
  parseLoopbackTunnelPort,
  parseManagedSetup,
  readManagedSetupForStart,
  saveManagedLoopbackTunnel,
  saveManagedTrustedNetworks,
  preferredLanInterfaceNames,
  selectLanNetwork,
  type ManagedSetup,
} from './managed-setup.js'
import { prepareManagedLanSetup, type ManagedLanSetupResult } from './lan-setup.js'
import { initializeSentry, installSentryErrorReporting } from './sentry.js'

/** Stable Cordis plugin name. */
export const name = 'dsh-mobile'

/** The stock WebServer serves the control card; Connection authenticates the loopback DSH origin. */
export const inject = ['webServer', 'commands', 'connection']

const pushHostServices = ['userQuestions', 'approval', 'sessionProjections', 'sessionQuery', 'agents'] as const
const unavailablePushPreferences = Object.freeze({ question: true, plan: true, approval: true, response: true, goal: true, failure: true })

function unavailablePushConfig(installationId: string): PushConfig {
  return {
    available: false,
    installationId,
    ownerGeneration: 0,
    registrationGeneration: 0,
    status: 'disabled',
    preferences: unavailablePushPreferences,
  }
}

/** Run cleanup steps in ownership order and report every failure after all steps settle. */
export async function settleCleanupSteps(steps: readonly (() => void | Promise<void>)[]): Promise<void> {
  const errors: unknown[] = []
  for (const step of steps) {
    try { await step() } catch (error) { errors.push(error) }
  }
  if (errors.length === 1 && errors[0] instanceof Error) throw errors[0]
  if (errors.length > 0) throw new AggregateError(errors, 'DSH Mobile cleanup failed')
}

interface BrowserAuthenticatedConnection {
  authenticatedUrl?: (baseUrl: string) => string
  requestRejection?: (request: IncomingMessage) => 401 | 403 | undefined
  /** Newer DSH index injections require the authenticated request's opaque Peer. */
  admit?: (request: IncomingMessage) => { readonly peer: object } | { readonly rejection: 401 | 403 }
}

/** The public Peer fields management needs from newer WebServer route admission. */
interface AdminPeer {
  readonly principal: { readonly kind: string }
  readonly signal: AbortSignal
}

/** Older collectors ignore the optional Peer; newer collectors receive the public admission result. */
interface DiagnosticIndexCollector {
  collectIndexInjections?: (peer?: object) => readonly { readonly kind: string; readonly text?: string }[]
}

/**
 * Resolve the DSH launch-token URL the gateway exchanges for its upstream cookie.
 *
 * Hosts that expose `connection.authenticatedUrl` keep their contract. A layer that
 * disables DSH browser authentication — dsh-lan-access with `noAuth: true` replaces
 * `authenticatedUrl` with one returning the bare origin — produces a URL with no
 * query string, so it cannot carry a launch token. That is a legitimate "this
 * upstream needs no browser auth" signal: report no URL and the gateway proxies
 * without a cookie instead of failing every route with `upstream_unavailable`. A
 * token-bearing URL keeps the existing exchange, a connection service that is
 * absent or returns a malformed URL keeps failing closed, and only parsing is
 * guarded, so a connection service that throws still fails plugin activation
 * loudly rather than silently proxying without authentication.
 *
 * Hosts without that method publish the URL through the public
 * `webserver/entry-url` event. There no URL is not a no-auth signal: the gateway
 * resolves this function only when it needs a new cookie and otherwise answers the
 * sanitized `upstream_unavailable` without contacting the upstream.
 */
export function upstreamAuthenticatedUrl(ctx: Context, upstreamOrigin: URL): string | undefined {
  // Reflection rather than the proxy, for the same reason as the diagnostics route: reading a service the
  // proxy considers uninjected throws, and this is called while the gateway is resolving a cookie. The
  // property fallback keeps a host that passes a partial context working.
  const connection = ctx.reflect === undefined
    ? (ctx as Context & { readonly connection?: BrowserAuthenticatedConnection }).connection
    : ctx.reflect.get('connection') as BrowserAuthenticatedConnection | undefined
  if (typeof connection?.authenticatedUrl === 'function') {
    const authenticatedUrl = connection.authenticatedUrl(upstreamOrigin.origin)
    try {
      return new URL(authenticatedUrl).search === '' ? undefined : authenticatedUrl
    } catch {
      return undefined
    }
  }

  // The Token provider contributes its current launch URL through this scoped
  // public event. Collect for the actual upstream origin, not WebApp's public URL.
  const entries: { readonly url?: unknown }[] = []
  const { webServer } = ctx
  if (webServer === undefined || typeof ctx.emit !== 'function') return undefined
  const emit = ctx.emit as unknown as (server: typeof webServer, event: string, baseUrl: string, contributions: typeof entries) => void
  emit.call(ctx, webServer, 'webserver/entry-url', upstreamOrigin.origin, entries)
  for (const entry of entries) {
    if (typeof entry?.url !== 'string') continue
    const url = URL.parse(entry.url)
    if (url !== null && url.origin === upstreamOrigin.origin && url.pathname === '/'
      && url.username === '' && url.password === '' && url.hash === ''
      && (url.searchParams.get('token')?.length ?? 0) > 0) return entry.url
  }
  return undefined
}

function installedDshVersion(): string {
  try {
    const manifest = createRequire(import.meta.url)('@deepseek-ai/dsh-host-webserver/package.json') as unknown
    if (manifest === null || typeof manifest !== 'object') return 'unknown'
    const version = (manifest as { readonly version?: unknown }).version
    return typeof version === 'string' && version !== '' ? version : 'unknown'
  } catch {
    return 'unknown'
  }
}

function mapAdminError(error: unknown): HttpError {
  if (error instanceof HttpError) return error
  if (error instanceof MobileExtensionError) return new HttpError(error.status, error.code)
  if (error instanceof Error && error.message === 'remote_provider_changed') return new HttpError(409, 'remote_provider_changed')
  const code = (error as NodeJS.ErrnoException).code
  if (error instanceof Error && error.message.includes('spawn UNKNOWN')) {
    return new HttpError(409, 'frp_component_launch_failed')
  }
  if (code === 'EADDRNOTAVAIL') return new HttpError(409, 'network_address_changed')
  if (code === 'EADDRINUSE') return new HttpError(409, 'listen_port_in_use')
  if (error instanceof Error && error.message.startsWith('saved LAN interface ')) {
    return new HttpError(409, 'network_interface_unavailable')
  }
  if (error instanceof Error && error.message === 'cpolar_authtoken_invalid') {
    return new HttpError(400, 'cpolar_authtoken_invalid')
  }
  if (error instanceof Error && error.message.startsWith('cpolar_')) {
    return new HttpError(409, error.message)
  }
  // Component download and hash failures carry their own stable code, so the panel can show why an
  // install failed instead of a generic server error.
  if (error instanceof Error && error.message.startsWith('cloudflared_')) {
    return new HttpError(409, error.message)
  }
  if (error instanceof Error && [
    'frp_server_address_invalid',
    'frp_server_port_invalid',
    'frp_token_invalid',
    'frp_public_origin_invalid',
    'frp_settings_invalid',
  ].includes(error.message)) return new HttpError(400, error.message)
  // Attach-mode codes are environment/precondition conflicts by design:
  // `frp_attach_mode_requires_vhost_port` (the user's frps port is unknown),
  // `frp_attach_cert_unknown` (the ingress certificate is missing or unusable),
  // and `frp_entry_tls_invalid` (the requested entry mode cannot be provisioned)
  // all map to 409 here, while a reachable plaintext vhost keeps the upstream
  // `frp_vhost_publicly_reachable` / `frp_vhost_probe_failed` codes.
  if (error instanceof Error && error.message.startsWith('frp_')) {
    return new HttpError(409, error.message)
  }
  // Component download and hash failures carry their own stable code, so the
  // panel can show why an install failed instead of a generic server error.
  if (error instanceof Error && error.message.startsWith('iroh_')) {
    return new HttpError(409, error.message)
  }
  if (error instanceof Error && error.message.startsWith('caddy_')) {
    return new HttpError(409, error.message)
  }
  if (error instanceof Error && [
    'origin_settings_invalid', 'origin_public_origin_invalid', 'origin_listen_host_invalid',
    'origin_listen_port_invalid', 'origin_listen_port_reserved', 'origin_allowed_cidrs_invalid',
  ].includes(error.message)) return new HttpError(400, error.message)
  if (error instanceof Error && error.message.startsWith('origin_')) {
    return new HttpError(409, error.message)
  }
  if (error instanceof Error && error.message.startsWith('vps_')) {
    return new HttpError(409, error.message)
  }
  // The code may carry a reason after it (`plugin_update_failed: <detail>`), so
  // match the code itself rather than an exact line.
  if (error instanceof Error && (error.message === 'plugin_update_failed' || error.message.startsWith('plugin_update_failed:'))) {
    return new HttpError(500, error.message)
  }
  if (error instanceof Error && error.message.startsWith('plugin_update_')) {
    return new HttpError(409, error.message)
  }
  if (error instanceof Error && error.message.startsWith('lan_setup_')) {
    return new HttpError(409, error.message)
  }
  return new HttpError(500, 'internal_error')
}

const SETUP_KEYS = new Set([
  'version', 'publicOrigin', 'listenHost', 'listenPort', 'upstreamOrigin',
  'publicAuthorities', 'allowedCidrs', 'instanceId', 'pairingCaFile', 'tls',
])

/** True when path names a regular file (not a directory or symlink). */
async function existsRegularFile(path: string): Promise<boolean> {
  try {
    const info = await lstat(path)
    return info.isFile() && !info.isSymbolicLink()
  } catch {
    return false
  }
}

type LoadedSetup = {
  readonly kind: 'fixed'
  readonly config: PluginConfig
} | {
  readonly kind: 'unconfigured'
  readonly config: PluginConfig
  readonly setupFile: string
} | {
  readonly kind: 'managed'
  readonly config: PluginConfig
  readonly setup: ManagedSetup
  readonly setupFile: string
}

function withoutSetupKeys(config: PluginConfig): PluginConfig {
  const merged = { ...config } as Record<string, unknown>
  for (const key of SETUP_KEYS) if (key !== 'version') delete merged[key]
  return merged as unknown as PluginConfig
}

async function loadSetup(config: PluginConfig): Promise<LoadedSetup> {
  if (config.setupFile === undefined) return { kind: 'fixed', config }
  if (!isAbsolute(config.setupFile)) throw new Error('setupFile must be an absolute file path')
  let source: string
  try {
    source = await readFile(resolve(config.setupFile), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'unconfigured', config, setupFile: resolve(config.setupFile) }
    }
    throw error
  }
  let parsed: unknown
  try { parsed = parseJsonText(source) as unknown }
  catch (error) { throw new Error('mobile setup file is not valid JSON', { cause: error }) }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('mobile setup file must be an object')
  }
  const record = parsed as Record<string, unknown>
  if (record.version === 2) {
    return { kind: 'managed', config: withoutSetupKeys(config), setup: parseManagedSetup(record), setupFile: resolve(config.setupFile) }
  }
  if (record.version !== 1 || Reflect.ownKeys(record).some(key => typeof key !== 'string' || !SETUP_KEYS.has(key))) {
    throw new Error('mobile setup file has an unsupported format')
  }
  const { version: _version, ...setup } = record
  delete setup.upstreamOrigin
  return {
    kind: 'fixed',
    config: { ...withoutSetupKeys(config), ...setup } as unknown as PluginConfig,
  }
}

/** Resolve only this WebServer's listener, retaining the older port-only contract. */
export function resolveWebServerUpstreamOrigin(webServer: { readonly port: number; getOrigin?: () => string }): string {
  const getOrigin = webServer.getOrigin
  if (getOrigin !== undefined && typeof getOrigin !== 'function') {
    throw new Error('DSH WebServer getOrigin must be a function when present')
  }
  const source = getOrigin === undefined
    ? `http://127.0.0.1:${String(webServer.port)}`
    : getOrigin.call(webServer)
  const url = typeof source === 'string' ? URL.parse(source) : null
  if (url === null || url.protocol !== 'http:' || url.port === ''
    || isIP(url.hostname.replace(/^\[|\]$/gu, '')) === 0
    || url.username !== '' || url.password !== '' || url.pathname !== '/'
    || url.search !== '' || url.hash !== '') {
    throw new Error('DSH Mobile requires an HTTP WebServer origin with an explicit port and no path or credentials')
  }
  // A wildcard listener accepts loopback; a concrete interface must keep its
  // actual address so the cookie audience and every forwarded request agree.
  if (url.hostname === '0.0.0.0') url.hostname = '127.0.0.1'
  if (url.hostname === '[::]') url.hostname = '[::1]'
  return url.origin
}

function loopbackTemplate(loaded: LoadedSetup, activeUpstreamOrigin: string, followsWebServer: boolean): ResolvedGatewayConfig {
  const base = withoutSetupKeys(loaded.config)
  return parseGatewayConfig({
    ...base,
    ...(loaded.kind === 'managed' || followsWebServer
      ? { upstreamOrigin: activeUpstreamOrigin }
      : { upstreamOrigin: loaded.config.upstreamOrigin ?? activeUpstreamOrigin }),
    listenHost: '127.0.0.1',
    listenPort: 0,
    publicAuthorities: ['127.0.0.1'],
    allowedCidrs: ['127.0.0.0/8'],
    tls: { mode: 'disabled' },
  }, activeUpstreamOrigin)
}

async function stableInstanceId(loaded: LoadedSetup, template: ResolvedGatewayConfig): Promise<string> {
  if (loaded.kind !== 'managed') return loaded.config.instanceId ?? template.instanceId
  const certificate = new X509Certificate(await readFile(loaded.setup.tls.caCertFile))
  return certificate.fingerprint256.replaceAll(':', '').toLowerCase()
}

export function remoteGatewayConfig(
  template: ResolvedGatewayConfig,
  publicOrigin: string,
  stateFile: string,
  instanceId: string,
  listenPort = 0,
  legacyInstanceId?: string,
): ResolvedGatewayConfig {
  const origin = new URL(publicOrigin)
  if (origin.protocol !== 'https:' || origin.username !== '' || origin.password !== ''
    || origin.pathname !== '/' || origin.search !== '' || origin.hash !== '') {
    throw new Error('remote public origin must be an HTTPS origin')
  }
  // The gateway listens on an ephemeral loopback port behind Funnel, while the
  // public authority is HTTPS on 443. Keep that external port explicit so the
  // trust policy never substitutes the private listener port into QR URLs.
  const publicAuthority = origin.port === '' ? `${origin.hostname}:443` : origin.host
  const { pairingCaFile: _pairingCaFile, ...shared } = template
  return Object.freeze({
    ...shared,
    listenHost: '127.0.0.1',
    listenPort,
    authorities: Object.freeze([parseAuthority(publicAuthority)]),
    allowedCidrs: Object.freeze([parseCidr('127.0.0.0/8')]),
    stateFile,
    instanceId,
    ...(legacyInstanceId === undefined ? {} : { legacyInstanceId }),
    tls: Object.freeze({ mode: 'disabled' }),
    publicTls: true,
    discovery: false,
  })
}

/**
 * Gateway config for the self-signed FRP ingress.
 *
 * Unlike {@link remoteGatewayConfig}, the gateway itself is the TLS endpoint:
 * frps only forwards raw TCP, so the listener speaks HTTPS with the leaf that
 * `pairingCaFile` signed, and the pairing CA is deliberately retained so the
 * gateway can serve `GET /mobile-access/ca.cer` for the app to pin. The listener
 * stays on loopback because the public entry is the frps TCP proxy, never a
 * direct bind.
 */
export function frpIngressGatewayConfig(
  template: ResolvedGatewayConfig,
  settings: FrpSettings,
  stateFile: string,
  ingress: Pick<FrpIngressCertificate, 'paths' | 'caFingerprint'>,
  listenPort = 0,
): ResolvedGatewayConfig {
  if (!isFrpSelfSignedIngress(settings)) throw new Error('frp_entry_tls_invalid')
  const publicHost = new URL(settings.publicOrigin).hostname
  const publicAuthority = `${publicHost}:${String(resolveFrpPublicPort(settings))}`
  const { pairingCaFile: _templateCaFile, ...shared } = template
  return Object.freeze({
    ...shared,
    listenHost: '127.0.0.1',
    listenPort,
    authorities: Object.freeze([parseAuthority(publicAuthority)]),
    // Only frpc originates the connection, from the same computer.
    allowedCidrs: Object.freeze([parseCidr('127.0.0.0/8')]),
    stateFile,
    // The app validates `instance` against the CA it pins (gateway.ts checks the
    // same fingerprint), so this channel must use the CA fingerprint, not the
    // plugin-wide installation id.
    instanceId: ingress.caFingerprint,
    pairingCaFile: ingress.paths.caCertFile,
    tls: Object.freeze({ mode: 'provided', certFile: ingress.paths.certFile, keyFile: ingress.paths.keyFile }),
    publicTls: true,
    discovery: false,
  })
}

/**
 * CA the FRP start-up self-check must pin, read from the ingress directory.
 *
 * The self-signed entry presents a leaf signed by this CA, which is absent from
 * the system trust store, so the probe must anchor it exactly as the app does
 * when it pins `pairingCaFile`. The public-CA entry answers with a publicly
 * trusted certificate and therefore returns `undefined` (system trust store).
 * An unreadable self-signed CA fails explicitly: falling back to the system
 * trust store would hide a broken pairing identity behind a start timeout.
 */
export async function readFrpIngressTrustAnchor(settings: FrpSettings, stateFile: string, ownedRoot: string = dirname(stateFile)): Promise<string | undefined> {
  if (!isFrpSelfSignedIngress(settings)) return undefined
  try {
    const file = frpIngressPaths(stateFile).caCertFile
    await assertManagedParents(ownedRoot, file, 'frp_ingress')
    const entry = await lstat(file)
    if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('frp_ingress_file_invalid')
    return await readFile(file, 'utf8')
  } catch (error) {
    throw new Error('frp_ingress_ca_invalid', { cause: error })
  }
}

/** Reuse remote HTTPS policy while binding a separately validated private HTTP origin. */
export function originGatewayConfig(
  template: ResolvedGatewayConfig,
  settings: OriginSettings,
  stateFile: string,
  instanceId: string,
  listenPort = settings.listenPort,
  legacyInstanceId?: string,
): ResolvedGatewayConfig {
  const validated = parseOriginSettings(settings)
  // Port zero is available only to in-process tests, never to saved settings.
  if (listenPort !== 0) validateOriginListenPort(listenPort)
  return Object.freeze({
    ...remoteGatewayConfig(template, validated.publicOrigin, stateFile, instanceId, listenPort, legacyInstanceId),
    listenHost: validated.listenHost,
    allowedCidrs: Object.freeze(validated.allowedCidrs.map(parseCidr)),
  })
}

function remoteControlPayload(
  provider: RemoteProvider,
  status: RemoteProviderStatus,
  gateway: MobileAccessGateway | undefined,
  providerStatuses: Readonly<Record<RemoteProvider, RemoteProviderStatus>>,
  cpolarComponent: CpolarComponentStatus,
  cloudflaredComponent: CloudflaredComponentStatus,
  cloudflaredConfiguration: CloudflaredTunnelStatus,
  frpComponent: FrpComponentStatus,
  frpConfiguration: FrpConfigurationStatus,
  originConfiguration: OriginConfigurationStatus,
  caddyComponentStatus: CaddyComponentStatus,
  irohComponent: IrohComponentStatus,
): Record<string, unknown> {
  return {
    provider,
    running: status.enabled,
    state: status.state,
    ...(status.origin === undefined ? {} : { origin: status.origin }),
    ...(status.backendOrigin === undefined ? {} : { backendOrigin: status.backendOrigin }),
    ...(status.loginUrl === undefined ? {} : { loginUrl: status.loginUrl }),
    ...(status.setupUrl === undefined ? {} : { setupUrl: status.setupUrl }),
    ...(status.errorCode === undefined ? {} : { errorCode: status.errorCode }),
    ...(gateway === undefined ? {} : { extensions: gateway.extensionStatus() }),
    providers: {
      tailscale: { bundled: true, running: providerStatuses.tailscale.enabled, state: providerStatuses.tailscale.state },
      cpolar: {
        bundled: false,
        running: providerStatuses.cpolar.enabled,
        state: providerStatuses.cpolar.state,
        component: cpolarComponent,
      },
      cloudflared: {
        bundled: false,
        running: providerStatuses.cloudflared.enabled,
        state: providerStatuses.cloudflared.state,
        component: cloudflaredComponent,
        configuration: cloudflaredConfiguration,
      },
      frp: {
        bundled: false,
        running: providerStatuses.frp.enabled,
        state: providerStatuses.frp.state,
        component: frpComponent,
        configuration: frpConfiguration,
      },
      origin: {
        bundled: true,
        running: providerStatuses.origin.enabled,
        state: providerStatuses.origin.state,
        configuration: originConfiguration,
        component: caddyComponentStatus,
      },
      iroh: {
        bundled: false,
        running: providerStatuses.iroh.enabled,
        state: providerStatuses.iroh.state,
        component: irohComponent,
      },
    },
  }
}

/**
 * Candidate directories for an installed `dsh-mobile-iroh` companion package.
 *
 * A verified companion copy is reused without downloading during the
 * transition away from the experimental companion repository. An explicit
 * absolute override wins for tests and unusual layouts, otherwise the
 * sibling of this package covers the hoisted npm layout while realpath
 * (applied at verification) follows pnpm links.
 */
export function locateIrohCompanionRoots(importMetaUrl: string, environment: NodeJS.ProcessEnv = process.env): readonly string[] {
  const override = environment.DSH_MOBILE_IROH_COMPANION?.trim()
  if (override !== undefined && override !== '') {
    if (!isAbsolute(override)) throw new Error('DSH_MOBILE_IROH_COMPANION must be an absolute path')
    return Object.freeze([resolve(override)])
  }
  const ownPackageRoot = dirname(dirname(fileURLToPath(importMetaUrl)))
  return Object.freeze([join(dirname(ownPackageRoot), 'dsh-mobile-iroh')])
}

/**
 * Report a remote channel's start failure into the plugin log.
 *
 * The panel keeps the controller's short status code, so the reason a channel could
 * not start is only useful in `dsh-mobile.log`, and the connection diagnostic for
 * that code points an operator there. This is exported so a test can prove the wiring
 * exists: the controllers are built inside `activate`, and this environment has no
 * channel component to make one fail on demand.
 */
export function remoteChannelDiagnostic(
  logger: { warn(form: string, ...args: unknown[]): void },
): (message: string) => void {
  return message => { logger.warn('%s', message) }
}

/**
 * Activate Mobile access.
 *
 * A failure needs no capture call of its own: Cordis logs a throwing plugin
 * callback through the logger named after the plugin, and that logger is
 * `dsh-mobile`, which `installSentryErrorReporting` already reports from.
 * Adding a second capture here would put every activation failure in the
 * project twice.
 */
export async function apply(ctx: Context, config: PluginConfig): Promise<void> {
  await activate(ctx, config)
}

async function activate(ctx: Context, config: PluginConfig): Promise<void> {
  const dshVersion = installedDshVersion()
  const loaded = await loadSetup(config)
  /** Rebind overrides the managed setup at runtime; the file on disk is the source of truth on restart. */
  let managedSetupOverride: ManagedSetup | undefined
  let lanRebindRecoveryRequired = false
  const mobileAccess: MobileAccessService = createMobileAccessService(ctx)
  const activeUpstreamOrigin = resolveWebServerUpstreamOrigin(ctx.webServer)
  const baseTemplate = loopbackTemplate(loaded, activeUpstreamOrigin,
    typeof (ctx.webServer as { getOrigin?: unknown }).getOrigin === 'function')
  const { connection } = ctx as unknown as { readonly connection?: BrowserAuthenticatedConnection }
  const resolveUpstreamLogin = (): string | undefined => upstreamAuthenticatedUrl(ctx, baseTemplate.upstreamOrigin)
  // The modern provider can mount after Mobile. Do not snapshot a missing URL
  // during activation; resolve it when this gateway actually needs a new cookie.
  const upstreamLoginUrl = typeof connection?.authenticatedUrl === 'function' ? resolveUpstreamLogin() : resolveUpstreamLogin
  const adminLogin = typeof upstreamLoginUrl === 'string' ? new URL(upstreamLoginUrl) : undefined
  const supportsRemoteAdminAuthentication = adminLogin !== undefined
    && adminLogin.origin === baseTemplate.upstreamOrigin.origin && adminLogin.pathname === '/'
    && adminLogin.username === '' && adminLogin.password === '' && adminLogin.hash === ''
    && (adminLogin.searchParams.get('token')?.length ?? 0) > 0
  const instanceId = await stableInstanceId(loaded, baseTemplate)
  const stateDirectory = dirname(baseTemplate.stateFile)
  const logFile = await installMobileFileLogger(ctx, stateDirectory)
  const logger = ctx.logger('dsh-mobile')
  logger.info('logging initialized file=%s', logFile)
  // Started here rather than at module load so an unimportable SDK cannot stop
  // the plugin from activating. Awaited so an activation failure that follows is
  // still reported.
  await initializeSentry()
  installSentryErrorReporting(ctx)
  if (loaded.kind === 'managed') {
    // Keep the compatibility snapshot in step with the listener the gateway
    // actually follows; the value itself never selects the upstream.
    try {
      if (await refreshManagedUpstreamOrigin(loaded.setupFile, loaded.setup, activeUpstreamOrigin)) {
        logger.info('dsh-mobile: refreshed the managed setup upstream snapshot to the active DSH origin')
      }
    } catch (error) {
      logger.warn('dsh-mobile: could not refresh the managed setup upstream snapshot: %s', error instanceof Error ? error.message : String(error))
    }
  }
  // Completed root turns fan out to every live mobile gateway, whose phones
  // render the notification text locally. One subscription serves all paths.
  const taskEventHub = new TaskEventHub()
  // The title projection is the same Session title the dedicated layout shows.
  // Read the service lazily: it is optional on older DSH hosts, and its absence
  // must simply omit the optional wire text.
  const readSessionTitle = (session: { readonly id: unknown; readonly header?: { readonly parentSession?: unknown } | null | undefined }): unknown => {
    const projections = (ctx as unknown as {
      get?: (name: string) => { stateOf?: (session: unknown, key: string) => unknown } | undefined
    }).get?.('sessionProjections')
    return projections?.stateOf?.(session, 'title')
  }
  const disposeTaskEvents = watchTaskCompletions(ctx, {
    onTaskCompleted: event => taskEventHub.broadcast(event),
    readSessionTitle,
    log(event, fields) { logger.info('task event=%s fields=%o', event, fields) },
  })
  // Live progress rides the same hub: the phone and its widget read one bounded
  // snapshot instead of inferring state from the rendered page. Only structural
  // metadata and the bounded title leave the Host (see task-progress.ts).
  const taskProgress = new TaskProgressTracker({
    readSessionTitle,
    log(event, fields) { logger.info('task progress event=%s fields=%o', event, fields) },
  })
  const disposeTaskProgress = (() => {
    const unsubscribe = taskProgress.subscribe(snapshot => taskEventHub.broadcastProgress(snapshot))
    const disposeListener = ctx.on('session/event', (session, event) => taskProgress.observe(session, event))
    // Publish the initial (possibly empty) view so a gateway started later can
    // replay it instead of waiting for the first change.
    taskEventHub.broadcastProgress(taskProgress.snapshot())
    return () => {
      disposeListener()
      unsubscribe()
      taskProgress.dispose()
    }
  })()
  let pushHost: ReturnType<typeof createPushHost> | undefined
  let pushRegistry: PushRegistry | undefined
  let pushDelivery: PushDelivery | undefined
  let pushGatewayService: PushGatewayCoordinator | undefined
  let pushRuntimeReady: Promise<PushGatewayCoordinator | undefined> | undefined
  let resolvePushRuntimeReady: ((service: PushGatewayCoordinator | undefined) => void) | undefined
  interface PushRuntimeGeneration {
    active: boolean
    readonly ready: Promise<PushGatewayCoordinator | undefined>
    initialization: Promise<void>
    closePromise?: Promise<void>
  }
  let activePushRuntimeGeneration: PushRuntimeGeneration | undefined
  const pushOriginAttachments = new Map<symbol, { binding: PushGatewayOriginBinding; detach: (() => void) | undefined }>()
  const pendingDeviceInvalidations = new Map<string, Set<string>>()
  const beginPushRuntimeReadiness = (): Promise<PushGatewayCoordinator | undefined> => {
    if (pushGatewayService !== undefined) return Promise.resolve(pushGatewayService)
    pushRuntimeReady ??= new Promise(resolve => { resolvePushRuntimeReady = resolve })
    return pushRuntimeReady
  }
  const settlePushRuntimeReadiness = (service: PushGatewayCoordinator | undefined): void => {
    const resolve = resolvePushRuntimeReady
    resolvePushRuntimeReady = undefined
    pushRuntimeReady = undefined
    resolve?.(service)
  }
  const setPushGatewayService = (service: PushGatewayCoordinator | undefined): void => {
    for (const attachment of pushOriginAttachments.values()) {
      try { attachment.detach?.() } catch { logger.warn('declarative push origin detach failed') }
      attachment.detach = undefined
    }
    pushGatewayService = service
    if (service !== undefined) {
      for (const attachment of pushOriginAttachments.values()) {
        try { attachment.detach = service.attachOrigin(attachment.binding) } catch {
          logger.warn('declarative push origin attach failed; Mobile access remains active')
        }
      }
    }
    settlePushRuntimeReadiness(service)
  }
  const currentPushGatewayService = async (): Promise<PushGatewayCoordinator | undefined> => {
    if (pushGatewayService !== undefined) return pushGatewayService
    return pushRuntimeReady === undefined ? undefined : pushRuntimeReady
  }
  const requiredPushGatewayService = async (): Promise<PushGatewayCoordinator> => {
    const service = await currentPushGatewayService()
    if (service === undefined) throw new Error('push_unavailable')
    return service
  }
  new MobilePushService(ctx, async input => (await requiredPushGatewayService()).notifyCustom(input))
  const queueDeviceInvalidations = (scopeId: string, deviceIds: readonly string[]): void => {
    let queued = pendingDeviceInvalidations.get(scopeId)
    if (queued === undefined) pendingDeviceInvalidations.set(scopeId, queued = new Set())
    for (const deviceId of deviceIds) queued.add(deviceId)
  }
  const flushDeviceInvalidations = async (service: PushGatewayCoordinator): Promise<void> => {
    while (pendingDeviceInvalidations.size > 0) {
      const batch = [...pendingDeviceInvalidations]
      pendingDeviceInvalidations.clear()
      for (const [scopeId, deviceIds] of batch) await service.invalidateDevices(scopeId, [...deviceIds])
    }
  }
  const pushGatewayFacade: PushGatewayService = {
    attachOrigin(binding) {
      const id = Symbol('dsh-mobile push origin')
      const attachment: { binding: PushGatewayOriginBinding; detach: (() => void) | undefined } = { binding, detach: undefined }
      pushOriginAttachments.set(id, attachment)
      try {
        if (pushGatewayService !== undefined) attachment.detach = pushGatewayService.attachOrigin(binding)
      } catch (error) {
        pushOriginAttachments.delete(id)
        throw error
      }
      let active = true
      return () => {
        if (!active) return
        active = false
        pushOriginAttachments.delete(id)
        try { attachment.detach?.() } finally { attachment.detach = undefined }
      }
    },
    async invalidateDevices(scopeId, deviceIds) {
      if (pushGatewayService !== undefined) {
        await pushGatewayService.invalidateDevices(scopeId, deviceIds)
        return
      }
      queueDeviceInvalidations(scopeId, deviceIds)
    },
    async reset() {
      const service = await requiredPushGatewayService()
      await service.reset()
    },
    async config(owner, installationId) {
      const service = await currentPushGatewayService()
      return service === undefined ? unavailablePushConfig(installationId) : service.config(owner, installationId)
    },
    async enroll(owner, input) { return (await requiredPushGatewayService()).enroll(owner, input) },
    async preferences(owner, installationId, value, guard) {
      return (await requiredPushGatewayService()).preferences(owner, installationId, value, guard)
    },
    async disable(owner, installationId, ifGeneration) {
      await (await requiredPushGatewayService()).disable(owner, installationId, ifGeneration)
    },
    async logout(owner) {
      const service = await currentPushGatewayService()
      if (service !== undefined) { await service.logout(owner); return }
      // A missing optional Host is not proof that persisted consent is disabled.
      // Do not open a competing writer while its runtime is starting or draining.
      if (activePushRuntimeGeneration !== undefined || pushRegistry !== undefined) throw new Error('push_unavailable')
      const saved = await new JsonPushStore(join(stateDirectory, 'mobile-push', 'push-state.json')).load()
      if (activePushRuntimeGeneration !== undefined || pushRegistry !== undefined || saved.registrations.some(row =>
        row.enabled && row.scopeId === owner.scopeId && row.deviceId === owner.deviceId && row.origin === owner.origin)) {
        throw new Error('push_unavailable')
      }
    },
    async test(owner, installationId) { await (await requiredPushGatewayService()).test(owner, installationId) },
    async notifyCustom(input) {
      const service = await requiredPushGatewayService()
      if (service.notifyCustom === undefined) throw new Error('push_unavailable')
      return await service.notifyCustom(input)
    },
    async resolve(owner, reference) { return (await requiredPushGatewayService()).resolve(owner, reference) },
  }
  const closePushRuntime = async (coordinatorOverride?: PushGatewayCoordinator): Promise<void> => {
    const coordinator = coordinatorOverride ?? pushGatewayService
    if (pushGatewayService === coordinator) setPushGatewayService(undefined)
    else if (coordinator === undefined) settlePushRuntimeReadiness(undefined)
    const delivery = pushDelivery; pushDelivery = undefined
    const registry = pushRegistry; pushRegistry = undefined
    const host = pushHost; pushHost = undefined
    await settleCleanupSteps([
      () => coordinator?.close(),
      () => delivery?.close(),
      () => registry?.close(),
      () => host?.close(),
    ])
  }
  const initializePushRuntime = async (pushContext: ContextLike, isActive: () => boolean): Promise<void> => {
    try {
      pushHost = createPushHost(pushContext)
      if (!pushHost.available) {
        logger.info('declarative push unavailable: this DSH Host lacks the required public notification services')
        return
      }
      // Retired Chrome subscriptions live in a sidecar beside the snapshot, which keeps its version-1 shape.
      pushRegistry = new PushRegistry(new JsonPushStore(join(stateDirectory, 'mobile-push', 'push-state.json'), join(stateDirectory, 'mobile-push', 'push-state.retired.json')), createVapidKeys)
      await pushRegistry.initialize()
      if (!isActive()) return
      pushDelivery = new PushDelivery({ host: pushHost, registry: pushRegistry, sender: new PushSender() })
      await pushDelivery.start()
      if (!isActive()) return
      const coordinator = new PushGatewayCoordinator(pushHost, pushRegistry, pushDelivery)
      await flushDeviceInvalidations(coordinator)
      if (!isActive()) return
      setPushGatewayService(coordinator)
    } catch (error) {
      logger.warn('declarative push unavailable; Mobile access remains active (%s)', error instanceof Error ? error.name : 'initialization-failed')
      if (isActive()) {
        try { await closePushRuntime() } catch { logger.warn('declarative push cleanup failed; Mobile access remains active') }
      }
    }
  }
  const startPushRuntimeGeneration = (pushContext: ContextLike): PushRuntimeGeneration => {
    const generation: PushRuntimeGeneration = {
      active: true,
      ready: beginPushRuntimeReadiness(),
      initialization: Promise.resolve(),
    }
    activePushRuntimeGeneration = generation
    generation.initialization = (async () => {
      await initializePushRuntime(pushContext, () => generation.active)
      if (generation.active && pushGatewayService === undefined) settlePushRuntimeReadiness(undefined)
    })()
    return generation
  }
  const closePushRuntimeGeneration = (generation: PushRuntimeGeneration): Promise<void> => {
    if (generation.closePromise !== undefined) return generation.closePromise
    generation.active = false
    if (activePushRuntimeGeneration !== generation) {
      generation.closePromise = generation.initialization
      return generation.closePromise
    }
    const coordinator = pushGatewayService
    if (coordinator !== undefined) setPushGatewayService(undefined)
    else settlePushRuntimeReadiness(undefined)
    generation.closePromise = (async () => {
      await generation.initialization
      if (activePushRuntimeGeneration !== generation) return
      activePushRuntimeGeneration = undefined
      await closePushRuntime(coordinator)
    })()
    return generation.closePromise
  }
  const remoteDirectory = join(stateDirectory, 'remote')
  const configuredDshHome = process.env.DSH_HOME?.trim()
  const dshHome = configuredDshHome === undefined || configuredDshHome === ''
    ? dirname(stateDirectory)
    : resolve(configuredDshHome)
  const releaseManager = new PluginReleaseManager({
    profileDirectory: releaseProfileDirectory(ctx, dshHome, process.argv.slice(2)),
  })
  const remoteProviderStore = new JsonRemoteProviderStore(
    join(remoteDirectory, 'provider.json'),
    configuredRemoteProvider(process.env),
    logger,
  )
  const initialRemoteProvider = (await remoteProviderStore.load()).provider
  const cpolarComponent = new CpolarComponentManager({ stateDirectory })
  await cpolarComponent.initialize()
  // An install runs for minutes behind a single request, so what it is doing has
  // to be readable from a second one. Keyed by the component names the page uses.
  const componentInstallProgress = new Map<string, ComponentInstallTracker>(
    ['cpolar', 'cloudflared', 'frp', 'iroh'].map(name => [name, new ComponentInstallTracker()]),
  )
  const installTracker = (name: string): ComponentInstallTracker => {
    const existing = componentInstallProgress.get(name)
    if (existing !== undefined) return existing
    const created = new ComponentInstallTracker()
    componentInstallProgress.set(name, created)
    return created
  }
  const cloudflaredComponent = new CloudflaredComponentManager({ stateDirectory })
  await cloudflaredComponent.initialize()
  const frpComponent = new FrpComponentManager({ stateDirectory })
  const macFileAccess = new MacFileAccessProbe()
  await frpComponent.initialize()
  // The iroh sidecar is distributed by this plugin from a pinned release; a
  // verified companion copy is still reused without downloading while the
  // experimental companion repository exists.
  const irohComponent = new IrohComponentManager({
    stateDirectory,
    locateCompanionRoots: () => locateIrohCompanionRoots(import.meta.url),
  })
  await irohComponent.initialize()
  // FRP registration and unpinned public pairing share the persisted installation
  // identity; CA-backed entries keep their certificate fingerprint.
  const frpIdentity = await loadOrCreateInstallationId(join(stateDirectory, 'installation-id'))
  // All entries share this authenticated grouping hint independently of their
  // existing CA/operator/credential instance identities.
  const template = Object.freeze({ ...baseTemplate, installationId: frpIdentity })
  // Public entries serve no pairing CA, so their new pairings can use this
  // installation's random identity while legacy credentials retain their ID.
  const remoteInstanceId = loaded.kind === 'managed' ? frpIdentity : loaded.config.instanceId ?? frpIdentity
  const frpConfig = new FrpConfigStore(join(remoteDirectory, 'frp', 'config'), frpProxyName(frpIdentity), stateDirectory)
  await frpConfig.initialize()
  const originConfig = new OriginConfigStore(join(remoteDirectory, 'origin', 'config'), stateDirectory)
  await originConfig.initialize()
  const caddyComponent = new CaddyComponentManager({ stateDirectory })
  await caddyComponent.initialize()
  const caddyConfig = new CaddyConfigStore(stateDirectory)
  await caddyConfig.initialize()
  const cloudflaredTunnel = new CloudflaredTunnelStore(join(remoteDirectory, 'cloudflared'), stateDirectory)
  await cloudflaredTunnel.initialize()
  const unregisterBuiltin = mobileAccess.registerExtension({
    schemaVersion: 1,
    id: 'computer-images',
    name: 'Computer images',
    version: '1.0.0',
    description: 'Authenticated computer-side image browser',
    routes: [
      {
        method: 'GET', path: 'list',
        async handle(request) {
          return { status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(await listComputerImages(request.query.get('path'))) }
        },
      },
      {
        method: 'GET', path: 'image',
        async handle(request) {
          const image = await readComputerImage(request.query.get('path'))
          return { status: 200, contentType: image.contentType, headers: { 'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(image.name)}` }, body: image.body }
        },
      },
    ],
  })
  // One upgrade-path policy shared by the LAN gateway and every remote
  // gateway: admin approvals apply immediately, no restart required.
  const webSocketPaths = new WebSocketPathStore(join(stateDirectory, 'websocket-paths.json'))
  await webSocketPaths.load()
  const blockedUpgradePaths = new BlockedUpgradePathLog()
  const clientModulePreferences = new ClientModulePreferenceStore(join(stateDirectory, 'client-modules.json'), template.excludedClientModules)
  await clientModulePreferences.initialize()
  let lanGateway: MobileAccessGateway | undefined
  let preparedLanSetup: ManagedLanSetupResult | undefined
  let trustedNetworksRestartRequired = false
  let loopbackTunnelRestartRequired = false
  let lanConfigurationWork: Promise<void> = Promise.resolve()
  let adminClosing = false
  const mutateLan = <T>(operation: () => Promise<T>): Promise<T> => {
    if (adminClosing) return Promise.reject(new HttpError(503, 'unavailable'))
    const run = lanConfigurationWork.then(() => {
      if (adminClosing) throw new HttpError(503, 'unavailable')
      return operation()
    })
    lanConfigurationWork = run.then(() => {}, () => {})
    return run
  }
  const registerRemoteTaskProgress = (candidate: MobileAccessGateway): void => {
    const progressSink: TaskEventSink & TaskProgressSink = {
      broadcastTaskEvent: () => undefined,
      broadcastTaskProgress: snapshot => { candidate.broadcastTaskProgress(snapshot) },
    }
    const remove = taskEventHub.add(progressSink)
    candidate.broadcastTaskProgress(taskProgress.snapshot())
    const close = candidate.close.bind(candidate)
    Object.defineProperty(candidate, 'close', {
      configurable: true,
      value: async () => {
        remove()
        await close()
      },
    })
  }
  const startGateway = async (candidateConfig: PluginConfig): Promise<MobileAccessRuntime> => {
    const resolved = withInstallationIdentity(parseGatewayConfig({
      ...candidateConfig,
      upstreamOrigin: template.upstreamOrigin.origin,
    }, activeUpstreamOrigin), frpIdentity, candidateConfig.instanceId !== undefined)
    const candidate = new MobileAccessGateway(
      resolved,
      new JsonDeviceStore(resolved.stateFile, resolved.maxDevices, logger),
      mobileAccess,
      upstreamLoginUrl,
      webSocketPaths,
      blockedUpgradePaths,
      (source, code) => { logger.warn('%s discovery degraded while DSH remains available: %s', source, code) },
      clientModulePreferences,
      entry => { logger.warn('auth failure %s', JSON.stringify(entry)) },
      entry => { logger.warn('http failure %s', JSON.stringify(entry)) },
      entry => { logger.info('upstream auth %s', JSON.stringify(entry)) },
      entry => { logger.warn('slow api %s', JSON.stringify(entry)) },
      pushGatewayFacade,
    )
    await candidate.start()
    lanGateway = candidate
    const removeTaskSink = taskEventHub.add(candidate)
    return {
      close: async () => {
        if (lanGateway === candidate) lanGateway = undefined
        removeTaskSink()
        await candidate.close()
      },
    }
  }
  const startRuntime = async (): Promise<MobileAccessRuntime> => {
    if (loaded.kind === 'unconfigured') throw new Error(preparedLanSetup === undefined ? 'lan_setup_required' : 'lan_setup_restart_required')
    if (loaded.kind === 'fixed') return startGateway(loaded.config)
    const following = new FollowingMobileAccessRuntime(async () => {
      const { setup, fresh } = await readManagedSetupForStart(loaded.setupFile, managedSetupOverride ?? loaded.setup)
      const network = selectLanNetwork(undefined, setup.networkInterface)
      return {
        key: `${network.name}\0${network.address}\0${network.cidr}`,
        start: async () => {
          const runtime = await startGateway({
            ...loaded.config,
            ...await materializeManagedSetup(setup),
          })
          // This start re-issued the certificate and rebuilt the accepted authorities from
          // the setup it just read, so no saved switch is still waiting to be applied.
          // Only a start that really read the saved file has applied the pending switch.
          // Falling back to an older snapshot must leave the prompt in place.
          if (fresh) {
            trustedNetworksRestartRequired = false
            loopbackTunnelRestartRequired = false
          }
          return runtime
        },
      }
    }, (error) => {
      process.emitWarning(`DSH Mobile could not follow the current LAN address: ${error instanceof Error ? error.message : String(error)}`, {
        code: 'DSH_MOBILE_NETWORK_REFRESH',
      })
    })
    try {
      await following.initialize(2_000)
    } catch (error) {
      // A missing saved interface (Wi-Fi/Ethernet switch, docked laptop…)
      // must not take down all of DSH: stay dormant with the poller armed so
      // a returning network recovers on its own. Anything else is a real
      // failure and still fails boot loudly.
      if (!isNetworkSelectionError(error)) throw error
      const detail = error instanceof Error ? error.message : String(error)
      process.emitWarning(
        `DSH Mobile: ${detail}; mobile access stays dormant until the network returns or setup is re-run — DSH itself keeps running.`,
        { code: 'DSH_MOBILE_NETWORK_UNAVAILABLE' },
      )
      following.beginPolling(2_000)
    }
    return following
  }
  const lanControlFile = parseControlFile(config.controlFile)
  const lanControlStore = new JsonMobileAccessControlStore(lanControlFile, config.initiallyEnabled, logger)
  if (loaded.kind === 'unconfigured' && (await lanControlStore.load()).enabled) {
    await lanControlStore.save({ version: 1, enabled: false })
  }
  const lanController = new MobileAccessGatewayController(lanControlStore, startRuntime)
  const remoteDeviceFile = join(remoteDirectory, 'devices.json')
  const legacyCpolarDeviceFile = join(remoteDirectory, 'cpolar', 'devices.json')
  if (initialRemoteProvider === 'cpolar') {
    try {
      await lstat(remoteDeviceFile)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      try { await copyFile(legacyCpolarDeviceFile, remoteDeviceFile) } catch (copyError) {
        if ((copyError as NodeJS.ErrnoException).code !== 'ENOENT') throw copyError
      }
    }
  }
  const createRemoteGateway = async (publicOrigin: string, listenPort = 0): Promise<MobileAccessGateway> => {
      const resolved = remoteGatewayConfig(
        template,
        publicOrigin,
        remoteDeviceFile,
        remoteInstanceId,
        listenPort,
        instanceId,
      )
      const candidate = new MobileAccessGateway(
        resolved,
        new JsonDeviceStore(resolved.stateFile, resolved.maxDevices, logger),
        mobileAccess,
        upstreamLoginUrl,
        webSocketPaths,
        blockedUpgradePaths,
        undefined,
        clientModulePreferences,
        entry => { logger.warn('auth failure %s', JSON.stringify(entry)) },
        entry => { logger.warn('http failure %s', JSON.stringify(entry)) },
        entry => { logger.info('upstream auth %s', JSON.stringify(entry)) },
        entry => { logger.warn('slow api %s', JSON.stringify(entry)) },
        pushGatewayFacade,
      )
      registerRemoteTaskProgress(candidate)
      try { await candidate.start() } catch (error) {
        await candidate.close()
        throw error
      }
      return candidate
  }
  /**
   * Gateway factory for the experimental iroh provider.
   *
   * The endpoint identity resolves inside the controller start, so TLS is
   * ensured here per endpoint: a stable CA with a leaf for the exact
   * identity-derived DNS name. The gateway terminates TLS itself (provided
   * mode) and retains the pairing CA for the app to pin, exactly like the
   * self-signed FRP ingress. Device pairings share the remote device file
   * with the other remote providers.
   */
  const createIrohGateway = async (endpointId: string): Promise<MobileAccessGateway> => {
    const tls = await ensureIrohTls(endpointId, remoteDeviceFile, stateDirectory)
    const resolved = irohGatewayConfig(template, endpointId, remoteDeviceFile, tls)
    const candidate = new MobileAccessGateway(
      resolved,
      new JsonDeviceStore(resolved.stateFile, resolved.maxDevices, logger),
      mobileAccess,
      upstreamLoginUrl,
      webSocketPaths,
      blockedUpgradePaths,
      undefined,
      clientModulePreferences,
      entry => { logger.warn('auth failure %s', JSON.stringify(entry)) },
      entry => { logger.warn('http failure %s', JSON.stringify(entry)) },
      entry => { logger.info('upstream auth %s', JSON.stringify(entry)) },
    )
    registerRemoteTaskProgress(candidate)
    try { await candidate.start() } catch (error) {
      await candidate.close()
      throw error
    }
    return candidate
  }
  /**
   * Gateway factory for the FRP provider.
   *
   * The public-CA entry keeps the ordinary Caddy-fronted remote gateway. The
   * self-signed entry terminates TLS inside the gateway, so it first materializes
   * a leaf the pairing CA signed for the public IPv4 and then binds the ingress
   * configuration that keeps that CA pinned.
   */
  const createFrpGateway = async (publicOrigin: string, settings: FrpSettings): Promise<MobileAccessGateway> => {
    if (!isFrpSelfSignedIngress(settings)) return createRemoteGateway(publicOrigin)
    const ingress = await ensureFrpIngressCertificate(settings, remoteDeviceFile, Date.now(), undefined, stateDirectory)
    const resolved = frpIngressGatewayConfig(template, settings, remoteDeviceFile, ingress)
    const candidate = new MobileAccessGateway(
      resolved,
      new JsonDeviceStore(resolved.stateFile, resolved.maxDevices, logger),
      mobileAccess,
      upstreamLoginUrl,
      webSocketPaths,
      blockedUpgradePaths,
      undefined,
      clientModulePreferences,
      entry => { logger.warn('auth failure %s', JSON.stringify(entry)) },
      entry => { logger.warn('http failure %s', JSON.stringify(entry)) },
      entry => { logger.info('upstream auth %s', JSON.stringify(entry)) },
      entry => { logger.warn('slow api %s', JSON.stringify(entry)) },
      pushGatewayFacade,
    )
    registerRemoteTaskProgress(candidate)
    try { await candidate.start() } catch (error) {
      await candidate.close()
      throw error
    }
    return candidate
  }
  const createOriginGateway = async (settings: OriginSettings): Promise<MobileAccessGateway> => {
    const resolved = originGatewayConfig(template, settings, remoteDeviceFile, remoteInstanceId, settings.listenPort, instanceId)
    const candidate = new MobileAccessGateway(
      resolved, new JsonDeviceStore(resolved.stateFile, resolved.maxDevices, logger), mobileAccess,
      upstreamLoginUrl, webSocketPaths, blockedUpgradePaths, undefined, clientModulePreferences,
      entry => { logger.warn('auth failure %s', JSON.stringify(entry)) },
      entry => { logger.warn('http failure %s', JSON.stringify(entry)) },
      entry => { logger.info('upstream auth %s', JSON.stringify(entry)) },
      entry => { logger.warn('slow api %s', JSON.stringify(entry)) },
      pushGatewayFacade,
    )
    registerRemoteTaskProgress(candidate)
    try { await candidate.start() } catch (error) {
      await candidate.close()
      throw error
    }
    return candidate
  }
  const tailscaleStore = new JsonMobileAccessControlStore(join(remoteDirectory, 'control.json'), false, logger)
  const cpolarStore = new JsonMobileAccessControlStore(join(remoteDirectory, 'cpolar', 'control.json'), false, logger)
  const cloudflaredStore = new JsonMobileAccessControlStore(join(remoteDirectory, 'cloudflared', 'control.json'), false, logger)
  const frpStore = new JsonMobileAccessControlStore(join(remoteDirectory, 'frp', 'control.json'), false, logger)
  const originStore = new JsonMobileAccessControlStore(join(remoteDirectory, 'origin', 'control.json'), false, logger)
  const irohStore = new JsonMobileAccessControlStore(join(remoteDirectory, 'iroh', 'control.json'), false, logger)
  const caddyController = new CaddyController({
    store: createVolatileRemoteControlStore(),
    component: caddyComponent,
    config: caddyConfig,
    instanceId: remoteInstanceId,
    createGateway: settings => createRemoteGateway(settings.publicOrigin),
  })
  const originController = new ManagedOriginController({
    store: originStore,
    modeStore: new JsonOriginModeStore(join(remoteDirectory, 'origin', 'upstream.json')),
    external: new OriginController({ store: createVolatileRemoteControlStore(), config: originConfig, createGateway: createOriginGateway }),
    managed: caddyController,
  })
  const irohController = new IrohController({
    store: irohStore,
    component: irohComponent,
    dataDirectory: join(remoteDirectory, 'iroh', 'sidecar'),
    createGateway: endpointId => createIrohGateway(endpointId),
    onFailure: ({ errorCode, diagnostic }) => {
      logger.warn('iroh startup failed: %s%s', errorCode, diagnostic === undefined ? '' : `; ${diagnostic}`)
    },
    /**
     * Read the pairing CA the live gateway advertises. The fingerprint must
     * match the gateway instance id, otherwise a rotated CA would mint QR
     * codes no phone can pin.
     */
    resolvePairingCa: async () => {
      const gateway = irohController.gateway()
      if (gateway === undefined) throw new Error('iroh_not_ready')
      const paths = irohTlsPaths(remoteDeviceFile, stateDirectory)
      let pem: string
      try { pem = await readFile(paths.caCertFile, 'utf8') } catch (error) {
        throw new Error('iroh_pairing_failed', { cause: error })
      }
      const ca = new X509Certificate(pem)
      const fingerprint = ca.fingerprint256.replaceAll(':', '').toLowerCase()
      if (!ca.ca || fingerprint !== gateway.config.instanceId) throw new Error('iroh_pairing_failed')
      return { der: ca.raw, fingerprint }
    },
  })
  const remoteControllers: Record<RemoteProvider, RemoteProviderController> = {
    tailscale: new FunnelController({
      store: tailscaleStore,
      executable: funnelExecutable(import.meta.url),
      stateDirectory: join(remoteDirectory, 'tailscale'),
      ownedRoot: stateDirectory,
      hostname: `dsh-${instanceId.slice(0, 12)}`,
      createGateway: createRemoteGateway,
    }),
    cpolar: new CpolarController({
      store: cpolarStore,
      executable: cpolarComponent.executable,
      configFile: cpolarComponent.configFile,
      // Read from the loader config rather than a packaged setup file: a reserved
      // subdomain is a user preference, and the setup file only carries managed
      // gateway settings.
      ...(config.cpolarSubdomain === undefined ? {} : { subdomain: config.cpolarSubdomain }),
      ...(config.cpolarRegion === undefined ? {} : { region: config.cpolarRegion }),
      createGateway: createRemoteGateway,
      onDiagnostic: remoteChannelDiagnostic(logger),
    }),
    cloudflared: new CloudflaredController({
      store: cloudflaredStore,
      executable: cloudflaredComponent.executable,
      tunnel: cloudflaredTunnel,
      createGateway: createRemoteGateway,
      onDiagnostic: remoteChannelDiagnostic(logger),
    }),
    frp: new FrpController({
      store: frpStore,
      executable: frpComponent.executable,
      config: frpConfig,
      instanceId: remoteInstanceId,
      createGateway: createFrpGateway,
      /**
       * Hand the start-up self-check the CA the app itself pins.
       *
       * Only this module knows where the ingress material lives, so the anchor is
       * read here from the ingress directory instead of being guessed downstream.
       */
      resolveDiscoveryTrustAnchor: settings => readFrpIngressTrustAnchor(settings, remoteDeviceFile, stateDirectory),
      maintainIngressCertificate: async (settings, gateway) => {
        await ensureFrpIngressCertificate(settings, remoteDeviceFile, Date.now(), gateway.config.instanceId, stateDirectory)
        await gateway.refreshProvidedTls()
      },
    }),
    origin: originController,
    iroh: irohController,
  }
  const remoteProviders = new RemoteProviderCoordinator(initialRemoteProvider, remoteControllers, remoteProviderStore)
  const remoteController = () => remoteProviders.controller()
  // Remote gateways rotate inside their controllers; forward through the
  // current instance so stale gateways never receive events.
  for (const provider of REMOTE_PROVIDERS) {
    const controller = remoteControllers[provider]
    const taskSink: TaskEventSink = {
      broadcastTaskEvent: event => { controller.gateway()?.broadcastTaskEvent(event) },
    }
    taskEventHub.add(taskSink)
  }
  const remotePayload = (): Record<string, unknown> => ({ ...remoteControlPayload(
    remoteProviders.selected,
    remoteController().status(),
    remoteController().gateway(),
    {
      tailscale: remoteControllers.tailscale.status(),
      cpolar: remoteControllers.cpolar.status(),
      cloudflared: remoteControllers.cloudflared.status(),
      frp: remoteControllers.frp.status(),
      origin: remoteControllers.origin.status(),
      iroh: remoteControllers.iroh.status(),
    },
    cpolarComponent.status(),
    cloudflaredComponent.status(),
    cloudflaredTunnel.status(),
    frpComponent.status(),
    frpConfig.status(),
    originConfig.status(),
    caddyComponent.status(),
    irohComponent.status(),
  ), originMode: originController.mode(), caddyConfiguration: caddyConfig.status(), caddyState: caddyController.status(),
  ...(macFileAccess.applicable ? { macosHost: true, macFileAccess: macFileAccess.status() } : {}) })
  const lanPayload = (): Record<string, unknown> => ({
    ...(loaded.kind === 'unconfigured' ? {
      configured: preparedLanSetup !== undefined,
      restartRequired: preparedLanSetup !== undefined,
    } : {}),
    running: lanController.isRunning(),
    rebindSupported: loaded.kind === 'managed',
    ...(lanRebindRecoveryRequired ? { recoveryRequired: true } : {}),
    origin: lanGateway?.address().origin,
    ...(preparedLanSetup === undefined ? {} : { pendingOrigin: preparedLanSetup.origin }),
    ...(lanGateway === undefined ? {} : { extensions: lanGateway.extensionStatus() }),
  })
  const lanSetupPayload = async (): Promise<Record<string, unknown>> => {
    if (loaded.kind !== 'unconfigured' || preparedLanSetup !== undefined) return lanPayload()
    const networks = availableLanNetworks()
    const preferred = await preferredLanInterfaceNames()
    let recommendedAddress: string | undefined
    try { recommendedAddress = selectLanNetwork(undefined, undefined, undefined, preferred).address } catch { /* user chooses when selection is ambiguous */ }
    return {
      ...lanPayload(),
      networks: networks.map(network => ({
        name: network.name,
        address: network.address,
        cidr: network.cidr,
        recommended: network.address === recommendedAddress,
      })),
      listenPort: 3443,
      windowsFirewall: process.platform === 'win32',
    }
  }

  const trustedNetworksPayload = async (): Promise<Record<string, unknown>> => {
    if (loaded.kind !== 'managed') return { supported: false }
    const saved = parseManagedSetup(parseJsonText(await readFile(loaded.setupFile, 'utf8')))
    return {
      supported: true,
      extraAllowedCidrs: saved.extraAllowedCidrs ?? [],
      restartRequired: trustedNetworksRestartRequired,
      windowsFirewall: process.platform === 'win32',
    }
  }
  const loopbackTunnelPayload = async (): Promise<Record<string, unknown>> => {
    if (loaded.kind !== 'managed') return { supported: false }
    const saved = parseManagedSetup(parseJsonText(await readFile(loaded.setupFile, 'utf8')))
    return {
      supported: true,
      enabled: saved.loopbackTunnel === true,
      listenPort: saved.listenPort,
      // The port the visitor is bound to; equal to listenPort unless the administrator
      // deliberately pointed the tunnel somewhere else.
      tunnelPort: saved.loopbackTunnelPort ?? saved.listenPort,
      // The leaf SAN and the accepted authorities are fixed at listener start, so a
      // change needs the restart that re-issues the certificate.
      restartRequired: loopbackTunnelRestartRequired,
    }
  }
  const diagnosticsPayload = async (request: IncomingMessage): Promise<Record<string, unknown>> => {
    // Read through the reflection layer rather than the context proxy. The proxy throws
    // `cannot get property "connection" without inject` when the service is not available — which happens
    // while the fiber is between states, and this runs as a route callback rather than during activation.
    // `reflect.get` returns undefined in that case instead, and the diagnostics still describe everything
    // else that can be measured.
    // `ctx.reflect` is present on a real Cordis context, but the gateway's read falls back to the property when
    // it is not, so the two reads stay symmetrical: a host that passes a partial context must not have the
    // diagnostics route fail where the cookie path would not.
    const connection = ctx.reflect === undefined
      ? (ctx as Context & { readonly connection?: BrowserAuthenticatedConnection }).connection
      : ctx.reflect.get('connection') as BrowserAuthenticatedConnection | undefined
    const admission = connection?.admit?.(request)
    if (admission !== undefined && 'rejection' in admission) throw new HttpError(admission.rejection, 'authentication_failed')
    const indexCollector: DiagnosticIndexCollector = ctx.webServer
    let indexInjections: readonly { readonly kind: string; readonly text?: string }[] = []
    let indexInspectionUnavailable = false
    if (typeof indexCollector.collectIndexInjections === 'function') {
      try { indexInjections = indexCollector.collectIndexInjections(admission?.peer) }
      catch (inspectionError) {
        // Optional script observation must not hide other checks or expose another plugin's exception.
        void inspectionError
        indexInspectionUnavailable = true
      }
    } else indexInspectionUnavailable = true
    let interfaceName: string | undefined
    let networkError: string | undefined
    if (loaded.kind === 'managed') {
      try { interfaceName = selectLanNetwork(undefined, loaded.setup.networkInterface).name }
      catch { networkError = 'network_interface_unavailable' }
    }
    const remote = remoteController().status()
    const frpOrigin = remote.origin
    const frpSettings = remoteProviders.selected === 'frp' ? frpConfig.settings() : undefined
    const frpGateway = remoteControllers.frp.gateway()
    const pinnedFrpProbe = frpSettings !== undefined && isFrpSelfSignedIngress(frpSettings)
      && frpGateway !== undefined && frpOrigin !== undefined
      ? async (): Promise<{ state: 'ready' | 'unreachable'; latencyMs?: number }> => {
          try {
            const trustAnchorPem = await readFrpIngressTrustAnchor(frpSettings, remoteDeviceFile, stateDirectory)
            if (trustAnchorPem === undefined) return { state: 'unreachable' }
            const started = performance.now()
            const reachable = await defaultProbeDiscovery(
              { origin: frpOrigin, trustAnchorPem },
              frpGateway.config.instanceId,
              AbortSignal.timeout(5_500),
            )
            return reachable
              ? { state: 'ready', latencyMs: Math.max(0, Math.round(performance.now() - started)) }
              : { state: 'unreachable' }
          } catch {
            return { state: 'unreachable' }
          }
        }
      : undefined
    return collectConnectionDiagnostics({
      dshVersion,
      competingRemoteChannelBoot: hasCompetingRemoteChannelBoot(indexInjections),
      indexInspectionUnavailable,
      lan: {
        configured: loaded.kind !== 'unconfigured' || preparedLanSetup !== undefined,
        running: lanController.isRunning(),
        ...(lanGateway === undefined ? {} : { origin: lanGateway.address().origin, port: lanGateway.address().port }),
        ...(loaded.kind === 'managed' ? { configuredInterface: loaded.setup.networkInterface, port: loaded.setup.listenPort } : {}),
        ...(interfaceName === undefined ? {} : { interfaceName }),
        ...(networkError === undefined ? {} : { networkError }),
      },
      remote: {
        provider: remoteProviders.selected,
        running: remote.enabled,
        state: remote.state,
        ...(remote.origin === undefined ? {} : { origin: remote.origin }),
        ...(remote.errorCode === undefined ? {} : { errorCode: remote.errorCode }),
      },
    }, pinnedFrpProbe === undefined ? {} : { remote: pinnedFrpProbe }) as unknown as Record<string, unknown>
  }

  const legacyAdminAdmission = typeof connection?.requestRejection === 'function'
  const adminRoute: WebRoute & { readonly auth: 'required' } = {
    kind: 'prefix',
    path: LOCAL_ADMIN_PREFIX,
    auth: 'required',
    handler: async (request, response, peer?: AdminPeer) => {
      const authenticateDesktopAdmin = (): boolean => legacyAdminAdmission
        ? typeof connection?.requestRejection === 'function' && connection.requestRejection(request) === undefined
        : peer?.principal.kind === 'owner' && peer.signal.aborted === false
      try {
        const target = parseRequestTarget(request.url)
        // The destructive notification-key reset keeps its original loopback-only
        // source boundary; explicitly admitted, Core-authenticated NAS
        // administration continues to cover every other management route.
        const pushReset = target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/push/reset`
        assertLocalAdminTrust(request, request.method === 'POST', () => (
          (!legacyAdminAdmission || isLoopbackAddress(request.socket.remoteAddress ?? '') || supportsRemoteAdminAuthentication)
          && authenticateDesktopAdmin()
        ), pushReset ? [] : baseTemplate.adminAllowedCidrs)
        if (!legacyAdminAdmission && !authenticateDesktopAdmin()) throw new HttpError(401, 'admin_authentication_required')
        if (adminClosing) throw new HttpError(503, 'unavailable')
        if (target.search !== '') throw new HttpError(400, 'bad_request')
        if (pushReset) {
          if (request.method !== 'POST') throw new HttpError(405, 'method_not_allowed')
          const body = await readJsonObject(request, 1024)
          if (Object.keys(body).length !== 1 || body.confirm !== 'reset-web-push') throw new HttpError(400, 'bad_request')
          if (pushGatewayService === undefined) throw new HttpError(503, 'push_unavailable')
          await pushGatewayService.reset()
          sendJson(response, 200, { reset: true }, false)
          return
        }
        const lanControl = target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/control`
          || target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/control`
        if (request.method === 'GET' && lanControl) {
          sendJson(response, 200, lanPayload(), false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/setup`) {
          sendJson(response, 200, await lanSetupPayload(), false)
          return
        }
        if (target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/client-modules`) {
          const gateway = lanGateway ?? remoteController().gateway()
          if (gateway === undefined) throw new HttpError(409, 'mobile_access_not_running')
          const operation = new AbortController()
          const abort = (): void => { operation.abort() }
          response.once('close', abort)
          try {
            if (request.method === 'GET') {
              sendJson(response, 200, await gateway.describeClientModules(undefined, operation.signal), false)
              return
            }
            if (request.method !== 'POST') throw new HttpError(405, 'method_not_allowed')
            const body = await readJsonObject(request, template.maxBodyBytes)
            const keys = Object.keys(body)
            const configure = keys.every(key => key === 'excludedClientModules' || key === 'revision')
              && Object.prototype.hasOwnProperty.call(body, 'excludedClientModules')
              && (body.revision === undefined || typeof body.revision === 'string')
            const single = keys.length === 1 && (body.reset === true || body.measure === true)
            if (!configure && !single) throw new HttpError(400, 'bad_request')
            const view = body.measure === true
              ? await gateway.measureClientModules(undefined, operation.signal)
              : body.reset === true
              ? await gateway.resetClientModules(undefined, operation.signal)
              : await gateway.configureClientModules(body.excludedClientModules, undefined, operation.signal, typeof body.revision === 'string' ? body.revision : undefined)
            sendJson(response, 200, view, false)
          } catch (error) {
            if (!(error instanceof ClientModuleConflictError)) throw error
            sendJson(response, 409, { error: error.code, detail: error.detail }, false)
          } finally {
            response.removeListener('close', abort)
            operation.abort()
          }
          return
        }
        if (target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/trusted-networks`) {
          if (request.method === 'GET') {
            sendJson(response, 200, await trustedNetworksPayload(), false)
            return
          }
          if (request.method !== 'POST') throw new HttpError(405, 'method_not_allowed')
          if (loaded.kind !== 'managed') throw new HttpError(409, 'lan_trusted_networks_unavailable')
          const body = await readJsonObject(request, 4096)
          let values: readonly string[]
          try { values = parseAdditionalTrustedNetworks(body.extraAllowedCidrs) }
          catch { throw new HttpError(400, 'lan_trusted_networks_invalid') }
          await mutateLan(async () => {
            await saveManagedTrustedNetworks(loaded.setupFile, values)
            trustedNetworksRestartRequired = true
          })
          sendJson(response, 200, await trustedNetworksPayload(), false)
          return
        }
        if (target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/loopback-tunnel`) {
          if (request.method === 'GET') {
            sendJson(response, 200, await loopbackTunnelPayload(), false)
            return
          }
          if (request.method !== 'POST') throw new HttpError(405, 'method_not_allowed')
          if (loaded.kind !== 'managed') throw new HttpError(409, 'lan_loopback_tunnel_unavailable')
          const body = await readJsonObject(request, 4096)
          let enabled: boolean
          let port: number | undefined
          try {
            enabled = parseLoopbackTunnel(body.enabled)
            // An omitted port keeps whatever the record already holds, so an older panel
            // that does not send the field cannot clear a saved tunnel port.
            port = body.port === undefined ? undefined : parseLoopbackTunnelPort(body.port)
          } catch { throw new HttpError(400, 'lan_loopback_tunnel_invalid') }
          await mutateLan(async () => {
            // The listener is only stale when what it accepts actually changes: re-saving the
            // same value must not tell the operator to restart for nothing.
            const before = parseManagedSetup(parseJsonText(await readFile(loaded.setupFile, 'utf8')))
            const beforePort = before.loopbackTunnelPort ?? before.listenPort
            const saved = await saveManagedLoopbackTunnel(loaded.setupFile, enabled, port)
            const savedPort = saved.loopbackTunnelPort ?? saved.listenPort
            if (saved.loopbackTunnel !== (before.loopbackTunnel === true) || savedPort !== beforePort) {
              loopbackTunnelRestartRequired = true
            }
          })
          sendJson(response, 200, await loopbackTunnelPayload(), false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/diagnostics`) {
          sendJson(response, 200, await diagnosticsPayload(request), false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/release`) {
          sendJson(response, 200, await releaseManager.status(), false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/extensions/hosts`) {
          sendJson(response, 200, mobileAccess.hostStatus(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/extensions/recover`) {
          const body = await readJsonObject(request, 4096)
          if (typeof body.id !== 'string' || body.confirm !== true) throw new HttpError(400, 'bad_request')
          await mobileAccess.recoverExtension(body.id)
          sendJson(response, 200, mobileAccess.hostStatus(), false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/release/update/progress`) {
          // The update itself is one blocking request that can run for two
          // minutes; this is the only way the page can say what it is doing.
          sendJson(response, 200, releaseManager.updateProgress(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/release/update`) {
          await readJsonObject(request, 4096)
          sendJson(response, 200, await releaseManager.update(), false)
          return
        }
        if (request.method === 'POST' && lanControl) {
          const body = await readJsonObject(request, 4096)
          const running = body.running
          if (typeof running !== 'boolean') throw new HttpError(400, 'bad_request')
          if (running && loaded.kind === 'unconfigured') {
            throw new HttpError(409, preparedLanSetup === undefined ? 'lan_setup_required' : 'lan_setup_restart_required')
          }
          await mutateLan(async () => {
            if (running && lanRebindRecoveryRequired) throw new HttpError(409, 'lan_rebind_recovery_required')
            await lanController.setRunning(running)
          })
          sendJson(response, 200, lanPayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/setup`) {
          const body = await readJsonObject(request, 4096)
          if (loaded.kind !== 'unconfigured') throw new HttpError(409, 'lan_setup_already_configured')
          if (preparedLanSetup !== undefined) {
            sendJson(response, 200, await lanSetupPayload(), false)
            return
          }
          if (body.confirm !== true || typeof body.address !== 'string') throw new HttpError(400, 'bad_request')
          const network = availableLanNetworks().find(candidate => candidate.address === body.address)
          if (network === undefined) throw new HttpError(409, 'lan_setup_network_unavailable')
          try {
            preparedLanSetup = await prepareManagedLanSetup({
              setupFile: loaded.setupFile,
              controlFile: lanControlFile,
              network,
              listenPort: 3443,
              dshPort: ctx.webServer.port,
              configureFirewall: body.configureFirewall !== false,
            })
          } catch (error) {
            // `stack` never contains `cause`, and the actionable detail lives on
            // the message; log both so a failure stays diagnosable.
            logger.error('managed LAN setup failed: %s', error instanceof Error
              ? `${error.message}\n${error.stack ?? ''}`
              : String(error))
            throw new HttpError(409, 'lan_setup_failed')
          }
          sendJson(response, 200, await lanSetupPayload(), false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/networks`) {
          await lanConfigurationWork
          const networks = availableLanNetworks()
          const preferred = await preferredLanInterfaceNames()
          let recommendedAddress: string | undefined
          try { recommendedAddress = selectLanNetwork(undefined, undefined, undefined, preferred).address } catch { /* ambiguous; the user chooses */ }
          const currentInterface = loaded.kind === 'managed' ? (managedSetupOverride ?? loaded.setup).networkInterface : undefined
          sendJson(response, 200, {
            supported: loaded.kind === 'managed',
            currentInterface,
            listenPort: loaded.kind === 'managed' ? loaded.setup.listenPort : 3443,
            platform: process.platform,
            networks: networks.map(network => ({
              name: network.name,
              address: network.address,
              cidr: network.cidr,
              current: network.name === currentInterface,
              recommended: network.address === recommendedAddress,
            })),
          }, false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/rebind`) {
          if (loaded.kind !== 'managed') throw new HttpError(409, 'lan_rebind_unsupported')
          const body = await readJsonObject(request, 4096)
          const networkInterface = typeof body.networkInterface === 'string' ? body.networkInterface : ''
          if (networkInterface === '' || Object.keys(body).some(key => key !== 'networkInterface')) throw new HttpError(400, 'bad_request')
          const payload = await mutateLan(async () => {
            let network
            try { network = selectLanNetwork(undefined, networkInterface) }
            catch { throw new HttpError(409, 'lan_rebind_network_unavailable') }
            const current = managedSetupOverride ?? loaded.setup
            if (!lanRebindRecoveryRequired && current.networkInterface === networkInterface) throw new HttpError(409, 'lan_rebind_unchanged')
            const previousOrigin = lanGateway?.address().origin
            try {
              const result = await rebindManagedLan({
                setupFile: loaded.setupFile, controller: lanController, network,
                publish: setup => { managedSetupOverride = setup },
              })
              trustedNetworksRestartRequired = false
              loopbackTunnelRestartRequired = false
              lanRebindRecoveryRequired = false
              return { origin: lanGateway?.address().origin ?? `https://${network.address}:${String(result.setup.listenPort)}`,
                previousOrigin, restartRequired: false, disconnected: result.running, ready: lanGateway !== undefined }
            } catch (error) {
              if (error instanceof ManagedLanConfigurationError) throw new HttpError(409, 'lan_rebind_configuration_invalid')
              if (!(error instanceof MobileAccessReconfigurationError)) throw new HttpError(503, 'lan_rebind_unavailable')
              const recovered = error.recovered
              if (!recovered) lanRebindRecoveryRequired = true
              logger.error('managed LAN rebind failed; prior configuration restored: %s', String(recovered))
              throw new HttpError(500, recovered ? 'lan_rebind_failed' : 'lan_rebind_recovery_required')
            }
          })
          sendJson(response, 200, payload, false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/control`) {
          // Re-check while the grant is missing so opening System Settings and
          // coming back is enough; a granted result is final and skips the I/O.
          await macFileAccess.refresh()
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/macos-file-access/open-settings`) {
          // The renderer cannot navigate to x-apple.systempreferences, so the
          // host opens the pane on the Mac that owns the app.
          if (!macFileAccess.applicable) throw new HttpError(404, 'not_found')
          await openMacFullDiskAccessSettings()
          sendJson(response, 200, { opened: true }, false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/provider`) {
          const body = await readJsonObject(request, 4096)
          if (body.provider !== 'tailscale' && body.provider !== 'cpolar' && body.provider !== 'cloudflared'
            && body.provider !== 'frp' && body.provider !== 'origin' && body.provider !== 'iroh') {
            throw new HttpError(400, 'bad_request')
          }
          await remoteProviders.select(body.provider)
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/origin/configure`) {
          const body = await readJsonObject(request, 8192)
          await remoteProviders.mutate(async () => {
            await originConfig.configure(body)
            if (remoteControllers.origin.status().enabled) await remoteControllers.origin.reconnect()
          })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/origin/purge`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          await remoteProviders.mutate(async () => {
            await remoteControllers.origin.setEnabled(false)
            await originConfig.purge()
          })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/cpolar/component/install`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          logger.info('cpolar component install started')
          const tracker = installTracker('cpolar')
          try {
            await remoteProviders.mutate(async () => cpolarComponent.install({
              signal: tracker.begin(),
              onProgress: (received, total, attempt) => { tracker.reportProgress(received, total, attempt) },
            }))
            logger.info('cpolar component install completed')
          } catch (error) {
            const cause = error instanceof Error && error.cause instanceof Error ? error.cause : undefined
            logger.error('cpolar component install failed: %s%s',
              error instanceof Error ? error.stack ?? error.message : String(error),
              cause === undefined ? '' : `; cause: ${cause.message}`)
            throw error
          } finally {
            tracker.finish()
          }
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/cpolar/configure`) {
          const body = await readJsonObject(request, 4096)
          await remoteProviders.mutate(async () => cpolarComponent.configure(body.authtoken))
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/cpolar/component/purge`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          await remoteProviders.mutate(async () => {
            await remoteControllers.cpolar.setEnabled(false)
            await cpolarComponent.purge()
          })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/components/progress`) {
          // Small and polled while an install runs, so it carries only what the
          // indicator needs rather than the whole remote payload.
          const progress: Record<string, unknown> = {}
          for (const [name, tracker] of componentInstallProgress) {
            const snapshot = tracker.snapshot()
            progress[name] = {
              active: snapshot.active,
              phase: snapshot.phase,
              received: snapshot.received,
              total: snapshot.total,
            }
          }
          sendJson(response, 200, { components: progress }, false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/components/cancel`) {
          const body = await readJsonObject(request, 4096)
          const component = body.component
          if (typeof component !== 'string') throw new HttpError(400, 'bad_request')
          const cancelled = installTracker(component).cancel()
          sendJson(response, 200, { cancelled }, false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/cloudflared/component/install`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          logger.info('cloudflared component install started')
          const tracker = installTracker('cloudflared')
          try {
            await remoteProviders.mutate(async () => cloudflaredComponent.install({
              signal: tracker.begin(),
              onProgress: (received, total, attempt) => { tracker.reportProgress(received, total, attempt) },
            }))
            tracker.reportPhase('verifying')
            logger.info('cloudflared component install completed')
          } catch (error) {
            const cause = error instanceof Error && error.cause instanceof Error ? error.cause : undefined
            logger.error('cloudflared component install failed: %s%s', error instanceof Error ? error.stack ?? error.message : String(error),
              cause === undefined ? '' : `; cause: ${cause.message}`)
            throw error
          } finally {
            tracker.finish()
          }
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/cloudflared/component/purge`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          await remoteProviders.mutate(async () => {
            await remoteControllers.cloudflared.setEnabled(false)
            await cloudflaredComponent.purge()
          })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/caddy/component/install`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          logger.info('caddy component install started')
          try {
            await remoteProviders.mutate(async () => caddyComponent.install())
            logger.info('caddy component install completed')
          } catch (error) {
            const cause = error instanceof Error && error.cause instanceof Error ? error.cause : undefined
            logger.error('caddy component install failed: %s%s', error instanceof Error ? error.stack ?? error.message : String(error),
              cause === undefined ? '' : `; cause: ${cause.message}`)
            throw error
          }
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/caddy/settings`) {
          const body = await readJsonObject(request, 8192)
          if (body.connect !== undefined && typeof body.connect !== 'boolean') throw new HttpError(400, 'bad_request')
          const configure = async (): Promise<void> => {
            if (body.connect === true && !caddyComponent.status().installed) throw new HttpError(409, 'caddy_component_unavailable')
            await caddyConfig.configure(body.settings, { secretId: body.secretId ?? '', secretKey: body.secretKey ?? '' })
            if (body.connect === true) {
              await originController.setEnabled(false)
              await originController.selectMode('managed')
              await originController.reconnect()
            } else if (originController.mode() === 'managed' && originController.status().enabled) await originController.reconnect()
          }
          if (body.connect === true) await remoteProviders.mutateSelected('origin', configure)
          else await remoteProviders.mutate(configure)
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/origin/mode`) {
          const body = await readJsonObject(request, 4096)
          if (body.mode !== 'external' && body.mode !== 'managed') throw new HttpError(400, 'bad_request')
          const mode = body.mode
          if (mode === 'managed' && !caddyComponent.status().installed) throw new HttpError(409, 'caddy_component_unavailable')
          await remoteProviders.mutate(async () => { await originController.selectMode(mode) })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/caddy/component/purge`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          await remoteProviders.mutate(async () => {
            if (originController.mode() === 'managed') {
              await originController.setEnabled(false)
              await originController.selectMode('external')
            }
            await caddyComponent.purge()
            await caddyConfig.purge()
          })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/cloudflared/tunnel`) {
          const body = await readJsonObject(request, 8192)
          if (body.connect !== undefined && typeof body.connect !== 'boolean') throw new HttpError(400, 'bad_request')
          const configure = async (): Promise<void> => {
            await cloudflaredTunnel.configure(mergeSavedCloudflaredTunnelSettings(body, cloudflaredTunnel.settings()))
            if (body.connect === true && !remoteControllers.cloudflared.status().enabled) {
              await remoteControllers.cloudflared.setEnabled(true)
            } else if (remoteControllers.cloudflared.status().enabled) {
              await remoteControllers.cloudflared.reconnect()
            }
          }
          if (body.connect === true) await remoteProviders.mutateSelected('cloudflared', configure)
          else await remoteProviders.mutate(configure)
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/cloudflared/tunnel/purge`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          await remoteProviders.mutate(async () => {
            await remoteControllers.cloudflared.setEnabled(false)
            await cloudflaredTunnel.purge()
          })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/frp/component/install`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          logger.info('frpc component install started')
          const tracker = installTracker('frp')
          try {
            await remoteProviders.mutate(async () => frpComponent.install({
              signal: tracker.begin(),
              onProgress: (received, total, attempt) => { tracker.reportProgress(received, total, attempt) },
            }))
            logger.info('frpc component install completed')
          } catch (error) {
            const cause = error instanceof Error && error.cause instanceof Error ? error.cause : undefined
            logger.error('frpc component install failed: %s%s', error instanceof Error ? error.stack ?? error.message : String(error),
              cause === undefined ? '' : `; cause: ${cause.message}`)
            throw error
          } finally {
            tracker.finish()
          }
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/frp/configure`) {
          const body = await readJsonObject(request, 4096)
          await remoteProviders.mutate(async () => {
            const saved = frpConfig.settings()
            // Only the saved frps endpoint may reuse its write-only token.
            const reuseToken = body.token === '' && saved !== undefined
              && body.serverAddress === saved.serverAddress && body.serverPort === saved.serverPort
            await frpConfig.configure(reuseToken ? { ...body, token: saved.token } : body)
            if (remoteControllers.frp.status().enabled) await remoteControllers.frp.reconnect()
          })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/iroh/component/install`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          logger.info('iroh component install started')
          const tracker = installTracker('iroh')
          try {
            await remoteProviders.mutate(async () => irohComponent.install({
              signal: tracker.begin(),
              onProgress: (received, total, attempt) => { tracker.reportProgress(received, total, attempt) },
            }))
            logger.info('iroh component install completed')
          } catch (error) {
            const cause = error instanceof Error && error.cause instanceof Error ? error.cause : undefined
            logger.error('iroh component install failed: %s%s', error instanceof Error ? error.stack ?? error.message : String(error),
              cause === undefined ? '' : `; cause: ${cause.message}`)
            throw error
          } finally {
            tracker.finish()
          }
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/iroh/component/purge`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          logger.info('iroh component purge started')
          try {
            await remoteProviders.mutate(async () => {
              if (remoteControllers.iroh.status().enabled) throw new HttpError(409, 'iroh_component_running')
              await remoteControllers.iroh.setEnabled(false)
              await irohComponent.purge()
            })
            logger.info('iroh component purge completed')
          } catch (error) {
            const cause = error instanceof Error && error.cause instanceof Error ? error.cause : undefined
            logger.error('iroh component purge failed: %s%s', error instanceof Error ? error.stack ?? error.message : String(error),
              cause === undefined ? '' : `; cause: ${cause.message}`)
            throw error
          }
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/iroh/pairing/begin`) {
          await readJsonObject(request, 4096)
          logger.info('iroh pairing window requested')
          // The descriptor carries one-time secrets: log only the outcome,
          // never the code, token, or encoded payload.
          const pairing = await remoteProviders.mutateSelected('iroh', async () => irohController.beginPairing())
            .catch((error: unknown) => {
              const code = error instanceof Error ? error.message : String(error)
              logger.error('iroh pairing failed: %s', code)
              if (error instanceof HttpError) throw error
              throw new HttpError(409, code === 'iroh_not_ready' ? 'iroh_not_ready' : 'iroh_pairing_failed')
            })
          let qrSvg = ''
          try {
            qrSvg = await renderIrohPairingQr(pairing.encoded)
          } catch (error) {
            // The window stays open and the descriptor is still usable; the
            // reason is logged so an empty code is not a silent mystery.
            logger.warn('iroh pairing qr render failed: %s', error instanceof Error ? error.message : String(error))
          }
          logger.info('iroh pairing window opened')
          sendJson(response, 201, { ...pairing.descriptor, qrSvg }, false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/frp/attach-plan`) {
          const body = await readJsonObject(request, 8192)
          // Read-only preview: the token stays masked and no configuration is written.
          const settings = mergeSavedFrpSettings(body, frpConfig.settings())
          // This route is callable by any same-origin client script. Never return
          // the saved token, even if a caller asks for an unmasked preview.
          // The preview must carry the same proxy name the provider writes, so a
          // copied frpc.toml registers exactly like the managed one.
          const options = { configFile: frpConfig.runtimeConfigFile, proxyName: frpConfig.proxyName }
          logger.info('frp attach plan requested mode=%s entryTls=%s vhostHttpPort=%d',
            settings.mode ?? 'deploy', settings.entryTls ?? 'public-ip-cert', resolveFrpVhostHttpPort(settings))
          sendJson(response, 200, {
            ...remotePayload(),
            frpAttachPlan: createFrpAttachPlan(settings, options),
            frpAttachTemplate: createFrpAttachTemplate(settings, options),
          }, false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/frp/self-check`) {
          const settings = frpConfig.settings()
          if (settings === undefined) throw new HttpError(409, 'frp_config_missing')
          const check = await frpIngressSelfCheck(settings, remoteDeviceFile, stateDirectory)
          // TCP reachability is advisory; only authenticated discovery verifies
          // that the public tunnel reaches this DSH instance.
          const entry = resolveFrpEntryProbe(settings)
          const [frpsReachable, entryReachable] = await Promise.all([
            probeTcpReachable(settings.serverAddress, settings.serverPort),
            probeTcpReachable(entry.host, entry.port),
          ])
          sendJson(response, 200, {
            ...remotePayload(),
            frpSelfCheck: {
              ...check,
              // Only stable booleans and the CA fingerprint leave this route: no
              // token, no key material, and no private file paths.
              frpsReachable,
              entryReachable,
              frpc: remoteController().status(),
              component: frpComponent.status(),
            },
          }, false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/websocket-paths`) {
          sendJson(response, 200, { paths: webSocketPaths.list() }, false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/websocket-paths/blocked`) {
          sendJson(response, 200, { blocked: blockedUpgradePaths.report() }, false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/websocket-paths`) {
          const body = await readJsonObject(request, 4096)
          if (!Array.isArray(body.paths)) throw new HttpError(400, 'bad_request')
          const paths = await webSocketPaths.replace(body.paths)
          logger.info('websocket upgrade paths updated count=%d paths=%o', paths.length, paths)
          sendJson(response, 200, { paths }, false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/frp/vps/host-keys`) {
          const body = await readJsonObject(request, 8192)
          const serverAddress = typeof body.serverAddress === 'string' ? body.serverAddress : ''
          logger.info('vps host keys requested host=%s sshUser=%s sshPort=%d',
            serverAddress, String(body.sshUser), Number(body.sshPort))
          const hostKeys = await fetchVpsHostKeys(serverAddress, {
            sshUser: body.sshUser,
            sshPort: body.sshPort,
            ...(body.sshKeyPath === undefined || body.sshKeyPath === '' ? {} : { sshKeyPath: body.sshKeyPath }),
          }, {
            log(event, fields) { logger.info('vps host keys event=%s fields=%o', event, fields) },
          })
          for (const key of hostKeys) logger.info('vps host key host=%s type=%s fingerprint=%s', serverAddress, key.keyType, key.fingerprint)
          sendJson(response, 200, { ...remotePayload(), vpsHostKeys: hostKeys }, false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/frp/vps/deploy`) {
          const body = await readJsonObject(request, 8192)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          logger.info('vps deploy requested host=%s port=%d sshUser=%s sshPort=%d keyProvided=%s fingerprints=%s',
            String(body.serverAddress), Number(body.serverPort), String(body.sshUser), Number(body.sshPort), body.sshKeyPath === undefined ? 'false' : 'true',
            Array.isArray(body.hostFingerprints) ? String(body.hostFingerprints.length) : 'none')
          const deployment = await remoteProviders.mutate(async () => {
            // Blank fields keep their saved values so a saved token can stay empty.
            const settings = mergeSavedFrpSettings(body, frpConfig.settings())
            const result = await deployVps(settings, parseVpsDeploymentInput({
              sshUser: body.sshUser,
              sshPort: body.sshPort,
              ...(body.sshKeyPath === undefined ? {} : { sshKeyPath: body.sshKeyPath }),
              hostFingerprints: body.hostFingerprints,
            }), {
              log(event, fields) { logger.info('vps deploy event=%s fields=%o', event, fields) },
            })
            await frpConfig.configure(settings)
            logger.info('vps deploy completed host=%s origin=%s checks=%d', settings.serverAddress, settings.publicOrigin, result.checks.length)
            return result
          })
          sendJson(response, 200, { ...remotePayload(), vpsDeployment: deployment }, false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/frp/vps/uninstall-script`) {
          const body = await readJsonObject(request, 4096)
          const savedTarget = mergeSavedFrpTarget(body, frpConfig.settings())
          const script = createVpsUninstallScript({
            serverPort: savedTarget.serverPort,
            ...(body.certName === undefined || body.certName === '' ? {} : { certName: body.certName }),
          })
          sendJson(response, 200, { ...remotePayload(), vpsUninstallScript: script }, false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/frp/vps/uninstall`) {
          const body = await readJsonObject(request, 8192)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          logger.info('vps uninstall requested host=%s sshUser=%s sshPort=%d',
            String(body.serverAddress), String(body.sshUser), Number(body.sshPort))
          const removal = await remoteProviders.mutate(async () => {
            const savedTarget = mergeSavedFrpTarget(body, frpConfig.settings())
            const result = await uninstallVps(savedTarget.serverAddress, {
              serverPort: savedTarget.serverPort,
              ...(body.certName === undefined || body.certName === '' ? {} : { certName: body.certName }),
            }, parseVpsDeploymentInput({
              sshUser: body.sshUser,
              sshPort: body.sshPort,
              ...(body.sshKeyPath === undefined ? {} : { sshKeyPath: body.sshKeyPath }),
              hostFingerprints: body.hostFingerprints,
            }), {
              log(event, fields) { logger.info('vps uninstall event=%s fields=%o', event, fields) },
            })
            logger.info('vps uninstall completed host=%s checks=%d', result.serverAddress, result.checks.length)
            return result
          })
          sendJson(response, 200, { ...remotePayload(), vpsUninstall: removal }, false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/frp/component/purge`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          await remoteProviders.mutate(async () => {
            await remoteControllers.frp.setEnabled(false)
            await settleCleanupSteps([
              () => frpComponent.purge().then(() => undefined),
              () => frpConfig.purge().then(() => undefined),
              () => purgeFrpIngressCertificates(remoteDeviceFile, stateDirectory),
            ])
          })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/control`) {
          const body = await readJsonObject(request, 4096)
          const running = body.running
          if (typeof running !== 'boolean') throw new HttpError(400, 'bad_request')
          if (body.provider !== undefined && body.provider !== 'tailscale' && body.provider !== 'cpolar'
            && body.provider !== 'cloudflared' && body.provider !== 'frp' && body.provider !== 'origin'
            && body.provider !== 'iroh') throw new HttpError(400, 'bad_request')
          const control = async (controller: RemoteProviderController): Promise<void> => { await controller.setEnabled(running) }
          if (body.provider !== undefined) await remoteProviders.mutateSelected(body.provider, control)
          else await remoteProviders.mutate(control)
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/reconnect`) {
          await readJsonObject(request, 4096)
          await remoteProviders.mutate(async controller => controller.reconnect())
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/reset`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          await remoteProviders.mutate(async controller => {
            await controller.reset()
            await rm(remoteDeviceFile, { force: true })
          })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (target.decodedPathname.startsWith(`${LOCAL_ADMIN_PREFIX}/remote/`)) {
          const active = remoteController().gateway()
          if (active === undefined) throw new HttpError(409, 'gateway_stopped')
          await active.localAdminRoute(`${LOCAL_ADMIN_PREFIX}/remote`, authenticateDesktopAdmin, baseTemplate.adminAllowedCidrs).handler(request, response)
          return
        }
        if (target.decodedPathname.startsWith(`${LOCAL_ADMIN_PREFIX}/lan/`)) {
          const active = lanGateway
          if (active === undefined) throw new HttpError(409, 'gateway_stopped')
          await active.localAdminRoute(`${LOCAL_ADMIN_PREFIX}/lan`, authenticateDesktopAdmin, baseTemplate.adminAllowedCidrs).handler(request, response)
          return
        }
        const active = lanGateway
        if (active === undefined) throw new HttpError(409, 'gateway_stopped')
        await active.localAdminRoute(LOCAL_ADMIN_PREFIX, authenticateDesktopAdmin, baseTemplate.adminAllowedCidrs).handler(request, response)
      } catch (error) {
        const mapped = mapAdminError(error)
        if (response.headersSent) response.destroy()
        else sendFailure(response, mapped.status, mapped.code, false)
      }
    },
  }

  await ctx.effect(async () => {
    const unregister = ctx.webServer.register(adminRoute)
    const stopAdmin = (): void => { adminClosing = true; unregister() }
    const drainRemoteWork = async (): Promise<void> => {
      const draining = remoteProviders.close()
      caddyController.cancelPendingStart()
      await settleCleanupSteps([
        () => caddyComponent.close(),
        () => draining,
      ])
    }
    const disposeMobileCommand = ctx.commands.register({
      name: 'mobile',
      description: '定制手机界面或添加电脑能力',
      input: { hint: '<要做什么>' },
      handler: async ({ agent, rawInput }) => {
        const task = rawInput.trim()
        if (task === '') return { kind: 'error', text: '请带上需求，例如：/mobile 把手机端改成深色主题' }
        // Collect the current customization state so the guide does not
        // overwrite earlier /mobile work blindly.
        const hostStates = new Map(mobileAccess.hostStatus().hosts.map(host => [host.id, host]))
        const state: MobileGuideState = {
          directory: stateDirectory,
          hasCustomCss: await existsRegularFile(template.customCssFile),
          hasCustomJs: await existsRegularFile(template.customScriptFile),
          extensions: mobileAccess.manifest().map(entry => {
            const host = hostStates.get(entry.id)
            return { id: entry.id, name: entry.name, version: entry.version,
              ...(host === undefined ? {} : { executionMode: host.mode, executionState: host.state }) }
          }),
          failedExtensionCount: mobileAccess.status().failed,
        }
        const guide = buildMobileGuide(state)
        // A plugin-source message renders as a collapsed context-injection row
        // (label "dsh-mobile", one-line notice summary) instead of a user bubble,
        // while steering still wakes the agent with the full guide as input.
        agent.steer(createUserMessage({
          content: [{ type: 'text', text: `${guide}\n\n用户需求：${task}` }],
          source: {
            kind: 'plugin:dsh-mobile',
            form: 'notice',
            summary: boundContextSummary(`/mobile ${task}`),
          },
        }))
        return { kind: 'success', text: '已把需求交给 DSH 处理，改动会在手机端几秒内生效。' }
      },
    })
    let disposePushRuntimeInjection: (() => void | Promise<void>) | undefined
    try {
      const pushHostPresent = pushHostServices.every(service => ctx.get(service) !== undefined)
      if (pushHostPresent) beginPushRuntimeReadiness()
      const pushRuntimeFiber = ctx.inject(pushHostServices, pushContext => {
        const generation = startPushRuntimeGeneration(pushContext as unknown as ContextLike)
        return () => closePushRuntimeGeneration(generation)
      })
      disposePushRuntimeInjection = () => pushRuntimeFiber.dispose()
      if (pushHostPresent) {
        await pushRuntimeFiber.await()
        const generation = activePushRuntimeGeneration
        if (generation !== undefined) await generation.ready
      }
      await mobileAccess.startLocal(template.extensionsDir, ctx, { hostExecution: template.hostExecution })
      await lanController.initialize()
      const stores: Record<RemoteProvider, JsonMobileAccessControlStore> = {
        tailscale: tailscaleStore,
        cpolar: cpolarStore,
        cloudflared: cloudflaredStore,
        frp: frpStore,
        origin: originStore,
        iroh: irohStore,
      }
      const prepared = await prepareDisabledRemoteProviders(remoteProviders.selected, stores)
      for (const provider of REMOTE_PROVIDERS) {
        if (provider === remoteProviders.selected) await remoteControllers[provider].initialize()
        else await remoteControllers[provider].initialize(prepared.get(provider))
      }
      // Broadcast discovery degrades silently when its UDP port cannot be bound, which
      // otherwise leaves "the phone cannot find this computer" with no visible cause.
      const lanDiscovery = lanGateway?.discoveryStatus()
      if (lanDiscovery !== undefined && !lanDiscovery.broadcast) {
        logger.warn(
          'broadcast discovery is unavailable (%s); mDNS is still published, so pair manually or free the UDP port',
          lanDiscovery.errorCode ?? 'unknown_cause',
        )
      }
      if (lanDiscovery?.mobileAssetsErrorCode !== undefined) {
        logger.warn(
          'a bundled mobile asset is missing (%s); the phone frontend will serve without it',
          lanDiscovery.mobileAssetsErrorCode,
        )
      }
      // Windows refused the user-only access list for a private file. The plugin
      // runs, but the pairing credentials and keys are readable by other accounts
      // on this computer; the operator has to know, because only they can change it.
      const privateFiles = privateFileProtection()
      if (privateFiles.degraded) {
        const refused = [privateFiles.stage, privateFiles.code === undefined ? undefined : String(privateFiles.code)]
          .filter((part): part is string => part !== undefined)
          .join(' ')
        logger.warn(
          'private files are stored with inherited access rather than this account only (%s); '
          + 'other accounts on this computer can read them, so use a local NTFS profile',
          refused === '' ? 'acl-apply' : refused,
        )
      }
    } catch (error) {
      try {
        await settleCleanupSteps([
          stopAdmin,
          drainRemoteWork,
          () => releaseManager.dispose(),
          () => lanConfigurationWork,
          disposeMobileCommand,
          disposeTaskEvents,
          disposeTaskProgress,
          async () => {
            const results = await Promise.allSettled(Object.values(remoteControllers).map(controller => controller.close()))
            const failures = results.filter(result => result.status === 'rejected').map(result => result.reason as unknown)
            if (failures.length > 0) throw new AggregateError(failures, 'remote provider cleanup failed')
          },
          () => lanController.close(),
          () => disposePushRuntimeInjection?.(),
          closePushRuntime,
          () => mobileAccess.stopLocal(),
          unregisterBuiltin,
        ])
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'DSH Mobile initialization and cleanup failed')
      }
      throw error
    }
    return async () => {
      await settleCleanupSteps([
        stopAdmin,
        drainRemoteWork,
        () => releaseManager.dispose(),
        () => lanConfigurationWork,
        disposeMobileCommand,
        disposeTaskEvents,
        disposeTaskProgress,
        async () => {
          const results = await Promise.allSettled(Object.values(remoteControllers).map(controller => controller.close()))
          const failures = results.filter(result => result.status === 'rejected').map(result => result.reason as unknown)
          if (failures.length > 0) throw new AggregateError(failures, 'remote provider cleanup failed')
        },
        () => lanController.close(),
        () => disposePushRuntimeInjection?.(),
        closePushRuntime,
        () => mobileAccess.stopLocal(),
        unregisterBuiltin,
      ])
    }
  }, 'dsh-mobile: independent LAN and selectable remote providers with /mobile command')
}
