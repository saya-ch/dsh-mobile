/** Short-lived iroh pairing descriptors for QR transport.
 *
 * Byte-compatible with the independent `dsh-mobile-iroh` companion's
 * descriptor v1: the same field order, byte budget, CA checks and
 * duplicate-key rejection, so a future Phase 2 phone accepts QR codes from
 * either side. Error messages never contain the descriptor, pairing code,
 * or gateway token.
 */
import { createHash, X509Certificate } from 'node:crypto'
// A default import, not `import * as`: DSH loads plugins as `vm.SourceTextModule`,
// where a CommonJS package exposes only its default export.
import QRCode from 'qrcode'
import { DEFAULT_IROH_LOCAL_PORT, irohOrigin } from './iroh-origin.js'
import { MAX_IROH_RELAY_TOTAL_BYTES, MAX_IROH_RELAY_URLS, normalizeIrohRelayUrl, parseIrohRelaySettings } from './iroh-relay-config.js'

export const PAIRING_DESCRIPTOR_VERSION = 1
export const PAIRING_DESCRIPTOR_TYPE = 'dsh-mobile-iroh-pairing'
// Fits byte-mode QR at M correction, leaving headroom below its maximum symbol capacity.
export const MAX_PAIRING_DESCRIPTOR_BYTES = 2200
export const MAX_PAIRING_LIFETIME_MS = 10 * 60 * 1000
export const MAX_PAIRING_CA_BYTES = 1536

const FIELDS = Object.freeze([
  'version', 'type', 'endpointId', 'origin', 'localPort', 'irohCode', 'gatewayToken', 'caCertificate', 'instanceId', 'expiresAt',
] as const)

export type PairingDescriptorField = (typeof FIELDS)[number]

export interface IrohPairingDescriptor {
  readonly version: 1
  readonly type: 'dsh-mobile-iroh-pairing'
  readonly endpointId: string
  readonly origin: string
  readonly localPort: number
  readonly irohCode: string
  readonly gatewayToken: string
  readonly caCertificate: string
  readonly instanceId: string
  readonly expiresAt: number
  /** Optional host relay origins; absent means the client keeps its own/default n0 relays. */
  readonly relay?: readonly string[]
  readonly relayPolicy?: 'custom-only' | 'relay-only'
}

const HEX_ID = /^[a-f0-9]{64}$/u
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u

/** Error messages never contain the descriptor, pairing code, or gateway token. */
export class PairingDescriptorError extends Error {
  readonly code: string
  constructor(code: string) {
    super(code)
    this.name = 'PairingDescriptorError'
    this.code = code
  }
}

function reject(code: string): never {
  throw new PairingDescriptorError(code)
}

function validateCertificate(value: unknown, instanceId: string, now: number, expiresAt: number): void {
  if (typeof value !== 'string' || value.length === 0 || value.length > Math.ceil(MAX_PAIRING_CA_BYTES / 3) * 4 || !BASE64.test(value)) {
    reject('invalid_pairing_ca_encoding')
  }
  const encoded = value as string
  const der = Buffer.from(encoded, 'base64')
  if (der.length === 0 || der.length > MAX_PAIRING_CA_BYTES || der.toString('base64') !== encoded) reject('invalid_pairing_ca_encoding')
  let ca: X509Certificate
  try { ca = new X509Certificate(der) } catch { reject('invalid_pairing_ca_certificate') }
  // X509Certificate may accept a valid prefix. A QR contains exactly one DER
  // certificate, not a chain, PEM text, or valid DER followed by arbitrary bytes.
  if (!ca.raw.equals(der)) reject('invalid_pairing_ca_certificate')
  try {
    if (!ca.ca || ca.subject !== ca.issuer || !ca.verify(ca.publicKey)) reject('pairing_ca_must_be_self_signed')
  } catch (error) {
    if (error instanceof PairingDescriptorError) throw error
    reject('pairing_ca_must_be_self_signed')
  }
  const notBefore = Date.parse(ca.validFrom)
  const notAfter = Date.parse(ca.validTo)
  if (!Number.isFinite(notBefore) || !Number.isFinite(notAfter) || now < notBefore || expiresAt > notAfter) {
    reject('pairing_ca_outside_validity')
  }
  if (createHash('sha256').update(der).digest('hex') !== instanceId) reject('pairing_ca_fingerprint_mismatch')
}

/**
 * Validate QR transport material, not a DSH Session or persistent credential.
 * localPort is mandatory on the wire and must match the identity-derived HTTPS
 * Origin. The QR is sensitive: only the public CA may be retained or logged on
 * its own; neither pairing secret may be copied into logs or device-list text.
 *
 * Scanning this descriptor is the user's out-of-band trust action. A self-signed
 * CA does not independently authenticate a QR received from an untrusted party.
 */
export function validatePairingDescriptor(value: unknown, options: { now?: number } = {}): IrohPairingDescriptor {
  const now = options.now ?? Date.now()
  if (!Number.isSafeInteger(now) || now < 0) reject('invalid_pairing_clock')
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) reject('invalid_pairing_fields')
  const record = value as Record<string, unknown>
  const keys = Object.keys(value).sort()
  const hasRelay = keys.includes('relay')
  const hasPolicy = keys.includes('relayPolicy')
  const allowed = [...FIELDS, ...(hasRelay ? ['relay'] : []), ...(hasPolicy ? ['relayPolicy'] : [])]
  if (keys.join(',') !== [...allowed].sort().join(',')) reject('invalid_pairing_fields')
  let relay: readonly string[] | undefined
  if (hasRelay) {
    if (!Array.isArray(record.relay) || record.relay.length === 0 || record.relay.length > MAX_IROH_RELAY_URLS) {
      reject('invalid_pairing_relay')
    }
    const normalized: string[] = []
    try {
      for (const item of record.relay) {
        const url = normalizeIrohRelayUrl(item)
        if (!normalized.includes(url)) normalized.push(url)
      }
    } catch { reject('invalid_pairing_relay') }
    if (normalized.length === 0 || normalized.length > MAX_IROH_RELAY_URLS) reject('invalid_pairing_relay')
    // The encoded relay list has to fit the pairing descriptor, so its total
    // size is bounded as well as its length.
    const totalBytes = normalized.reduce((sum, url) => sum + Buffer.byteLength(url, 'utf8'), 0)
    if (totalBytes > MAX_IROH_RELAY_TOTAL_BYTES) reject('invalid_pairing_relay')
    relay = Object.freeze(normalized)
  }
  if (record.version !== PAIRING_DESCRIPTOR_VERSION || record.type !== PAIRING_DESCRIPTOR_TYPE) reject('unsupported_pairing_descriptor')
  if (typeof record.endpointId !== 'string' || !HEX_ID.test(record.endpointId)) reject('invalid_pairing_endpoint')
  if (!Number.isSafeInteger(record.localPort) || (record.localPort as number) < 1024 || (record.localPort as number) > 65535) {
    reject('invalid_pairing_local_port')
  }
  if (record.origin !== irohOrigin(record.endpointId as string, record.localPort as number)) reject('invalid_pairing_origin')
  if (typeof record.irohCode !== 'string' || !/^[0-9]{6}$/u.test(record.irohCode)) reject('invalid_iroh_pairing_code')
  if (typeof record.gatewayToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(record.gatewayToken)
    || Buffer.from(record.gatewayToken, 'base64url').toString('base64url') !== record.gatewayToken) {
    reject('invalid_gateway_pairing_token')
  }
  if (typeof record.instanceId !== 'string' || !HEX_ID.test(record.instanceId)) reject('invalid_pairing_instance_id')
  if (!Number.isSafeInteger(record.expiresAt) || (record.expiresAt as number) <= now || (record.expiresAt as number) - now > MAX_PAIRING_LIFETIME_MS) {
    reject('invalid_pairing_expiry')
  }
  validateCertificate(record.caCertificate, record.instanceId as string, now, record.expiresAt as number)
  const descriptor = Object.fromEntries(FIELDS.map(field => [field, record[field]])) as unknown as Record<string, unknown>
  if (relay !== undefined) descriptor.relay = relay
  if (hasPolicy) {
    const policy = record.relayPolicy
    if (!relay || (policy !== 'custom-only' && policy !== 'relay-only')) reject('invalid_pairing_relay')
    try { parseIrohRelaySettings({ mode: 'custom', urls: relay, policy }) } catch { reject('invalid_pairing_relay') }
    descriptor.relayPolicy = policy
  }
  const frozen = Object.freeze(descriptor) as unknown as IrohPairingDescriptor
  if (Buffer.byteLength(JSON.stringify(frozen), 'utf8') > MAX_PAIRING_DESCRIPTOR_BYTES) reject('pairing_descriptor_too_large')
  return frozen
}

/** Encode a bounded canonical-field-order QR payload without implicit defaults. */
export function encodePairingDescriptor(value: unknown, options: { now?: number } = {}): string {
  return JSON.stringify(validatePairingDescriptor(value, options))
}

/** Draw the canonical pairing payload with its four-module quiet zone inside the SVG. */
export function renderIrohPairingQr(encoded: string): Promise<string> {
  return QRCode.toString(encoded, { type: 'svg', margin: 4, errorCorrectionLevel: 'M' })
}

/** Decode untrusted QR text, validating its expiry and public CA before use. */
export function decodePairingDescriptor(encoded: string, options: { now?: number } = {}): IrohPairingDescriptor {
  if (typeof encoded !== 'string' || Buffer.byteLength(encoded, 'utf8') > MAX_PAIRING_DESCRIPTOR_BYTES) {
    reject('pairing_descriptor_too_large')
  }
  let value: unknown
  try { value = JSON.parse(encoded) as unknown } catch { reject('invalid_pairing_json') }
  const descriptor = validatePairingDescriptor(value, options)
  // The accepted schema is one flat object of validated ASCII strings and
  // integers. Count key tokens only after that validation: JSON.parse otherwise
  // silently discards a repeated key, creating cross-parser ambiguity.
  const keys = encoded.match(/"(?:[^"\\]|\\[\s\S])*"\s*:/gu) ?? []
  if (keys.length !== Object.keys(descriptor).length) reject('duplicate_pairing_fields')
  return descriptor
}

/** Phone-side listener port advertised in QR codes minted by this computer. */
export const PAIRING_DESCRIPTOR_LOCAL_PORT = DEFAULT_IROH_LOCAL_PORT
