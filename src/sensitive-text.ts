/**
 * Shared whole-value screening for text that leaves the Host for a lock screen,
 * a notification or a home-screen widget.
 *
 * The same Session title reaches both the task-completion notification and the
 * live task-progress snapshot, so both must apply one rule set: a title that
 * quotes a path, a URL, a token or a key is dropped rather than truncated, and
 * a partial rewrite can never leave a username or file name behind.
 */

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/gu

/** Shapes that must not reach a lock screen, a notification or a widget. */
export const SENSITIVE_TEXT_PATTERNS: readonly RegExp[] = [
  /\b(?:https?|file):\/\/\S+/iu,
  // Windows drive paths, with spaces and quotes allowed inside the path.
  /[A-Za-z]:[\\/][^\r\n"']*/u,
  // UNC path.
  /\\\\[^\s"']+/u,
  // Home-relative POSIX path.
  /~[\\/][^\r\n"']*/u,
  // Multi-segment POSIX path, optionally quoted.
  /(?:^|[\s"'(])\/(?:[^\s/"']+\/)+[^\s"']*/u,
  // Single-segment POSIX path (e.g. /tmp).
  /(?:^|\s)\/[A-Za-z0-9._-]+(?=\s|$)/u,
  // JWT-looking compact serialization (also catches a truncated first segment).
  /\beyJ[\w-]{8,}/u,
  // AWS access key id.
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/u,
  // PEM private-key header (body is a single line, so the header is the leak).
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
  // "password is …" / "token was …" prose shapes.
  /\b(?:password|passphrase|token|secret)\s+(?:is|was)\s+\S+/iu,
  /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/u,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/u,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/iu,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/iu,
  /\b(?:api[_-]?key|access[_-]?token|token|secret|password|passwd)\s*[:=]\s*['"]?[^\s'"]{4,}/iu,
]

/**
 * Fold control characters, collapse whitespace, reject a sensitive shape and
 * bound the result by Unicode code point.
 * @param value - untrusted text from the Session or a Host plugin.
 * @param limit - maximum retained code points.
 * @returns the safe text, or `undefined` when it is empty or refused.
 */
export function boundedSensitiveText(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.normalize('NFC').replace(CONTROL_CHARACTERS, ' ').replace(/\s+/gu, ' ').trim()
  if (normalized === '') return undefined
  // Whole-value rejection, not partial replacement: the text is either safe or
  // omitted so no path/credential tail can survive.
  if (SENSITIVE_TEXT_PATTERNS.some(pattern => pattern.test(normalized))) return undefined
  const characters = Array.from(normalized)
  return characters.length > limit ? characters.slice(0, limit).join('').trim() : normalized
}
