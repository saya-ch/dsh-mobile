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
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { copyFile, lstat, readFile, realpath, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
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
import { irohRelayConfiguration, sameIrohRelaySettings, irohRelayChangeRequiresRePair, irohSidecarSupportsPolicy, irohSidecarSupportsRelay, JsonIrohRelayStore, parseIrohRelaySettings, type IrohRelayConfiguration } from './iroh-relay-config.js'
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
import {
  PushGatewayCoordinator,
  type PushGatewayApnsCoordinator,
  type PushGatewayOriginBinding,
  type PushGatewayService,
} from './mobile-push/gateway.js'
import {
  ApnsConfigStore,
  apnsConfigFingerprint,
  describeApnsConfig,
  prepareApnsConfig,
  type ApnsConfig,
} from './mobile-push/apns-config.js'
import {
  APNS_EDIT_REVISION_HEADER,
  APNS_EDIT_REVISION_PATTERN,
  ApnsAdminError,
  type ApnsAdminEditStatus,
  type ApnsAdminUpdate,
} from './mobile-push/apns-contracts.js'
import { ApnsDelivery, type ApnsActiveConfig } from './mobile-push/apns-delivery.js'
import { ApnsRegistry } from './mobile-push/apns-registry.js'
import { ApnsSender } from './mobile-push/apns-sender.js'
import { MobilePushService } from './mobile-push/service.js'
import type { ContextLike, PushConfig, PushHost, PushOwner } from './mobile-push/contracts.js'
import { loadOrCreateInstallationId } from './installation-id.js'
import { withInstallationIdentity } from './gateway-identity.js'
import {
  configuredRemoteProvider,
  JsonRemoteProviderStore,
  prepareDisabledRemoteProviders,
  RemoteProviderChangedError,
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
  parseExtraAccessAddresses,
  parseLoopbackTunnel,
  parseLoopbackTunnelPort,
  parseManagedSetup,
  readManagedSetupForStart,
  saveManagedAccessAddresses,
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

/**
 * The text a component failure is logged with: its stack, preceded by its cause when it
 * has one.
 *
 * The cause goes on a line of its own rather than being appended to the stack. Appended
 * (`…:770:7); cause: read ECONNRESET`) it steals the `:line:column` that ends the last
 * frame's location, so that frame stops naming a module position and the attribution
 * falls through to the frame below it. On a
 * single-frame stack nothing is left to attribute, so the report reads `unknown` while
 * the cause text pollutes the value and the file name and line number; on a multi-frame
 * stack the intact inner frames still decide, so the tag does not move. Newline-separated,
 * the stack stays intact and the cause is still the first thing a reader sees.
 *
 * Only the direct cause and the first five direct AggregateError entries are read;
 * nested causes and aggregates are not traversed, even when they contain cycles.
 * Aggregate entries use Error messages only, never their stacks or arbitrary objects.
 *
 * Each detail message is sanitised to a single line before it is prepended: line
 * breaks become spaces, the result is trimmed, overlong text is cut to 300 characters
 * with an ellipsis, and an empty message adds no line. This preserves the intact
 * outer stack and leaves privacy redaction to the existing downstream scrubber.
 */
export function failureText(error: unknown): string {
  const text = error instanceof Error ? error.stack ?? error.message : String(error)
  const details: string[] = []
  const appendMessage = (label: string, detail: Error): void => {
    const firstLine = detail.message.replace(/[\r\n]+/gu, ' ').trim()
    if (firstLine === '') return
    const message = firstLine.length > 300 ? `${firstLine.slice(0, 299)}…` : firstLine
    details.push(`${label}: ${message}`)
  }
  if (error instanceof Error && error.cause instanceof Error) appendMessage('cause', error.cause)
  if (error instanceof AggregateError) {
    for (const [index, entry] of error.errors.slice(0, 5).entries()) {
      if (entry instanceof Error) appendMessage(`error ${index + 1}`, entry)
    }
  }
  return details.length > 0 ? `${details.join('\n')}\n${text}` : text
}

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
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]'])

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
  // A remote channel (cpolar/FRP/own reverse proxy) advertises its public origin in this event
  // while the gateway still authenticates the loopback WebServer. Strict origin equality drops the
  // only token-bearing entry and fails every route with upstream_unavailable/target-unavailable.
  // Keep an exact match first for compatibility, then rebuild a token published by a non-loopback
  // entry (remote channel / paired LAN) only for a loopback upstream: the gateway authenticates the
  // loopback WebServer, so a token minted for another loopback service must not be replayed here.
  // A bound LAN/public upstream keeps its strict audience check.
  let remoteToken: string | undefined
  for (const entry of entries) {
    if (typeof entry?.url !== 'string') continue
    const url = URL.parse(entry.url)
    if (url === null || url.pathname !== '/'
      || url.username !== '' || url.password !== '' || url.hash !== '') continue
    const token = url.searchParams.get('token') ?? undefined
    if ((token?.length ?? 0) === 0) continue
    if (url.origin === upstreamOrigin.origin) return entry.url
    if (remoteToken === undefined
      && LOOPBACK_HOSTNAMES.has(upstreamOrigin.hostname)
      && !LOOPBACK_HOSTNAMES.has(url.hostname)) remoteToken = token
  }
  if (remoteToken !== undefined) {
    const rebuilt = new URL(upstreamOrigin.origin)
    rebuilt.searchParams.set('token', remoteToken)
    return rebuilt.href
  }
  return undefined
}

export const ADMIN_STARTUP_WAIT_TIMEOUT_MS = 15_000
export const PUSH_CONFIG_STARTUP_WAIT_TIMEOUT_MS = 5_000

/** Wait for an optional startup service with a bounded timeout and removable waiter. */
export function awaitOptionalReadiness<T>(
  waiters: Set<(value: T | undefined) => void>,
  timeoutMs: number,
): Promise<T | undefined> {
  return new Promise<T | undefined>(resolve => {
    let settled = false
    const finish = (value: T | undefined): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      waiters.delete(finish)
      resolve(value)
    }
    const timer = setTimeout(() => finish(undefined), timeoutMs)
    timer.unref?.()
    waiters.add(finish)
  })
}

/** One-shot readiness gate for startup-dependent local admin route handlers. */
export interface StartupGate {
  readonly state: () => 'pending' | 'resolved' | 'rejected'
  readonly rejection: () => unknown
  readonly subscribe: (listener: (error?: unknown) => void) => () => void
  readonly resolve: () => void
  readonly reject: (error: unknown) => void
}

/** Create a one-shot startup gate with removable waiters so hung startup cannot retain request closures. */
export function createStartupGate(): StartupGate {
  let current: 'pending' | 'resolved' | 'rejected' = 'pending'
  let reason: unknown
  const waiters = new Set<(error?: unknown) => void>()
  const flush = (error?: unknown): void => {
    const pending = [...waiters]
    waiters.clear()
    for (const listener of pending) listener(error)
  }
  return {
    state: () => current,
    rejection: () => reason,
    subscribe: (listener: (error?: unknown) => void) => {
      if (current === 'resolved') {
        queueMicrotask(() => listener())
        return () => undefined
      }
      if (current === 'rejected') {
        queueMicrotask(() => listener(reason))
        return () => undefined
      }
      waiters.add(listener)
      return () => { waiters.delete(listener) }
    },
    resolve: () => {
      if (current !== 'pending') return
      current = 'resolved'
      flush()
    },
    reject: (error: unknown) => {
      if (current !== 'pending') return
      current = 'rejected'
      reason = error
      flush(error)
    },
  }
}

/** Minimal response event surface observed while waiting on a startup gate. */
export interface StartupGateResponse {
  readonly destroyed: boolean
  readonly writableEnded: boolean
  once(event: 'close', listener: () => void): unknown
  removeListener(event: 'close', listener: () => void): unknown
}

/** Wait for a startup gate while bounding the wait to request disconnect, peer abort, and timeout. */
export async function awaitStartupGate(
  gate: StartupGate,
  response: StartupGateResponse,
  peerSignal?: AbortSignal,
  timeoutMs = ADMIN_STARTUP_WAIT_TIMEOUT_MS,
): Promise<void> {
  const status = gate.state()
  if (status === 'resolved') return
  if (status === 'rejected') {
    const error = gate.rejection()
    throw error instanceof HttpError ? error : new HttpError(503, 'unavailable')
  }
  if (peerSignal?.aborted === true || response.destroyed || response.writableEnded) {
    throw new HttpError(503, 'unavailable')
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false
    let unsubscribe = (): void => undefined
    const onAbort = (): void => { finish(new HttpError(503, 'unavailable')) }
    const onClose = (): void => { finish(new HttpError(503, 'unavailable')) }
    const timer = setTimeout(() => { finish(new HttpError(503, 'unavailable')) }, timeoutMs)
    timer.unref?.()
    const finish = (error?: unknown): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      unsubscribe()
      response.removeListener('close', onClose)
      peerSignal?.removeEventListener('abort', onAbort)
      if (error === undefined) resolve()
      else reject(error instanceof HttpError ? error : new HttpError(503, 'unavailable'))
    }
    response.once('close', onClose)
    peerSignal?.addEventListener('abort', onAbort, { once: true })
    unsubscribe = gate.subscribe(finish)
  })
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
  if (error instanceof ApnsAdminError) {
    return new HttpError(error.code === 'apns_config_conflict' ? 409 : error.code === 'apns_admin_unavailable' ? 503 : 400, error.code)
  }
  if (error instanceof MobileExtensionError) return new HttpError(error.status, error.code)
  if (error instanceof RemoteProviderChangedError) return new HttpError(409, 'remote_provider_changed')
  const code = (error as NodeJS.ErrnoException).code
  if (error instanceof Error && error.message.includes('spawn UNKNOWN')) {
    return new HttpError(409, 'component_launch_failed')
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
  irohRelayConfiguration: IrohRelayConfiguration,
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
    // A relay that stayed unreachable is a degradation, not a failure: the
    // channel keeps working, so the panel needs the reason next to the hint.
    ...(('relayDiagnostic' in status) ? { relayDiagnostic: (status as { relayDiagnostic?: unknown }).relayDiagnostic } : {}),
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
        configuration: irohRelayConfiguration,
        ...(('relay' in providerStatuses.iroh) ? { relay: (providerStatuses.iroh as { relay?: unknown }).relay } : {}),
        ...(('paths' in providerStatuses.iroh) ? { paths: providerStatuses.iroh.paths } : {}),
        ...(('relayProbes' in providerStatuses.iroh) ? { relayProbes: providerStatuses.iroh.relayProbes } : {}),
        ...(('path' in providerStatuses.iroh) ? { path: (providerStatuses.iroh as { path?: unknown }).path } : {}),
      },
    },
  }
}

/**
 * Candidate directories for an installed `dsh-mobile-iroh` companion package.
 *
 * A verified companion copy is reused without downloading during the
 * transition away from the companion repository. An explicit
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
 * Canonicalize only the existing operator-trusted DSH state directory (or its
 * deepest existing ancestor) so macOS `/var` aliases or symlinked profile roots
 * satisfy strict no-follow APNs I/O without ever following an unsafe
 * `mobile-push` subdirectory or APNs leaf file.
 */
export async function resolveTrustedStateDirectory(stateDirectory: string): Promise<string> {
  let current = resolve(stateDirectory)
  const suffix: string[] = []
  for (;;) {
    try {
      const canonical = await realpath(current)
      return suffix.length === 0 ? canonical : join(canonical, ...suffix.reverse())
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const parent = dirname(current)
      if (parent === current) return resolve(stateDirectory)
      suffix.push(basename(current))
      current = parent
    }
  }
}

export interface ApnsOwnerManagerOptions {
  readonly sender?: ApnsSender
  readonly logger?: { warn(form: string, ...args: unknown[]): void }
  readonly onRecovered?: () => void | Promise<void>
}

// Unlike a registration fingerprint, the receipt must match the entire normalized
// save, including environment and key material. It never leaves this process.
function apnsSaveDigest(config: ApnsConfig): string {
  return createHash('sha256').update(JSON.stringify(config)).digest('hex')
}

/**
 * Plugin-owned single writer and configuration coordinator for direct APNs.
 * Survives optional PushHost remounts; only per-Host ApnsDelivery closes on
 * Host teardown while this owner drains HTTP/2 sessions and private stores on
 * final plugin unload.
 */
export class ApnsOwnerManager {
  private readonly stateDirectory: string
  private readonly sender: ApnsSender
  private readonly logger: { warn(form: string, ...args: unknown[]): void } | undefined
  private readonly onRecovered: (() => void | Promise<void>) | undefined
  private configStore: ApnsConfigStore | undefined
  private registry: ApnsRegistry | undefined
  private activeConfig: ApnsConfig | undefined
  private pendingRotation: { readonly savedDigest: string; readonly priorFingerprint: string } | undefined
  private compatibleSaveTapBinding: (Pick<ApnsConfig, 'bundleId' | 'environment'> & { readonly fingerprints: readonly [string, string] }) | undefined
  // A process-local version, independent of (and never derived from) signing material.
  private editRevision = randomUUID()
  private epoch = 0
  private configUsable = false
  private registryUsable = false
  private delivery: ApnsDelivery | undefined
  private queue: Promise<unknown> = Promise.resolve()
  private closed = false
  private closePromise: Promise<void> | undefined

  constructor(stateDirectory: string, options: ApnsOwnerManagerOptions = {}) {
    this.stateDirectory = stateDirectory
    this.sender = options.sender ?? new ApnsSender()
    this.logger = options.logger
    this.onRecovered = options.onRecovered
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new HttpError(503, 'unavailable'))
    const run = this.queue.then(() => {
      if (this.closed) throw new HttpError(503, 'unavailable')
      return operation()
    })
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  private deactivate(): void {
    this.activeConfig = undefined
    this.editRevision = randomUUID()
    this.epoch += 1
    this.sender.invalidateJwt()
    this.delivery?.configurationChanged()
  }

  private latchUnavailable(): void {
    this.configUsable = false
    this.registryUsable = false
    this.registry?.latchUnavailable()
    this.deactivate()
  }

  private activate(config: ApnsConfig): void {
    this.activeConfig = config
    this.epoch += 1
    this.sender.invalidateJwt()
    this.delivery?.configurationChanged()
  }

  private isRegistryHealthy(): boolean {
    if (this.registry === undefined || !this.registryUsable) return false
    if (this.registry.isUsable) return true
    this.registryUsable = false
    this.deactivate()
    return false
  }

  async initialize(): Promise<void> {
    await this.enqueue(() => this.loadStores(false))
  }

  /** Runs inside the owner lane. A reload keeps the store objects a mounted coordinator already holds. */
  private async loadStores(reload: boolean): Promise<void> {
    if (!reload && this.configStore !== undefined && this.registry !== undefined) return
    if (this.configStore === undefined || this.registry === undefined) {
      let trustedRoot: string
      try {
        trustedRoot = await resolveTrustedStateDirectory(this.stateDirectory)
      } catch {
        this.logger?.warn('APNs state directory unavailable; Web Push and Mobile access remain active')
        this.configUsable = false
        this.registryUsable = false
        this.activeConfig = undefined
        return
      }
      if (this.closed) return
      const pushDirectory = join(trustedRoot, 'mobile-push')
      this.configStore = new ApnsConfigStore(join(pushDirectory, 'apns-config.json'))
      this.registry = new ApnsRegistry(join(pushDirectory, 'apns-registrations.json'))
    }
    this.configUsable = false
    this.registryUsable = false
    this.activeConfig = undefined
    this.registry.latchUnavailable()

    let loadedConfig: ApnsConfig | undefined
    try {
      loadedConfig = await this.configStore.load()
      if (this.pendingRotation && (!loadedConfig || apnsSaveDigest(loadedConfig) !== this.pendingRotation.savedDigest)) {
        this.pendingRotation = undefined
      }
    } catch (error) {
      if (this.closed) return
      this.logger?.warn('APNs config unavailable; Web Push and Mobile access remain active (%s)',
        error instanceof ApnsAdminError ? error.code : 'initialization-failed')
      this.latchUnavailable()
      return
    }
    if (this.closed) return

    try {
      await this.registry.initialize({ forceReload: reload })
    } catch (error) {
      if (this.closed) return
      this.logger?.warn('APNs registry unavailable; Web Push and Mobile access remain active (%s)',
        error instanceof ApnsAdminError ? error.code : 'initialization-failed')
      this.latchUnavailable()
      return
    }
    if (this.closed) {
      this.registry.latchUnavailable()
      return
    }

    this.configUsable = true
    this.registryUsable = true
    this.editRevision = randomUUID()
    if (loadedConfig !== undefined) {
      this.activeConfig = loadedConfig
      this.epoch += 1
      if (reload) this.delivery?.configurationChanged()
    } else {
      this.activeConfig = undefined
    }
  }

  activeConfigSnapshot(): ApnsActiveConfig {
    const healthy = !this.closed && this.configUsable && this.registryUsable && this.registry?.isUsable
    return {
      value: healthy ? this.activeConfig : undefined,
      epoch: this.epoch,
      ...(healthy && this.compatibleSaveTapBinding ? { compatibleSaveTapBinding: this.compatibleSaveTapBinding } : {}),
    }
  }

  /** A fail-closed wait hint, not authority to resolve or return a target. */
  startupTapExpiry(owner: PushOwner, reference: string): number | undefined {
    if (this.closed || !this.configUsable || !this.registryUsable || !this.registry?.isUsable) return undefined
    const config = this.activeConfig
    const binding = config === undefined ? this.compatibleSaveTapBinding : {
      bundleId: config.bundleId, environment: config.environment, fingerprints: [apnsConfigFingerprint(config)],
    }
    if (binding === undefined) return undefined
    try {
      const now = Date.now()
      const state = this.registry.snapshot()
      const isOwner = (key: PushOwner): boolean => key.scopeId === owner.scopeId && key.deviceId === owner.deviceId && key.origin === owner.origin
      const tap = state.references.find(row => row.reference === reference && isOwner(row.key)
        && row.expiresAt > now && row.source.expiresAt > now)
      if (tap === undefined) return undefined
      const registration = state.registrations.find(row => isOwner(row) && row.installationId === tap.key.installationId)
      if (!registration?.enabled || registration.health !== 'ready' || !registration.preferences[tap.source.category]
        || registration.bundleId !== binding.bundleId || !binding.fingerprints.includes(registration.configFingerprint)
        || (binding.environment !== 'auto' && registration.environment !== binding.environment)) return undefined
      return Math.min(tap.expiresAt, tap.source.expiresAt)
    } catch { return undefined }
  }

  canStartDelivery(): boolean {
    return !this.closed
      && this.configStore !== undefined
      && this.registry !== undefined
      && this.configUsable
      && this.isRegistryHealthy()
  }

  createDelivery(host: PushHost): ApnsDelivery {
    if (this.registry === undefined) throw new ApnsAdminError('apns_admin_unavailable')
    return new ApnsDelivery({
      host,
      registry: this.registry,
      sender: this.sender,
      config: () => this.activeConfigSnapshot(),
    })
  }

  attachDelivery(delivery: ApnsDelivery): void {
    this.delivery = delivery
  }

  detachDelivery(delivery: ApnsDelivery): void {
    if (this.delivery === delivery) this.delivery = undefined
  }

  coordinatorFor(delivery: ApnsDelivery): PushGatewayApnsCoordinator {
    if (this.configStore === undefined || this.registry === undefined) {
      throw new ApnsAdminError('apns_admin_unavailable')
    }
    return {
      configStore: this.configStore,
      registry: this.registry,
      delivery,
      sender: this.sender,
      runWithConfiguration: run => this.runWithConfiguration(run),
    }
  }

  runWithConfiguration<T>(run: (value: ApnsConfig | undefined) => Promise<T>): Promise<T> {
    return this.enqueue(() => {
      const healthy = this.configUsable && this.isRegistryHealthy()
      return run(healthy ? this.activeConfig : undefined)
    })
  }

  private describeAdminStatus(includeEditRevision: boolean): ApnsAdminEditStatus {
    const status = describeApnsConfig(this.activeConfig)
    return includeEditRevision ? { ...status, editRevision: this.editRevision } : status
  }

  async status(includeEditRevision = false): Promise<ApnsAdminEditStatus> {
    let recovered = false
    const status = await this.enqueue(async () => {
      if (!this.configUsable || !this.isRegistryHealthy()) {
        // The panel's Refresh is an authenticated local read: revalidate the private stores the same
        // way a restart would, so a corrected directory needs neither a plugin restart nor a bare key POST.
        await this.loadStores(true)
        if (!this.configUsable || !this.isRegistryHealthy()) throw new ApnsAdminError('apns_admin_unavailable')
        recovered = true
      }
      return this.describeAdminStatus(includeEditRevision)
    })
    if (recovered && !this.closed) await this.onRecovered?.()
    return status
  }

  private checkEditRevision(revision: string | undefined): void {
    if (revision === undefined) return
    if (revision !== this.editRevision) throw new ApnsAdminError('apns_config_conflict')
    // A panel must reload unavailable state, not take the unversioned repair path.
    if (!this.configUsable || !this.registryUsable || !this.registry?.isUsable) {
      throw new ApnsAdminError('apns_admin_unavailable')
    }
  }

  async configure(input: unknown, edit?: { readonly editRevision: string | undefined }): Promise<ApnsAdminEditStatus> {
    let recovered = false
    const status = await this.enqueue(async () => {
      this.checkEditRevision(edit?.editRevision)
      if (this.configStore === undefined || this.registry === undefined) {
        throw new ApnsAdminError('apns_admin_unavailable')
      }
      const wasHealthy = this.configUsable && this.isRegistryHealthy()
      const previous = wasHealthy ? this.activeConfig : undefined
      // Validate candidate before mutating any in-memory or on-disk state.
      const candidate = prepareApnsConfig(input as ApnsAdminUpdate, previous)
      const retry = this.pendingRotation && this.pendingRotation.savedDigest === apnsSaveDigest(candidate)
        ? this.pendingRotation : undefined

      const unchanged = wasHealthy && previous !== undefined
        && previous.teamId === candidate.teamId
        && previous.keyId === candidate.keyId
        && previous.bundleId === candidate.bundleId
        && previous.environment === candidate.environment
        && previous.p8PrivateKey === candidate.p8PrivateKey
      if (unchanged && !retry) return this.describeAdminStatus(edit !== undefined)

      const requiresClear = !wasHealthy || previous === undefined
        || previous.teamId !== candidate.teamId
        || previous.bundleId !== candidate.bundleId
      const requiresReconfigure = !requiresClear && previous !== undefined
        && (previous.keyId !== candidate.keyId || previous.environment !== candidate.environment)

      // Fence sends with a fresh epoch, invalidate JWT/sessions, and abort in-flight attempts first.
      this.deactivate()

      let recoveryEpoch: number | undefined
      let savingRotation: typeof this.pendingRotation
      try {
        if (retry) {
          // Refresh can restore storage readiness, but only a matching Save may finish
          // this rotation. Revalidate both documents even after a successful Refresh.
          const checkSaved = (saved: ApnsConfig | undefined): void => {
            if (saved && apnsSaveDigest(saved) === retry.savedDigest) return
            this.pendingRotation = undefined
            throw new ApnsAdminError('apns_admin_unavailable')
          }
          this.registryUsable = false
          checkSaved(await this.configStore.load())
          await this.registry.initialize({ forceReload: true })
          // A restore may have replaced the config while the registry was reloading.
          checkSaved(await this.configStore.load())
          if (this.closed) throw new ApnsAdminError('apns_admin_unavailable')
          await this.registry.reconfigure(candidate, retry.priorFingerprint)
          checkSaved(await this.configStore.load())
        } else if (requiresClear) {
          // First setup after missing config, recovery, or team/topic change must clear residual rows first.
          if (!wasHealthy) {
            recoveryEpoch = await this.registry.clearFromDisk()
          } else {
            await this.registry.clear()
          }
          this.pendingRotation = undefined
          await this.configStore.save(candidate)
        } else {
          // Save config before reconfiguring rows so any second-write failure or crash leaves
          // incompatible fingerprints unable to send on restart.
          // Even an environment-only change must not adopt rows from an unrelated key.
          const priorFingerprint = apnsConfigFingerprint(previous)
          const sameEnvironment = previous.environment === candidate.environment
          if (sameEnvironment) {
            // With the same team, topic and environment, key rotation preserves taps while the
            // registry transitions between fingerprints. Allow waiting for a tap and settling
            // an already accepted request, never sending or resolving a tap on this hint.
            this.compatibleSaveTapBinding = {
              bundleId: previous.bundleId, environment: previous.environment,
              fingerprints: [priorFingerprint, apnsConfigFingerprint(candidate)],
            }
            if (requiresReconfigure) savingRotation = { savedDigest: apnsSaveDigest(candidate), priorFingerprint }
          }
          await this.configStore.save(candidate)
          this.pendingRotation = savingRotation
          savingRotation = undefined
          if (requiresReconfigure) await this.registry.reconfigure(candidate, priorFingerprint)
        }
      } catch {
        // Cross-file failure or ambiguous post-rename write: disable APNs pending correction.
        this.latchUnavailable()
        if (savingRotation) {
          // Parent sync can fail after rename. Only immediate readback of the exact
          // candidate earns a receipt; a later offline replacement must not qualify.
          const saved = await this.configStore.load().catch(() => undefined)
          if (saved && apnsSaveDigest(saved) === savingRotation.savedDigest) this.pendingRotation = savingRotation
        }
        throw new ApnsAdminError('apns_admin_unavailable')
      } finally {
        this.compatibleSaveTapBinding = undefined
      }

      if (this.closed) {
        this.latchUnavailable()
        throw new HttpError(503, 'unavailable')
      }

      if (recoveryEpoch !== undefined) {
        try {
          this.registry.finishRecovery(recoveryEpoch)
        } catch {
          this.latchUnavailable()
          throw new ApnsAdminError('apns_admin_unavailable')
        }
      } else if (!this.registry.isUsable) {
        this.latchUnavailable()
        throw new ApnsAdminError('apns_admin_unavailable')
      }

      this.configUsable = true
      this.registryUsable = true
      this.pendingRotation = undefined
      this.activate(candidate)
      if (!wasHealthy || retry) recovered = true
      return this.describeAdminStatus(edit !== undefined)
    })
    if (recovered && !this.closed) await this.onRecovered?.()
    return status
  }

  async remove(includeEditRevision = false, editRevision?: string): Promise<ApnsAdminEditStatus> {
    let recovered = false
    const status = await this.enqueue(async () => {
      this.checkEditRevision(editRevision)
      if (this.configStore === undefined || this.registry === undefined) {
        throw new ApnsAdminError('apns_admin_unavailable')
      }
      const wasHealthy = this.configUsable && this.isRegistryHealthy()
      // Latch up front so concurrent background writes cannot race remove(), then clear
      // registrations strictly before deleting apns-config.json: invalid disk fails closed
      // before config is touched, and a failure/crash during config deletion leaves zero
      // sendable rows with a monotonic generation floor.
      this.latchUnavailable()
      let recoveryEpoch: number
      try {
        recoveryEpoch = await this.registry.clearFromDisk()
        this.pendingRotation = undefined
        await this.configStore.delete()
      } catch {
        this.latchUnavailable()
        throw new ApnsAdminError('apns_admin_unavailable')
      }
      if (this.closed) {
        this.latchUnavailable()
        throw new HttpError(503, 'unavailable')
      }
      try {
        this.registry.finishRecovery(recoveryEpoch)
      } catch {
        this.latchUnavailable()
        throw new ApnsAdminError('apns_admin_unavailable')
      }
      this.configUsable = true
      this.registryUsable = true
      this.activeConfig = undefined
      // Even a healthy Remove temporarily latched storage. An unpublished Host
      // candidate may have retired during the clear, leaving no delivery lane.
      recovered = !wasHealthy || this.delivery === undefined
      return this.describeAdminStatus(includeEditRevision)
    })
    if (recovered && !this.closed) await this.onRecovered?.()
    return status
  }

  async invalidateDevices(scopeId: string, deviceIds: readonly string[]): Promise<void> {
    if (deviceIds.length === 0) return
    if (this.closed || this.registry === undefined || !this.configUsable || !this.isRegistryHealthy()) {
      throw new ApnsAdminError('apns_admin_unavailable')
    }
    const activeDelivery = this.delivery
    try {
      if (activeDelivery !== undefined) {
        await activeDelivery.invalidateDevices(scopeId, deviceIds)
      } else {
        await this.registry.invalidateDevices(scopeId, deviceIds)
      }
    } catch (error) {
      this.isRegistryHealthy()
      throw error
    }
  }

  logout(owner: PushOwner): Promise<void> {
    if (this.closed) return Promise.reject(new Error('push_unavailable'))
    return this.enqueue(async () => {
      if (this.registry === undefined) throw new Error('push_unavailable')
      try {
        // Withdraws only consent that exists; an owner that never used APNs must still be able to log out.
        await this.registry.logout(owner)
      } catch {
        this.isRegistryHealthy()
        throw new Error('push_unavailable')
      }
    })
  }

  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise
    this.closed = true
    this.deactivate()
    this.closePromise = (async () => {
      await this.queue
      await settleCleanupSteps([
        () => this.sender.close(),
        () => this.registry?.close(),
      ])
    })()
    return this.closePromise
  }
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
  await initializeSentry(dshVersion)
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
  // Live progress rides the same hub: the phone and its widget read one bounded
  // snapshot instead of inferring state from the rendered page. Only structural
  // metadata and the bounded title leave the Host (see task-progress.ts).
  const taskProgress = new TaskProgressTracker({
    readSessionTitle,
    log(event, fields) { logger.info('task progress event=%s fields=%o', event, fields) },
  })
  const disposeTaskEvents = watchTaskCompletions(ctx, {
    progress: taskProgress,
    onTaskCompleted: event => taskEventHub.broadcast(event),
    readSessionTitle,
    log(event, fields) { logger.info('task event=%s fields=%o', event, fields) },
  })
  const disposeTaskProgress = (() => {
    const unsubscribe = taskProgress.subscribe(snapshot => taskEventHub.broadcastProgress(snapshot))
    // Publish the initial (possibly empty) view so a gateway started later can
    // replay it instead of waiting for the first change.
    taskEventHub.broadcastProgress(taskProgress.snapshot())
    return () => {
      unsubscribe()
      taskProgress.dispose()
    }
  })()
  let pushHost: ReturnType<typeof createPushHost> | undefined
  let pushRegistry: PushRegistry | undefined
  let pushDelivery: PushDelivery | undefined
  let apnsDelivery: ApnsDelivery | undefined
  let pushGatewayService: PushGatewayCoordinator | undefined
  let pushRuntimeReady: Promise<PushGatewayCoordinator | undefined> | undefined
  let resolvePushRuntimeReady: ((service: PushGatewayCoordinator | undefined) => void) | undefined
  const pushRuntimeReadinessWaiters = new Set<(service: PushGatewayCoordinator | undefined) => void>()
  interface PendingApnsCandidate {
    readonly delivery: ApnsDelivery
    closePromise?: Promise<void>
  }
  interface PushRuntimeGeneration {
    active: boolean
    readonly ready: Promise<PushGatewayCoordinator | undefined>
    initialization: Promise<void>
    apnsStartup: Promise<void>
    apnsStartupWaiters: Set<() => void> | undefined
    closePromise?: Promise<void>
    pendingApnsCandidate?: PendingApnsCandidate | undefined
  }
  let activePushRuntimeGeneration: PushRuntimeGeneration | undefined
  const settleApnsStartupWaiters = (generation: PushRuntimeGeneration): void => {
    const waiters = generation.apnsStartupWaiters
    generation.apnsStartupWaiters = undefined
    if (waiters !== undefined) for (const settle of waiters) settle()
  }
  const closePendingApnsCandidate = (candidate: PendingApnsCandidate): Promise<void> => {
    // ApnsDelivery.close() flips #closed synchronously and returns immediately on a second call;
    // cache one close promise so teardown and start cleanup share the same awaited drain.
    candidate.closePromise ??= candidate.delivery.close()
    return candidate.closePromise
  }
  const pushOriginAttachments = new Map<symbol, { binding: PushGatewayOriginBinding; detach: (() => void) | undefined }>()
  const pendingWebDeviceInvalidations = new Map<string, Map<string, number>>()
  const pendingApnsDeviceInvalidations = new Map<string, Map<string, number>>()
  let deviceInvalidationSeq = 0
  const queuePendingInvalidations = (
    pending: Map<string, Map<string, number>>,
    scopeId: string,
    deviceIds: readonly string[],
  ): void => {
    if (deviceIds.length === 0) return
    let queued = pending.get(scopeId)
    if (queued === undefined) pending.set(scopeId, queued = new Map())
    for (const deviceId of deviceIds) queued.set(deviceId, ++deviceInvalidationSeq)
  }
  const flushPendingInvalidations = async (
    pending: Map<string, Map<string, number>>,
    run: (scopeId: string, deviceIds: readonly string[]) => Promise<void>,
  ): Promise<unknown[]> => {
    const errors: unknown[] = []
    const attempted = new Set<string>()
    for (;;) {
      const batch: Array<readonly [string, ReadonlyArray<readonly [string, number]>]> = []
      for (const [scopeId, entries] of pending) {
        const fresh: Array<readonly [string, number]> = []
        for (const [deviceId, seq] of entries) {
          const attemptKey = `${JSON.stringify([scopeId, deviceId])}:${String(seq)}`
          if (!attempted.has(attemptKey)) {
            attempted.add(attemptKey)
            fresh.push([deviceId, seq])
          }
        }
        if (fresh.length > 0) batch.push([scopeId, fresh])
      }
      if (batch.length === 0) break
      for (const [scopeId, entries] of batch) {
        try {
          await run(scopeId, entries.map(([deviceId]) => deviceId))
          const current = pending.get(scopeId)
          if (current !== undefined) {
            for (const [deviceId, seq] of entries) {
              if (current.get(deviceId) === seq) current.delete(deviceId)
            }
            if (current.size === 0) pending.delete(scopeId)
          }
        } catch (error) {
          // Retain failed entries in `pending` and continue processing remaining scopes.
          errors.push(error)
        }
      }
    }
    return errors
  }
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
    if (pushRuntimeReadinessWaiters.size > 0) {
      const waiters = [...pushRuntimeReadinessWaiters]
      pushRuntimeReadinessWaiters.clear()
      for (const notify of waiters) notify(service)
    }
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
  let apnsRecoveryPromise: Promise<void> | undefined
  let apnsRecoveryPending = false
  const flushApnsInvalidations = async (): Promise<boolean> => {
    const errors = await flushPendingInvalidations(
      pendingApnsDeviceInvalidations,
      (scopeId, deviceIds) => apnsOwner.invalidateDevices(scopeId, deviceIds),
    )
    if (errors.length > 0) logger.warn('deferred APNs device revocation retained for retry')
    return errors.length === 0
  }
  const startApnsForGeneration = async (generation: PushRuntimeGeneration): Promise<void> => {
    const service = pushGatewayService
    const host = pushHost
    const isActive = (): boolean => generation.active && activePushRuntimeGeneration === generation
      && !adminClosing && pushGatewayService === service
    if (!isActive()) return
    if (service === undefined || host === undefined || apnsDelivery !== undefined || !apnsOwner.canStartDelivery()) {
      await flushApnsInvalidations()
      return
    }
    let pending: PendingApnsCandidate | undefined
    let attached = false
    try {
      const candidate = apnsOwner.createDelivery(host)
      pending = { delivery: candidate }
      generation.pendingApnsCandidate = pending
      // PushHost.reconcile() is non-abortable, so teardown still awaits start() settling;
      // synchronous closePendingApnsCandidate() flips #closed immediately so post-await callbacks cannot mutate the registry.
      await candidate.start()
      if (!isActive() || pending.closePromise !== undefined) return
      // No origin can send on this candidate yet. Include withdrawals received while
      // Host observation was held, or queued just as the flush returned.
      do {
        const flushed = await flushApnsInvalidations()
        if (!isActive() || pending.closePromise !== undefined || !apnsOwner.canStartDelivery()) return
        if (!flushed && pendingApnsDeviceInvalidations.size > 0) return
      } while (pendingApnsDeviceInvalidations.size > 0)
      service.attachApns(apnsOwner.coordinatorFor(candidate))
      apnsOwner.attachDelivery(candidate)
      apnsDelivery = candidate
      attached = true
    } catch (error) {
      logger.warn('APNs push delivery unavailable; Web Push and Mobile access remain active (%s)',
        error instanceof ApnsAdminError ? error.code : 'initialization-failed')
    } finally {
      if (pending !== undefined) {
        if (!attached) {
          try { await closePendingApnsCandidate(pending) } catch { logger.warn('APNs push delivery cleanup failed; Web Push and Mobile access remain active') }
        }
        if (generation.pendingApnsCandidate === pending) generation.pendingApnsCandidate = undefined
      }
    }
  }
  const runApnsRecoveryOnce = async (): Promise<void> => {
    if (adminClosing) return
    const generation = activePushRuntimeGeneration
    if (generation === undefined) {
      await flushApnsInvalidations()
      return
    }
    // Recovery shares the generation's one candidate slot, but startup never awaits recovery.
    await generation.apnsStartup
    await startApnsForGeneration(generation)
  }
  const scheduleApnsRecovery = (): void => {
    apnsRecoveryPending = true
    if (apnsRecoveryPromise !== undefined) return
    // The admin response describes storage, not Host readiness. Teardown still
    // drains this single recovery task even if Host observation stalls.
    apnsRecoveryPromise = (async () => {
      try {
        while (apnsRecoveryPending && !adminClosing) {
          apnsRecoveryPending = false
          await runApnsRecoveryOnce()
        }
      } catch {
        logger.warn('APNs delivery recovery failed; Web Push and Mobile access remain active')
      } finally {
        if (adminClosing) apnsRecoveryPending = false
        apnsRecoveryPromise = undefined
      }
    })()
  }
  const apnsOwner = new ApnsOwnerManager(stateDirectory, {
    logger,
    onRecovered: scheduleApnsRecovery,
  })
  const currentPushGatewayService = async (timeoutMs?: number): Promise<PushGatewayCoordinator | undefined> => {
    if (pushGatewayService !== undefined) return pushGatewayService
    if (pushRuntimeReady === undefined) return undefined
    const service = timeoutMs === undefined
      ? await pushRuntimeReady
      : await awaitOptionalReadiness(pushRuntimeReadinessWaiters, timeoutMs)
    return pushGatewayService ?? service
  }
  const requiredPushGatewayService = async (): Promise<PushGatewayCoordinator> => {
    const service = await currentPushGatewayService()
    if (service === undefined) throw new Error('push_unavailable')
    return service
  }
  const waitForApnsStartupTap = async (service: PushGatewayCoordinator, owner: PushOwner, reference: string): Promise<boolean> => {
    const generation = activePushRuntimeGeneration
    const waiters = generation?.apnsStartupWaiters
    const current = (): boolean => !adminClosing && generation?.active === true
      && activePushRuntimeGeneration === generation && pushGatewayService === service
      && !pendingApnsDeviceInvalidations.get(owner.scopeId)?.has(owner.deviceId)
    if (waiters === undefined || !current()) return false
    const expiresAt = apnsOwner.startupTapExpiry(owner, reference)
    if (expiresAt === undefined) return false
    // Leave time for normal resolution under the client's existing 15s request deadline.
    // A removable waiter, rather than Promise.race against candidate.start(), cannot
    // accumulate retained callbacks on a hung, non-abortable Host observation.
    const waitMs = Math.min(10_000, expiresAt - Date.now())
    if (waitMs <= 0) return false
    await new Promise<void>(resolve => {
      const settle = () => {
        clearTimeout(timer)
        waiters.delete(settle)
        resolve()
      }
      const timer = setTimeout(settle, waitMs)
      waiters.add(settle)
    })
    return current() && service.hasApns
  }
  new MobilePushService(ctx, async input => (await requiredPushGatewayService()).notifyCustom(input))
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
      if (deviceIds.length === 0) return
      queuePendingInvalidations(pendingWebDeviceInvalidations, scopeId, deviceIds)
      queuePendingInvalidations(pendingApnsDeviceInvalidations, scopeId, deviceIds)
      const errors: unknown[] = []
      const liveWebDelivery = pushGatewayService !== undefined ? pushDelivery : undefined
      if (liveWebDelivery !== undefined) {
        errors.push(...await flushPendingInvalidations(
          pendingWebDeviceInvalidations,
          (pendingScope, pendingIds) => {
            // A retired delivery ignores new purges. Keep unstarted scopes for its successor.
            if (pushGatewayService === undefined || pushDelivery !== liveWebDelivery) throw new Error('push_unavailable')
            return liveWebDelivery.invalidateDevices(pendingScope, pendingIds)
          },
        ))
      }
      errors.push(...await flushPendingInvalidations(
        pendingApnsDeviceInvalidations,
        (pendingScope, pendingIds) => apnsOwner.invalidateDevices(pendingScope, pendingIds),
      ))
      if (errors.length > 0) throw errors[0]
    },
    async reset() {
      const service = await requiredPushGatewayService()
      await service.reset()
    },
    async config(owner, installationId) {
      const service = await currentPushGatewayService(PUSH_CONFIG_STARTUP_WAIT_TIMEOUT_MS)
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
      await currentPushGatewayService(PUSH_CONFIG_STARTUP_WAIT_TIMEOUT_MS)
      // A timed-out startup can still own the registry or block the APNs queue.
      // Only use the no-Host fallback once initialization has actually settled.
      if (pushRuntimeReady !== undefined || apnsAdminGate.state() === 'pending') {
        throw new Error('push_unavailable')
      }
      // Never retain a detached coordinator once teardown clears pushGatewayService;
      // fall through so plugin-owned APNs withdrawal still runs while Web Push fails closed.
      const service = pushGatewayService
      if (service !== undefined) {
        if (service.hasApns) {
          await service.logout(owner)
          return
        }
        const results = await Promise.allSettled([
          service.logout(owner),
          apnsOwner.logout(owner),
        ])
        const rejected = results.find((item): item is PromiseRejectedResult => item.status === 'rejected')
        if (rejected) throw rejected.reason
        return
      }
      const checkWebPushNoHost = async (): Promise<void> => {
        // A missing optional Host is not proof that persisted consent is disabled.
        // Do not open a competing writer while its runtime is starting or draining.
        if (activePushRuntimeGeneration !== undefined || pushRegistry !== undefined) throw new Error('push_unavailable')
        const saved = await new JsonPushStore(join(stateDirectory, 'mobile-push', 'push-state.json')).load()
        if (activePushRuntimeGeneration !== undefined || pushRegistry !== undefined || saved.registrations.some(row =>
          row.enabled && row.scopeId === owner.scopeId && row.deviceId === owner.deviceId && row.origin === owner.origin)) {
          throw new Error('push_unavailable')
        }
      }
      // No-Host logout attempts both Web Push check and plugin-owned APNs withdrawal (never opening a second writer).
      const results = await Promise.allSettled([
        checkWebPushNoHost(),
        apnsOwner.logout(owner),
      ])
      const rejected = results.find((item): item is PromiseRejectedResult => item.status === 'rejected')
      if (rejected) throw rejected.reason
    },
    async test(owner, installationId) { await (await requiredPushGatewayService()).test(owner, installationId) },
    async notifyCustom(input) {
      const service = await requiredPushGatewayService()
      if (service.notifyCustom === undefined) throw new Error('push_unavailable')
      return await service.notifyCustom(input)
    },
    async resolve(owner, reference) {
      const service = await requiredPushGatewayService()
      return service.resolve(owner, reference, () => waitForApnsStartupTap(service, owner, reference))
    },
    async apnsConfig(owner, installationId) {
      const service = await currentPushGatewayService(PUSH_CONFIG_STARTUP_WAIT_TIMEOUT_MS)
      if (service === undefined || service.apnsConfig === undefined) {
        return { available: false, configured: false, ownerGeneration: 0 }
      }
      return service.apnsConfig(owner, installationId)
    },
    async apnsEnroll(owner, input) {
      const service = await requiredPushGatewayService()
      if (service.apnsEnroll === undefined) throw new Error('push_unavailable')
      return service.apnsEnroll(owner, input)
    },
    async apnsRefreshToken(owner, input) {
      const service = await requiredPushGatewayService()
      if (service.apnsRefreshToken === undefined) throw new Error('push_unavailable')
      return service.apnsRefreshToken(owner, input)
    },
    async apnsPreferences(owner, installationId, value, guard) {
      const service = await requiredPushGatewayService()
      if (service.apnsPreferences === undefined) throw new Error('push_unavailable')
      return service.apnsPreferences(owner, installationId, value, guard)
    },
    async apnsDisable(owner, installationId, ifGeneration, ifOwnerGeneration) {
      const service = await requiredPushGatewayService()
      if (service.apnsDisable === undefined) throw new Error('push_unavailable')
      await service.apnsDisable(owner, installationId, ifGeneration, ifOwnerGeneration)
    },
    async apnsTest(owner, installationId) {
      const service = await requiredPushGatewayService()
      if (service.apnsTest === undefined) throw new Error('push_unavailable')
      await service.apnsTest(owner, installationId)
    },
  }
  const detachApnsDelivery = (): ApnsDelivery | undefined => {
    const delivery = apnsDelivery
    apnsDelivery = undefined
    if (delivery !== undefined) apnsOwner.detachDelivery(delivery)
    return delivery
  }
  const closePushRuntime = async (coordinatorOverride?: PushGatewayCoordinator, apnsDrain?: Promise<void>): Promise<void> => {
    const coordinator = coordinatorOverride ?? pushGatewayService
    if (pushGatewayService === coordinator) setPushGatewayService(undefined)
    else if (coordinator === undefined) settlePushRuntimeReadiness(undefined)
    const webDelivery = pushDelivery; pushDelivery = undefined
    const currentApnsDelivery = detachApnsDelivery()
    const registry = pushRegistry; pushRegistry = undefined
    const host = pushHost; pushHost = undefined
    // Drain Host observers and per-Host deliveries before closing the Web Push store.
    // Plugin-owned ApnsSender and ApnsRegistry stay open across Host remounts and close on final unload.
    await settleCleanupSteps([
      () => coordinator?.close(),
      () => host?.close(),
      () => webDelivery?.close(),
      () => apnsDrain ?? currentApnsDelivery?.close(),
      () => registry?.close(),
    ])
  }
  const initializePushRuntime = async (pushContext: ContextLike, generation: PushRuntimeGeneration): Promise<void> => {
    const isActive = (): boolean => generation.active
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
      const webFlushErrors = await flushPendingInvalidations(
        pendingWebDeviceInvalidations,
        (scopeId, deviceIds) => pushDelivery!.invalidateDevices(scopeId, deviceIds),
      )
      if (webFlushErrors.length > 0) {
        logger.warn('deferred Web Push device revocation retained for retry')
      }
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
      apnsStartup: Promise.resolve(),
      apnsStartupWaiters: new Set(),
    }
    activePushRuntimeGeneration = generation
    generation.initialization = (async () => {
      await initializePushRuntime(pushContext, generation)
      if (generation.active && pushGatewayService === undefined) settlePushRuntimeReadiness(undefined)
    })()
    generation.apnsStartup = generation.initialization.then(() => startApnsForGeneration(generation))
      .finally(() => settleApnsStartupWaiters(generation))
    return generation
  }
  const closePushRuntimeGeneration = (generation: PushRuntimeGeneration): Promise<void> => {
    if (generation.closePromise !== undefined) return generation.closePromise
    generation.active = false
    settleApnsStartupWaiters(generation)
    const pendingCandidate = generation.pendingApnsCandidate
    const pendingCandidateClose = pendingCandidate === undefined
      ? undefined
      : closePendingApnsCandidate(pendingCandidate).catch(() => {
          logger.warn('APNs push delivery cleanup failed; Web Push and Mobile access remain active')
        })
    if (activePushRuntimeGeneration !== generation) {
      generation.closePromise = (async () => {
        await generation.initialization
        await generation.apnsStartup
        await pendingCandidateClose
      })()
      return generation.closePromise
    }
    const coordinator = pushGatewayService
    if (coordinator !== undefined) setPushGatewayService(undefined)
    else settlePushRuntimeReadiness(undefined)
    // Mark published work as closing in the same turn as origin detachment. Otherwise
    // a pending guard or retry write may see only a detached origin while Web Push drains.
    // Route new revocations straight to the plugin-owned registry, never to the closing delivery.
    const apnsDrain = detachApnsDelivery()?.close()
    void apnsDrain?.catch(() => undefined) // Observed again by settleCleanupSteps below.
    generation.closePromise = (async () => {
      await generation.initialization
      await generation.apnsStartup
      await apnsRecoveryPromise
      await pendingCandidateClose
      if (activePushRuntimeGeneration !== generation) return
      activePushRuntimeGeneration = undefined
      await closePushRuntime(coordinator, apnsDrain)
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
  // verified companion copy is still reused without downloading while a
  // companion repository exists.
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
  let appliedExtraAccessAddresses: readonly string[] = loaded.kind === 'managed' ? [...(loaded.setup.extraAccessAddresses ?? [])] : []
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
    // Reads and stream replays must follow the tracker's retention rule instead
    // of the last broadcast, which may already contain an expired task.
    candidate.setTaskProgressSource(() => taskProgress.snapshot())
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
    // LAN reads and stream replays follow the tracker's retention rule too, not the
    // last broadcast, which may already contain an expired settled task.
    candidate.setTaskProgressSource(() => taskProgress.snapshot())
    // Register the sink before the listener starts: a client connected during start()
    // must not receive the fresh read-time snapshot and then a stale hub replay.
    const removeTaskSink = taskEventHub.add(candidate)
    try {
      await candidate.start()
    } catch (error) {
      removeTaskSink()
      throw error
    }
    lanGateway = candidate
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
    const refreshIntervalMs = 10_000
    let refreshWarningShown = false
    const following = new FollowingMobileAccessRuntime(async () => {
      const { setup, fresh } = await readManagedSetupForStart(loaded.setupFile, managedSetupOverride ?? loaded.setup)
      const network = selectLanNetwork(undefined, setup.networkInterface)
      return {
        key: `${network.name}\0${network.address}\0${network.cidr}`,
        start: async () => {
          const appliedAddresses = [...(setup.extraAccessAddresses ?? [])]
          const runtime = await startGateway({
            ...loaded.config,
            ...await materializeManagedSetup(setup),
          })
          // Record the exact alias snapshot this listener materialized, even when a
          // concurrent save landed while startGateway() was in flight or read fell back.
          appliedExtraAccessAddresses = appliedAddresses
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
      if (refreshWarningShown) return
      refreshWarningShown = true
      process.emitWarning(`DSH Mobile could not follow the current LAN address: ${error instanceof Error ? error.message : String(error)}`, {
        code: 'DSH_MOBILE_NETWORK_REFRESH',
      })
    }, () => { refreshWarningShown = false })
    try {
      await following.initialize(refreshIntervalMs)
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
      refreshWarningShown = true
      following.beginPolling(refreshIntervalMs)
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
   * Gateway factory for the iroh provider.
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
      entry => { logger.warn('slow api %s', JSON.stringify(entry)) },
      pushGatewayFacade,
      () => irohController.status().relay?.urls ?? [],
      () => irohController.status().relay?.policy ?? 'mixed',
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
  const irohRelayStore = new JsonIrohRelayStore(join(remoteDirectory, 'iroh', 'relay.json'), template.irohRelay, (message, ...args) => { logger.warn(message, ...args) })
  try {
    await irohRelayStore.load()
  } catch (error) {
    logger.warn('iroh relay state invalid; iroh will fail closed until repaired: %s', failureText(error))
  }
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
    maintainTls: async (endpointId, gateway) => {
      await ensureIrohTls(endpointId, remoteDeviceFile, stateDirectory)
      await gateway.refreshProvidedTls()
    },
    relaySettings: () => irohRelayStore.get(),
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
    irohRelayConfiguration(irohRelayStore.readForUi(), irohComponent.status().version, irohRelayStore.isInvalid()),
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
  const sameAccessAddresses = (left: readonly string[], right: readonly string[]): boolean =>
    left.length === right.length && left.every((value, index) => value === right[index])
  const formatAccessAddressesPayload = (saved: ManagedSetup): Record<string, unknown> => {
    const extraAccessAddresses = saved.extraAccessAddresses ?? []
    return {
      supported: true,
      extraAccessAddresses,
      listenPort: saved.listenPort,
      // The server leaf SAN and exact Host allowlist are fixed at listener start.
      restartRequired: !sameAccessAddresses(extraAccessAddresses, appliedExtraAccessAddresses),
    }
  }
  const accessAddressesPayload = async (): Promise<Record<string, unknown>> => {
    if (loaded.kind !== 'managed') return { supported: false }
    return formatAccessAddressesPayload(parseManagedSetup(parseJsonText(await readFile(loaded.setupFile, 'utf8'))))
  }
  const diagnosticsPayload = async (request: IncomingMessage, owner?: AdminPeer): Promise<Record<string, unknown>> => {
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
    // In the peer-aware WebServer the route already checked this request's
    // active owner. Use that same Peer for index collection; admission isn't
    // repeatable on 0.3.0-rc.1. Older hosts still need the original lookup.
    const admission = owner === undefined ? connection?.admit?.(request) : { peer: owner }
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
    let remote = remoteController().status()
    let componentErrorCode: string | undefined
    if (remoteProviders.selected === 'frp' && remote.state === 'error' && remote.errorCode === 'frp_config_verify_failed') {
      // Runtime config verification also fails when frpc cannot run. Inspect now rather
      // than borrowing a possibly stale component error from startup or installation.
      const freshComponent = await frpComponent.refreshStatus()
      remote = remoteController().status()
      if (remoteProviders.selected === 'frp' && remote.state === 'error' && remote.errorCode === 'frp_config_verify_failed') {
        componentErrorCode = freshComponent.errorCode
      }
    }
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
        ...(componentErrorCode === undefined ? {} : { componentErrorCode }),
        ...(('relayDiagnostic' in remote && typeof remote.relayDiagnostic === 'string') ? { relayDiagnostic: remote.relayDiagnostic } : {}),
      },
    }, pinnedFrpProbe === undefined ? {} : { remote: pinnedFrpProbe }) as unknown as Record<string, unknown>
  }

  const apnsAdminGate = createStartupGate()
  const lanAdminGate = createStartupGate()
  const remoteAdminGate = createStartupGate()
  const startupCompleteGate = createStartupGate()
  const legacyAdminAdmission = typeof connection?.requestRejection === 'function'
  const adminRoute: WebRoute & { readonly auth: 'required' } = {
    kind: 'prefix',
    path: LOCAL_ADMIN_PREFIX,
    auth: 'required',
    handler: async (request, response, peer?: AdminPeer) => {
      let legacyRejectionCache: 401 | 403 | undefined | 'unchecked' = 'unchecked'
      const legacyAdminRejection = (): 401 | 403 | undefined => {
        if (legacyRejectionCache === 'unchecked') {
          legacyRejectionCache = typeof connection?.requestRejection === 'function'
            ? connection.requestRejection(request)
            : 401
        }
        return legacyRejectionCache
      }
      const authenticateDesktopAdmin = (): boolean => legacyAdminAdmission
        ? legacyAdminRejection() === undefined
        : peer?.principal.kind === 'owner' && peer.signal.aborted === false
      try {
        const target = parseRequestTarget(request.url)
        // The destructive notification-key reset keeps its original loopback-only
        // source boundary; explicitly admitted, Core-authenticated NAS
        // administration continues to cover every other management route.
        const pushReset = target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/push/reset`
        const pushApns = target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/push/apns`
        const requireBrowserOrigin = request.method === 'POST' || request.method === 'DELETE'
        assertLocalAdminTrust(
          request,
          requireBrowserOrigin,
          () => (
            (pushApns
              ? isLoopbackAddress(request.socket.remoteAddress ?? '')
              : (!legacyAdminAdmission || isLoopbackAddress(request.socket.remoteAddress ?? '') || supportsRemoteAdminAuthentication))
            && authenticateDesktopAdmin()
          ),
          pushReset || pushApns ? [] : baseTemplate.adminAllowedCidrs,
          pushApns ? { loopbackOnly: true } : undefined,
        )
        if (pushApns) {
          if (legacyAdminAdmission) {
            const rejection = legacyAdminRejection()
            if (rejection !== undefined) {
              throw new HttpError(rejection, rejection === 403 ? 'forbidden' : 'admin_authentication_required')
            }
          } else if (!authenticateDesktopAdmin()) {
            throw new HttpError(401, 'admin_authentication_required')
          }
        } else if (!legacyAdminAdmission && !authenticateDesktopAdmin()) {
          throw new HttpError(401, 'admin_authentication_required')
        }
        if (adminClosing) throw new HttpError(503, 'unavailable')
        if (target.search !== '') throw new HttpError(400, 'bad_request')
        const releaseReadRoute = request.method === 'GET' && (
          target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/release`
          || target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/release/update/progress`
        )
        const releaseUpdateRoute = target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/release/update`
        // Setup-file config routes read/write managed setup state via mutateLan /
        // lanConfigurationWork without requiring lanController.initialize() to
        // finish, so saving settings while LAN startup is in flight must not deadlock.
        const lanConfigFileRoute = target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/access-addresses`
          || target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/trusted-networks`
          || target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/loopback-tunnel`
          || target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/networks`
        // Shared WebSocket policy store is loaded before route registration and shared
        // by LAN and remote gateways, so remote startup must not block tightening it.
        const webSocketPathsRoute = target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/websocket-paths`
          || target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/websocket-paths/blocked`
        const clientModulesRoute = target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/client-modules`
        if (pushApns) {
          await awaitStartupGate(apnsAdminGate, response, peer?.signal)
        } else if (releaseUpdateRoute) {
          await awaitStartupGate(startupCompleteGate, response, peer?.signal)
        } else if (clientModulesRoute) {
          await awaitStartupGate(lanAdminGate, response, peer?.signal)
          if (lanGateway === undefined) {
            await awaitStartupGate(remoteAdminGate, response, peer?.signal)
          }
        } else if (
          !webSocketPathsRoute && (
            target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/diagnostics`
            || target.decodedPathname.startsWith(`${LOCAL_ADMIN_PREFIX}/remote/`)
          )
        ) {
          await awaitStartupGate(remoteAdminGate, response, peer?.signal)
        } else if (!pushReset && !releaseReadRoute && !lanConfigFileRoute && !webSocketPathsRoute) {
          await awaitStartupGate(lanAdminGate, response, peer?.signal)
        }
        if (adminClosing) throw new HttpError(503, 'unavailable')
        if (pushApns) {
          if (request.method === 'GET') {
            sendJson(response, 200, await apnsOwner.status(true), false)
            return
          }
          if (request.method === 'POST') {
            const { editRevision, ...update } = await readJsonObject(request, 16 * 1024)
            if (editRevision !== undefined && (typeof editRevision !== 'string' || !APNS_EDIT_REVISION_PATTERN.test(editRevision))) {
              throw new ApnsAdminError('apns_config_invalid')
            }
            sendJson(response, 200, await apnsOwner.configure(update, { editRevision }), false)
            return
          }
          if (request.method === 'DELETE') {
            const editRevision = request.headers[APNS_EDIT_REVISION_HEADER]
            if (editRevision !== undefined && (typeof editRevision !== 'string' || !APNS_EDIT_REVISION_PATTERN.test(editRevision))) {
              throw new ApnsAdminError('apns_config_invalid')
            }
            sendJson(response, 200, await apnsOwner.remove(true, editRevision), false)
            return
          }
          throw new HttpError(405, 'method_not_allowed')
        }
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
        if (target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/access-addresses`) {
          if (request.method === 'GET') {
            sendJson(response, 200, await accessAddressesPayload(), false)
            return
          }
          if (request.method !== 'POST') throw new HttpError(405, 'method_not_allowed')
          if (loaded.kind !== 'managed') throw new HttpError(409, 'lan_access_addresses_unavailable')
          const body = await readJsonObject(request, 4096)
          let values: readonly string[]
          try { values = parseExtraAccessAddresses(body.extraAccessAddresses) }
          catch { throw new HttpError(400, 'lan_access_addresses_invalid') }
          const payload = await mutateLan(async () => formatAccessAddressesPayload(await saveManagedAccessAddresses(loaded.setupFile, values)))
          sendJson(response, 200, payload, false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/diagnostics`) {
          sendJson(response, 200, await diagnosticsPayload(request, legacyAdminAdmission ? undefined : peer), false)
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
          const alreadyPrepared = await mutateLan(async () => {
            if (preparedLanSetup !== undefined) return true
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
            return false
          })
          if (alreadyPrepared || preparedLanSetup !== undefined) {
            sendJson(response, 200, await lanSetupPayload(), false)
          }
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
              if (!result.running) appliedExtraAccessAddresses = [...(result.setup.extraAccessAddresses ?? [])]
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
            logger.error('cpolar component install failed: %s', failureText(error))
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
            logger.error('cloudflared component install failed: %s', failureText(error))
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
            logger.error('caddy component install failed: %s', failureText(error))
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
          await originController.selectMode(mode, operation => remoteProviders.mutate(operation))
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
            logger.error('frpc component install failed: %s', failureText(error))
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
          let shouldReconnect = false
          try {
            await remoteProviders.mutate(async () => {
              const previousExecutable = irohComponent.executable
              const previousVersion = irohComponent.status().version
              await irohComponent.install({
                signal: tracker.begin(),
                onProgress: (received, total, attempt) => { tracker.reportProgress(received, total, attempt) },
              })
              shouldReconnect = remoteControllers.iroh.status().enabled
                && (irohComponent.executable !== previousExecutable || irohComponent.status().version !== previousVersion)
            })
            logger.info('iroh component install completed')
          } catch (error) {
            logger.error('iroh component install failed: %s', failureText(error))
            throw error
          } finally {
            tracker.finish()
          }
          if (shouldReconnect) {
            try {
              await remoteProviders.mutate(async () => {
                if (remoteControllers.iroh.status().enabled) await remoteControllers.iroh.reconnect()
              })
            } catch (error) {
              // The new sidecar is already verified and promoted; do not report a failed install.
              logger.warn('iroh reconnect after component update failed: %s', failureText(error))
            }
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
            logger.error('iroh component purge failed: %s', failureText(error))
            throw error
          }
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/iroh/relay`) {
          const body = await readJsonObject(request, 4096)
          const { confirmRePair, ...relayBody } = body
          if (confirmRePair !== undefined && typeof confirmRePair !== 'boolean') throw new HttpError(400, 'iroh_relay_invalid')
          let settings
          try {
            settings = parseIrohRelaySettings(relayBody)
          } catch {
            throw new HttpError(400, 'iroh_relay_invalid')
          }
          // A sidecar older than the first --relay-url release would ignore the
          // argument and silently keep using n0, so the choice is refused with a
          // clear reason instead of pretending the relay is in effect.
          if ((settings.policy && settings.policy !== 'mixed' && !irohSidecarSupportsPolicy(irohComponent.status().version))
            || (settings.urls.length > 0 && !irohSidecarSupportsRelay(irohComponent.status().version))) {
            throw new HttpError(409, 'iroh_relay_sidecar_required')
          }
          await remoteProviders.mutate(async () => {
            const wasInvalid = irohRelayStore.isInvalid()
            const current = wasInvalid ? undefined : irohRelayStore.get()
            if (current !== undefined) {
              if (irohRelayChangeRequiresRePair(current, settings) && confirmRePair !== true) {
                throw new HttpError(409, 'iroh_relay_repair_required')
              }
              if (sameIrohRelaySettings(current, settings)) return
            }
            await irohRelayStore.save(settings)
            if (remoteControllers.iroh.status().enabled) {
              try { await remoteControllers.iroh.reconnect() } catch (error) {
                // Do not leave a failed new selection as the saved route for every device,
                // unless the previous file was invalid and must not be written back.
                if (current !== undefined) {
                  await irohRelayStore.save(current)
                  try { await remoteControllers.iroh.reconnect() } catch (restoreError) {
                    logger.warn('iroh previous relay recovery failed: %s', failureText(restoreError))
                  }
                }
                throw error
              }
            }
          })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/iroh/devices`) {
          if (remoteProviders.selected !== 'iroh') throw new HttpError(409, 'iroh_not_ready')
          const devices = await irohController.listDevices()
          sendJson(response, 200, { devices }, false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/iroh/devices/forget`) {
          const body = await readJsonObject(request, 4096)
          if (typeof body.id !== 'string' || !/^[0-9a-f]{64}$/u.test(body.id)) {
            throw new HttpError(400, 'bad_request')
          }
          const id = body.id
          const devices = await remoteProviders.mutateSelected('iroh', async () => irohController.forgetDevice(id))
          sendJson(response, 200, { devices }, false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/iroh/pairing/begin`) {
          await readJsonObject(request, 4096)
          logger.info('iroh pairing window requested')
          // The descriptor carries one-time secrets: log only the outcome,
          // never the code, token, or encoded payload.
          const pairing = await remoteProviders.mutateSelectedAfterCleanup('iroh', async () => irohController.beginPairing())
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
            await irohController.clearTransportDevices()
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

  let adminDisposed = false
  let unregisterAdmin: (() => void) | undefined
  let stopDisposeWatch: (() => void) | undefined
  let onAdminStop: (() => void) | undefined
  const stopAdmin = (): void => {
    if (adminDisposed) return
    adminDisposed = true
    adminClosing = true
    stopDisposeWatch?.()
    stopDisposeWatch = undefined
    const unavailable = new HttpError(503, 'unavailable')
    apnsAdminGate.reject(unavailable)
    lanAdminGate.reject(unavailable)
    remoteAdminGate.reject(unavailable)
    startupCompleteGate.reject(unavailable)
    settlePushRuntimeReadiness(undefined)
    const generation = activePushRuntimeGeneration
    if (generation !== undefined) settleApnsStartupWaiters(generation)
    const pendingCandidate = generation?.pendingApnsCandidate
    if (pendingCandidate !== undefined) {
      void closePendingApnsCandidate(pendingCandidate).catch(() => {
        logger.warn('APNs push delivery cleanup failed; Web Push and Mobile access remain active')
      })
    }
    unregisterAdmin?.()
    onAdminStop?.()
  }
  // Register the admin route synchronously before awaiting startup work so DSH's
  // WebServer does not answer 404 while initializing. Also watch Cordis's synchronous
  // disposal event because Cordis defers effect disposers until an in-flight async
  // effect finishes; this unregisters immediately and wakes waiting requests with 503.
  ctx.effect(() => {
    unregisterAdmin = ctx.webServer.register(adminRoute)
    try {
      const onInternalPlugin = (target: unknown): void => {
        if (target === ctx.fiber && (ctx.fiber as { readonly uid?: number | null } | undefined)?.uid === null) {
          stopAdmin()
        }
      }
      if (typeof ctx.on === 'function') {
        stopDisposeWatch = (ctx as unknown as {
          on(event: string, listener: (target: unknown) => void, options?: { readonly global?: boolean }): () => void
        }).on('internal/plugin', onInternalPlugin, { global: true })
      }
    } catch (error) {
      stopAdmin()
      throw error
    }
    return stopAdmin
  }, 'dsh-mobile: local admin route')
  await ctx.effect(async () => {
    const drainRemoteWork = async (): Promise<void> => {
      const draining = remoteProviders.close()
      for (const tracker of componentInstallProgress.values()) tracker.cancel()
      caddyController.cancelPendingStart()
      await settleCleanupSteps([
        () => caddyComponent.close(),
        () => draining,
      ])
    }
    let disposeMobileCommand: (() => void) | undefined
    let disposePushRuntimeInjection: (() => void | Promise<void>) | undefined
    let networkWatchTimer: ReturnType<typeof setInterval> | undefined
    let lastNetworkFingerprint: string | undefined
    const readNetworkFingerprint = (): string | undefined => {
      try {
        const interfaces = networkInterfaces()
        const entries: string[] = []
        for (const [ifName, addresses] of Object.entries(interfaces)) {
          if (addresses === undefined) continue
          for (const info of addresses) {
            if (info.internal) continue
            if (info.family !== 'IPv4' && info.family !== 'IPv6') continue
            entries.push(`${ifName}:${info.family}:${info.address}`)
          }
        }
        entries.sort()
        return entries.join('\n')
      } catch {
        return undefined
      }
    }
    const stopNetworkWatch = (): void => {
      if (networkWatchTimer !== undefined) {
        clearInterval(networkWatchTimer)
        networkWatchTimer = undefined
      }
    }
    const startNetworkWatch = (): void => {
      if (networkWatchTimer !== undefined || adminDisposed) return
      lastNetworkFingerprint = readNetworkFingerprint()
      const timer = setInterval(() => {
        if (adminDisposed) { stopNetworkWatch(); return }
        const next = readNetworkFingerprint()
        if (next === undefined) return
        if (lastNetworkFingerprint !== undefined && next !== lastNetworkFingerprint) {
          lastNetworkFingerprint = next
          void irohController.notifyNetworkChange().catch(() => undefined)
          return
        }
        lastNetworkFingerprint = next
      }, 8_000)
      timer.unref?.()
      networkWatchTimer = timer
    }
    const takeMobileCommandDispose = (): (() => void) | undefined => {
      const dispose = disposeMobileCommand
      disposeMobileCommand = undefined
      return dispose
    }
    const takePushRuntimeInjectionDispose = (): (() => void | Promise<void>) | undefined => {
      const dispose = disposePushRuntimeInjection
      disposePushRuntimeInjection = undefined
      return dispose
    }
    let closePublishedPromise: Promise<void> | undefined
    const closePublishedResources = (): Promise<void> => {
      closePublishedPromise ??= settleCleanupSteps([
        stopNetworkWatch,
        drainRemoteWork,
        () => releaseManager.dispose(),
        () => lanConfigurationWork,
        () => takeMobileCommandDispose()?.(),
        disposeTaskEvents,
        disposeTaskProgress,
        async () => {
          const results = await Promise.allSettled(Object.values(remoteControllers).map(controller => controller.close()))
          const failures = results.filter(result => result.status === 'rejected').map(result => result.reason as unknown)
          if (failures.length > 0) throw new AggregateError(failures, 'remote provider cleanup failed')
        },
        () => lanController.close(),
        () => takePushRuntimeInjectionDispose()?.(),
        () => mobileAccess.stopLocal(),
      ])
      return closePublishedPromise
    }
    onAdminStop = () => {
      void closePublishedResources().catch(() => undefined)
    }
    let cleanupPromise: Promise<void> | undefined
    const cleanupAll = (): Promise<void> => {
      cleanupPromise ??= settleCleanupSteps([
        stopNetworkWatch,
        stopAdmin,
        () => closePublishedResources(),
        () => takeMobileCommandDispose()?.(),
        async () => {
          const results = await Promise.allSettled(Object.values(remoteControllers).map(controller => controller.close()))
          const failures = results.filter(result => result.status === 'rejected').map(result => result.reason as unknown)
          if (failures.length > 0) throw new AggregateError(failures, 'remote provider cleanup failed')
        },
        () => lanController.close(),
        () => takePushRuntimeInjectionDispose()?.(),
        () => apnsRecoveryPromise,
        closePushRuntime,
        () => apnsOwner.close(),
        () => mobileAccess.stopLocal(),
        unregisterBuiltin,
      ])
      return cleanupPromise
    }
    try {
      if (adminDisposed) {
        await cleanupAll()
        return () => undefined
      }
      const pushHostPresent = pushHostServices.every(service => ctx.get(service) !== undefined)
      if (pushHostPresent) beginPushRuntimeReadiness()
      const apnsAndPushStartup = async (): Promise<void> => {
        await apnsOwner.initialize()
        if (adminDisposed) return
        apnsAdminGate.resolve()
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
      }
      const lanAndRemoteStartup = async (): Promise<void> => {
        await mobileAccess.startLocal(template.extensionsDir, ctx, { hostExecution: template.hostExecution })
        if (adminDisposed) return
        disposeMobileCommand = ctx.commands.register({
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
        await lanController.initialize()
        if (adminDisposed) return
        lanAdminGate.resolve()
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
          if (adminDisposed) return
          if (provider === remoteProviders.selected) await remoteControllers[provider].initialize()
          else await remoteControllers[provider].initialize(prepared.get(provider))
        }
        if (adminDisposed) return
        remoteAdminGate.resolve()
      }
      const apnsStartup = apnsAndPushStartup()
      const lanRemoteStartup = lanAndRemoteStartup()
      void apnsStartup.catch(() => undefined)
      void lanRemoteStartup.catch(() => undefined)
      let firstError: unknown
      let hasFirstError = false
      const watchLane = (lane: Promise<void>): Promise<void> => lane.catch(error => {
        if (!hasFirstError) {
          hasFirstError = true
          firstError = error
        }
        stopAdmin()
      })
      await Promise.all([watchLane(apnsStartup), watchLane(lanRemoteStartup)])
      if (hasFirstError) throw firstError
      if (adminDisposed) {
        await cleanupAll()
        return () => undefined
      }
      startNetworkWatch()
      startupCompleteGate.resolve()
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
        await cleanupAll()
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'DSH Mobile initialization and cleanup failed')
      }
      throw error
    }
    return cleanupAll
  }, 'dsh-mobile: independent LAN and selectable remote providers with /mobile command')
}
