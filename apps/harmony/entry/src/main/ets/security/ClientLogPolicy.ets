/**
 * Portable bounded diagnostic log policy with credential and token redaction.
 *
 * Uses no HarmonyOS SDK imports so the repository's Node test suite executes
 * the exact production redaction rules.
 */

export interface ClientLogEntry {
  timestamp: number
  level: string
  category: string
  message: string
}

export const MAX_LOG_ENTRIES: number = 120
export const MAX_LOG_MESSAGE_CHARS: number = 240

const PAIR_KEY_PATTERN: RegExp = /dsh[12]\.[A-Za-z0-9._-]+/g
const FRAGMENT_KEY_PATTERN: RegExp = /#key=[^\s]+/gi
const FRAGMENT_INSTANCE_PATTERN: RegExp = /#instance=[^\s]+/gi
const COOKIE_HEADER_PATTERN: RegExp = /Cookie:\s*[^\r\n]+/gi
const AUTH_HEADER_PATTERN: RegExp = /Authorization:\s*[^\r\n]+/gi
const SESSION_COOKIE_PATTERN: RegExp = /dsh_ma_(?:session|csrf)=[^;\s]+/gi
const DEVICE_TOKEN_PATTERN: RegExp = /deviceToken["']?\s*[:=]\s*["']?[A-Za-z0-9._-]+/gi
const SESSION_TOKEN_PATTERN: RegExp = /sessionToken["']?\s*[:=]\s*["']?[A-Za-z0-9._-]+/gi
const CSRF_TOKEN_PATTERN: RegExp = /csrfToken["']?\s*[:=]\s*["']?[A-Za-z0-9._-]+/gi
const QUERY_TOKEN_PATTERN: RegExp = /token=[A-Za-z0-9._%-]+/gi
const OPAQUE_TOKEN_PATTERN: RegExp = /(^|[^A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?=[^A-Za-z0-9_-]|$)/g
const CONTROL_AND_NEWLINE_PATTERN: RegExp = /[\r\n\u0000-\u001f\u007f]+/g
const MULTI_SPACE_PATTERN: RegExp = / {2,}/g

/** Redacts pairing keys, cookies, headers and opaque tokens, then bounds to a single line. */
export function redactSensitive(raw: string): string {
  if (typeof raw !== 'string') return ''
  let text: string = raw
  text = text.replace(COOKIE_HEADER_PATTERN, '[REDACTED]')
  text = text.replace(AUTH_HEADER_PATTERN, '[REDACTED]')
  text = text.replace(PAIR_KEY_PATTERN, '[PAIR_KEY]')
  text = text.replace(FRAGMENT_KEY_PATTERN, '#[REDACTED]')
  text = text.replace(FRAGMENT_INSTANCE_PATTERN, '#[REDACTED]')
  text = text.replace(SESSION_COOKIE_PATTERN, 'dsh_ma_cookie=[REDACTED]')
  text = text.replace(DEVICE_TOKEN_PATTERN, 'deviceToken=[REDACTED]')
  text = text.replace(SESSION_TOKEN_PATTERN, 'sessionToken=[REDACTED]')
  text = text.replace(CSRF_TOKEN_PATTERN, 'csrfToken=[REDACTED]')
  text = text.replace(QUERY_TOKEN_PATTERN, 'token=[REDACTED]')
  text = text.replace(OPAQUE_TOKEN_PATTERN, (_match: string, prefix: string): string => prefix + '[TOKEN]')
  text = text.replace(CONTROL_AND_NEWLINE_PATTERN, ' ')
  text = text.replace(MULTI_SPACE_PATTERN, ' ').trim()
  if (text.length > MAX_LOG_MESSAGE_CHARS) {
    text = text.substring(0, MAX_LOG_MESSAGE_CHARS)
  }
  return text
}

function sanitizeLabel(raw: string, fallback: string): string {
  const cleaned: string = raw.replace(CONTROL_AND_NEWLINE_PATTERN, ' ').trim()
  return cleaned.length > 0 ? cleaned.substring(0, 32) : fallback
}

/** Appends a redacted copy of `entry`, retaining at most `maxEntries` newest records. */
export function appendLogEntry(
  entries: ClientLogEntry[],
  entry: ClientLogEntry,
  maxEntries: number = MAX_LOG_ENTRIES,
): ClientLogEntry[] {
  const limit: number = maxEntries > 0 ? Math.floor(maxEntries) : 0
  if (limit === 0) return []
  const sanitized: ClientLogEntry = {
    timestamp: typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp) ? entry.timestamp : 0,
    level: sanitizeLabel(entry.level, 'INFO'),
    category: sanitizeLabel(entry.category, 'app'),
    message: redactSensitive(entry.message),
  }
  const next: ClientLogEntry[] = entries.slice()
  next.push(sanitized)
  if (next.length > limit) {
    return next.slice(next.length - limit)
  }
  return next
}

/** Formats entries chronologically with ISO timestamps and guaranteed redaction. */
export function formatLogEntries(entries: ClientLogEntry[]): string {
  const lines: string[] = []
  for (const entry of entries) {
    const time: string = typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp)
      ? new Date(entry.timestamp).toISOString()
      : new Date(0).toISOString()
    const level: string = sanitizeLabel(entry.level, 'INFO')
    const category: string = sanitizeLabel(entry.category, 'app')
    const message: string = redactSensitive(entry.message)
    lines.push(time + ' [' + level + '] [' + category + '] ' + message)
  }
  return lines.join('\n')
}
