import { lstat, mkdir, readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { dirname } from 'node:path'
import { writePrivateStateDurably } from './durable-state.js'
import { parseJsonText } from './json-file.js'
import { restrictPrivateFile } from './private-file.js'

export const OFFICIAL_IROH_RELAY_URL = 'https://relay.saya.work/'
export const MAX_IROH_RELAY_URLS = 8
/** Keep the encoded relay list well inside the 2200-byte pairing descriptor budget. */
export const MAX_IROH_RELAY_TOTAL_BYTES = 512
/** First sidecar release that understands --relay-url. */
export const IROH_RELAY_MIN_SIDECAR_VERSION = '0.1.0-alpha.3'
/**
 * First sidecar release that reports a recovery event after a reported
 * unreachable relay set recovers (`--relay-recovery`). The relay release
 * carries both the relay list and the recovery event.
 */
export const IROH_RELAY_RECOVERY_MIN_SIDECAR_VERSION = '0.1.0-alpha.3'
/** First sidecar release that accepts the in-place `network-change` command. */
export const IROH_NETWORK_CHANGE_MIN_SIDECAR_VERSION = '0.1.0-alpha.4'
/** First sidecar release that accepts `--relay-fallback-n0` for official relay fallback. */
export const IROH_RELAY_FALLBACK_N0_MIN_SIDECAR_VERSION = '0.1.0-alpha.4'
export type IrohRelayPolicy = 'mixed' | 'custom-only' | 'relay-only'
export const IROH_RELAY_POLICY_MIN_SIDECAR_VERSION = '0.1.0-alpha.5'

export function irohSidecarSupportsPolicy(version: string): boolean {
  return irohSidecarSupportsRelay(version) && compareIrohVersions(version, IROH_RELAY_POLICY_MIN_SIDECAR_VERSION) >= 0
}

export type IrohRelayMode = 'default' | 'official' | 'custom'

export interface IrohRelayConfig {
  readonly policy?: IrohRelayPolicy
  readonly mode?: IrohRelayMode
  readonly urls?: readonly string[]
}

export interface IrohRelaySettings {
  readonly policy?: IrohRelayPolicy
  readonly mode: IrohRelayMode
  readonly urls: readonly string[]
}

export interface IrohRelayConfiguration {
  readonly policy?: IrohRelayPolicy
  readonly policySupported: boolean
  readonly mode: IrohRelayMode
  readonly urls: readonly string[]
  readonly officialUrl: string
  readonly maxUrls: number
  readonly sidecarVersion: string
  readonly minSidecarVersion: string
  readonly relaySupported: boolean
  readonly invalid?: boolean
}

function invalid(message = 'iroh_relay_invalid'): never {
  throw new Error(message)
}

/** SemVer comparison sufficient for the pinned sidecar versions (strips build metadata). */
export function compareIrohVersions(left: string, right: string): number {
  const parse = (value: string): { core: number[]; pre: string[] } => {
    const withoutBuild = value.trim().replace(/^v/u, '').split('+')[0] ?? ''
    const [main = '', ...preParts] = withoutBuild.split('-')
    return { core: main.split('.').map(part => /^\d+$/u.test(part) ? Number.parseInt(part, 10) : 0), pre: preParts.join('-').split('.').filter(part => part.length > 0) }
  }
  const a = parse(left)
  const b = parse(right)
  for (let index = 0; index < 3; index++) {
    const difference = (a.core[index] ?? 0) - (b.core[index] ?? 0)
    if (difference !== 0) return difference
  }
  if (a.pre.length === 0 || b.pre.length === 0) {
    if (a.pre.length === b.pre.length) return 0
    return a.pre.length === 0 ? 1 : -1
  }
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index++) {
    const leftPart = a.pre[index]
    const rightPart = b.pre[index]
    if (leftPart === undefined) return -1
    if (rightPart === undefined) return 1
    if (leftPart === rightPart) continue
    const leftNumber = /^\d+$/u.test(leftPart) ? Number.parseInt(leftPart, 10) : undefined
    const rightNumber = /^\d+$/u.test(rightPart) ? Number.parseInt(rightPart, 10) : undefined
    if (leftNumber !== undefined && rightNumber !== undefined) return leftNumber - rightNumber
    if (leftNumber !== undefined) return -1
    if (rightNumber !== undefined) return 1
    return leftPart < rightPart ? -1 : 1
  }
  return 0
}

/** Whether the installed sidecar understands --relay-url. */
export function irohSidecarSupportsRelay(version: string): boolean {
  if (typeof version !== 'string' || version.trim() === '') return false
  return compareIrohVersions(version, IROH_RELAY_MIN_SIDECAR_VERSION) >= 0
}

/**
 * Whether the installed sidecar can report a relay recovery event.
 *
 * The event is opt-in (`--relay-recovery`) because a plugin that predates it
 * rejects an unknown event type while it waits for the pairing code.
 */
export function irohSidecarReportsRelayRecovery(version: string): boolean {
  if (typeof version !== 'string' || version.trim() === '') return false
  return compareIrohVersions(version, IROH_RELAY_RECOVERY_MIN_SIDECAR_VERSION) >= 0
}

/** Whether the installed sidecar supports the in-place `network-change` command. */
export function irohSidecarSupportsNetworkChange(version: string): boolean {
  return typeof version === 'string'
    && version.trim() !== ''
    && compareIrohVersions(version, IROH_NETWORK_CHANGE_MIN_SIDECAR_VERSION) >= 0
}

/** Whether the installed sidecar accepts `--relay-fallback-n0`. */
export function irohSidecarSupportsRelayFallbackN0(version: string): boolean {
  return typeof version === 'string'
    && version.trim() !== ''
    && compareIrohVersions(version, IROH_RELAY_FALLBACK_N0_MIN_SIDECAR_VERSION) >= 0
}

/** Validate one https relay origin; query, fragment, credentials, paths and IP literals are refused. */
export function normalizeIrohRelayUrl(value: unknown): string {
  if (typeof value !== 'string') invalid()
  const text = value.trim()
  if (text.length === 0 || text.length > 512) invalid()
  let url: URL
  try { url = new URL(text) } catch { invalid() }
  const bracketed = url.hostname.startsWith('[')
  const host = bracketed ? url.hostname.slice(1, -1) : url.hostname
  // An IP literal is refused on its own: it is a valid https origin, so it
  // must be rejected before the origin-shape checks decide anything.
  if (url.protocol === 'https:' && (bracketed || isIP(host) !== 0)) {
    invalid('iroh_relay_invalid: relay URL must use a domain name, not an IP address')
  }
  // Port 0 names no transport port at all: it is a configuration mistake,
  // not a relay the sidecar could dial.
  if (url.port === '0') {
    invalid('iroh_relay_invalid: relay URL must not name port 0')
  }
  if (url.protocol !== 'https:' || host.length === 0 || url.username !== '' || url.password !== ''
    || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    invalid()
  }
  return `${url.origin}/`
}

/** Resolve the configured mode into the concrete relay list sent to sidecars. */
export function parseIrohRelaySettings(raw: unknown): IrohRelaySettings {
  if (raw === undefined || raw === null) return Object.freeze({ mode: 'default', urls: Object.freeze([]) })
  if (typeof raw !== 'object' || Array.isArray(raw)) invalid()
  const record = raw as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.some(key => key !== 'mode' && key !== 'urls' && key !== 'policy')) invalid()
  const mode = record.mode ?? 'default'
  if (mode !== 'default' && mode !== 'official' && mode !== 'custom') invalid()
  const policy = record.policy
  if (policy !== undefined && (mode !== 'custom' || (policy !== 'mixed' && policy !== 'custom-only' && policy !== 'relay-only'))) invalid()
  if (mode === 'default') {
    if (record.urls !== undefined && (!Array.isArray(record.urls) || record.urls.length > 0)) invalid()
    return Object.freeze({ mode, urls: Object.freeze([]) })
  }
  if (mode === 'official') {
    const urls = record.urls
    const valid = urls === undefined || (Array.isArray(urls)
      && (urls.length === 0 || (urls.length === 1 && urls[0] === OFFICIAL_IROH_RELAY_URL)))
    if (!valid) invalid()
    return Object.freeze({ mode, urls: Object.freeze([OFFICIAL_IROH_RELAY_URL]) })
  }
  if (!Array.isArray(record.urls) || record.urls.length === 0 || record.urls.length > MAX_IROH_RELAY_URLS) invalid()
  const urls: string[] = []
  for (const item of record.urls) {
    const normalized = normalizeIrohRelayUrl(item)
    if (!urls.includes(normalized)) urls.push(normalized)
  }
  const totalBytes = urls.reduce((sum, url) => sum + Buffer.byteLength(url, 'utf8'), 0)
  if (urls.length > MAX_IROH_RELAY_URLS || totalBytes > MAX_IROH_RELAY_TOTAL_BYTES) invalid()
  if (policy === 'custom-only' || policy === 'relay-only') {
    for (const url of urls) {
      const host = new URL(url).hostname.replace(/\.+$/u, '')
      if (host === 'relay.saya.work' || host === 'iroh.link' || host.endsWith('.iroh.link') || host === 'n0.computer' || host.endsWith('.n0.computer') || host === 'iroh.network' || host.endsWith('.iroh.network')) invalid()
    }
  }
  return Object.freeze({ mode, urls: Object.freeze(urls), ...(policy === undefined ? {} : { policy }) })
}

export function sameIrohRelaySettings(left: IrohRelaySettings, right: IrohRelaySettings): boolean {
  return left.mode === right.mode && (left.policy ?? 'mixed') === (right.policy ?? 'mixed')
    && left.urls.length === right.urls.length && left.urls.every(url => right.urls.includes(url))
}

/** A strict transition cannot strand saved devices without explicit operator consent. */
export function irohRelayChangeRequiresRePair(current: IrohRelaySettings, next: IrohRelaySettings): boolean {
  const oldPolicy = current.policy ?? 'mixed'
  const newPolicy = next.policy ?? 'mixed'
  return (oldPolicy !== 'mixed' || newPolicy !== 'mixed')
    && (oldPolicy !== newPolicy || current.urls.some(url => !next.urls.includes(url)))
}

export function irohRelayConfiguration(settings: IrohRelaySettings, sidecarVersion: string, invalidState = false): IrohRelayConfiguration {
  const parsed = parseIrohRelaySettings(settings)
  return Object.freeze({
    mode: parsed.mode,
    ...(parsed.policy === undefined ? {} : { policy: parsed.policy }),
    policySupported: irohSidecarSupportsPolicy(sidecarVersion),
    urls: parsed.urls,
    officialUrl: OFFICIAL_IROH_RELAY_URL,
    maxUrls: MAX_IROH_RELAY_URLS,
    sidecarVersion,
    minSidecarVersion: IROH_RELAY_MIN_SIDECAR_VERSION,
    relaySupported: irohSidecarSupportsRelay(sidecarVersion),
    ...(invalidState ? { invalid: true } : {}),
  })
}

/** Persistent relay choice; defaults come from plugin config when the file is absent. */
export class JsonIrohRelayStore {
  private current: IrohRelaySettings
  private invalidState = false

  constructor(
    private readonly file: string,
    defaults: IrohRelayConfig | undefined,
    private readonly warn: (message: string, ...args: unknown[]) => void = () => {},
  ) {
    this.current = parseIrohRelaySettings(defaults)
  }

  get(): IrohRelaySettings {
    if (this.invalidState) invalid()
    return this.current
  }

  /** Whether the persisted relay file failed validation; transport must fail closed until repaired. */
  isInvalid(): boolean {
    return this.invalidState
  }

  /** Fallback settings for status display and the repair panel only; never use to launch a sidecar. */
  readForUi(): IrohRelaySettings {
    return this.current
  }

  async load(): Promise<IrohRelaySettings> {
    try {
      const raw = await readFile(this.file)
      const parsed = parseJsonText(raw.toString('utf8')) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)
        || (parsed as Record<string, unknown>).version !== 1
        || Object.keys(parsed as Record<string, unknown>).some(key => key !== 'version' && key !== 'mode' && key !== 'urls' && key !== 'policy')) {
        throw new Error('invalid relay state')
      }
      const record = parsed as Record<string, unknown>
      this.current = parseIrohRelaySettings({ mode: record.mode, urls: record.urls, policy: record.policy })
      this.invalidState = false
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.invalidState = true
        this.warn('iroh relay state could not be loaded: %s', String(error))
        invalid()
      }
    }
    return this.current
  }

  async save(settings: IrohRelaySettings): Promise<IrohRelaySettings> {
    const parsed = parseIrohRelaySettings(settings)
    const directory = dirname(this.file)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    try {
      const current = await lstat(this.file)
      if (!current.isFile() || current.isSymbolicLink()) throw new Error('iroh relay state target must remain a regular file')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    await writePrivateStateDurably(this.file, `${JSON.stringify({ version: 1, ...parsed })}\n`, restrictPrivateFile)
    this.invalidState = false
    this.current = parsed
    return parsed
  }
}
