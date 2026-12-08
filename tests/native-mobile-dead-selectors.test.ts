/**
 * Check the selectors issue #496 flagged as dead against the DOM upstream
 * 0.2.2-rc.3 actually renders.
 *
 * Three families are covered:
 *
 * 1. The collapsed-rail mark. Upstream renamed `_railFish` to `_railMark` in
 *    0.1.1-rc.2 *and* moved the class from the svg onto a wrapper span
 *    (`SidebarRoot.tsx`: `<button data-sidebar-toggle>` > `<span className={css.railMark}>`
 *    > brand svg). A rename alone would still match nothing.
 * 2. The context-meter legend panel. `ContextMeter.tsx` portals it with
 *    `createPortal(..., document.body)`, so the old `[data-dsh-mobile-center]`
 *    ancestor can never match it. Its `aria-label` is the localized
 *    `context.used` string — English `of context used` (lowercase), and a
 *    different string in each of upstream's eight locales — so matching that
 *    text fixed one locale at a time. The rules now key on the bar strip the
 *    panel always renders as a direct child (`ContextMeter.tsx` `css.bar`);
 *    `tests/native-mobile-locale-selectors.test.ts` covers all eight locales.
 * 3. The stock details column. Upstream renamed `_detailsCol` to `rightbarCol`
 *    in 0.1.5-rc.2 and moved the right-panel presentation into its occupant
 *    (ui-sidebar-right), so the plugin's takeover is removed rather than
 *    re-pointed.
 *
 * The tree and the matcher come from `tests/helpers/mini-selector.ts`, which
 * implements the selector subset these rules use instead of launching a
 * browser: these suites run in the plain node environment, and a suite that
 * needs a browser binary fails every job that has not installed one.
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { NATIVE_MOBILE_STYLES } from '../src/native-mobile.js'
import { everyNode, matchesSelector, node, selectorFor, type Node } from './helpers/mini-selector.js'

/**
 * A document with the shape upstream 0.2.2-rc.3 renders:
 * the plugin's drawer wrapping the stock sidebar, and the context-meter panel
 * portaled straight onto <body>.
 */
function buildDocument(): Node {
  const railMark = node('span', { classes: ['SidebarRoot_hHd-Xa_railMark'], attrs: { 'aria-hidden': 'true' } }, [
    // The brand mark itself is a plain svg with no class of its own.
    node('svg'),
  ])
  const toggle = node('button', {
    classes: ['SidebarRoot_hHd-Xa_iconButton', 'SidebarRoot_hHd-Xa_toggle'],
    attrs: { 'data-dsh-mobile-toggle': '' },
  }, [
    railMark,
    node('svg', { classes: ['SidebarRoot_hHd-Xa_panelIcon'] }),
  ])
  const sidebarRoot = node('div', { attrs: { 'data-dsh-mobile-sidebar-root': '' } }, [toggle])
  const sidebar = node('aside', {
    classes: ['dshm-drawer'],
    attrs: { 'data-dsh-mobile-sidebar': '', 'data-open': 'false' },
  }, [sidebarRoot])

  const panel = (label: string): Node => {
    const row = node('div', { classes: ['ContextMeter_a1b2_row'] }, [
      node('dt'),
      node('dd'),
    ])
    const rows = node('dl', { classes: ['ContextMeter_a1b2_rows'] }, [row])
    return node('div', {
      classes: ['ContextMeter_a1b2_panel'],
      attrs: { role: 'dialog', 'aria-label': label },
    }, [
      // ContextMeter.tsx renders a header, this bar, then the legend rows.
      node('div', { classes: ['ContextMeter_a1b2_header'] }),
      node('div', { classes: ['ContextMeter_a1b2_bar'] }, [
        node('div', { classes: ['ContextMeter_a1b2_segment'] }),
      ]),
      rows,
    ])
  }

  // No data-dsh-mobile-center anywhere: the panel is portaled past it.
  const body = node('body', {}, [sidebar, panel('of context used'), panel('上下文已用')])
  return node('html', { classes: ['dsh-native-mobile-active'] }, [body])
}

describe('dead selectors from #496 match the upstream DOM again', () => {
  const document = buildDocument()
  const nodes = everyNode(document)
  const railMarkSpan = nodes.find(candidate => candidate.classes.some(name => name === 'SidebarRoot_hHd-Xa_railMark'))
  const englishPanel = nodes.find(candidate => candidate.attrs['aria-label'] === 'of context used')
  const chinesePanel = nodes.find(candidate => candidate.attrs['aria-label'] === '上下文已用')
  const meterRows = englishPanel?.children.find(candidate => candidate.classes.some(name => name.endsWith('_rows')))
  const meterRow = meterRows?.children.find(candidate => candidate.classes.some(name => name.endsWith('_row')))

  if (railMarkSpan === undefined || englishPanel === undefined || chinesePanel === undefined
    || meterRows === undefined || meterRow === undefined) {
    throw new Error('the fixture does not contain the nodes these rules address')
  }
  const railNode: Node = railMarkSpan
  const rowsNode: Node = meterRows
  const rowNode: Node = meterRow

  it('the collapsed-rail rule targets the wrapper span upstream renders', () => {
    const selector = selectorFor(NATIVE_MOBILE_STYLES, '[class*="_railMark"] { transform')
    expect(selector).toBe('[data-dsh-mobile-sidebar][data-open="false"] [data-dsh-mobile-toggle] > span[class*="_railMark"]')
    expect(matchesSelector(railNode, selector), `"${selector}" must match the railMark span`).toBe(true)
  })

  it('the retired rail selectors match nothing: renaming alone would not have fixed it', () => {
    // The old class name is gone from upstream, and the mark is a span wrapping
    // the brand svg, so a bare rename to `> svg[class*="_railMark"]` also fails.
    for (const retired of [
      '[data-dsh-mobile-sidebar][data-open="false"] [data-dsh-mobile-toggle] > svg[class*="_railFish"]',
      '[data-dsh-mobile-sidebar][data-open="false"] [data-dsh-mobile-toggle] > svg[class*="_railMark"]',
    ]) {
      expect(nodes.some(candidate => matchesSelector(candidate, retired)),
        `the retired selector "${retired}" must match nothing upstream`).toBe(false)
    }
  })

  it('the context legend rules reach the portaled dialog by its bar strip', () => {
    const widthSelector = selectorFor(NATIVE_MOBILE_STYLES, '[class$="_bar"]) { width')
    expect(widthSelector).toBe('html.dsh-native-mobile-active [role="dialog"]:has(> [class$="_bar"])')
    expect(matchesSelector(englishPanel as Node, widthSelector)).toBe(true)
    expect(matchesSelector(chinesePanel as Node, widthSelector)).toBe(true)

    const rowsSelector = selectorFor(NATIVE_MOBILE_STYLES, '[class$="_bar"]) [class*="_rows"]')
    expect(matchesSelector(rowsNode, rowsSelector)).toBe(true)

    const rowSelector = selectorFor(NATIVE_MOBILE_STYLES, '[class$="_bar"]) [class*="_rows"] > [class*="_row"]')
    expect(matchesSelector(rowNode, rowSelector)).toBe(true)

    const legendSelector = selectorFor(NATIVE_MOBILE_STYLES, '[class$="_bar"]) :is(dt,dd)')
    expect(matchesSelector(rowNode.children[0] as Node, legendSelector)).toBe(true)
  })

  it('the retired context selectors match nothing: the center ancestor, the label text, the capital C', () => {
    for (const retired of [
      // The panel is portaled onto <body>, so it is never inside the center column.
      '[data-dsh-mobile-center] [role="dialog"][aria-label*="of context used"]',
      // And the English label is lowercase upstream.
      '[data-dsh-mobile-center] [role="dialog"][aria-label*="Context"]',
      'html.dsh-native-mobile-active [role="dialog"][aria-label*="Context"]',
      // Label matching itself is retired: the six locales it never knew about
      // render the same panel, so the rules key on structure instead.
      'html.dsh-native-mobile-active [role="dialog"][aria-label*="of context used"]',
      'html.dsh-native-mobile-active [role="dialog"][aria-label*="上下文"]',
    ]) {
      expect(NATIVE_MOBILE_STYLES).not.toContain(retired)
    }
  })

  it('the details takeover is gone while the live drag handle stays', () => {
    // The lookup lived in the runtime, not in the stylesheet, so read the module.
    const source = readFileSync(new URL('../src/native-mobile.ts', import.meta.url), 'utf8')
    expect(source).not.toContain("firstByClassSuffix(frame, '_detailsCol')")
    expect(source).not.toContain('dataset.dshMobileDetails')
    expect(source).toContain("firstByClassSuffix(frame, '_handle')")
    expect(NATIVE_MOBILE_STYLES).not.toContain('[data-dsh-mobile-details]')
    expect(NATIVE_MOBILE_STYLES).toContain('[data-dsh-mobile-handle] { display:none !important; }')
  })
})
