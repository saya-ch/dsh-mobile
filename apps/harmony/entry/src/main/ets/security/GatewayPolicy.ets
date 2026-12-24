/**
 * Portable, dependency-free gateway security decisions.
 *
 * This file deliberately uses no HarmonyOS imports so the exact production
 * policy can also be exercised by the repository's Node test suite. It uses
 * the restricted ArkTS subset, not DOM URL parsing: WHATWG's IDNA/IPv4/path
 * normalisation must not change the authority a pairing key was issued for.
 */

export interface GatewayOrigin {
  host: string
  port: number
  serialized: string
}

export type AccessMode = 'LAN' | 'REMOTE'

export interface PairingTarget {
  origin: GatewayOrigin
  instanceId: string
  token: string
  requiresCa: boolean
  mode: AccessMode
}

export interface NativeSession {
  instanceId: string
  deviceId: string
  deviceToken: string | null
  deviceExpiresAt: number | null
  sessionToken: string
  csrfToken: string
  sessionExpiresAt: number
  installationId: string | null
}

export type NavigationAction = 'ALLOW' | 'EXTERNAL' | 'BLOCK'

const INSTANCE_ID: RegExp = /^[a-f0-9]{64}$/
const DEVICE_ID: RegExp = /^[a-f0-9]{32}$/
const OPAQUE_TOKEN: RegExp = /^[A-Za-z0-9_-]{43}$/
const PAIR_KEY: RegExp = /^dsh([12])\.([a-f0-9]{64})\.([A-Za-z0-9_-]{43})$/
const LEGACY_FRAGMENT: RegExp = /^instance=([a-f0-9]{64})&token=([A-Za-z0-9_-]{43})$/
const PAIR_PATH: string = '/mobile-access/pair'
const INVALID_URL: RegExp = /[\u0000-\u0020\u007f\\]/
const ASCII_HOST: RegExp = /^[a-z0-9.-]+$/
const DNS_LABEL: RegExp = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const IPV4: RegExp = /^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/
const PEM_CERTIFICATE_FRAME: RegExp = /^\s*-----BEGIN CERTIFICATE-----([A-Za-z0-9+/=\s]+)-----END CERTIFICATE-----\s*$/
export const AUTO_RENEW_COOLDOWN_MS: number = 15000

function authority(raw: string, schemes: string[]): string | null {
  if (raw.length === 0 || raw.length > 4096 || INVALID_URL.test(raw)) return null
  const schemeEnd: number = raw.indexOf('://')
  if (schemeEnd < 0 || schemes.indexOf(raw.substring(0, schemeEnd).toLowerCase()) < 0) return null
  const start: number = schemeEnd + 3
  let end: number = raw.length
  for (const marker of ['/', '?', '#']) {
    const position: number = raw.indexOf(marker, start)
    if (position >= 0) end = Math.min(end, position)
  }
  return end > start ? raw.substring(start, end) : null
}

function ipv4(host: string): string | null {
  if (!IPV4.test(host)) return null
  for (const part of host.split('.')) {
    if (Number(part) > 255) return null
  }
  return host
}

/** Canonicalise IPv6 without relying on a platform URL implementation. */
function ipv6(rawHost: string): string | null {
  const host: string = rawHost.toLowerCase()
  if (!/^[0-9a-f:]+$/.test(host) || host.indexOf(':::') >= 0 || host.split('::').length > 2) return null
  const halves: string[] = host.split('::')
  const left: string[] = halves[0].length > 0 ? halves[0].split(':') : []
  const right: string[] = halves.length === 2 && halves[1].length > 0 ? halves[1].split(':') : []
  if (left.some((part: string) => !/^[0-9a-f]{1,4}$/.test(part)) || right.some((part: string) => !/^[0-9a-f]{1,4}$/.test(part))) return null
  const missing: number = 8 - left.length - right.length
  if (missing < 0 || (halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null
  const normalizedLeft: string[] = left.map((part: string) => part.replace(/^0+(?=[0-9a-f])/, ''))
  const normalizedRight: string[] = right.map((part: string) => part.replace(/^0+(?=[0-9a-f])/, ''))
  const words: string[] = normalizedLeft.concat(new Array<string>(missing).fill('0'), normalizedRight)
  let bestStart: number = -1
  let bestLength: number = 0
  let start: number = -1
  for (let index: number = 0; index <= words.length; index++) {
    if (index < words.length && words[index] === '0') {
      if (start < 0) start = index
    } else {
      const length: number = index - (start < 0 ? index : start)
      if (start >= 0 && length >= 2 && length > bestLength) {
        bestStart = start
        bestLength = length
      }
      start = -1
    }
  }
  if (bestStart < 0) return words.join(':')
  const before: string = words.slice(0, bestStart).join(':')
  const after: string = words.slice(bestStart + bestLength).join(':')
  return before + '::' + after
}

function parseOriginWithSchemes(raw: string, schemes: string[]): GatewayOrigin | null {
  const rawAuthority: string | null = authority(raw, schemes)
  if (rawAuthority === null || rawAuthority.includes('@') || rawAuthority.includes('%')) return null
  let rawHost: string = rawAuthority
  let rawPort: string = ''
  let bracketed: boolean = false
  if (rawAuthority.startsWith('[')) {
    const close: number = rawAuthority.indexOf(']')
    if (close < 2) return null
    rawHost = rawAuthority.substring(1, close)
    bracketed = true
    const rest: string = rawAuthority.substring(close + 1)
    if (rest.length > 0) {
      if (!rest.startsWith(':')) return null
      rawPort = rest.substring(1)
    }
  } else {
    const colon: number = rawAuthority.lastIndexOf(':')
    if (colon >= 0) {
      if (rawAuthority.indexOf(':') !== colon) return null
      rawHost = rawAuthority.substring(0, colon)
      rawPort = rawAuthority.substring(colon + 1)
    }
  }
  let host: string | null = null
  if (bracketed || rawHost.includes(':')) {
    if (rawHost.includes('.')) return null
    host = ipv6(rawHost)
  } else {
    rawHost = rawHost.toLowerCase()
    host = ipv4(rawHost)
    if (host === null) {
      if (rawHost.length > 253 || !ASCII_HOST.test(rawHost) || rawHost.startsWith('.') || rawHost.endsWith('.')) return null
      const labels: string[] = rawHost.split('.')
      if (labels.some((label) => !DNS_LABEL.test(label))) return null
      // A browser can treat a final all-numeric label as a non-canonical IPv4
      // address (127.1, 0x7f000001 or 2130706433), not as a DNS name.
      if (/^[0-9]+$/.test(labels[labels.length - 1]) || labels[labels.length - 1].startsWith('0x')) return null
      host = rawHost
    }
  }
  if (host === null) return null
  if (rawPort.length > 0 && !/^[0-9]{1,5}$/.test(rawPort)) return null
  const port: number = rawPort.length > 0 ? Number(rawPort) : 443
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  const renderedHost: string = host.includes(':') ? '[' + host + ']' : host
  return { host, port, serialized: 'https://' + renderedHost + (port === 443 ? '' : ':' + port) }
}

export function normalizeOrigin(raw: string): GatewayOrigin | null {
  const value: string = raw.trim()
  const origin: GatewayOrigin | null = parseOriginWithSchemes(value, ['https'])
  if (origin === null) return null
  const rest: string = value.substring(value.toLowerCase().indexOf('://') + 3)
  const suffixAt: number = rest.search(/[/?#]/)
  if (suffixAt >= 0 && rest.substring(suffixAt) !== '/') return null
  return origin
}

export function isSameOrigin(origin: GatewayOrigin, candidate: string): boolean {
  const parsed: GatewayOrigin | null = parseOriginWithSchemes(candidate, ['https'])
  return parsed !== null && parsed.host === origin.host && parsed.port === origin.port
}

export function isPinnedAuthority(origin: GatewayOrigin, candidate: string): boolean {
  const parsed: GatewayOrigin | null = parseOriginWithSchemes(candidate, ['https', 'wss'])
  return parsed !== null && parsed.host === origin.host && parsed.port === origin.port
}

export function isExternalHttps(candidate: string): boolean {
  return parseOriginWithSchemes(candidate, ['https']) !== null
}

export function isExternalHttpOrHttps(candidate: string): boolean {
  return parseOriginWithSchemes(candidate, ['https', 'http']) !== null
}

export function navigationDecision(origin: GatewayOrigin, candidate: string, mainFrame: boolean, userGesture: boolean): NavigationAction {
  if (isSameOrigin(origin, candidate)) return 'ALLOW'
  if (mainFrame && userGesture && isExternalHttpOrHttps(candidate)) return 'EXTERNAL'
  return 'BLOCK'
}

export function isAllowedDownload(origin: GatewayOrigin, candidate: string): boolean {
  if (!isSameOrigin(origin, candidate) || candidate.includes('#') || candidate.includes('\\')) return false
  const pathStart: number = candidate.toLowerCase().indexOf('://') + 3
  const pathAt: number = candidate.indexOf('/', pathStart)
  const queryAt: number = candidate.indexOf('?', pathStart)
  const path: string = pathAt < 0 ? '' : candidate.substring(pathAt, queryAt < 0 ? candidate.length : queryAt)
  return isPublicDocumentPath(path)
}

/** Reject encoded separators, traversal and protected auth paths before a native write/read. */
export function isPublicDocumentPath(rawPath: string): boolean {
  let path: string
  try {
    path = decodeURIComponent(rawPath)
  } catch (_) {
    return false
  }
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || /[\u0000-\u001f\u007f]/.test(path)) return false
  if (path.split('/').some((part) => part === '.' || part === '..')) return false
  return path !== '/mobile-access' && !path.startsWith('/mobile-access/')
}

export function urlPathname(candidate: string): string {
  const schemeEnd: number = candidate.toLowerCase().indexOf('://')
  if (schemeEnd < 0) return ''
  const pathStart: number = schemeEnd + 3
  const pathAt: number = candidate.indexOf('/', pathStart)
  const queryAt: number = candidate.indexOf('?', pathStart)
  const hashAt: number = candidate.indexOf('#', pathStart)
  if (pathAt < 0) return '/'
  let end: number = candidate.length
  if (queryAt >= 0 && queryAt < end) end = queryAt
  if (hashAt >= 0 && hashAt < end) end = hashAt
  if (end < pathAt) return '/'
  return candidate.substring(pathAt, end)
}

export function isGatewayLoginPath(origin: GatewayOrigin, candidate: string): boolean {
  if (!isSameOrigin(origin, candidate)) return false
  let decoded: string
  try {
    decoded = decodeURIComponent(urlPathname(candidate))
  } catch (_) {
    return false
  }
  return decoded === '/mobile-access/login' || decoded === '/mobile-access/login/'
}

export function extractPemCertificateBase64(pem: string): string | null {
  if (pem.length === 0 || pem.length > 32768) return null
  const match: RegExpMatchArray | null = pem.match(PEM_CERTIFICATE_FRAME)
  if (match === null) return null
  const body: string = match[1].replace(/\s/g, '')
  if (body.length === 0 || body.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return null
  return body
}

export function canAutoRenewSession(lastAttemptAt: number, now: number): boolean {
  return lastAttemptAt <= 0 || now - lastAttemptAt >= AUTO_RENEW_COOLDOWN_MS
}

export function normalizePendingCookieOrigins(raw: Object, maxEntries: number = 64): string[] {
  if (!Array.isArray(raw)) return []
  const result: string[] = []
  const seen: Set<string> = new Set<string>()
  for (const entry of raw as Object[]) {
    if (result.length >= maxEntries) break
    if (typeof entry !== 'string') continue
    const origin: GatewayOrigin | null = normalizeOrigin(entry)
    if (origin === null || seen.has(origin.serialized)) continue
    seen.add(origin.serialized)
    result.push(origin.serialized)
  }
  return result
}

export function addPendingCookieOriginList(current: string[], originSerialized: string, maxEntries: number = 64): string[] {
  const normalized: GatewayOrigin | null = normalizeOrigin(originSerialized)
  const result: string[] = normalizePendingCookieOrigins(current as Object, maxEntries)
  if (normalized === null || result.indexOf(normalized.serialized) >= 0 || result.length >= maxEntries) return result
  result.push(normalized.serialized)
  return result
}

export function removePendingCookieOriginList(current: string[], removed: string[]): string[] {
  const removedSet: Set<string> = new Set<string>()
  for (const entry of removed) {
    const normalized: GatewayOrigin | null = normalizeOrigin(entry)
    if (normalized !== null) removedSet.add(normalized.serialized)
    removedSet.add(entry)
  }
  return current.filter((entry: string) => !removedSet.has(entry))
}

export function clearPendingCookieHostList(current: string[], host: string): string[] {
  const probe: string = host.includes(':') && !host.startsWith('[') ? 'https://[' + host + ']' : 'https://' + host
  const targetOrigin: GatewayOrigin | null = normalizeOrigin(probe)
  const targetHost: string = targetOrigin !== null ? targetOrigin.host : host.toLowerCase()
  return current.filter((entry: string) => {
    const normalized: GatewayOrigin | null = normalizeOrigin(entry)
    return normalized === null || normalized.host !== targetHost
  })
}

export function parsePairingTarget(raw: string): PairingTarget | null {
  const value: string = raw.trim()
  if (INVALID_URL.test(value) || value.includes('@')) return null
  const origin: GatewayOrigin | null = parseOriginWithSchemes(value, ['https'])
  if (origin === null) return null
  const schemeAt: number = value.toLowerCase().indexOf('://') + 3
  const pathAt: number = value.indexOf('/', schemeAt)
  const queryAt: number = value.indexOf('?', schemeAt)
  if (pathAt < 0 || (queryAt >= 0 && queryAt < pathAt)) return null
  const hashAt: number = value.indexOf('#', pathAt)
  if (value.substring(pathAt, hashAt < 0 ? value.length : hashAt) !== PAIR_PATH) return null
  if (hashAt < 0) return null
  const fragment: string = value.substring(hashAt + 1)
  const legacy: RegExpMatchArray | null = fragment.match(LEGACY_FRAGMENT)
  const keyed: RegExpMatchArray | null = fragment.startsWith('key=') ? fragment.substring(4).match(PAIR_KEY) : null
  if (legacy === null && keyed === null) return null
  const instanceId: string = legacy !== null ? legacy[1] : keyed![2]
  const token: string = legacy !== null ? legacy[2] : keyed![3]
  const requiresCa: boolean = keyed !== null && keyed[1] === '2'
  return { origin, instanceId, token, requiresCa, mode: isIpOrLocal(origin.host) ? 'LAN' : 'REMOTE' }
}

export function isIpOrLocal(host: string): boolean {
  return host.includes(':') || IPV4.test(host) || host === 'localhost'
}

export function requiresPrivateCa(target: PairingTarget): boolean {
  return target.mode === 'LAN' || target.requiresCa
}

function objectBody(body: string): Record<string, Object> {
  if (body.length > 32768) throw new Error('invalid_response')
  const value: Object = JSON.parse(body) as Object
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_response')
  return value as Record<string, Object>
}

function exactKeys(body: Record<string, Object>, required: string[]): void {
  const actual: string[] = Object.keys(body).filter((key) => key !== 'installationId').sort()
  const expected: string[] = required.slice().sort()
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) throw new Error('invalid_response')
}

function stringField(body: Record<string, Object>, name: string, pattern: RegExp): string {
  const value: Object = body[name]
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error('invalid_response')
  return value
}

function futureField(body: Record<string, Object>, name: string, now: number): number {
  const value: Object = body[name]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= now || value > 8640000000000000) throw new Error('invalid_response')
  return value
}

export function parseNativeSession(body: string, expectedInstanceId: string, requireDeviceCredential: boolean, now: number): NativeSession {
  if (!INSTANCE_ID.test(expectedInstanceId)) throw new Error('invalid_response')
  const value: Record<string, Object> = objectBody(body)
  exactKeys(value, requireDeviceCredential ? ['instanceId', 'deviceId', 'deviceToken', 'deviceExpiresAt', 'sessionToken', 'csrfToken', 'sessionExpiresAt'] : ['instanceId', 'deviceId', 'sessionToken', 'csrfToken', 'sessionExpiresAt'])
  const instanceId: string = stringField(value, 'instanceId', INSTANCE_ID)
  if (instanceId !== expectedInstanceId) throw new Error('invalid_response')
  const sessionExpiresAt: number = futureField(value, 'sessionExpiresAt', now)
  const deviceExpiresAt: number | null = requireDeviceCredential ? futureField(value, 'deviceExpiresAt', now) : null
  if (deviceExpiresAt !== null && deviceExpiresAt < sessionExpiresAt) throw new Error('invalid_response')
  const installationId: string | null = value.installationId === undefined ? null : stringField(value, 'installationId', INSTANCE_ID)
  return {
    instanceId,
    deviceId: stringField(value, 'deviceId', DEVICE_ID),
    deviceToken: requireDeviceCredential ? stringField(value, 'deviceToken', OPAQUE_TOKEN) : null,
    deviceExpiresAt,
    sessionToken: stringField(value, 'sessionToken', OPAQUE_TOKEN),
    csrfToken: stringField(value, 'csrfToken', OPAQUE_TOKEN),
    sessionExpiresAt,
    installationId,
  }
}

export function sessionCookies(session: NativeSession): string[] {
  const expiry: string = '; Path=/; Secure; SameSite=Strict; Expires=' + new Date(session.sessionExpiresAt).toUTCString()
  return [
    'dsh_ma_session=' + session.sessionToken + expiry + '; HttpOnly',
    'dsh_ma_csrf=' + session.csrfToken + expiry,
    '__Host-dsh_ma_session=' + session.sessionToken + expiry + '; HttpOnly',
    '__Host-dsh_ma_csrf=' + session.csrfToken + expiry,
  ]
}

export function expiredSessionCookies(): string[] {
  return ['dsh_ma_session', 'dsh_ma_csrf', '__Host-dsh_ma_session', '__Host-dsh_ma_csrf'].map((name) => name + '=; Path=/; Secure; SameSite=Strict; Max-Age=0')
}

export function normalizedDisplayName(raw: string): string | null {
  const value: string = raw.normalize('NFC').trim()
  return value.length > 0 && value.length <= 32 && !/[\u0000-\u001f\u007f]/.test(value) ? value : null
}

export function authFailureKind(status: number, errorCode: string): string {
  if (errorCode === 'device_revoked') return 'DEVICE_REVOKED'
  if (errorCode === 'device_expired') return 'DEVICE_EXPIRED'
  if (errorCode === 'source_network_untrusted') return 'SOURCE_NETWORK_UNTRUSTED'
  if (status === 401 || status === 403) return 'PAIRING_EXPIRED'
  if (status === 409) return 'DEVICE_LIMIT'
  if (status === 429) return 'RATE_LIMITED'
  if (status >= 500 && status <= 599) return 'SERVER_UNAVAILABLE'
  return 'INVALID_RESPONSE'
}
