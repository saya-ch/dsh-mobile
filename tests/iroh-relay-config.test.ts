import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseGatewayConfig } from '../src/config.js'
import {
  irohRelayConfiguration,
  JsonIrohRelayStore,
  normalizeIrohRelayUrl,
  OFFICIAL_IROH_RELAY_URL,
  parseIrohRelaySettings,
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
    expect(irohRelayConfiguration({ mode: 'official', urls: [OFFICIAL_IROH_RELAY_URL] })).toEqual({
      mode: 'official', urls: [OFFICIAL_IROH_RELAY_URL], officialUrl: OFFICIAL_IROH_RELAY_URL, maxUrls: 8,
    })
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
      expect(await corrupt.load()).toEqual({ mode: 'official', urls: [OFFICIAL_IROH_RELAY_URL] })
      expect(warnings).toHaveLength(1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
