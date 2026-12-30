import { parseJsonText } from './json-file.js'
import {
  X509Certificate,
  createPrivateKey,
  createPublicKey,
  randomBytes,
} from 'node:crypto'
import { execFileText as execFile } from './exec-file.js'
import { lstat, mkdir, readFile, rm } from 'node:fs/promises'
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { generate } from 'selfsigned'
import { restrictPrivateFile } from './private-file.js'
import { openPrivateTemporary, renamePrivateFileWithRetry } from './durable-state.js'
import { isIP } from './ip.js'
import { formatHostname, isPrivateNetworkAddress, parseCidr } from './network.js'

/** One active private IPv4 address tied to a stable operating-system interface name. */
export interface LanNetwork {
  readonly name: string
  readonly address: string
  readonly cidr: string
}

/** Versioned setup that survives DHCP address changes on the selected interface. */
export interface ManagedSetup {
  readonly version: 2
  readonly networkInterface: string
  readonly listenPort: number
  /** Legacy setup snapshot retained for file compatibility; the active WebServer port wins at runtime. */
  readonly upstreamOrigin: string
  /** Additional admin-selected source networks; the active LAN subnet remains trusted. */
  readonly extraAllowedCidrs?: readonly string[]
  /**
   * Additional private addresses the phone can use to reach this same listener
   * through an external subnet proxy or routed overlay (for example an EasyTier
   * mapping). They are certificate SANs and exact Host authorities, never bind
   * addresses or additional source-network permissions. The LAN address stays first.
   */
  readonly extraAccessAddresses?: readonly string[]
  /**
   * Also accept the gateway through a local tunnel the administrator runs themselves
   * (an frp stcp visitor on the phone, for example). It adds 127.0.0.1/::1 to the
   * server leaf and to the accepted authorities; it does not widen which origins,
   * CIDRs or credentials are trusted. Absent means off.
   */
  readonly loopbackTunnel?: boolean
  /**
   * The port the administrator's tunnel visitor is bound to, when it is not the listener
   * port. The tunnel forwards raw bytes, so the client's `Host` carries the visitor port;
   * this only decides which exact loopback authority is accepted. Absent means the listener
   * port, which is what the guides document.
   */
  readonly loopbackTunnelPort?: number
  readonly tls: {
    readonly mode: 'managed'
    readonly caCertFile: string
    readonly caKeyFile: string
    readonly certFile: string
    readonly keyFile: string
  }
}

type InterfaceTable = NodeJS.Dict<NetworkInterfaceInfo[]>
type RouteCommand = (file: string, args: readonly string[]) => Promise<string>

const VIRTUAL_INTERFACE_MARKERS = [
  'bridge', 'docker', 'hyper-v', 'mihomo', 'radmin', 'tailscale', 'tap', 'tun',
  'utun', 'vbox', 'veth', 'virtual', 'vmware', 'vpn', 'vethernet', 'wsl', 'zerotier',
]

/** Route inspection is advisory; never let a system command hold setup open indefinitely. */
const ROUTE_COMMAND_TIMEOUT_MS = 5_000

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${name} must be a non-empty string`)
  return value
}

/** Validate the durable managed setup before it controls network and filesystem operations. */
export function parseManagedSetup(value: unknown): ManagedSetup {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('mobile setup file must be an object')
  }
  const record = value as Record<string, unknown>
  if (record.version !== 2 || Reflect.ownKeys(record)
    .some(key => typeof key !== 'string' || !['loopbackTunnelPort', 'version', 'networkInterface', 'listenPort', 'upstreamOrigin', 'tls', 'extraAllowedCidrs', 'extraAccessAddresses', 'loopbackTunnel'].includes(key))) {
    throw new Error('mobile setup file has an unsupported format')
  }
  if (!Number.isSafeInteger(record.listenPort) || (record.listenPort as number) < 1024
    || (record.listenPort as number) > 65535) {
    throw new Error('mobile setup listenPort must be from 1024 through 65535')
  }
  if (typeof record.tls !== 'object' || record.tls === null || Array.isArray(record.tls)) {
    throw new Error('mobile setup tls must be an object')
  }
  const tls = record.tls as Record<string, unknown>
  if (tls.mode !== 'managed' || Reflect.ownKeys(tls)
    .some(key => typeof key !== 'string' || !['mode', 'caCertFile', 'caKeyFile', 'certFile', 'keyFile'].includes(key))) {
    throw new Error('mobile setup tls has an unsupported format')
  }
  return Object.freeze({
    version: 2,
    networkInterface: requiredString(record.networkInterface, 'mobile setup networkInterface'),
    listenPort: record.listenPort as number,
    upstreamOrigin: requiredString(record.upstreamOrigin, 'mobile setup upstreamOrigin'),
    ...(record.loopbackTunnel === undefined ? {} : { loopbackTunnel: parseLoopbackTunnel(record.loopbackTunnel) }),
    ...(record.loopbackTunnelPort === undefined
      ? {}
      : { loopbackTunnelPort: parseLoopbackTunnelPort(record.loopbackTunnelPort) }),
    ...(record.extraAllowedCidrs === undefined ? {} : { extraAllowedCidrs: parseAdditionalTrustedNetworks(record.extraAllowedCidrs) }),
    ...(record.extraAccessAddresses === undefined ? {} : { extraAccessAddresses: parseExtraAccessAddresses(record.extraAccessAddresses) }),
    tls: Object.freeze({
      mode: 'managed',
      caCertFile: requiredString(tls.caCertFile, 'mobile setup tls.caCertFile'),
      caKeyFile: requiredString(tls.caKeyFile, 'mobile setup tls.caKeyFile'),
      certFile: requiredString(tls.certFile, 'mobile setup tls.certFile'),
      keyFile: requiredString(tls.keyFile, 'mobile setup tls.keyFile'),
    }),
  })
}

/**
 * Validate the tunnel visitor's port: an explicit number in range, never a range or a wildcard.
 * @param value - Submitted setting value.
 * @returns The validated port.
 */
export function parseLoopbackTunnelPort(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error('loopbackTunnelPort must be an integer between 1 and 65535')
  }
  return value
}

/** Validate the loopback-tunnel opt-in: an absent key means off, and only a real boolean
 * is accepted so a stringified "false" cannot silently turn the tunnel on.
 * @param value - Submitted setting value.
 * @returns The validated opt-in.
 */
export function parseLoopbackTunnel(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('loopbackTunnel must be a boolean')
  return value
}

/**
 * The loopback names a local tunnel can present. Both are IP literals: the phone
 * reaches its own visitor on 127.0.0.1 (frp stcp's default bind address), and ::1
 * covers an IPv6-only bind. Nothing here widens DNS names or public ranges.
 */
export const LOOPBACK_TUNNEL_ADDRESSES: readonly string[] = Object.freeze(['127.0.0.1', '::1'])

/** Validate explicitly trusted networks without adding implicit VPN or private ranges.
 * @param value - CIDR strings submitted by the computer administrator.
 * @returns Deduplicated validated CIDRs in input order.
 */
export function parseAdditionalTrustedNetworks(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    throw new Error('extraAllowedCidrs must be an array of CIDR strings')
  }
  const sources = value.map((entry: unknown): string => {
    if (typeof entry !== 'string' || entry.trim() === '') throw new Error('extraAllowedCidrs must be an array of CIDR strings')
    return entry.trim()
  })
  const entries: string[] = []
  const seen = new Set<string>()
  for (const cidr of sources) {
    const parsed = parseCidr(cidr)
    const key = `${parsed.bits}:${parsed.network}:${parsed.prefix}`
    if (seen.has(key)) continue
    seen.add(key)
    entries.push(cidr)
  }
  return Object.freeze(entries)
}

/** Bound the number of SANs and accepted aliases an operator can add. */
export const MAX_EXTRA_ACCESS_ADDRESSES = 16

/**
 * Validate private overlay addresses that route to the same Mobile listener.
 * These are bare unicast IP literals in RFC 1918, CGNAT/shared space or IPv6 ULA;
 * domains, CIDRs, ports, URLs, loopback, public and link-local addresses are rejected.
 * The result is deduplicated in input order with canonical IPv6 spelling.
 */
export function parseExtraAccessAddresses(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > MAX_EXTRA_ACCESS_ADDRESSES) {
    throw new Error(`extraAccessAddresses must be an array of at most ${String(MAX_EXTRA_ACCESS_ADDRESSES)} private IP addresses`)
  }
  const entries: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '' || item.includes('%')) {
      throw new Error('extraAccessAddresses must contain bare private IP addresses')
    }
    const trimmed = item.trim()
    const version = isIP(trimmed)
    if ((version !== 4 && version !== 6) || !isPrivateNetworkAddress(trimmed)) {
      throw new Error('extraAccessAddresses must contain private IPv4 addresses, shared address space or IPv6 ULA literals')
    }
    const canonical = version === 6
      ? new URL(`https://[${trimmed}]`).hostname.slice(1, -1)
      : trimmed
    if (seen.has(canonical)) continue
    seen.add(canonical)
    entries.push(canonical)
  }
  return Object.freeze(entries)
}

/**
 * Refresh the legacy `upstreamOrigin` snapshot to the DSH listener actually in use.
 *
 * The runtime follows the WebServer, not this field: newer hosts may bind only one
 * interface, and a Desktop profile can start with `--port 0`. Keeping the snapshot
 * current avoids a misleading stale address while diagnosing a restart.
 *
 * @param setupFile - Existing managed setup file.
 * @param setup - The setup as it was read.
 * @param webServerOrigin - Validated active WebServer origin, or the legacy loopback port.
 * @returns Whether the file needed rewriting.
 */
export async function refreshManagedUpstreamOrigin(
  setupFile: string,
  setup: ManagedSetup,
  webServerOrigin: number | string,
): Promise<boolean> {
  if (typeof webServerOrigin === 'number' && (!Number.isInteger(webServerOrigin) || webServerOrigin <= 0)) return false
  const upstreamOrigin = typeof webServerOrigin === 'number'
    ? `http://127.0.0.1:${String(webServerOrigin)}`
    : webServerOrigin
  const url = URL.parse(upstreamOrigin)
  if (url === null || url.protocol !== 'http:' || url.port === '' || url.origin !== upstreamOrigin) {
    throw new Error('managed upstream snapshot must be the validated active HTTP origin')
  }
  if (setup.upstreamOrigin === upstreamOrigin) return false
  const next = Object.freeze({ ...setup, upstreamOrigin })
  await atomicWrite(setupFile, `${JSON.stringify(next, null, 2)}\n`)
  return true
}

/** Save extra trusted networks without replacing the interface or pairing identity.
 * @param setupFile - Existing managed setup file.
 * @param values - Explicitly selected additional networks.
 * @returns The saved managed setup.
 */
export async function saveManagedTrustedNetworks(setupFile: string, values: unknown): Promise<ManagedSetup> {
  const extraAllowedCidrs = parseAdditionalTrustedNetworks(values)
  const setup = parseManagedSetup(parseJsonText(await readFile(setupFile, 'utf8')))
  const next = Object.freeze({ ...setup, extraAllowedCidrs })
  await atomicWrite(setupFile, `${JSON.stringify(next, null, 2)}\n`)
  await restrictPrivateFile(setupFile)
  return next
}

/**
 * Save routed-access aliases without replacing the interface or pairing identity.
 * A restart re-issues the leaf and rebuilds the exact authority allowlist.
 */
export async function saveManagedAccessAddresses(setupFile: string, values: unknown): Promise<ManagedSetup> {
  const extraAccessAddresses = parseExtraAccessAddresses(values)
  const setup = parseManagedSetup(parseJsonText(await readFile(setupFile, 'utf8')))
  const next = Object.freeze({ ...setup, extraAccessAddresses })
  await atomicWrite(setupFile, `${JSON.stringify(next, null, 2)}\n`)
  await restrictPrivateFile(setupFile)
  return next
}

/** Save the loopback-tunnel opt-in without replacing the interface or pairing identity.
 * @param setupFile - Existing managed setup file.
 * @param enabled - Whether a locally tunnelled loopback name is accepted.
 * @returns The saved managed setup.
 */
export async function saveManagedLoopbackTunnel(
  setupFile: string,
  enabled: unknown,
  port?: unknown,
): Promise<ManagedSetup> {
  const loopbackTunnel = parseLoopbackTunnel(enabled)
  const setup = parseManagedSetup(parseJsonText(await readFile(setupFile, 'utf8')))
  // Omitting the port keeps the one already saved, so a caller that only flips the switch
  // cannot silently drop a tunnel port the administrator configured earlier.
  const requestedPort = port === undefined ? undefined : parseLoopbackTunnelPort(port)
  const nextPort = requestedPort ?? setup.loopbackTunnelPort
  const { loopbackTunnelPort: _storedPort, ...rest } = setup
  const next = Object.freeze({
    ...rest,
    loopbackTunnel,
    ...(nextPort === undefined ? {} : { loopbackTunnelPort: nextPort }),
  })
  await atomicWrite(setupFile, `${JSON.stringify(next, null, 2)}\n`)
  await restrictPrivateFile(setupFile)
  return next
}

const staleSetupWarnings = new Set<string>()

/**
 * Read the durable setup for a runtime start, treating the file as authoritative.
 *
 * `parseManagedSetup` runs once when the plugin activates, so a switch saved later (the
 * loopback tunnel, extra trusted networks) would otherwise stay invisible until a full DSH
 * restart even though the panel said a rebind was enough. `fresh` says whether the file was
 * actually read: a caller must not claim a saved change took effect when it fell back.
 *
 * @param setupFile - Absolute path of the managed setup file.
 * @param fallback - Last known setup, used only when the file cannot be read or parsed.
 */
export async function readManagedSetupForStart(
  setupFile: string,
  fallback: ManagedSetup,
): Promise<{ readonly setup: ManagedSetup; readonly fresh: boolean }> {
  const key = resolve(setupFile)
  try {
    const setup = parseManagedSetup(parseJsonText(await readFile(setupFile, 'utf8')))
    staleSetupWarnings.delete(key)
    return { setup, fresh: true }
  } catch (error) {
    // A transient read/parse failure must not take the gateway down, but it must be visible:
    // running on a stale snapshot is exactly the state that is hard to diagnose later.
    // Warn once per continuous stale period instead of repeating on every LAN poll.
    if (!staleSetupWarnings.has(key)) {
      staleSetupWarnings.add(key)
      process.emitWarning(
        `Mobile access could not re-read its saved setup and is using the last known one: ${error instanceof Error ? error.message : String(error)}`,
        { code: 'DSH_MOBILE_SETUP_STALE' },
      )
    }
    return { setup: fallback, fresh: false }
  }
}

/** Persist an existing managed setup without resetting its identity, paths or extra trusted networks. */
export async function saveManagedSetup(setupFile: string, setup: ManagedSetup): Promise<void> {
  const validated = parseManagedSetup(setup)
  await atomicWrite(setupFile, `${JSON.stringify(validated, null, 2)}\n`)
}

function privateIpv4(value: string): boolean {
  const parts = value.split('.').map(Number)
  return parts.length === 4 && parts.every(part => Number.isInteger(part) && part >= 0 && part <= 255)
    && (parts[0] === 10
      || (parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127)
      || (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31)
      || (parts[0] === 192 && parts[1] === 168))
}

function networkCidr(address: string, cidr: string): string {
  const prefix = Number(cidr.slice(cidr.lastIndexOf('/') + 1))
  const value = address.split('.').reduce((total, part) => ((total << 8) | Number(part)) >>> 0, 0)
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  const network = (value & mask) >>> 0
  return `${[24, 16, 8, 0].map(shift => (network >>> shift) & 255).join('.')}/${String(prefix)}`
}

/** A failed libuv scan supplies no usable addresses. Never cache a stale
 * address or broaden the listener while the OS changes its adapters. */
function readLanInterfaces(): InterfaceTable | undefined {
  try { return networkInterfaces() } catch (error) {
    const failure = error as (NodeJS.ErrnoException & { info?: { syscall?: string } }) | null
    if (failure?.code !== 'ERR_SYSTEM_ERROR' || (failure.syscall !== 'uv_interface_addresses'
      && failure.info?.syscall !== 'uv_interface_addresses' && !failure.message?.includes('uv_interface_addresses'))) throw error
    return undefined
  }
}

/** List current private IPv4 candidates with their interface identity. */
export function availableLanNetworks(table: InterfaceTable = readLanInterfaces() ?? {}): LanNetwork[] {
  const candidates = Object.entries(table).flatMap(([name, entries]) => (entries ?? [])
    .filter(entry => entry.family === 'IPv4' && !entry.internal && privateIpv4(entry.address) && entry.cidr !== null)
    .map(entry => ({ name, address: entry.address, cidr: networkCidr(entry.address, entry.cidr!) })))
  return [...new Map(candidates.map(entry => [`${entry.name}\0${entry.address}`, entry])).values()]
}

function likelyVirtualInterface(name: string): boolean {
  const normalized = name.toLowerCase().replaceAll(/[^a-z0-9]+/gu, ' ')
  return VIRTUAL_INTERFACE_MARKERS.some(marker => normalized.includes(marker.replaceAll('-', ' ')))
    || /^(?:br|wg)\d*\b/u.test(normalized)
}

async function runRouteCommand(file: string, args: readonly string[]): Promise<string> {
  const result = await execFile(file, [...args], { encoding: 'utf8', timeout: ROUTE_COMMAND_TIMEOUT_MS })
  return result.stdout
}

function uniqueLines(output: string): string[] {
  return [...new Set(output.split(/\r?\n/gu).map(line => line.trim()).filter(Boolean))]
}

/** Return operating-system default-route interfaces in routing preference order. */
export async function preferredLanInterfaceNames(
  platform: NodeJS.Platform = process.platform,
  run: RouteCommand = runRouteCommand,
): Promise<string[]> {
  try {
    if (platform === 'win32') {
      const script = [
        "$routes = Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' -ErrorAction Stop",
        "$ranked = $routes | Where-Object { $_.State -eq 'Alive' -and $_.NextHop -ne '0.0.0.0' } | ForEach-Object {",
        '  $route = $_',
        '  $adapter = Get-NetAdapter -InterfaceIndex $route.InterfaceIndex -ErrorAction SilentlyContinue',
        '  $ip = Get-NetIPInterface -AddressFamily IPv4 -InterfaceIndex $route.InterfaceIndex -ErrorAction SilentlyContinue',
        "  if ($adapter -and $ip -and $adapter.Status -eq 'Up' -and $adapter.HardwareInterface -eq $true -and $adapter.Virtual -ne $true) {",
        '    [pscustomobject]@{ Name = $route.InterfaceAlias; Metric = [int]$route.RouteMetric + [int]$ip.InterfaceMetric }',
        '  }',
        '}',
        '$ranked | Sort-Object Metric | Select-Object -ExpandProperty Name -Unique',
      ].join('; ')
      return uniqueLines(await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]))
    }
    if (platform === 'linux') {
      const routes = uniqueLines(await run('ip', ['-o', '-4', 'route', 'show', 'default']))
        .map(line => ({
          name: /(?:^|\s)dev\s+(\S+)/u.exec(line)?.[1],
          metric: Number(/(?:^|\s)metric\s+(\d+)/u.exec(line)?.[1] ?? 0),
        }))
        .filter((route): route is { name: string; metric: number } => route.name !== undefined
          && !likelyVirtualInterface(route.name))
        .sort((left, right) => left.metric - right.metric)
      return [...new Set(routes.map(route => route.name))]
    }
    if (platform === 'darwin') {
      const name = /^\s*interface:\s*(\S+)\s*$/mu.exec(await run('route', ['-n', 'get', 'default']))?.[1]
      return name === undefined || likelyVirtualInterface(name) ? [] : [name]
    }
  } catch {
    // Route discovery is advisory; deterministic candidate checks below remain the fallback.
  }
  return []
}

/** Select an active LAN, optionally by address or by a previously saved interface name. */
export function selectLanNetwork(
  requestedAddress?: string,
  requestedInterface?: string,
  table?: InterfaceTable,
  preferredInterfaces: readonly string[] = [],
): LanNetwork {
  const interfaces = table ?? readLanInterfaces()
  if (interfaces === undefined) throw new Error('could not enumerate LAN interfaces (uv_interface_addresses)')
  const candidates = availableLanNetworks(interfaces)
  if (requestedAddress !== undefined) {
    const match = candidates.find(candidate => candidate.address === requestedAddress)
    if (match === undefined) throw new Error(`--address ${requestedAddress} is not an active private LAN address`)
    return match
  }
  if (requestedInterface !== undefined) {
    const matches = candidates.filter(candidate => candidate.name === requestedInterface)
    if (matches.length === 1) return matches[0]!
    if (matches.length === 0) {
      throw new Error(`saved LAN interface ${JSON.stringify(requestedInterface)} is not connected`)
    }
    throw new Error(`saved LAN interface ${JSON.stringify(requestedInterface)} has more than one private IPv4 address`)
  }
  if (candidates.length === 1) return candidates[0]!
  if (candidates.length === 0) throw new Error('no active private LAN address was found; connect to Wi-Fi or Ethernet')
  for (const name of preferredInterfaces) {
    const matches = candidates.filter(candidate => candidate.name === name)
    if (matches.length === 1) return matches[0]!
  }
  const physicalCandidates = candidates.filter(candidate => !likelyVirtualInterface(candidate.name))
  if (physicalCandidates.length === 1) return physicalCandidates[0]!
  throw new Error(`more than one LAN address is active; rerun with --address and one of: ${candidates.map(entry => `${entry.name}=${entry.address}`).join(', ')}`)
}

/**
 * True when the failure came from LAN selection (the configured network is
 * gone, nothing is up, or several are) rather than from config/TLS code.
 * Callers use it to degrade (warn + stay down) instead of failing boot.
 * Pinned to the selectLanNetwork message contract — keep in sync.
 */
export function isNetworkSelectionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return message === 'could not enumerate LAN interfaces (uv_interface_addresses)'
    || message.includes('is not connected')
    || message.includes('no active private LAN address was found')
    || message.includes('more than one LAN address is active')
    || message.includes('has more than one private IPv4 address')
    || message.includes('is not an active private LAN address')
}

function assertMatchingCa(certPem: string, keyPem: string): X509Certificate {
  const certificate = new X509Certificate(certPem)
  if (!certificate.ca || certificate.subject !== certificate.issuer
    || !certificate.verify(certificate.publicKey)) {
    throw new Error('managed TLS CA must be a self-signed CA certificate')
  }
  const privatePublic = createPublicKey(createPrivateKey(keyPem)).export({ format: 'der', type: 'spki' })
  const certificatePublic = certificate.publicKey.export({ format: 'der', type: 'spki' })
  if (!privatePublic.equals(certificatePublic)) throw new Error('managed TLS CA certificate and key do not match')
  if (Date.parse(certificate.validFrom) > Date.now() || Date.parse(certificate.validTo) <= Date.now()) {
    throw new Error('managed TLS CA certificate is not currently valid')
  }
  return certificate
}

/** Read an existing managed CA without ever generating a replacement identity. */
export async function readManagedCa(setup: ManagedSetup['tls']): Promise<X509Certificate> {
  const [certPem, keyPem] = await Promise.all([
    readFile(setup.caCertFile, 'utf8'),
    readFile(setup.caKeyFile, 'utf8'),
  ])
  return assertMatchingCa(certPem, keyPem)
}

async function stagePrivateFile(file: string, contents: string | Uint8Array): Promise<string> {
  const directory = dirname(file)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = join(directory, `.${basename(file)}.${randomBytes(12).toString('hex')}.tmp`)
  const created = await openPrivateTemporary(temporary, 'wx')
  try {
    // Apply the ACL before writing any key material. Reopen without creating a missing file.
    await created.close()
    await restrictPrivateFile(temporary)
    const handle = await openPrivateTemporary(temporary, 'r+')
    try {
      // r+ does not truncate. Never publish bytes left by an unexpected writer.
      if ((await handle.stat()).size !== 0) throw new Error('managed private temporary file is not empty')
      await handle.writeFile(contents)
      await handle.sync()
    } finally {
      await handle.close()
    }
    return temporary
  } catch (error) {
    try {
      await rm(temporary, { force: true })
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'managed private file staging and cleanup failed')
    }
    throw error
  }
}

async function atomicWrite(file: string, contents: string | Uint8Array): Promise<void> {
  const temporary = await stagePrivateFile(file, contents)
  try {
    await renamePrivateFileWithRetry(temporary, file)
    await restrictPrivateFile(file)
  } finally { await rm(temporary, { force: true }) }
}

const certificatePublications = new Map<string, Promise<void>>()

/** Stage both files before promotion and retain a private rollback copy until the pair is installed. */
async function installServerCertificatePair(output: ServerCertificateFiles, cert: string, key: string): Promise<void> {
  const identity = `${output.certFile}\0${output.keyFile}`
  const previous = certificatePublications.get(identity) ?? Promise.resolve()
  const publication = previous.catch(() => undefined).then(async () => {
    const files = [output.certFile, output.keyFile]
    const contents = [cert, key]
    const staged: string[] = []
    const backups: Array<string | undefined> = []
    let promoted = 0
    let restored = true
    const failures: unknown[] = []
    try {
      for (let index = 0; index < files.length; index += 1) {
        const file = files[index]!
        staged.push(await stagePrivateFile(file, contents[index]!))
        let old: Buffer | undefined
        try {
          const metadata = await lstat(file)
          if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error('managed TLS output is not a regular file')
          old = await readFile(file)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        backups.push(old === undefined ? undefined : await stagePrivateFile(file, old))
      }
      for (let index = 0; index < files.length; index += 1) {
        await renamePrivateFileWithRetry(staged[index]!, files[index]!)
        promoted += 1
      }
    } catch (error) {
      failures.push(error)
      for (let index = promoted - 1; index >= 0; index -= 1) {
        try {
          const backup = backups[index]
          if (backup === undefined) await rm(files[index]!, { force: true })
          else await renamePrivateFileWithRetry(backup, files[index]!)
        } catch (restoreError) { restored = false; failures.push(restoreError) }
      }
    } finally {
      const cleanup = await Promise.allSettled(staged.map(file => rm(file, { force: true })))
      for (const result of cleanup) if (result.status === 'rejected') failures.push(result.reason)
      // Failed rollback copies stay private on disk for manual recovery.
      if (restored) {
        const backupCleanup = await Promise.allSettled(backups.filter((file): file is string => file !== undefined).map(file => rm(file, { force: true })))
        for (const result of backupCleanup) if (result.status === 'rejected') failures.push(result.reason)
      }
    }
    if (failures.length > 1) throw new AggregateError(failures, 'managed TLS certificate replacement, rollback or cleanup failed')
    if (failures.length === 1) throw failures[0]
  })
  certificatePublications.set(identity, publication)
  try { await publication } finally { if (certificatePublications.get(identity) === publication) certificatePublications.delete(identity) }
}

/** Create a long-lived CA or migrate the legacy self-signed server certificate as that CA. */
export async function ensureManagedCa(
  setup: ManagedSetup['tls'],
  legacy?: { readonly certFile: string; readonly keyFile: string },
): Promise<X509Certificate> {
  let certPem: string | undefined
  let keyPem: string | undefined
  try {
    [certPem, keyPem] = await Promise.all([readFile(setup.caCertFile, 'utf8'), readFile(setup.caKeyFile, 'utf8')])
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    let migrated = false
    if (legacy !== undefined) {
      try {
        [certPem, keyPem] = await Promise.all([readFile(legacy.certFile, 'utf8'), readFile(legacy.keyFile, 'utf8')])
        assertMatchingCa(certPem, keyPem)
        migrated = true
      } catch (legacyError) {
        if ((legacyError as NodeJS.ErrnoException).code !== 'ENOENT') throw legacyError
      }
    }
    if (!migrated) {
      const now = new Date()
      const notAfter = new Date(now)
      notAfter.setFullYear(notAfter.getFullYear() + 5)
      const generated = await generate([{ name: 'commonName', value: 'DeepSeek Harness Mobile CA' }], {
        keyType: 'ec',
        curve: 'P-256',
        algorithm: 'sha256',
        notBeforeDate: new Date(now.getTime() - 5 * 60_000),
        notAfterDate: notAfter,
        extensions: [
          { name: 'basicConstraints', cA: true, critical: true },
          { name: 'keyUsage', digitalSignature: true, keyCertSign: true, cRLSign: true, critical: true },
        ],
      })
      certPem = generated.cert
      keyPem = generated.private
    }
    if (certPem === undefined || keyPem === undefined) throw new Error('managed TLS CA creation did not produce key material')
    await Promise.all([atomicWrite(setup.caCertFile, certPem), atomicWrite(setup.caKeyFile, keyPem)])
  }
  if (certPem === undefined || keyPem === undefined) throw new Error('managed TLS CA creation did not produce key material')
  await Promise.all([restrictPrivateFile(setup.caCertFile), restrictPrivateFile(setup.caKeyFile)])
  return assertMatchingCa(certPem, keyPem)
}

/** One host a server leaf must be valid for: an IP literal, a DNS name, or both. */
export interface ServerCertificateTarget {
  readonly commonName: string
  readonly ipAddresses?: readonly string[]
  readonly dnsNames?: readonly string[]
}

/** Where a freshly signed server leaf is installed. */
export interface ServerCertificateFiles {
  readonly certFile: string
  readonly keyFile: string
}

/** CA material a leaf is signed with. */
export interface ServerCertificateAuthority {
  readonly caCertFile: string
  readonly caKeyFile: string
}

function subjectAltNames(target: ServerCertificateTarget): { type: 2 | 7; value?: string; ip?: string }[] {
  const names: { type: 2 | 7; value?: string; ip?: string }[] = []
  for (const ip of target.ipAddresses ?? []) names.push({ type: 7, ip })
  for (const dns of target.dnsNames ?? []) names.push({ type: 2, value: dns })
  if (names.length === 0) throw new Error('managed TLS leaf needs at least one server name')
  return names
}

/**
 * Sign one server leaf with an existing self-signed CA and install it privately.
 *
 * Both the LAN listener and the self-signed FRP ingress use this one path, so a
 * certificate can never be produced by two divergent code paths. IP entries are
 * required for console addresses (`type: 7`), DNS entries (`type: 2`) cover named
 * hosts; the Android client accepts either through its pinned CA.
 */
export async function issueServerCertificate(
  authority: ServerCertificateAuthority,
  target: ServerCertificateTarget,
  output: ServerCertificateFiles,
  lifetimeDays = 397,
): Promise<void> {
  const altNames = subjectAltNames(target)
  await Promise.all([restrictPrivateFile(authority.caCertFile), restrictPrivateFile(authority.caKeyFile)])
  const [caCert, caKey] = await Promise.all([
    readFile(authority.caCertFile, 'utf8'),
    readFile(authority.caKeyFile, 'utf8'),
  ])
  assertMatchingCa(caCert, caKey)
  const now = new Date()
  const notAfter = new Date(now)
  notAfter.setDate(notAfter.getDate() + lifetimeDays)
  const server = await generate([{ name: 'commonName', value: target.commonName }], {
    keyType: 'ec',
    curve: 'P-256',
    algorithm: 'sha256',
    notBeforeDate: new Date(now.getTime() - 5 * 60_000),
    notAfterDate: notAfter,
    ca: { cert: caCert, key: caKey },
    extensions: [
      { name: 'basicConstraints', cA: false, critical: true },
      { name: 'keyUsage', digitalSignature: true, critical: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames },
    ],
  })
  await installServerCertificatePair(output, server.cert, server.private)
}

/** Sign and atomically install a server leaf for the interface's current address. */
export async function refreshManagedServerCertificate(setup: ManagedSetup, address: string): Promise<void> {
  // The LAN address always stays first: existing pairings pin a leaf for it, and the
  // loopback names are an addition, never a replacement.
  const ipAddresses = [
    address,
    ...(setup.extraAccessAddresses ?? []).filter(alias => alias !== address),
    ...(setup.loopbackTunnel === true ? LOOPBACK_TUNNEL_ADDRESSES : []),
  ]
  await issueServerCertificate(
    { caCertFile: setup.tls.caCertFile, caKeyFile: setup.tls.caKeyFile },
    { commonName: 'DeepSeek Harness Mobile', ipAddresses },
    { certFile: setup.tls.certFile, keyFile: setup.tls.keyFile },
  )
}

/** Resolve the saved interface to the ordinary gateway config consumed by the Host plugin. */
export async function materializeManagedSetup(
  setup: ManagedSetup,
  table?: InterfaceTable,
): Promise<Record<string, unknown>> {
  const network = selectLanNetwork(undefined, setup.networkInterface, table)
  await refreshManagedServerCertificate(setup, network.address)
  const ca = new X509Certificate(await readFile(setup.tls.caCertFile, 'utf8'))
  const routed = (setup.extraAccessAddresses ?? []).filter(alias => alias !== network.address)
  return {
    publicOrigin: `https://${network.address}:${String(setup.listenPort)}`,
    listenHost: network.address,
    allowedCidrs: parseAdditionalTrustedNetworks([network.cidr, ...(setup.extraAllowedCidrs ?? [])]),
    instanceId: ca.fingerprint256.replaceAll(':', '').toLowerCase(),
    pairingCaFile: setup.tls.caCertFile,
    // The authority is exact, and its port is always written out: the tunnel visitor may be
    // bound to a port other than the listener port, so it is taken from the saved value and
    // never left to be inferred. Always emitted, empty when off, so a managed start cannot
    // inherit a stale additionalAuthorities value from the profile it spreads over.
    additionalAuthorities: [
      ...routed.map(address => `${formatHostname(address)}:${String(setup.listenPort)}`),
      ...(setup.loopbackTunnel === true
        ? LOOPBACK_TUNNEL_ADDRESSES.map(address =>
            `${formatHostname(address)}:${String(setup.loopbackTunnelPort ?? setup.listenPort)}`)
        : []),
    ],
    tls: {
      mode: 'provided',
      certFile: setup.tls.certFile,
      keyFile: setup.tls.keyFile,
    },
  }
}
