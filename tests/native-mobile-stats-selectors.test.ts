import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { NATIVE_MOBILE_STYLES } from '../src/native-mobile.js'

/**
 * Real-DOM regression for the composer statistics pill rules in
 * `src/native-mobile.ts`. Those eleven rules used to target the plural
 * `[data-composer-stats]` attribute, which upstream DSH never renders: each
 * pill's anchor carries `data-composer-stat` (singular) in
 * `StatsPills.tsx:184/208`. So every rule matched nothing and the phone dock was
 * left unstyled (#496, surfacing as #497).
 *
 * These tests do not just read the stylesheet: they pull the actual selector text
 * out of `NATIVE_MOBILE_STYLES` and run it against a real Chromium DOM shaped like
 * upstream. If anyone reverts the source to the plural attribute, the extracted
 * selectors stop matching and these tests fail.
 *
 * Upstream structure (ui-conversation InputBar.tsx:596):
 *   <div class="_dock" data-composer-dock>
 *     <div data-slot="conversation.composer.dock">   // statistics slot entries
 *       <span data-composer-stat="activity"><span class="_pill"><span class="_label">…</span></span></span>
 *       <span data-composer-stat="usage">…</span>
 *       <div class="_root">…</div>                    // a non-statistic slot entry
 *     </div>
 *     <div class="ContextMeter_x1_root">              // the context ring, a _dock child
 *       <button class="ContextMeter_x1_trigger" aria-haspopup="dialog"></button>
 *     </div>
 *   </div>
 */

// `[data-dsh-mobile-center]` wraps the center column in the real app; keep it so
// the full selectors extracted from source match.
const DOC_PREFIX = '<div data-dsh-mobile-center><div data-composer-card></div>'
const DOC_SUFFIX = '</div>'

const DOCK_MARKUP = `${DOC_PREFIX}
<div class="Composer_x1_dock">
  <div data-slot="conversation.composer.dock">
    <span class="StatsPills_x1_anchor" data-composer-stat="activity">
      <span class="StatsPills_x1_pill"><span class="StatsPills_x1_label">turns</span></span>
    </span>
    <span class="StatsPills_x1_anchor" data-composer-stat="usage">
      <span class="StatsPills_x1_pill"><span class="StatsPills_x1_label">tokens</span></span>
    </span>
    <div class="ComposerExtra_x1_root"><span class="ComposerExtra_x1_note">extra</span></div>
  </div>
  <div class="ContextMeter_x1_root"><button class="ContextMeter_x1_trigger" aria-haspopup="dialog"></button></div>
</div>
${DOC_SUFFIX}`

interface RuleSpec {
  readonly name: string
  /** Unique substring identifying this rule's selector line inside the source. */
  readonly anchor: string
  /** Which element the selector is intended to match. */
  readonly target: 'dock' | 'dockChild' | 'pill' | 'pillChild' | 'slotChild' | 'ringRoot' | 'slotNonStat'
}

// The eleven rules, keyed by a stable fragment of their declaration.
const RULES: readonly RuleSpec[] = [
  { name: 'r1 dock flex-wrap', anchor: '[class*="_dock"]:has([data-composer-stat]) { display:flex', target: 'dock' },
  { name: 'r2a dock child margins (own)', anchor: '[class*="_dock"]:has([data-composer-stat]) > *,', target: 'dockChild' },
  { name: 'r2b dock child margins (slot)', anchor: '[class*="_dock"]:has([data-composer-stat]) [data-slot="conversation.composer.dock"] > * { margin-bottom:0', target: 'slotChild' },
  { name: 'r3 non-stat slot entries full row', anchor: '[data-slot="conversation.composer.dock"] > :not([data-composer-stat]) { flex:0 1 100%', target: 'slotNonStat' },
  { name: 'r5 pill order', anchor: '[class*="_dock"]:has([data-composer-stat]) [data-composer-stat] { order:-2', target: 'pill' },
  { name: 'r6 context ring order', anchor: '[class*="_dock"]:has([data-composer-stat]) > [class*="_root"]:has(> [class*="_trigger"][aria-haspopup="dialog"]) { order:-1', target: 'ringRoot' },
  { name: 'r8 pill anchor size', anchor: '[data-composer-card] ~ * [data-composer-stat] { box-sizing:border-box', target: 'pill' },
  { name: 'r8 pill children shrink', anchor: '[data-composer-stat] > * { min-width:0', target: 'pillChild' },
  { name: 'r9 pill label ellipsis', anchor: '[data-composer-stat] [class*="_pill"] { display:block', target: 'pillChild' },
  { name: 'r11 disclosed pill wraps', anchor: '[data-composer-stat]:has(span[class*="_pill"]) { flex-wrap:wrap', target: 'pill' },
  { name: 'r12 pill label finally wraps', anchor: '[data-composer-stat] span[class*="_pill"] { flex:0 1 auto', target: 'pillChild' },
]

/** Slice the single selector line (from its line start to `{` or line end) containing `anchor`. */
function extractSelector(anchor: string): string {
  const at = NATIVE_MOBILE_STYLES.indexOf(anchor)
  if (at < 0) throw new Error(`anchor not found in NATIVE_MOBILE_STYLES: ${anchor}`)
  const lineStart = NATIVE_MOBILE_STYLES.lastIndexOf('\n', at) + 1
  const lineEnd = NATIVE_MOBILE_STYLES.indexOf('\n', at)
  let line = NATIVE_MOBILE_STYLES.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).trim()
  const braceAt = line.indexOf('{')
  if (braceAt !== -1) line = line.slice(0, braceAt)
  // Drop a trailing list comma from multi-selector rules.
  return line.replace(/,\s*$/u, '').trim()
}

describe('composer statistic pill selectors match the upstream DOM', () => {
  let browser: Browser
  let page: Page

  beforeAll(async () => {
    browser = await chromium.launch()
    page = await browser.newPage()
    await page.setContent(DOCK_MARKUP)
  })

  afterAll(async () => {
    await browser?.close()
  })

  it('extracts all eleven rules from the source', () => {
    for (const rule of RULES) {
      expect(() => extractSelector(rule.anchor)).not.toThrow()
    }
  })

  it('each extracted selector really matches its intended node', async () => {
    for (const rule of RULES) {
      const selector = extractSelector(rule.anchor)
      const hits = await page.evaluate((sel: string) => {
        const dock = document.querySelector<HTMLElement>('[class*="_dock"]')!
        const pill = document.querySelector<HTMLElement>('[data-composer-stat]')!
        const ringRoot = dock.querySelector<HTMLElement>(':scope > [class*="_root"]')!
        const slot = document.querySelector<HTMLElement>('[data-slot="conversation.composer.dock"]')!
        const dockChildren = Array.from(dock.children) as HTMLElement[]
        const pillChildren = Array.from(document.querySelectorAll<HTMLElement>('[data-composer-stat] > *'))
        const slotChildren = Array.from(slot.children) as HTMLElement[]
        const nonStat = slotChildren.filter(el => !el.hasAttribute('data-composer-stat'))
        const any = (els: Element[]): boolean => els.some(el => el.matches(sel))
        return {
          dock: dock.matches(sel),
          pill: pill.matches(sel),
          ringRoot: ringRoot.matches(sel),
          dockChild: any(dockChildren),
          pillChild: any(pillChildren),
          slotChild: any(slotChildren),
          slotNonStat: any(nonStat),
        }
      }, selector)
      expect(hits[rule.target], `rule ${rule.name}: selector "${selector}" should match ${rule.target}`).toBe(true)
      // And the selector must NOT match the pill anchor when it targets the dock,
      // i.e. container rules are not accidentally pill rules and vice-versa.
      if (rule.target === 'dock' || rule.target === 'ringRoot') {
        expect(hits.pill, `rule ${rule.name} must not be applied to the pill itself`).toBe(false)
      }
    }
  })

  it('the retired plural form of each selector matches nothing (reverse check)', async () => {
    for (const rule of RULES) {
      const plural = extractSelector(rule.anchor).replaceAll('[data-composer-stat]', '[data-composer-stats]')
      // The rewrite must actually touch the attribute.
      expect(plural).not.toBe(extractSelector(rule.anchor))
      const hits = await page.evaluate((sel: string) => {
        const dock = document.querySelector<HTMLElement>('[class*="_dock"]')!
        const pill = document.querySelector<HTMLElement>('[data-composer-stat]')!
        const ringRoot = dock.querySelector<HTMLElement>(':scope > [class*="_root"]')!
        return {
          dock: dock.matches(sel),
          pill: pill.matches(sel),
          ringRoot: ringRoot.matches(sel),
          any: document.querySelector(sel) !== null,
        }
      }, plural)
      expect(hits.any, `plural selector "${plural}" must match nothing in the upstream DOM`).toBe(false)
    }
  })

  it('the source block uses only the singular attribute', () => {
    const start = NATIVE_MOBILE_STYLES.indexOf('Slot entries participate in this flex layout')
    expect(start).toBeGreaterThan(-1)
    const endMarker = '[data-composer-stat] span[class*="_pill"] {'
    const end = NATIVE_MOBILE_STYLES.indexOf(endMarker, start)
    expect(end).toBeGreaterThan(start)
    const block = NATIVE_MOBILE_STYLES.slice(start, end + endMarker.length)
    expect(block).not.toContain('data-composer-stats')
  })
})
