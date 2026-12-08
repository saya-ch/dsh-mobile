import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { MOBILE_CONTROL_MESSAGES, type MessageKey } from '../src/client-messages.js'

/**
 * The LAN gateway's bind failures must reach the reader as sentences, not identifiers.
 *
 * `mapAdminError` turns them into HTTP 409 bodies that carry only a code -- `network_address_changed` for
 * `EADDRNOTAVAIL`, `listen_port_in_use` for `EADDRINUSE` -- and the explanatory hint attached to the error object
 * is not transmitted. The client resolves the code through `REMOTE_ERROR_MESSAGE_KEYS`, so a code with no entry
 * shows the person a bare identifier: `listen_port_in_use` was the single most frequent failure in the error
 * tracker and had no text at all.
 */
const CODES = ['network_address_changed', 'listen_port_in_use'] as const

describe('gateway bind failure copy', () => {
  it.each(CODES)('maps %s to a message that exists in every locale', code => {
    // The mapping itself lives in client.ts, which is a browser module; the dictionary is what can be checked
    // here. A key present in the English table is required in all eight by the MessageTable type, so this
    // asserts the entry is real rather than a placeholder.
    const key: MessageKey = code === 'network_address_changed' ? 'networkAddressChanged' : 'listenPortInUse'
    for (const [locale, table] of Object.entries(MOBILE_CONTROL_MESSAGES)) {
      const text = (table as unknown as Record<string, string | undefined>)[key]
      expect(text, `${locale} is missing ${String(key)}`).toBeTypeOf('string')
      if (text === undefined) continue
      expect(text.length, `${locale} ${String(key)} is too short to say anything`).toBeGreaterThan(30)
      // A raw code or an unsubstituted placeholder would mean the mapping points at the wrong entry.
      expect(text).not.toContain('_')
      expect(text).not.toMatch(/\{\{|\}\}|\$\{/u)
    }
  })

  it('names the port the person has to look for', () => {
    // 3443 is the number they will see in netstat or the panel; without it the advice is not actionable.
    for (const [locale, table] of Object.entries(MOBILE_CONTROL_MESSAGES)) {
      expect((table as unknown as Record<string, string>).listenPortInUse, locale).toContain('3443')
    }
  })

  it('points both messages at the same entry point', () => {
    // Change network is where the person can act; two messages disagreeing about it would be worse than vague.
    for (const [locale, table] of Object.entries(MOBILE_CONTROL_MESSAGES)) {
      const copy = table as unknown as Record<string, string>
      for (const key of ['networkAddressChanged', 'listenPortInUse']) {
        expect(copy[key], `${locale} ${key}`).toMatch(/Mobile|移动|手機|핸드폰|スマホ|móvil|mobile|Mobil/iu)
      }
    }
  })

  it('is actually reached by the panel, not only present in the dictionary', () => {
    // The first version of this file checked the dictionary alone, so deleting the mapping from client.ts left
    // it green -- it would have "covered" a fix that no longer existed. The table is the thing the panel reads,
    // so the table is what this asserts.
    const source = readFileSync(new URL('../src/client.ts', import.meta.url), 'utf8')
    const table = /const REMOTE_ERROR_MESSAGE_KEYS[^{]*\{([\s\S]*?)\n\}/u.exec(source)?.[1] ?? ''
    expect(table.length).toBeGreaterThan(0)
    for (const code of CODES) {
      expect(table, `${code} has no entry in REMOTE_ERROR_MESSAGE_KEYS`).toContain(code)
    }
    // And every handler that shows a failure has to go through the resolving helper rather than stringifying
    // the error, which is what leaked raw codes to the reader.
    expect(source).toContain("remoteFailureTextFor(error, 'requestFailed')")
    expect(source).not.toContain("t('requestFailed', { error: String(error) })")
  })
})
