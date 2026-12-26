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

export interface ConnectionInput {
  origin: GatewayOrigin
  initialUrl: string
  pairTarget: PairingTarget | null
}

export interface DiscoveredGateway {
  deviceName: string
  origin: GatewayOrigin
  instanceId: string
}

interface Ipv4Range {
  network: number
  prefix: number
}

export const DISCOVERY_QUERY: string = 'DSH_MOBILE_DISCOVER_V1'
export const DISCOVERY_PROTOCOL: number = 1
export const DISCOVERY_DEFAULT_PORT: number = 3443
export const MAX_DOWNLOAD_BYTES: number = 256 * 1024 * 1024
export const STALE_DOWNLOAD_AGE_MS: number = 24 * 60 * 60 * 1000

const CPOLAR_SUFFIXES: string[] = ['.cpolar.cn', '.cpolar.io', '.cpolar.top', '.cpolar.com']
const CLOUDFLARED_SUFFIXES: string[] = ['.trycloudflare.com']
const SUPPORTED_REMOTE_SUFFIXES: string[] = ['.ts.net', '.cpolar.cn', '.cpolar.io', '.cpolar.top', '.cpolar.com', '.trycloudflare.com']
const DISCOVERY_KEYS: string[] = ['deviceName', 'instanceId', 'origin', 'port', 'protocol']
const DISCOVERY_UNSAFE_NAME_CHARS: RegExp = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/
const DOWNLOAD_MIME_TYPE: RegExp = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+*-]+$/
const DOWNLOAD_CONTROL_CHARS: RegExp = /[\u0000-\u001f\u007f]/g
const DOWNLOAD_SEPARATORS: RegExp = /[\\/]+/g
const MAX_DOWNLOAD_FILENAME_CHARS: number = 120

const NON_ROUTABLE_RANGES: Ipv4Range[] = [
  { network: 0x00000000, prefix: 8 },
  { network: 0x0a000000, prefix: 8 },
  { network: 0x64400000, prefix: 10 },
  { network: 0x7f000000, prefix: 8 },
  { network: 0xa9fe0000, prefix: 16 },
  { network: 0xac100000, prefix: 12 },
  { network: 0xc0000000, prefix: 24 },
  { network: 0xc0000200, prefix: 24 },
  { network: 0xc01fc400, prefix: 24 },
  { network: 0xc034c100, prefix: 24 },
  { network: 0xc0586300, prefix: 24 },
  { network: 0xc0a80000, prefix: 16 },
  { network: 0xc0af3000, prefix: 24 },
  { network: 0xc6120000, prefix: 15 },
  { network: 0xc6336400, prefix: 24 },
  { network: 0xcb007100, prefix: 24 },
  { network: 0xe0000000, prefix: 4 },
  { network: 0xf0000000, prefix: 4 },
]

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
  return { origin, instanceId, token, requiresCa, mode: isRemoteCandidate(origin.host) ? 'REMOTE' : 'LAN' }
}

/** Accept a literal IPv4 as remote only when globally routable (IANA special-purpose excluded). */
export function isPublicIpv4(host: string): boolean {
  if (!IPV4.test(host)) return false
  const parts: string[] = host.split('.')
  if (parts.length !== 4) return false
  const octets: number[] = []
  for (const part of parts) {
    const num: number = Number(part)
    if (!Number.isInteger(num) || num < 0 || num > 255) return false
    octets.push(num)
  }
  const value: number = (((octets[0] * 256 + octets[1]) * 256 + octets[2]) * 256 + octets[3]) >>> 0
  for (const range of NON_ROUTABLE_RANGES) {
    const mask: number = range.prefix === 0 ? 0 : ((0xffffffff << (32 - range.prefix)) >>> 0)
    if (((value & mask) >>> 0) === range.network) return false
  }
  return true
}

export function isSupportedRemoteHost(host: string): boolean {
  const normalized: string = host.toLowerCase()
  return SUPPORTED_REMOTE_SUFFIXES.some((suffix: string) => normalized.endsWith(suffix))
}

export function isCpolarHost(host: string): boolean {
  const normalized: string = host.toLowerCase()
  return CPOLAR_SUFFIXES.some((suffix: string) => normalized.endsWith(suffix))
}

export function needsTailscaleVpnNotice(host: string): boolean {
  return host.toLowerCase().endsWith('.ts.net')
}

export function isRemoteCandidate(host: string): boolean {
  const normalized: string = host.toLowerCase().replace(/\.+$/, '')
  if (isSupportedRemoteHost(normalized)) return true
  if (isPublicIpv4(normalized)) return true
  if (
    normalized.length === 0 ||
    normalized.includes(':') ||
    normalized === 'localhost' ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.lan') ||
    normalized.endsWith('.home') ||
    normalized.endsWith('.internal') ||
    normalized.endsWith('.localhost')
  ) {
    return false
  }
  const labels: string[] = normalized.split('.')
  if (labels.length < 2 || labels.every((label: string) => /^[0-9]+$/.test(label))) return false
  return labels.every((label: string) => DNS_LABEL.test(label))
}

export function isAllowedForMode(mode: AccessMode, host: string): boolean {
  return mode === 'REMOTE' ? isRemoteCandidate(host) : !isRemoteCandidate(host)
}

export function parseManualOriginInput(raw: string): GatewayOrigin | null {
  return normalizeOrigin(raw)
}

/**
 * Parses a manual connection URL: a plain HTTPS origin, `/mobile-access/pair`,
 * or a validated pairing link with `#key=...` or `#instance=...&token=...`.
 */
export function parseConnectionInput(raw: string): ConnectionInput | null {
  const value: string = raw.trim()
  if (value.length === 0 || value.length > 4096 || INVALID_URL.test(value) || value.includes('@')) return null
  const origin: GatewayOrigin | null = parseOriginWithSchemes(value, ['https'])
  if (origin === null) return null
  const schemeAt: number = value.toLowerCase().indexOf('://') + 3
  const pathAt: number = value.indexOf('/', schemeAt)
  const queryAt: number = value.indexOf('?', schemeAt)
  const hashAt: number = value.indexOf('#', schemeAt)
  if (queryAt >= 0) return null
  if (pathAt < 0) {
    if (hashAt >= 0) return null
    return { origin, initialUrl: origin.serialized, pairTarget: null }
  }
  const path: string = value.substring(pathAt, hashAt < 0 ? value.length : hashAt)
  if (path === '/') {
    if (hashAt >= 0) return null
    return { origin, initialUrl: origin.serialized, pairTarget: null }
  }
  if (path !== PAIR_PATH) return null
  if (hashAt < 0) {
    return { origin, initialUrl: origin.serialized + PAIR_PATH, pairTarget: null }
  }
  const pairTarget: PairingTarget | null = parsePairingTarget(value)
  if (pairTarget === null) return null
  const fragment: string = value.substring(hashAt + 1)
  return {
    origin: pairTarget.origin,
    initialUrl: pairTarget.origin.serialized + PAIR_PATH + '#' + fragment,
    pairTarget,
  }
}

/** Validates a LAN discovery announcement matching LanDiscovery.kt parseAnnouncement. */
export function parseDiscoveryAnnouncement(raw: string, remoteAddress: string | null): DiscoveredGateway | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return null
  let parsed: Object
  try {
    parsed = JSON.parse(raw) as Object
  } catch (_) {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const body: Record<string, Object> = parsed as Record<string, Object>
  const keys: string[] = Object.keys(body).sort()
  if (keys.length !== DISCOVERY_KEYS.length || keys.some((key: string, index: number) => key !== DISCOVERY_KEYS[index])) {
    return null
  }
  if (typeof body.protocol !== 'number' || body.protocol !== DISCOVERY_PROTOCOL) return null
  if (typeof body.instanceId !== 'string' || !INSTANCE_ID.test(body.instanceId)) return null
  if (typeof body.deviceName !== 'string' || body.deviceName.trim().length === 0 || body.deviceName.length > 63 ||
    DISCOVERY_UNSAFE_NAME_CHARS.test(body.deviceName)) {
    return null
  }
  if (typeof body.origin !== 'string' || typeof body.port !== 'number') return null
  const origin: GatewayOrigin | null = normalizeOrigin(body.origin)
  if (origin === null || body.port !== origin.port) return null
  if (remoteAddress !== null && origin.host !== remoteAddress) return null
  return {
    deviceName: body.deviceName,
    origin,
    instanceId: body.instanceId,
  }
}

export function sanitizeDownloadFilename(raw: string): string {
  let cleaned: string = raw.replace(DOWNLOAD_CONTROL_CHARS, '').replace(DOWNLOAD_SEPARATORS, '')
  while (cleaned.includes('..')) {
    cleaned = cleaned.replace('..', '')
  }
  cleaned = cleaned.replace(/^[. ]+/, '').replace(/[. ]+$/, '')
  if (cleaned.length === 0) return 'download'
  if (cleaned.length > MAX_DOWNLOAD_FILENAME_CHARS) {
    const dotIndex: number = cleaned.lastIndexOf('.')
    if (dotIndex > 0 && cleaned.length - dotIndex <= 16) {
      const ext: string = cleaned.substring(dotIndex)
      const stemLimit: number = MAX_DOWNLOAD_FILENAME_CHARS - ext.length
      const stem: string = stemLimit > 0 ? cleaned.substring(0, stemLimit).replace(/[. ]+$/, '') : ''
      cleaned = stem.length > 0 ? stem + ext : cleaned.substring(0, MAX_DOWNLOAD_FILENAME_CHARS)
    } else {
      cleaned = cleaned.substring(0, MAX_DOWNLOAD_FILENAME_CHARS).replace(/[. ]+$/, '')
    }
  }
  return cleaned.length > 0 ? cleaned : 'download'
}

export function downloadFilenameFromContentDisposition(header: string | null): string | null {
  if (header === null || typeof header !== 'string') return null
  const trimmed: string = header.trim()
  if (trimmed.length === 0) return null
  const extMatch: RegExpMatchArray | null = trimmed.match(/;\s*filename\*\s*=\s*([^;]+)/i)
  if (extMatch !== null) {
    const rawValue: string = extMatch[1].trim().replace(/^"(.*)"$/, '$1')
    const quoteEnd: number = rawValue.indexOf("''")
    const encoded: string = quoteEnd >= 0
      ? rawValue.substring(quoteEnd + 2)
      : rawValue.replace(/^[A-Za-z0-9_-]+'[^']*'/, '')
    try {
      const decoded: string = decodeURIComponent(encoded).trim()
      if (decoded.length > 0) return sanitizeDownloadFilename(decoded)
    } catch (_) {
      // Fall through to plain filename parameter when filename* is malformed.
    }
  }
  const plainMatch: RegExpMatchArray | null = trimmed.match(/;\s*filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))/i)
  if (plainMatch !== null) {
    const candidate: string = (plainMatch[1] !== undefined ? plainMatch[1].replace(/\\(.)/g, '$1') : plainMatch[2]).trim()
    if (candidate.length > 0) return sanitizeDownloadFilename(candidate)
  }
  return null
}

export function workspaceDownloadFilename(url: string): string | null {
  if (urlPathname(url) !== '/api/file') return null
  const schemeEnd: number = url.toLowerCase().indexOf('://')
  if (schemeEnd < 0) return null
  const queryAt: number = url.indexOf('?', schemeEnd + 3)
  if (queryAt < 0) return null
  const hashAt: number = url.indexOf('#', queryAt)
  const query: string = url.substring(queryAt + 1, hashAt < 0 ? url.length : hashAt)
  const pairs: string[] = query.split('&')
  for (const pair of pairs) {
    const eqAt: number = pair.indexOf('=')
    const key: string = eqAt >= 0 ? pair.substring(0, eqAt) : pair
    if (key !== 'path') continue
    const rawValue: string = eqAt >= 0 ? pair.substring(eqAt + 1) : ''
    try {
      const decoded: string = decodeURIComponent(rawValue.replace(/\+/g, '%20')).replace(/\\/g, '/')
      const slashAt: number = decoded.lastIndexOf('/')
      const base: string = slashAt >= 0 ? decoded.substring(slashAt + 1) : decoded
      if (base.length > 0 && base !== '.' && base !== '..') return base
    } catch (_) {
      return null
    }
    return null
  }
  return null
}

export function resolveDownloadFilename(url: string, contentDisposition: string | null): string {
  const fromHeader: string | null = downloadFilenameFromContentDisposition(contentDisposition)
  if (fromHeader !== null) return fromHeader
  const fromWorkspace: string | null = workspaceDownloadFilename(url)
  if (fromWorkspace !== null) return sanitizeDownloadFilename(fromWorkspace)
  const pathname: string = urlPathname(url)
  const slashAt: number = pathname.lastIndexOf('/')
  const rawBase: string = slashAt >= 0 ? pathname.substring(slashAt + 1) : pathname
  try {
    const decoded: string = decodeURIComponent(rawBase)
    if (decoded.trim().length > 0) return sanitizeDownloadFilename(decoded)
  } catch (_) {
    if (rawBase.trim().length > 0) return sanitizeDownloadFilename(rawBase)
  }
  return 'download'
}

function normalizedMimeType(raw: string | null): string | null {
  if (raw === null || typeof raw !== 'string') return null
  const semiAt: number = raw.indexOf(';')
  const value: string = (semiAt >= 0 ? raw.substring(0, semiAt) : raw).trim().toLowerCase()
  return DOWNLOAD_MIME_TYPE.test(value) ? value : null
}

function mimeTypeFromExtension(ext: string): string | null {
  switch (ext) {
    case 'pdf': return 'application/pdf'
    case 'txt': return 'text/plain'
    case 'log': return 'text/plain'
    case 'md': return 'text/markdown'
    case 'json': return 'application/json'
    case 'csv': return 'text/csv'
    case 'xml': return 'application/xml'
    case 'html': return 'text/html'
    case 'htm': return 'text/html'
    case 'css': return 'text/css'
    case 'js': return 'application/javascript'
    case 'ts': return 'text/typescript'
    case 'yaml': return 'application/yaml'
    case 'yml': return 'application/yaml'
    case 'png': return 'image/png'
    case 'jpg': return 'image/jpeg'
    case 'jpeg': return 'image/jpeg'
    case 'gif': return 'image/gif'
    case 'webp': return 'image/webp'
    case 'svg': return 'image/svg+xml'
    case 'mp3': return 'audio/mpeg'
    case 'wav': return 'audio/wav'
    case 'mp4': return 'video/mp4'
    case 'webm': return 'video/webm'
    case 'zip': return 'application/zip'
    case 'tar': return 'application/x-tar'
    case 'gz': return 'application/gzip'
    case 'hap': return 'application/octet-stream'
    case 'apk': return 'application/vnd.android.package-archive'
    case 'doc': return 'application/msword'
    case 'docx': return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    case 'xls': return 'application/vnd.ms-excel'
    case 'xlsx': return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    case 'ppt': return 'application/vnd.ms-powerpoint'
    case 'pptx': return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    case 'wasm': return 'application/wasm'
    case 'bin': return 'application/octet-stream'
    default: return null
  }
}

export function resolveDownloadMimeType(filename: string, reportedMime: string | null): string {
  const reported: string = normalizedMimeType(reportedMime) ?? 'application/octet-stream'
  if (reported !== 'application/octet-stream') return reported
  const dotAt: number = filename.lastIndexOf('.')
  if (dotAt < 0 || dotAt === filename.length - 1) return reported
  const ext: string = filename.substring(dotAt + 1).toLowerCase()
  return normalizedMimeType(mimeTypeFromExtension(ext)) ?? reported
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
