import { describe, expect, it } from 'vitest'
import { NATIVE_MOBILE_STYLES } from '../src/native-mobile.js'

/*
 * The session tab row after #497: the row takes the viewport's width instead of its own content, so the
 * upstream budget stops measuring itself. That let a third view into the row, and the row's fixed
 * height then clipped the second line with no way to scroll to it — the plugin views disappeared from
 * the visible row while the space beside them was still empty.
 *
 * These are stylesheet guards. The session-tabs smoke measures the rendered labels, buttons and budget.
 */
const source = NATIVE_MOBILE_STYLES

const tabRowRule = source.split('\n')
  .map(line => line.trim())
  .find(line => line.includes('[class*="_tabs"]') && line.includes('{'))

const viewTabsRule = source.split('\n')
  .map(line => line.trim())
  .find(line => line.includes('[class*="_viewTabs"]') && line.includes('{'))

describe('the session tab row can hold more than the budget counted', () => {
  it('does not fix the row height, so a second line is not clipped', () => {
    expect(tabRowRule, 'the tab row must have a rule').toBeDefined()
    // A fixed height wins over min-height and clips whatever does not fit.
    expect(tabRowRule).not.toMatch(/(?:^|[^-])height:28px/)
    expect(tabRowRule).toContain('min-height:28px')
  })

  it('keeps the tab list on one line and scrollable', () => {
    expect(viewTabsRule, 'the tab list must have a rule').toBeDefined()
    expect(viewTabsRule).toContain('flex-wrap:nowrap')
    expect(viewTabsRule).toContain('overflow-x:auto')
  })

  it('still gives the row a definite width, which is what #497 fixed', () => {
    expect(tabRowRule).toContain('width:100% !important')
    expect(tabRowRule).not.toContain('width:max-content')
  })

  it('keeps the budget workaround on the session row without enlarging the font (#524)', () => {
    expect(source).toContain('@supports (zoom: 0.55)')
    expect(source).toContain('[class*="_tabs"]:has(> [data-conversation-tabs])')
    expect(source).toContain('zoom: 0.55;')
    expect(source).toContain('min-height: calc(28px * var(--dsh-mobile-session-tab-unit)) !important')
    expect(source).not.toMatch(/font-size\s*:[^;{}]*--dsh-mobile-session-tab-unit/)
    expect(source).not.toContain('data-dsh-mobile-tabs-full')
    expect(source).not.toContain('[data-dsh-mobile-header] [class*="_tabs"] {')
  })
})
