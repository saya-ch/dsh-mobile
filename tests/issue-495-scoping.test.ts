import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { applyHeaderMarkers, isConversationHeaderNode, NATIVE_MOBILE_STYLES } from '../src/native-mobile.js'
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

/** Whitespace is not part of a CSS declaration; comparing it raw invents differences. */
const squeeze = (value: string): string => value.replace(/\s+/gu, '')

/**
 * The first compound selector, i.e. where a rule is anchored.
 *
 * Asserting "this literal does not appear" is not the same as "this rule is anchored on
 * the session header": a rule anchored on the centre column's `header` reaches every
 * page and contains neither literal.
 */
const anchor = (selector: string): string => selector.trim().split(/\s+/u)[0] ?? ''

/**
 * Every selector in a rule, split on top-level commas.
 *
 * A rule can list a scoped selector and a bare one together; only the first part is
 * scoped, so a check that treats the rule's text as one string passes anyway.
 */
const selectors = (selector: string): string[] => {
  const parts: string[] = []
  let depth = 0
  let current = ''
  for (const character of selector) {
    if (character === '(' || character === '[') depth += 1
    else if (character === ')' || character === ']') depth -= 1
    if (character === ',' && depth === 0) {
      parts.push(current.trim())
      current = ''
      continue
    }
    current += character
  }
  parts.push(current.trim())
  return parts.filter(Boolean)
}

/** Whether every part of the rule is anchored on one of the accepted scopes. */
const everyPartAnchored = (selector: string, accepted: readonly string[]): boolean =>
  selectors(selector).every(part => accepted.includes(anchor(part)))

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

/**
 * The judge itself. A review reverted it to the tabs-only form and found the whole suite
 * still green, so the round-three fix had no coverage at all.
 */
function headerStub(found: readonly string[], closestSlot: string | null = null) {
  return {
    querySelector: (selector: string) => (found.includes(selector) ? {} : null),
    closest: (selector: string) => (closestSlot !== null && selector === closestSlot ? {} : null),
  }
}

describe('what counts as a conversation header', () => {
  it('accepts the header the conversation slot renders', () => {
    // The slot wrapper is the layout's own contract and survives an occupant swap.
    expect(isConversationHeaderNode(headerStub([], '[data-slot="conversation.header"]'))).toBe(true)
  })

  it('accepts a header with only the leading marker', () => {
    // A blank session, the hero screen and a single-view profile have no tab strip but
    // are conversations.
    expect(isConversationHeaderNode(headerStub(['[data-conversation-header-leading]']))).toBe(true)
  })

  it('still accepts a header with only the tab strip', () => {
    // Fallback for a DSH that predates the leading marker.
    expect(isConversationHeaderNode(headerStub(['[data-conversation-tabs]']))).toBe(true)
  })

  it('rejects a panel header and a missing header', () => {
    // The plugin manager, the scheduler and a stock page render neither.
    expect(isConversationHeaderNode(headerStub([]))).toBe(false)
    expect(isConversationHeaderNode(undefined)).toBe(false)
  })
})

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

  it('anchors every tab rule on the session marker', () => {
    // Not "does not mention the plain marker": a rule anchored on the centre column's
    // `header` names neither marker and still reaches the plugin manager.
    const loose = parsed.filter(rule =>
      TAB_NAME.test(rule.selector) && !everyPartAnchored(rule.selector, ['[data-dsh-mobile-session-header]']))
    expect(loose).toEqual([])
  })

  it('anchors a tab rule on the session marker wherever it appears', () => {
    // A rule like `:where(header) [class*="_tabs"]` names no marker and still styles
    // every header, which is the original defect in different clothes.
    const unanchored = parsed.filter(rule =>
      TAB_NAME.test(rule.selector) && selectors(rule.selector).some(part => !part.includes('[data-dsh-mobile-session-header]')))
    expect(unanchored).toEqual([])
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

  it('anchors every session-only header rule on the session marker', () => {
    const leaked = parsed.filter(rule =>
      SESSION_ONLY.test(rule.selector) && !everyPartAnchored(rule.selector, ['[data-dsh-mobile-session-header]']))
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

describe('the rendered shapes are measured, not just the selectors', () => {
  it('keeps a browser smoke for the two defects', async () => {
    // Selector assertions cannot see a computed height or two buttons sharing a row.
    // The smoke renders both shapes with the real CSS-Modules names and measures them;
    // without it, every check in this file could pass while the pill stayed 28px.
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
      scripts?: Record<string, string>
    }
    expect(pkg.scripts?.['smoke:render-scope']).toBe('node ./scripts/smoke-mobile-render-scope.mjs')
    const smoke = await readFile(new URL('../scripts/smoke-mobile-render-scope.mjs', import.meta.url), 'utf8')
    // It must measure the two reported symptoms, not merely load a page.
    expect(smoke).toContain('getComputedStyle')
    expect(smoke).toContain('getBoundingClientRect')
    expect(smoke).toContain('data-dsh-mobile-session-header')
  })
})

describe('the tab rules stay inside the overlay query', () => {
  it('does not reach a desktop page', () => {
    // `parseRules` drops at-rule context, so check the position instead: every tab rule
    // must come after the overlay query opens.
    const overlayStart = NATIVE_MOBILE_STYLES.indexOf('@media (max-width:768px)')
    expect(overlayStart).toBeGreaterThan(-1)
    for (const rule of parseRules(NATIVE_MOBILE_STYLES).filter(entry => TAB_NAME.test(entry.selector))) {
      expect(NATIVE_MOBILE_STYLES.indexOf(rule.selector)).toBeGreaterThan(overlayStart)
    }
  })
})

describe('plan review footer lets both of its buttons share a row', () => {
  const parsed = parseRules(MOBILE_LAYOUT_STYLES)
  // No `selector.includes('button')`: `:first-child` spells the same target without the
  // word, which is how a spanning rule came back unnoticed.
  const planReviewRules = parsed.filter(rule => rule.selector.includes('data-plan-review-key'))

  it('does not span the first button across the row', () => {
    // Upstream `PlanReviewPanel` renders a two-element children array and sends more
    // than two options to the generic question flow instead, so this footer never has
    // a primary-plus-alternates shape. A span there put 要求修改 on its own row and
    // wrapped 同意执行 under it; the remaining rule already gives two equal columns.
    const spanning = planReviewRules.filter(rule => {
      // The last declaration wins, so read it rather than searching the whole block.
      const values = [...rule.declaration.matchAll(/grid-column\s*:\s*([^;!]+)/gu)].map(match => squeeze(match[1] ?? ''))
      return values.at(-1) === '1/-1'
    })
    expect(spanning).toEqual([])
  })

  it('keeps the two-column row', () => {
    const row = parsed.filter(rule =>
      rule.selector.includes('data-plan-review-key')
      && rule.selector.includes('div:last-child')
      && squeeze(rule.declaration).includes('repeat(2,minmax(0,1fr))'))
    expect(row).toHaveLength(1)
  })
})