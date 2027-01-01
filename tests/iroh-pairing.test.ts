import { randomBytes, X509Certificate } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
// Default import for the same reason the plugin uses one: under DSH's
// `vm.SourceTextModule` loader a CommonJS package exposes only its default.
import QRCode from 'qrcode'
import { ensureIrohTls } from '../src/iroh-tls.js'
import { irohHostname, irohOrigin } from '../src/iroh-origin.js'
import {
  decodePairingDescriptor,
  encodePairingDescriptor,
  MAX_PAIRING_DESCRIPTOR_BYTES,
  PAIRING_DESCRIPTOR_LOCAL_PORT,
  PairingDescriptorError,
  renderIrohPairingQr,
  validatePairingDescriptor,
} from '../src/iroh-pairing.js'

const ENDPOINT = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const roots: string[] = []
const prefix = 'dsh-mobile-iroh-pairing-test-'

afterEach(async () => {
  for (const root of roots.splice(0)) {
    if (resolve(root) === root && basename(root).startsWith(prefix) && resolve(root, '..') === resolve(tmpdir())) {
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } else throw new Error('Refusing to remove an unowned fixture')
  }
})

async function fixtureDescriptor(now = Date.now()): Promise<Record<string, unknown>> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  const stateFile = join(root, 'remote', 'devices.json')
  const tls = await ensureIrohTls(ENDPOINT, stateFile, root, now)
  const caDer = new X509Certificate(await readFile(tls.paths.caCertFile)).raw
  return {
    version: 1,
    type: 'dsh-mobile-iroh-pairing',
    endpointId: ENDPOINT,
    origin: irohOrigin(ENDPOINT, PAIRING_DESCRIPTOR_LOCAL_PORT),
    localPort: PAIRING_DESCRIPTOR_LOCAL_PORT,
    irohCode: '123456',
    gatewayToken: randomBytes(32).toString('base64url'),
    caCertificate: caDer.toString('base64'),
    instanceId: tls.caFingerprint,
    expiresAt: now + 5 * 60_000,
  }
}

async function codeOf(run: () => unknown): Promise<string> {
  try { await run() } catch (error) {
    expect(error).toBeInstanceOf(PairingDescriptorError)
    return (error as PairingDescriptorError).code
  }
  throw new Error('expected a PairingDescriptorError')
}

describe('iroh pairing descriptor', () => {
  it('round-trips a bounded canonical payload', async () => {
    const now = Date.now()
    const descriptor = await fixtureDescriptor(now)
    const encoded = encodePairingDescriptor(descriptor, { now })
    expect(Buffer.byteLength(encoded, 'utf8')).toBeLessThanOrEqual(MAX_PAIRING_DESCRIPTOR_BYTES)
    expect(decodePairingDescriptor(encoded, { now })).toEqual(descriptor)
    expect(validatePairingDescriptor(JSON.parse(encoded) as unknown, { now })).toEqual(descriptor)
  })

  it('renders a dense pairing QR with four modules of quiet zone on every side', async () => {
    const now = Date.now()
    const encoded = encodePairingDescriptor(await fixtureDescriptor(now), { now })
    const width = QRCode.create(encoded, { errorCorrectionLevel: 'M' }).modules.size
    const svg = await renderIrohPairingQr(encoded)
    expect(svg).toContain(`viewBox="0 0 ${width + 8} ${width + 8}"`)
    expect(svg).toContain('shape-rendering="crispEdges"')
    expect(svg).toContain('d="M4 4.5h7')
  })

  it('rejects endpoint, origin, token, expiry and CA violations with distinct codes', async () => {
    const now = Date.now()
    const valid = await fixtureDescriptor(now)
    expect(await codeOf(() => validatePairingDescriptor({ ...valid, endpointId: '0'.repeat(64) }, { now })))
      .toBe('invalid_pairing_origin')
    expect(await codeOf(() => validatePairingDescriptor({ ...valid, origin: irohOrigin(ENDPOINT, 3443) }, { now })))
      .toBe('invalid_pairing_origin')
    expect(await codeOf(() => validatePairingDescriptor({ ...valid, gatewayToken: 'short' }, { now })))
      .toBe('invalid_gateway_pairing_token')
    expect(await codeOf(() => validatePairingDescriptor({ ...valid, irohCode: 'abcdef' }, { now })))
      .toBe('invalid_iroh_pairing_code')
    expect(await codeOf(() => validatePairingDescriptor({ ...valid, expiresAt: now - 1_000 }, { now })))
      .toBe('invalid_pairing_expiry')
    expect(await codeOf(() => validatePairingDescriptor({ ...valid, expiresAt: now + 11 * 60_000 }, { now })))
      .toBe('invalid_pairing_expiry')
    expect(await codeOf(() => validatePairingDescriptor({ ...valid, caCertificate: Buffer.from('nope').toString('base64') }, { now })))
      .toBe('invalid_pairing_ca_certificate')
    expect(await codeOf(() => validatePairingDescriptor({ ...valid, instanceId: 'f'.repeat(64) }, { now })))
      .toBe('pairing_ca_fingerprint_mismatch')
  })

  it('rejects oversized payloads and duplicate keys', async () => {
    const now = Date.now()
    const valid = await fixtureDescriptor(now)
    expect(await codeOf(() => decodePairingDescriptor('x'.repeat(MAX_PAIRING_DESCRIPTOR_BYTES + 1), { now }))).toBe('pairing_descriptor_too_large')
    const duplicated = JSON.stringify(valid).replace('"version":1', '"version":1,"version":1')
    expect(await codeOf(() => decodePairingDescriptor(duplicated, { now }))).toBe('duplicate_pairing_fields')
    expect(await codeOf(() => decodePairingDescriptor('not json', { now }))).toBe('invalid_pairing_json')
  })

  it('accepts an optional relay list, deduplicates and keeps legacy descriptors valid', async () => {
    const now = Date.now()
    const legacy = await fixtureDescriptor(now)
    const legacyEncoded = encodePairingDescriptor(legacy, { now })
    expect(decodePairingDescriptor(legacyEncoded, { now }).relay).toBeUndefined()
    const strict = { ...legacy, relay: ['https://backup.example.com/'], relayPolicy: 'relay-only' as const }
    expect(decodePairingDescriptor(encodePairingDescriptor(strict, { now }), { now })).toEqual(strict)
    expect(() => validatePairingDescriptor({ ...strict, relay: undefined }, { now })).toThrow()
    expect(() => validatePairingDescriptor({ ...strict, relayPolicy: 'mixed' }, { now })).toThrow()
    expect(() => validatePairingDescriptor({ ...strict, relay: ['https://relay.saya.work/'] }, { now })).toThrow()
    const withRelay = { ...legacy, relay: ['https://relay.saya.work/', 'https://relay.saya.work', 'https://backup.example.com/'] }
    const encoded = encodePairingDescriptor(withRelay, { now })
    const decoded = decodePairingDescriptor(encoded, { now })
    expect(decoded.relay).toEqual(['https://relay.saya.work/', 'https://backup.example.com/'])
    expect(JSON.parse(encoded).relay).toEqual(decoded.relay)
    expect(await codeOf(() => validatePairingDescriptor({ ...legacy, relay: ['http://relay.example.com/'] }, { now })))
      .toBe('invalid_pairing_relay')
    expect(await codeOf(() => validatePairingDescriptor({ ...legacy, relay: [] }, { now })))
      .toBe('invalid_pairing_relay')
    // An address is not a relay host name, in any of its spellings.
    for (const value of ['https://192.0.2.7/', 'https://[2001:db8::1]/', 'https://2130706433/']) {
      expect(await codeOf(() => validatePairingDescriptor({ ...legacy, relay: [value] }, { now })))
        .toBe('invalid_pairing_relay')
    }
    // The encoded relay list has to fit the pairing descriptor.
    const longName = (index: number) => `https://relay-${index}-${'n'.repeat(60)}.example.com/`
    expect(await codeOf(() => validatePairingDescriptor({
      ...legacy, relay: Array.from({ length: 6 }, (_, index) => longName(index)),
    }, { now }))).toBe('invalid_pairing_relay')
    expect(await codeOf(() => validatePairingDescriptor({ ...legacy, unknown: true }, { now })))
      .toBe('invalid_pairing_fields')
    const duplicated = JSON.stringify(withRelay).replace('"version":1', '"version":1,"version":1')
    expect(await codeOf(() => decodePairingDescriptor(duplicated, { now }))).toBe('duplicate_pairing_fields')
  })

  it('advertises the documented phone-side listener port', () => {
    expect(irohHostname(ENDPOINT)).toContain('.iroh.localhost')
    expect(irohOrigin(ENDPOINT, PAIRING_DESCRIPTOR_LOCAL_PORT)).toBe(`https://${irohHostname(ENDPOINT)}:${String(PAIRING_DESCRIPTOR_LOCAL_PORT)}`)
  })
})
