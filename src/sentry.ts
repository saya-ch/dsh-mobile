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
 * - Only an error's stack. A path inside this package keeps the part below the
 *   package root (`lib/index.mjs`), so a frame can be matched to an uploaded
 *   source map; every other path is reduced to its file name. Both drop the
 *   directories above, because an absolute path carries the operating system
 *   account name on the way to the user's home directory.
 * - Every report says which side of the plugin boundary the failure came from
 *   (the `origin` tag), because `release` cannot tell them apart: everything this
 *   reporter sends is stamped with this plugin's version.
 * - The machine name is never sent (`server_name` is omitted).
 * - The user, the device and the request are never described, because this
 *   process holds a user's sessions, pairing credentials and gateway tokens.
 * - A report is dropped rather than queued when the network fails: reporting is
 *   a diagnostic and must not accumulate state or grow a retry loop.
 *
 * Initialization is best effort and deferred to activation.
 */
import type { Context, Exporter, Message } from '@deepseek-ai/cordis'
import { statSync } from 'node:fs'
import { DSH_MOBILE_VERSION } from './version.js'

/** Shared by the plugin, the Android App and the Windows client; `environment` separates them. */
const DEFAULT_DSN = 'https://9e543dc9a0a764badc47bc825d9bb79e@o4512522079961088.ingest.us.sentry.io/4512522504765440'

/** Report source tag; the other two clients send `android` and `windows`. */
const PLUGIN_ENVIRONMENT = 'plugin'

/** The logger this plugin owns; records from any other logger stay local. */
const PLUGIN_LOGGER = 'dsh-mobile'

/**
 * Which side of the plugin boundary a failure came from, carried as the `origin` tag.
 *
 * The tag is named `origin` because that is the question it answers: the origin of
 * the failure, not its severity or its call path. Its values:
 *
 * - `plugin`: the innermost frame that names a module position is code this package
 *   ships — its own bundle, or a dependency installed inside its directory.
 * - `host`: that frame is anywhere else. That covers the host's own bundle, a
 *   dependency installed beside this package rather than inside it, and a location
 *   that names this package and then walks out of it with `..`, which is a virtual
 *   file name rather than a module the host loaded.
 * - `unknown`: no frame could be attributed (no stack, only `node:` internals, or
 *   nothing but frames that do not name a module position).
 *
 * The split reads what the location proves, and it proves one thing: whether it sits below
 * this package's directory. A dependency installed there travels with the package, so a
 * failure that starts in it is fixed here. A dependency the host hoisted into its own
 * `node_modules` is not provably this package's — the same package can be installed either
 * way, and the path cannot say which of the two it is looking at — so that frame reads
 * `host`. The cost is real and worth naming: a defect in a dependency this repository pins
 * can still be tagged `host` when the host hoisted it. That is accepted, because the
 * alternative is claiming every same-named package as this one's.
 *
 * The walk-out case is the one approximation in that rule. A virtual file name cannot be
 * attributed to a side at all, yet it has to land somewhere, and it is read as `host` so
 * the `origin:host` filter may drop it. That is a judgement about the mechanism that
 * produces such a name rather than something the path proves, and it is recorded here so
 * the next reader does not mistake it for a proof.
 *
 * Downstream usage, written in Sentry's own syntax: the exclusion operator is `!`, and a
 * `-` prefix is read as a tag named `-origin` rather than as a negation — which is how a
 * monitor first written with `-origin:host` came to match nothing at all and could never
 * fire. `!origin:host` drops the host's own faults so they stop being counted against this
 * plugin's release, which is the whole point of the field: `release` alone cannot separate
 * them. The volume alert adds `!origin:unknown` on top of it, so it counts only this
 * plugin's faults, while `unknown` itself stays visible in the project because
 * `!origin:host` does not exclude it. That split is deliberate: an unattributable failure
 * must not be hidden, and it must not drive a count named after this plugin either.
 *
 * Whether `!origin:host` also matches events that carry no `origin` tag at all is a reading
 * of the Sentry search documentation, not a behaviour verified against a live Sentry query:
 * on that reading the pre-launch backlog, which predates the tag, is still counted, which
 * is what the migration expects. No per-field verification has been run on the Sentry side,
 * so if that reading ever starts to matter, re-check it with a measured query before
 * relying on it.
 */
export type FailureOrigin = 'plugin' | 'host' | 'unknown'

/**
 * Where this package sits inside a plugin tree.
 *
 * DSH loads a plugin from its own directory below a `node_modules`, so a frame that
 * names this package carries `node_modules/dsh-mobile/` before the path below the
 * package root. Both separators are accepted because a Windows stack prints
 * backslashes, the comparison is case-insensitive because a Windows path is, and the
 * trailing separator is required so a sibling package such as
 * `dsh-mobile-funnel-win32-x64` is not read as this one. The `g` flag is deliberate:
 * a location is scanned for its last marker, which is what keeps a nested install
 * (`…/node_modules/dsh-mobile/node_modules/dsh-mobile/…`) on its inner copy.
 */
const PLUGIN_PACKAGE_SEGMENT = /node_modules[\\/]dsh-mobile[\\/]/giu

/** How long one delivery may take before it is abandoned. */
const DELIVERY_TIMEOUT_MS = 10_000

/** Identical failures within this window are reported once. */
const DUPLICATE_WINDOW_MS = 60_000
const SETUP_RETRY_WINDOW_MS = 15 * DUPLICATE_WINDOW_MS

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





/**
 * The part of a location below this package's root, exactly as it was printed, or null
 * when the location carries no package marker at all.
 *
 * The value is left unnormalised because the display rejection in `packageRemainder` has
 * to see the separators V8 printed — a trailing one still names a `node_modules`
 * directory — while both callers start from `normalisedTail` for the rest.
 */
function packageTail(location: string): string | null {
  // A file URL names the module on disk; its query or fragment is not a path.
  const path = /^file:/iu.test(location) ? stripQuery(location) : location
  let tail: string | null = null
  for (const match of path.matchAll(PLUGIN_PACKAGE_SEGMENT)) {
    tail = path.slice(match.index + match[0].length)
  }
  return tail
}

/**
 * A package tail with `/` separators and no leading or trailing separator, or null when
 * nothing is left below the package root.
 */
function normalisedTail(tail: string): string | null {
  const relative = tail.replace(/[\\/]+/gu, '/').replace(/^\/+|\/+$/gu, '')
  return relative === '' ? null : relative
}

/**
 * The part of a location below this package's root that may be *named* as a path in
 * this package, or null when it must not be.
 *
 * A dependency installed inside this package is rejected here because
 * `node_modules/ws/index.js` is not a file this package publishes under that name, and
 * the source map the frame would be matched against does not exist. The rejection
 * decides the displayed name only. Whether such a dependency's failure belongs to this
 * plugin is decided by `locationInsidePackage`, which is the attribution's own test and
 * does not read this rejection — otherwise a dependency that ships here and can be
 * upgraded here would be tagged `host` and filtered out of the alert.
 */
function packageRemainder(location: string): string | null {
  const tail = packageTail(location)
  if (tail === null) return null
  // A dependency installed *inside* this package is not a file this package publishes
  // below its root, so it keeps the file-name rule instead of being claimed as
  // `node_modules/…`. See above: this is about the name, not about the attribution.
  if (/(?:^|[\\/])node_modules[\\/]/iu.test(tail)) return null
  return normalisedTail(tail)
}

/**
 * A path with the percent escapes that can hide a separator or a dot decoded.
 *
 * `%2F` and `%5C` are separators to anything that decodes the name later, and `%2E` is a
 * dot, so a name that reads as one harmless segment here can be a `..` to that consumer.
 * The name is reported in this decoded form, which is also the form an uploaded artifact
 * would carry.
 */
function decodedPath(relative: string): string {
  return relative.replace(/%2f|%5c/giu, '/').replace(/%2e/giu, '.')
}

/** A dot segment in a `/`-separated path, which walks above the path it appears in. */
const ESCAPES_PACKAGE_ROOT = /(?:^|\/)\.\.(?:\/|$)/u

/**
 * The path of a file below this package's root, or null when the location is not a file
 * this package ships or does not stay below that root.
 *
 * A path that reaches the root and then walks out of it (`…/node_modules/dsh-mobile/../
 * ../home/alice/x.js`, or the same with `%2F` instead of `/`) is not a path below the
 * root: quoting it would print the directories the `..` walked into. It is rejected here
 * so the frame cannot be named as a path below the package root, and the attribution
 * says the same through `locationInsidePackage`.
 */
function pluginRelativePath(location: string): string | null {
  const remainder = packageRemainder(location)
  if (remainder === null) return null
  const relative = decodedPath(remainder)
  return ESCAPES_PACKAGE_ROOT.test(relative) ? null : relative
}

/**
 * Whether a location names code this package ships, for the attribution only.
 *
 * This is `pluginRelativePath`'s question with the display rejection removed. A
 * dependency installed inside this package is still below the package root: it travels
 * with the package and its version is pinned here, so a failure that starts in it can
 * be repaired in this repository and belongs to `plugin`. Reading it as `host` would put
 * it behind the `origin:host` filter, which is how a defect this repository could fix
 * stopped being reported. What `packageRemainder`'s rejection still guards is the name a
 * frame is reported under, and that is a different question.
 *
 * A path that walks out of the package root with `..` is rejected here as well, because
 * such a location comes from a virtual file name rather than from a module the host
 * loaded, so it is not this package's code no matter what prefix it shows.
 */
function locationInsidePackage(location: string): boolean {
  const tail = packageTail(location)
  if (tail === null) return false
  const relative = normalisedTail(tail)
  return relative !== null && !ESCAPES_PACKAGE_ROOT.test(decodedPath(relative))
}

/**
 * The file name of a location that names this package and then walks out of it.
 *
 * Such a location comes from a virtual file name — `//# sourceURL`, a `vm.Script`
 * filename, a source map's `sources` — not from a module the host loaded, so it is not
 * this package's code and must not be reported as a path below the package root. Its
 * last segment is the only part that is still a name rather than a route, so that is what
 * survives, and nothing the `..` walked into survives with it.
 */
function escapingPluginFilename(location: string): string | null {
  const remainder = packageRemainder(location)
  if (remainder === null) return null
  const relative = decodedPath(remainder)
  if (!ESCAPES_PACKAGE_ROOT.test(relative)) return null
  const name = basename(relative)
  return name === '' || name === '.' || name === '..' ? null : name
}

/**
 * The name a stack frame is reported under.
 *
 * A frame this package ships keeps its path below the package root, because that is
 * what the uploaded artifact is called and because a bare `index.mjs` cannot tell
 * `lib/index.mjs` from `lib/cli.js` or from `packages/question-fixes/lib/index.mjs`.
 * Every other frame falls through to `redactLocalPaths`, whose rules are narrower
 * than "file name only": they cut a path to its last segment when it sits under a
 * root that names a person (`/home`, `/Users`, `/root`, `/tmp`, `/var/folders`, a
 * drive letter, `/sdcard`, `/data/data`) and otherwise leave the value as the
 * scrubber found it — so a foreign path such as `/opt/vendor/lib/x.js` keeps its
 * directory, because nothing in it names a user. That is the pre-existing behaviour
 * of the scrubber, not a claim made here. `redactLocalPaths` itself is left alone:
 * it is the scrubber for free text, where the minimal form is the right one.
 */
function frameFilename(location: string): string {
  return pluginRelativePath(location)
    ?? escapingPluginFilename(location)
    ?? redactLocalPaths(location)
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
let hostVersion: string | undefined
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
export async function initializeSentry(dshVersion?: string): Promise<void> {
  const dsn = configuredDsn()
  if (dsn === '' || reportingSuppressed()) return
  const parsed = parseDsn(dsn)
  if (parsed === null) return
  endpoint = parsed
  hostVersion = dshVersion !== undefined && /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/u.test(dshVersion)
    ? dshVersion : undefined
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

/** One stack location, kept before redaction so the attribution can read it. */
interface RawFrame {
  location: string
  function?: string
  lineno?: number
  colno?: number
  inApp: boolean
}

/** One parsed stack: the frames to report, plus the evidence the attribution reads. */
interface ParsedStack {
  frames: Frame[]
  /**
   * Which side owns the innermost frame that names a module position, or null when the
   * stack carries no frame that can be attributed — empty, only `node:` internals, or
   * nothing but frames that do not name a module.
   */
  innermostOwner: 'plugin' | 'host' | null
}

/**
 * Split a V8 stack into locations, keeping each one exactly as V8 printed it.
 *
 * The raw location is what the attribution needs: after redaction a frame is a file
 * name, and `index.mjs` no longer says whether it came from this plugin, from the
 * host's own bundle or from a dependency.
 */
function rawFrames(stack: string | undefined): RawFrame[] {
  if (stack === undefined || stack === '') return []
  const frames: RawFrame[] = []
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
    if (at === null && location === '') continue
    const frame: RawFrame = at === null
      ? { location, inApp }
      : { location: at[1] ?? '', lineno: Number(at[2]), colno: Number(at[3]), inApp }
    if (functionName !== undefined && functionName !== '') frame.function = functionName
    frames.push(frame)
  }
  return frames
}

/** Redact and reverse one parsed stack, keeping the attribution evidence beside it. */
function parseStackDetail(stack: string | undefined): ParsedStack {
  const raw = rawFrames(stack)
  const frames = raw.map((entry): Frame => {
    const frame: Frame = { filename: frameFilename(entry.location), in_app: entry.inApp }
    if (entry.lineno !== undefined) frame.lineno = entry.lineno
    if (entry.colno !== undefined) frame.colno = entry.colno
    if (entry.function !== undefined) frame.function = entry.function
    return frame
  })
  return {
    // A module specifier such as `node:internal/...` is not a local path and stays.
    frames: frames.reverse(),
    innermostOwner: innermostOwner(raw),
  }
}

/**
 * Whether V8 printed a `:line:column` after this frame's location.
 *
 * This is a test on the text, not a claim about what the location names, and the
 * difference matters when reading it. V8 prints a frame for code it cannot place in a
 * module — `at async frp.zip`, `at <anonymous>`, `at native`, `at new Promise
 * (<anonymous>)`, `at async Promise.all (index 0)` — and none of those shapes carries a
 * position, which is what makes the test useful. A `file://` location keeps its
 * `:line:column` the same way, so it qualifies, and the raw frames have already split the
 * position off.
 *
 * Two consequences follow from it being a shape test, and both are accepted rather than
 * overlooked. A symbol V8 cannot place but which still carries a position — it would print
 * as `at async frp.zip:1:1` — passes the test and decides the tag, because nothing in the
 * text separates it from a real file. And a frame that fails the test hands the decision
 * to the frame below it, so a failure that starts inside a native addon or a host
 * anonymous callback is attributed to whoever called it. That is the over-attribution the
 * innermost-frame rule exists to avoid, accepted here because a frame with no position
 * says even less about the code than its caller does.
 */
function namesModulePosition(entry: RawFrame): boolean {
  return entry.lineno !== undefined && entry.colno !== undefined
}

/**
 * Which side owns the innermost frame that names a module position, or null when no
 * frame names one.
 *
 * V8 prints the innermost call first, so the first frame that is not a Node internal and
 * does name a module is the module the failure actually happened in. A `node:` frame is
 * skipped because Node is the mechanism on both sides, not a side: an
 * `ERR_INVALID_ARG_TYPE` raised by a Node API from this plugin's call is this plugin's
 * failure, and skipping the internal frame is what keeps it from being read as the
 * host's. A frame with no position is skipped for the same kind of reason, and what that
 * skip costs is recorded on `namesModulePosition`. No production event is known to put
 * one innermost: the `frpc` install failure `DSH-MOBILE-PLUGIN-2X` does carry
 * `at async frp.zip`, but as its outermost frame with `lib/index.mjs` inside it, so it
 * was attributed correctly before this rule existed. The rule is therefore a guard
 * against a way of misreading a stack rather than the repair of a misattribution that
 * was measured. The tag it feeds has not been observed in production either: `origin` is
 * added by this branch and no release carries it yet, so no filter has dropped anything
 * on its behalf.
 *
 * The location then decides with `locationInsidePackage`, the attribution's own test.
 * What that test can and cannot prove is recorded there: a location below this package's
 * directory is certainly this package's, while a location anywhere else is not provably
 * so.
 */
function innermostOwner(raw: readonly RawFrame[]): 'plugin' | 'host' | null {
  for (const entry of raw) {
    if (/^node:/u.test(entry.location)) continue
    if (!namesModulePosition(entry)) continue
    return locationInsidePackage(entry.location) ? 'plugin' : 'host'
  }
  return null
}

/**
 * Parse a V8 stack into Sentry frames, oldest first.
 *
 * V8 prints the innermost call first and Sentry wants the outermost first, so
 * the list is reversed. A frame this package ships keeps its path below the
 * package root; every other path is reduced to its file name.
 */
export function parseStack(stack: string | undefined): Frame[] {
  return parseStackDetail(stack).frames
}

/**
 * Which side of the plugin boundary a failure came from.
 *
 * The evidence is the stack, read before any redaction, and the deciding frame is the
 * **innermost one that names a module position** — V8 prints it first, and it is the
 * module the failure actually happened in. Two kinds of frame are skipped when looking
 * for it. A `node:` frame is skipped because Node is the mechanism on both sides rather
 * than a side of its own. A frame whose location ends in no `:line:column` is skipped
 * because it names no module: V8 prints `at async frp.zip` for a symbol it could not
 * place, and `at <anonymous>`, `at native`, `at new Promise (<anonymous>)` or
 * `at async Promise.all (index 0)` for code with no file. None of those says whose code
 * ran, so none is evidence of a side. Stopping at one would make a stack read as `host`
 * on no evidence whenever V8 put an unresolvable frame innermost, which is the shape this
 * rule removes. It is not a repair for a misattribution that was measured: the `frpc`
 * install failure `DSH-MOBILE-PLUGIN-2X` carries `at async frp.zip`, but as its
 * outermost frame with `lib/index.mjs` inside it, so it was attributed correctly before
 * this change as well.
 *
 * - The innermost frame is below `node_modules/dsh-mobile/` → `plugin`, whether it is
 *   this package's own bundle or a dependency installed inside the package directory,
 *   because both travel with the package and both are upgraded in this repository.
 * - The innermost frame is anywhere else → `host`. When the host calls into this plugin
 *   and the failure starts in host code, the host owns it; that mixed shape is exactly
 *   what the tag is for.
 *
 * `source` only decides when the stack carries **no** frame at all:
 *
 * - `logger`: only this plugin's own logger reaches the exporter — its threshold
 *   admits the `dsh-mobile` logger at ERROR and no other logger anywhere — so a
 *   record with no stack at all is this plugin's own report.
 * - `uncaught` / `unhandled-rejection`: nothing ties the failure to this package, so a
 *   report with no stack is left `unknown` rather than guessed as `host`, because a
 *   guess would let `!origin:host` drop a failure that was never attributed.
 *
 * A stack whose frames name no side — only `node:` internals, or only locations without
 * a module position — is `unknown` for both sources, and that is deliberate: `node:`
 * frames prove the call ran inside Node, which is the mechanism on both sides, so they
 * are evidence of neither side, and a frame that names no module is just as silent. The
 * distinction is not cosmetic — `DSH-MOBILE-PLUGIN-7` (the project's most frequent
 * issue) is a `logger` record whose whole stack is `node:net`, i.e. "another process owns
 * the port". That is the user's environment, not a defect here, and reading it as
 * `plugin` because the logger produced it kept it in this plugin's metrics. Deciding
 * `unknown` for both sources is the rule that can be stated once: no frame names a side,
 * so neither side is named. `!origin:host` keeps such an event visible, because it
 * excludes only the host; the volume alert excludes `unknown` separately rather than let
 * an unattributed failure count as this plugin's.
 *
 * Why the innermost frame rather than "any frame of this package": with "any", a host
 * failure that merely passed through a plugin callback (`host boot → plugin callback →
 * host module resolution`) would be attributed to this plugin, which is the
 * over-attribution this tag exists to remove. The direction matters for a plugin
 * architecture: the host drives the plugin, so a host failure reached from a plugin
 * callback is the ordinary shape of a mixed stack, while the mirror case is rarer. The
 * stricter rule also keeps a failure that starts inside a dependency this plugin called
 * from being read as ours just because a plugin frame appears above it; the dependency's
 * own frame decides. Where that dependency lives then decides the tag: installed inside
 * this package, it is `plugin`, because the pin is in this repository and so is the
 * repair; installed outside it, it is `host`, and the frame list still carries our frames
 * so the call path stays readable. A middle rule ("the majority of frames", or "our frame
 * is somewhere in the top N") would be a threshold nobody could check against a real
 * event; "the innermost frame that is not a `node:` internal and names a module position"
 * reads straight off the stack and can be verified by hand.
 */
export function classifyOrigin(source: string | undefined, stack: string | undefined): FailureOrigin {
  return originFrom(source, parseStackDetail(stack))
}

/** The attribution rule, on an already parsed stack. */
function originFrom(source: string | undefined, parsed: ParsedStack): FailureOrigin {
  if (parsed.innermostOwner !== null) return parsed.innermostOwner
  // No frame names a side. A stack that is empty says who reported but not where the
  // failure is; a stack whose frames name no side — only `node:` internals, or only
  // locations without a module position — says where the call ran but not whose code made
  // it. Both are "cannot tell", and the logger's report is the same kind of statement
  // either way, so the logger fallback applies only to the empty stack. A stack with
  // frames but none that names a side gets no guess.
  return parsed.frames.length === 0 && source === 'logger' ? 'plugin' : 'unknown'
}

/** The fields of an error that an event is built from. */
interface DescribedError {
  type: string
  value: string
  stack?: string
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
function describeError(error: unknown): DescribedError {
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
 *
 * When the caller names a source, the tag set also carries `origin` (see
 * `FailureOrigin`). A capture that supplies no tags keeps the shape it had before
 * that field existed; every entry point supplies `source`, so every report the
 * reporter actually sends is attributed.
 *
 * Exported so the event contract can be asserted without a network round trip.
 */
export function buildEvent(error: unknown, tags: Readonly<Record<string, string>>): Record<string, unknown> {
  const described = describeError(error)
  return eventFrom(described, parseStackDetail(described.stack), tags)
}

/**
 * The event body for an error that was already described and parsed.
 *
 * Split out so the duplicate check and the event are built from **one** description and
 * **one** parse: the key needs `origin` now, and parsing twice per report would be
 * wasted work in exactly the failing loop the key exists to damp.
 */
function eventFrom(described: DescribedError, parsed: ParsedStack, tags: Readonly<Record<string, string>>): Record<string, unknown> {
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
        stacktrace: { frames: parsed.frames },
      }],
    },
  }
  if (Object.keys(tags).length > 0) event.tags = { ...tags, origin: originFrom(tags.source, parsed) }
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
    const response = await fetch(endpoint.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-sentry-envelope',
        'X-Sentry-Auth': `Sentry sentry_version=7, sentry_client=dsh-mobile/${DSH_MOBILE_VERSION}, sentry_key=${endpoint.publicKey}`,
      },
      body,
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    })
    // Ingest acknowledgements are never read. Leaving an unread response open
    // can keep Undici's parser paused until the peer closes the connection.
    await response.body?.cancel()
  } catch {
    // A report that cannot be delivered is dropped, not retried: this is a
    // diagnostic, and a retry loop would outlive the failure it describes.
  }
}

/** Whether this exact failure was reported recently. */
function isDuplicate(key: string, windowMs: number): boolean {
  const now = Date.now()
  for (const [seen, expires] of recentFailures) {
    if (now >= expires) recentFailures.delete(seen)
  }
  if (recentFailures.has(key)) return true
  if (recentFailures.size >= MAX_TRACKED_FAILURES) {
    const oldest = recentFailures.keys().next().value
    if (oldest !== undefined) recentFailures.delete(oldest)
  }
  recentFailures.set(key, now + windowMs)
  return false
}

/** These two known setup failures can recur on every retry. Keep the first report
 * and all local logs. A crash with the same message must still get its own report. */
function duplicateWindow(source: string | undefined, message: string): number {
  if (source === 'logger' && (
    message.startsWith('Another process is already listening on ')
    || /^managed LAN setup failed: (?:Error: )?Windows firewall (?:operation failed|setup did not start)\b/u.test(message)
  )) return SETUP_RETRY_WINDOW_MS
  return DUPLICATE_WINDOW_MS
}

/** The loader's scrubbed error names neither its resolution base nor the
 * actual package contents. Probe only our fixed, package-relative entry.
 * Never follow a path from a logged exception or report a local path. */
function companionEntryState(): 'present' | 'missing' | 'unreadable' {
  try {
    const entry = new URL('../packages/question-fixes/lib/index.mjs', import.meta.url)
    const stat = statSync(entry, { throwIfNoEntry: false })
    return stat?.isFile() && stat.size > 0 ? 'present' : 'missing'
  } catch { return 'unreadable' }
}

/** Report one unexpected error. Never throws and never blocks the caller. */
export function capturePluginError(error: unknown, tags: Readonly<Record<string, string>> = {}): void {
  if (!installed || endpoint === null) return
  const described = describeError(error)
  const parsed = parseStackDetail(described.stack)
  const origin = originFrom(tags.source, parsed)
  const key = [described.type, described.value, origin, tags.source].join('\u0000')
  if (isDuplicate(key, duplicateWindow(tags.source, described.value))) return
  let body: string
  try {
    if (described.value.includes('failed to import loader entry dsh-ui-fixes')
      && described.value.includes('Cannot find module')) {
      tags = { ...tags, question_fixes_entry: companionEntryState(), dsh_version: hostVersion ?? 'unknown' }
    }
    body = buildEnvelope(endpoint, eventFrom(described, parsed, tags))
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
