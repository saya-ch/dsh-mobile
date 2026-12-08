/**
 * Check that the selectors which used to match upstream's localized UI copy
 * cover all eight locales upstream ships, or use an anchor that has no text at
 * all.
 *
 * The plugin used to match three families by `aria-label`:
 *
 * - the context-meter panel (`context.used`),
 * - the message branch action (`message.branch`),
 * - the composer model trigger (`trigger.aria` / `trigger.selectAria`),
 *
 * and all three were written for Chinese and English only. Upstream 0.2.2-rc.3
 * ships eight locales (zh, en, ja, es, fr, de, ru, pt — `packages/client/locale`
 * has no Italian, so `Ramo` named nothing) and the strings share no common
 * substring, so six locales went unstyled or lost their runtime tag. Each
 * family now keys on structure:
 *
 * - the panel on the bar strip it always renders as a direct child
 *   (`ContextMeter.tsx` `css.bar`),
 * - the branch action and the model trigger on the product icon they carry
 *   (`ui-primitives` `productIcon` stamps `data-icon="dsw-icon-<glyph>-<weight>"`).
 *
 * The same panel and row rules must keep their other job: not matching the
 * session-statistics dialogs, which are also `role="dialog"` with a `_panel`
 * class and a `<dl>`.
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  isBranchActionButton,
  modelSelectionTrigger,
  NATIVE_MOBILE_STYLES,
} from '../src/native-mobile.js'
import { everyNode, matchesSelector, node, selectorFor, type Node } from './helpers/mini-selector.js'

/**
 * Upstream's `context.used` string in every locale it ships.
 * `packages/client/ui-conversation/src/client/locales.ts`: zh 71, en 470,
 * ja 868, es 1264, fr 1662, de 2060, ru 2458, pt 2856. The old rules matched
 * only the zh and en entries.
 */
const CONTEXT_USED_LABELS = [
  '上下文已用',
  'of context used',
  'コンテキスト使用量',
  'de contexto utilizado',
  'du contexte utilisé',
  'des verwendeten Kontexts',
  'используемого контекста',
  'do contexto usado',
] as const

/**
 * The document upstream renders for each of those locales: one portaled
 * context-meter panel per locale, plus the two `role="dialog"` stat panels that
 * share the `_panel` class and a `<dl>`.
 */
function buildDocument(): Node {
  const meterPanel = (label: string): Node => {
    const row = node('div', { classes: ['q1w2e3_row'] }, [
      node('dt', {}, [node('span', { classes: ['q1w2e3_swatch', 'q1w2e3_colorSystem'] })]),
      node('dd'),
    ])
    return node('div', {
      classes: ['q1w2e3_panel'],
      attrs: { role: 'dialog', 'aria-label': label },
    }, [
      node('div', { classes: ['q1w2e3_header'] }, [
        node('span', { classes: ['q1w2e3_headline'] }),
        node('span', { classes: ['q1w2e3_percent'] }, []),
      ]),
      node('div', { classes: ['q1w2e3_bar'] }, [
        node('div', { classes: ['q1w2e3_segment'] }),
      ]),
      node('dl', { classes: ['q1w2e3_rows'] }, [row]),
    ])
  }

  // The session-statistics popovers: same role and a similarly named panel
  // class, but no bar strip and a details list instead of legend rows.
  const statsPanel = (label: string): Node => node('div', {
    classes: ['a9b8c7_panel'],
    attrs: { role: 'dialog', 'aria-label': label },
  }, [
    node('div', { classes: ['a9b8c7_title'] }, [node('span', { classes: ['a9b8c7_titleLabel'] })]),
    node('div', { classes: ['a9b8c7_titleRule'] }),
    node('dl', { classes: ['a9b8c7_details'], attrs: { 'data-session-stats-details': '' } }, [
      node('dt'),
      node('dd'),
    ]),
  ])

  // The settings shell is a modal dialog whose content box is called `_panel`.
  const settingsPanel = node('div', {
    classes: ['SettingsRoot_a1_panel'],
    attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'settings-title' },
  }, [
    node('nav', { classes: ['SettingsRoot_a1_nav'] }),
    node('div', { classes: ['SettingsRoot_a1_content'] }, [
      node('div', { classes: ['SettingsRoot_a1_header'] }),
      node('div', { classes: ['SettingsRoot_a1_options'] }),
    ]),
  ])

  return node('html', { classes: ['dsh-native-mobile-active'] }, [
    node('body', {}, [
      settingsPanel,
      statsPanel('Session statistics'),
      ...CONTEXT_USED_LABELS.map(label => meterPanel(label)),
    ]),
  ])
}

const document = buildDocument()
const nodes = everyNode(document)

describe('the context-meter rules reach every upstream locale', () => {
  const panelSelector = selectorFor(NATIVE_MOBILE_STYLES, '[class$="_bar"]) { width')
  const rowsSelector = selectorFor(NATIVE_MOBILE_STYLES, '[class$="_bar"]) [class*="_rows"]')
  const rowSelector = selectorFor(NATIVE_MOBILE_STYLES, '[class$="_bar"]) [class*="_rows"] > [class*="_row"]')
  const legendSelector = selectorFor(NATIVE_MOBILE_STYLES, '[class$="_bar"]) :is(dt,dd)')

  it('anchors the panel on its bar strip rather than on translated text', () => {
    expect(panelSelector).toBe('html.dsh-native-mobile-active [role="dialog"]:has(> [class$="_bar"])')
    // No locale text survives in these rules, so no locale can be missed.
    expect(NATIVE_MOBILE_STYLES).not.toContain('aria-label*="上下文"')
    expect(NATIVE_MOBILE_STYLES).not.toContain('aria-label*="of context used"')
    expect(NATIVE_MOBILE_STYLES).not.toContain('aria-label*="context"')
  })

  it.each(CONTEXT_USED_LABELS)('matches the panel labelled "%s"', label => {
    const panel = nodes.find(candidate => candidate.attrs['aria-label'] === label)
    expect(panel, `the fixture must carry the ${label} panel`).toBeDefined()
    expect(matchesSelector(panel as Node, panelSelector)).toBe(true)
  })

  it('reaches the legend rows of every locale', () => {
    for (const label of CONTEXT_USED_LABELS) {
      const panel = nodes.find(candidate => candidate.attrs['aria-label'] === label) as Node
      const rows = panel.children.find(child => child.classes.some(name => name.endsWith('_rows'))) as Node
      const row = rows.children[0] as Node
      expect(matchesSelector(rows, rowsSelector), label).toBe(true)
      expect(matchesSelector(row, rowSelector), label).toBe(true)
      expect(matchesSelector(row.children[0] as Node, legendSelector), label).toBe(true)
      expect(matchesSelector(row.children[1] as Node, legendSelector), label).toBe(true)
    }
  })

  it('leaves the session-statistics panel and the settings shell alone', () => {
    // Both are role="dialog" too; the statistics panel even shares the `_panel`
    // class suffix, so a bare `[role="dialog"][class*="_panel"]` would have
    // resized the wrong surface.
    const stats = nodes.find(candidate => candidate.attrs['aria-label'] === 'Session statistics') as Node
    const settings = nodes.find(candidate => candidate.classes.some(name => name === 'SettingsRoot_a1_panel')) as Node
    for (const foreign of [stats, settings]) {
      expect(matchesSelector(foreign, panelSelector), 'must not match a foreign dialog').toBe(false)
    }
  })
})

describe('the branch action and the model trigger key on their icon', () => {
  const source = readFileSync(new URL('../src/native-mobile.ts', import.meta.url), 'utf8')

  interface FakeButton {
    classList: readonly string[]
    parentElement: FakeButton | null
    querySelector(selector: string): object | null
    getAttribute(name: string): string | null
  }

  function fakeButton(
    classes: readonly string[],
    options: { parent?: FakeButton | null, icons?: readonly string[], label?: string } = {},
  ): FakeButton {
    const icons = options.icons ?? []
    const attributes: Record<string, string> = options.label === undefined ? {} : { 'aria-label': options.label }
    return {
      classList: classes,
      parentElement: options.parent ?? null,
      querySelector: selector => (icons.includes(selector) ? {} : null),
      getAttribute: name => attributes[name] ?? null,
    }
  }

  const BRANCH_ICON = 'svg[data-icon="dsw-icon-branch-outline-regular"]'
  const MODEL_ICON = 'svg[data-icon="dsw-icon-data-outline-regular"]'

  it('matches the branch button, whose label is translated in eight locales', () => {
    // MessageIconActions.tsx: copy and branch are sibling `_action` buttons in
    // one `_actions` row; only the branch one renders IconBranchOutlineRegular.
    const row = fakeButton(['MessageIconActions_x9_actions'])
    const branch = fakeButton(['MessageIconActions_x9_action'], { parent: row, icons: [BRANCH_ICON] })
    expect(isBranchActionButton(branch as unknown as Element)).toBe(true)
  })

  it('does not fire for the copy button beside it, nor for the same glyph elsewhere', () => {
    const row = fakeButton(['MessageIconActions_x9_actions'])
    const copy = fakeButton(['MessageIconActions_x9_action'], { parent: row })
    expect(isBranchActionButton(copy as unknown as Element)).toBe(false)

    // A workspace menu row uses the same glyph for "fork".
    const menuItem = fakeButton(['MenuSurface_x1_item'], { icons: [BRANCH_ICON] })
    expect(isBranchActionButton(menuItem as unknown as Element)).toBe(false)

    // The tool row's workflow glyph is not a message action either.
    const toolIconRow = fakeButton(['ToolRow_x1_icon'], { icons: [BRANCH_ICON] })
    expect(isBranchActionButton(toolIconRow as unknown as Element)).toBe(false)
    expect(isBranchActionButton(null)).toBe(false)
  })

  it('still finds both actions on a build that renders no glyph marker', () => {
    // 0.2.0-rc.2 ships no `data-icon` on the glyph at all, so the structural anchor cannot match and
    // the localized label is all that is left. Without this path those lanes lose the branch toast
    // and the composer model trigger entirely.
    const row = fakeButton(['MessageIconActions_x9_actions'])
    const branch = fakeButton(['MessageIconActions_x9_action'], { parent: row, label: '在新对话中分支' })
    expect(isBranchActionButton(branch as unknown as Element)).toBe(true)
    const english = fakeButton(['MessageIconActions_x9_action'], { parent: row, label: 'Branch into a new conversation' })
    expect(isBranchActionButton(english as unknown as Element)).toBe(true)
    // The copy button beside it carries no branch wording and must stay inert.
    const copy = fakeButton(['MessageIconActions_x9_action'], { parent: row, label: 'Copy' })
    expect(isBranchActionButton(copy as unknown as Element)).toBe(false)

    const controlRow = fakeButton(['InputBar_x1_standardControls'])
    const trigger = fakeButton(['ModelSelect_x4_trigger'], { parent: controlRow, label: '请选择模型' })
    const root = { querySelectorAll: () => [trigger] } as unknown as ParentNode
    expect(modelSelectionTrigger(root)).toBe(trigger)
    const labelled = fakeButton(['ModelSelect_x4_trigger'], { parent: controlRow, label: 'Select model, current X' })
    const labelledRoot = { querySelectorAll: () => [labelled] } as unknown as ParentNode
    expect(modelSelectionTrigger(labelledRoot)).toBe(labelled)
  })

  it('prefers the glyph marker over the label when both are present', () => {
    // The label path exists only for older builds; on current ones the glyph must decide, so a
    // mislabelled button cannot hijack it.
    const row = fakeButton(['MessageIconActions_x9_actions'])
    const glyphOnly = fakeButton(['MessageIconActions_x9_action'], { parent: row, icons: [BRANCH_ICON], label: 'Not a branch' })
    expect(isBranchActionButton(glyphOnly as unknown as Element)).toBe(true)

    const controlRow = fakeButton(['InputBar_x1_standardControls'])
    const byGlyph = fakeButton(['ModelSelect_x4_trigger'], { parent: controlRow, icons: [MODEL_ICON], label: 'unrelated' })
    const byLabel = fakeButton(['ModelSelect_x4_trigger'], { parent: controlRow, label: 'Select model' })
    const root = { querySelectorAll: () => [byLabel, byGlyph] } as unknown as ParentNode
    expect(modelSelectionTrigger(root)).toBe(byGlyph)
  })

  it('finds the model trigger whether or not a model is selected', () => {
    // ModelSelect.tsx renders IconDataOutlineRegular inside the trigger button
    // in both states; only the label differs (选择模型，当前 X vs 请选择模型),
    // and the lookup never reads that label.
    const row = fakeButton(['InputBar_x1_standardControls'])
    const unselected = fakeButton(['ModelSelect_x4_trigger'], { parent: row, icons: [MODEL_ICON] })
    const copy = fakeButton(['MessageIconActions_x9_action'], { parent: row })
    const root = { querySelectorAll: () => [copy, unselected] } as unknown as ParentNode
    expect(modelSelectionTrigger(root)).toBe(unselected)

    const empty = { querySelectorAll: () => [copy] } as unknown as ParentNode
    expect(modelSelectionTrigger(empty)).toBeUndefined()
  })

  it('retires the localized text matches, including the Italian that upstream never shipped', () => {
    // `Ramo`/`ramo` named nothing: upstream has no Italian locale. The Chinese
    // prefix missed the unselected state ("请选择模型" does not start with 选择).
    for (const retired of [
      'aria-label*="分支"',
      'aria-label*="Branch"',
      'aria-label*="Ramo"',
      'aria-label*="ramo"',
      'aria-label^="选择模型"',
      'aria-label^="Select model"',
      'aria-label^="Seleziona modello"',
    ]) {
      expect(source).not.toContain(retired)
    }
    expect(source).toContain(`'${BRANCH_ICON}'`)
    expect(source).toContain(`'${MODEL_ICON}'`)
  })
})
