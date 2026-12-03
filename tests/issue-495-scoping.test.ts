import { describe, expect, it } from 'vitest'
import { applyHeaderMarkers, NATIVE_MOBILE_STYLES } from '../src/native-mobile.js'
import { MOBILE_LAYOUT_STYLES } from '../src/mobile-layout.js'

/**
 * Issue #495 reported two defects that shipped in 0.9.8, both from a rule reaching
 * further than the thing it was written for.
 *
 * These assertions run over parsed rules rather than raw source text: a substring
 * match can be satisfied by a comment, or dodged by changing a quote or a space while
 * leaving the selector just as wide. A parsed selector is what a browser sees.
 */
interface Rule {
  readonly selector: string
  readonly declaration: string
}

function parseRules(css: string): Rule[] {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//gu, '')
  return [...withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/gu)]
    .map(match => ({ selector: (match[1] ?? '').trim(), declaration: match[2] ?? '' }))
}

// The tab rules style the session tabs, and a session tab is a CSS-Modules class name
// (`_tabs_…`), so the match has to be on that name.
const TAB_NAME = /_tabs?\b/u

/**
 * A page switch can reuse the same header element, so what matters is the transition,
 * not which lines of source mention a clearing. The first version of these tests
 * asserted the source text; a review moved the clearing into the `nativeDrawer` branch
 * where it never runs, re-created #495 exactly, and every assertion stayed green.
 */
function headerDouble() {
  const attributes = new Map<string, string>()
  return {
    attributes,
    element: {
      setAttribute: (name: string, value: string) => { attributes.set(name, value) },
      removeAttribute: (name: string) => { attributes.delete(name) },
    },
  }
}

describe('header markers follow the page, not the mount', () => {
  it('drops the session marker when a stock page replaces the conversation', () => {
    const { attributes, element } = headerDouble()
    applyHeaderMarkers(element, { nativeDrawer: false, isConversationHeader: true })
    expect(attributes.get('data-dsh-mobile-session-header')).toBe('true')

    // Same element, next page: upstream renders no conversation tab strip there.
    applyHeaderMarkers(element, { nativeDrawer: false, isConversationHeader: false })
    expect(attributes.has('data-dsh-mobile-session-header')).toBe(false)
    // The plain marker stays: the page still has a header.
    expect(attributes.get('data-dsh-mobile-header')).toBe('true')
  })

  it('keeps the session marker across a re-sync while it is still the conversation', () => {
    const { attributes, element } = headerDouble()
    applyHeaderMarkers(element, { nativeDrawer: false, isConversationHeader: true })
    applyHeaderMarkers(element, { nativeDrawer: false, isConversationHeader: true })
    expect(attributes.get('data-dsh-mobile-session-header')).toBe('true')
  })

  it('drops both markers when the native drawer takes over', () => {
    const { attributes, element } = headerDouble()
    applyHeaderMarkers(element, { nativeDrawer: false, isConversationHeader: true })
    applyHeaderMarkers(element, { nativeDrawer: true, isConversationHeader: false })
    expect(attributes.size).toBe(0)
  })

  it('tolerates a page with no header at all', () => {
    expect(() => { applyHeaderMarkers(undefined, { nativeDrawer: false, isConversationHeader: true }) }).not.toThrow()
  })
})

describe('session tab rules stay on the session header', () => {
  const parsed = parseRules(NATIVE_MOBILE_STYLES)

  it('never scopes a tab rule to the plain header marker', () => {
    // `data-dsh-mobile-header` marks the first header in the shared centre column,
    // whatever page occupies it — including the plugin manager's, whose own
    // SegmentedTabs carries the same `_tabs` name. Scoping there shrank that page's
    // tabs to 28px.
    const tooWide = parsed.filter(rule =>
      rule.selector.includes('data-dsh-mobile-header') && TAB_NAME.test(rule.selector))
    expect(tooWide).toEqual([])
  })

  it('keeps the tab rules on the session header', () => {
    const sessionTabRules = parsed.filter(rule =>
      rule.selector.includes('data-dsh-mobile-session-header') && TAB_NAME.test(rule.selector))
    // Size, padding and the hidden scrollbar moved together; a comment naming the old
    // selector is not a rule and does not satisfy this.
    expect(sessionTabRules.length).toBeGreaterThanOrEqual(3)
  })
})

// Rules that only make sense inside the conversation header. The plain marker is the
// shared centre column's, so any of these on it reaches whatever page is showing.
const SESSION_ONLY = /_(?:titleRow|headerLeading|titleCluster|crumbs?|headerActions|headerUtilities)\b/u

describe('session-only header rules stay off the plain marker', () => {
  const parsed = parseRules(NATIVE_MOBILE_STYLES)

  it('never scopes a session-only header rule to the plain marker', () => {
    const leaked = parsed.filter(rule =>
      rule.selector.includes('data-dsh-mobile-header') && SESSION_ONLY.test(rule.selector))
    expect(leaked).toEqual([])
  })

  it('keeps every session-only header rule on the session marker', () => {
    for (const name of ['_titleRow', '_titleCluster', '_crumbs', '_crumb', '_headerActions', '_headerUtilities']) {
      expect(parsed.some(rule =>
        rule.selector.includes('data-dsh-mobile-session-header') && rule.selector.includes(name))).toBe(true)
    }
  })

  it('does not carry rules for controls upstream no longer renders', () => {
    // The session-log button is gone from the upstream header, so its nine rules styled
    // nothing; keeping them only hid that the adaptation had lapsed.
    expect(parsed.filter(rule => rule.selector.includes('_sessionLogButton'))).toEqual([])
  })
})

describe('plan review footer lets both of its buttons share a row', () => {
  const parsed = parseRules(MOBILE_LAYOUT_STYLES)
  const planReviewButtonRules = parsed.filter(rule =>
    rule.selector.includes('data-plan-review-key') && rule.selector.includes('button'))

  it('does not span the first button across the row', () => {
    // Upstream `PlanReviewPanel` renders a two-element children array and sends more
    // than two options to the generic question flow instead, so this footer never has
    // a primary-plus-alternates shape. A span there put 要求修改 on its own row and
    // wrapped 同意执行 under it; the remaining rule already gives two equal columns.
    const spanning = planReviewButtonRules.filter(rule => /grid-column\s*:\s*1\s*\/\s*-1/u.test(rule.declaration))
    expect(spanning).toEqual([])
  })

  it('keeps the two-column row', () => {
    const row = parsed.filter(rule =>
      rule.selector.includes('data-plan-review-key')
      && rule.selector.includes('div:last-child')
      && rule.declaration.includes('repeat(2,minmax(0,1fr))'))
    expect(row).toHaveLength(1)
  })
})