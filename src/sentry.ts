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

/**
 * Any URL inside a longer string, such as the `GET https://…` span name.
 *
 * Only whitespace and a quote end it. A bracket does not: an IPv6 authority
 * starts with one and a path may carry either, so stopping there would leave the
 * query string — where a token travels — outside the match.
 */
const EMBEDDED_URL = /[a-z][a-z0-9+.-]*:\/\/[^\s"']+/giu

/** A formatted failure that carries a stack, as `logger.error('…: %s', error.stack)` produces. */
const STACK_MARKER = /(?:^|\n)\s*at\s+\S/u

/**
 * Failures that record the user's own decision, not a defect.
 *
 * Three shapes reach the logger as errors because the code reports an
 * interrupted attempt as a failed one:
 *
 * - Declining the elevation prompt that enabling the LAN raises. It can arrive
 *   with no text at all, because the elevated process never starts and so
 *   writes nothing; the firewall code now names that case, and the exit code is
 *   matched too because reports from releases before that naming carry only the
 *   bare number.
 * - Aborting a component download — the panel was closed, or the transfer
 *   exceeded its time budget.
 * - DSH cancelling a call whose caller went away.
 *
 * Reporting any of them puts an error in the project every time somebody
 * changes their mind or their network is slow.
 */
/**
 * A failure that names its own timeout is never a user decision.
 *
 * The cancellation phrases above also describe an aborted transfer, and a real
 * timeout aborts the same way; without this, `cpolar_download_timeout` would be
 * filtered out of reports together with the noise it resembles.
 */
const NAMED_TIMEOUT = /_(?:download_)?timeout\b|\btimed out\b|\bTimeoutError\b/iu

const USER_DECLINED = new RegExp(
  [
    String.raw`\bcancell?ed by the user\b`,
    String.raw`\bthe operation was cancell?ed\b`,
    String.raw`\belevation was declined\b`,
    // `this operation was aborted` is AbortSignal's default reason, so it also
    // describes a transfer that hit its own deadline. A message that names a
    // timeout code is a failure, not a decision, and is excluded below.
    String.raw`\bthis operation was aborted\b`,
    String.raw`\bcall was cancell?ed\b`,
    // ERROR_CANCELLED as a PowerShell unsigned exit code or a Win32 code.
    String.raw`\bfirewall operation failed \((?:-1|1223|4294967295)\)`,
  ].join('|'),
  'iu',
)

/** One parsed stack frame. */
interface Frame {
  filename?: string
  function?: string
  lineno?: number
  colno?: number
  in_app?: boolean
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

/** Everything before the query string or fragment. */
function stripQuery(url: string): string {
  const cut = url.search(/[?#]/u)
  return cut < 0 ? url : url.slice(0, cut)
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
    // A file URL, which is how ESM names a module on disk. It allows spaces for
    // the same reason the home rule does: the path it names may hold a directory
    // with one, and stopping there would leave the account name behind (the URL
    // would end mid-directory). The query is cut first, or a token would ride
    // along inside the file name. Matched first so the drive rule cannot claim
    // the `C:` inside it.
    .replace(/file:\/\/\/[^\r\n'"()[\]]*/giu, match => basename(stripQuery(match)))
    // A path under a home directory, where the account name — the part that has
    // to go — may itself contain a space. The general rules below stop at
    // whitespace, so `C:\Users\Alice Smith\…` would keep `Alice Smith\…`. The
    // match is case-insensitive because a Windows path is: `c:\users\…` is the
    // same account directory. The Android roots are here too: a message that
    // quotes one — shared storage, or the app sandbox — names a directory the
    // same way, and the patterns are specific enough not to catch a URL path.
    .replace(
      /(?:[A-Za-z]:[\\/]Users[\\/]|\/home\/|\/Users\/|\/root\/|\/tmp\/|\/var\/folders\/|\/data\/data\/|\/storage\/emulated\/|\/sdcard\/)([^\r\n'"()[\]]*)/giu,
      // With nothing below the account directory the file name *is* the account
      // name, so there is no last segment worth keeping.
      (_, rest: string) => (/[\\/]/u.test(rest.replace(/[\\/]+$/u, '')) ? basename(rest) : '[user]'),
    )
    // A UNC path: `\\server\share\…`, which names a machine and a share. Spaces
    // are allowed for the same reason as above.
    .replace(/\\\\[^\r\n'"()[\]]*/gu, match => basename(match))
    // A Windows path. The lookbehind matters: without it the `s:/` inside
    // `https://host` reads as a drive and the URL is mangled into something that
    // still carries its query string.
    .replace(/(?<![A-Za-z0-9])[A-Za-z]:[\\/](?:[^\\/:*?"<>|\s]+[\\/])*[^\\/:*?"<>|\s]*/gu, match => basename(match))
    // A POSIX path: `/home/<name>/…`, `/Users/<name>/…`, `/root/…`.
    .replace(/(?:\/home\/|\/Users\/|\/root\/|\/tmp\/|\/var\/folders\/)[^\s'"()[\]]*/gu, match => basename(match))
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
    // A frame in Node's own internals is not this project's code. Sentry uses
    // `in_app` to pick the frame that names the issue, so marking every frame
    // as in-app would point each report at `node:internal/...`.
    const inApp = !/^node:/u.test(location)
    const at = /^(.*):(\d+):(\d+)$/u.exec(location)
    if (at === null) {
      if (location !== '') frames.push({ filename: redactLocalPaths(location), in_app: inApp })
      continue
    }
    const frame: Frame = {
      filename: redactLocalPaths(at[1] ?? ''),
      lineno: Number(at[2]),
      colno: Number(at[3]),
      in_app: inApp,
    }
    if (functionName !== undefined && functionName !== '') frame.function = functionName
    frames.push(frame)
  }
  // A module specifier such as `node:internal/...` is not a local path and stays.
  return frames.reverse()
}

/**
 * Coerce anything thrown, or a failure logged as text, into the shape the
 * report needs.
 *
 * A text failure may carry a whole stack (`logger.error('… failed: %s',
 * error.stack)`). The stack lines are split off so they become real frames:
 * leaving them inside the message would put the crash site in the issue title
 * and leave the frame list empty.
 */
function describeError(error: unknown): { type: string, value: string, stack?: string } {
  if (error instanceof Error) {
    const stack = typeof error.stack === 'string' ? error.stack : undefined
    return { type: error.name || 'Error', value: scrubErrorText(error.message ?? ''), ...(stack === undefined ? {} : { stack }) }
  }
  const text = String(error)
  const lines = text.split('\n')
  const firstFrame = lines.findIndex(line => /^\s*at\s+\S/u.test(line))
  if (firstFrame > 0) {
    return {
      type: 'Error',
      value: scrubErrorText(lines.slice(0, firstFrame).join(' ').trim()),
      stack: lines.slice(firstFrame).join('\n'),
    }
  }
  return { type: 'Error', value: scrubErrorText(text) }
}

/**
 * Clean an error's own text.
 *
 * A URL in a failure message names the endpoint that refused and, in its query
 * string, the credential that reached it — a pairing token on a rejected
 * handshake. The URL is reduced before the path rule sees it, because a path
 * scrubber leaves a query string untouched.
 */
function scrubErrorText(value: string): string {
  return redactLocalPaths(redactUrlsInText(value))
}

/**
 * The event body.
 *
 * `server_name`, `user`, `request` and `contexts` are absent rather than null:
 * omitting them is what makes the promise that no user description is sent
 * checkable by reading this function.
 *
 * Omitting `user` is also why every issue reports zero affected users. That number is
 * unmeasured, not zero, and it stays that way: the only stable identifier this project
 * has is the installation id, which is already the managed gateway's instance id, the
 * mDNS host name and the proxy name registered on a public frps. Sentry counts unique
 * users from `user` alone, so a tag would not fix the number either.
 *
 * `handled` follows the source. A record that reached the logger was caught and
 * described by the code that survived it, while an uncaught exception or an
 * unhandled rejection is the failure that ended the work — reporting the first
 * as a crash would inflate the crash-free rate with failures the App recovered
 * from, and hide the ones it did not.
 */
function buildEvent(error: unknown, tags: Readonly<Record<string, string>>): Record<string, unknown> {
  const described = describeError(error)
  const handled = tags.source === 'logger'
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
        mechanism: { type: 'generic', handled },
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
 * The handler is installed even when the host has one of its own. Node calls
 * every `uncaughtException` listener in turn, so adding one changes nothing
 * about how the host runs — but skipping it when the host handles the event, as
 * an earlier version did, meant a plugin crash was never reported at all,
 * because DSH installs its own handler before any plugin loads.
 *
 * Whether the process still exits is a separate question and follows the host:
 * when a handler already existed, the host owns that decision and this one only
 * reports; when none existed, the default behaviour is restored by exiting after
 * the report has had its bounded chance to leave.
 */
/**
 * Whether this process already carries the reporting handlers.
 *
 * A plugin can be activated, disposed and activated again — a reload does
 * exactly that — and each activation would otherwise add another pair of
 * listeners. Node starts warning at eleven, and the reports they produce would
 * all be the same one.
 */
let handlersInstalled = false

function installProcessHandlers(): void {
  if (handlersInstalled) return
  handlersInstalled = true
  const hostHandledUncaught = process.listenerCount('uncaughtException') > 0
  const hostHandledRejection = process.listenerCount('unhandledRejection') > 0
  process.on('uncaughtException', (error: unknown) => {
    capturePluginError(error, { source: 'uncaught' })
    if (hostHandledUncaught) return
    void flushSentry().finally(() => {
      // With no other handler the process was going to die here anyway.
      process.exitCode = 1
      process.exit(1)
    })
  })
  // Since Node 15 an unhandled rejection is fatal by default. Adding a listener
  // would suppress that and turn a crash into a silent continuation, so the
  // default is restored when no other handler was there to own the decision.
  process.on('unhandledRejection', (reason: unknown) => {
    capturePluginError(reason, { source: 'unhandled-rejection' })
    if (hostHandledRejection) return
    void flushSentry().finally(() => {
      process.exitCode = 1
      process.exit(1)
    })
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
 * textual failure: the stack is in the message, not attached to a new error.
 * Synthesising `new Error(text)` would replace the real stack with this
 * function's own call chain and then parse the embedded one a second time.
 */
export function reportableFailures(message: {
  readonly type: string
  readonly args: readonly unknown[]
}): (Error | string)[] {
  if (message.type !== 'error') return []
  const errors = message.args.filter((argument): argument is Error => argument instanceof Error)
  if (errors.length > 0) return errors
  const text = formatMessage(message.args).trim()
  if (text === '' || !STACK_MARKER.test(text)) return []
  // A declined elevation prompt reaches the logger as an error with a stack. A
  // timeout aborts the same way, so a message that names one is still reported.
  if (!NAMED_TIMEOUT.test(text) && USER_DECLINED.test(text)) return []
  return [text]
}

/** Backward-compatible view for callers that only want `Error` instances. */
export function reportableErrors(message: {
  readonly type: string
  readonly args: readonly unknown[]
}): Error[] {
  return reportableFailures(message).filter((value): value is Error => value instanceof Error)
}

/**
 * Expand a `%s`-style line the way the logger would.
 *
 * The exporter receives the raw arguments, not the formatted line, so a record
 * logged as `logger.error('… failed: %s', stack)` arrives as `['… failed: %s',
 * stack]`. Joining the arguments leaves the placeholder in the report, which
 * reads as a formatting failure rather than a failure.
 */
function formatMessage(args: readonly unknown[]): string {
  const [first, ...rest] = args
  if (first === undefined) return ''
  if (typeof first !== 'string') return args.map(argument => String(argument)).join(' ')
  let index = 0
  return first.replace(/%[sdifjoO%]/gu, (match) => {
    if (match === '%%') return '%'
    if (index >= rest.length) return match
    return String(rest[index++])
  })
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
      for (const failure of reportableFailures(message)) {
        capturePluginError(failure, { source: 'logger' })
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
