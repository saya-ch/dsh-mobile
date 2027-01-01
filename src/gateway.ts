import { createHash, randomUUID, randomBytes, X509Certificate } from 'node:crypto'
import { createSocket, type Socket as DatagramSocket } from 'node:dgram'
import { lstat, readFile, stat } from 'node:fs/promises'
import { hostname } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import { createRequire } from 'node:module'
import {
  STATUS_CODES,
  createServer as createHttpServer,
  request as requestHttp,
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer, type ServerOptions } from 'node:https'
import { connect, type AddressInfo, type Socket } from 'node:net'
import { describeClient } from './client-platform.js'
import { isIP } from './ip.js'
import { TASK_ANNOUNCEMENT_LIMITS } from './task-events.js'
import { emptyTaskProgress, type TaskProgressSnapshot } from './task-progress.js'
import { Transform, type TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { createGzip, gzip } from 'node:zlib'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import Bonjour from 'bonjour-service'
// A default import, not `import * as`: DSH loads plugins as `vm.SourceTextModule`,
// where a CommonJS package exposes only its default export. `qrcode` re-exports
// its implementation (`module.exports = require('./server')`), so the named
// exports are not visible there and `QRCode.toString` would be undefined.
import QRCode from 'qrcode'
import {
  AccessController,
  AccessError,
  BoundedRateLimiter,
  type DeviceSummary,
  type SessionAuthorization,
} from './access.js'
import type { ResolvedGatewayConfig } from './config.js'
import { AuthFailureRecorder, type AuthFailureEntry } from './auth-failure-log.js'
export type { AuthFailureEntry } from './auth-failure-log.js'
import { HttpFailureRecorder, type HttpFailureEntry } from './http-failure-log.js'
export type { HttpFailureEntry } from './http-failure-log.js'
import { ApiLatencyRecorder, boundedApiPath, type ApiLatencyEntry } from './api-latency-log.js'
import {
  CATALOG_MUTATION_METHODS,
  CatalogCache,
  checkCatalogRequest,
  DEFAULT_CATALOG_CACHE_LIMITS,
  type CatalogFillOutcome,
  type CatalogMethod,
  type CatalogServeResult,
} from './catalog-cache.js'
export type { ApiLatencyEntry } from './api-latency-log.js'
import { UpstreamAuthRecorder, type UpstreamAuthEntry, type UpstreamAuthOutcome } from './upstream-auth-log.js'
export type { UpstreamAuthEntry } from './upstream-auth-log.js'
import { ClientModulePreferenceStore, parseExcludedClientModules, type ClientModuleEntry, type ClientModulePreferenceView } from './client-module-preferences.js'
import { renderClientModuleRecoveryPage } from './client-module-recovery.js'
import { ensureMobileCompatibility, ensureMobileGatewayMarker, MOBILE_COMPAT_PATH, mobileCompatibilityRevision, mobileCompatibilityRevisionPath } from './mobile-compat-bootstrap.js'
import { ensureMobileViewport, MOBILE_VIEWPORT_CONTENT } from './mobile-viewport.js'
import { LEGACY_CUSTOM_ASSET_LIMIT } from './extension-limits.js'
import { MOBILE_CLIENT_GRAPH_PATH, MOBILE_DOCUMENT_VIEW_HEADER } from './mobile-graph-follower.js'
import { matchesIfNoneMatch, weakenEntityTag } from './http-cache.js'
import { createMobileGraphEventTransform } from './mobile-graph-events.js'
import {
  AUTH_PREFIX,
  assertExternalTrust,
  assertLocalAdminTrust,
  cookie,
  CSRF_COOKIE,
  CSRF_HEADER,
  DEVICE_COOKIE,
  HttpError,
  LOCAL_ADMIN_PREFIX,
  parseRequestTarget,
  readJsonObject,
  sendFailure,
  sendJson,
  SESSION_COOKIE,
  setSecurityHeaders,
  WS_PATHS,
} from './http-security.js'
import {
  authenticatedCookie,
  browserAuthCookies,
  HOST_CSRF_COOKIE,
  HOST_DEVICE_COOKIE,
  HOST_SESSION_COOKIE,
} from './browser-auth-cookies.js'
import type { BlockedUpgradePathEntry, BlockedUpgradePathLog } from './websocket-paths.js'
import { bridgeCompressedWebSocket } from './websocket-compression.js'
import {
  DSH_MOBILE_VERSION,
  MINIMUM_ANDROID_APP_VERSION,
  MOBILE_METADATA_VERSION,
} from './version.js'
import { addressAllowed, isLoopbackAddress, resolveAuthority, type ParsedCidr, RequestTrustPolicy } from './network.js'
import type { DeviceStore } from './storage.js'
import { createWorkspaceDirectory, listComputerImages, listWorkspaceDirectories, readComputerImage } from './computer-images.js'
import {
  disposeLateExtensionResponse,
  EXTENSION_LIMITS,
  MobileExtensionError,
  type MobileAccessService,
  type MobileRouteRequest,
  type MobileRouteResponse,
} from './extensions.js'
import { isPreparedJson } from './extension-worker.js'
import {
  renderLoginPage,
  renderLoginScript,
  renderPairPage,
  renderPairScript,
  resolveAuthPageLocale,
} from './auth-pages.js'
import { resolveBrowserUiLocale } from './browser-ui-locale.js'
import { mobilePushAsset } from './mobile-push/assets.js'
import { isPushInstallationId } from './mobile-push/installation-id.js'
import {
  ApnsAdminError,
  type ApnsConfigView,
  type ApnsEnrollment,
  type ApnsEnrollmentResult,
  type ApnsEnvironment,
  type ApnsRegistrationView,
  type ApnsRepairReason,
  type ApnsTokenInput,
} from './mobile-push/apns-contracts.js'
import type { PushConfig, PushEnrollment, PushMutationGuard, PushOwner, PushPreferences, PushRegistration, PushTarget } from './mobile-push/contracts.js'
import { isPushLocale, MOBILE_PUSH_WORKER_SCRIPT } from './mobile-push/contracts.js'
import type { PushGatewayService } from './mobile-push/gateway.js'

type GatewayServer = HttpServer | HttpsServer

interface ActiveRequest {
  readonly sessionKey: string
  readonly deviceId: string
  readonly expiresAt: number
  readonly abort: () => void
  readonly timer: NodeJS.Timeout
}

interface ActiveWebSocket {
  readonly sessionKey: string
  readonly deviceId: string
  readonly client: Socket
  readonly upstream: Socket
  readonly timer: NodeJS.Timeout
}

const MAX_CONTROL_BODY_BYTES = 16 * 1024
const MAX_HEADER_BYTES = 16 * 1024
const DISCOVERY_QUERY = Buffer.from('DSH_MOBILE_DISCOVER_V1', 'ascii')
const DISCOVERY_PROTOCOL = 1
const DISCOVERY_INTERVAL_MS = 3_000
const MDNS_SERVICE_TYPE = 'dsh-mobile'
const MOBILE_LAYOUT_MODULE = '@deepseek-ai/dsh-client-ui-layout'
const MOBILE_LAYOUT_PATH = `${AUTH_PREFIX}/mobile-layout.js`
/** One gateway-served static asset; `digest` marks a content-addressed path. */
type OwnedStaticAsset = {
  readonly file: string
  readonly contentType: string
  readonly fallback?: string | undefined
  /** Content-addressed path: serve `immutable`, and only while the body still matches. */
  readonly digest?: string | undefined
  /** Largest body this route serves; defaults to the customization asset cap. */
  readonly limit?: number | undefined
}
const MOBILE_GRAPH_FOLLOWER_ID = '@deepseek-ai/dsh-client-hmr'
const MOBILE_GRAPH_FOLLOWER_PATH = `${AUTH_PREFIX}/mobile-graph-follower.js`
const MOBILE_BOOT_BATCH_PREFIX = `${AUTH_PREFIX}/mobile-boot/`
const CATALOG_CACHE_MARKER = 'x-dsh-mobile-catalog'
/** Eligible catalog envelopes are small fixed-shape JSON; larger declared bodies keep the streaming path. */
const CATALOG_CANDIDATE_BODY_LIMIT = 64 * 1024
const MOBILE_PUSH_CONFIG_PATH = `${AUTH_PREFIX}/push/config`
const MOBILE_PUSH_SUBSCRIPTION_PATH = `${AUTH_PREFIX}/push/subscription`
const MOBILE_PUSH_PREFERENCES_PATH = `${AUTH_PREFIX}/push/preferences`
const MOBILE_PUSH_DISABLE_PATH = `${AUTH_PREFIX}/push/disable`
const MOBILE_PUSH_TEST_PATH = `${AUTH_PREFIX}/push/test`
const MOBILE_PUSH_RESOLVE_PATH = `${AUTH_PREFIX}/push/resolve`
const MOBILE_PUSH_APNS_CONFIG_PATH = `${AUTH_PREFIX}/push/apns/config`
const MOBILE_PUSH_APNS_ENROLL_PATH = `${AUTH_PREFIX}/push/apns/enroll`
const MOBILE_PUSH_APNS_TOKEN_PATH = `${AUTH_PREFIX}/push/apns/token`
const MOBILE_PUSH_APNS_PREFERENCES_PATH = `${AUTH_PREFIX}/push/apns/preferences`
const MOBILE_PUSH_APNS_DISABLE_PATH = `${AUTH_PREFIX}/push/apns/disable`
const MOBILE_PUSH_APNS_TEST_PATH = `${AUTH_PREFIX}/push/apns/test`
const MAX_PUSH_OWNER_PENDING_MUTATIONS = 8
const MAX_PUSH_OWNER_PENDING_LOGOUTS = 4
const BACKGROUND_EVENT_PATH = `${AUTH_PREFIX}/background-events`
/** Live task-progress snapshot; same paired-session auth as the background stream. */
const TASK_PROGRESS_PATH = `${AUTH_PREFIX}/tasks`
const MOBILE_PUSH_PREFERENCE_KEYS = ['question', 'plan', 'approval', 'response', 'goal', 'failure'] as const
const DEFAULT_PUSH_PREFERENCES: PushPreferences = Object.freeze({ question: true, plan: true, approval: true, response: true, goal: true, failure: true })
const APNS_TOKEN_KEYS = ['installationId', 'deviceToken', 'bundleId', 'environment'] as const
const APNS_ENROLLMENT_KEYS = ['installationId', 'deviceToken', 'bundleId', 'environment', 'locale', 'preferences'] as const
const APNS_PREFERENCES_KEYS = ['installationId', 'preferences', 'guard'] as const
const APNS_GUARD_KEYS = ['ownerGeneration', 'registrationGeneration'] as const
const APNS_REPAIR_REASONS = new Set<ApnsRepairReason>([
  'apns_environment_mismatch',
  'apns_bad_device_token',
  'apns_token_not_for_topic',
  'apns_provider_token_invalid',
  'apns_configuration_changed',
])

interface PushOwnerLane {
  tail: Promise<void>
  mutations: number
  logouts: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key))
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && hasOnlyKeys(value, keys)
}

function parseInstallationId(value: unknown): string {
  if (!isPushInstallationId(value)) throw new HttpError(400, 'bad_request')
  return value
}

function parsePushPreferences(value: unknown): PushPreferences {
  if (!isRecord(value) || !exactKeys(value, MOBILE_PUSH_PREFERENCE_KEYS)
    || !MOBILE_PUSH_PREFERENCE_KEYS.every(key => typeof value[key] === 'boolean')) throw new HttpError(400, 'bad_request')
  return Object.freeze({
    question: value.question as boolean, plan: value.plan as boolean, approval: value.approval as boolean,
    response: value.response as boolean, goal: value.goal as boolean, failure: value.failure as boolean,
  })
}

function parseGeneration(value: unknown, allowZero: boolean): number {
  if (!Number.isSafeInteger(value) || Number(value) < (allowZero ? 0 : 1)) throw new HttpError(400, 'bad_request')
  return Number(value)
}

function parsePushEnrollment(value: Record<string, unknown>): PushEnrollment {
  const keys = ['installationId', 'subscription', 'locale', 'preferences', 'keyFingerprint', 'ownerGeneration', 'registrationGeneration']
  if (!exactKeys(value, keys) || !isRecord(value.subscription) || !exactKeys(value.subscription, ['endpoint', 'keys'])
    || !isRecord(value.subscription.keys) || !exactKeys(value.subscription.keys, ['p256dh', 'auth'])
    || !isPushLocale(value.locale)
    || typeof value.keyFingerprint !== 'string' || value.keyFingerprint.length === 0 || value.keyFingerprint.length > 128) {
    throw new HttpError(400, 'bad_request')
  }
  const installationId = parseInstallationId(value.installationId)
  const preferences = parsePushPreferences(value.preferences)
  const subscription = value.subscription as unknown as PushEnrollment['subscription']
  if (typeof subscription.endpoint !== 'string' || typeof subscription.keys.p256dh !== 'string' || typeof subscription.keys.auth !== 'string') {
    throw new HttpError(400, 'bad_request')
  }
  return {
    installationId, subscription, locale: value.locale, preferences, keyFingerprint: value.keyFingerprint,
    ownerGeneration: parseGeneration(value.ownerGeneration, true),
    registrationGeneration: parseGeneration(value.registrationGeneration, true),
  }
}

function parseApnsDeviceToken(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9A-Fa-f]{64,128}$/u.test(value)) throw new HttpError(400, 'bad_request')
  return value.toLowerCase()
}

function parseApnsBundleId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 255
    || !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/u.test(value)) {
    throw new HttpError(400, 'bad_request')
  }
  return value
}

function parseApnsEnvironment(value: unknown): ApnsEnvironment {
  if (value !== 'sandbox' && value !== 'production') throw new HttpError(400, 'bad_request')
  return value
}

function parseApnsTokenInput(body: Record<string, unknown>): ApnsTokenInput {
  if (!exactKeys(body, APNS_TOKEN_KEYS)) throw new HttpError(400, 'bad_request')
  return {
    installationId: parseInstallationId(body.installationId),
    deviceToken: parseApnsDeviceToken(body.deviceToken),
    bundleId: parseApnsBundleId(body.bundleId),
    environment: parseApnsEnvironment(body.environment),
  }
}

function parseApnsEnrollment(body: Record<string, unknown>): ApnsEnrollment {
  if (!exactKeys(body, APNS_ENROLLMENT_KEYS) || !isPushLocale(body.locale)) throw new HttpError(400, 'bad_request')
  return {
    installationId: parseInstallationId(body.installationId),
    deviceToken: parseApnsDeviceToken(body.deviceToken),
    bundleId: parseApnsBundleId(body.bundleId),
    environment: parseApnsEnvironment(body.environment),
    locale: body.locale,
    preferences: parsePushPreferences(body.preferences),
  }
}

function parseApnsPreferencesRequest(body: Record<string, unknown>): {
  readonly installationId: string
  readonly preferences: PushPreferences
  readonly guard: PushMutationGuard
} {
  if (!exactKeys(body, APNS_PREFERENCES_KEYS) || !isRecord(body.guard) || !exactKeys(body.guard, APNS_GUARD_KEYS)) {
    throw new HttpError(400, 'bad_request')
  }
  return {
    installationId: parseInstallationId(body.installationId),
    preferences: parsePushPreferences(body.preferences),
    guard: {
      ownerGeneration: parseGeneration(body.guard.ownerGeneration, true),
      registrationGeneration: parseGeneration(body.guard.registrationGeneration, true),
    },
  }
}

function parseApnsDisableRequest(body: Record<string, unknown>): {
  readonly installationId: string
  readonly ifGeneration?: number
  readonly ifOwnerGeneration?: number
} {
  if (Object.prototype.hasOwnProperty.call(body, 'ifOwnerGeneration')) {
    if (!exactKeys(body, ['installationId', 'ifGeneration', 'ifOwnerGeneration'])) throw new HttpError(400, 'bad_request')
    return {
      installationId: parseInstallationId(body.installationId),
      ifGeneration: parseGeneration(body.ifGeneration, false),
      ifOwnerGeneration: parseGeneration(body.ifOwnerGeneration, true),
    }
  }
  const hasGeneration = Object.prototype.hasOwnProperty.call(body, 'ifGeneration')
  const keys = hasGeneration ? ['installationId', 'ifGeneration'] : ['installationId']
  if (!exactKeys(body, keys)) throw new HttpError(400, 'bad_request')
  const installationId = parseInstallationId(body.installationId)
  return hasGeneration
    ? { installationId, ifGeneration: parseGeneration(body.ifGeneration, false) }
    : { installationId }
}

function projectApnsRegistrationView(value: unknown): ApnsRegistrationView {
  if (!isRecord(value)) throw new HttpError(500, 'internal_error')
  const { generation, preferences, enabled, health, tokenDigest, environment, error } = value
  if (!Number.isSafeInteger(generation) || Number(generation) < 0
    || !isRecord(preferences) || !MOBILE_PUSH_PREFERENCE_KEYS.every(key => typeof preferences[key] === 'boolean')
    || typeof enabled !== 'boolean'
    || (health !== 'ready' && health !== 'repair-required')
    || typeof tokenDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(tokenDigest)
    || (environment !== 'sandbox' && environment !== 'production')
    || (error !== undefined && (typeof error !== 'string' || !APNS_REPAIR_REASONS.has(error as ApnsRepairReason)))) {
    throw new HttpError(500, 'internal_error')
  }
  return {
    generation: Number(generation),
    preferences: {
      question: preferences.question as boolean,
      plan: preferences.plan as boolean,
      approval: preferences.approval as boolean,
      response: preferences.response as boolean,
      goal: preferences.goal as boolean,
      failure: preferences.failure as boolean,
    },
    enabled,
    health,
    tokenDigest,
    environment,
    ...(error === undefined ? {} : { error: error as ApnsRepairReason }),
  }
}

function projectApnsConfigView(value: unknown): ApnsConfigView {
  if (!isRecord(value)) throw new HttpError(500, 'internal_error')
  const { available, configured, ownerGeneration, registration } = value
  if (typeof available !== 'boolean' || typeof configured !== 'boolean'
    || !Number.isSafeInteger(ownerGeneration) || Number(ownerGeneration) < 0) {
    throw new HttpError(500, 'internal_error')
  }
  return {
    available,
    configured,
    ownerGeneration: Number(ownerGeneration),
    ...(registration === undefined ? {} : { registration: projectApnsRegistrationView(registration) }),
  }
}

function projectApnsEnrollmentResult(value: unknown): ApnsEnrollmentResult {
  if (!isRecord(value)) throw new HttpError(500, 'internal_error')
  const { ownerGeneration, registration } = value
  if (!Number.isSafeInteger(ownerGeneration) || Number(ownerGeneration) < 0) {
    throw new HttpError(500, 'internal_error')
  }
  return {
    ownerGeneration: Number(ownerGeneration),
    registration: projectApnsRegistrationView(registration),
  }
}

function projectApnsTokenRefreshResult(value: unknown): { readonly registration: ApnsRegistrationView } {
  if (!isRecord(value)) throw new HttpError(500, 'internal_error')
  return { registration: projectApnsRegistrationView(value.registration) }
}

function safePushFailure(error: unknown): HttpError {
  if (error instanceof HttpError) return error
  if (error instanceof AccessError) return new HttpError(error.status, error.code)
  if (error instanceof ApnsAdminError) {
    return error.code === 'apns_admin_unavailable' ? new HttpError(503, 'push_unavailable') : new HttpError(500, 'internal_error')
  }
  const message = error instanceof Error ? error.message : ''
  if (message.includes('stale push mutation generation')) return new HttpError(409, 'stale_generation')
  if (message === 'push_subscription_retired') return new HttpError(409, 'push_subscription_retired')
  if (message.includes('conflict') || message.includes('already owned')) return new HttpError(409, 'push_conflict')
  if (message === 'push_unauthorized') return new HttpError(401, 'authentication_failed')
  if (message === 'push_test_rate_limited') return new HttpError(429, 'rate_limited')
  if (message === 'push_test_unavailable') return new HttpError(503, 'push_unavailable')
  if (message === 'push_provider_unsupported') return new HttpError(400, 'push_provider_unsupported')
  if (message === 'apns_bundle_mismatch') return new HttpError(400, 'apns_bundle_mismatch')
  if (message === 'apns_environment_mismatch') return new HttpError(400, 'apns_environment_mismatch')
  if (message === 'apns_not_enrolled') return new HttpError(404, 'apns_not_enrolled')
  if (message === 'apns_token_invalid') return new HttpError(400, 'bad_request')
  if (message === 'push_subscription_invalid' || message === 'push_endpoint_invalid' || message.startsWith('invalid subscription')) {
    return new HttpError(400, 'bad_request')
  }
  if (message === 'push_unavailable' || message === 'apns_admin_unavailable') return new HttpError(503, 'push_unavailable')
  if (message === 'push_test_failed') return new HttpError(502, 'push_test_failed')
  return new HttpError(500, 'internal_error')
}
const MAX_MOBILE_BOOT_BATCH_BYTES = 32 * 1024 * 1024
/** Largest single boot entry, served alone or inside a Mobile-owned batch. */
export const MAX_MOBILE_BOOT_ENTRY_BYTES = 8 * 1024 * 1024
/**
 * Target source-byte size for merged batches. A module larger than this target
 * remains whole, subject to the separate per-entry and assembly limits. Excess
 * merged batches use the original individual module URLs instead of rejecting
 * an otherwise loadable graph. Smaller responses do not guarantee a page-load
 * deadline: transfer time also depends on the complete graph and connection.
 */
const MOBILE_BOOT_CHUNK_BYTES = 3 * 1024 * 1024
/** Bodies below this size cost more to gzip than they save on the wire. */
const MIN_COMPRESSIBLE_DOCUMENT_BYTES = 1024
/** Bytes the assembly emits after each entry (`body` plus `\n;\n`). */
const MOBILE_BOOT_SEPARATOR_BYTES = 3
/** Freshness window for cached upstream bundle byte sizes. */
/** Catalog sizes change only on a plugin rebuild or host restart. */
const CLIENT_MODULE_SIZE_TTL_MS = 10 * 60_000
/** Explicit metadata measurement is optional and must fit one short UI operation. */
export const CLIENT_MODULE_MEASUREMENT_BUDGET_MS = 5_000
const MOBILE_BOOT_SIZE_CACHE_TTL_MS = 30_000
const MAX_MOBILE_BOOT_SIZE_CACHE_ENTRIES = 256
/** Marker header distinguishing size probes from ordinary proxied bundle fetches. */
const MOBILE_BOOT_SIZE_PROBE_HEADER = 'x-dsh-mobile-size-probe'
const MAX_MOBILE_BOOT_BATCHES = 16
/** Idle lifetime of an assembled batch; an expired plan is re-requested from upstream. */
const MOBILE_BOOT_BATCH_TTL_MS = 5 * 60_000
/** Total bytes of assembled batch bodies kept per gateway, regardless of batch count. */
const MAX_MOBILE_BOOT_BATCH_CACHE_BYTES = 32 * 1024 * 1024
const MOBILE_BOOT_UPSTREAM_ATTEMPTS = 4
const MOBILE_BOOT_RETRY_DELAY_MS = 150


/**
 * Sanitize an installed package's description for the settings panel.
 *
 * The text comes from the plugin's own package metadata, not from an upstream
 * certification, so URLs are dropped and control characters collapse; the panel
 * keeps the wording as published instead of translating or editorializing it.
 * @param value - The package.json `description` field, possibly absent.
 * @returns A single-line description, or `undefined` when nothing usable remains.
 */
export function sanitizeModuleDescription(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value
    .replace(/[\u0000-\u001f\u007f]+/gu, ' ')
    .replace(/https?:\/\/\S+/giu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  if (text === '') return undefined
  return text.length <= 200 ? text : `${text.slice(0, 197)}…`
}

function upstreamPluginBundleUrl(source: string, upstreamOrigin: URL): URL | undefined {
  if ((!source.startsWith('/plugins/') && !source.startsWith('plugins/')) || source.includes('#')) return undefined
  try {
    const target = new URL(source, new URL('/', upstreamOrigin))
    if (target.origin !== upstreamOrigin.origin || !target.pathname.startsWith('/plugins/')) return undefined
    return target
  } catch {
    return undefined
  }
}

const TRANSIENT_UPSTREAM_ERROR_CODES = new Set([
  'EAI_AGAIN',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETRESET',
  'ENETUNREACH',
  'ETIMEDOUT',
  'ERR_STREAM_PREMATURE_CLOSE',
])
const UPSTREAM_AUTH_REFRESH_MARGIN_MS = 60_000
const UPSTREAM_COOKIE_PAIR = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+=[\x21-\x3A\x3C-\x7E]*$/u
const CUSTOM_STYLE_FALLBACK = '/* Add mobile overrides in the DSH home mobile-access/mobile.css file. */\n'
const CUSTOM_SCRIPT_FALLBACK = 'window.dshMobile?.register(() => undefined)\n'
const EXTENSION_CHANGE_POLL_MS = 2_000
const EXTENSION_EVENT_HEARTBEAT_MS = 15_000
/** Slow event-stream clients are dropped once this many bytes are queued unwritten. */
const MAX_EXTENSION_EVENT_BUFFER_BYTES = 1024 * 1024
/** Or once a write has not drained within this window. */
const EXTENSION_EVENT_DRAIN_TIMEOUT_MS = 30_000
const MOBILE_CLIENT_MODULE = 'dsh-mobile'
const CONNECTION_MODULE = '@deepseek-ai/dsh-client-connection'
const RUNTIME_MODULE = '@deepseek-ai/dsh-client-runtime'
const RENDERER_MODULE = '@deepseek-ai/dsh-client-ui-renderer'
const SIDEBAR_MODULE = '@deepseek-ai/dsh-client-ui-sidebar'
const DOCUMENT_PREVIEW_MODULE = '@deepseek-ai/dsh-client-ui-sidebar-documentpreview'
const CODE_VIEWER_MODULE = '@deepseek-ai/dsh-client-ui-code-viewer'
const SETTINGS_MODULE = '@deepseek-ai/dsh-client-ui-settings'
const SETTINGS_GENERAL_MODULE = '@deepseek-ai/dsh-client-ui-settings-general'
const API_GATEWAY_MODULE = '@deepseek-ai/dsh-api-gateway'
const API_REMOTES_MODULE = '@deepseek-ai/dsh-api-remotes'
const MOBILE_BOOT_CORE_MODULES = new Set([
  MOBILE_CLIENT_MODULE, MOBILE_LAYOUT_MODULE, CONNECTION_MODULE, RUNTIME_MODULE,
  RENDERER_MODULE, SIDEBAR_MODULE, SETTINGS_MODULE, SETTINGS_GENERAL_MODULE, API_GATEWAY_MODULE, API_REMOTES_MODULE,
])
const MOBILE_LAYOUT_DEPENDENCY_PROFILES = Object.freeze([
  Object.freeze({
    slots: RUNTIME_MODULE,
    dependencies: Object.freeze([RUNTIME_MODULE, '@deepseek-ai/dsh-client-ui-theme']),
  }),
  Object.freeze({
    slots: RENDERER_MODULE,
    dependencies: Object.freeze([
      '@deepseek-ai/dsh-client-locale',
      RENDERER_MODULE,
      '@deepseek-ai/dsh-client-ui-session',
      '@deepseek-ai/dsh-client-ui-theme',
    ]),
  }),
])
function mobileCsrfFetchBootstrap(cookieName: string): string {
  return `(()=>{const nativeFetch=window.fetch.bind(window);window.fetch=(input,init)=>{const source=input instanceof Request?input:undefined;const method=String(init?.method??source?.method??'GET').toUpperCase();if(method==='GET'||method==='HEAD')return nativeFetch(input,init);const raw=typeof input==='string'?input:input instanceof URL?input.href:source?.url;if(raw===undefined||new URL(raw,location.href).origin!==location.origin)return nativeFetch(input,init);const headers=new Headers(init?.headers??source?.headers);if(!headers.has(${JSON.stringify(CSRF_HEADER)})){const prefix=${JSON.stringify(`${cookieName}=`)};const values=[...new Set(document.cookie.split(';').map(value=>value.trim()).filter(value=>value.startsWith(prefix)).map(value=>value.slice(prefix.length)))];if(values.length===1)headers.set(${JSON.stringify(CSRF_HEADER)},values[0])}return nativeFetch(input,{...init,headers})};})();`
}
// Paired pages use the gateway's authenticated HTTP carrier; streams retain DSH's WebSocket transport.
// DSH's default file-upload Worker bypasses this gateway's CSRF fetch wrapper. Resolve
// window.fetch when called because the wrapper is installed after the transport hook.
function mobileAuthenticatedTransportBootstrap(viewId?: string): string {
  const fetch = viewId === undefined ? '(input,init)=>window.fetch(input,init)'
    : `(input,init)=>{const source=input instanceof Request?input:undefined;const method=String(init?.method??source?.method??'GET').toUpperCase();const raw=typeof input==='string'?input:input instanceof URL?input.href:source?.url;if(raw!==undefined&&method==='GET'){const target=new URL(raw,location.href);if(target.origin===location.origin&&target.pathname==='/plugins/events'){const headers=new Headers(init?.headers??source?.headers);headers.set(${JSON.stringify(MOBILE_DOCUMENT_VIEW_HEADER)},${JSON.stringify(viewId)});return window.fetch(input,{...init,headers})}}return window.fetch(input,init)}`
  return `(()=>{if(window.__DSH_TRANSPORT__!==undefined)throw new Error('DSH Mobile cannot replace an existing transport override');const send=${fetch};let historyFilter;const isHistoryPage=(input)=>{if(typeof input!=='string')return false;if(!input.endsWith('/session/page')&&!input.endsWith('/session/events'))return false;return true;};window.__DSH_TRANSPORT__={fetch:(input,init)=>{
    const result=send(input,init),filter=historyFilter;
    if(!filter||!isHistoryPage(input))return result;
    return result.then(response=>filter===historyFilter?filter(input,init,response):response)
  },ownsHost:true,bindMobileHistory(filter){historyFilter=filter;return ()=>{if(historyFilter===filter)historyFilter=undefined}}},window.__DSH_FILE_UPLOAD__={fetch:(input,init)=>window.fetch(input,init)}})();`
}
/** Use this page's gateway health, rather than OS internet validation, for DSH reconnects. */
const MOBILE_GATEWAY_REACHABILITY_BOOTSTRAP = `(()=>{
  const view=globalThis;
  const port=view.navigator;
  const nativeFetch=typeof view.fetch==='function'?view.fetch.bind(view):undefined;
  let reachable=true;
  let checking=false;
  let replaying=false;
  let disposed=false;
  let epoch=0;
  let retryTimer;
  let activeController;
  const clearRetry=()=>{if(retryTimer!==undefined){view.clearTimeout(retryTimer);retryTimer=undefined}};
  const scheduleRetry=()=>{if(!disposed&&!reachable&&retryTimer===undefined){retryTimer=view.setTimeout(()=>{retryTimer=undefined;check()},5000)}};
  const check=()=>{
    if(checking||disposed||nativeFetch===undefined)return;
    checking=true;
    const current=++epoch;
    const controller=new AbortController();
    activeController=controller;
    const timer=view.setTimeout(()=>controller.abort(),2000);
    void nativeFetch('/mobile-access/health',{cache:'no-store',credentials:'same-origin',signal:controller.signal})
      .then(response=>response.ok,()=>false)
      .then(ok=>{
        if(disposed||current!==epoch)return;
        if(ok){
          const wasOffline=!reachable;
          reachable=true;
          clearRetry();
          if(wasOffline)view.dispatchEvent(new Event('online'));
          return;
        }
        const wasOnline=reachable;
        reachable=false;
        if(wasOnline){
          replaying=true;
          try{view.dispatchEvent(new Event('offline'))}finally{replaying=false}
        }
        scheduleRetry();
      })
      .finally(()=>{view.clearTimeout(timer);activeController=undefined;checking=false});
  };
  if(port!==undefined&&typeof Object.defineProperty==='function'){
    try{Object.defineProperty(port,'onLine',{configurable:true,get:()=>reachable})}catch{/* A frozen navigator retains its native value. */}
  }
  if(typeof view.addEventListener==='function'){
    view.addEventListener('offline',event=>{if(replaying||nativeFetch===undefined)return;event.stopImmediatePropagation();check()},true);
    view.addEventListener('online',()=>{++epoch;reachable=true;clearRetry()},true);
    view.addEventListener('pagehide',()=>{disposed=true;++epoch;clearRetry();activeController?.abort()},true);
  }
})();`

interface BootGraphEntry {
  id: string
  url: string
  rev: string
  inject?: string[]
  external?: string[]
  immediately?: boolean
}

interface BootGraphBatch {
  phase: 'bootstrap' | 'application'
  url: string
  rev: string
  entries: string[]
}

interface MobileBootBatchEntry {
  readonly id: string
  readonly url: string
  readonly rev: string
}

interface MobileBootBatchPlan {
  readonly key: string
  readonly path: string
  readonly entries: readonly MobileBootBatchEntry[]
}

interface RewrittenMobileIndex {
  readonly html: string
  /** Merged batches the gateway assembles and serves; pass-through rows are not plans. */
  readonly batches: readonly MobileBootBatchPlan[]
  readonly graphTransport: boolean
}

interface MobileBootGraphPlan {
  readonly modernGraphFollower?: boolean
  readonly parsed: { rev: string; entries: BootGraphEntry[]; batches?: BootGraphBatch[] }
  readonly entries: BootGraphEntry[]
  readonly batches?: BootGraphBatch[]
  readonly slotProvider: string
  readonly layoutBatch?: BootGraphBatch
  readonly planEntries?: readonly MobileBootBatchEntry[]
  readonly originalApplicationBatches?: readonly BootGraphBatch[]
  readonly rewrittenBatchEntries?: readonly { readonly batch: BootGraphBatch; readonly entries: readonly MobileBootBatchEntry[] }[]
}

/** Parsed boot manifest with the layout entry rewired to the gateway-owned layout module. */
interface MobileBootPlanRef extends MobileBootGraphPlan {
  readonly assignment: string
  readonly replaceStart: number
  readonly replaceEnd: number
}

interface MobileDocumentView extends SessionAuthorization {
  readonly id: string
  readonly excludedClientModules: readonly string[]
  readonly abortStreams: Set<() => void>
}

interface SplitMobileBootBatch {
  readonly plans: readonly MobileBootBatchPlan[]
  readonly rows: readonly BootGraphBatch[]
}

interface StoredMobileBootBatch {
  readonly plan: MobileBootBatchPlan
  body?: Buffer
  etag?: string
  layoutMtimeMs?: number
  /** Last time a page or batch request referenced this plan, for TTL and LRU order. */
  lastAccessAt: number
  /** In-flight assembly shared by every concurrent requester of this batch. */
  assembly?: MobileBootBatchAssembly
}

interface BootEntrySizeCacheEntry {
  readonly size: number
  readonly at: number
  readonly source: string
  readonly rev?: string
}

interface AssembledMobileBootBatch {
  readonly body: Buffer
  readonly etag: string
}

interface MobileBootBatchAssembly {
  readonly controller: AbortController
  readonly task: Promise<AssembledMobileBootBatch>
}

const gzipBuffer = promisify(gzip)

function orderAuthenticatedSettings(entries: BootGraphEntry[], slotsProvider: string): boolean {
  const mobile = entries.filter(entry => entry !== null && typeof entry === 'object' && entry.id === MOBILE_CLIENT_MODULE)
  const settings = entries.filter(entry => entry !== null && typeof entry === 'object' && entry.id === SETTINGS_MODULE)
  if (mobile.length === 0 || settings.length === 0) return false
  if (mobile.length !== 1 || settings.length !== 1) throw new Error('upstream DSH mobile settings graph is ambiguous')
  if (!Array.isArray(mobile[0]?.inject)
    || !mobile[0].inject.includes(CONNECTION_MODULE)
    || !mobile[0].inject.includes(SIDEBAR_MODULE)) {
    throw new Error('dsh-mobile client has unsupported dependencies')
  }
  if (!Array.isArray(settings[0]?.inject)) {
    throw new Error('upstream DSH settings module has unsupported dependencies')
  }
  const remoteSettings = !settings[0].inject.includes(CONNECTION_MODULE)
  if (remoteSettings) {
    if (!settings[0].inject.includes(API_REMOTES_MODULE) || slotsProvider !== RENDERER_MODULE) {
      throw new Error('upstream DSH settings module has unsupported dependencies')
    }
    const remotes = entries.filter(entry => entry !== null && typeof entry === 'object' && entry.id === API_REMOTES_MODULE)
    const gateway = entries.filter(entry => entry !== null && typeof entry === 'object' && entry.id === API_GATEWAY_MODULE)
    if (remotes.length !== 1 || !Array.isArray(remotes[0]?.inject) || !remotes[0].inject.includes(API_GATEWAY_MODULE)
      || gateway.length !== 1 || !Array.isArray(gateway[0]?.inject) || !gateway[0].inject.includes(CONNECTION_MODULE)) {
      throw new Error('upstream DSH settings Remote graph has unsupported dependencies')
    }
    // These package edges order factory arrival; authenticated transport trust is installed before boot.
    if (!gateway[0].inject.includes(MOBILE_CLIENT_MODULE)) gateway[0].inject = [...gateway[0].inject, MOBILE_CLIENT_MODULE]
  }
  mobile[0].inject = [CONNECTION_MODULE, slotsProvider]
  if (!settings[0].inject.includes(MOBILE_CLIENT_MODULE)) settings[0].inject = [...settings[0].inject, MOBILE_CLIENT_MODULE]
  return remoteSettings
}

function revisionedMobileBatchPath(entries: readonly MobileBootBatchEntry[]): { readonly key: string; readonly path: string } {
  const key = createHash('sha256')
    .update(DSH_MOBILE_VERSION)
    .update(JSON.stringify(entries))
    .digest('hex')
  return { key, path: `${MOBILE_BOOT_BATCH_PREFIX}${key}.js` }
}

class ExcludedClientModulesError extends Error {
  constructor(message: string) { super(`excludedClientModules: ${message}`) }
}

/** A graph-selection conflict with a bounded diagnostic safe for authenticated callers. */
export class ClientModuleConflictError extends HttpError {
  readonly detail: string

  constructor(detail: string, code = 'excluded_client_modules_invalid') {
    super(409, code)
    this.detail = detail.replace(/[\u0000-\u001f\u007f]/gu, ' ')
      .replace(/(?:https?:\/\/|[a-z]:[\\/])\S+/giu, '[redacted]')
      .slice(0, 512)
  }
}

function requiredClientModule(entry: BootGraphEntry, phase: BootGraphBatch['phase'] | undefined): boolean {
  return MOBILE_BOOT_CORE_MODULES.has(entry.id) || entry.immediately === true || phase !== 'application'
}

function clientModuleDependencies(entry: BootGraphEntry): readonly string[] {
  const dependencies = new Set<string>()
  for (const [field, edges] of [['inject', entry.inject], ['external', entry.external]] as const) {
    if (edges !== undefined && (!Array.isArray(edges) || edges.some(id => typeof id !== 'string'))) {
      throw new ExcludedClientModulesError(`upstream module ${entry.id} has malformed ${field} dependencies`)
    }
    for (const dependency of edges ?? []) dependencies.add(dependency.endsWith('/client') ? dependency.slice(0, -'/client'.length) : dependency)
  }
  // Document preview can use the code viewer without a declared boot edge.
  // Catalog and exclusion checks only act on edges to installed modules.
  if (entry.id === DOCUMENT_PREVIEW_MODULE) dependencies.add(CODE_VIEWER_MODULE)
  return Object.freeze([...dependencies])
}

function clientModulePhases(entries: readonly BootGraphEntry[], batches: readonly BootGraphBatch[]): ReadonlyMap<string, BootGraphBatch['phase']> {
  const phases = new Map<string, BootGraphBatch['phase']>()
  for (const batch of batches) {
    for (const id of batch.entries) {
      if (phases.has(id)) throw new ExcludedClientModulesError(`upstream module ${id} belongs to multiple batches`)
      phases.set(id, batch.phase)
    }
  }
  for (const entry of entries) {
    if (!phases.has(entry.id)) throw new ExcludedClientModulesError(`upstream module ${entry.id} belongs to no batch`)
  }
  return phases
}

/** Read only installed module ids and their dependencies from the same boot parser used for serving. */
export function describeMobileClientModules(html: string): readonly ClientModuleEntry[] {
  const plan = parseMobileBootPlan(html)
  const ids = new Set(plan.entries.map(entry => entry.id))
  const phases = plan.batches === undefined ? new Map<string, BootGraphBatch['phase']>() : clientModulePhases(plan.entries, plan.batches)
  return Object.freeze(plan.entries.map(entry => Object.freeze({
    id: entry.id,
    required: requiredClientModule(entry, phases.get(entry.id)),
    dependencies: Object.freeze(clientModuleDependencies(entry).filter(id => ids.has(id))),
  })))
}

/**
 * Canonical fingerprint of an installed catalog.
 *
 * A settings page computes "required only" client-side. If a plugin was added,
 * removed or became required while that page stayed open, the computed set is
 * based on a catalog that no longer exists. The fingerprint travels with the
 * read and back with the write, so a stale page is told to reread instead of
 * saving a selection made against an older graph.
 * @param entries - Catalog entries in any order.
 * @returns Stable 16-character hexadecimal revision.
 */
export function clientModuleCatalogRevision(entries: readonly ClientModuleEntry[]): string {
  const canonical = entries
    .map(entry => [entry.id, entry.required, [...new Set(entry.dependencies)].sort()] as const)
    .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 16)
}

/** Validate graph edges before removing application rows from both manifest views. */
function excludeMobileBootEntries(
  entries: BootGraphEntry[],
  batches: BootGraphBatch[],
  excludedIds: readonly string[],
): void {
  if (excludedIds.length === 0) return
  const excluded = new Set(excludedIds)
  if (excluded.size !== excludedIds.length) throw new ExcludedClientModulesError('duplicate module ids')
  const byId = new Map(entries.map(entry => [entry.id, entry]))
  const phases = clientModulePhases(entries, batches)
  for (const id of excluded) {
    const entry = byId.get(id)
    if (entry === undefined) throw new ExcludedClientModulesError(`module ${id} is not installed in this DSH client graph`)
    if (requiredClientModule(entry, phases.get(id))) {
      throw new ExcludedClientModulesError(`module ${id} is required for mobile boot or belongs to a bootstrap batch`)
    }
  }
  for (const entry of entries) {
    if (excluded.has(entry.id)) continue
    for (const packageId of clientModuleDependencies(entry)) {
      if (excluded.has(packageId)) {
        throw new ExcludedClientModulesError(`module ${entry.id} still depends on excluded module ${packageId}; exclude the dependent too or keep ${packageId}`)
      }
    }
  }
  entries.splice(0, entries.length, ...entries.filter(entry => !excluded.has(entry.id)))
  for (const batch of batches) batch.entries = batch.entries.filter(id => !excluded.has(id))
  batches.splice(0, batches.length, ...batches.filter(batch => batch.entries.length > 0))
}

/**
 * Parse one upstream boot manifest and rewire the layout entry onto the
 * gateway-owned layout module. Optional exclusions remove application entries
 * and identify every affected batch for reassembly. The dedicated frontend is
 * authenticated in the gateway, so the layout needs no upstream address.
 */
export function parseMobileBootPlan(html: string, excludedClientModules: readonly string[] = []): MobileBootPlanRef {
  const assignment = /(?:window\.__DSH_BOOT__|globalThis\["__DSH_BOOT__"\])\s*=\s*/u.exec(html)
  if (assignment?.index === undefined) throw new Error('upstream DSH index has no boot manifest')
  const replaceStart = assignment.index
  const valueStart = replaceStart + assignment[0].length
  const scriptEnd = html.indexOf('</script>', valueStart)
  if (scriptEnd < 0) throw new Error('upstream DSH boot manifest script is incomplete')
  const source = html.slice(valueStart, scriptEnd).trim().replace(/;$/u, '')
  return Object.freeze({ ...parseMobileBootGraph(source, excludedClientModules),
    assignment: assignment[0], replaceStart, replaceEnd: scriptEnd })
}

function parseMobileBootGraph(source: string, excludedClientModules: readonly string[]): MobileBootGraphPlan {
  const parsed = JSON.parse(source) as { rev?: unknown; entries?: unknown; batches?: unknown }
  if (typeof parsed.rev !== 'string' || !Array.isArray(parsed.entries)) {
    throw new Error('upstream DSH boot manifest is malformed')
  }
  const entries = parsed.entries as BootGraphEntry[]
  const layout = entries.filter(entry => entry !== null && typeof entry === 'object' && entry.id === MOBILE_LAYOUT_MODULE)
  if (layout.length !== 1 || typeof layout[0]?.url !== 'string' || typeof layout[0].rev !== 'string') {
    throw new Error('upstream DSH boot manifest has no unique layout module')
  }
  if (!Array.isArray(layout[0].inject)) {
    throw new Error('upstream DSH layout module has unsupported dependencies')
  }
  const dependencyProfile = MOBILE_LAYOUT_DEPENDENCY_PROFILES.find(profile => (
    profile.dependencies.every(dependency => layout[0]?.inject?.includes(dependency))
  ))
  if (dependencyProfile === undefined) throw new Error('upstream DSH layout module has unsupported dependencies')
  layout[0].url = MOBILE_LAYOUT_PATH
  layout[0].rev = `dsh-mobile-layout-${DSH_MOBILE_VERSION}`
  const follower = entries.find(entry => entry?.id === MOBILE_GRAPH_FOLLOWER_ID)
  const modernGraphFollower = Array.isArray(follower?.inject) && [
    '@deepseek-ai/dsh-api-gateway', '@deepseek-ai/dsh-api-remote-access', '@deepseek-ai/dsh-client-modules',
  ].every(id => follower.inject!.includes(id))
  if (modernGraphFollower && follower !== undefined) {
    follower.url = MOBILE_GRAPH_FOLLOWER_PATH
    follower.rev = `dsh-mobile-graph-${DSH_MOBILE_VERSION}`
  }
  const parsedBatches = parsed.batches
  if (parsedBatches === undefined) {
    if (excludedClientModules.length > 0) {
      throw new ExcludedClientModulesError('this DSH version has no batched boot manifest; disable exclusions or update DSH')
    }
    return Object.freeze({
      parsed: parsed as { rev: string; entries: BootGraphEntry[] },
      entries,
      slotProvider: dependencyProfile.slots,
    })
  }
  if (!Array.isArray(parsedBatches)) throw new Error('upstream DSH boot manifest batches are malformed')
  const batches = parsedBatches as BootGraphBatch[]
  const entryById = new Map(entries.map(entry => [entry.id, entry]))
  if (entryById.size !== entries.length) throw new Error('upstream DSH boot manifest has duplicate entries')
  const layoutBatches: BootGraphBatch[] = []
  for (const batch of batches) {
    if (batch === null || typeof batch !== 'object'
      || (batch.phase !== 'bootstrap' && batch.phase !== 'application')
      || typeof batch.url !== 'string' || typeof batch.rev !== 'string'
      || !Array.isArray(batch.entries) || batch.entries.length === 0
      || batch.entries.some(id => typeof id !== 'string' || !entryById.has(id))) {
      throw new Error('upstream DSH boot manifest batches are malformed')
    }
    if (batch.entries.includes(MOBILE_LAYOUT_MODULE)) layoutBatches.push(batch)
  }
  if (layoutBatches.length !== 1 || layoutBatches[0]?.phase !== 'application') {
    throw new Error('upstream DSH boot manifest has no unique application layout batch')
  }
  const layoutBatch = layoutBatches[0]
  const originalApplicationBatches = batches
    .filter(batch => batch.phase === 'application')
    .map(batch => ({ ...batch, entries: [...batch.entries] }))
  excludeMobileBootEntries(entries, batches, excludedClientModules)
  // Canonical entry order. Upstream lists application batch entries in
  // module-registration order, which is not stable across restarts of an
  // unchanged configuration. `splitMobileBootBatch` derives the batch key, the
  // merged chunk boundaries, and the concatenation order of the assembled body
  // from this sequence, so an unstable order re-hashes every batch after each
  // restart — and, because the body hash is the `ETag`, it also changes the
  // validator. Every paired device then re-downloads the whole boot payload
  // even though no module changed. Entry ids are unique (the map above rejects
  // duplicates), so sorting them is a total order.
  const affectedBatchUrls = new Set(originalApplicationBatches
    .filter(batch => batch.entries.some(id => excludedClientModules.includes(id)
      || (modernGraphFollower && id === MOBILE_GRAPH_FOLLOWER_ID)))
    .map(batch => batch.url))
  const rewrittenBatchEntries = batches
    .filter(batch => batch === layoutBatch || (batch.phase === 'application' && affectedBatchUrls.has(batch.url)))
    .map(batch => ({
      batch,
      entries: [...batch.entries].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
        .map((id): MobileBootBatchEntry => {
          const entry = entryById.get(id)
          if (entry === undefined || typeof entry.url !== 'string' || typeof entry.rev !== 'string') {
            throw new Error('upstream DSH boot manifest batches are malformed')
          }
          return Object.freeze({ id, url: entry.url, rev: entry.rev })
        }),
    }))
  const planEntries = rewrittenBatchEntries.find(candidate => candidate.batch === layoutBatch)?.entries
  if (planEntries === undefined) throw new Error('upstream DSH boot manifest lost the application layout batch')
  return Object.freeze({
    parsed: parsed as { rev: string; entries: BootGraphEntry[]; batches: BootGraphBatch[] },
    entries,
    batches,
    slotProvider: dependencyProfile.slots,
    layoutBatch,
    planEntries,
    originalApplicationBatches,
    rewrittenBatchEntries,
    modernGraphFollower,
  })
}

/**
 * Partition one upstream application batch into merged batches plus pass-through
 * rows. Every entry whose bundle is at or above the per-entry cap keeps its own
 * upstream `/plugins` row (the gateway proxies it verbatim), because a merged
 * batch cannot carry it. The remaining entries are greedily packed into merged
 * batches under {@link MOBILE_BOOT_CHUNK_BYTES}; the layout module always merges,
 * since its body is the gateway-owned layout file, never an upstream fetch.
 */
export function splitMobileBootBatch(
  entries: readonly MobileBootBatchEntry[],
  sizes: ReadonlyMap<string, number>,
  passThrough: ReadonlySet<string>,
): SplitMobileBootBatch {
  const rows: BootGraphBatch[] = []
  const plans: MobileBootBatchPlan[] = []
  let chunk: { ids: string[]; entries: MobileBootBatchEntry[]; bytes: number } | undefined
  const flush = (): void => {
    if (chunk === undefined || chunk.entries.length === 0) return
    const revision = revisionedMobileBatchPath(chunk.entries)
    rows.push({ phase: 'application', url: revision.path, rev: revision.key, entries: chunk.ids })
    plans.push(Object.freeze({ key: revision.key, path: revision.path, entries: Object.freeze(chunk.entries) }))
    chunk = undefined
  }
  for (const entry of entries) {
    const size = sizes.get(entry.url)
    const oversized = passThrough.has(entry.url)
      || (size !== undefined && (size <= 0 || size >= MAX_MOBILE_BOOT_ENTRY_BYTES))
    if (oversized && entry.id !== MOBILE_LAYOUT_MODULE) {
      // A pass-through row never joins a merged batch; it also must not split
      // the open chunk, because chunk contents are independent of row order.
      rows.push({ phase: 'application', url: entry.url, rev: entry.rev, entries: [entry.id] })
      continue
    }
    const bytes = (size !== undefined && size > 0 ? size : 0) + MOBILE_BOOT_SEPARATOR_BYTES
    if (chunk !== undefined && chunk.entries.length > 0 && chunk.bytes + bytes > MOBILE_BOOT_CHUNK_BYTES) flush()
    chunk ??= { ids: [], entries: [], bytes: 0 }
    chunk.ids.push(entry.id)
    chunk.entries.push(entry)
    chunk.bytes += bytes
  }
  flush()
  return { plans, rows }
}

/**
 * Retain the layout replacement while bounding the graph's stored merged batches.
 * @param splits - Application batches already partitioned against the byte target.
 * @returns The same module coverage, with overflow served by valid upstream URLs.
 */
export function limitMobileBootBatches(splits: readonly SplitMobileBootBatch[]): readonly SplitMobileBootBatch[] {
  const layoutPlan = splits.flatMap(split => split.plans)
    .find(plan => plan.entries.some(entry => entry.id === MOBILE_LAYOUT_MODULE))
  let remaining = MAX_MOBILE_BOOT_BATCHES - (layoutPlan === undefined ? 0 : 1)
  const upstreamOrigin = new URL('http://dsh-mobile.invalid')
  return splits.map(split => {
    const byPath = new Map(split.plans.map(plan => [plan.path, plan]))
    const plans: MobileBootBatchPlan[] = []
    const rows = split.rows.flatMap((row): BootGraphBatch[] => {
      const plan = byPath.get(row.url)
      if (plan === undefined) return [row]
      if (plan === layoutPlan || remaining > 0) {
        if (plan !== layoutPlan) remaining -= 1
        plans.push(plan)
        return [row]
      }
      return plan.entries.map((entry): BootGraphBatch => {
        if (entry.url !== MOBILE_GRAPH_FOLLOWER_PATH && upstreamPluginBundleUrl(entry.url, upstreamOrigin) === undefined) {
          throw new Error('upstream DSH mobile boot has no valid module URL for an overflow batch')
        }
        return { phase: 'application', url: entry.url, rev: entry.rev, entries: [entry.id] }
      })
    })
    return { plans, rows }
  })
}

function escapeMobilePreloadAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function mobileApplicationPreload(url: string): string {
  return `<link rel="preload" as="script" href="${escapeMobilePreloadAttribute(url)}">`
}

function preloadAttribute(tag: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'iu').exec(tag)
  return match?.[1] ?? match?.[2]
}

/** Replace only DSH's application-script preloads; bootstrap and unrelated links are untouched. */
function rewriteMobileApplicationPreloads(html: string, replacements: ReadonlyMap<string, string>): string {
  if (replacements.size === 0) return html
  const escaped = new Map([...replacements].map(([url, markup]) => [escapeMobilePreloadAttribute(url), markup]))
  return html.replace(/<link\b[^>]*>/giu, (tag) => {
    const rel = preloadAttribute(tag, 'rel')
    if (!rel?.split(/\s+/u).includes('preload') || preloadAttribute(tag, 'as') !== 'script') return tag
    return escaped.get(preloadAttribute(tag, 'href') ?? '') ?? tag
  })
}

const MOBILE_PUSH_HEAD_LINKS = [
  '<link rel="manifest" href="/mobile-access/push/manifest.webmanifest">',
  '<link rel="apple-touch-icon" sizes="180x180" href="/mobile-access/push/icon-180.png">',
  '<link rel="apple-touch-icon" sizes="192x192" href="/mobile-access/push/icon-192.png">',
  '<link rel="apple-touch-icon" sizes="512x512" href="/mobile-access/push/icon-512.png">',
].join('')

function replaceDedicatedMobilePushLinks(html: string): string {
  // The manifest/icon replacement is optional metadata polish: an upstream document
  // without a literal head element keeps its own metadata unchanged rather than
  // breaking the whole dedicated boot for ordinary Mobile access.
  if (/<head\b[^>]*>/iu.exec(html) === null) return html
  const linkPattern = /<link\b[^>]*>/giu
  const remove: Array<{ start: number; end: number }> = []
  for (const match of html.matchAll(linkPattern)) {
    const rel = (preloadAttribute(match[0], 'rel') ?? '').toLowerCase().split(/\s+/u)
    if (rel.includes('manifest') || rel.includes('apple-touch-icon')) {
      remove.push({ start: match.index!, end: match.index! + match[0].length })
    }
  }
  let cleaned = html
  for (const range of remove.reverse()) cleaned = `${cleaned.slice(0, range.start)}${cleaned.slice(range.end)}`
  const head = /<head\b[^>]*>/iu.exec(cleaned)
  if (head?.index === undefined) throw new Error('dedicated mobile document has no head element')
  const position = head.index + head[0].length
  return `${cleaned.slice(0, position)}${MOBILE_PUSH_HEAD_LINKS}${cleaned.slice(position)}`
}

function rewriteMobileIndexWithBatch(
  html: string,
  options: { readonly sizes?: ReadonlyMap<string, number>; readonly passThrough?: ReadonlySet<string>; readonly excludedClientModules?: readonly string[]; readonly csrfCookie?: string; readonly viewId?: string; readonly compatPath?: string } = {},
): RewrittenMobileIndex {
  const plan = parseMobileBootPlan(html, options.excludedClientModules)
  const projected = projectMobileBootGraph(plan, options)
  const transportBootstrap = projected.graphTransport ? mobileAuthenticatedTransportBootstrap(options.viewId) : ''
  const graphView = plan.modernGraphFollower === true && options.viewId !== undefined
    ? `window.__DSH_MOBILE_GRAPH_VIEW__=${JSON.stringify(options.viewId)};` : ''
  // The boot manifest and its markers are pure assignments that cannot throw, so they go
  // first: the transport bootstrap throws when another plugin already owns the transport
  // (#460: dsh-lan-guard), and anything after a throw never runs. Previously the manifest
  // came last, so that throw also suppressed __DSH_BOOT__ and left a blank failure page.
  const replacement = `window.__DSH_MOBILE_FRONTEND__="dedicated";${plan.assignment}${JSON.stringify(plan.parsed)};${graphView}${MOBILE_GATEWAY_REACHABILITY_BOOTSTRAP}${transportBootstrap}${mobileCsrfFetchBootstrap(options.csrfCookie ?? CSRF_COOKIE)}`
  const rewritten = `${html.slice(0, plan.replaceStart)}${replacement}${html.slice(plan.replaceEnd)}`
  return Object.freeze({
    html: replaceDedicatedMobilePushLinks(ensureMobileGatewayMarker(ensureMobileViewport(ensureMobileCompatibility(rewriteMobileApplicationPreloads(rewritten, projected.preloadReplacements), options.compatPath)))),
    batches: projected.batches,
    graphTransport: projected.graphTransport,
  })
}

function projectMobileBootGraph(
  plan: MobileBootGraphPlan,
  options: { readonly sizes?: ReadonlyMap<string, number>; readonly passThrough?: ReadonlySet<string> },
): { readonly batches: readonly MobileBootBatchPlan[]; readonly preloadReplacements: ReadonlyMap<string, string>; readonly graphTransport: boolean } {
  const remoteSettings = orderAuthenticatedSettings(plan.entries, plan.slotProvider)
  let batches: readonly MobileBootBatchPlan[] = []
  let preloadReplacements = new Map<string, string>()
  if (plan.batches !== undefined && plan.rewrittenBatchEntries !== undefined) {
    const splits = limitMobileBootBatches(plan.rewrittenBatchEntries.map(({ entries }) => (
      splitMobileBootBatch(entries, options.sizes ?? new Map(), options.passThrough ?? new Set())
    )))
    const rewrites = plan.rewrittenBatchEntries.map(({ batch }, index) => ({ batch, split: splits[index]! }))
    for (const { batch, split } of rewrites) {
      const at = plan.batches.indexOf(batch)
      if (at < 0) throw new Error('upstream DSH boot manifest lost an application batch')
      plan.batches.splice(at, 1, ...split.rows)
      batches = [...batches, ...split.plans]
    }
    for (const original of plan.originalApplicationBatches ?? []) {
      const replacement = rewrites.find(item => item.batch.url === original.url)
      preloadReplacements.set(
        original.url,
        replacement === undefined
          ? plan.batches.some(batch => batch.url === original.url) ? mobileApplicationPreload(original.url) : ''
          : replacement.split.rows.map(row => mobileApplicationPreload(row.url)).join(''),
      )
    }
    batches = Object.freeze(batches)
    plan.parsed.rev = createHash('sha256').update(JSON.stringify({ entries: plan.entries, batches: plan.batches })).digest('hex').slice(0, 16)
  }
  return Object.freeze({ batches, preloadReplacements, graphTransport: remoteSettings })
}

/** Rewrite the dedicated mobile graph; exclusions are opt-in and leave stock DSH unchanged. */
export function rewriteMobileIndex(html: string, excludedClientModules: readonly string[] = []): string {
  return rewriteMobileIndexWithBatch(html, { excludedClientModules }).html
}

class ByteLimitTransform extends Transform {
  private total = 0

  constructor(private readonly maximum: number) {
    super()
  }

  override _transform(chunk: Buffer, encoding: BufferEncoding, callback: TransformCallback): void {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding)
    this.total += buffer.length
    if (this.total > this.maximum) {
      callback(new HttpError(413, 'payload_too_large'))
      return
    }
    callback(null, buffer)
  }
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

interface PemCertificate {
  readonly pem: string
  readonly certificate: X509Certificate
}

function parsePemCertificates(contents: Buffer, source: string): PemCertificate[] {
  const text = contents.toString('utf8')
  const pattern = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/gu
  const blocks = text.match(pattern) ?? []
  if (blocks.length === 0 || text.replace(pattern, '').trim() !== '') {
    throw new Error(`${source} must contain only PEM certificates`)
  }
  return blocks.map((pem) => {
    let certificate: X509Certificate
    try {
      certificate = new X509Certificate(pem)
    } catch (error) {
      throw new Error(`${source} contains an invalid certificate`, { cause: error })
    }
    return Object.freeze({ pem: `${pem}\n`, certificate })
  })
}

function validateServerChain(chain: readonly PemCertificate[]): void {
  const now = Date.now()
  for (const [index, entry] of chain.entries()) {
    if (Date.parse(entry.certificate.validFrom) > now || Date.parse(entry.certificate.validTo) <= now) {
      throw new Error('TLS certificate chain contains a certificate that is not currently valid')
    }
    if (index === 0) continue
    if (entry.certificate.subject === entry.certificate.issuer
      && entry.certificate.verify(entry.certificate.publicKey)) {
      throw new Error('TLS server certificate chain must not include a self-signed root')
    }
    const child = chain[index - 1]!.certificate
    if (!entry.certificate.ca || !child.checkIssued(entry.certificate)
      || !child.verify(entry.certificate.publicKey)) {
      throw new Error('TLS server certificate chain is not an ordered leaf-to-intermediate chain')
    }
  }
}

async function tlsOptions(config: ResolvedGatewayConfig): Promise<ServerOptions> {
  if (config.tls.mode === 'disabled') throw new Error('TLS options requested for a disabled listener')
  const [certFile, key, additionalChainFile] = await Promise.all([
    readFile(config.tls.certFile),
    readFile(config.tls.keyFile),
    config.tls.caFile === undefined ? Promise.resolve(undefined) : readFile(config.tls.caFile),
  ])
  const chain = [
    ...parsePemCertificates(certFile, 'tls.certFile'),
    ...(additionalChainFile === undefined ? [] : parsePemCertificates(additionalChainFile, 'tls.caFile')),
  ]
  validateServerChain(chain)
  const leaf = chain[0]!.certificate
  for (const authority of config.authorities) {
    const hostname = stripIpv6Brackets(authority.hostname)
    const match = isIP(hostname) === 0 ? leaf.checkHost(hostname) : leaf.checkIP(hostname)
    if (match === undefined) throw new Error(`TLS certificate does not cover configured authority ${hostname}`)
  }
  return {
    cert: chain.map(entry => entry.pem).join(''),
    key,
    requestCert: false,
    minVersion: 'TLSv1.2',
    maxHeaderSize: MAX_HEADER_BYTES,
  }
}

function websocketAccept(key: string): string {
  return createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`, 'ascii').digest('base64')
}

function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name]
  return Array.isArray(value) ? undefined : value
}

function hasToken(header: string | undefined, token: string): boolean {
  return header?.split(',').some(value => value.trim().toLowerCase() === token) ?? false
}

function rejectUpgrade(socket: Socket, status: number, code: string): void {
  if (socket.destroyed) return
  const body = `${JSON.stringify({ error: code })}\n`
  socket.end([
    `HTTP/1.1 ${String(status)} ${STATUS_CODES[status] ?? 'Bad Request'}`,
    'Connection: close',
    'Cache-Control: no-store',
    'Content-Type: application/json; charset=utf-8',
    'Referrer-Policy: no-referrer',
    'X-Content-Type-Options: nosniff',
    `Content-Length: ${String(Buffer.byteLength(body))}`,
    '',
    body,
  ].join('\r\n'))
}

function sanitizeRequestHeaders(
  request: IncomingMessage,
  upstream: URL,
): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {
    host: upstream.host,
  }
  if (request.headers.origin !== undefined) headers.origin = upstream.origin
  if (request.headers['sec-fetch-site'] !== undefined) headers['sec-fetch-site'] = 'same-origin'
  const allowed: readonly string[] = [
    'accept', 'accept-encoding', 'accept-language', 'content-encoding', 'content-length', 'content-type',
    'if-match', 'if-modified-since', 'if-none-match', 'if-range', 'if-unmodified-since', 'range', 'user-agent',
  ]
  for (const name of allowed) {
    const value = request.headers[name]
    if (value !== undefined) headers[name] = value
  }
  // Forward DSH plugin namespace headers (x-dsh-*) so plugin-side custom
  // authentication/validation markers survive the gateway proxy. These
  // requests still pass the gateway's pairing authentication and CSRF
  // checks before reaching upstream, so opening this namespace does not
  // add cross-site risk (mirrors the dsh-web remote forwarding fix).
  // The x-dsh-mobile-* namespace is reserved for internal gateway markers
  // (CSRF, view, catalog, size-probe, admin, capabilities) and must not
  // leak upstream. DSH also owns x-dsh-auth-token for account credentials;
  // that header is never a plugin marker and remains excluded.
  for (const name of Object.keys(request.headers)) {
    const lower = name.toLowerCase()
    if (!lower.startsWith('x-dsh-') || lower.startsWith('x-dsh-mobile-') || lower === 'x-dsh-auth-token') continue
    const value = request.headers[name]
    if (value !== undefined) headers[name] = Array.isArray(value) ? value[0] : value
  }
  return headers
}

const BLOCKED_RESPONSE_HEADERS = new Set([
  'alt-svc', 'cache-control', 'connection', 'content-security-policy', 'content-security-policy-report-only',
  'cross-origin-embedder-policy', 'cross-origin-opener-policy', 'cross-origin-resource-policy', 'expires',
  'keep-alive', 'nel', 'permissions-policy', 'pragma', 'proxy-authenticate', 'referrer-policy',
  'report-to', 'reporting-endpoints', 'server', 'set-cookie', 'strict-transport-security', 'trailer',
  'transfer-encoding', 'upgrade', 'via', 'x-content-type-options', 'x-frame-options', 'x-powered-by',
])

function sanitizeResponseHeaders(headers: IncomingHttpHeaders, upstream: URL): OutgoingHttpHeaders {
  const clean: OutgoingHttpHeaders = {}
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase()
    if (value === undefined || BLOCKED_RESPONSE_HEADERS.has(lower) || lower.startsWith('access-control-')) continue
    if (lower === 'location' && typeof value === 'string') {
      try {
        const location = new URL(value, upstream)
        clean.location = location.origin === upstream.origin
          ? `${location.pathname}${location.search}${location.hash}`
          : value
      } catch {
        continue
      }
      continue
    }
    clean[lower] = value
  }
  return clean
}

function acceptsGzip(header: string | undefined): boolean {
  if (header === undefined) return false
  let wildcard: boolean | undefined
  for (const entry of header.split(',')) {
    const [rawName, ...parameters] = entry.split(';')
    const name = rawName?.trim().toLowerCase()
    if (name === undefined || name === '') continue
    let quality = 1
    for (const parameter of parameters) {
      const match = /^\s*q\s*=\s*(0(?:\.\d+)?|1(?:\.0+)?)\s*$/iu.exec(parameter)
      if (match !== null) quality = Number(match[1])
    }
    if (name === 'gzip') return quality > 0
    if (name === '*') wildcard = quality > 0
  }
  return wildcard ?? false
}

function isCompressibleContentType(value: string | string[] | undefined): boolean {
  const contentType = Array.isArray(value) ? value[0] : value
  if (contentType === undefined) return false
  const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return mediaType.startsWith('text/')
    || /^(?:application\/(?:javascript|json|xml|x-javascript)|image\/svg\+xml)$/u.test(mediaType)
}

/** Media types the client must receive frame by frame, without gzip blocking. */
const INCREMENTAL_MEDIA_TYPES = new Set(['text/event-stream'])

/** Bodies below this size cost more to gzip than they save on the wire. */
const MIN_COMPRESSIBLE_BYTES = 1024

function responseMediaType(value: string | string[] | undefined): string {
  const contentType = Array.isArray(value) ? value[0] : value
  return contentType?.split(';', 1)[0]?.trim().toLowerCase() ?? ''
}

/** Static asset paths keep their existing compression contract unchanged. */
function isStaticAssetPath(url: string | undefined): boolean {
  const pathname = url?.split('?', 1)[0] ?? ''
  return pathname.startsWith('/plugins/') || pathname.startsWith('/assets/')
}

function canCompressResponse(request: IncomingMessage, response: IncomingMessage): boolean {
  const compressibleRequest = request.method === 'GET' || request.method === 'HEAD'
  if (!compressibleRequest) return false
  if (response.statusCode !== 200) return false
  if (request.headers.range !== undefined) return false
  if (response.headers['content-range'] !== undefined) return false
  if (response.headers['content-encoding'] !== undefined) return false
  if (!isCompressibleContentType(response.headers['content-type'])) return false
  if (isStaticAssetPath(request.url)) return true
  // Outside static assets the response is a document or API payload: keep event
  // streams incremental and skip bodies that gzip cannot shrink.
  if (INCREMENTAL_MEDIA_TYPES.has(responseMediaType(response.headers['content-type']))) return false
  const declaredLength = Number(response.headers['content-length'])
  return Number.isFinite(declaredLength) && declaredLength >= MIN_COMPRESSIBLE_BYTES
}

function revisionedStaticCacheControl(
  request: IncomingMessage,
  statusCode: number | undefined,
): string | undefined {
  if (request.method !== 'GET' && request.method !== 'HEAD') return undefined
  // Delivered or successfully revalidated artifacts are immutable. Upstream DSH
  // revisions identify successful bundles; a failed fetch is not that artifact.
  // Stamping `max-age=31536000, immutable` onto a failure lets the WebView
  // cache the rejection for a year and keep failing until its cache is cleared.
  // Upstream DSH only marks successful responses immutable. Failures carry no
  // cache-control, so the gateway keeps `no-store` from setSecurityHeaders.
  if (statusCode !== 200 && statusCode !== 304) return undefined
  let target: URL
  try { target = new URL(request.url ?? '/', 'https://dsh-mobile.invalid') } catch { return undefined }
  const revision = target.searchParams.get('rev')
  const hasRevision = revision !== null && /^[a-z0-9_-]{4,128}$/iu.test(revision)
  const hashedAsset = /^\/assets\/.*-[a-z0-9_-]{8,}\.[a-z0-9]+$/iu.test(target.pathname)
  if (!(target.pathname.startsWith('/plugins/') && hasRevision)
    && !(target.pathname.startsWith('/assets/') && (hasRevision || hashedAsset))) return undefined
  return 'private, max-age=31536000, immutable'
}

function addVaryAcceptEncoding(headers: OutgoingHttpHeaders): void {
  const existing = headers.vary
  const rawValues: string[] = Array.isArray(existing)
    ? existing.map(value => String(value))
    : existing === undefined ? [] : [String(existing)]
  const values = rawValues.flatMap(value => value.split(',').map(part => part.trim()).filter(Boolean))
  if (!values.some(value => value.toLowerCase() === 'accept-encoding')) values.push('Accept-Encoding')
  headers.vary = values.join(', ')
}

function mapError(error: unknown): HttpError {
  if (error instanceof HttpError) return error
  if (error instanceof AccessError) return new HttpError(error.status, error.code)
  if (error instanceof MobileExtensionError) return new HttpError(error.status, error.code)
  return new HttpError(500, 'internal_error')
}

function requestAbortedError(): Error {
  const error = new Error('request aborted')
  error.name = 'AbortError'
  return error
}

function isTransientUpstreamError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as NodeJS.ErrnoException).code
  return typeof code === 'string' && TRANSIENT_UPSTREAM_ERROR_CODES.has(code)
}

function upstreamTimeoutError(): NodeJS.ErrnoException {
  const error = new Error('upstream timeout') as NodeJS.ErrnoException
  error.code = 'ETIMEDOUT'
  return error
}

function waitForAbortableDelay(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(requestAbortedError())
  return new Promise((resolve, reject) => {
    const aborted = (): void => {
      clearTimeout(timer)
      reject(requestAbortedError())
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', aborted)
      resolve()
    }, delayMs)
    signal.addEventListener('abort', aborted, { once: true })
  })
}

function waitForRequestTask<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(requestAbortedError())
  return new Promise((resolve, reject) => {
    const aborted = (): void => {
      reject(requestAbortedError())
    }
    signal.addEventListener('abort', aborted, { once: true })
    void task.then(
      value => {
        signal.removeEventListener('abort', aborted)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', aborted)
        reject(error)
      },
    )
  })
}

function discoveryDeviceName(): string {
  const value = hostname().trim().replaceAll(/[\u0000-\u001f\u007f]/gu, '')
  return (value === '' ? 'DeepSeek Harness' : value).slice(0, 63)
}

function discoveryMdnsHost(instanceId: string): string {
  const label = hostname().toLowerCase().replaceAll(/[^a-z0-9-]/gu, '-').replaceAll(/^-+|-+$/gu, '').slice(0, 40)
  return `${label === '' ? 'dsh' : label}-${instanceId.slice(0, 8)}.local`
}

function discoveryBroadcastTargets(cidrs: readonly ParsedCidr[]): readonly string[] {
  const targets = new Set<string>(['255.255.255.255'])
  for (const cidr of cidrs) {
    if (cidr.bits !== 32 || cidr.prefix >= 32) continue
    const hostBits = BigInt(32 - cidr.prefix)
    const broadcast = cidr.network | ((1n << hostBits) - 1n)
    targets.add([24n, 16n, 8n, 0n].map(shift => Number((broadcast >> shift) & 0xffn)).join('.'))
  }
  return [...targets]
}

/** Keep Node's upgrade-owned socket safe after the HTTP parser removes its listener. */
function guardUpgradeSocket(socket: Socket): void {
  socket.on('error', () => {
    if (!socket.destroyed) socket.destroy()
  })
}

function discoveryFailure(error: unknown): { readonly code: string; readonly message: string } {
  const code = error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string'
    ? (error as NodeJS.ErrnoException).code!
    : 'unknown'
  return Object.freeze({ code, message: error instanceof Error ? error.message : String(error) })
}

function extensionTarget(pathname: string):
  | { readonly kind: 'manifest' }
  | { readonly kind: 'events' }
  | { readonly kind: 'script' | 'style' | 'asset'; readonly id: string; readonly path?: string }
  | { readonly kind: 'action'; readonly id: string; readonly action: string }
  | { readonly kind: 'route'; readonly id: string; readonly path: string }
  | undefined {
  const prefix = `${AUTH_PREFIX}/extensions`
  if (pathname === prefix || pathname === `${prefix}/` || pathname === `${prefix}/manifest`) return { kind: 'manifest' }
  if (pathname === `${prefix}/events`) return { kind: 'events' }
  if (!pathname.startsWith(`${prefix}/`)) return undefined
  const parts = pathname.slice(prefix.length + 1).split('/')
  const id = parts.shift()
  if (id === undefined || !/^[a-z][a-z0-9-]{0,63}$/u.test(id)) return undefined
  const leaf = parts.shift()
  if (leaf === 'mobile.js' && parts.length === 0) return { kind: 'script', id }
  if (leaf === 'mobile.css' && parts.length === 0) return { kind: 'style', id }
  if (leaf === 'assets' && parts.length > 0) return { kind: 'asset', id, path: parts.join('/') }
  if (leaf === 'actions' && parts.length === 1 && /^[a-z][a-z0-9-]{0,63}$/u.test(parts[0]!)) return { kind: 'action', id, action: parts[0]! }
  if (leaf === 'routes') return { kind: 'route', id, path: `/${parts.join('/')}`.replace(/\/{2,}/gu, '/') }
  return undefined
}

const EXTENSION_GENERATION_HEADER = 'x-dsh-mobile-extension-generation'

function extensionGeneration(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  if (!/^[a-f\d]{64}$/u.test(value)) throw new HttpError(400, 'invalid_extension_generation')
  return value
}

function mobileBootBatchKey(pathname: string): string | undefined {
  const match = new RegExp(`^${MOBILE_BOOT_BATCH_PREFIX.replaceAll('/', '\\/')}([a-f\\d]{64})\\.js$`, 'u').exec(pathname)
  return match?.[1]
}

function assertBoundedContentLength(request: IncomingMessage, maximum: number): void {
  const declared = request.headers['content-length']
  if (declared !== undefined && (!/^\d+$/u.test(declared) || Number(declared) > maximum)) {
    throw new HttpError(413, 'payload_too_large')
  }
}

async function readBoundedBody(request: IncomingMessage, maximum: number): Promise<Buffer> {
  assertBoundedContentLength(request, maximum)
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > maximum) throw new HttpError(413, 'payload_too_large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

function extensionRequestHeaders(headers: IncomingHttpHeaders): Readonly<Record<string, string>> {
  const allowed = new Set(['accept', 'content-type', 'content-length', 'content-range', 'range', 'if-none-match', 'if-modified-since'])
  const output: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (!allowed.has(name) || typeof value !== 'string') continue
    output[name] = value
  }
  return Object.freeze(output)
}

function extensionContentType(path: string): string {
  const type = {
    '.css': 'text/css; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
    '.gif': 'image/gif',
    '.html': 'text/html; charset=utf-8',
    '.jpeg': 'image/jpeg',
    '.jpg': 'image/jpeg',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.webp': 'image/webp',
  }[extname(path).toLowerCase()]
  return type ?? 'application/octet-stream'
}

/**
 * What a refused bind most likely means, in terms the reader can act on.
 *
 * A bind failure is something the person can act on, but the errno names neither the
 * address nor the setting that moves it. Returns `undefined` for a code this cannot
 * explain, so the caller rethrows the original failure unchanged.
 *
 * `EACCES` is not the same advice as on a privileged port: the LAN gateway listens on
 * 3443, already above 1023, so telling the reader to choose a higher port named
 * something already true. On Windows a high port needs no privileges at all — Hyper-V,
 * WSL and Docker reserve ranges for their own NAT — so the message names the command
 * that lists those ranges instead.
 */
export function bindFailureHint(
  code: string | undefined,
  address: string,
  platform: string = process.platform,
): string | undefined {
  if (code === 'EADDRINUSE') {
    // Naming the command keeps the reader from having to know it: this is the port a
    // second DSH, or one that did not exit, is most likely holding. The trailing space
    // keeps findstr from matching `:34430` when the port is 3443. `lsof` may be absent
    // on a minimal Linux host, so `ss` is offered too.
    const port = address.slice(address.lastIndexOf(':') + 1)
    const finder = platform === 'win32'
      ? `netstat -ano | findstr ":${port} "`
      : `lsof -nP -iTCP:${port} -sTCP:LISTEN (or ss -ltnp 'sport = :${port}')`
    return `Another process is already listening on ${address}. `
      + 'This is usually a second DSH instance, or a previous one that did not exit. '
      + `Find it with \`${finder}\` and stop it. If it has to keep running, move local network `
      + 'access to another interface in the Mobile panel (Change network), because the gateway '
      + 'port itself is fixed.'
  }
  if (code === 'EADDRNOTAVAIL') {
    // The address cannot be bound on this machine. The usual cause is that the interface that owned it
    // changed, but the errno does not distinguish that from: an interface that is down, IPv6 being disabled,
    // the address still being tentative during duplicate-address detection, or an address the person typed
    // that was never assigned here. 100.64.0.0/10 is worth naming because it is RFC 6598 shared space --
    // Tailscale, but also carrier CGNAT and other overlays -- and it is the range that most often appears and
    // then disappears. Nothing is listening and no range is reserved, so neither the port finder nor the
    // reserved-range advice applies.
    return `The address ${address} is not available on this machine, so nothing could listen on it. `
      + 'The network interface may have changed: a VPN disconnected, Wi-Fi moved to another network, '
      + 'or the address was renewed -- or the interface is down, IPv6 is disabled, or the address was '
      + 'never assigned here. Check the interface, then pick the network again in the Mobile panel '
      + '(Change network).'
  }
  // macOS reports EPERM for a privileged port where Linux reports EACCES; both mean the
  // same thing to the reader.
  if (code === 'EACCES' || code === 'EPERM') {
    // The gateway's port is fixed at 3443, already above 1023, so a threshold was never
    // the answer. On Windows a high port needs no privileges at all.
    const remedy = 'The gateway port itself is fixed, so move local network access to another '
      + 'interface in the Mobile panel (Change network).'
    if (platform === 'win32') {
      return `The system refused this bind on ${address}. Windows may have reserved that range `
        + 'of ports for Hyper-V, WSL, Docker or a service it reinstalled, and a bind inside one '
        + 'is refused like this. List the ranges with '
        + '`netsh interface ipv4 show excludedportrange protocol=tcp`; a range it does not list '
        + 'can still be reserved, and a security product can refuse the bind as well. '
        + remedy
    }
    if (platform === 'darwin') {
      // No reserved-range concept exists here, and the Linux sysctl named below is absent,
      // so pointing a Mac reader at either would send them to a command that errors out.
      return `The system refused this bind on ${address}. macOS has no reserved-range setting: `
        + 'a port below 1024 needs root and nothing else refuses a high port this way. Run with '
        + `the permission the port needs, or move local network access to another interface in `
        + 'the Mobile panel (Change network).'
    }
    return `The system refused this bind on ${address}. A port below the `
      + '`net.ipv4.ip_unprivileged_port_start` threshold needs privileges, and raising that '
      + 'threshold makes a high port need them too — read it with '
      + '`sysctl net.ipv4.ip_unprivileged_port_start`. A security policy can refuse the bind as '
      + 'well, and under WSL the Windows host holds the reserved ranges: list those with '
      + '`netsh interface ipv4 show excludedportrange protocol=tcp`. '
      + remedy
  }
  return undefined
}

/** Explain a start failure only when the listen call itself failed, never a certificate read. */
export function startFailureHint(error: unknown, address: string): string | undefined {
  if (!(error instanceof Error)) return undefined
  const failure = error as NodeJS.ErrnoException
  return failure.syscall === 'listen' ? bindFailureHint(failure.code, address) : undefined
}

/**
 * Attach a readable explanation to the failure that caused it.
 *
 * The failure itself is reused rather than wrapped. Cordis's logger expands `cause` and
 * logs it before the error that carries it, so a wrapper built with `{ cause }` reached
 * the logger twice — once as the native `listen EACCES` failure, once as the wrapper —
 * and since their messages differ the duplicate filter treated them as unrelated: one
 * refused bind opened two Sentry issues, with 54 and 35 events. Reusing the failure means
 * there is no `cause` to expand, and it also keeps the stack pointing at the call that
 * failed instead of at this function.
 *
 * Adding a `cause` back to this object would restore the duplicate.
 *
 * `code` is only written when there is one: reusing the failure means an absent code
 * would otherwise erase the one it already carries, and callers read it to tell a taken
 * port from an unreachable address.
 */
export function explainBindFailure(failure: unknown, message: string, code?: string): Error {
  const error = failure instanceof Error ? failure : new Error(String(failure))
  if (code !== undefined) Object.assign(error, { code })
  error.message = message
  return error
}

/** Authenticated TLS edge in front of the ordinary loopback-only DSH Web server. */
export class MobileAccessGateway {
  readonly access: AccessController
  private readonly listenerTlsEnabled: boolean
  private readonly tlsEnabled: boolean
  private policy: RequestTrustPolicy | undefined
  private server: GatewayServer | undefined
  private discoverySocket: DatagramSocket | undefined
  private discoveryTimer: NodeJS.Timeout | undefined
  /**
   * Why broadcast discovery is unavailable, if it is. Windows keeps separate TCP and
   * UDP port-exclusion tables, so the port the OS handed the TCP listener can be
   * refused for UDP. That degradation is survivable but must stay observable: without
   * it, "the phone cannot find this computer" has no diagnosable cause on the host.
   */
  private discoveryError: { readonly code: string; readonly message: string } | undefined
  private mdnsError: { readonly code: string; readonly message: string } | undefined
  /** Names of the bundled mobile assets that could not be read, if any. */
  private mobileAssetError: string | undefined
  private lastModuleExclusionError: string | undefined
  private bonjour: Bonjour | undefined
  private pairingCaCertificate: string | undefined
  private listenerPort: number | undefined
  private readonly connectedSockets = new Set<Socket>()
  private readonly activeRequests = new Map<number, ActiveRequest>()
  private readonly activeWebSockets = new Map<number, ActiveWebSocket>()
  private readonly mobileBootBatches = new Map<string, StoredMobileBootBatch>()
  private readonly mobileDocumentViews = new Map<string, MobileDocumentView>()
  private readonly mobileGraphTasks = new Set<Promise<unknown>>()
  private readonly workspaceDirectoryTasks = new Set<Promise<PromiseSettledResult<void>>>()
  /** Cached upstream bundle byte sizes, keyed by revision and resource URL. */
  private readonly bootEntrySizeCache = new Map<string, BootEntrySizeCacheEntry>()
  /** Revision whose assembled batches and size measurements are cached. */
  private mobileBootRevision: string | undefined
  /** Last stat signature and content digest per legacy custom asset. */
  private readonly legacyCustomFileDigests = new Map<string, { signature: string; digest: string }>()
  private readonly extensionEventListeners = new Set<(revision: number) => void>()
  private extensionEventRevision = 0
  private readonly taskEventListeners = new Set<(payload: string) => void>()
  private readonly taskProgressListeners = new Set<(payload: string) => void>()
  private latestTaskProgress: TaskProgressSnapshot | undefined
  /**
   * Live source for a reader of task progress. The tracker owns the retention
   * rule, so a read must ask it instead of replaying a cached snapshot that may
   * already be past the retention window.
   */
  private taskProgressSource: (() => TaskProgressSnapshot) | undefined
  private readonly deviceEventListeners = new Map<string, Set<(payload: string) => void>>()
  private readonly pendingDeviceRevocations = new Set<string>()
  private extensionChangeTimer: NodeJS.Timeout | undefined
  private extensionChangeTask: Promise<void> | undefined
  private legacyCustomDigest = ''
  private upstreamCookie: string | undefined
  private upstreamCookieExpiresAt = 0
  private upstreamCookieTask: Promise<string> | undefined
  #catalogCache: CatalogCache<{ cookieHeader: string | undefined }> | undefined
  #upstreamIdentityRevision = 0
  readonly #catalogFills = new Set<ClientRequest>()

  /** The catalog SWR cache, or undefined when `catalogCache` is disabled. */
  private get catalogCache(): CatalogCache<{ cookieHeader: string | undefined }> | undefined {
    if (!this.config.catalogCache) return undefined
    this.#catalogCache ??= new CatalogCache<{ cookieHeader: string | undefined }>({
      fetchFill: input => this.catalogFill(input),
      clock: () => performance.now(),
    })
    return this.#catalogCache
  }
  private upstreamAuthRequest: ClientRequest | undefined
  private nextOperationId = 1
  private closing = false
  private started = false
  private closeTask: Promise<void> | undefined
  private readonly removeSessionListener: () => void
  private readonly removePushDeviceListener: () => void
  private detachPushOrigin: (() => void) | undefined
  private readonly pushDeviceRevocations = new Set<Promise<void>>()
  private readonly pushTestsInFlight = new Set<string>()
  private readonly apnsTestsInFlight = new Set<string>()
  private readonly pushOwnerLanes = new Map<string, PushOwnerLane>()
  private readonly webPushWrites = new Set<Promise<unknown>>()
  private readonly removeExtensionContentListener: () => void
  private readonly renewFailureLimiter: BoundedRateLimiter
  private readonly renewDeviceLimiter: BoundedRateLimiter
  private readonly renewInFlight = new Set<string>()
  private readonly probeFailureLimiter: BoundedRateLimiter
  private readonly probeDeviceLimiter: BoundedRateLimiter
  private readonly probeInFlight = new Set<string>()
  private readonly clientModulePreferences: ClientModulePreferenceStore
  private readonly clientModuleSizeCache = new Map<string, { at: number; bytes: number; gzipBytes: number }>()
  private readonly clientModuleDescriptionCache = new Map<string, { at: number; description: string }>()
  private clientModuleMetadataRevision: string | undefined
  private clientModuleMeasurementActive = false
  private readonly clientModuleOperations = new Set<AbortController>()
  private readonly clientModuleTasks = new Set<Promise<ClientModulePreferenceView>>()
  private readonly clientModuleRevocations = new Set<Promise<void>>()
  private readonly authFailures: AuthFailureRecorder
  private readonly httpFailures: HttpFailureRecorder
  private readonly apiLatency: ApiLatencyRecorder
  private readonly upstreamAuthDiagnostics: UpstreamAuthRecorder

  constructor(
    readonly config: ResolvedGatewayConfig,
    store: DeviceStore,
    private readonly extensions?: MobileAccessService,
    private readonly upstreamAuthenticatedUrl?: string | (() => string | undefined),
    private readonly extraWebSocketPaths?: { has(pathname: string): boolean },
    private readonly blockedUpgradeLog?: BlockedUpgradePathLog,
    private readonly onDiscoveryDegraded?: (source: 'broadcast' | 'mdns', code: string) => void,
    clientModulePreferences?: ClientModulePreferenceStore,
    authFailureLog?: (entry: AuthFailureEntry) => void,
    httpFailureLog?: (entry: HttpFailureEntry) => void,
    upstreamAuthLog?: (entry: UpstreamAuthEntry) => void,
    apiLatencyLog?: (entry: ApiLatencyEntry) => void,
    private readonly pushGateway?: PushGatewayService,
    private readonly resolveIrohRelayUrls?: () => readonly string[],
    private readonly resolveIrohRelayPolicy?: () => string,
  ) {
    this.authFailures = new AuthFailureRecorder(authFailureLog)
    this.httpFailures = new HttpFailureRecorder(httpFailureLog)
    this.apiLatency = new ApiLatencyRecorder(apiLatencyLog)
    this.upstreamAuthDiagnostics = new UpstreamAuthRecorder(upstreamAuthLog)
    this.clientModulePreferences = clientModulePreferences ?? new ClientModulePreferenceStore(
      join(dirname(config.stateFile), `${basename(config.stateFile)}.client-modules.json`), config.excludedClientModules,
    )
    this.listenerTlsEnabled = config.tls.mode === 'provided'
    this.tlsEnabled = config.publicTls
    this.access = new AccessController(store, {
      pairingInstanceId: config.instanceId,
      ...(config.legacyInstanceId === undefined ? {} : { legacyInstanceId: config.legacyInstanceId }),
      pairingTtlMs: config.pairingTtlMs,
      deviceTtlMs: config.deviceTtlMs,
      sessionTtlMs: config.sessionTtlMs,
      maxDevices: config.maxDevices,
      maxSessions: config.maxSessions,
      rateLimitWindowMs: config.rateLimitWindowMs,
      maxPairingAttempts: config.maxPairingAttempts,
      maxRateLimitKeys: config.maxRateLimitKeys,
    })
    const renewLimit = Math.min(100, config.maxPairingAttempts * 4)
    const probeLimit = Math.min(1_000, config.maxDevices * 4)
    this.renewFailureLimiter = new BoundedRateLimiter(renewLimit, config.rateLimitWindowMs, config.maxRateLimitKeys)
    this.renewDeviceLimiter = new BoundedRateLimiter(renewLimit, config.rateLimitWindowMs, config.maxDevices)
    this.probeFailureLimiter = new BoundedRateLimiter(probeLimit, config.rateLimitWindowMs, config.maxRateLimitKeys)
    this.probeDeviceLimiter = new BoundedRateLimiter(probeLimit, config.rateLimitWindowMs, config.maxDevices)
    this.removePushDeviceListener = this.access.onDevicesRemoved(ids => {
      const pushGateway = this.pushGateway
      const invalidate = pushGateway?.invalidateDevices
      if (invalidate === undefined) return
      // A class-based service implementation needs its receiver to purge the device's references.
      const mutation = Promise.resolve().then(() => invalidate.call(pushGateway, config.stateFile, ids))
        .catch(() => { process.emitWarning('Unable to remove revoked device notification state', { code: 'DSH_MOBILE_PUSH_REVOKE_FAILED' }) })
      this.pushDeviceRevocations.add(mutation)
      void mutation.finally(() => this.pushDeviceRevocations.delete(mutation))
    })
    this.removeSessionListener = this.access.onSessionEnded((authorization, reason) => {
      for (const view of this.mobileDocumentViews.values()) {
        if (view.sessionKey === authorization.sessionKey) this.removeMobileDocumentView(view)
      }
      if (reason === 'revoked') {
        const cleanup = this.clientModulePreferences.removeDevice(authorization.deviceId)
          .catch(() => { process.emitWarning('Unable to remove revoked device client preferences', { code: 'DSH_MOBILE_PREFERENCE_CLEANUP_FAILED' }) })
        this.clientModuleRevocations.add(cleanup)
        void cleanup.finally(() => this.clientModuleRevocations.delete(cleanup))
        if (!this.pendingDeviceRevocations.has(authorization.deviceId)) {
          this.pendingDeviceRevocations.add(authorization.deviceId)
          this.broadcastDeviceRevoked(authorization.deviceId)
        }
        // Let the final SSE frame enter the socket before revocation closes
        // the session-owned stream and WebSockets.
        setImmediate(() => {
          this.abortSessionResources(authorization.sessionKey)
          this.pendingDeviceRevocations.delete(authorization.deviceId)
        })
      } else {
        this.abortSessionResources(authorization.sessionKey)
      }
    })
    this.removeExtensionContentListener = this.extensions?.onContentChanged(() => {
      this.broadcastExtensionChange()
    }) ?? (() => undefined)
  }

  /** Initialize durable state, validate TLS, and bind the externally reachable listener. */
  async start(): Promise<void> {
    if (this.started || this.server !== undefined) throw new Error('mobile-access gateway cannot be started twice')
    this.started = true
    await this.access.initialize()
    try {
      await this.clientModulePreferences.initialize()
      if (this.config.pairingCaFile !== undefined) {
        const certificate = new X509Certificate(await readFile(this.config.pairingCaFile))
        const fingerprint = certificate.fingerprint256.replaceAll(':', '').toLowerCase()
        if (!certificate.ca || certificate.subject !== certificate.issuer
          || !certificate.verify(certificate.publicKey) || fingerprint !== this.config.instanceId) {
          throw new Error('pairingCaFile must be the self-signed CA identified by instanceId')
        }
        this.pairingCaCertificate = certificate.raw.toString('base64')
      }
      // Both mobile assets are injected into the served index, so a missing one would
      // otherwise surface only as a 503 subresource: the page still renders and the
      // compatibility bundle silently never applies. Record it instead of failing, so an
      // enhancement cannot take the whole listener down, and expose it for diagnosis.
      const missingAssets: string[] = []
      for (const [label, file] of [
        ['compatibility', this.config.mobileCompatibilityFile],
        ['layout', this.config.mobileLayoutFile],
      ] as const) {
        if (!(await lstat(file).catch(() => undefined))?.isFile()) missingAssets.push(label)
      }
      this.mobileAssetError = missingAssets.length === 0 ? undefined : `mobile_assets_missing_${missingAssets.join('_')}`
      const handler = (request: IncomingMessage, response: ServerResponse): void => {
        void this.handleExternalRequest(request, response).catch((error: unknown) => {
          const mapped = mapError(error)
          if (response.headersSent) response.destroy()
          else sendFailure(response, mapped.status, mapped.code, this.tlsEnabled)
        })
      }
      const server = this.listenerTlsEnabled
        ? createHttpsServer(await tlsOptions(this.config), handler)
        : createHttpServer({ maxHeaderSize: MAX_HEADER_BYTES }, handler)
      this.server = server
      server.maxHeadersCount = 64
      server.maxConnections = this.config.maxConnections
      server.requestTimeout = this.config.requestReceiveTimeoutMs
      // Node expects the header budget not to exceed the whole-request deadline.
      server.headersTimeout = Math.min(10_000, server.requestTimeout)
      server.keepAliveTimeout = 5_000
      server.on('connection', (socket: Socket) => {
        if (this.connectedSockets.size >= this.config.maxConnections) {
          socket.destroy()
          return
        }
        this.connectedSockets.add(socket)
        socket.on('error', () => { socket.destroy() })
        socket.once('close', () => { this.connectedSockets.delete(socket) })
      })
      server.on('connect', (_request, socket) => { socket.destroy() })
      server.on('upgrade', (request, socket, head) => {
        const client = socket as Socket
        // Node removes its normal connection error listener when it hands this
        // socket to the upgrade event. Install ours before any sync validation
        // or await so a stale TLS/WebSocket connection cannot terminate DSH.
        guardUpgradeSocket(client)
        void this.handleUpgrade(request, client, head).catch((error: unknown) => {
          const mapped = mapError(error)
          rejectUpgrade(client, mapped.status, mapped.code)
        })
      })
      server.on('clientError', (error, socket) => {
        const nodeCode = 'code' in error && typeof error.code === 'string' ? error.code : undefined
        const failure = this.httpFailures.recordClientError(nodeCode)
        if (failure.kind === 'transport' || !socket.writable) {
          socket.destroy()
          return
        }
        rejectUpgrade(socket as Socket, failure.status, failure.code)
      })
      await new Promise<void>((resolve, reject) => {
        const failed = (error: Error): void => { reject(error) }
        server.once('error', failed)
        server.listen(this.config.listenPort, this.config.listenHost, () => {
          server.off('error', failed)
          resolve()
        })
      })
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('gateway listener has no TCP address')
      this.listenerPort = address.port
      this.policy = new RequestTrustPolicy(
        this.config.authorities,
        address.port,
        this.config.allowedCidrs,
        this.tlsEnabled,
      )
      if (this.pushGateway?.attachOrigin !== undefined) {
        try {
          this.detachPushOrigin = this.pushGateway.attachOrigin({
            scopeId: this.config.stateFile,
            origin: this.address().origin,
            authorizedDevices: () => this.access.authorizedDevices(),
          })
        } catch {
          process.emitWarning('Mobile push origin attachment failed; Mobile access remains available', { code: 'DSH_MOBILE_PUSH_ORIGIN_ATTACH_FAILED' })
        }
      }
      if (this.config.discovery) await this.startDiscovery(address.port)
      await this.pollLegacyCustomChanges()
      this.extensionChangeTimer = setInterval(() => {
        void this.pollLegacyCustomChanges()
        this.trimMobileBootBatchCache()
      }, EXTENSION_CHANGE_POLL_MS)
      this.extensionChangeTimer.unref()
    } catch (error) {
      await this.closeFailedStart()
      const code = error instanceof Error && 'code' in error
        ? (error as NodeJS.ErrnoException).code
        : undefined
      const address = `${this.config.listenHost}:${String(this.config.listenPort)}`
      // The code has to survive the explanation: callers read it to tell a taken port
      // from an unreachable address, and it is what makes their own error codes
      // specific rather than generic.
      // Only a failed listen is a bind failure. A permission error while reading the
      // certificate or key (`open`) must not be explained as a port problem.
      const hint = startFailureHint(error, address)
      if (hint !== undefined) throw explainBindFailure(error, hint, code)
      throw error
    }
  }

  /** Install a newly signed provided leaf for future TLS handshakes without dropping sessions. */
  async refreshProvidedTls(): Promise<void> {
    if (!this.listenerTlsEnabled || this.config.tls.mode !== 'provided') {
      throw new Error('gateway does not terminate provided TLS')
    }
    const server = this.server
    if (server === undefined || !this.started || this.closing) throw new Error('gateway is not running')
    const options = await tlsOptions(this.config)
    if (this.server !== server || this.closing) throw new Error('gateway is not running');
    (server as HttpsServer).setSecureContext(options)
  }

  private async startDiscovery(port: number): Promise<void> {
    const socket = createSocket('udp4')
    this.discoverySocket = socket
    const announcement = this.discoveryAnnouncement(port)
    let binding = true
    socket.on('error', error => {
      if (!binding) this.recordBroadcastFailure(error, true)
    })
    const sendAnnouncement = (targetPort: number, address: string): void => {
      if (this.closing || this.discoveryError !== undefined) return
      try {
        socket.send(announcement, targetPort, address, error => {
          if (error !== null) this.recordBroadcastFailure(error, true)
        })
      } catch (error) {
        this.recordBroadcastFailure(error, true)
      }
    }
    socket.on('message', (message, remote) => {
      if (this.closing || this.discoveryError !== undefined || !message.equals(DISCOVERY_QUERY)
        || !addressAllowed(remote.address, this.config.allowedCidrs)) return
      sendAnnouncement(remote.port, remote.address)
    })
    // The UDP socket is IPv4-only; only a literal IPv4 loopback address is bindable, never ::1.
    const bindHost = isIP(this.config.listenHost) === 4 && isLoopbackAddress(this.config.listenHost) ? this.config.listenHost : '0.0.0.0'
    // Windows keeps separate TCP and UDP port-exclusion tables, so the port the OS handed
    // the TCP listener can be unavailable for UDP; another process may also already hold
    // it. Broadcast discovery is a convenience, so a failed bind must not take the whole
    // gateway down — the mDNS publication below still advertises this origin.
    const bound = await new Promise<boolean>(resolve => {
      const onBindError = (error: NodeJS.ErrnoException): void => {
        socket.off('error', onBindError)
        this.recordBroadcastFailure(error, false)
        resolve(false)
      }
      socket.once('error', onBindError)
      try {
        socket.bind(port, bindHost, () => {
          socket.off('error', onBindError)
          binding = false
          try {
            socket.setBroadcast(true)
            resolve(true)
          } catch (error) {
            this.recordBroadcastFailure(error, true)
            resolve(false)
          }
        })
      } catch (error) {
        onBindError(error as NodeJS.ErrnoException)
      }
    })
    if (bound && this.discoveryError === undefined) {
      const announce = (): void => {
        for (const target of discoveryBroadcastTargets(this.config.allowedCidrs)) {
          sendAnnouncement(port, target)
        }
      }
      announce()
      if (this.discoveryError === undefined) {
        this.discoveryTimer = setInterval(announce, DISCOVERY_INTERVAL_MS)
        this.discoveryTimer.unref()
      }
    } else {
      this.discoverySocket = undefined
      // A socket whose bind failed was never running, so close() throws synchronously.
      try { socket.close() } catch { /* the socket never started */ }
    }

    const deviceName = discoveryDeviceName()
    const onMdnsError = (error: unknown): void => { this.recordMdnsFailure(error) }
    const bonjour = new Bonjour({ disableIPv6: true }, onMdnsError)
    this.bonjour = bonjour
    // bonjour-service 1.4.4 does not forward multicast-dns EventEmitter errors
    // through errorCallback. Keep a listener on its underlying emitter for its lifetime.
    const mdns = (bonjour as unknown as { server: { mdns: { on(event: 'error', listener: (error: Error) => void): void } } }).server.mdns
    mdns.on('error', onMdnsError)
    bonjour.publish({
      name: `${deviceName} (${this.config.instanceId.slice(0, 8)})`,
      type: MDNS_SERVICE_TYPE,
      protocol: 'tcp',
      port,
      host: discoveryMdnsHost(this.config.instanceId),
      disableIPv6: true,
      txt: {
        deviceName,
        origin: this.address().origin,
        instanceId: this.config.instanceId,
        protocol: String(DISCOVERY_PROTOCOL),
      },
    })
  }

  private reportDiscoveryDegraded(source: 'broadcast' | 'mdns', code: string): void {
    try {
      this.onDiscoveryDegraded?.(source, code)
    } catch (error) {
      process.emitWarning(`DSH Mobile could not log ${source} discovery error: ${String(error)}`, {
        code: 'DSH_MOBILE_DISCOVERY_LOG_FAILED',
      })
    }
  }

  private recordBroadcastFailure(error: unknown, notify: boolean): void {
    if (this.closing || this.discoveryError !== undefined) return
    this.discoveryError = discoveryFailure(error)
    if (this.discoveryTimer !== undefined) clearInterval(this.discoveryTimer)
    this.discoveryTimer = undefined
    if (notify) this.reportDiscoveryDegraded('broadcast', this.discoveryError.code)
  }

  private recordMdnsFailure(error: unknown): void {
    if (this.closing || this.mdnsError !== undefined) return
    this.mdnsError = discoveryFailure(error)
    this.reportDiscoveryDegraded('mdns', this.mdnsError.code)
  }

  private discoveryAnnouncement(port: number): Buffer {
    return Buffer.from(JSON.stringify({
      deviceName: discoveryDeviceName(),
      origin: this.address().origin,
      port,
      protocol: DISCOVERY_PROTOCOL,
      instanceId: this.config.instanceId,
    }), 'utf8')
  }

  private async closeFailedStart(): Promise<void> {
    const detachPushOrigin = this.detachPushOrigin
    this.detachPushOrigin = undefined
    detachPushOrigin?.()
    this.removePushDeviceListener()
    if (this.extensionChangeTimer !== undefined) clearInterval(this.extensionChangeTimer)
    this.extensionChangeTimer = undefined
    this.removeExtensionContentListener()
    if (this.discoveryTimer !== undefined) clearInterval(this.discoveryTimer)
    this.discoveryTimer = undefined
    await this.closeBonjour()
    this.discoverySocket?.close()
    this.discoverySocket = undefined
    for (const socket of this.connectedSockets) socket.destroy()
    const server = this.server
    this.server = undefined
    if (server?.listening === true) {
      await new Promise<void>(resolve => { server.close(() => resolve()) })
    }
    await this.access.close()
  }

  private async closeBonjour(): Promise<void> {
    const bonjour = this.bonjour
    this.bonjour = undefined
    if (bonjour === undefined) return
    await new Promise<void>(resolve => {
      bonjour.unpublishAll(() => { bonjour.destroy(() => resolve()) })
    })
  }

  private declaredAdditionalOrigins(): ReadonlySet<string> {
    const port = this.listenerPort
    if (port === undefined) return new Set()
    const extras = this.config.additionalAuthorities
    if (extras.length === 0) return new Set()
    const scheme = this.tlsEnabled ? 'https' : 'http'
    return new Set(extras.map(spec => new URL(`${scheme}://${resolveAuthority(spec, port)}`).origin.toLowerCase()))
  }

  /**
   * The loopback origin this gateway additionally accepts, when the administrator enabled
   * a local tunnel. It must be one of the declared extra authorities, not merely a loopback
   * origin that happens to be in the policy: a gateway that only listens on 127.0.0.1 has a
   * loopback origin without any tunnel, and advertising it as one would be misleading.
   */
  loopbackOrigin(): string | undefined {
    if (this.policy === undefined) return undefined
    const declared = this.declaredAdditionalOrigins()
    if (declared.size === 0) return undefined
    for (const origin of this.policy.origins) {
      if (!declared.has(origin.toLowerCase())) continue
      const url = new URL(origin)
      if (!isLoopbackAddress(url.hostname.replace(/^\[|\]$/gu, ''))) continue
      return origin
    }
    return undefined
  }

  /**
   * Private routed aliases explicitly declared for this listener (for example an
   * EasyTier subnet-proxy address). These are accepted HTTPS origins in the trust
   * policy, but are not loopback tunnel origins and never advertise discovery.
   */
  routedOrigins(): string[] {
    if (this.policy === undefined) return []
    const declared = this.declaredAdditionalOrigins()
    if (declared.size === 0) return []
    const origins: string[] = []
    for (const origin of this.policy.origins) {
      if (!declared.has(origin.toLowerCase())) continue
      const url = new URL(origin)
      if (isLoopbackAddress(url.hostname.replace(/^\[|\]$/gu, ''))) continue
      origins.push(origin)
    }
    return origins
  }

  /** Actual bound address, available after start and safe for loopback status output. */
  address(): { host: string; port: number; origin: string } {
    if (this.listenerPort === undefined || this.policy === undefined) throw new Error('gateway is not listening')
    const origin = this.policy.origins.values().next().value as string | undefined
    if (origin === undefined) throw new Error('gateway has no public authority')
    return Object.freeze({ host: this.config.listenHost, port: this.listenerPort, origin })
  }

  /**
   * Report which discovery channels this gateway actually owns.
   *
   * Broadcast discovery degrades on its own when its UDP port cannot be bound, so
   * callers need to tell "discovery is off" from "discovery was never attempted".
   * mDNS is published independently and is unaffected by that failure.
   */
  discoveryStatus(): {
    readonly broadcast: boolean
    readonly mdns: boolean
    readonly errorCode?: string
    readonly mdnsErrorCode?: string
    readonly mobileAssetsErrorCode?: string
  } {
    return Object.freeze({
      broadcast: this.discoverySocket !== undefined && this.discoveryTimer !== undefined,
      mdns: this.bonjour !== undefined && this.mdnsError === undefined,
      ...(this.discoveryError === undefined ? {} : { errorCode: `discovery_broadcast_${this.discoveryError.code}` }),
      ...(this.mdnsError === undefined ? {} : { mdnsErrorCode: `discovery_mdns_${this.mdnsError.code}` }),
      // A bundled asset that is missing would otherwise only show up as a 503 on a
      // subresource the served page still references.
      ...(this.mobileAssetError === undefined ? {} : { mobileAssetsErrorCode: this.mobileAssetError }),
    })
  }

  private requirePolicy(): RequestTrustPolicy {
    if (this.policy === undefined || this.closing) throw new HttpError(503, 'unavailable')
    return this.policy
  }

  private authorize(request: IncomingMessage): SessionAuthorization {
    const cookies = browserAuthCookies(request.headers.cookie)
    const name = this.tlsEnabled && cookies.has(HOST_SESSION_COOKIE) ? HOST_SESSION_COOKIE : SESSION_COOKIE
    return authenticatedCookie(cookies.get(name) ?? [], token => this.access.authorizeSession(token)).result
  }

  private requireCsrf(request: IncomingMessage, authorization: SessionAuthorization): void {
    const value = headerValue(request.headers, CSRF_HEADER)
    this.access.assertCsrf(authorization, value)
  }

  private setSessionCookies(response: ServerResponse, result: {
    sessionToken: string
    csrfToken: string
    sessionExpiresAt: number
  }, now: number): void {
    const maxAge = (result.sessionExpiresAt - now) / 1000
    response.setHeader('Set-Cookie', [
      cookie(SESSION_COOKIE, result.sessionToken, { tls: this.tlsEnabled, httpOnly: true, path: '/', maxAgeSeconds: maxAge }),
      cookie(CSRF_COOKIE, result.csrfToken, { tls: this.tlsEnabled, httpOnly: false, path: '/', maxAgeSeconds: maxAge }),
      ...(this.tlsEnabled ? [
        cookie(HOST_SESSION_COOKIE, result.sessionToken, { tls: true, httpOnly: true, path: '/', maxAgeSeconds: maxAge }),
        cookie(HOST_CSRF_COOKIE, result.csrfToken, { tls: true, httpOnly: false, path: '/', maxAgeSeconds: maxAge }),
      ] : []),
    ])
  }

  private setBrowserDeviceBinding(response: ServerResponse, deviceId: string, deviceExpiresAt: number): void {
    if (!this.tlsEnabled) return
    const existing = response.getHeader('Set-Cookie') as string[]
    response.setHeader('Set-Cookie', [...existing, cookie(HOST_DEVICE_COOKIE, deviceId, {
      tls: true, httpOnly: true, path: '/', maxAgeSeconds: (deviceExpiresAt - Date.now()) / 1000,
    })])
  }

  /** Separate malformed or invalid requests from device-authenticated work without trusting forwarded addresses. */
  private async withDeviceRequest<T extends { readonly deviceId: string }, R>(
    request: IncomingMessage,
    failureLimiter: BoundedRateLimiter,
    deviceLimiter: BoundedRateLimiter,
    inFlight: Set<string>,
    validate: () => Promise<T>,
    operation: (device: T) => Promise<R>,
  ): Promise<R> {
    let device: T
    try {
      device = await validate()
    } catch (error) {
      if ((error instanceof HttpError || error instanceof AccessError) && error.status >= 400 && error.status < 500
        && !failureLimiter.take(request.socket.remoteAddress ?? 'unknown', Date.now())) {
        throw new HttpError(429, 'rate_limited')
      }
      throw error
    }
    if (inFlight.has(device.deviceId)) throw new HttpError(429, 'rate_limited')
    const now = Date.now()
    const activeIds = new Set(this.access.listDevices()
      .filter(candidate => candidate.revokedAt === undefined && candidate.expiresAt > now)
      .map(candidate => candidate.id))
    deviceLimiter.retainKeys(activeIds)
    if (!deviceLimiter.take(device.deviceId, now)) throw new HttpError(429, 'rate_limited')
    inFlight.add(device.deviceId)
    try {
      return await operation(device)
    } finally {
      inFlight.delete(device.deviceId)
    }
  }

  private async handlePair(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJsonObject(request, MAX_CONTROL_BODY_BYTES)
    if (typeof body.token !== 'string' || (body.label !== undefined && typeof body.label !== 'string')) {
      throw new HttpError(400, 'bad_request')
    }
    // A phone sends no name of its own, only this header, so the record would otherwise be
    // nameless and indistinguishable from the next device.
    const result = await this.access.pair(
      request.socket.remoteAddress ?? 'unknown',
      body.token,
      body.label as string | undefined,
      describeClient(request.headers['user-agent']),
    )
    const now = Date.now()
    this.setSessionCookies(response, result, now)
    const sessionCookies = response.getHeader('Set-Cookie') as string[]
    response.setHeader('Set-Cookie', [
      ...sessionCookies,
      cookie(DEVICE_COOKIE, result.deviceToken, {
        tls: this.tlsEnabled,
        httpOnly: true,
        path: '/mobile-access/auth/renew',
        maxAgeSeconds: (result.deviceExpiresAt - now) / 1000,
      }),
    ])
    this.setBrowserDeviceBinding(response, result.deviceId, result.deviceExpiresAt)
    sendJson(response, 201, {
      paired: true,
      deviceId: result.deviceId,
      csrfToken: result.csrfToken,
      sessionExpiresAt: result.sessionExpiresAt,
    }, this.tlsEnabled)
  }

  private async handleRenew(request: IncomingMessage, response: ServerResponse): Promise<void> {
    await this.withDeviceRequest(
      request, this.renewFailureLimiter, this.renewDeviceLimiter, this.renewInFlight,
      async () => {
        await readJsonObject(request, MAX_CONTROL_BODY_BYTES)
        const cookies = browserAuthCookies(request.headers.cookie)
        const bindings = this.tlsEnabled ? cookies.get(HOST_DEVICE_COOKIE) : undefined
        if (bindings !== undefined && bindings.length !== 1) throw new HttpError(401, 'authentication_failed')
        const device = authenticatedCookie(
          cookies.get(DEVICE_COOKIE) ?? [],
          token => this.access.authorizeDevice(token),
          candidate => bindings === undefined || candidate.deviceId === bindings[0],
        )
        return { deviceId: device.result.deviceId, token: device.value, credential: device.result }
      },
      async selected => {
        const result = await this.access.renew(selected.token)
        this.setSessionCookies(response, result, Date.now())
        this.setBrowserDeviceBinding(response, result.deviceId, selected.credential.deviceExpiresAt)
        sendJson(response, 200, {
          renewed: true,
          deviceId: result.deviceId,
          csrfToken: result.csrfToken,
          sessionExpiresAt: result.sessionExpiresAt,
        }, this.tlsEnabled)
      },
    )
  }

  /** CA-backed entries retain their pin; public entries project the authenticated credential's identity. */
  private nativeResponseInstanceId(result: { readonly nativeInstanceId?: string }): string {
    return this.config.pairingCaFile === undefined
      ? result.nativeInstanceId ?? this.config.instanceId
      : this.config.instanceId
  }

  /** Older Apps require exact wire keys; expose this hint only to explicit opt-in clients after authentication. */
  private nativeResponseInstallationIdentity(request: IncomingMessage): { readonly installationId?: string } {
    return this.config.installationId === undefined || request.headers['x-dsh-mobile-capabilities'] !== 'installation-id'
      ? {} : { installationId: this.config.installationId }
  }

  /** Expose the live iroh relay list only on the iroh gateway when the client explicitly opts in. */
  private nativeResponseIrohRelay(request: IncomingMessage): { readonly irohRelay?: readonly string[]; readonly irohRelayPolicy?: string } {
    const capability = request.headers['x-dsh-mobile-iroh-relay']
    if (this.resolveIrohRelayUrls === undefined || (capability !== '1' && capability !== '2')) return {}
    const includePolicy = capability === '2' || request.headers['x-dsh-mobile-iroh-relay-policy'] === '1'
    const policy = this.resolveIrohRelayPolicy?.() ?? 'mixed'
    return { irohRelay: [...this.resolveIrohRelayUrls()], ...(includePolicy ? { irohRelayPolicy: policy } : {}) }
  }

  private async handleNativePair(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJsonObject(request, MAX_CONTROL_BODY_BYTES)
    if (typeof body.token !== 'string' || (body.label !== undefined && typeof body.label !== 'string')) {
      throw new HttpError(400, 'bad_request')
    }
    const result = await this.access.pair(
      request.socket.remoteAddress ?? 'unknown',
      body.token,
      body.label as string | undefined,
      describeClient(request.headers['user-agent']),
    )
    sendJson(response, 201, {
      instanceId: this.nativeResponseInstanceId(result),
      ...this.nativeResponseInstallationIdentity(request),
      ...this.nativeResponseIrohRelay(request),
      deviceId: result.deviceId,
      deviceToken: result.deviceToken,
      deviceExpiresAt: result.deviceExpiresAt,
      sessionToken: result.sessionToken,
      csrfToken: result.csrfToken,
      sessionExpiresAt: result.sessionExpiresAt,
    }, this.tlsEnabled)
  }

  private async handleNativeRenew(request: IncomingMessage, response: ServerResponse): Promise<void> {
    await this.withDeviceRequest(
      request, this.renewFailureLimiter, this.renewDeviceLimiter, this.renewInFlight,
      async () => {
        const body = await readJsonObject(request, MAX_CONTROL_BODY_BYTES)
        if (typeof body.deviceToken !== 'string') throw new HttpError(400, 'bad_request')
        return { deviceId: this.access.authorizeDevice(body.deviceToken).deviceId, token: body.deviceToken }
      },
      async selected => {
        const result = await this.access.renew(selected.token)
        sendJson(response, 200, {
          instanceId: this.nativeResponseInstanceId(result),
          ...this.nativeResponseInstallationIdentity(request),
          ...this.nativeResponseIrohRelay(request),
          deviceId: result.deviceId,
          sessionToken: result.sessionToken,
          csrfToken: result.csrfToken,
          sessionExpiresAt: result.sessionExpiresAt,
        }, this.tlsEnabled)
      },
    )
  }

  private async handleNativeProbe(request: IncomingMessage, response: ServerResponse): Promise<void> {
    await this.withDeviceRequest(
      request, this.probeFailureLimiter, this.probeDeviceLimiter, this.probeInFlight,
      async () => {
        const body = await readJsonObject(request, MAX_CONTROL_BODY_BYTES)
        if (typeof body.deviceToken !== 'string') throw new HttpError(400, 'bad_request')
        return { deviceId: this.access.authorizeDevice(body.deviceToken).deviceId, token: body.deviceToken }
      },
      async selected => {
        const result = await this.access.probe(selected.token)
        sendJson(response, 200, {
          instanceId: this.nativeResponseInstanceId(result),
          ...this.nativeResponseInstallationIdentity(request),
          ...this.nativeResponseIrohRelay(request),
          deviceId: result.deviceId,
          deviceExpiresAt: result.deviceExpiresAt,
        }, this.tlsEnabled)
      },
    )
  }

  private async requireFreshPushOwner(authorization: SessionAuthorization): Promise<PushOwner> {
    const owner: PushOwner = {
      scopeId: this.config.stateFile,
      deviceId: authorization.deviceId,
      origin: this.address().origin,
    }
    const devices = await this.access.authorizedDevices()
    if (!devices.some(device => device.id === owner.deviceId && device.expiresAt > Date.now())) {
      throw new HttpError(401, 'authentication_failed')
    }
    return owner
  }

  private pushOwnerKey(deviceId: string): string {
    return JSON.stringify([this.config.stateFile, deviceId, this.address().origin])
  }

  private async runInPushOwnerLane<T>(
    ownerKey: string,
    kind: 'mutation' | 'logout',
    operation: () => Promise<T>,
  ): Promise<T> {
    if (this.closing) throw new HttpError(503, 'unavailable')
    let lane = this.pushOwnerLanes.get(ownerKey)
    if (lane === undefined) {
      lane = { tail: Promise.resolve(), mutations: 0, logouts: 0 }
      this.pushOwnerLanes.set(ownerKey, lane)
    }
    if (kind === 'mutation') {
      if (lane.mutations >= MAX_PUSH_OWNER_PENDING_MUTATIONS) throw new HttpError(429, 'busy')
      lane.mutations += 1
    } else {
      if (lane.logouts >= MAX_PUSH_OWNER_PENDING_LOGOUTS) throw new HttpError(429, 'busy')
      lane.logouts += 1
    }
    const prior = lane.tail
    let release!: () => void
    lane.tail = new Promise<void>(resolve => { release = resolve })
    try {
      await prior
      if (this.closing) throw new HttpError(503, 'unavailable')
      return await operation()
    } finally {
      if (kind === 'mutation') lane.mutations -= 1
      else lane.logouts -= 1
      if (lane.mutations === 0 && lane.logouts === 0 && this.pushOwnerLanes.get(ownerKey) === lane) {
        this.pushOwnerLanes.delete(ownerKey)
      }
      release()
    }
  }

  private async reauthorizePushOwner(
    request: IncomingMessage,
    expectedDeviceId?: string,
  ): Promise<{ readonly authorization: SessionAuthorization; readonly owner: PushOwner }> {
    const authorization = this.authorize(request)
    if (expectedDeviceId !== undefined && authorization.deviceId !== expectedDeviceId) {
      throw new HttpError(401, 'authentication_failed')
    }
    this.requireCsrf(request, authorization)
    const owner = await this.requireFreshPushOwner(authorization)
    const current = this.authorize(request)
    if (current.sessionKey !== authorization.sessionKey || current.deviceId !== owner.deviceId) {
      throw new HttpError(401, 'authentication_failed')
    }
    this.requireCsrf(request, current)
    return { authorization: current, owner }
  }

  private async handleMobileApnsPushRequest(
    target: ReturnType<typeof parseRequestTarget>,
    request: IncomingMessage,
    response: ServerResponse,
    authorization: SessionAuthorization,
  ): Promise<void> {
    const method = request.method ?? ''
    if (target.decodedPathname === MOBILE_PUSH_APNS_CONFIG_PATH) {
      if (method !== 'GET') throw new HttpError(405, 'method_not_allowed')
      const params = new URLSearchParams(target.search)
      const values = params.getAll('installationId')
      if (params.size !== 1 || values.length !== 1) throw new HttpError(400, 'bad_request')
      const installationId = parseInstallationId(values[0])
      const owner = await this.requireFreshPushOwner(authorization)
      const current = this.authorize(request)
      if (current.sessionKey !== authorization.sessionKey || current.deviceId !== owner.deviceId) {
        throw new HttpError(401, 'authentication_failed')
      }
      const service = this.pushGateway
      const config: ApnsConfigView = service?.apnsConfig === undefined
        ? { available: false, configured: false, ownerGeneration: 0 }
        : projectApnsConfigView(await service.apnsConfig(owner, installationId).catch(error => { throw safePushFailure(error) }))
      // The configuration lane may have waited across short-session logout or expiry.
      const latest = this.authorize(request)
      if (latest.sessionKey !== authorization.sessionKey || latest.deviceId !== owner.deviceId) {
        throw new HttpError(401, 'authentication_failed')
      }
      sendJson(response, 200, config, this.tlsEnabled)
      return
    }
    if (method !== 'POST' || target.search !== '') {
      throw new HttpError(method === 'POST' ? 400 : 405, method === 'POST' ? 'bad_request' : 'method_not_allowed')
    }
    const body = await readJsonObject(request, MAX_CONTROL_BODY_BYTES)
    try {
      if (target.decodedPathname === MOBILE_PUSH_APNS_ENROLL_PATH) {
        const enrollment = parseApnsEnrollment(body)
        const result = await this.runInPushOwnerLane(this.pushOwnerKey(authorization.deviceId), 'mutation', async () => {
          const { owner } = await this.reauthorizePushOwner(request, authorization.deviceId)
          if (response.destroyed || response.writableEnded) return
          const service = this.pushGateway
          if (service?.apnsEnroll === undefined) throw new HttpError(503, 'push_unavailable')
          return service.apnsEnroll(owner, enrollment)
        })
        if (result === undefined) return
        sendJson(response, 200, projectApnsEnrollmentResult(result), this.tlsEnabled)
        return
      }
      if (target.decodedPathname === MOBILE_PUSH_APNS_TOKEN_PATH) {
        const tokenInput = parseApnsTokenInput(body)
        const result = await this.runInPushOwnerLane(this.pushOwnerKey(authorization.deviceId), 'mutation', async () => {
          const { owner } = await this.reauthorizePushOwner(request, authorization.deviceId)
          const service = this.pushGateway
          if (service?.apnsRefreshToken === undefined) throw new HttpError(503, 'push_unavailable')
          return service.apnsRefreshToken(owner, tokenInput)
        })
        sendJson(response, 200, projectApnsTokenRefreshResult(result), this.tlsEnabled)
        return
      }
      if (target.decodedPathname === MOBILE_PUSH_APNS_PREFERENCES_PATH) {
        const parsed = parseApnsPreferencesRequest(body)
        const result = await this.runInPushOwnerLane(this.pushOwnerKey(authorization.deviceId), 'mutation', async () => {
          const { owner } = await this.reauthorizePushOwner(request, authorization.deviceId)
          const service = this.pushGateway
          if (service?.apnsPreferences === undefined) throw new HttpError(503, 'push_unavailable')
          return service.apnsPreferences(owner, parsed.installationId, parsed.preferences, parsed.guard)
        })
        sendJson(response, 200, projectApnsRegistrationView(result), this.tlsEnabled)
        return
      }
      if (target.decodedPathname === MOBILE_PUSH_APNS_DISABLE_PATH) {
        const parsed = parseApnsDisableRequest(body)
        await this.runInPushOwnerLane(this.pushOwnerKey(authorization.deviceId), 'mutation', async () => {
          const { owner } = await this.reauthorizePushOwner(request, authorization.deviceId)
          const service = this.pushGateway
          if (service?.apnsDisable === undefined) throw new HttpError(503, 'push_unavailable')
          await service.apnsDisable(owner, parsed.installationId, parsed.ifGeneration, parsed.ifOwnerGeneration)
        })
        sendJson(response, 200, { disabled: true }, this.tlsEnabled)
        return
      }
      if (target.decodedPathname === MOBILE_PUSH_APNS_TEST_PATH) {
        if (!exactKeys(body, ['installationId'])) throw new HttpError(400, 'bad_request')
        const installationId = parseInstallationId(body.installationId)
        const { owner } = await this.reauthorizePushOwner(request, authorization.deviceId)
        const service = this.pushGateway
        if (service?.apnsTest === undefined) throw new HttpError(503, 'push_unavailable')
        const key = JSON.stringify(['apns', owner.scopeId, owner.deviceId, owner.origin, installationId.toLowerCase()])
        if (this.apnsTestsInFlight.has(key)) throw new HttpError(429, 'rate_limited')
        this.apnsTestsInFlight.add(key)
        try { await service.apnsTest(owner, installationId) } finally { this.apnsTestsInFlight.delete(key) }
        sendJson(response, 200, { accepted: true }, this.tlsEnabled)
        return
      }
      throw new HttpError(404, 'not_found')
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw safePushFailure(error)
    }
  }

  // Track Web Preferences and Disable without making withdrawal compete for a bounded owner lane.
  private async runWebPushWrite<T>(write: () => Promise<T>): Promise<T> {
    if (this.closing) throw new HttpError(503, 'unavailable')
    const task = write()
    this.webPushWrites.add(task)
    try { return await task } finally { this.webPushWrites.delete(task) }
  }

  private async handleMobilePushRequest(
    target: ReturnType<typeof parseRequestTarget>,
    request: IncomingMessage,
    response: ServerResponse,
    authorization: SessionAuthorization,
  ): Promise<void> {
    if (target.decodedPathname.startsWith(`${AUTH_PREFIX}/push/apns/`)) {
      await this.handleMobileApnsPushRequest(target, request, response, authorization)
      return
    }
    const method = request.method ?? ''
    const configRoute = target.decodedPathname === MOBILE_PUSH_CONFIG_PATH
    if (configRoute) {
      if (method !== 'GET') throw new HttpError(405, 'method_not_allowed')
      const params = new URLSearchParams(target.search)
      const values = params.getAll('installationId')
      if (params.size !== 1 || values.length !== 1) throw new HttpError(400, 'bad_request')
      const installationId = parseInstallationId(values[0])
      const owner = await this.requireFreshPushOwner(authorization)
      const config: PushConfig = this.pushGateway === undefined
        ? { available: false, installationId, ownerGeneration: 0, registrationGeneration: 0, status: 'disabled', preferences: DEFAULT_PUSH_PREFERENCES }
        : await this.pushGateway.config(owner, installationId).catch(error => { throw safePushFailure(error) })
      sendJson(response, 200, config, this.tlsEnabled)
      return
    }
    if (method !== 'POST' || target.search !== '') throw new HttpError(method === 'POST' ? 400 : 405, method === 'POST' ? 'bad_request' : 'method_not_allowed')
    const owner = await this.requireFreshPushOwner(authorization)
    const body = await readJsonObject(request, MAX_CONTROL_BODY_BYTES)
    const service = this.pushGateway
    if (service === undefined) throw new HttpError(503, 'push_unavailable')
    try {
      if (target.decodedPathname === MOBILE_PUSH_SUBSCRIPTION_PATH) {
        const enrollment = parsePushEnrollment(body)
        // Logout can already have withdrawn Web Push while APNs is still draining.
        // Even fresh registration generations cannot authorize a logged-out Session.
        const result = await this.runInPushOwnerLane(this.pushOwnerKey(authorization.deviceId), 'mutation', async () => {
          const current = await this.reauthorizePushOwner(request, authorization.deviceId)
          // Web Enable needs a live caller at dispatch; withdrawals must survive disconnect.
          if (response.destroyed || response.writableEnded) return
          return service.enroll(current.owner, enrollment)
        })
        if (result !== undefined) sendJson(response, 200, result, this.tlsEnabled)
        return
      }
      if (target.decodedPathname === MOBILE_PUSH_PREFERENCES_PATH) {
        const keys = ['installationId', 'preferences', 'ownerGeneration', 'registrationGeneration']
        if (!exactKeys(body, keys)) throw new HttpError(400, 'bad_request')
        const installationId = parseInstallationId(body.installationId)
        const preferences = parsePushPreferences(body.preferences)
        const guard: PushMutationGuard = {
          ownerGeneration: parseGeneration(body.ownerGeneration, true),
          registrationGeneration: parseGeneration(body.registrationGeneration, true),
        }
        const result = await this.runWebPushWrite(() => service.preferences(owner, installationId, preferences, guard))
        sendJson(response, 200, result, this.tlsEnabled)
        return
      }
      if (target.decodedPathname === MOBILE_PUSH_DISABLE_PATH) {
        const keys = body.ifGeneration === undefined ? ['installationId'] : ['installationId', 'ifGeneration']
        if (!exactKeys(body, keys)) throw new HttpError(400, 'bad_request')
        const installationId = parseInstallationId(body.installationId)
        const ifGeneration = body.ifGeneration === undefined ? undefined : parseGeneration(body.ifGeneration, false)
        await this.runWebPushWrite(() => service.disable(owner, installationId, ifGeneration))
        sendJson(response, 200, { disabled: true }, this.tlsEnabled)
        return
      }
      if (target.decodedPathname === MOBILE_PUSH_TEST_PATH) {
        if (!exactKeys(body, ['installationId'])) throw new HttpError(400, 'bad_request')
        const installationId = parseInstallationId(body.installationId)
        const key = JSON.stringify([owner.scopeId, owner.deviceId, owner.origin, installationId])
        if (this.pushTestsInFlight.has(key)) throw new HttpError(429, 'rate_limited')
        this.pushTestsInFlight.add(key)
        try { await service.test(owner, installationId) } finally { this.pushTestsInFlight.delete(key) }
        sendJson(response, 200, { accepted: true }, this.tlsEnabled)
        return
      }
      if (target.decodedPathname === MOBILE_PUSH_RESOLVE_PATH) {
        if (!exactKeys(body, ['reference']) || typeof body.reference !== 'string'
          || body.reference.length === 0 || body.reference.length > 256 || !/^[A-Za-z0-9_-]+$/u.test(body.reference)) {
          throw new HttpError(400, 'bad_request')
        }
        const resolved = await service.resolve(owner, body.reference)
        if (resolved === undefined) throw new HttpError(404, 'not_found')
        sendJson(response, 200, resolved, this.tlsEnabled)
        return
      }
      throw new HttpError(404, 'not_found')
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw safePushFailure(error)
    }
  }

  private async handleLogout(request: IncomingMessage, response: ServerResponse): Promise<void> {
    await readJsonObject(request, MAX_CONTROL_BODY_BYTES)
    const initialAuthorization = this.authorize(request)
    this.requireCsrf(request, initialAuthorization)
    await this.runInPushOwnerLane(this.pushOwnerKey(initialAuthorization.deviceId), 'logout', async () => {
      const { authorization, owner } = await this.reauthorizePushOwner(request, initialAuthorization.deviceId)
      if (this.pushGateway !== undefined) {
        // Persistent notification consent must commit before the short Session is destroyed.
        await this.pushGateway.logout(owner).catch(error => { throw safePushFailure(error) })
      }
      this.access.logout(authorization)
    })
    response.setHeader('Set-Cookie', [
      cookie(SESSION_COOKIE, '', { tls: this.tlsEnabled, httpOnly: true, path: '/', maxAgeSeconds: 0 }),
      cookie(CSRF_COOKIE, '', { tls: this.tlsEnabled, httpOnly: false, path: '/', maxAgeSeconds: 0 }),
      ...(this.tlsEnabled ? [
        cookie(HOST_SESSION_COOKIE, '', { tls: true, httpOnly: true, path: '/', maxAgeSeconds: 0 }),
        cookie(HOST_CSRF_COOKIE, '', { tls: true, httpOnly: false, path: '/', maxAgeSeconds: 0 }),
      ] : []),
    ])
    sendJson(response, 200, { loggedOut: true }, this.tlsEnabled)
  }

  private async handleExternalRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let target: ReturnType<typeof parseRequestTarget>
    try {
      target = parseRequestTarget(request.url)
    } catch (error) {
      if (error instanceof HttpError && error.status === 400) this.httpFailures.recordTarget()
      throw error
    }
    const policy = this.requirePolicy()
    const isMutation = request.method !== 'GET' && request.method !== 'HEAD'
    assertExternalTrust(request, policy, isMutation)
    if (target.decodedPathname === LOCAL_ADMIN_PREFIX || target.decodedPathname.startsWith(`${LOCAL_ADMIN_PREFIX}/`)) {
      throw new HttpError(404, 'not_found')
    }
    if (request.method === 'TRACE' || request.method === 'CONNECT') throw new HttpError(405, 'method_not_allowed')

    if (target.search === '' && (request.method === 'GET' || request.method === 'HEAD')) {
      // Browser script registration must never succeed through a URL alias of
      // this worker. Its unmodified URL gives it the default directory scope.
      const assetPath = target.decodedPathname === MOBILE_PUSH_WORKER_SCRIPT ? target.raw : target.decodedPathname
      const asset = await mobilePushAsset(assetPath)
      if (asset !== undefined) {
        const body = Buffer.from(asset.body)
        setSecurityHeaders(response, this.tlsEnabled)
        response.writeHead(200, {
          'Content-Type': asset.contentType,
          'Content-Length': body.byteLength,
          'Cache-Control': assetPath === MOBILE_PUSH_WORKER_SCRIPT ? 'no-cache' : 'public, max-age=3600',
        })
        if (request.method === 'HEAD') response.end(); else response.end(body)
        return
      }
    }

    if (target.search === '' && request.method === 'GET' && target.decodedPathname === `${AUTH_PREFIX}/health`) {
      sendJson(response, 200, { ok: true }, this.tlsEnabled)
      return
    }
    if (target.search === '' && request.method === 'GET' && target.decodedPathname === `${AUTH_PREFIX}/metadata`) {
      sendJson(response, 200, {
        version: MOBILE_METADATA_VERSION,
        pluginVersion: DSH_MOBILE_VERSION,
        minimumAndroidAppVersion: MINIMUM_ANDROID_APP_VERSION,
        discoveryProtocol: DISCOVERY_PROTOCOL,
      }, this.tlsEnabled)
      return
    }
    if (target.search === '' && request.method === 'GET' && target.decodedPathname === `${AUTH_PREFIX}/discovery`) {
      sendJson(response, 200, {
        deviceName: discoveryDeviceName(),
        origin: this.address().origin,
        port: this.address().port,
        protocol: DISCOVERY_PROTOCOL,
        instanceId: this.config.instanceId,
      }, this.tlsEnabled)
      return
    }
    if (target.search === '' && request.method === 'GET' && target.decodedPathname === `${AUTH_PREFIX}/ca.cer`) {
      if (this.pairingCaCertificate === undefined) throw new HttpError(404, 'not_found')
      const body = Buffer.from(this.pairingCaCertificate, 'base64')
      setSecurityHeaders(response, this.tlsEnabled)
      response.writeHead(200, {
        'Content-Type': 'application/pkix-cert',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
      })
      response.end(body)
      return
    }
    if (target.search === '' && request.method === 'GET'
      && (target.decodedPathname === `${AUTH_PREFIX}/pair` || target.decodedPathname === `${AUTH_PREFIX}/pair.js`)) {
      if (!this.access.pairingStatus().open) throw new HttpError(404, 'not_found')
      const languageHeader = request.headers['accept-language']
      const locale = resolveBrowserUiLocale(request.headers.cookie, typeof languageHeader === 'string' ? languageHeader : undefined)
      setSecurityHeaders(response, this.tlsEnabled)
      response.setHeader('Vary', 'Accept-Language, Cookie')
      const userAgent = request.headers['user-agent']
      const body = target.decodedPathname.endsWith('.js')
        ? renderPairScript(locale)
        : renderPairPage(locale, describeClient(userAgent))
      response.writeHead(200, {
        'Content-Type': target.decodedPathname.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
      })
      response.end(body)
      return
    }
    if (request.method === 'GET'
      && (target.decodedPathname === `${AUTH_PREFIX}/login` || target.decodedPathname === `${AUTH_PREFIX}/login.js`)) {
      if (target.decodedPathname.endsWith('.js') && target.search !== '') throw new HttpError(400, 'bad_request')
      const languageHeader = request.headers['accept-language']
      const locale = resolveBrowserUiLocale(request.headers.cookie, typeof languageHeader === 'string' ? languageHeader : undefined)
      setSecurityHeaders(response, this.tlsEnabled)
      response.setHeader('Vary', 'Accept-Language, Cookie')
      const body = target.decodedPathname.endsWith('.js') ? renderLoginScript(locale) : renderLoginPage(locale)
      response.writeHead(200, {
        'Content-Type': target.decodedPathname.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
      })
      response.end(body)
      return
    }
    if (target.search === '' && request.method === 'POST' && target.decodedPathname === `${AUTH_PREFIX}/auth/pair`) {
      await this.handlePair(request, response)
      return
    }
    if (target.search === '' && request.method === 'POST' && target.decodedPathname === `${AUTH_PREFIX}/auth/renew`) {
      await this.handleRenew(request, response)
      return
    }
    if (target.search === '' && request.method === 'POST' && target.decodedPathname === `${AUTH_PREFIX}/auth/native-pair`) {
      await this.handleNativePair(request, response)
      return
    }
    if (target.search === '' && request.method === 'POST' && target.decodedPathname === `${AUTH_PREFIX}/auth/native-renew`) {
      await this.handleNativeRenew(request, response)
      return
    }
    if (target.search === '' && request.method === 'POST' && target.decodedPathname === `${AUTH_PREFIX}/auth/native-probe`) {
      await this.handleNativeProbe(request, response)
      return
    }
    if (target.search === '' && request.method === 'POST' && target.decodedPathname === `${AUTH_PREFIX}/auth/logout`) {
      await this.handleLogout(request, response)
      return
    }
    const computerImages = request.method === 'GET' && target.decodedPathname === `${AUTH_PREFIX}/computer-images`
    const computerImage = request.method === 'GET' && target.decodedPathname === `${AUTH_PREFIX}/computer-image`
    const workspaceDirectories = (request.method === 'GET' || request.method === 'POST')
      && target.decodedPathname === `${AUTH_PREFIX}/workspace-directories`
    const clientModules = target.decodedPathname === `${AUTH_PREFIX}/client-modules`
    const clientGraph = target.decodedPathname === MOBILE_CLIENT_GRAPH_PATH
    const backgroundEvents = target.decodedPathname === BACKGROUND_EVENT_PATH
    const taskProgress = target.decodedPathname === TASK_PROGRESS_PATH
    const mobilePushRoute = [MOBILE_PUSH_CONFIG_PATH, MOBILE_PUSH_SUBSCRIPTION_PATH, MOBILE_PUSH_PREFERENCES_PATH,
      MOBILE_PUSH_DISABLE_PATH, MOBILE_PUSH_TEST_PATH, MOBILE_PUSH_RESOLVE_PATH,
      MOBILE_PUSH_APNS_CONFIG_PATH, MOBILE_PUSH_APNS_ENROLL_PATH, MOBILE_PUSH_APNS_TOKEN_PATH,
      MOBILE_PUSH_APNS_PREFERENCES_PATH, MOBILE_PUSH_APNS_DISABLE_PATH, MOBILE_PUSH_APNS_TEST_PATH].includes(target.decodedPathname)
    const requestedExtension = extensionTarget(target.decodedPathname)
    const requestedMobileBootBatch = mobileBootBatchKey(target.decodedPathname)
    const requestedCompatRevision = mobileCompatibilityRevision(target.decodedPathname)
    const customAsset: OwnedStaticAsset | undefined = (request.method === 'GET' || request.method === 'HEAD')
      ? target.decodedPathname === `${AUTH_PREFIX}/custom.css`
        ? {
            file: this.config.customCssFile,
            contentType: 'text/css; charset=utf-8',
            fallback: CUSTOM_STYLE_FALLBACK,
          }
        : target.decodedPathname === `${AUTH_PREFIX}/custom.js`
          ? {
              file: this.config.customScriptFile,
              contentType: 'text/javascript; charset=utf-8',
              fallback: CUSTOM_SCRIPT_FALLBACK,
            }
          : target.decodedPathname === MOBILE_LAYOUT_PATH
            ? {
                file: this.config.mobileLayoutFile,
                contentType: 'text/javascript; charset=utf-8',
                fallback: undefined,
              }
            : target.decodedPathname === MOBILE_GRAPH_FOLLOWER_PATH
              ? {
                  file: this.config.mobileGraphFollowerFile,
                  contentType: 'text/javascript; charset=utf-8',
                  fallback: undefined,
                  // A boot entry, not user customization: the same per-entry cap as inside a batch.
                  limit: MAX_MOBILE_BOOT_ENTRY_BYTES,
                }
            : target.decodedPathname === MOBILE_COMPAT_PATH
              ? {
                  file: this.config.mobileCompatibilityFile,
                  contentType: 'text/javascript; charset=utf-8',
                  fallback: undefined,
                }
              : requestedCompatRevision === undefined
                ? undefined
                : {
                    file: this.config.mobileCompatibilityFile,
                    contentType: 'text/javascript; charset=utf-8',
                    fallback: undefined,
                    digest: requestedCompatRevision,
                  }
      : undefined
    if (customAsset === undefined && requestedMobileBootBatch === undefined && !computerImages && !computerImage && !workspaceDirectories && !clientModules && !clientGraph && !backgroundEvents && !taskProgress && !mobilePushRoute
      && extensionTarget(target.decodedPathname) === undefined
      && (target.decodedPathname === AUTH_PREFIX || target.decodedPathname.startsWith(`${AUTH_PREFIX}/`))) {
      throw new HttpError(404, 'not_found')
    }

    if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method ?? '')
      && requestedExtension?.kind !== 'route') {
      throw new HttpError(405, 'method_not_allowed')
    }
    let authorization: SessionAuthorization
    try {
      authorization = this.authorize(request)
    } catch (error) {
      const mapped = mapError(error)
      this.authFailures.record('authorize', mapped.status, request, target.decodedPathname, policy.canonicalOrigin(request.headers.origin))
      const acceptsHtml = request.headers.accept?.split(',').some(value => value.trim().split(';', 1)[0] === 'text/html') ?? false
      const topLevel = request.method === 'GET'
        && acceptsHtml
        && (request.headers['sec-fetch-dest'] === undefined || request.headers['sec-fetch-dest'] === 'document')
        && target.decodedPathname !== '/api'
        && !target.decodedPathname.startsWith('/api/')
      if (mapped.status === 401 && topLevel) {
        const returnPath = target.raw.length <= 2048 ? target.raw : '/'
        setSecurityHeaders(response, this.tlsEnabled)
        response.writeHead(302, {
          Location: `${AUTH_PREFIX}/login?return=${encodeURIComponent(returnPath)}`,
          'Content-Length': 0,
        })
        response.end()
        return
      }
      throw error
    }
    const viewId = headerValue(request.headers, MOBILE_DOCUMENT_VIEW_HEADER)
    const documentView = viewId === undefined ? undefined : this.requireMobileDocumentView(viewId, authorization, request)
    if (isMutation) {
      try {
        this.requireCsrf(request, authorization)
      } catch (error) {
        this.authFailures.record('csrf', mapError(error).status, request, target.decodedPathname, policy.canonicalOrigin(request.headers.origin), authorization)
        throw error
      }
    }
    if (mobilePushRoute) {
      await this.handleMobilePushRequest(target, request, response, authorization)
      return
    }
    if (backgroundEvents) {
      if (request.method !== 'GET' || target.search !== '') {
        throw new HttpError(request.method === 'GET' ? 400 : 405, request.method === 'GET' ? 'bad_request' : 'method_not_allowed')
      }
      this.openBackgroundEventStream(request, response, authorization)
      return
    }
    if (taskProgress) {
      if (request.method !== 'GET' || target.search !== '') {
        throw new HttpError(request.method === 'GET' ? 400 : 405, request.method === 'GET' ? 'bad_request' : 'method_not_allowed')
      }
      // A widget has no WebView and therefore no mobile document view; the
      // paired-session authorization above is the whole requirement, like the
      // background event stream.
      sendJson(response, 200, this.currentTaskProgress() ?? emptyTaskProgress(), this.tlsEnabled)
      return
    }
    if (clientGraph) {
      if (request.method !== 'GET') throw new HttpError(405, 'method_not_allowed')
      if (target.search !== '') throw new HttpError(400, 'bad_request')
      if (documentView === undefined) throw new HttpError(409, 'mobile_document_view_invalid')
      await this.serveMobileClientGraph(documentView, response, authorization)
      return
    }
    if (clientModules) {
      if (target.search !== '') throw new HttpError(400, 'bad_request')
      if (request.method !== 'GET' && request.method !== 'POST') throw new HttpError(405, 'method_not_allowed')
      const operation = this.allocateRequest(authorization, response, {})
      const onClose = (): void => { operation.abort(); operation.release() }
      response.once('close', onClose)
      try {
        let kind: 'describe' | 'configure' | 'reset' | 'measure' = 'describe'
        let excluded: unknown
        let revision: string | undefined
        if (request.method === 'POST') {
          const body = await readJsonObject(request, this.config.maxBodyBytes)
          const keys = Object.keys(body)
          if (keys.length === 1 && keys[0] === 'reset' && body.reset === true) kind = 'reset'
          else if (keys.length === 1 && keys[0] === 'measure' && body.measure === true) kind = 'measure'
          else if (keys.every(key => key === 'excludedClientModules' || key === 'revision')
            && Object.prototype.hasOwnProperty.call(body, 'excludedClientModules')
            && (body.revision === undefined || typeof body.revision === 'string')) {
            kind = 'configure'; excluded = body.excludedClientModules; revision = body.revision
          } else throw new HttpError(400, 'bad_request')
        }
        const view = await this.clientModulePreferenceOperation(kind, excluded, authorization.deviceId, operation.signal, revision)
        operation.signal.throwIfAborted()
        sendJson(response, 200, view, this.tlsEnabled)
      } catch (error) {
        if (operation.signal.aborted) return
        if (error instanceof ClientModuleConflictError) sendJson(response, 409, { error: error.code, detail: error.detail }, this.tlsEnabled)
        else throw error
      } finally {
        response.removeListener('close', onClose)
        operation.release()
      }
      return
    }
    const extension = requestedExtension
    if (extension !== undefined) {
      await this.handleExtensionRequest(extension, target, request, response, authorization)
      return
    }
    if (requestedMobileBootBatch !== undefined) {
      await this.serveMobileBootBatch(requestedMobileBootBatch, request, response, authorization)
      return
    }
    if (customAsset !== undefined) {
      const operation = this.allocateRequest(authorization, response, {})
      try {
        let body: Buffer
        let mtime: Date | undefined
        try {
          body = await readFile(customAsset.file, { signal: operation.signal })
          try {
            const fileStat = await stat(customAsset.file)
            mtime = fileStat.mtime
          } catch { /* keep undefined */ }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          if (customAsset.fallback === undefined) throw new HttpError(503, 'mobile_frontend_unavailable')
          body = Buffer.from(customAsset.fallback)
        }
        if (body.byteLength > (customAsset.limit ?? LEGACY_CUSTOM_ASSET_LIMIT)) throw new HttpError(413, 'payload_too_large')
        operation.signal.throwIfAborted()
        // Owned assets are the per-load scripts and styles the gateway serves itself
        // (`compat.js`, `mobile-layout.js`, custom CSS/JS). They carry `no-cache`, so a
        // client that cannot be relied on to revalidate them pays for the whole body on
        // every page load; compressing the wire format is the one lever that also pays
        // off for a client that never sends a conditional request.
        const compressible = isCompressibleContentType(customAsset.contentType)
          && body.byteLength >= MIN_COMPRESSIBLE_BYTES
        const compressed = compressible && acceptsGzip(request.headers['accept-encoding'])
        const digest = createHash('sha256').update(body).digest('hex')
        // A revisioned path promises the exact bytes it names. Serving a changed body
        // there would let an `immutable` cache hold two different resources under one
        // URL, so a stale revision is refused rather than answered.
        if (customAsset.digest !== undefined && customAsset.digest !== digest) throw new HttpError(404, 'not_found')
        // A gzip body is a different representation of the same resource, so it needs
        // its own validator: one shared ETag would let a cache answer `304` for bytes
        // it never stored in the encoding the client asked for.
        const etag = compressed ? `"${digest}-gzip"` : `"${digest}"`
        const responseHeaders: Record<string, string | number> = { ETag: etag }
        if (mtime !== undefined) responseHeaders['Last-Modified'] = mtime.toUTCString()
        if (compressible) responseHeaders.Vary = 'Accept-Encoding'
        setSecurityHeaders(response, this.tlsEnabled)
        response.setHeader('Cache-Control', customAsset.digest === undefined
          ? 'private, no-cache'
          : 'private, max-age=31536000, immutable')
        if (matchesIfNoneMatch(headerValue(request.headers, 'if-none-match'), etag)) {
          // A 304 confirms the representation the client already holds, so it carries
          // only the validators and `Vary`: `Content-Encoding`/`Content-Type` describe
          // a body this response does not send, and the stored 200 already has them.
          response.writeHead(304, responseHeaders)
          response.end()
          return
        }
        // Compress only for a body response: a revalidation above must not pay for
        // bytes it discards.
        operation.signal.throwIfAborted()
        const payload = compressed ? await gzipBuffer(body) : body
        operation.signal.throwIfAborted()
        response.writeHead(200, {
          ...responseHeaders,
          ...compressed ? { 'Content-Encoding': 'gzip' } : {},
          'Content-Type': customAsset.contentType,
          'Content-Length': payload.byteLength,
        })
        if (request.method === 'HEAD') response.end(); else response.end(payload)
        return
      } finally {
        operation.release()
      }
    }
    if (computerImages) {
      const operation = this.allocateRequest(authorization, response, {})
      try {
        const query = new URL(target.raw, this.address().origin).searchParams
        sendJson(response, 200, await listComputerImages(query.get('path'), operation.signal), this.tlsEnabled)
        return
      } finally {
        operation.release()
      }
    }
    if (workspaceDirectories) {
      const operation = this.allocateRequest(authorization, response, {})
      const onClose = (): void => { operation.abort() }
      response.once('close', onClose)
      const task = (async (): Promise<void> => {
        try {
          if (request.method === 'POST') {
            const body = await readJsonObject(request, MAX_CONTROL_BODY_BYTES)
            if (typeof body.path !== 'string' || body.path.length === 0 || typeof body.name !== 'string') {
              throw new HttpError(400, 'directory_create_invalid')
            }
            const created = await createWorkspaceDirectory(body.path, body.name, operation.signal)
            operation.signal.throwIfAborted()
            sendJson(response, 201, created, this.tlsEnabled)
          } else {
            const query = new URL(target.raw, this.address().origin).searchParams
            const listing = await listWorkspaceDirectories(query.get('path'), operation.signal)
            operation.signal.throwIfAborted()
            sendJson(response, 200, listing, this.tlsEnabled)
          }
        } catch (error) {
          if (operation.signal.aborted && error === operation.signal.reason) return
          throw error
        } finally {
          response.removeListener('close', onClose)
          operation.release()
        }
      })()
      const completion = task.then(
        (): PromiseSettledResult<void> => ({ status: 'fulfilled', value: undefined }),
        (reason: unknown): PromiseSettledResult<void> => ({ status: 'rejected', reason }),
      )
      this.workspaceDirectoryTasks.add(completion)
      try {
        await task
      } finally {
        this.workspaceDirectoryTasks.delete(completion)
      }
      return
    }
    if (computerImage) {
      const operation = this.allocateRequest(authorization, response, {})
      try {
        const query = new URL(target.raw, this.address().origin).searchParams
        const image = await readComputerImage(query.get('path'), operation.signal)
        setSecurityHeaders(response, this.tlsEnabled)
        response.writeHead(200, {
          'Content-Type': image.contentType,
          'Content-Length': image.body.byteLength,
          'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(image.name)}`,
        })
        response.end(image.body)
        return
      } finally {
        operation.release()
      }
    }
    const stockFrontend = new URL(target.raw, this.address().origin).searchParams.get('frontend') === 'stock'
    const acceptsHtml = request.headers.accept?.split(',').some(value => value.trim().split(';', 1)[0] === 'text/html') ?? false
    // DSH's frontend-static owner renders its boot document only at these
    // entry points. An HTML Accept header also belongs to plugin previews,
    // iframe documents and downloads; those must retain their own route.
    const frontendDocument = target.decodedPathname === '/' || target.decodedPathname === '/index.html'
    if (request.method === 'GET' && frontendDocument && acceptsHtml) {
      if (stockFrontend && target.decodedPathname === '/') request.url = '/'
      await this.proxyMobileIndex(request, response, authorization, stockFrontend)
      return
    }
    if (stockFrontend && target.decodedPathname === '/') request.url = '/'
    const candidateContentType = String(request.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase()
    const candidateDeclaredLength = request.headers['content-length'] === undefined ? undefined : Number(request.headers['content-length'])
    const catalogRouteMethod = this.config.catalogCache && documentView === undefined && request.method === 'POST'
      && target.search === ''
      && candidateContentType === 'application/json'
      && candidateDeclaredLength !== undefined && Number.isFinite(candidateDeclaredLength)
      && candidateDeclaredLength > 0 && candidateDeclaredLength <= CATALOG_CANDIDATE_BODY_LIMIT
      && (target.decodedPathname === '/api/llm/listProviders' || target.decodedPathname === '/api/session/modelCatalog')
      ? target.decodedPathname.slice('/api/'.length)
      : undefined
    if (catalogRouteMethod !== undefined) {
      const candidateBody = await this.readRequestBody(request, Math.min(CATALOG_CANDIDATE_BODY_LIMIT, this.config.maxBodyBytes))
      const eligible = checkCatalogRequest(catalogRouteMethod, candidateBody.toString('utf8'))
      if (eligible !== undefined && this.catalogCache !== undefined) {
        const served = await this.serveCatalogCache(eligible, request, response, authorization)
        if (served) return
        response.setHeader(CATALOG_CACHE_MARKER, 'miss-passthrough')
        await this.proxyHttp(request, response, authorization, documentView, candidateBody)
        return
      }
      await this.proxyHttp(request, response, authorization, documentView, candidateBody)
      return
    }
    await this.proxyHttp(request, response, authorization, documentView)
  }

  private async handleExtensionRequest(
    targetInfo: NonNullable<ReturnType<typeof extensionTarget>>,
    target: ReturnType<typeof parseRequestTarget>,
    request: IncomingMessage,
    response: ServerResponse,
    authorization: SessionAuthorization,
  ): Promise<void> {
    const extensions = this.extensions
    if (extensions === undefined) throw new HttpError(404, 'not_found')
    if (targetInfo.kind === 'events') {
      if (request.method !== 'GET' || target.search !== '') throw new HttpError(request.method === 'GET' ? 400 : 405, request.method === 'GET' ? 'bad_request' : 'method_not_allowed')
      this.openExtensionEventStream(request, response, authorization)
      return
    }
    if (targetInfo.kind === 'manifest') {
      if (request.method !== 'GET' && request.method !== 'HEAD') throw new HttpError(405, 'method_not_allowed')
      const operation = this.allocateRequest(authorization, response, {})
      try {
        operation.signal.throwIfAborted()
        const customRevision = async (file: string, fallback: string): Promise<string> => {
          let source: Buffer
          try {
            source = await readFile(file, { signal: operation.signal })
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
            source = Buffer.from(fallback)
          }
          if (source.byteLength > LEGACY_CUSTOM_ASSET_LIMIT) throw new HttpError(413, 'payload_too_large')
          return createHash('sha256').update(source).digest('hex')
        }
        const [scriptRevision, styleRevision] = await Promise.all([
          customRevision(this.config.customScriptFile, CUSTOM_SCRIPT_FALLBACK),
          customRevision(this.config.customCssFile, CUSTOM_STYLE_FALLBACK),
        ])
        const body = Buffer.from(JSON.stringify({
          protocol: 1,
          extensions: extensions.manifest(),
          legacy: { scriptRevision, styleRevision },
        }))
        // The ETag must cover extension content, not just the manifest body, so
        // editing mobile.js/css alone invalidates the client's cached manifest.
        const etag = `"${createHash('sha256').update(body).update(extensions.contentDigest()).digest('hex')}"`
        if (matchesIfNoneMatch(headerValue(request.headers, 'if-none-match'), etag)) {
          setSecurityHeaders(response, this.tlsEnabled); response.writeHead(304, { ETag: etag }); response.end(); return
        }
        setSecurityHeaders(response, this.tlsEnabled)
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.byteLength, ETag: etag })
        if (request.method === 'HEAD') response.end(); else response.end(body)
        return
      } finally {
        operation.release()
      }
    }
    if (targetInfo.kind === 'script' || targetInfo.kind === 'style' || targetInfo.kind === 'asset') {
      if (request.method !== 'GET' && request.method !== 'HEAD') throw new HttpError(405, 'method_not_allowed')
      const generation = extensionGeneration(new URLSearchParams(target.search).get('generation') ?? undefined)
      const operation = this.allocateRequest(authorization, response, {})
      try {
        const file = targetInfo.kind === 'script'
          ? await extensions.readClientFile(targetInfo.id, 'script', operation.signal, generation)
          : targetInfo.kind === 'style'
            ? await extensions.readClientFile(targetInfo.id, 'style', operation.signal, generation)
            : await extensions.readAsset(targetInfo.id, targetInfo.path ?? '', operation.signal, generation)
        const etag = `"${file.digest}"`
        if (matchesIfNoneMatch(headerValue(request.headers, 'if-none-match'), etag)) {
          setSecurityHeaders(response, this.tlsEnabled); response.writeHead(304, { ETag: etag }); response.end(); return
        }
        const contentType = targetInfo.kind === 'script'
          ? 'text/javascript; charset=utf-8'
          : targetInfo.kind === 'style' ? 'text/css; charset=utf-8' : extensionContentType(targetInfo.path ?? '')
        setSecurityHeaders(response, this.tlsEnabled)
        response.writeHead(200, { 'Content-Type': contentType, 'Content-Length': file.body.byteLength, ETag: etag })
        if (request.method === 'HEAD') response.end(); else response.end(file.body)
        return
      } finally {
        operation.release()
      }
    }
    if (targetInfo.kind === 'action') {
      if (request.method !== 'POST') throw new HttpError(405, 'method_not_allowed')
      const maximum = 1024 * 1024
      assertBoundedContentLength(request, maximum)
      const generation = extensionGeneration(headerValue(request.headers, EXTENSION_GENERATION_HEADER))
      const operation = this.allocateRequest(authorization, response, {})
      const abort = new AbortController()
      // Release bookkeeping before signalling, so a closed response can never pin a slot.
      response.once('close', () => { operation.release(); abort.abort() })
      const generationSignal = extensions.signal(targetInfo.id, generation)
      const onGenerationAbort = (): void => { abort.abort(); if (!response.destroyed) response.destroy() }
      generationSignal?.addEventListener('abort', onGenerationAbort, { once: true })
      try {
        const body = await readJsonObject(request, maximum)
        const result = await extensions.invoke(targetInfo.id, targetInfo.action, body, { signal: abort.signal, deviceId: authorization.deviceId }, generation)
        // Send exactly the bytes we measured, including for stateful toJSON hooks.
        let serialized: Buffer
        if (isPreparedJson(result)) {
          serialized = result.bytes
        } else {
          try { serialized = Buffer.from(JSON.stringify(result)) } catch { throw new MobileExtensionError('extension_failed', 'extension action failed', 500) }
        }
        if (serialized.byteLength > 4 * 1024 * 1024) throw new MobileExtensionError('extension_result_too_large', 'extension result is too large', 500)
        if (!response.headersSent && !response.destroyed) {
          setSecurityHeaders(response, this.tlsEnabled)
          response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': serialized.byteLength + 1 })
          response.write(serialized)
          response.end('\n')
        }
      } finally {
        generationSignal?.removeEventListener('abort', onGenerationAbort)
        abort.abort(); operation.release()
      }
      return
    }
    if (targetInfo.kind === 'route') {
      const method = request.method ?? 'GET'
      if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new HttpError(405, 'method_not_allowed')
      const hasBody = method !== 'GET' && method !== 'HEAD'
      if (hasBody) assertBoundedContentLength(request, this.config.maxBodyBytes)
      const generation = extensionGeneration(headerValue(request.headers, EXTENSION_GENERATION_HEADER))
      const operation = this.allocateRequest(authorization, response, {})
      const abort = new AbortController()
      // Release bookkeeping before signalling, so a closed response can never pin a slot.
      response.once('close', () => { operation.release(); abort.abort() })
      const generationSignal = extensions.signal(targetInfo.id, generation)
      const onGenerationAbort = (): void => { abort.abort(); if (!response.destroyed) response.destroy() }
      generationSignal?.addEventListener('abort', onGenerationAbort, { once: true })
      try {
        const body = hasBody ? await readBoundedBody(request, this.config.maxBodyBytes) : Buffer.alloc(0)
        const parsed = new URL(target.raw, this.address().origin)
        const routeRequest: MobileRouteRequest = {
          method, pathname: targetInfo.path, query: parsed.searchParams,
          headers: extensionRequestHeaders(request.headers), body, signal: abort.signal, deviceId: authorization.deviceId,
        }
        const result = await extensions.route(targetInfo.id, method, targetInfo.path, routeRequest, generation)
        await this.sendExtensionResponse(response, result, request.method === 'HEAD')
      } finally {
        generationSignal?.removeEventListener('abort', onGenerationAbort)
        abort.abort(); operation.release()
      }
    }
  }

  private async sendExtensionResponse(response: ServerResponse, result: MobileRouteResponse, head: boolean): Promise<void> {
    try {
      const status = result.status ?? 200
      if (!Number.isSafeInteger(status) || status < 200 || status > 599) {
        throw new MobileExtensionError('invalid_route_response', 'extension returned an invalid HTTP status', 500)
      }
      const contentType = result.contentType ?? 'application/octet-stream'
      if (contentType.length > 1024
        || !/^[\x20-\x7e]+$/u.test(contentType)
        || !/^[\w!#$&+.^-]+\/[\w!#$&+.^-]+(?:;[\x20-\x7e]*)?$/u.test(contentType)) {
        throw new MobileExtensionError('invalid_route_response', 'extension returned an invalid content type', 500)
      }
      const safeHeaders: Record<string, string> = {}
      for (const [name, value] of Object.entries(result.headers ?? {})) {
        if (!/^(?:content-disposition|cache-control|etag)$/iu.test(name) || /[\r\n]/u.test(value)) continue
        safeHeaders[name] = value
      }
      setSecurityHeaders(response, this.tlsEnabled)
      if (typeof result.body === 'string' || result.body instanceof Uint8Array) {
        const body = typeof result.body === 'string' ? Buffer.from(result.body) : Buffer.from(result.body)
        if (body.byteLength > 4 * 1024 * 1024) throw new MobileExtensionError('extension_result_too_large', 'extension response is too large', 500)
        response.writeHead(status, { ...safeHeaders, 'Content-Type': contentType, 'Content-Length': body.byteLength })
        if (head) response.end(); else response.end(body)
        return
      }
      response.writeHead(status, { ...safeHeaders, 'Content-Type': contentType })
      if (head) { result.body.destroy(); response.end(); return }
    } catch (error) {
      disposeLateExtensionResponse(result)
      throw error
    }
    await pipeline(result.body, new ByteLimitTransform(4 * 1024 * 1024), response)
  }

  /** Exchange DSH's process-local launch token for an authority-bound cookie kept inside this gateway. */
  private async upstreamCookieHeader(): Promise<string | undefined> {
    if (this.upstreamAuthenticatedUrl === undefined) return undefined
    if (this.upstreamCookie !== undefined
      && this.upstreamCookieExpiresAt > Date.now() + UPSTREAM_AUTH_REFRESH_MARGIN_MS) {
      return this.upstreamCookie
    }
    if (this.upstreamCookieTask !== undefined) return this.upstreamCookieTask
    const task = this.exchangeUpstreamCookie()
    this.upstreamCookieTask = task
    try {
      return await task
    } finally {
      if (this.upstreamCookieTask === task) this.upstreamCookieTask = undefined
    }
  }

  private async exchangeUpstreamCookie(): Promise<string> {
    const attempt = this.upstreamAuthDiagnostics.begin()
    let stage: UpstreamAuthEntry['stage'] = 'target'
    let outcome: UpstreamAuthOutcome = 'invalid-target'
    let status: number | undefined
    let timedOut = false
    try {
      const source = this.upstreamAuthenticatedUrl
      const authenticatedUrl = typeof source === 'function' ? source() : source
      if (authenticatedUrl === undefined) {
        outcome = 'target-unavailable'
        throw new HttpError(502, 'upstream_unavailable')
      }
      let target: URL
      try {
        target = new URL(authenticatedUrl)
      } catch {
        throw new HttpError(502, 'upstream_unavailable')
      }
      if (target.origin !== this.config.upstreamOrigin.origin || target.pathname !== '/'
        || target.hash !== '' || target.search === '') {
        throw new HttpError(502, 'upstream_unavailable')
      }
      stage = 'request'
      outcome = 'transport-error'
      const proxied = await new Promise<IncomingMessage>((resolve, reject) => {
        const upstreamRequest = requestHttp({
          protocol: 'http:',
          hostname: stripIpv6Brackets(this.config.upstreamOrigin.hostname),
          port: Number(this.config.upstreamOrigin.port),
          method: 'GET',
          path: `${target.pathname}${target.search}`,
          headers: {
            host: this.config.upstreamOrigin.host,
            accept: 'text/html',
            'accept-encoding': 'identity',
            'sec-fetch-mode': 'same-origin',
          },
          agent: false,
        })
        this.upstreamAuthRequest = upstreamRequest
        upstreamRequest.setTimeout(this.config.upstreamTimeoutMs, () => {
          timedOut = true
          upstreamRequest.destroy(new HttpError(504, 'upstream_timeout'))
        })
        upstreamRequest.once('response', resolve)
        upstreamRequest.once('error', reject)
        upstreamRequest.end()
      })
      stage = 'response'
      status = proxied.statusCode
      await new Promise<void>((resolve, reject) => {
        proxied.once('end', resolve)
        proxied.once('error', reject)
        proxied.resume()
      })
      if (status !== 303) {
        outcome = 'unexpected-status'
        throw new HttpError(502, 'upstream_unavailable')
      }
      stage = 'cookie'
      outcome = 'invalid-cookie'
      const setCookie = proxied.headers['set-cookie']?.[0]
      const pair = setCookie?.split(';', 1)[0]
      const maxAgeText = setCookie === undefined
        ? undefined
        : /(?:^|;\s*)Max-Age=(\d+)(?:;|$)/iu.exec(setCookie)?.[1]
      const maxAgeSeconds = maxAgeText === undefined ? Number.NaN : Number(maxAgeText)
      const expiresAt = Date.now() + maxAgeSeconds * 1000
      if (pair === undefined || pair.length > 4096
        || !UPSTREAM_COOKIE_PAIR.test(pair) || !Number.isSafeInteger(expiresAt)
        || maxAgeSeconds <= 0) {
        throw new HttpError(502, 'upstream_unavailable')
      }
      this.upstreamCookie = pair
      this.upstreamCookieExpiresAt = expiresAt
      // The upstream identity changed; drop cached catalogs keyed to the old
      // one and advance the revision so in-flight snapshots are not reused.
      this.#upstreamIdentityRevision += 1
      this.catalogCache?.noteIdentity(createHash('sha256').update(pair).digest('hex'))
      this.upstreamAuthDiagnostics.record(attempt, { outcome: 'accepted', stage, status })
      return pair
    } catch (error) {
      this.upstreamAuthDiagnostics.record(attempt, {
        outcome: timedOut || error instanceof HttpError && error.status === 504 ? 'timeout' : outcome,
        stage,
        ...(status === undefined ? {} : { status }),
      })
      if (error instanceof HttpError) throw error
      throw new HttpError(502, 'upstream_unavailable')
    } finally {
      this.upstreamAuthRequest?.destroy()
      this.upstreamAuthRequest = undefined
    }
  }

  /** List installed modules and resolve the next-open selection.
   * @param deviceId - Authenticated device identity; omitted for computer defaults.
   * @param callerSignal - Cancels catalog fetching when the admin request closes.
   * @returns The installed catalog and effective module selection.
   */
  describeClientModules(deviceId?: string, callerSignal?: AbortSignal): Promise<ClientModulePreferenceView> {
    return this.clientModulePreferenceOperation('describe', undefined, deviceId, callerSignal)
  }

  /** Measure optional catalog metadata without changing saved module selections.
   * @param deviceId - Authenticated device identity, or computer defaults when omitted.
   * @param callerSignal - Cancels measurement and drains its admitted requests.
   * @returns Current selections with the measurements completed within the budget.
   */
  measureClientModules(deviceId?: string, callerSignal?: AbortSignal): Promise<ClientModulePreferenceView> {
    return this.clientModulePreferenceOperation('measure', undefined, deviceId, callerSignal)
  }

  /** Persist a validated device override or computer default.
   * @param excluded - Untrusted module IDs to validate against the current boot graph.
   * @param deviceId - Authenticated device identity; omitted for computer defaults.
   * @param callerSignal - Cancels fetching and validation, not an atomic write already started.
   * @param revision - Catalog fingerprint the selection was computed against; a mismatch is rejected.
   * @returns The catalog and saved selection without reloading clients.
   */
  configureClientModules(excluded: unknown, deviceId?: string, callerSignal?: AbortSignal, revision?: string): Promise<ClientModulePreferenceView> {
    return this.clientModulePreferenceOperation('configure', excluded, deviceId, callerSignal, revision)
  }

  /** Reset one override without reloading connected clients.
   * @param deviceId - Authenticated device identity; omitted to reset computer defaults.
   * @param callerSignal - Cancels fetching and validation, not an atomic write already started.
   * @returns The catalog and inherited selection.
   */
  resetClientModules(deviceId?: string, callerSignal?: AbortSignal): Promise<ClientModulePreferenceView> {
    return this.clientModulePreferenceOperation('reset', undefined, deviceId, callerSignal)
  }

  /** Return cached metadata only; catalog reads and saves never start bundle probes. */
  private describeMobileModulesWithSizes(html: string): readonly ClientModuleEntry[] {
    const plan = parseMobileBootPlan(html)
    if (this.clientModuleMetadataRevision !== plan.parsed.rev) {
      this.clientModuleMetadataRevision = plan.parsed.rev
      this.clientModuleSizeCache.clear()
      this.clientModuleDescriptionCache.clear()
    }
    const urls = new Map(plan.entries.map(entry => [entry.id, entry.url]))
    const now = Date.now()
    return Object.freeze(describeMobileClientModules(html).map(entry => {
      const source = urls.get(entry.id)!
      const size = this.clientModuleSizeCache.get(source)
      const description = this.clientModuleDescriptionCache.get(`${entry.id}\0${source}`)
      return Object.freeze({ ...entry,
        ...(size === undefined || now - size.at >= CLIENT_MODULE_SIZE_TTL_MS ? {} : { bytes: size.bytes, gzipBytes: size.gzipBytes }),
        ...(description === undefined || now - description.at >= CLIENT_MODULE_SIZE_TTL_MS ? {} : { description: description.description }),
      })
    }))
  }

  /** Refresh metadata only after an explicit user action, with bounded concurrency. */
  private async measureMobileModules(html: string, signal: AbortSignal): Promise<void> {
    this.describeMobileModulesWithSizes(html)
    const queue = [...parseMobileBootPlan(html).entries].sort((left, right) => Number(right.id === MOBILE_LAYOUT_MODULE) - Number(left.id === MOBILE_LAYOUT_MODULE))
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < queue.length) {
        signal.throwIfAborted()
        const entry = queue[cursor++]!
        await this.upstreamBundleMeasurement(entry.url, signal).catch(error => {
          if (signal.aborted) throw error
        })
        signal.throwIfAborted()
        await this.installedModuleDescription(entry.id, entry.url, signal)
      }
    }
    await Promise.allSettled(Array.from({ length: Math.min(4, queue.length) }, worker))
    signal.throwIfAborted()
  }

  /**
   * Read the installed package description for one catalog module.
   *
   * This is best-effort package metadata lookup from the state directory's Node
   * resolution context and this plugin's dependencies. Unexported or unavailable
   * package metadata stays unknown; arbitrary paths and subpaths are not read.
   */
  private async installedModuleDescription(id: string, source: string, signal: AbortSignal): Promise<void> {
    if (!/^(?:@[a-z\d][a-z\d._-]*\/)?[a-z\d][a-z\d._-]*$/iu.test(id)) return
    const key = `${id}\0${source}`
    this.clientModuleDescriptionCache.delete(key)
    const resolvers = [createRequire(join(dirname(this.config.stateFile), 'package.json')), createRequire(import.meta.url)]
    for (const resolver of resolvers) {
      signal.throwIfAborted()
      try {
        const file = resolver.resolve(`${id}/package.json`)
        const information = await stat(file)
        if (!information.isFile() || information.size > 256 * 1024) continue
        const raw = await readFile(file, { encoding: 'utf8', signal })
        const description = sanitizeModuleDescription((JSON.parse(raw) as { description?: unknown }).description)
        signal.throwIfAborted()
        if (description !== undefined) {
          this.clientModuleDescriptionCache.set(key, { at: Date.now(), description })
          return
        }
      } catch (error) {
        if (signal.aborted) throw error
        // Package exports, missing metadata and unreadable files leave this description unknown.
      }
    }
  }

  /**
   * Measure one upstream bundle's source and gzipped size.
   *
   * Measurements are cached for ten minutes: the settings panel is opened rarely
   * and upstream bundle bytes only change on a plugin rebuild or host restart.
   */
  private async upstreamBundleMeasurement(
    source: string,
    signal: AbortSignal,
  ): Promise<{ bytes: number; gzipBytes: number } | undefined> {
    signal.throwIfAborted()
    this.clientModuleSizeCache.delete(source)
    if (source === MOBILE_LAYOUT_PATH) {
      const information = await stat(this.config.mobileLayoutFile)
      if (!information.isFile() || information.size > MAX_MOBILE_BOOT_ENTRY_BYTES) return undefined
      const body = await readFile(this.config.mobileLayoutFile, { signal })
      if (body.byteLength > MAX_MOBILE_BOOT_ENTRY_BYTES) return undefined
      const gzipBytes = (await gzipBuffer(body)).byteLength
      signal.throwIfAborted()
      this.clientModuleSizeCache.set(source, { at: Date.now(), bytes: body.byteLength, gzipBytes })
      return { bytes: body.byteLength, gzipBytes }
    }
    const target = upstreamPluginBundleUrl(source, this.config.upstreamOrigin)
    if (target === undefined) return undefined
    let upstreamRequest: ClientRequest | undefined
    let upstreamClosed: Promise<void> | undefined
    const abort = (): void => { upstreamRequest?.destroy(requestAbortedError()) }
    signal.addEventListener('abort', abort, { once: true })
    try {
      const upstreamCookie = await waitForRequestTask(this.upstreamCookieHeader(), signal)
      signal.throwIfAborted()
      const proxied = await new Promise<IncomingMessage>((resolve, reject) => {
        upstreamRequest = requestHttp({
          protocol: 'http:',
          hostname: stripIpv6Brackets(this.config.upstreamOrigin.hostname),
          port: Number(this.config.upstreamOrigin.port),
          method: 'GET',
          path: `${target.pathname}${target.search}`,
          headers: {
            host: this.config.upstreamOrigin.host,
            accept: 'text/javascript',
            'accept-encoding': 'identity',
            [MOBILE_BOOT_SIZE_PROBE_HEADER]: '1',
            ...(upstreamCookie === undefined ? {} : { cookie: upstreamCookie }),
          },
          agent: false,
        })
        const opened = upstreamRequest
        upstreamClosed = new Promise<void>(closed => { opened.once('close', () => { closed() }) })
        upstreamRequest.setTimeout(this.config.upstreamTimeoutMs, () => {
          upstreamRequest?.destroy(upstreamTimeoutError())
        })
        upstreamRequest.once('response', resolve)
        upstreamRequest.once('error', reject)
        upstreamRequest.end()
      })
      if (proxied.statusCode !== 200) {
        proxied.resume()
        return undefined
      }
      const chunks: Buffer[] = []
      let bytes = 0
      for await (const chunk of proxied) {
        signal.throwIfAborted()
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        bytes += buffer.byteLength
        if (bytes > MAX_MOBILE_BOOT_ENTRY_BYTES) return undefined
        chunks.push(buffer)
      }
      const body = Buffer.concat(chunks)
      const gzipBytes = (await gzipBuffer(body)).byteLength
      signal.throwIfAborted()
      this.clientModuleSizeCache.set(source, { at: Date.now(), bytes: body.byteLength, gzipBytes })
      return { bytes: body.byteLength, gzipBytes }
    } finally {
      signal.removeEventListener('abort', abort)
      upstreamRequest?.destroy()
      await upstreamClosed
    }
  }

  private async clientModulePreferenceOperation(
    kind: 'describe' | 'configure' | 'reset' | 'measure', excluded: unknown, deviceId?: string, callerSignal?: AbortSignal, revision?: string,
  ): Promise<ClientModulePreferenceView> {
    if (this.closing || !this.started) throw new HttpError(503, 'unavailable')
    if (kind === 'measure' && this.clientModuleMeasurementActive) throw new HttpError(429, 'busy')
    if (kind === 'measure') this.clientModuleMeasurementActive = true
    const controller = new AbortController()
    let measurementExpired = false
    const measurementTimer = kind === 'measure' ? setTimeout(() => {
      measurementExpired = true
      controller.abort()
    }, CLIENT_MODULE_MEASUREMENT_BUDGET_MS) : undefined
    const abort = (): void => controller.abort()
    if (callerSignal?.aborted === true) controller.abort()
    callerSignal?.addEventListener('abort', abort, { once: true })
    this.clientModuleOperations.add(controller)
    const task = (async (): Promise<ClientModulePreferenceView> => {
      let html = ''
      const validate = async (selection: readonly string[]): Promise<void> => {
        html = (await this.fetchAuthenticatedUpstreamIndex(controller.signal)).html
        try {
          // A page that stayed open across a plugin change computes "required only"
          // from a catalog that no longer exists. Refuse that write explicitly
          // instead of surfacing it as an unrelated required-module conflict.
          if (revision !== undefined && revision !== clientModuleCatalogRevision(describeMobileClientModules(html))) {
            throw new ClientModuleConflictError(
              'the module catalog changed since it was read; reread it and confirm the selection again',
              'client_module_catalog_changed',
            )
          }
          parseMobileBootPlan(html, selection)
        } catch (error) {
          if (error instanceof ClientModuleConflictError) throw error
          if (error instanceof ExcludedClientModulesError) throw new ClientModuleConflictError(error.message)
          throw new HttpError(502, 'upstream_unavailable')
        }
        controller.signal.throwIfAborted()
      }
      let selection
      if (kind === 'configure') {
        let ids: readonly string[]
        try { ids = parseExcludedClientModules(excluded) } catch { throw new HttpError(400, 'excluded_client_modules_invalid') }
        selection = await this.clientModulePreferences.configure(ids, deviceId, validate)
      } else if (kind === 'reset') selection = await this.clientModulePreferences.reset(deviceId, validate)
      else {
        html = (await this.fetchAuthenticatedUpstreamIndex(controller.signal)).html
        selection = await this.clientModulePreferences.read(deviceId)
      }
      controller.signal.throwIfAborted()
      try {
        const plan = parseMobileBootPlan(html)
        if (kind === 'measure') {
          try { await this.measureMobileModules(html, controller.signal) } catch (error) {
            if (!measurementExpired || callerSignal?.aborted === true || this.closing) throw error
          }
        }
        const entries = this.describeMobileModulesWithSizes(html)
        return Object.freeze({
          entries,
          revision: clientModuleCatalogRevision(entries),
          ...selection,
          ...(plan.batches === undefined ? { excludedClientModules: Object.freeze([]), defaultExcludedClientModules: Object.freeze([]) } : {}),
          reloadRequired: true,
        })
      } catch (error) {
        if (error instanceof HttpError) throw error
        throw new HttpError(502, 'upstream_unavailable')
      }
    })()
    this.clientModuleTasks.add(task)
    try { return await task } finally {
      clearTimeout(measurementTimer)
      if (kind === 'measure') this.clientModuleMeasurementActive = false
      callerSignal?.removeEventListener('abort', abort)
      this.clientModuleOperations.delete(controller)
      this.clientModuleTasks.delete(task)
    }
  }

  private async fetchAuthenticatedUpstreamIndex(
    signal: AbortSignal, incoming?: IncomingMessage,
  ): Promise<{ readonly html: string; readonly headers: IncomingHttpHeaders }> {
    signal.throwIfAborted()
    let upstreamRequest: ClientRequest | undefined
    const abort = (): void => { upstreamRequest?.destroy(requestAbortedError()) }
    signal.addEventListener('abort', abort, { once: true })
    try {
      const headers = incoming === undefined
        ? { host: this.config.upstreamOrigin.host, accept: 'text/html', 'accept-encoding': 'identity' }
        : sanitizeRequestHeaders(incoming, this.config.upstreamOrigin)
      const upstreamCookie = await waitForRequestTask(this.upstreamCookieHeader(), signal)
      signal.throwIfAborted()
      if (upstreamCookie !== undefined) headers.cookie = upstreamCookie
      headers['accept-encoding'] = 'identity'
      delete headers['if-none-match']
      delete headers['if-modified-since']
      const proxied = await new Promise<IncomingMessage>((resolve, reject) => {
        upstreamRequest = requestHttp({
          protocol: 'http:', hostname: stripIpv6Brackets(this.config.upstreamOrigin.hostname),
          port: Number(this.config.upstreamOrigin.port), method: 'GET', path: incoming?.url ?? '/', headers, agent: false,
        })
        upstreamRequest.setTimeout(this.config.upstreamTimeoutMs, () => { upstreamRequest?.destroy(new HttpError(504, 'upstream_timeout')) })
        upstreamRequest.once('response', resolve)
        upstreamRequest.once('error', reject)
        upstreamRequest.end()
      })
      if (proxied.statusCode !== 200) throw new HttpError(502, 'upstream_unavailable')
      const chunks: Buffer[] = []
      let bytes = 0
      for await (const chunk of proxied) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        bytes += buffer.byteLength
        if (bytes > 4 * 1024 * 1024) throw new HttpError(502, 'upstream_unavailable')
        chunks.push(buffer)
      }
      signal.throwIfAborted()
      return { html: Buffer.concat(chunks).toString('utf8'), headers: proxied.headers }
    } catch (error) {
      if (signal.aborted || error instanceof HttpError) throw error
      throw new HttpError(502, 'upstream_unavailable')
    } finally {
      signal.removeEventListener('abort', abort)
      upstreamRequest?.destroy()
    }
  }

  private async proxyMobileIndex(
    request: IncomingMessage,
    response: ServerResponse,
    authorization: SessionAuthorization,
    stockFrontend = false,
  ): Promise<void> {
    const holder: { request?: ClientRequest } = {}
    const operation = this.allocateRequest(authorization, response, holder)
    const onClose = (): void => { operation.abort(); operation.release() }
    response.once('close', onClose)
    try {
      const index = await this.fetchAuthenticatedUpstreamIndex(operation.signal, request)
      let body: Buffer
      if (stockFrontend) body = Buffer.from(ensureMobileGatewayMarker(index.html))
      else {
        const preference = await this.clientModulePreferences.read(authorization.deviceId)
        const excludedClientModules = preference.excludedClientModules
        try {
          const html = index.html
          const plan = parseMobileBootPlan(html, excludedClientModules)
          this.syncMobileBootRevision(plan.parsed.rev)
          const options = plan.rewrittenBatchEntries === undefined
            ? { excludedClientModules }
            : { ...await this.resolveMobileBootSizes(plan.rewrittenBatchEntries.flatMap(batch => batch.entries), operation.signal), excludedClientModules }
          const cookies = browserAuthCookies(request.headers.cookie)
          const csrfCookie = this.tlsEnabled && cookies.has(HOST_SESSION_COOKIE) ? HOST_CSRF_COOKIE : CSRF_COOKIE
          const viewId = randomBytes(16).toString('hex')
          const compatPath = await this.mobileCompatibilityUrl(operation.signal)
          const rewritten = rewriteMobileIndexWithBatch(html, { ...options, csrfCookie, viewId, compatPath })
          operation.signal.throwIfAborted()
          for (const batch of rewritten.batches) this.rememberMobileBootBatch(batch)
          if (rewritten.graphTransport) this.rememberMobileDocumentView(viewId, authorization, excludedClientModules)
          body = Buffer.from(rewritten.html)
        } catch (error) {
          if (error instanceof ExcludedClientModulesError) {
            const detail = error.message.replace(/[\r\n]/gu, ' ').slice(0, 512)
            if (detail !== this.lastModuleExclusionError) {
              this.lastModuleExclusionError = detail
              process.emitWarning(detail, { code: 'DSH_MOBILE_MODULE_EXCLUSION_INVALID' })
            }
            // Every source gets the same owned recovery document, including the
            // computer default (`source: 'plugin'`). A JSON error here is swapped
            // for a generic HTTP dialog by Android while the page that hosts the
            // module manager stays unreachable, so a stale profile-level exclusion
            // locked a paired App out with no way left to correct it. The recovery
            // action writes a device-level selection and leaves computer defaults,
            // other devices and installed plugins untouched, so it resolves any source.
            operation.signal.throwIfAborted()
            const locale = resolveAuthPageLocale(headerValue(request.headers, 'accept-language'))
            const recovery = Buffer.from(renderClientModuleRecoveryPage(locale))
            // A valid owned document uses 200 so Android does not replace its recovery action with a generic HTTP-error dialog.
            setSecurityHeaders(response, this.tlsEnabled)
            response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': recovery.byteLength })
            response.end(recovery)
            return
          }
          throw new HttpError(502, 'upstream_unavailable')
        }
      }
      operation.signal.throwIfAborted()
      const headers = sanitizeResponseHeaders(index.headers, new URL(request.url ?? '/', this.config.upstreamOrigin))
      delete headers['content-length']
      delete headers['content-encoding']
      delete headers.etag
      // The proxied GUI document: it must be able to frame its own surfaces.
      setSecurityHeaders(response, this.tlsEnabled, 'proxied')
      // The gateway assembles this document, so it does not pass through the
      // proxied-response compression path; compress it here for the same reason.
      const documentGzip = body.byteLength >= MIN_COMPRESSIBLE_DOCUMENT_BYTES
        && acceptsGzip(request.headers['accept-encoding'])
      const payload = documentGzip ? await gzipBuffer(body) : body
      operation.signal.throwIfAborted()
      const documentHeaders: OutgoingHttpHeaders = {
        ...headers,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': payload.byteLength,
      }
      addVaryAcceptEncoding(documentHeaders)
      if (documentGzip) {
        documentHeaders['Content-Encoding'] = 'gzip'
      }
      response.writeHead(200, documentHeaders)
      response.end(payload)
    } catch (error) {
      holder.request?.destroy()
      if (error instanceof HttpError) throw error
      if (response.headersSent) response.destroy()
      else throw new HttpError(502, 'upstream_unavailable')
    } finally {
      response.removeListener('close', onClose)
      operation.release()
    }
  }

  private removeMobileDocumentView(view: MobileDocumentView): void {
    if (this.mobileDocumentViews.get(view.id) !== view) return
    this.mobileDocumentViews.delete(view.id)
    for (const abort of view.abortStreams) abort()
    view.abortStreams.clear()
  }

  private rememberMobileDocumentView(id: string, authorization: SessionAuthorization, excluded: readonly string[]): void {
    for (const view of this.mobileDocumentViews.values()) {
      if (view.expiresAt <= Date.now()) this.removeMobileDocumentView(view)
    }
    const view = Object.freeze({ ...authorization, id, excludedClientModules: Object.freeze([...excluded]), abortStreams: new Set<() => void>() })
    this.mobileDocumentViews.set(id, view)
    while (this.mobileDocumentViews.size > this.config.maxSessions) {
      const oldest = this.mobileDocumentViews.values().next().value as MobileDocumentView | undefined
      if (oldest === undefined) break
      this.removeMobileDocumentView(oldest)
    }
  }

  private requireMobileDocumentView(id: string, authorization: SessionAuthorization, request: IncomingMessage): MobileDocumentView {
    const view = /^[a-f0-9]{32}$/u.test(id) ? this.mobileDocumentViews.get(id) : undefined
    const pathname = parseRequestTarget(request.url).decodedPathname
    if (view === undefined || view.expiresAt <= Date.now() || view.sessionKey !== authorization.sessionKey
      || view.deviceId !== authorization.deviceId || request.method !== 'GET'
      || (pathname !== '/plugins/events' && pathname !== MOBILE_CLIENT_GRAPH_PATH)
      || request.headers['transfer-encoding'] !== undefined
      || (request.headers['content-length'] !== undefined && Number(request.headers['content-length']) !== 0)) {
      throw new HttpError(409, 'mobile_document_view_invalid')
    }
    return view
  }

  private async projectMobileDocumentEvent(view: MobileDocumentView, value: unknown, signal: AbortSignal): Promise<unknown | undefined> {
    signal.throwIfAborted()
    if (this.mobileDocumentViews.get(view.id) !== view) throw new HttpError(409, 'mobile_document_view_invalid')
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(502, 'upstream_unavailable')
    const frame = value as Record<string, unknown>
    if (frame.type === 'rebuilt') {
      if (typeof frame.id !== 'string' || typeof frame.rev !== 'string') throw new HttpError(502, 'upstream_unavailable')
      return frame.id === MOBILE_LAYOUT_MODULE ? undefined : frame
    }
    if (frame.type !== 'graph' || frame.graph === null || typeof frame.graph !== 'object' || Array.isArray(frame.graph)) {
      throw new HttpError(502, 'upstream_unavailable')
    }
    return { ...frame, graph: await this.projectMobileDocumentGraph(view,
      parseMobileBootGraph(JSON.stringify(frame.graph), view.excludedClientModules), signal) }
  }

  /** Refresh only a live dedicated document, never a client-supplied graph. */
  private async serveMobileClientGraph(view: MobileDocumentView, response: ServerResponse, authorization: SessionAuthorization): Promise<void> {
    const operation = this.allocateRequest(authorization, response, {})
    const abort = (): void => { operation.abort() }
    response.once('close', abort)
    try {
      const { html } = await this.fetchAuthenticatedUpstreamIndex(operation.signal)
      const plan = parseMobileBootPlan(html, view.excludedClientModules)
      const graph = await this.projectMobileDocumentGraph(view, plan, operation.signal)
      sendJson(response, 200, graph, this.tlsEnabled)
    } catch (error) {
      if (operation.signal.aborted) return
      if (error instanceof HttpError) throw error
      throw new HttpError(502, 'upstream_unavailable')
    } finally {
      response.removeListener('close', abort)
      operation.release()
    }
  }

  private async projectMobileDocumentGraph(view: MobileDocumentView, plan: MobileBootGraphPlan, signal: AbortSignal): Promise<unknown> {
    this.syncMobileBootRevision(plan.parsed.rev)
    const options = plan.rewrittenBatchEntries === undefined ? {}
      : await this.resolveMobileBootSizes(plan.rewrittenBatchEntries.flatMap(batch => batch.entries), signal)
    const projected = projectMobileBootGraph(plan, options)
    if (!projected.graphTransport) throw new HttpError(502, 'upstream_unavailable')
    signal.throwIfAborted()
    if (this.mobileDocumentViews.get(view.id) !== view || view.expiresAt <= Date.now()) {
      throw new HttpError(409, 'mobile_document_view_invalid')
    }
    for (const batch of projected.batches) this.rememberMobileBootBatch(batch)
    return plan.parsed
  }

  private removeMobileBootBatch(key: string): void {
    const stored = this.mobileBootBatches.get(key)
    if (stored === undefined) return
    this.mobileBootBatches.delete(key)
    stored.assembly?.controller.abort()
  }

  private clearMobileBootBatches(): void {
    for (const stored of this.mobileBootBatches.values()) stored.assembly?.controller.abort()
    this.mobileBootBatches.clear()
  }

  /** A changed upstream boot revision invalidates both batch bodies and measured entry sizes. */
  private syncMobileBootRevision(revision: string): void {
    if (this.mobileBootRevision === revision) return
    this.mobileBootRevision = revision
    this.clearMobileBootBatches()
    this.bootEntrySizeCache.clear()
  }

  /**
   * Enforce the idle TTL and the total assembled-body budget. Eviction releases the
   * body while retaining the plan, so a later request can re-assemble it.
   */
  private trimMobileBootBatchCache(): void {
    const now = Date.now()
    let bytes = 0
    for (const [key, stored] of this.mobileBootBatches) {
      if (stored.assembly === undefined && now - stored.lastAccessAt > MOBILE_BOOT_BATCH_TTL_MS) {
        this.removeMobileBootBatch(key)
        continue
      }
      if (stored.body !== undefined) bytes += stored.body.byteLength
    }
    for (const stored of this.mobileBootBatches.values()) {
      if (bytes <= MAX_MOBILE_BOOT_BATCH_CACHE_BYTES) break
      if (stored.body === undefined) continue
      bytes -= stored.body.byteLength
      delete stored.body
      delete stored.etag
      delete stored.layoutMtimeMs
    }
  }

  private rememberMobileBootBatch(plan: MobileBootBatchPlan): void {
    this.trimMobileBootBatchCache()
    const existing = this.mobileBootBatches.get(plan.key)
    this.mobileBootBatches.delete(plan.key)
    const stored = existing ?? { plan, lastAccessAt: 0 }
    stored.lastAccessAt = Date.now()
    this.mobileBootBatches.set(plan.key, stored)
    while (this.mobileBootBatches.size > MAX_MOBILE_BOOT_BATCHES) {
      const oldest = this.mobileBootBatches.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.removeMobileBootBatch(oldest)
    }
  }

  private bootEntrySizeCacheKey(source: string, rev?: string): string {
    return rev === undefined ? source : `${rev}\u0000${source}`
  }

  private cachedBootEntrySize(source: string, rev?: string): number | undefined {
    const key = this.bootEntrySizeCacheKey(source, rev)
    const cached = this.bootEntrySizeCache.get(key)
    if (cached === undefined) return undefined
    if (rev === undefined && Date.now() - cached.at >= MOBILE_BOOT_SIZE_CACHE_TTL_MS) {
      this.bootEntrySizeCache.delete(key)
      return undefined
    }
    // Refresh LRU position on every hit.
    this.bootEntrySizeCache.delete(key)
    this.bootEntrySizeCache.set(key, cached)
    return cached.size
  }

  private rememberBootEntrySize(source: string, rev: string | undefined, size: number): void {
    if (size <= 0) return
    const key = this.bootEntrySizeCacheKey(source, rev)
    for (const [entryKey, entry] of this.bootEntrySizeCache) {
      if (entry.source === source && entryKey !== key) this.bootEntrySizeCache.delete(entryKey)
    }
    this.bootEntrySizeCache.delete(key)
    this.bootEntrySizeCache.set(key, { size, at: Date.now(), source, ...(rev === undefined ? {} : { rev }) })
    while (this.bootEntrySizeCache.size > MAX_MOBILE_BOOT_SIZE_CACHE_ENTRIES) {
      const oldest = this.bootEntrySizeCache.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.bootEntrySizeCache.delete(oldest)
    }
  }

  /**
   * Determine which layout-batch entries can share a merged boot batch and which
   * must pass through. An entry at or above the per-entry cap, or one whose size
   * could not be probed, keeps its own upstream `/plugins` row: a merged batch
   * cannot carry it, and an unknown bundle must not risk the whole batch.
   */
  private async resolveMobileBootSizes(
    planEntries: readonly MobileBootBatchEntry[],
    signal?: AbortSignal,
  ): Promise<{ sizes: Map<string, number>; passThrough: Set<string> }> {
    const sizes = new Map<string, number>()
    const passThrough = new Set<string>()
    const candidates = planEntries.filter(entry => entry.id !== MOBILE_LAYOUT_MODULE && entry.url !== MOBILE_GRAPH_FOLLOWER_PATH
      && upstreamPluginBundleUrl(entry.url, this.config.upstreamOrigin) !== undefined)
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < candidates.length) {
        signal?.throwIfAborted()
        const index = cursor++
        const entry = candidates[index]!
        const source = entry.url
        const size = await this.upstreamBundleSize(source, signal, entry.rev)
        if (size === undefined || size <= 0 || size >= MAX_MOBILE_BOOT_ENTRY_BYTES) passThrough.add(source)
        else sizes.set(source, size)
      }
    }
    const settled = await Promise.allSettled(Array.from({ length: Math.min(8, candidates.length) }, worker))
    const failed = settled.find(result => result.status === 'rejected')
    if (failed?.status === 'rejected') throw failed.reason
    return { sizes, passThrough }
  }

  /**
   * Measure one upstream bundle by reading its body. The upstream serves
   * `/plugins` bundles as chunked streams without a Content-Length, so a probe
   * counts bytes; it aborts instantly past the per-entry cap. Measurements are
   * cached until that revision changes; unrevisioned probes keep the short window.
   */
  private async upstreamBundleSize(source: string, signal?: AbortSignal, rev?: string): Promise<number | undefined> {
    signal?.throwIfAborted()
    const target = upstreamPluginBundleUrl(source, this.config.upstreamOrigin)
    if (target === undefined) return undefined
    const cachedSize = this.cachedBootEntrySize(source, rev)
    if (cachedSize !== undefined) return cachedSize
    let upstreamRequest: ClientRequest | undefined
    let upstreamClosed: Promise<void> | undefined
    const abort = (): void => { upstreamRequest?.destroy(requestAbortedError()) }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      const upstreamCookie = signal === undefined
        ? await this.upstreamCookieHeader()
        : await waitForRequestTask(this.upstreamCookieHeader(), signal)
      signal?.throwIfAborted()
      const proxied = await new Promise<IncomingMessage>((resolve, reject) => {
        upstreamRequest = requestHttp({
          protocol: 'http:',
          hostname: stripIpv6Brackets(this.config.upstreamOrigin.hostname),
          port: Number(this.config.upstreamOrigin.port),
          method: 'GET',
          path: `${target.pathname}${target.search}`,
          headers: {
            host: this.config.upstreamOrigin.host,
            accept: 'text/javascript',
            'accept-encoding': 'identity',
            [MOBILE_BOOT_SIZE_PROBE_HEADER]: '1',
            ...(upstreamCookie === undefined ? {} : { cookie: upstreamCookie }),
          },
          agent: false,
        })
        const opened = upstreamRequest
        upstreamClosed = new Promise<void>(closed => { opened.once('close', () => { closed() }) })
        upstreamRequest.setTimeout(this.config.upstreamTimeoutMs, () => {
          upstreamRequest?.destroy(upstreamTimeoutError())
        })
        upstreamRequest.once('response', resolve)
        upstreamRequest.once('error', reject)
        upstreamRequest.end()
      })
      if (proxied.statusCode !== 200) {
        proxied.resume()
        return undefined
      }
      const size = await new Promise<number | undefined>((resolve, reject) => {
        let bytes = 0
        proxied.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > MAX_MOBILE_BOOT_ENTRY_BYTES) {
            proxied.destroy()
            resolve(undefined)
          }
        })
        proxied.once('end', () => resolve(bytes))
        proxied.once('error', reject)
      })
      if (size === undefined) return undefined
      this.rememberBootEntrySize(source, rev, size)
      return size
    } catch (error) {
      if (signal?.aborted === true) throw error
      return undefined
    } finally {
      signal?.removeEventListener('abort', abort)
      upstreamRequest?.destroy()
      await upstreamClosed
    }
  }

  /**
   * Name the compatibility bundle by content, so a reload asks for it by revision.
   *
   * The digest is computed from the bytes on every page load rather than memoised on
   * a modification-time signature: an edit that keeps the length and restores the
   * timestamp (a build step preserving mtime, a same-size patch) is invisible to such
   * a signature, and the document would then name a revision the route refuses with
   * `404` — losing the shim exactly on the old WebViews it exists for. Hashing the
   * ~78 KB bundle costs far less than the page load it belongs to.
   *
   * A missing bundle keeps the plain path, where the route reports the usual `503`
   * instead of handing the document a URL that cannot exist.
   */
  private async mobileCompatibilityUrl(signal: AbortSignal): Promise<string> {
    try {
      const body = await readFile(this.config.mobileCompatibilityFile, { signal })
      return mobileCompatibilityRevisionPath(createHash('sha256').update(body).digest('hex'))
    } catch (error) {
      if (signal.aborted) throw error
      return MOBILE_COMPAT_PATH
    }
  }

  private async serveMobileBootBatch(
    key: string,
    request: IncomingMessage,
    response: ServerResponse,
    authorization: SessionAuthorization,
  ): Promise<void> {
    if (request.method !== 'GET' && request.method !== 'HEAD') throw new HttpError(405, 'method_not_allowed')
    const stored = this.mobileBootBatches.get(key)
    if (stored === undefined) throw new HttpError(404, 'not_found')
    if (Date.now() - stored.lastAccessAt > MOBILE_BOOT_BATCH_TTL_MS) {
      this.removeMobileBootBatch(key)
      throw new HttpError(404, 'not_found')
    }
    stored.lastAccessAt = Date.now()
    this.mobileBootBatches.delete(key)
    this.mobileBootBatches.set(key, stored)
    const operation = this.allocateRequest(authorization, response, {})
    response.once('close', operation.abort)
    try {
      const layoutStat = await stat(this.config.mobileLayoutFile)
      if (this.mobileBootBatches.get(key) !== stored) throw new HttpError(404, 'not_found')
      let assembled: AssembledMobileBootBatch
      if (stored.body !== undefined && stored.etag !== undefined && stored.layoutMtimeMs === layoutStat.mtimeMs) {
        assembled = { body: stored.body, etag: stored.etag }
      } else {
        operation.signal.throwIfAborted()
        const assembly = stored.assembly ?? this.startMobileBootBatchAssembly(stored, layoutStat.mtimeMs)
        try {
          assembled = await waitForRequestTask(assembly.task, operation.signal)
        } catch (error) {
          // A revision change, cache clear, TTL eviction or close removed this
          // batch while it was assembling; answer that cleanly instead of a 500.
          if (this.mobileBootBatches.get(key) !== stored) throw new HttpError(404, 'not_found')
          throw error
        }
      }
      // The stored entry must still be the live one; a body/etag trimmed under
      // the byte budget does not invalidate the result this request just obtained.
      if (this.mobileBootBatches.get(key) !== stored) {
        throw new HttpError(404, 'not_found')
      }
      const compressed = acceptsGzip(request.headers['accept-encoding'])
      const etag = `"${compressed ? `${assembled.etag}-gzip` : assembled.etag}"`
      if (matchesIfNoneMatch(headerValue(request.headers, 'if-none-match'), etag)) {
        setSecurityHeaders(response, this.tlsEnabled)
        response.writeHead(304, { ETag: etag, 'Cache-Control': 'private, max-age=30, must-revalidate', Vary: 'Accept-Encoding' })
        response.end()
        return
      }
      // Only one representation is resident: gzip on demand for callers that accept it.
      const body = compressed ? await gzipBuffer(assembled.body) : assembled.body
      const headers: OutgoingHttpHeaders = {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Content-Length': body.byteLength,
        'Cache-Control': 'private, max-age=30, must-revalidate',
        ETag: etag,
      }
      if (compressed) headers['Content-Encoding'] = 'gzip'
      addVaryAcceptEncoding(headers)
      setSecurityHeaders(response, this.tlsEnabled)
      response.writeHead(200, headers)
      if (request.method === 'HEAD') response.end()
      else response.end(body)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(503, 'mobile_frontend_unavailable')
      throw error
    } finally {
      response.removeListener('close', operation.abort)
      operation.release()
    }
  }

  private startMobileBootBatchAssembly(stored: StoredMobileBootBatch, layoutMtimeMs: number): MobileBootBatchAssembly {
    const controller = new AbortController()
    const task = (async (): Promise<AssembledMobileBootBatch> => {
      const body = await this.assembleMobileBootBatch(stored.plan, controller.signal)
      // A revision change, clear or eviction removed this entry while assembling;
      // fail explicitly instead of returning a body whose etag would never be stored.
      if (this.mobileBootBatches.get(stored.plan.key) !== stored) throw new HttpError(404, 'not_found')
      const etag = createHash('sha256').update(body).digest('hex')
      stored.body = body
      stored.etag = etag
      stored.layoutMtimeMs = layoutMtimeMs
      stored.lastAccessAt = Date.now()
      // Move to the MRU position before trimming so this freshly assembled batch is
      // not evicted ahead of older entries when the cache is over its byte budget.
      this.mobileBootBatches.delete(stored.plan.key)
      this.mobileBootBatches.set(stored.plan.key, stored)
      this.trimMobileBootBatchCache()
      return { body, etag }
    })()
    const assembly = Object.freeze({ controller, task })
    stored.assembly = assembly
    void task.then(
      () => { if (stored.assembly === assembly) delete stored.assembly },
      () => { if (stored.assembly === assembly) delete stored.assembly },
    )
    return assembly
  }

  private async assembleMobileBootBatch(plan: MobileBootBatchPlan, signal: AbortSignal): Promise<Buffer> {
    const bodies = new Array<Buffer>(plan.entries.length)
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < plan.entries.length) {
        const index = cursor++
        const entry = plan.entries[index]!
        bodies[index] = entry.id === MOBILE_LAYOUT_MODULE
          ? await readFile(this.config.mobileLayoutFile, { signal })
           : entry.url === MOBILE_GRAPH_FOLLOWER_PATH
             ? await readFile(this.config.mobileGraphFollowerFile, { signal })
          : await this.readUpstreamClientBundleWithRetry(entry.url, signal)
        const body = bodies[index]!
        if (body.byteLength > MAX_MOBILE_BOOT_ENTRY_BYTES) throw new HttpError(502, 'upstream_unavailable')
        // Reuse the bytes just read for later size resolution instead of probing again.
        if (entry.id !== MOBILE_LAYOUT_MODULE && entry.url !== MOBILE_GRAPH_FOLLOWER_PATH) {
          this.rememberBootEntrySize(entry.url, entry.rev, body.byteLength)
        }
      }
    }
    // Three workers keep the fan-out gentle: the upstream resets a fraction of
    // connections when this many entries are pulled at once, and every reset
    // used to fail the whole batch.
    await Promise.all(Array.from({ length: Math.min(3, plan.entries.length) }, worker))
    const total = bodies.reduce((bytes, body) => bytes + body.byteLength + MOBILE_BOOT_SEPARATOR_BYTES, 0)
    if (total > MAX_MOBILE_BOOT_BATCH_BYTES) throw new HttpError(502, 'upstream_unavailable')
    return Buffer.concat(bodies.flatMap(body => [body, Buffer.from('\n;\n')]))
  }

  /**
   * Read one upstream bundle, retrying transient connection failures.
   *
   * Assembling a batch fans out over every client entry, and the upstream
   * resets a fraction of those connections before sending a byte
   * (`read ECONNRESET`, recv=0) — randomly, on any entry, at any concurrency.
   * A single such reset used to fail the whole batch with 502
   * `upstream_unavailable`, surfacing in the browser as "bundle script
   * /mobile-access/mobile-boot/<hash>.js failed to load". Retrying recovers
   * every observed reset; a genuine upstream error still fails.
   */
  private async readUpstreamClientBundleWithRetry(source: string, signal: AbortSignal): Promise<Buffer> {
    for (let attempt = 1; attempt <= MOBILE_BOOT_UPSTREAM_ATTEMPTS; attempt++) {
      signal.throwIfAborted()
      try {
        return await this.readUpstreamClientBundle(source, signal)
      } catch (error) {
        if (signal.aborted) throw error
        if (!isTransientUpstreamError(error)) throw error
        if (attempt === MOBILE_BOOT_UPSTREAM_ATTEMPTS) throw new HttpError(502, 'upstream_unavailable')
        await waitForAbortableDelay(MOBILE_BOOT_RETRY_DELAY_MS * attempt, signal)
      }
    }
    throw new HttpError(502, 'upstream_unavailable')
  }

  private async readUpstreamClientBundle(source: string, signal: AbortSignal): Promise<Buffer> {
    signal.throwIfAborted()
    const target = upstreamPluginBundleUrl(source, this.config.upstreamOrigin)
    if (target === undefined) throw new HttpError(502, 'upstream_unavailable')
    let upstreamRequest: ClientRequest | undefined
    const aborted = (): void => { upstreamRequest?.destroy(new Error('request aborted')) }
    signal.addEventListener('abort', aborted, { once: true })
    try {
      const upstreamCookie = await this.upstreamCookieHeader()
      signal.throwIfAborted()
      const proxied = await new Promise<IncomingMessage>((resolve, reject) => {
        upstreamRequest = requestHttp({
          protocol: 'http:',
          hostname: stripIpv6Brackets(this.config.upstreamOrigin.hostname),
          port: Number(this.config.upstreamOrigin.port),
          method: 'GET',
          path: `${target.pathname}${target.search}`,
          headers: {
            host: this.config.upstreamOrigin.host,
            accept: 'text/javascript',
            'accept-encoding': 'identity',
            ...(upstreamCookie === undefined ? {} : { cookie: upstreamCookie }),
          },
          agent: false,
        })
        upstreamRequest.setTimeout(this.config.upstreamTimeoutMs, () => {
          upstreamRequest?.destroy(upstreamTimeoutError())
        })
        upstreamRequest.once('response', resolve)
        upstreamRequest.once('error', reject)
        upstreamRequest.end()
      })
      if ((proxied.statusCode ?? 502) !== 200) throw new HttpError(502, 'upstream_unavailable')
      const chunks: Buffer[] = []
      let bytes = 0
      for await (const chunk of proxied) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        bytes += buffer.byteLength
        if (bytes > MAX_MOBILE_BOOT_ENTRY_BYTES) throw new HttpError(502, 'upstream_unavailable')
        chunks.push(buffer)
      }
      return Buffer.concat(chunks)
    } catch (error) {
      if (error instanceof HttpError) throw error
      if (signal.aborted || isTransientUpstreamError(error)) throw error
      throw new HttpError(502, 'upstream_unavailable')
    } finally {
      signal.removeEventListener('abort', aborted)
      upstreamRequest?.destroy()
    }
  }

  private allocateRequest(
    authorization: SessionAuthorization,
    response: ServerResponse,
    upstream: { request?: ClientRequest },
  ): { id: number; signal: AbortSignal; abort: () => void; release: () => void } {
    if (this.closing || response.destroyed || response.writableEnded) throw requestAbortedError()
    if (this.activeRequests.size >= this.config.maxActiveRequests) throw new HttpError(429, 'busy')
    const id = this.nextOperationId++
    const controller = new AbortController()
    const abort = (): void => {
      controller.abort()
      upstream.request?.destroy()
      if (!response.destroyed) response.destroy()
    }
    const timer = setTimeout(abort, Math.max(1, authorization.expiresAt - Date.now()))
    timer.unref()
    this.activeRequests.set(id, Object.freeze({ ...authorization, abort, timer }))
    return {
      id,
      signal: controller.signal,
      abort,
      release: () => {
        const entry = this.activeRequests.get(id)
        if (entry !== undefined) clearTimeout(entry.timer)
        this.activeRequests.delete(id)
      },
    }
  }

  /** Read one bounded request body verbatim; the caller owns replaying it upstream. */
  private readRequestBody(request: IncomingMessage, limitBytes: number): Promise<Buffer> {
    const declared = request.headers['content-length']
    if (declared !== undefined && (!/^\d+$/u.test(declared) || Number(declared) > limitBytes)) {
      throw new HttpError(413, 'payload_too_large')
    }
    return new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = []
      let received = 0
      let failed = false
      request.on('data', (chunk: Buffer) => {
        if (failed) return
        received += chunk.length
        if (received > limitBytes) {
          failed = true
          reject(new HttpError(413, 'payload_too_large'))
          // Drain rather than destroy so the ordinary JSON error can be delivered.
          request.resume()
          return
        }
        chunks.push(chunk)
      })
      request.once('end', () => { if (!failed) resolve(Buffer.concat(chunks)) })
      request.once('error', error => { if (!failed) reject(error) })
    })
  }

  /** One gateway-owned catalog fill: its own socket, rpcId, deadline and byte cap. */
  private async catalogFill(input: Readonly<{
    method: CatalogMethod
    upstream: { cookieHeader: string | undefined }
  }>): Promise<CatalogFillOutcome> {
    const rpcId = `dsh-mobile-catalog-${randomUUID()}`
    const body = JSON.stringify({ type: 'client-request', rpcId, method: input.method, payload: { args: {} } })
    return await new Promise<CatalogFillOutcome>(resolve => {
      let settled = false
      let upstreamRequest!: ClientRequest
      const finish = (outcome: CatalogFillOutcome): void => {
        if (settled) return
        settled = true
        clearTimeout(absoluteDeadline)
        this.#catalogFills.delete(upstreamRequest)
        resolve(outcome)
      }
      upstreamRequest = requestHttp({
        protocol: 'http:',
        hostname: stripIpv6Brackets(this.config.upstreamOrigin.hostname),
        port: Number(this.config.upstreamOrigin.port),
        method: 'POST',
        path: `/api/${input.method}`,
        headers: {
          host: this.config.upstreamOrigin.host,
          'content-type': 'application/json',
          accept: 'application/json',
          'accept-encoding': 'identity',
          'content-length': String(Buffer.byteLength(body)),
          ...(input.upstream.cookieHeader === undefined ? {} : { cookie: input.upstream.cookieHeader }),
        },
        agent: false,
      }, response => {
        const status = response.statusCode ?? 0
        const rawContentType = String(response.headers['content-type'] ?? '')
        const mediaType = rawContentType.split(';', 1)[0]?.trim().toLowerCase()
        const charset = /charset\s*=\s*([^;]+)/iu.exec(rawContentType)?.[1]?.trim().toLowerCase()
        if (status !== 200
          || mediaType !== 'application/json'
          || (charset !== undefined && charset !== 'utf-8' && charset !== 'utf8')
          || response.headers['set-cookie'] !== undefined
          || (response.headers['content-encoding'] !== undefined && response.headers['content-encoding'] !== 'identity')) {
          // The body is unusable and nothing consumes it: tear the socket down
          // so the flight's accounting matches the settled upstream operation.
          response.destroy()
          finish({ shareable: false })
          return
        }
        const chunks: Buffer[] = []
        let received = 0
        let overflowed = false
        response.on('data', (chunk: Buffer) => {
          if (overflowed) return
          received += chunk.length
          if (received > DEFAULT_CATALOG_CACHE_LIMITS.maxEntryBytes) {
            overflowed = true
            response.destroy()
            return
          }
          chunks.push(chunk)
        })
        response.once('end', () => {
          if (overflowed) {
            finish({ shareable: false })
            return
          }
          try {
            const envelopeJson = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
            JSON.parse(envelopeJson)
            finish({ shareable: true, envelopeJson, upstreamRpcId: rpcId })
          } catch {
            finish({ shareable: false })
          }
        })
        response.once('error', () => finish({ shareable: false }))
        // Destroyed responses (byte-cap abort, socket loss) may close without error.
        response.once('close', () => finish({ shareable: false }))
      })
      // Absolute deadline: a trickling or stalled response must not hold a
      // fill slot indefinitely; the socket-level timeout below is only secondary.
      const absoluteDeadline = setTimeout(() => {
        upstreamRequest.destroy(new Error('catalog fill deadline'))
      }, this.config.upstreamTimeoutMs)
      upstreamRequest.setTimeout(this.config.upstreamTimeoutMs, () => {
        upstreamRequest.destroy(new Error('catalog fill idle timeout'))
      })
      upstreamRequest.once('error', () => finish({ shareable: false }))
      this.#catalogFills.add(upstreamRequest)
      upstreamRequest.end(body)
    })
  }

  /**
   * Serve one eligible catalog request from the SWR cache.
   * @returns true when the response was committed here; false for the ordinary path.
   */
  private async serveCatalogCache(
    eligible: Readonly<{ method: CatalogMethod; rpcId: string }>,
    request: IncomingMessage,
    response: ServerResponse,
    authorization: SessionAuthorization,
  ): Promise<boolean> {
    const cache = this.catalogCache
    if (cache === undefined) return false
    const operation = this.allocateRequest(authorization, response, {})
    const onClose = (): void => {
      operation.abort()
      operation.release()
    }
    response.once('close', onClose)
    try {
      // Snapshot the upstream identity after body acquisition, immediately
      // before cache access; fills use exactly this cookie. A renewal that
      // lands while the snapshot is being taken supersedes it — take the
      // ordinary path rather than serve or fill under a retired identity.
      // The gateway's first exchange acquires (not replaces) the identity,
      // so it does not invalidate the waiting snapshot.
      const snapshotRevision = this.#upstreamIdentityRevision
      const hadIdentityBefore = this.upstreamCookie !== undefined
      const cookieHeader = await waitForRequestTask(this.upstreamCookieHeader(), operation.signal)
      operation.signal.throwIfAborted()
      const superseded = hadIdentityBefore && snapshotRevision !== this.#upstreamIdentityRevision
      if (response.destroyed || superseded) return false
      const identityDigest = createHash('sha256').update(cookieHeader ?? 'none').digest('hex')
      cache.noteIdentity(identityDigest)
      const result: CatalogServeResult = await cache.serve({
        method: eligible.method,
        rpcId: eligible.rpcId,
        identityDigest,
        upstream: { cookieHeader },
      })
      operation.signal.throwIfAborted()
      if (result.kind === 'passthrough' || !cache.canCommit(result) || response.destroyed) return false
      const payload = Buffer.from(result.body, 'utf8')
      const headers: OutgoingHttpHeaders = {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        [CATALOG_CACHE_MARKER]: result.kind,
      }
      let body = payload
      if (acceptsGzip(request.headers['accept-encoding']) && payload.length >= MIN_COMPRESSIBLE_BYTES) {
        body = await gzipBuffer(payload)
        headers['content-encoding'] = 'gzip'
        addVaryAcceptEncoding(headers)
      }
      // Asynchronous preparation may straddle an invalidation: recheck the
      // generation and age immediately before committing response bytes.
      if (!cache.canCommit(result) || response.destroyed) return false
      headers['content-length'] = body.length
      setSecurityHeaders(response, this.tlsEnabled, 'proxied')
      response.writeHead(200, headers)
      response.end(body)
      return true
    } finally {
      response.removeListener('close', onClose)
      operation.release()
    }
  }

  /**
   * Proxy one request, retrying transient failures for plugin and asset GETs.
   * Only bodyless GETs can be replayed, before response headers reach the client.
   * One request slot and cancellation signal cover attempts and backoff together.
   * API requests and requests with bodies are forwarded once.
   */
  private async proxyHttp(
    request: IncomingMessage,
    response: ServerResponse,
    authorization: SessionAuthorization,
    documentView?: MobileDocumentView,
    bodyOverride?: Buffer,
  ): Promise<void> {
    const declared = request.headers['content-length']
    if (declared !== undefined && (!/^\d+$/u.test(declared) || Number(declared) > this.config.maxBodyBytes)) {
      throw new HttpError(413, 'payload_too_large')
    }
    const replayable = request.method === 'GET'
      && request.headers['transfer-encoding'] === undefined
      && (declared === undefined || Number(declared) === 0)
      && (request.url?.split('?', 1)[0]?.startsWith('/plugins/') === true
        || request.url?.split('?', 1)[0]?.startsWith('/assets/') === true)
    const holder: { request?: ClientRequest } = {}
    const operation = this.allocateRequest(authorization, response, holder)
    documentView?.abortStreams.add(operation.abort)
    const onClose = (): void => {
      if (documentView === undefined) operation.release()
      operation.abort()
    }
    response.once('close', onClose)
    const startedAt = performance.now()
    const latencyPath = boundedApiPath(request.url)
    // The client's wait ends when the response closes: a completed body or an
    // aborted read. Sampling only completed streams would hide the timeouts this
    // diagnostic exists to explain, so the close listener records both.
    if (latencyPath !== undefined) {
      response.once('close', () => {
        this.apiLatency.record({
          method: request.method,
          path: latencyPath,
          status: response.headersSent ? response.statusCode : 0,
          durationMs: performance.now() - startedAt,
        })
      })
    }
    // The HTTP parser accepts no payload without Content-Length or Transfer-Encoding.
    // Draining a bodyless GET once keeps its IncomingMessage out of retry pipelines.
    if (replayable) request.resume()
    try {
      const attempts = replayable ? MOBILE_BOOT_UPSTREAM_ATTEMPTS : 1
      for (let attempt = 1; attempt <= attempts; attempt++) {
        operation.signal.throwIfAborted()
        try {
          await this.proxyHttpOnce(request, response, holder, operation.signal, replayable, documentView, bodyOverride)
          return
        } catch (error) {
          if (operation.signal.aborted || response.destroyed) return
          if (response.headersSent) {
            response.destroy()
            return
          }
          if (error instanceof HttpError || !isTransientUpstreamError(error)) {
            throw error instanceof HttpError ? error : new HttpError(502, 'upstream_unavailable')
          }
          if (attempt === attempts) throw new HttpError(502, 'upstream_unavailable')
          await waitForAbortableDelay(MOBILE_BOOT_RETRY_DELAY_MS * attempt, operation.signal)
        }
      }
    } catch (error) {
      if (!operation.signal.aborted) throw error
    } finally {
      response.removeListener('close', onClose)
      documentView?.abortStreams.delete(operation.abort)
      operation.release()
    }
  }

  private async proxyHttpOnce(
    request: IncomingMessage,
    response: ServerResponse,
    holder: { request?: ClientRequest },
    signal: AbortSignal,
    replayable: boolean,
    documentView?: MobileDocumentView,
    bodyOverride?: Buffer,
  ): Promise<void> {
    let bodyDone: Promise<void> | undefined
    const projections = new Set<Promise<unknown>>()
    try {
      const pathname = parseRequestTarget(request.url).decodedPathname
      const upstreamHeaders = sanitizeRequestHeaders(request, this.config.upstreamOrigin)
      delete upstreamHeaders[MOBILE_DOCUMENT_VIEW_HEADER]
      if (documentView !== undefined) upstreamHeaders['accept-encoding'] = 'identity'
      // IncomingMessage removes chunk framing; GET does not opt into Node's
      // default outgoing chunk framing, so rebuild it when forwarding its body.
      if (request.headers['transfer-encoding'] !== undefined) {
        upstreamHeaders['transfer-encoding'] = request.headers['transfer-encoding']
      }
      const upstreamCookie = await this.upstreamCookieHeader()
      signal.throwIfAborted()
      if (upstreamCookie !== undefined) upstreamHeaders.cookie = upstreamCookie
      const upstreamResponse = new Promise<IncomingMessage>((resolve, reject) => {
        const upstreamRequest = requestHttp({
          protocol: 'http:',
          hostname: stripIpv6Brackets(this.config.upstreamOrigin.hostname),
          port: Number(this.config.upstreamOrigin.port),
          method: request.method,
          path: request.url,
          headers: upstreamHeaders,
          agent: false,
        })
        holder.request = upstreamRequest
        upstreamRequest.setTimeout(this.config.upstreamTimeoutMs, () => {
          upstreamRequest.destroy(new HttpError(504, 'upstream_timeout'))
        })
        if (pathname === '/api' || pathname.startsWith('/api/')) {
          // Uploads keep the transport budget; authenticated API response waits
          // use their separate idle budget only once the body has been sent.
          upstreamRequest.once('finish', () => { upstreamRequest.setTimeout(this.config.upstreamApiTimeoutMs) })
        }
        upstreamRequest.once('response', resolve)
        upstreamRequest.once('error', reject)
        if (bodyOverride !== undefined) upstreamRequest.end(bodyOverride)
        else if (replayable) upstreamRequest.end()
        else {
          bodyDone = pipeline(request, new ByteLimitTransform(this.config.maxBodyBytes), upstreamRequest)
          void bodyDone.catch(reject)
        }
      })
      const proxied = await upstreamResponse
      const graphEvents = documentView !== undefined && replayable && pathname === '/plugins/events' && proxied.statusCode === 200
        && proxied.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() === 'text/event-stream'
      if (documentView !== undefined && !graphEvents) {
        proxied.destroy()
        throw new HttpError(502, 'upstream_unavailable')
      }
      if (graphEvents) {
        // DSH sends graph changes without heartbeats. Keep connection/header deadlines,
        // then use the authenticated response budget only for its established event stream.
        holder.request?.setTimeout(this.config.upstreamApiTimeoutMs)
      }
      // Proxied upstream routes (static assets, the GUI's own /sidebar routes,
      // the API): the GUI frames some of its own routes (HTML/diff previews),
      // so they follow the proxied framing policy.
      setSecurityHeaders(response, this.tlsEnabled, 'proxied')
      const headers = sanitizeResponseHeaders(proxied.headers, new URL(request.url ?? '/', this.config.upstreamOrigin))
      if (graphEvents) {
        if (proxied.headers['content-encoding'] !== undefined && proxied.headers['content-encoding'] !== 'identity') {
          throw new HttpError(502, 'upstream_unavailable')
        }
        delete headers['content-length']
        delete headers['content-encoding']
        delete headers.etag
        delete headers['last-modified']
        delete headers['content-range']
        delete headers['accept-ranges']
      }
      const statusCode = proxied.statusCode ?? 502
      // Invalidate before a catalog-affecting mutation's 2xx response is
      // committed downstream.
      if (statusCode >= 200 && statusCode < 300 && this.catalogCache !== undefined
        && pathname.startsWith('/api/')
        && CATALOG_MUTATION_METHODS.has(pathname.slice('/api/'.length))) {
        this.catalogCache.noteCatalogMutation()
      }
      this.httpFailures.recordUpstream(request.method, request.url?.split('?', 1)[0] ?? '', statusCode)
      const cacheControl = graphEvents ? undefined : revisionedStaticCacheControl(request, statusCode)
      if (cacheControl !== undefined) headers['cache-control'] = cacheControl
      // Gateway gzip buffers sparse graph frames; the SSE owner must deliver them immediately.
      const compressible = !graphEvents && canCompressResponse(request, proxied)
      const compressed = compressible && acceptsGzip(request.headers['accept-encoding'])
      if (compressible) addVaryAcceptEncoding(headers)
      if (compressed) {
        delete headers['accept-ranges']
        delete headers['content-length']
        const etag = weakenEntityTag(proxied.headers.etag)
        if (etag === undefined) delete headers.etag
        else headers.etag = etag
        headers['content-encoding'] = 'gzip'
      } else if (statusCode === 304 && (request.method === 'GET' || request.method === 'HEAD')
        && request.headers.range === undefined
        && (request.url?.split('?', 1)[0]?.startsWith('/plugins/') === true
          || request.url?.split('?', 1)[0]?.startsWith('/assets/') === true)) {
        // A 304 has no body or media type to identify gateway gzip eligibility.
        // Weakening remains valid for unchanged or already encoded upstream bytes.
        if (proxied.headers['content-encoding'] === undefined && acceptsGzip(request.headers['accept-encoding'])) {
          delete headers['content-length']
          delete headers['accept-ranges']
          const etag = weakenEntityTag(proxied.headers.etag)
          if (etag === undefined) delete headers.etag
          else headers.etag = etag
        }
        addVaryAcceptEncoding(headers)
      }
      response.writeHead(statusCode, headers)
      const eventTransform = !graphEvents || documentView === undefined ? undefined : createMobileGraphEventTransform(value => {
        const task = this.projectMobileDocumentEvent(documentView, value, signal)
        projections.add(task)
        this.mobileGraphTasks.add(task)
        const settled = (): void => { projections.delete(task); this.mobileGraphTasks.delete(task) }
        void task.then(settled, settled)
        return task
      })
      await Promise.all([
        bodyDone,
        eventTransform !== undefined ? pipeline(proxied, eventTransform, response)
          : compressed && request.method !== 'HEAD' ? pipeline(proxied, createGzip(), response) : pipeline(proxied, response),
      ])
    } catch (error) {
      holder.request?.destroy()
      await bodyDone?.catch(() => undefined)
      if (error instanceof HttpError) throw error
      if (response.headersSent) response.destroy()
      // Raw transient errors reach the proxyHttp retry window; anything else
      // becomes the standard upstream-unavailable answer.
      throw error
    } finally {
      await Promise.allSettled(projections)
      delete holder.request
    }
  }

  private abortSessionResources(sessionKey: string): void {
    for (const request of this.activeRequests.values()) {
      if (request.sessionKey === sessionKey) request.abort()
    }
    for (const socket of this.activeWebSockets.values()) {
      if (socket.sessionKey === sessionKey) {
        socket.client.destroy()
        socket.upstream.destroy()
      }
    }
  }

  private broadcastExtensionChange(): void {
    if (this.closing) return
    this.extensionEventRevision += 1
    for (const listener of this.extensionEventListeners) listener(this.extensionEventRevision)
  }

  /**
   * Fan a completed task to every phone holding this gateway's event stream.
   *
   * `sessionId` and `turn` always stay; `title`/`body` are optional and are
   * emitted together so an older App ignores them and falls back to its own
   * localized text. This layer re-bounds the strings (code-point safe) instead
   * of trusting the caller; redaction is deliberately owned only by the
   * task-events derivation, not repeated here, because this method is also
   * callable by fixtures that bypass the watcher.
   */
  broadcastTaskEvent(event: {
    readonly sessionId: string
    readonly turn: number
    readonly title?: string
    readonly body?: string
  }): void {
    if (this.closing) return
    const payload: Record<string, string | number> = { sessionId: String(event.sessionId), turn: Number(event.turn) || 0 }
    if (typeof event.title === 'string' && event.title !== '' && typeof event.body === 'string' && event.body !== '') {
      payload.title = Array.from(event.title).slice(0, TASK_ANNOUNCEMENT_LIMITS.title).join('')
      payload.body = Array.from(event.body).slice(0, TASK_ANNOUNCEMENT_LIMITS.body).join('')
    }
    const serialized = JSON.stringify(payload)
    for (const listener of this.taskEventListeners) listener(serialized)
  }

  /**
   * Cache and fan out the latest live task-progress snapshot.
   *
   * The tracker bounds count and text and only emits closed enums, so the
   * payload needs no second redaction here. It is serialized once per gateway
   * and replayed to a stream that opens after the last change.
   */
  broadcastTaskProgress(snapshot: TaskProgressSnapshot): void {
    if (this.closing) return
    this.latestTaskProgress = snapshot
    const serialized = JSON.stringify(snapshot)
    for (const listener of this.taskProgressListeners) listener(serialized)
  }

  /**
   * Read task progress through the owner of the retention rule.
   *
   * Every gateway that receives tracker updates is given a source, so a reader
   * never replays a cached snapshot that has outlived the retention window.
   * Without one the last broadcast is returned unchanged.
   */
  setTaskProgressSource(source: () => TaskProgressSnapshot): void {
    this.taskProgressSource = source
  }

  private currentTaskProgress(): TaskProgressSnapshot | undefined {
    return this.taskProgressSource?.() ?? this.latestTaskProgress
  }

  /** Notify only the device whose persistent credential was revoked by the Host. */
  private broadcastDeviceRevoked(deviceId: string): void {
    const listeners = this.deviceEventListeners.get(deviceId)
    if (listeners === undefined) return
    const payload = JSON.stringify({ reason: 'device_revoked' })
    for (const listener of [...listeners]) listener(payload)
  }

  private pollLegacyCustomChanges(): Promise<void> {
    if (this.extensionChangeTask !== undefined) return this.extensionChangeTask
    const digestFile = async (path: string, fallback: string): Promise<string> => {
      try {
        const info = await stat(path, { bigint: true })
        if (!info.isFile() || info.size > BigInt(LEGACY_CUSTOM_ASSET_LIMIT)) {
          this.legacyCustomFileDigests.delete(path)
          return `invalid:${String(info.size)}:${String(info.mtimeMs)}`
        }
        // Reading and hashing an unchanged file every two seconds is needless
        // filesystem work; the stat signature covers content edits, replacements
        // and truncation.
        const signature = `${String(info.dev)}:${String(info.ino)}:${String(info.size)}:${String(info.mtimeNs)}:${String(info.ctimeNs)}`
        const cached = this.legacyCustomFileDigests.get(path)
        if (cached?.signature === signature) return cached.digest
        const digest = createHash('sha256').update(await readFile(path)).digest('hex')
        this.legacyCustomFileDigests.set(path, { signature, digest })
        return digest
      } catch (error) {
        this.legacyCustomFileDigests.delete(path)
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return createHash('sha256').update(fallback).digest('hex')
        return `error:${String((error as NodeJS.ErrnoException).code ?? 'unknown')}`
      }
    }
    const task = Promise.all([
      digestFile(this.config.customScriptFile, CUSTOM_SCRIPT_FALLBACK),
      digestFile(this.config.customCssFile, CUSTOM_STYLE_FALLBACK),
    ]).then(parts => {
      const next = createHash('sha256').update(parts.join('|')).digest('hex')
      if (this.legacyCustomDigest !== '' && next !== this.legacyCustomDigest) this.broadcastExtensionChange()
      this.legacyCustomDigest = next
    }).finally(() => {
      if (this.extensionChangeTask === task) this.extensionChangeTask = undefined
    })
    this.extensionChangeTask = task
    return task
  }

  private openExtensionEventStream(
    request: IncomingMessage,
    response: ServerResponse,
    authorization: SessionAuthorization,
  ): void {
    const operation = this.allocateRequest(authorization, response, {})
    let closed = false
    let heartbeat: NodeJS.Timeout | undefined
    let drainTimer: NodeJS.Timeout | undefined
    const clearDrainTimer = (): void => {
      if (drainTimer === undefined) return
      clearTimeout(drainTimer)
      drainTimer = undefined
    }
    const close = (): void => {
      if (closed) return
      closed = true
      if (heartbeat !== undefined) clearInterval(heartbeat)
      clearDrainTimer()
      response.removeListener('drain', onDrain)
      this.extensionEventListeners.delete(send)
      this.taskEventListeners.delete(sendTask)
      const deviceListeners = this.deviceEventListeners.get(authorization.deviceId)
      deviceListeners?.delete(sendDevice)
      if (deviceListeners?.size === 0) this.deviceEventListeners.delete(authorization.deviceId)
      request.removeListener('aborted', close)
      response.removeListener('close', close)
      operation.release()
    }
    const onDrain = (): void => { clearDrainTimer() }
    const abandonSlowClient = (): void => {
      if (!response.destroyed) response.destroy()
      close()
    }
    const writeFrame = (frame: string): void => {
      if (closed || response.destroyed || response.writableEnded) return
      const flushed = response.write(frame)
      if (response.writableLength > MAX_EXTENSION_EVENT_BUFFER_BYTES) {
        abandonSlowClient()
        return
      }
      if (!flushed && drainTimer === undefined) {
        drainTimer = setTimeout(abandonSlowClient, EXTENSION_EVENT_DRAIN_TIMEOUT_MS)
        drainTimer.unref()
      }
    }
    const send = (revision: number): void => {
      if (closed || response.destroyed || response.writableEnded) return
      this.access.touchSession(authorization)
      writeFrame(`id: ${String(revision)}\nevent: extensions-changed\ndata: {\"revision\":${String(revision)}}\n\n`)
    }
    const sendTask = (payload: string): void => {
      if (closed || response.destroyed || response.writableEnded) return
      this.access.touchSession(authorization)
      writeFrame(`event: task-notify\ndata: ${payload}\n\n`)
    }
    const sendDevice = (payload: string): void => {
      if (closed || response.destroyed || response.writableEnded) return
      this.access.touchSession(authorization)
      writeFrame(`event: device-revoked\ndata: ${payload}\n\n`)
    }
    setSecurityHeaders(response, this.tlsEnabled)
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    response.on('drain', onDrain)
    writeFrame('retry: 2000\n: ready\n\n')
    if (closed) return
    this.extensionEventListeners.add(send)
    this.taskEventListeners.add(sendTask)
    const deviceListeners = this.deviceEventListeners.get(authorization.deviceId) ?? new Set<(payload: string) => void>()
    deviceListeners.add(sendDevice)
    this.deviceEventListeners.set(authorization.deviceId, deviceListeners)
    heartbeat = setInterval(() => {
      if (!closed && !response.destroyed && !response.writableEnded) {
        this.access.touchSession(authorization)
        writeFrame(': heartbeat\n\n')
      }
    }, EXTENSION_EVENT_HEARTBEAT_MS)
    heartbeat.unref()
    request.once('aborted', close)
    response.once('close', close)
  }

  /**
   * Native background notifications need only Host task and revocation events.
   * They use the paired session cookie but no mobile document view, because the
   * App has no live WebView while this stream is serving a suspended page.
   */
  private openBackgroundEventStream(
    request: IncomingMessage,
    response: ServerResponse,
    authorization: SessionAuthorization,
  ): void {
    const operation = this.allocateRequest(authorization, response, {})
    let closed = false
    let heartbeat: NodeJS.Timeout | undefined
    let drainTimer: NodeJS.Timeout | undefined
    const clearDrainTimer = (): void => {
      if (drainTimer === undefined) return
      clearTimeout(drainTimer)
      drainTimer = undefined
    }
    const close = (): void => {
      if (closed) return
      closed = true
      if (heartbeat !== undefined) clearInterval(heartbeat)
      clearDrainTimer()
      response.removeListener('drain', onDrain)
      this.taskEventListeners.delete(sendTask)
      this.taskProgressListeners.delete(sendProgress)
      const deviceListeners = this.deviceEventListeners.get(authorization.deviceId)
      deviceListeners?.delete(sendDevice)
      if (deviceListeners?.size === 0) this.deviceEventListeners.delete(authorization.deviceId)
      request.removeListener('aborted', close)
      response.removeListener('close', close)
      operation.release()
    }
    const onDrain = (): void => { clearDrainTimer() }
    const abandonSlowClient = (): void => {
      if (!response.destroyed) response.destroy()
      close()
    }
    const writeFrame = (frame: string): void => {
      if (closed || response.destroyed || response.writableEnded) return
      const flushed = response.write(frame)
      if (response.writableLength > MAX_EXTENSION_EVENT_BUFFER_BYTES) {
        abandonSlowClient()
        return
      }
      if (!flushed && drainTimer === undefined) {
        drainTimer = setTimeout(abandonSlowClient, EXTENSION_EVENT_DRAIN_TIMEOUT_MS)
        drainTimer.unref()
      }
    }
    const sendTask = (payload: string): void => {
      if (closed || response.destroyed || response.writableEnded) return
      this.access.touchSession(authorization)
      writeFrame(`event: task-notify\ndata: ${payload}\n\n`)
    }
    const sendProgress = (payload: string): void => {
      if (closed || response.destroyed || response.writableEnded) return
      this.access.touchSession(authorization)
      writeFrame(`event: task-progress\ndata: ${payload}\n\n`)
    }
    const sendDevice = (payload: string): void => {
      if (closed || response.destroyed || response.writableEnded) return
      this.access.touchSession(authorization)
      writeFrame(`event: device-revoked\ndata: ${payload}\n\n`)
    }
    setSecurityHeaders(response, this.tlsEnabled)
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    response.on('drain', onDrain)
    writeFrame('retry: 2000\n: ready\n\n')
    if (closed) return
    this.taskEventListeners.add(sendTask)
    this.taskProgressListeners.add(sendProgress)
    const replayed = this.currentTaskProgress()
    if (replayed !== undefined) {
      writeFrame(`event: task-progress-snapshot\ndata: ${JSON.stringify(replayed)}\n\n`)
      if (closed) return
    }
    const deviceListeners = this.deviceEventListeners.get(authorization.deviceId) ?? new Set<(payload: string) => void>()
    deviceListeners.add(sendDevice)
    this.deviceEventListeners.set(authorization.deviceId, deviceListeners)
    heartbeat = setInterval(() => {
      if (!closed && !response.destroyed && !response.writableEnded) {
        this.access.touchSession(authorization)
        writeFrame(': heartbeat\n\n')
      }
    }, EXTENSION_EVENT_HEARTBEAT_MS)
    heartbeat.unref()
    request.once('aborted', close)
    response.once('close', close)
  }

  private async readUpgradeResponse(upstream: Socket, expectedAccept: string): Promise<{ header: string; remainder: Buffer }> {
    return new Promise((resolve, reject) => {
      let buffer = Buffer.alloc(0)
      const failed = (error: Error): void => { cleanup(); reject(error) }
      const closed = (): void => { cleanup(); reject(new Error('upstream closed during WebSocket handshake')) }
      const data = (chunk: Buffer): void => {
        buffer = Buffer.concat([buffer, chunk])
        const end = buffer.indexOf('\r\n\r\n')
        if (end < 0) {
          if (buffer.length >= MAX_HEADER_BYTES) failed(new Error('upstream WebSocket headers are too large'))
          return
        }
        if (end + 4 > MAX_HEADER_BYTES) {
          failed(new Error('upstream WebSocket headers are too large'))
          return
        }
        cleanup()
        const lines = buffer.subarray(0, end).toString('latin1').split('\r\n')
        if (lines.shift() !== 'HTTP/1.1 101 Switching Protocols') {
          reject(new Error('upstream refused WebSocket upgrade'))
          return
        }
        const selected = new Map<string, string>()
        for (const line of lines) {
          const colon = line.indexOf(':')
          if (colon <= 0) {
            reject(new Error('upstream returned malformed WebSocket headers'))
            return
          }
          const name = line.slice(0, colon).trim().toLowerCase()
          const value = line.slice(colon + 1).trim()
          if (selected.has(name)) {
            reject(new Error('upstream returned duplicate WebSocket headers'))
            return
          }
          selected.set(name, value)
        }
        if (selected.get('upgrade')?.toLowerCase() !== 'websocket'
          || !hasToken(selected.get('connection'), 'upgrade')
          || selected.get('sec-websocket-accept') !== expectedAccept) {
          reject(new Error('upstream returned an invalid WebSocket handshake'))
          return
        }
        const output = [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${expectedAccept}`,
        ]
        const protocol = selected.get('sec-websocket-protocol')
        const extensions = selected.get('sec-websocket-extensions')
        if (protocol !== undefined) output.push(`Sec-WebSocket-Protocol: ${protocol}`)
        if (extensions !== undefined) output.push(`Sec-WebSocket-Extensions: ${extensions}`)
        output.push('Referrer-Policy: no-referrer', 'X-Content-Type-Options: nosniff', '', '')
        resolve({ header: output.join('\r\n'), remainder: buffer.subarray(end + 4) })
      }
      const cleanup = (): void => {
        upstream.off('data', data)
        upstream.off('error', failed)
        upstream.off('close', closed)
      }
      upstream.on('data', data)
      upstream.once('error', failed)
      upstream.once('close', closed)
    })
  }

  /** Snapshot of rejected upgrade paths for the approval UI (newest first). */
  blockedUpgradePathReport(): BlockedUpgradePathEntry[] {
    return this.blockedUpgradeLog?.report() ?? []
  }

  private async handleUpgrade(request: IncomingMessage, client: Socket, head: Buffer): Promise<void> {
    const target = parseRequestTarget(request.url)
    const policy = this.requirePolicy()
    // Android WebView WebSockets do not consistently carry Fetch Metadata.
    // Exact Origin, direct CIDR, exact Host, and the short Session Cookie
    // remain mandatory; when Sec-Fetch-Site is present, assertExternalTrust
    // still requires it to be same-origin.
    assertExternalTrust(request, policy, false)
    if (!policy.acceptsOrigin(request.headers.origin)) throw new HttpError(403, 'forbidden')
    // Core DSH paths plus admin-approved third-party plugin paths (exact
    // pathname match; the query string rides along to the upstream plugin,
    // which owns its parsing). Everything else stays 404: paired-device
    // auth, Origin, and handshake checks below still apply to allowed paths.
    const upgradeAllowed = WS_PATHS.has(target.decodedPathname)
      || (this.extraWebSocketPaths?.has(target.decodedPathname) ?? false)
    if (!upgradeAllowed) {
      this.blockedUpgradeLog?.record(target.decodedPathname)
      throw new HttpError(404, 'not_found')
    }
    if (request.method !== 'GET' || headerValue(request.headers, 'upgrade')?.toLowerCase() !== 'websocket'
      || !hasToken(headerValue(request.headers, 'connection'), 'upgrade')) {
      throw new HttpError(400, 'bad_request')
    }
    const key = headerValue(request.headers, 'sec-websocket-key')
    if (key === undefined || headerValue(request.headers, 'sec-websocket-version') !== '13') {
      throw new HttpError(400, 'bad_request')
    }
    let decodedKey: Buffer
    try {
      decodedKey = Buffer.from(key, 'base64')
    } catch {
      throw new HttpError(400, 'bad_request')
    }
    if (decodedKey.length !== 16 || decodedKey.toString('base64') !== key) throw new HttpError(400, 'bad_request')
    let authorization = this.authorize(request)
    if (this.activeWebSockets.size >= this.config.maxWebSockets) throw new HttpError(429, 'busy')
    const upstreamCookie = await this.upstreamCookieHeader()
    if (client.destroyed) return
    authorization = this.authorize(request)
    if (this.activeWebSockets.size >= this.config.maxWebSockets) throw new HttpError(429, 'busy')
    const compressed = this.config.websocketCompression.paths.includes(target.decodedPathname)

    const upstream = connect({
      host: stripIpv6Brackets(this.config.upstreamOrigin.hostname),
      port: Number(this.config.upstreamOrigin.port),
    })
    client.pause()
    const id = this.nextOperationId++
    const closeBoth = (): void => {
      client.destroy()
      upstream.destroy()
    }
    // Set once the compression bridge accepts the client; closing through it stops the
    // relay before the close handshake, so no data frame can follow the Close frame.
    let closeCompressedBridge: ((code: number, reason: string) => void) | undefined
    // At `expiresAt` this stream used to be destroyed outright: the browser saw an abnormal close
    // (1006) and the page reported "connection lost" while it renewed. A WebSocket close frame
    // (1000, normal closure) lets the client treat it as an orderly end of stream instead.
    const finishGracefully = (): void => {
      // RFC 6455 §5.5.1: a data frame must not follow a Close frame. Stop the
      // upstream→client flow before writing the Close frame; the grace period below
      // only covers the peer's Close echo and the TCP teardown.
      if (closeCompressedBridge !== undefined) {
        closeCompressedBridge(1000, 'session expired')
      } else {
        upstream.unpipe(client)
        client.unpipe(upstream)
        upstream.pause()
        const sendCloseFrame = (socket: typeof client): void => {
          if (socket.destroyed || !socket.writable) return
          try {
            socket.write(Buffer.from([0x88, 0x02, 0x03, 0xe8]))
          } catch {
            // A socket that cannot take the frame is already gone; the destroy below finishes it.
          }
        }
        sendCloseFrame(client)
      }
      setTimeout(closeBoth, 50).unref()
    }
    client.on('error', closeBoth)
    upstream.on('error', closeBoth)
    const timer = setTimeout(finishGracefully, Math.max(1, authorization.expiresAt - Date.now()))
    timer.unref()
    const record: ActiveWebSocket = Object.freeze({ ...authorization, client, upstream, timer })
    this.activeWebSockets.set(id, record)
    const cleanup = (): void => {
      if (compressed && (!client.destroyed || !upstream.destroyed)) return
      const active = this.activeWebSockets.get(id)
      if (active !== undefined) clearTimeout(active.timer)
      this.activeWebSockets.delete(id)
    }
    client.once('close', () => { if (!compressed) upstream.destroy(); cleanup() })
    upstream.once('close', () => { if (!compressed) client.destroy(); cleanup() })
    upstream.setTimeout(this.config.upstreamTimeoutMs, closeBoth)
    client.setKeepAlive(true, 20_000)
    upstream.setKeepAlive(true, 20_000)
    try {
      if (compressed) {
        const upstreamTarget = new URL(this.config.upstreamOrigin.href)
        const compressionTarget = upstreamTarget
        compressionTarget.pathname = target.pathname
        compressionTarget.search = target.search
        const bridge = await bridgeCompressedWebSocket(
          request, client, upstream, head, compressionTarget, upstreamCookie,
          this.config.websocketCompression, this.config.upstreamTimeoutMs,
        )
        closeCompressedBridge = (code, reason) => { bridge.close(code, reason) }
        return
      }
      await new Promise<void>((resolve, reject) => {
        const connected = (): void => {
          upstream.off('error', failed)
          resolve()
        }
        const failed = (error: Error): void => {
          upstream.off('connect', connected)
          reject(error)
        }
        upstream.once('connect', connected)
        upstream.once('error', failed)
      })
      const requestLines = [
        `GET ${target.raw} HTTP/1.1`,
        `Host: ${this.config.upstreamOrigin.host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Origin: ${this.config.upstreamOrigin.origin}`,
        'Sec-Fetch-Site: same-origin',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
      ]
      if (upstreamCookie !== undefined) requestLines.push(`Cookie: ${upstreamCookie}`)
      const protocol = headerValue(request.headers, 'sec-websocket-protocol')
      const extensions = headerValue(request.headers, 'sec-websocket-extensions')
      if (protocol !== undefined) requestLines.push(`Sec-WebSocket-Protocol: ${protocol}`)
      if (extensions !== undefined) requestLines.push(`Sec-WebSocket-Extensions: ${extensions}`)
      requestLines.push('', '')
      upstream.write(requestLines.join('\r\n'))
      if (head.length > 0) upstream.write(head)
      const handshake = await this.readUpgradeResponse(upstream, websocketAccept(key))
      upstream.setTimeout(0)
      client.write(handshake.header)
      if (handshake.remainder.length > 0) client.write(handshake.remainder)
      upstream.pipe(client)
      client.pipe(upstream)
      client.resume()
    } catch (error) {
      closeBoth()
      if (error instanceof HttpError) throw error
      throw new HttpError(502, 'upstream_unavailable')
    }
  }

  /** DSH management route; only the authenticated outer route supplies explicit management networks. */
  localAdminRoute(
    prefix: string = LOCAL_ADMIN_PREFIX,
    authenticateDesktop?: (request: IncomingMessage) => boolean,
    adminAllowedCidrs: readonly ParsedCidr[] = [],
  ): WebRoute {
    return {
      kind: 'prefix',
      path: prefix,
      handler: async (request, response) => {
        try {
          const target = parseRequestTarget(request.url)
          const mutation = request.method === 'POST'
          assertLocalAdminTrust(request, mutation, () => authenticateDesktop?.(request) === true, adminAllowedCidrs)
          if (target.search !== '') throw new HttpError(400, 'bad_request')
          if (request.method === 'GET' && target.decodedPathname === `${prefix}/status`) {
            sendJson(response, 200, {
              gateway: this.address(),
              pairing: this.access.pairingStatus(),
              deviceCount: this.access.listDevices().length,
              resources: {
                connections: this.connectedSockets.size,
                activeRequests: this.activeRequests.size,
                webSockets: this.activeWebSockets.size,
              },
              discovery: this.discoveryStatus(),
            }, false)
            return
          }
          if (request.method === 'GET' && target.decodedPathname === `${prefix}/devices`) {
            sendJson(response, 200, { devices: this.access.listDevices() }, false)
            return
          }
          if (request.method === 'POST' && target.decodedPathname === `${prefix}/pairing/open`) {
            const body = await readJsonObject(request, MAX_CONTROL_BODY_BYTES)
            if (body.ttlMs !== undefined && typeof body.ttlMs !== 'number') throw new HttpError(400, 'bad_request')
            const opened = await this.access.openPairing(body.ttlMs as number | undefined)
            // A self-signed remote entry must never fall back to public-CA trust.
            // dsh2 is not understood by old Android apps, so they fail closed.
            const requiresRemoteCa = this.config.pairingCaFile !== undefined && !this.config.discovery
            const appKey = `dsh${requiresRemoteCa ? '2' : '1'}.${this.config.instanceId}.${opened.token}`
            const fragment = requiresRemoteCa
              ? `key=${appKey}`
              : `instance=${this.config.instanceId}&token=${opened.token}`
            const pairUrl = `${this.address().origin}/mobile-access/pair#${fragment}`
            const appPairUrl = pairUrl
            // A locally tunnelled phone binds the same port on its own loopback, so the
            // one-time pairing fragment is valid there too; without the opt-in this is
            // undefined and no loopback address is ever advertised.
            const loopbackOrigin = this.loopbackOrigin()
            // The same one-time pairing fragment is valid on administrator-declared
            // private routed addresses. Only exact configured origins are emitted;
            // the primary LAN origin remains first and still powers discovery.
            const routedPairUrls = this.routedOrigins().map(origin => `${origin}/mobile-access/pair#${fragment}`)
            // The QR code is an enhancement; a failed render must not waste an opened window.
            // The reason is logged, though: an empty string here reaches the panel as
            // "no QR code", which looks like a rendering defect with no cause.
            let qrSvg = ''
            try {
              qrSvg = await QRCode.toString(appPairUrl, { type: 'svg', margin: 1 })
            } catch (error) {
              process.emitWarning(`DSH Mobile could not render the pairing QR code: ${String(error)}`, {
                code: 'DSH_MOBILE_PAIRING_QR_FAILED',
              })
            }
            sendJson(response, 201, {
              ...opened,
              appKey,
              pairUrl,
              appPairUrl,
              ...(loopbackOrigin === undefined
                ? {}
                : { loopbackPairUrl: `${loopbackOrigin}/mobile-access/pair#${fragment}` }),
              ...(routedPairUrls.length === 0 ? {} : { routedPairUrls }),
              qrSvg,
            }, false)
            return
          }
          if (request.method === 'POST' && target.decodedPathname === `${prefix}/devices/revoke`) {
            const body = await readJsonObject(request, MAX_CONTROL_BODY_BYTES)
            if (typeof body.deviceId !== 'string' || !/^[a-f\d]{32}$/u.test(body.deviceId)) {
              throw new HttpError(400, 'bad_request')
            }
            const revoked = await this.access.revokeDevice(body.deviceId)
            if (!revoked) throw new HttpError(404, 'not_found')
            await this.clientModulePreferences.removeDevice(body.deviceId).catch(() => {
              process.emitWarning('Unable to remove revoked device client preferences', { code: 'DSH_MOBILE_PREFERENCE_CLEANUP_FAILED' })
            })
            sendJson(response, 200, { revoked: true }, false)
            return
          }
          if (request.method === 'POST' && target.decodedPathname === `${prefix}/devices/reset`) {
            const body = await readJsonObject(request, MAX_CONTROL_BODY_BYTES)
            if (body.confirm !== true) throw new HttpError(400, 'bad_request')
            const removed = this.access.listDevices().map(device => device.id)
            await this.access.resetDevices()
            await this.clientModulePreferences.removeDevices(removed).catch(() => {
              process.emitWarning('Unable to remove revoked device client preferences', { code: 'DSH_MOBILE_PREFERENCE_CLEANUP_FAILED' })
            })
            sendJson(response, 200, { reset: true }, false)
            return
          }
          throw new HttpError(404, 'not_found')
        } catch (error) {
          const mapped = mapError(error)
          if (response.headersSent) response.destroy()
          else sendFailure(response, mapped.status, mapped.code, false)
        }
      },
    }
  }

  /** Close listeners and abort all accepted work before resolving teardown. */
  async close(): Promise<void> {
    if (this.closeTask !== undefined) return this.closeTask
    this.closeTask = this.performClose()
    return this.closeTask
  }

  private async performClose(): Promise<void> {
    this.closing = true
    this.#catalogCache?.dispose()
    for (const fill of this.#catalogFills) fill.destroy(new Error('gateway closing'))
    this.#catalogFills.clear()
    const detachPushOrigin = this.detachPushOrigin
    this.detachPushOrigin = undefined
    detachPushOrigin?.()
    this.removePushDeviceListener()
    const failures: unknown[] = []
    const directoryDrain = Promise.all(this.workspaceDirectoryTasks)
    for (const controller of this.clientModuleOperations) controller.abort()
    if (this.extensionChangeTimer !== undefined) clearInterval(this.extensionChangeTimer)
    this.extensionChangeTimer = undefined
    this.removeExtensionContentListener()
    this.upstreamAuthRequest?.destroy()
    this.upstreamAuthRequest = undefined
    this.removeSessionListener()
    this.pendingDeviceRevocations.clear()
    for (const view of this.mobileDocumentViews.values()) this.removeMobileDocumentView(view)
    const accessClose = this.access.close().catch((error: unknown) => { failures.push(error) })
    this.clearMobileBootBatches()
    this.bootEntrySizeCache.clear()
    this.legacyCustomFileDigests.clear()
    for (const request of this.activeRequests.values()) {
      clearTimeout(request.timer)
      request.abort()
    }
    for (const websocket of this.activeWebSockets.values()) {
      websocket.client.destroy()
      websocket.upstream.destroy()
    }
    for (const socket of this.connectedSockets) socket.destroy()
    if (this.discoveryTimer !== undefined) clearInterval(this.discoveryTimer)
    this.discoveryTimer = undefined
    // Closing sockets withdraws callers, not their outstanding filesystem work.
    // Drain the new route before releasing its listener and instance state.
    for (const result of await directoryDrain) {
      if (result.status === 'rejected') failures.push(result.reason)
    }
    await this.closeBonjour().catch((error: unknown) => { failures.push(error) })
    const discoverySocket = this.discoverySocket
    this.discoverySocket = undefined
    if (discoverySocket !== undefined) {
      await new Promise<void>(resolve => { discoverySocket.close(() => resolve()) }).catch((error: unknown) => { failures.push(error) })
    }
    const server = this.server
    this.server = undefined
    if (server !== undefined && server.listening) {
      try {
        server.closeAllConnections()
        await new Promise<void>((resolve, reject) => { server.close(error => { if (error) reject(error); else resolve() }) })
      } catch (error) { failures.push(error) }
    }
    await accessClose
    // Closing blocks admission and queued dispatch, but cannot cancel a registry
    // write already in progress. Each tail releases in finally, even on failure.
    await Promise.all(Array.from(this.pushOwnerLanes.values(), lane => lane.tail))
    await Promise.allSettled(this.webPushWrites)
    await Promise.allSettled(this.pushDeviceRevocations)
    await Promise.allSettled(this.clientModuleTasks)
    await Promise.allSettled(this.clientModuleRevocations)
    await Promise.allSettled(this.mobileGraphTasks)
    this.activeRequests.clear()
    this.activeWebSockets.clear()
    this.connectedSockets.clear()
    this.policy = undefined
    this.listenerPort = undefined
    if (failures.length > 0) throw new AggregateError(failures, 'mobile gateway cleanup failed')
  }

  /** Safe metadata helper for direct loopback integrations. */
  devices(): readonly DeviceSummary[] {
    return this.access.listDevices()
  }

  /** Status shown by the loopback mobile-access control card. */
  extensionStatus(): { readonly loaded: number; readonly failed: number } {
    return this.extensions?.status() ?? { loaded: 0, failed: 0 }
  }
}
