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
 *    ancestor can never match it; its `aria-label` is the localized
 *    `context.used` string, English `of context used` (lowercase), so the old
 *    `[aria-label*="Context"]` never matched either.
 * 3. The stock details column. Upstream renamed `_detailsCol` to `rightbarCol`
 *    in 0.1.5-rc.2 and moved the right-panel presentation into its occupant
 *    (ui-sidebar-right), so the plugin's takeover is removed rather than
 *    re-pointed.
 *
 * The test implements its own selector matching instead of launching a
 * browser: it runs in the plain node environment, and a suite that needs a
 * browser binary fails every job that has not installed one. Only the syntax
 * these selectors use is supported (tag, `.class`, `[attr]`, `[attr="v"]`,
 * `[attr*="v"]`, `:is(...)`, descendant and child combinators), deliberately:
 * an unsupported construct throws instead of passing silently.
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { NATIVE_MOBILE_STYLES } from '../src/native-mobile.js'

interface Node {
  readonly tag: string
  readonly classes: readonly string[]
  readonly attrs: Readonly<Record<string, string>>
  parent: Node | null
  readonly children: Node[]
}

const node = (
  tag: string,
  options: { classes?: readonly string[], attrs?: Record<string, string> } = {},
  children: Node[] = [],
): Node => {
  const self: Node = { tag, classes: options.classes ?? [], attrs: options.attrs ?? {}, parent: null, children }
  for (const child of children) child.parent = self
  return self
}

function everyNode(root: Node): Node[] {
  const out: Node[] = []
  const walk = (current: Node): void => {
    out.push(current)
    for (const child of current.children) walk(child)
  }
  walk(root)
  return out
}

/** Split a selector into compounds and the combinators between them. */
function parseSelector(selector: string): { compounds: string[], combinators: (' ' | '>')[] } {
  const tokens: string[] = []
  let depth = 0
  let current = ''
  for (const character of selector) {
    if (character === '[' || character === '(') depth += 1
    else if (character === ']' || character === ')') depth -= 1
    if (depth === 0 && character === '>') {
      if (current.trim() !== '') tokens.push(current.trim())
      current = ''
      tokens.push('>')
      continue
    }
    if (depth === 0 && /\s/u.test(character)) {
      if (current.trim() !== '') tokens.push(current.trim())
      current = ''
      continue
    }
    current += character
  }
  if (current.trim() !== '') tokens.push(current.trim())

  const compounds: string[] = []
  const combinators: (' ' | '>')[] = []
  for (const token of tokens) {
    if (token === '>') {
      if (compounds.length === 0) throw new Error(`leading combinator in: ${selector}`)
      combinators[compounds.length - 1] = '>'
      continue
    }
    if (compounds.length > 0 && combinators[compounds.length - 1] === undefined) {
      combinators[compounds.length - 1] = ' '
    }
    compounds.push(token)
  }
  if (combinators.length < compounds.length - 1) {
    throw new Error(`unparsed selector: ${selector}`)
  }
  return { compounds, combinators }
}

function matchingParen(text: string, closeAt: number): number {
  let depth = 0
  for (let index = closeAt; index >= 0; index -= 1) {
    if (text[index] === ')') depth += 1
    else if (text[index] === '(') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  throw new Error(`unbalanced parentheses: ${text}`)
}

/** Split `a,b` on top-level commas only. */
function splitArguments(argument: string): string[] {
  const parts: string[] = []
  let depth = 0
  let current = ''
  for (const character of argument) {
    if (character === '[' || character === '(') depth += 1
    else if (character === ']' || character === ')') depth -= 1
    if (character === ',' && depth === 0) {
      parts.push(current.trim())
      current = ''
      continue
    }
    current += character
  }
  if (current.trim() !== '') parts.push(current.trim())
  return parts
}

function attributeMatches(target: Node, body: string): boolean {
  const equalsAt = body.indexOf('=')
  if (equalsAt === -1) return Object.hasOwn(target.attrs, body.trim())
  const name = body.slice(0, equalsAt).trim()
  const value = body.slice(equalsAt + 1).trim().replace(/^["']/u, '').replace(/["']$/u, '')
  // `[class*="_x"]` matches a substring of the element's class list;
  // `[aria-label*="..."]` is a substring test on that attribute's value.
  if (name === 'class*') return target.classes.join(' ').includes(value)
  if (name.endsWith('*')) return (target.attrs[name.slice(0, -1)] ?? '').includes(value)
  return target.attrs[name] === value
}

function matchesCompound(target: Node, compound: string): boolean {
  let rest = compound.trim()
  if (rest === '' || rest === '*') return true
  if (rest.startsWith(':is(')) {
    const openAt = rest.indexOf('(')
    const closeAt = matchingParen(rest, rest.length - 1)
    if (closeAt !== rest.length - 1) throw new Error(`trailing text after :is() in: ${compound}`)
    const inner = rest.slice(openAt + 1, closeAt)
    return splitArguments(inner).some(candidate => matchesCompound(target, candidate))
  }
  let index = 0
  const tag = /^([A-Za-z][A-Za-z0-9-]*)/u.exec(rest)
  if (tag !== null) {
    if (target.tag.toLowerCase() !== (tag[1] as string).toLowerCase()) return false
    index = (tag[1] as string).length
  }
  while (index < rest.length) {
    const character = rest[index] as string
    if (character === '.') {
      const name = /^\.([A-Za-z0-9_-]+)/u.exec(rest.slice(index))?.[1]
      if (name === undefined) throw new Error(`unsupported class selector: ${compound}`)
      if (!target.classes.includes(name)) return false
      index += name.length + 1
      continue
    }
    if (character === '[') {
      const end = rest.indexOf(']', index)
      if (end === -1) throw new Error(`unterminated attribute selector: ${compound}`)
      if (!attributeMatches(target, rest.slice(index + 1, end))) return false
      index = end + 1
      continue
    }
    throw new Error(`unsupported selector fragment "${rest.slice(index)}" in: ${compound}`)
  }
  return true
}

function matchesFrom(target: Node, compounds: string[], combinators: (' ' | '>')[], index: number): boolean {
  if (!matchesCompound(target, compounds[index] as string)) return false
  if (index === 0) return true
  if (combinators[index - 1] === '>') {
    return target.parent !== null && matchesFrom(target.parent, compounds, combinators, index - 1)
  }
  for (let ancestor = target.parent; ancestor !== null; ancestor = ancestor.parent) {
    if (matchesFrom(ancestor, compounds, combinators, index - 1)) return true
  }
  return false
}

function matchesSelector(target: Node, selector: string): boolean {
  const { compounds, combinators } = parseSelector(selector)
  return matchesFrom(target, compounds, combinators, compounds.length - 1)
}

/** The selector text of the rule whose line contains `anchor`. */
function selectorFor(anchor: string): string {
  const at = NATIVE_MOBILE_STYLES.indexOf(anchor)
  if (at < 0) throw new Error(`anchor not found in NATIVE_MOBILE_STYLES: ${anchor}`)
  const lineStart = NATIVE_MOBILE_STYLES.lastIndexOf('\n', at) + 1
  const lineEnd = NATIVE_MOBILE_STYLES.indexOf('\n', at)
  let line = NATIVE_MOBILE_STYLES.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).trim()
  const braceAt = line.indexOf('{')
  if (braceAt !== -1) line = line.slice(0, braceAt)
  return line.replace(/,\s*$/u, '').trim()
}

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

  const meterRowTree = (): { rows: Node, row: Node } => {
    const row = node('div', { classes: ['ContextMeter_a1b2_row'] }, [
      node('dt'),
      node('dd'),
    ])
    const rows = node('dl', { classes: ['ContextMeter_a1b2_rows'] }, [row])
    return { rows, row }
  }
  const panel = (label: string): Node => node('div', {
    classes: ['ContextMeter_a1b2_panel'],
    attrs: { role: 'dialog', 'aria-label': label },
  }, [meterRowTree().rows])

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
    const selector = selectorFor('[class*="_railMark"] { transform')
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

  it('the context legend rules reach the portaled dialog by its real label', () => {
    const englishSelector = selectorFor('[aria-label*="of context used"] { width')
    const chineseSelector = selectorFor('[aria-label*="上下文"],')
    expect(englishSelector).toContain('html.dsh-native-mobile-active')
    expect(chineseSelector).toContain('html.dsh-native-mobile-active')
    expect(matchesSelector(englishPanel as Node, englishSelector)).toBe(true)
    expect(matchesSelector(chinesePanel as Node, chineseSelector)).toBe(true)

    const rowsSelector = selectorFor('[aria-label*="of context used"] [class*="_rows"]')
    expect(matchesSelector(rowsNode, rowsSelector)).toBe(true)

    const rowSelector = selectorFor('[aria-label*="of context used"] [class*="_rows"] > [class*="_row"]')
    expect(matchesSelector(rowNode, rowSelector)).toBe(true)
  })

  it('the retired context selectors match nothing: the center ancestor and the capital C', () => {
    for (const retired of [
      // The panel is portaled onto <body>, so it is never inside the center column.
      '[data-dsh-mobile-center] [role="dialog"][aria-label*="of context used"]',
      // And the English label is lowercase upstream.
      '[data-dsh-mobile-center] [role="dialog"][aria-label*="Context"]',
      'html.dsh-native-mobile-active [role="dialog"][aria-label*="Context"]',
    ]) {
      expect(nodes.some(candidate => matchesSelector(candidate, retired)),
        `the retired selector "${retired}" must match nothing upstream`).toBe(false)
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