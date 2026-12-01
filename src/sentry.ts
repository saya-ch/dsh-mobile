/**
 * Anonymous crash reporting for the plugin process.
 *
 * The Sentry SDK is deliberately not used. It pulls roughly 60 MB into every
 * install — most of it the bundler plugin and the source maps of packages a
 * server runtime never executes — to provide four things this plugin needs:
 * serialising an error, posting it, and two process-level handlers. Sending the
 * envelope directly costs no dependency at all.
 *
 * That also makes the privacy boundary explicit instead of inherited. Nothing
 * here collects anything: there is no request capture, no breadcrumb, no span,
 * no device context and no automatic instrumentation, because the only fields in
 * an event are the ones this file writes.
 *
 * The rules the report obeys:
 *
 * - Only an error's stack. Local paths inside it are reduced to file names,
 *   because an absolute path carries the operating system account name on the
 *   way to the user's home directory.
 * - The machine name is never sent (`server_name` is omitted).
 * - The user, the device and the request are never described, because this
 *   process holds a user's sessions, pairing credentials and gateway tokens.
 * - A report is dropped rather than queued when the network fails: reporting is
 *   a diagnostic and must not accumulate state or grow a retry loop.
 *
 * Initialization is best effort and deferred to activation.
 */
import type { Context, Exporter, Message } from '@deepseek-ai/cordis'
import { DSH_MOBILE_VERSION } from './version.js'

/** Shared by the plugin, the Android App and the Windows client; `environment` separates them. */
const DEFAULT_DSN = 'https://9e543dc9a0a764badc47bc825d9bb79e@o4512522079961088.ingest.us.sentry.io/4512522504765440'

/** Report source tag; the other two clients send `android` and `windows`. */
const PLUGIN_ENVIRONMENT = 'plugin'

/** The logger this plugin owns; records from any other logger stay local. */
const PLUGIN_LOGGER = 'dsh-mobile'

/** How long one delivery may take before it is abandoned. */
const DELIVERY_TIMEOUT_MS = 10_000

/** Identical failures within this window are reported once. */
const DUPLICATE_WINDOW_MS = 60_000

/** Upper bound on the duplicate table, so a failing loop cannot grow it forever. */
const MAX_TRACKED_FAILURES = 128

/** A value that carries a scheme, so it may carry a query or a fragment too. */
const URL_SHAPED = /^[a-z][a-z0-9+.-]*:\/\//iu

/** Any URL inside a longer string, such as the `GET https://…` span name. */
const EMBEDDED_URL = /[a-z][a-z0-9+.-]*:\/\/[^\s"']+/giu

/** A formatted failure that carries a stack, as `logger.error('…: %s', error.stack)` produces. */
const STACK_MARKER = /(?:^|\n)\s*at\s+\S/u

/** One parsed stack frame. */
interface Frame {
  filename?: string
  function?: string
  lineno?: number
  colno?: number
  in_app?: boolean
}

/** A request as a scrubbing helper sees it; only the fields that must be removed. */
interface ScrubbableRequest {
  data?: unknown
  cookies?: unknown
  headers?: unknown
  query_string?: unknown
  url?: string
}

/** A span or transaction as a scrubbing helper sees it. */
interface ScrubbableSpan {
  description?: string
  data?: Record<string, unknown>
}

/** A stack frame as a scrubbing helper sees it. */
interface ScrubbableFrame {
  filename?: unknown
  abs_path?: unknown
  function?: unknown
}

/**
 * Keep a URL's scheme, host and path and drop the rest.
 *
 * An unparseable value is replaced rather than passed through, because a
 * half-parsed gateway URL could still carry the token that follows it.
 */
export function redactUrl(value: string): string {
  if (!URL_SHAPED.test(value)) return value
  try {
    const url = new URL(value)
    return `${url.protocol}//${url.host}${url.pathname}`
  } catch {
    return '[redacted-url]'
  }
}

/**
 * Redact every URL inside a piece of text.
 *
 * A span is named after the operation it performs, so a request span reads
 * `GET https://host/pair?token=…` rather than starting with a scheme.
 */
export function redactUrlsInText(value: string): string {
  return value.replace(EMBEDDED_URL, match => redactUrl(match))
}

/** The last segment of a path, with any trailing separator removed. */
function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/u, '')
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return index < 0 ? trimmed : trimmed.slice(index + 1)
}

/**
 * Reduce a local path to its file name.
 *
 * A stack frame names the file it came from, and an IO failure quotes the whole
 * path. Both contain the operating system's account name on the way to the
 * user's home directory, so the directory part is dropped. The file name is what
 * identifies the frame.
 */
export function redactLocalPaths(value: string): string {
  return value
    // A file URL, which is how ESM names a module on disk. Matched first because
    // its Windows form would otherwise be caught by the drive rule and leave the
    // `file://` prefix behind.
    .replace(/file:\/\/\/[^\s'"()[\]]*/gu, match => basename(match))
    // A UNC path: `\\server\share\…`, which names a machine and a share.
    .replace(/\\\\[^\s'"()[\]]*/gu, match => basename(match))
    // A Windows path: `C:\Users\<name>\…` or `C:/Users/<name>/…`.
    .replace(/[A-Za-z]:[\\/](?:[^\\/:*?"<>|\s]+[\\/])*[^\\/:*?"<>|\s]*/gu, match => basename(match))
    // A POSIX path: `/home/<name>/…`, `/Users/<name>/…`, `/root/…`.
    .replace(/(?:\/home\/|\/Users\/|\/root\/|\/tmp\/|\/var\/folders\/)[^\s'"()[\]]*/gu, match => basename(match))
}

/** Drop the request body, cookies, headers and query, then reduce the URL to its path. */
export function scrubRequest(event: { request?: ScrubbableRequest }): void {
  const request = event.request
  if (request === undefined) return
  delete request.data
  delete request.cookies
  delete request.headers
  delete request.query_string
  if (typeof request.url === 'string') request.url = redactUrl(request.url)
}

/**
 * Remove the fields that describe the machine or the person rather than the
 * failure.
 */
export function scrubIdentity(event: {
  user?: unknown
  server_name?: unknown
  extra?: unknown
  contexts?: Record<string, unknown>
}): void {
  delete event.user
  delete event.server_name
  delete event.extra
  const device = event.contexts?.['device']
  if (device !== null && typeof device === 'object') delete (device as { name?: unknown }).name
}

/** Strip request-shaped attributes from one span. */
export function scrubSpan(span: ScrubbableSpan): void {
  if (span.data !== undefined) {
    for (const key of ['url', 'http.url', 'http.target', 'http.query', 'http.fragment', 'db.statement']) {
      delete span.data[key]
    }
  }
  if (typeof span.description === 'string') span.description = redactUrlsInText(span.description)
}

/**
 * Reduce the local paths in an exception and its frames to file names.
 */
export function scrubStackPaths(exception: {
  value?: unknown
  stacktrace?: { frames?: ScrubbableFrame[] }
}): void {
  if (typeof exception.value === 'string') exception.value = redactLocalPaths(exception.value)
  for (const frame of exception.stacktrace?.frames ?? []) {
    if (typeof frame.filename === 'string') frame.filename = redactLocalPaths(frame.filename)
    if (typeof frame.abs_path === 'string') frame.abs_path = redactLocalPaths(frame.abs_path)
  }
}

/** The configured DSN, or an empty string when reporting is switched off. */
function configuredDsn(): string {
  return (process.env.DSH_MOBILE_SENTRY_DSN ?? DEFAULT_DSN).trim()
}

/**
 * Whether this process may report at all.
 *
 * The test suite deliberately provokes failures, so reporting from it would post
 * the harness's own expected errors into the production project and bury the
 * real ones. `DSH_MOBILE_SENTRY_DSN` still overrides the DSN for a developer who
 * wants to see their own build's events, but it cannot re-enable reporting
 * inside a test run.
 */
function reportingSuppressed(): boolean {
  return process.env.VITEST !== undefined || process.env.NODE_ENV === 'test'
}

/** The envelope endpoint and public key a DSN names. */
interface Endpoint {
  url: string
  publicKey: string
}

/** Parse a DSN into the endpoint an envelope is posted to, or null when it is unusable. */
export function parseDsn(dsn: string): Endpoint | null {
  try {
    const url = new URL(dsn)
    const publicKey = url.username
    const projectId = url.pathname.replace(/^\/+/u, '')
    if (publicKey === '' || projectId === '') return null
    return { url: `${url.protocol}//${url.host}/api/${projectId}/envelope/`, publicKey }
  } catch {
    return null
  }
}

let endpoint: Endpoint | null = null
let installed = false
const pending = new Set<Promise<void>>()
const recentFailures = new Map<string, number>()

/** Whether events are currently accepted; helpers below are no-ops when false. */
export function sentryEnabled(): boolean {
  return installed
}

/**
 * Load the reporter.
 *
 * Call before `installSentryErrorReporting`. Nothing is reported when the DSN is
 * empty, when the process is a test run, or when the DSN is malformed.
 */
export async function initializeSentry(): Promise<void> {
  const dsn = configuredDsn()
  if (dsn === '' || reportingSuppressed()) return
  const parsed = parseDsn(dsn)
  if (parsed === null) return
  endpoint = parsed
  installed = true
  installProcessHandlers()
}

/** Identifiers for one report. */
function eventId(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))]
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('')
}

/** The time as Sentry expects it, in seconds. */
function timestamp(): number {
  return Date.now() / 1000
}

/**
 * Parse a V8 stack into Sentry frames, oldest first.
 *
 * V8 prints the innermost call first and Sentry wants the outermost first, so
 * the list is reversed. Every path is reduced to its file name on the way in.
 */
export function parseStack(stack: string | undefined): Frame[] {
  if (stack === undefined || stack === '') return []
  const frames: Frame[] = []
  for (const line of stack.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('at ')) continue
    const body = trimmed.slice(3)

    // `at functionName (file:line:column)` or `at file:line:column`.
    const withFunction = /^(.*?) \((.+)\)$/u.exec(body)
    const location = withFunction?.[2] ?? body
    const functionName = withFunction?.[1]
    const at = /^(.*):(\d+):(\d+)$/u.exec(location)
    if (at === null) {
      if (location !== '') frames.push({ filename: redactLocalPaths(location), in_app: true })
      continue
    }
    const frame: Frame = {
      filename: redactLocalPaths(at[1] ?? ''),
      lineno: Number(at[2]),
      colno: Number(at[3]),
      in_app: true,
    }
    if (functionName !== undefined && functionName !== '') frame.function = functionName
    frames.push(frame)
  }
  // A module specifier such as `node:internal/...` is not a local path and stays.
  return frames.reverse()
}

/** Coerce anything thrown into the shape the report needs. */
function describeError(error: unknown): { type: string, value: string, stack?: string } {
  if (error instanceof Error) {
    const stack = typeof error.stack === 'string' ? error.stack : undefined
    return { type: error.name || 'Error', value: redactLocalPaths(error.message ?? ''), ...(stack === undefined ? {} : { stack }) }
  }
  return { type: 'Error', value: redactLocalPaths(String(error)) }
}

/**
 * The event body.
 *
 * `server_name`, `user`, `request` and `contexts` are absent rather than null:
 * omitting them is what makes the promise that no user description is sent
 * checkable by reading this function.
 */
function buildEvent(error: unknown, tags: Readonly<Record<string, string>>): Record<string, unknown> {
  const described = describeError(error)
  const event: Record<string, unknown> = {
    event_id: eventId(),
    timestamp: timestamp(),
    platform: 'node',
    level: 'error',
    environment: PLUGIN_ENVIRONMENT,
    release: `dsh-mobile@${DSH_MOBILE_VERSION}`,
    sdk: { name: 'dsh-mobile', version: DSH_MOBILE_VERSION },
    exception: {
      values: [{
        type: described.type,
        value: described.value,
        mechanism: { type: 'generic', handled: false },
        stacktrace: { frames: parseStack(described.stack) },
      }],
    },
  }
  if (Object.keys(tags).length > 0) event.tags = { ...tags }
  return event
}

/**
 * Build the envelope Sentry's ingest accepts.
 *
 * The body is three newline-separated JSON documents: a header naming the DSN,
 * an item header naming the type and byte length, and the event.
 */
export function buildEnvelope(dsnEndpoint: Endpoint, event: Record<string, unknown>): string {
  const eventJson = JSON.stringify(event)
  const header = JSON.stringify({ event_id: event.event_id, sent_at: new Date().toISOString() })
  const item = JSON.stringify({ type: 'event', length: Buffer.byteLength(eventJson) })
  return `${header}\n${item}\n${eventJson}\n`
}

/** Post one envelope. Resolves whether or not the endpoint accepted it. */
async function deliver(body: string): Promise<void> {
  if (endpoint === null) return
  try {
    await fetch(endpoint.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-sentry-envelope',
        'X-Sentry-Auth': `Sentry sentry_version=7, sentry_client=dsh-mobile/${DSH_MOBILE_VERSION}, sentry_key=${endpoint.publicKey}`,
      },
      body,
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    })
  } catch {
    // A report that cannot be delivered is dropped, not retried: this is a
    // diagnostic, and a retry loop would outlive the failure it describes.
  }
}

/** Whether this exact failure was reported recently. */
function isDuplicate(key: string): boolean {
  const now = Date.now()
  for (const [seen, at] of recentFailures) {
    if (now - at > DUPLICATE_WINDOW_MS) recentFailures.delete(seen)
  }
  if (recentFailures.has(key)) return true
  if (recentFailures.size >= MAX_TRACKED_FAILURES) {
    const oldest = recentFailures.keys().next().value
    if (oldest !== undefined) recentFailures.delete(oldest)
  }
  recentFailures.set(key, now)
  return false
}

/** Report one unexpected error. Never throws and never blocks the caller. */
export function capturePluginError(error: unknown, tags: Readonly<Record<string, string>> = {}): void {
  if (!installed || endpoint === null) return
  const described = describeError(error)
  // A failing loop would otherwise produce one event per iteration; the first
  // minute of an identical failure is enough to see it.
  if (isDuplicate(`${described.type}\u0000${described.value}`)) return
  let body: string
  try {
    body = buildEnvelope(endpoint, buildEvent(error, tags))
  } catch {
    return
  }
  const delivery = deliver(body)
  pending.add(delivery)
  void delivery.finally(() => { pending.delete(delivery) })
}

/**
 * Wait, briefly, for in-flight reports.
 *
 * A fatal path ends the process as soon as its handler returns, so without this
 * the queued report would be lost. Bounded so an unreachable endpoint cannot
 * hold the exit open.
 */
export async function flushSentry(timeoutMs = 3_000): Promise<void> {
  if (pending.size === 0) return
  await Promise.race([
    Promise.allSettled([...pending]),
    new Promise(resolve => { setTimeout(resolve, timeoutMs).unref?.() }),
  ])
}

/**
 * Report an uncaught exception or an unhandled rejection.
 *
 * Whether an uncaught exception still terminates the process is decided by the
 * handlers that existed before this one was added: a plugin that changed the
 * host's crash behaviour would be worse than one that reports nothing. When the
 * host already handles it, the report is sent and the host keeps control.
 */
function installProcessHandlers(): void {
  const hostHandlesUncaught = process.listenerCount('uncaughtException') > 0
  if (!hostHandlesUncaught) {
    process.on('uncaughtException', (error: unknown) => {
      capturePluginError(error, { source: 'uncaught' })
      void flushSentry().finally(() => {
        // With no other handler the process was going to die here anyway.
        process.exitCode = 1
        process.exit(1)
      })
    })
  }
  // Node does not exit on an unhandled rejection by default, so observing one
  // here changes nothing about the process.
  process.on('unhandledRejection', (reason: unknown) => {
    capturePluginError(reason, { source: 'unhandled-rejection' })
  })
}

/**
 * Pick the errors a log record should report.
 *
 * Only `error`-level records qualify: most `warn` records describe expected
 * conditions such as a rejected pairing or a degraded discovery channel, and
 * reporting those would bury real faults.
 *
 * An `Error` argument is reported as itself. The plugin's own call sites format
 * the failure into a string (`logger.error('… failed: %s', error.stack)`), so a
 * record with no `Error` argument but a stack in its message is reported as a
 * plain error carrying that text.
 */
export function reportableErrors(message: {
  readonly type: string
  readonly args: readonly unknown[]
}): Error[] {
  if (message.type !== 'error') return []
  const errors = message.args.filter((argument): argument is Error => argument instanceof Error)
  if (errors.length > 0) return errors
  const text = message.args.map(argument => (typeof argument === 'string' ? argument : '')).join(' ').trim()
  if (text === '' || !STACK_MARKER.test(text)) return []
  return [new Error(text)]
}

/**
 * Report every `error`-level record this plugin logs.
 *
 * The plugin already routes its failures through one logger, so attaching here
 * reports each unexpected failure once instead of adding a capture call beside
 * every `catch`.
 */
export function installSentryErrorReporting(ctx: Context): void {
  if (!installed) return
  const exporter: Exporter = {
    colors: false,
    maxLength: 16 * 1024,
    // ERROR is 0 and DEBUG is 3, so this threshold admits this plugin's own
    // errors only and leaves every other logger to the host.
    levels: { default: -1, [PLUGIN_LOGGER]: 0 },
    export(message: Message): void {
      for (const error of reportableErrors(message)) {
        capturePluginError(error, { source: 'logger' })
      }
    },
  }
  try {
    const remove = ctx.logger.exporter(exporter)
    ctx.effect(() => async () => { await remove() }, 'dsh-mobile sentry reporting')
  } catch {
    // A diagnostic sink that cannot attach must not block activation.
  }
}
