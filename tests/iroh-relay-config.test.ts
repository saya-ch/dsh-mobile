import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseGatewayConfig } from '../src/config.js'
import {
  irohRelayConfiguration,
  irohSidecarReportsRelayRecovery,
  irohSidecarSupportsNetworkChange,
  irohSidecarSupportsRelay,
  irohSidecarSupportsRelayFallbackN0,
  JsonIrohRelayStore,
  normalizeIrohRelayUrl,
  OFFICIAL_IROH_RELAY_URL,
  parseIrohRelaySettings,
  irohRelayChangeRequiresRePair,
  sameIrohRelaySettings,
} from '../src/iroh-relay-config.js'

const base = {
  stateFile: join(tmpdir(), 'dsh-mobile-relay-test', 'state.json'),
  controlFile: join(tmpdir(), 'dsh-mobile-relay-test', 'control.json'),
  tls: { mode: 'disabled' as const },
  initiallyEnabled: false,
}

describe('iroh relay configuration', () => {
  it('defaults to n0 and resolves official and custom modes', () => {
    expect(parseGatewayConfig(base).irohRelay).toEqual({ mode: 'default', urls: [] })
    expect(parseIrohRelaySettings(undefined)).toEqual({ mode: 'default', urls: [] })
    expect(parseIrohRelaySettings({ mode: 'official' })).toEqual({ mode: 'official', urls: [OFFICIAL_IROH_RELAY_URL] })
    expect(parseIrohRelaySettings({ mode: 'custom', urls: ['https://Relay.Example.com:443', 'https://relay.example.com/', 'https://b.example.com/'] }))
      .toEqual({ mode: 'custom', urls: ['https://relay.example.com/', 'https://b.example.com/'] })
    expect(irohRelayConfiguration({ mode: 'official', urls: [OFFICIAL_IROH_RELAY_URL] }, '0.1.0-alpha.3')).toEqual({
      mode: 'official', urls: [OFFICIAL_IROH_RELAY_URL], officialUrl: OFFICIAL_IROH_RELAY_URL, maxUrls: 8,
      sidecarVersion: '0.1.0-alpha.3', minSidecarVersion: '0.1.0-alpha.3', relaySupported: true, policySupported: false,
    })
  })

  it('refuses relay origins that name an IP address instead of a domain', () => {
    for (const value of [
      'https://192.0.2.7/', 'https://192.0.2.7:7842/', 'https://[2001:db8::1]/', 'https://[2001:db8::1]:7842/',
      // Address shorthands are addresses too, never relay domain names.
      'https://2130706433/', 'https://0177.0.0.1/', 'https://1/', 'https://999.999.999.999/',
      // A numeric last label is never a domain name either.
      'https://relay.example.123/',
    ]) {
      expect(() => normalizeIrohRelayUrl(value)).toThrow('iroh_relay_invalid')
      expect(() => parseIrohRelaySettings({ mode: 'custom', urls: [value] })).toThrow('iroh_relay_invalid')
    }
    expect(normalizeIrohRelayUrl('https://relay.example.com/')).toBe('https://relay.example.com/')
    expect(normalizeIrohRelayUrl('https://relay.example.com:8443/')).toBe('https://relay.example.com:8443/')
  })

  it('follows the relay host policy the sidecar and both clients share', () => {
    // The plugin, the sidecar, the Android app and the Windows client refuse
    // the same spellings of an address.
    for (const value of [
      'https://2130706433./', 'https://0177.0.0.1./', 'https://1./', 'https://relay.example.123./',
      'https://0x7f000001/', 'https://0xdeadbeef/', 'https://0x1ffffffff/', 'https://relay.example.0x7f/',
      'https://1.2.3.4.5/',
      // A truncated hexadecimal address and a port that names no transport
      // are refused as well.
      'https://0x/', 'https://relay.example.0x/', 'https://relay.example.com:0/',
    ]) {
      expect(() => normalizeIrohRelayUrl(value)).toThrow('iroh_relay_invalid')
    }
    // A name that only looks like an address stays a name.
    expect(normalizeIrohRelayUrl('https://0xzz/')).toBe('https://0xzz/')
    expect(normalizeIrohRelayUrl('https://0xzz.example.com/')).toBe('https://0xzz.example.com/')
    expect(normalizeIrohRelayUrl('https://relay.example.com./')).toBe('https://relay.example.com./')
  })

  it('accepts an official relay without a url list and keeps the list budget bounded', () => {
    expect(parseIrohRelaySettings({ mode: 'official' })).toEqual({ mode: 'official', urls: [OFFICIAL_IROH_RELAY_URL] })
    expect(parseIrohRelaySettings({ mode: 'official', urls: [] })).toEqual({ mode: 'official', urls: [OFFICIAL_IROH_RELAY_URL] })
    expect(parseIrohRelaySettings({ mode: 'official', urls: [OFFICIAL_IROH_RELAY_URL] }))
      .toEqual({ mode: 'official', urls: [OFFICIAL_IROH_RELAY_URL] })
    expect(() => parseIrohRelaySettings({ mode: 'official', urls: ['https://other.example.com/'] })).toThrow('iroh_relay_invalid')
    // A saved list must still fit the pairing descriptor budget.
    const longName = (index: number) => `https://relay-${index}-${'n'.repeat(60)}.example.com/`
    expect(() => parseIrohRelaySettings({
      mode: 'custom',
      urls: Array.from({ length: 8 }, (_, i) => longName(i)),
    })).toThrow('iroh_relay_invalid')
    expect(parseIrohRelaySettings({
      mode: 'custom',
      urls: Array.from({ length: 4 }, (_, i) => longName(i)),
    }).mode).toBe('custom')
  })

  it('reports a relay as supported only from the first sidecar that can carry it', () => {
    expect(irohSidecarSupportsRelay('0.1.0-alpha.3')).toBe(true)
    expect(irohSidecarSupportsRelay('0.1.0-alpha.4')).toBe(true)
    expect(irohSidecarSupportsRelay('0.2.0')).toBe(true)
    expect(irohSidecarSupportsRelay('0.1.0-alpha.2')).toBe(false)
    expect(irohSidecarSupportsRelay('0.0.9')).toBe(false)
    expect(irohSidecarSupportsRelay('')).toBe(false)
    expect(irohRelayConfiguration({ mode: 'default', urls: [] }, '0.1.0-alpha.2').relaySupported).toBe(false)
    expect(irohRelayConfiguration({ mode: 'default', urls: [] }, '').relaySupported).toBe(false)
  })

  it('enables the recovery event only on a sidecar that carries the relay release', () => {
    expect(irohSidecarReportsRelayRecovery('0.1.0-alpha.3')).toBe(true)
    expect(irohSidecarReportsRelayRecovery('0.1.0-alpha.4')).toBe(true)
    expect(irohSidecarReportsRelayRecovery('0.2.0')).toBe(true)
    expect(irohSidecarReportsRelayRecovery('0.1.0-alpha.2')).toBe(false)
    expect(irohSidecarReportsRelayRecovery('0.0.9')).toBe(false)
    expect(irohSidecarReportsRelayRecovery('')).toBe(false)
  })

  it('enables in-place network-change only from 0.1.0-alpha.4 onward', () => {
    expect(irohSidecarSupportsNetworkChange('')).toBe(false)
    expect(irohSidecarSupportsNetworkChange('0.1.0-alpha.3')).toBe(false)
    expect(irohSidecarSupportsNetworkChange('0.1.0-alpha.4')).toBe(true)
    expect(irohSidecarSupportsNetworkChange('0.1.0')).toBe(true)
  })

  it('enables --relay-fallback-n0 only from 0.1.0-alpha.4 onward', () => {
    expect(irohSidecarSupportsRelayFallbackN0('')).toBe(false)
    expect(irohSidecarSupportsRelayFallbackN0('0.1.0-alpha.3')).toBe(false)
    expect(irohSidecarSupportsRelayFallbackN0('0.1.0-alpha.4')).toBe(true)
    expect(irohSidecarSupportsRelayFallbackN0('0.1.0')).toBe(true)
  })

  it('rejects non-https, paths, credentials, queries, fragments and empty or oversized lists', () => {
    for (const value of [
      'http://relay.example.com/', 'https://relay.example.com/path', 'https://user:pass@relay.example.com/',
      'https://relay.example.com/?x=1', 'https://relay.example.com/#frag', 'ftp://relay.example.com/',
    ]) {
      expect(() => normalizeIrohRelayUrl(value)).toThrow('iroh_relay_invalid')
    }
    expect(() => parseIrohRelaySettings({ mode: 'custom', urls: [] })).toThrow('iroh_relay_invalid')
    expect(() => parseIrohRelaySettings({ mode: 'custom', urls: Array.from({ length: 9 }, (_, i) => `https://r${i}.example.com/`) }))
      .toThrow('iroh_relay_invalid')
    expect(() => parseIrohRelaySettings({ mode: 'custom', urls: ['https://relay.example.com/'], extra: true })).toThrow('iroh_relay_invalid')
    expect(() => parseGatewayConfig({ ...base, irohRelay: { mode: 'custom', urls: ['http://relay.example.com/'] } })).toThrow('iroh_relay_invalid')
  })

  it('treats absent mixed policy and reordered relay sets as the same configuration', () => {
    const a = { mode: 'custom' as const, urls: ['https://a.example.com/', 'https://b.example.com/'] }
    expect(sameIrohRelaySettings(a, { ...a, policy: 'mixed', urls: [...a.urls].reverse() })).toBe(true)
    expect(sameIrohRelaySettings(a, { ...a, policy: 'relay-only' })).toBe(false)
  })

  it('requires explicit re-pair confirmation for strict policy changes and removal of old relays', () => {
    const a = { mode: 'custom' as const, policy: 'relay-only' as const, urls: ['https://a.example.com/'] }
    expect(irohRelayChangeRequiresRePair(a, { ...a, urls: [...a.urls, 'https://b.example.com/'] })).toBe(false)
    expect(irohRelayChangeRequiresRePair(a, { ...a, urls: ['https://b.example.com/'] })).toBe(true)
    expect(irohRelayChangeRequiresRePair(a, { ...a, policy: 'custom-only' })).toBe(true)
    expect(irohRelayChangeRequiresRePair(a, { mode: 'default', urls: [] })).toBe(true)
    expect(irohRelayChangeRequiresRePair({ mode: 'default', urls: [] }, a)).toBe(true)
  })

  it('keeps explicit private policies separate from public and legacy relay settings', () => {
    const urls = ['https://relay.example.com/']
    for (const policy of ['custom-only', 'relay-only'] as const) {
      const settings = parseIrohRelaySettings({ mode: 'custom', urls, policy })
      expect(irohRelayConfiguration(settings, '0.1.0-alpha.5')).toMatchObject({ policy, policySupported: true })
      expect(irohRelayConfiguration(settings, '0.1.0-alpha.4').policySupported).toBe(false)
      expect(() => parseIrohRelaySettings({ mode: 'official', policy })).toThrow('iroh_relay_invalid')
      expect(() => parseIrohRelaySettings({ mode: 'custom', urls: [OFFICIAL_IROH_RELAY_URL], policy })).toThrow('iroh_relay_invalid')
      for (const host of ['relay.saya.work..', 'use1-1.relay.n0.iroh.link..', 'relay.iroh.network.', 'staging.n0.computer.']) {
        expect(() => parseIrohRelaySettings({ mode: 'custom', urls: [`https://${host}/`], policy })).toThrow('iroh_relay_invalid')
      }
    }
  })

  it('persists relay settings in a versioned private file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-iroh-relay-'))
    try {
      const file = join(root, 'relay.json')
      const store = new JsonIrohRelayStore(file, { mode: 'default', urls: [] })
      expect(await store.load()).toEqual({ mode: 'default', urls: [] })
      expect(store.get()).toEqual({ mode: 'default', urls: [] })
      await store.save({ mode: 'custom', urls: ['https://relay.example.com/'] })
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 1, mode: 'custom', urls: ['https://relay.example.com/'] })
      const reopened = new JsonIrohRelayStore(file, { mode: 'default', urls: [] })
      expect(await reopened.load()).toEqual({ mode: 'custom', urls: ['https://relay.example.com/'] })
      await writeFile(file, '{"version":1,"mode":"custom","urls":["http://bad/"]}')
      const warnings: string[] = []
      const corrupt = new JsonIrohRelayStore(file, { mode: 'official' }, message => { warnings.push(message) })
      await expect(corrupt.load()).rejects.toThrow('iroh_relay_invalid')
      expect(() => corrupt.get()).toThrow('iroh_relay_invalid')
      expect(warnings).toHaveLength(1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
