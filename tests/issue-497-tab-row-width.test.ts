/**
 * #497: the narrow session header showed only the "对话" tab.
 *
 * Upstream derives the number of visible view tabs from the tab row's own width
 * (`ConversationSession.tsx:127`):
 *
 *   setVisibleViewLimit(Math.max(1, Math.floor((row.clientWidth - 48) / 120)))
 *
 * and observes that same row with a `ResizeObserver`. The plugin used to force
 * `width:max-content` on the row, so the row sized itself to the tabs it was
 * showing and its width could never grow past one tab: a headless Chromium
 * measurement of the 0.2.2-rc.3 stylesheet plus this plugin's stylesheet
 * converges to row 80px / budget 1 at 360, 393 and 430px wide.
 *
 * With upstream's own `width:100%` the row is definite, and the budget follows
 * the viewport: 294px → 2 tabs at 360px, 327px → 2 at 393px, 364px → 2 at
 * 430px, 408px → 3 at 474px. The same measurement renders every width the
 * budget asks for (two tabs, Chinese or German, plus the More launcher) inside
 * the row: no wrapped line inside the 28px strip, no clipped label, and no
 * horizontal scroll.
 *
 * The remaining shortfall is upstream's: its 120px-per-tab assumption only
 * reaches three tabs at 474px and above, which no 360-430px phone provides.
 */

import { describe, expect, it } from 'vitest'
import { NATIVE_MOBILE_STYLES } from '../src/native-mobile.js'

const source = NATIVE_MOBILE_STYLES

/** The `_tabs` rules of the session header, as written. */
const tabRowRules = source.split('\n')
  .map(line => line.trim())
  .filter(line => line.includes('[class*="_tabs"]') && line.includes('{'))

describe('the session tab row keeps a definite width so the budget follows the viewport', () => {
  it('declares the width instead of shrinking to the rendered tabs', () => {
    const rules = tabRowRules.filter(line => line.includes('width:'))
    expect(rules.length, 'the row must have a width rule').toBeGreaterThan(0)
    for (const rule of rules) {
      expect(rule, 'a max-content row feeds its own width back into the budget').not.toContain('width:max-content')
      expect(rule).toContain('width:100% !important')
    }
  })

  it('no longer reserves a fixed 58px from the row', () => {
    expect(source).not.toContain('max-width:calc(100% - 58px)')
  })

  it('keeps the one-line strip properties the width change relies on', () => {
    for (const expected of [
      'box-sizing:border-box !important',
      'height:28px !important',
      'overflow-x:auto',
    ]) {
      expect(tabRowRules.join('\n')).toContain(expected)
    }
  })

  it('still scopes the rule to the conversation header, not to any header (#495)', () => {
    // A stock page header (the plugin manager) reuses `_tabs` for its own
    // segmented tabs; `data-dsh-mobile-header` is set on that header too.
    for (const rule of tabRowRules) {
      expect(rule.startsWith('[data-dsh-mobile-session-header]')).toBe(true)
    }
  })
})
