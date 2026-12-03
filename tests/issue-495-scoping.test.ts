import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { NATIVE_MOBILE_STYLES } from '../src/native-mobile.js'
import { MOBILE_LAYOUT_STYLES } from '../src/mobile-layout.js'

/**
 * Issue #495 reported two defects that shipped in 0.9.8, both from a rule reaching
 * further than the thing it was written for. These assertions pin the scope, not the
 * styling: a future edit may change sizes and colours, but it must not widen either
 * selector back onto elements the report named.
 */
describe('session tab rules stay on the session header', () => {
  const source = readFileSync(new URL('../src/native-mobile.ts', import.meta.url), 'utf8')

  it('scopes every tab rule to the session header', () => {
    // `data-dsh-mobile-header` marks whichever header the shared centre column shows,
    // including the plugin manager's, so scoping to it alone matched that page's
    // SegmentedTabs and shrank it.
    expect(source).toContain('[data-dsh-mobile-session-header] [class*="_tabs"]')
    expect(source).toContain('[data-dsh-mobile-session-header] [class*="_tab"]')
    expect(source).not.toMatch(/\[data-dsh-mobile-header\] \[class\*="_tabs?"\]/)
  })

  it('marks the header as a session header only beside a conversation', () => {
    // The marker is what keeps the rules away from a stock page header.
    expect(source).toContain("center.querySelector<HTMLElement>('header')")
    expect(source).toContain("center.querySelector<HTMLElement>('[data-conversation-scroll]')")
    expect(source).toMatch(/conversation === null\) header\?\.removeAttribute\('data-dsh-mobile-session-header'\)/)
  })

  it('drops both markers when the native drawer takes over', () => {
    expect(source).toMatch(/header\?\.removeAttribute\('data-dsh-mobile-header'\)\s*\n\s*header\?\.removeAttribute\('data-dsh-mobile-session-header'\)/)
  })
})

describe('plan review footer lets two buttons share a row', () => {
  it('spans the first button only when a third button is present', () => {
    // The host renders 要求修改 / 同意执行 side by side, as the desktop layout does.
    // The previous rule declared two columns and then spanned the first button across
    // both, so the second wrapped onto its own line.
    expect(MOBILE_LAYOUT_STYLES).toContain('button:first-child:nth-last-child(n+3){grid-column:1/-1}')
  })

  it('does not span the first button unconditionally', () => {
    expect(MOBILE_LAYOUT_STYLES).not.toMatch(/div:last-child>button:first-child\{grid-column:1\/-1\}/)
  })

  it('still declares the two-column row', () => {
    expect(MOBILE_LAYOUT_STYLES).toContain('grid-template-columns:repeat(2,minmax(0,1fr))')
  })
})