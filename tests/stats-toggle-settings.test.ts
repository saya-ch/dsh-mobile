import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { statsToggleAvailable } from '../src/stats-toggle.js'
import { STATS_TOGGLE_COPY } from '../src/stats-toggle-settings.js'

describe('statistics dock button gate', () => {
  it('does not exist for a reader who left the setting off', () => {
    // The button hides the dock. A dedicated page must look exactly as it did before
    // for every reader who never asked for that.
    expect(statsToggleAvailable(true, false)).toBe(false)
  })

  it('exists for an authenticated dedicated page once the setting is on', () => {
    expect(statsToggleAvailable(true, true)).toBe(true)
  })

  it('never exists outside a dedicated page', () => {
    // The stock page has no dedicated toolbar, so there is nothing to register.
    expect(statsToggleAvailable(false, true)).toBe(false)
    expect(statsToggleAvailable(false, false)).toBe(false)
  })
})

describe('statistics dock settings row', () => {
  const row = readFileSync(new URL('../src/stats-toggle-settings.ts', import.meta.url), 'utf8')
  const wiring = readFileSync(new URL('../src/stats-toggle.ts', import.meta.url), 'utf8')
  const client = readFileSync(new URL('../src/client.ts', import.meta.url), 'utf8')

  it('persists only through the shared store', () => {
    expect(row).toContain('readStatsToggleEnabled')
    expect(row).toContain('writeStatsToggleEnabled')
    expect(row).toContain('subscribeStatsToggleEnabled')
  })

  it('starts from the off default rather than a visible one', () => {
    // The whole point of the setting: absent storage means absent button.
    expect(wiring).toContain('unpersistedEnabled ?? false')
  })

  it('routes the gate through the shared decision instead of installing on its own', () => {
    // What the gate installs and what it must clear is covered by behaviour tests against
    // `syncStatsFeature`; here the page only has to go through it rather than deciding alone.
    expect(client).toContain('syncStatsFeature(')
    expect(client).toContain('dedicatedPage: dedicatedStats')
  })

  it('registers the settings row only on a dedicated page', () => {
    // A stock page has no button for the row to control, so the row would be dead.
    expect(client).toContain('const removeStatsToggleRow = dedicatedStats')
    expect(client).toContain('removeStatsToggleRow()')
  })

  it('keeps every locale populated', () => {
    for (const locale of ['en', 'zh', 'it', 'ja', 'ko', 'es', 'fr', 'de'] as const) {
      expect(STATS_TOGGLE_COPY[locale].title.length).toBeGreaterThan(0)
      expect(STATS_TOGGLE_COPY[locale].desc.length).toBeGreaterThan(0)
      expect(STATS_TOGGLE_COPY[locale].on).not.toBe(STATS_TOGGLE_COPY[locale].off)
    }
  })
})