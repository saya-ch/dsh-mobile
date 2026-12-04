/**
 * Check the composer-pill selectors against the DOM upstream actually renders.
 *
 * The eleven rules in `src/native-mobile.ts` used to target the plural
 * `[data-composer-stats]`, which upstream never renders: each pill's anchor carries
 * `data-composer-stat` (singular) in `StatsPills.tsx:184/208`. Every rule matched nothing, so
 * the phone dock was left unstyled (#496, surfacing as #497).
 *
 * This walks a tree that mirrors upstream's shape and evaluates each selector extracted from
 * `NATIVE_MOBILE_STYLES`, so reverting the source to the plural makes it stop matching.
 *
 * It implements its own matching rather than launching a browser: these run in the plain node
 * environment, and a suite that needs a browser binary fails every job that has not installed
 * one. Only the syntax these selectors use is supported, deliberately — an unsupported
 * construct throws rather than passing silently.
 */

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

/** The document shell these selectors are written against, shaped like upstream. */
function buildDocument(): Node {
  const pill = (name: string): Node =>
    node('span', { classes: ['StatsPills_x1_anchor'], attrs: { 'data-composer-stat': name } }, [
      node('span', { classes: ['StatsPills_x1_pill'] }, [
        node('span', { classes: ['StatsPills_x1_label'] }),
      ]),
    ])

  const slot = node('div', { attrs: { 'data-slot': 'conversation.composer.dock' } }, [
    pill('activity'),
    pill('usage'),
    node('div', { classes: ['ComposerExtra_x1_root'] }, [
      node('span', { classes: ['ComposerExtra_x1_note'] }),
    ]),
  ])

  const ring = node('div', { classes: ['ContextMeter_x1_root'] }, [
    node('button', { classes: ['ContextMeter_x1_trigger'], attrs: { 'aria-haspopup': 'dialog' } }),
  ])

  const dock = node('div', { classes: ['Composer_x1_dock'] }, [slot, ring])
  const card = node('div', { attrs: { 'data-composer-card': '' } })
  return node('div', { attrs: { 'data-dsh-mobile-center': '' } }, [card, dock])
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

const hasClassFragment = (target: Node, fragment: string): boolean =>
  target.classes.some(name => name.includes(fragment))

const hasAttr = (target: Node, name: string): boolean => Object.hasOwn(target.attrs, name)

/**
 * Find where a parenthesised group ends, scanning backwards from a closing paren.
 *
 * Combinator scanning has to skip these so a `>` inside `:has(...)` is never mistaken for a
 * top-level combinator.
 */
function matchingParen(selector: string, closeAt: number): number {
  let depth = 0
  for (let index = closeAt; index >= 0; index -= 1) {
    if (selector[index] === ')') depth += 1
    else if (selector[index] === '(') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  throw new Error(`unbalanced parentheses in: ${selector}`)
}

/**
 * Split a selector at its last top-level combinator, ignoring anything parenthesised.
 *
 * `>` and `~` are looked for before whitespace because the sheet spaces them out (`... > *`);
 * taking the space first would leave a dangling `>` on the left and leave `>` to be parsed as
 * an element name.
 */
function splitOnCombinator(selector: string): { left: string, combinator: ' ' | '>' | '~', right: string } | null {
  const at = (index: number, combinator: ' ' | '>' | '~'): { left: string, combinator: ' ' | '>' | '~', right: string } | null => {
    const left = selector.slice(0, index).trim()
    const right = selector.slice(index + 1).trim()
    return left === '' || right === '' ? null : { left, combinator, right }
  }
  let index = selector.length - 1
  while (index >= 0) {
    const character = selector[index]
    if (character === ')' || character === ']') {
      index = character === ')' ? matchingParen(selector, index) - 1 : selector.lastIndexOf('[', index) - 1
      continue
    }
    if (character === '>' || character === '~') {
      const split = at(index, character)
      if (split !== null) return split
    }
    if (character === ' ') {
      // A space touching `>` or `~` is spacing around that combinator, not a combinator.
      let next = index + 1
      while (next < selector.length && selector[next] === ' ') next += 1
      let previous = index - 1
      while (previous >= 0 && selector[previous] === ' ') previous -= 1
      const neighbours = [next < selector.length ? selector[next] : '', previous >= 0 ? selector[previous] : '']
      if (!neighbours.some(neighbour => neighbour === '>' || neighbour === '~')) {
        const split = at(index, ' ')
        if (split !== null) return split
      }
    }
    index -= 1
  }
  return null
}

/** Trailing `:has(...)` / `:not(...)` groups, split off the compound they qualify. */
function peelPseudo(selector: string): { base: string, pseudos: { name: string, argument: string }[] } {
  let base = selector.trim()
  const pseudos: { name: string, argument: string }[] = []
  for (;;) {
    const match = /:(has|not)\((.+)\)$/u.exec(base)
    if (match === null) break
    pseudos.unshift({ name: match[1] as string, argument: match[2] as string })
    base = base.slice(0, match.index).trim()
  }
  return { base, pseudos }
}

function matchesCompound(target: Node, compound: string): boolean {
  const trimmed = compound.trim()
  if (trimmed === '' || trimmed === '*') return true
  const { base, pseudos } = peelPseudo(trimmed)
  if (base !== '' && base !== '*' && !matchesSimple(target, base)) return false
  for (const pseudo of pseudos) {
    const matchesArgument = pseudo.name === 'has'
      ? hasRelative(target, pseudo.argument)
      : everyNode(target).some(candidate => candidate !== target && matchesSelector(candidate, pseudo.argument))
    if (pseudo.name === 'has' ? !matchesArgument : matchesArgument) return false
  }
  return true
}

/**
 * Evaluate a `:has(...)` argument, which may be a relative selector.
 *
 * `:has(> X)` means the subject has a direct child matching X; a bare argument matches any
 * descendant. Supporting both is needed because the sheet uses the child form to identify the
 * context ring.
 */
function hasRelative(subject: Node, argument: string): boolean {
  const trimmed = argument.trim()
  if (trimmed.startsWith('>')) {
    const rest = trimmed.slice(1).trim()
    return subject.children.some(child => matchesSelector(child, rest))
  }
  if (trimmed.startsWith('+') || trimmed.startsWith('~')) {
    throw new Error(`unsupported relative selector in :has(${argument})`)
  }
  return everyNode(subject).some(candidate => candidate !== subject && matchesSelector(candidate, trimmed))
}

function matchesSimple(target: Node, simple: string): boolean {
  let rest = simple
  if (rest.startsWith('*')) rest = rest.slice(1)
  if (rest === '' || rest === ':scope') return true
  let index = 0
  while (index < rest.length) {
    const character = rest[index]
    if (character === '[') {
      const end = rest.indexOf(']', index)
      if (end === -1) throw new Error(`unterminated attribute selector: ${simple}`)
      if (!attributeMatches(target, rest.slice(index + 1, end))) return false
      index = end + 1
      continue
    }
    if (character === '.') {
      const name = /^\.([A-Za-z0-9_-]+)/u.exec(rest.slice(index))?.[1]
      if (name === undefined) throw new Error(`unsupported class selector: ${simple}`)
      if (!target.classes.includes(name)) return false
      index += name.length + 1
      continue
    }
    if (character === ':') throw new Error(`unsupported pseudo-class in: ${simple}`)
    const name = /^([A-Za-z][A-Za-z0-9-]*)/u.exec(rest.slice(index))?.[1]
    if (name === undefined) throw new Error(`unsupported selector fragment "${rest.slice(index)}" in: ${simple}`)
    if (target.tag.toLowerCase() !== name.toLowerCase()) return false
    index += name.length
  }
  return true
}

function attributeMatches(target: Node, body: string): boolean {
  const equalsAt = body.indexOf('=')
  if (equalsAt === -1) return hasAttr(target, body.trim())
  const name = body.slice(0, equalsAt).trim()
  const value = body.slice(equalsAt + 1).trim().replace(/^["']/u, '').replace(/["']$/u, '')
  // `[class*="_dock"]` matches a substring of the element's class list, not an attribute name.
  if (name.includes('*')) return target.classes.join(' ').includes(value)
  if (name.endsWith('*')) throw new Error(`unsupported attribute operator: [${body}]`)
  return target.attrs[name] === value
}

function matchesSelector(target: Node, selector: string): boolean {
  const trimmed = selector.trim()
  const split = splitOnCombinator(trimmed)
  if (split === null) return matchesCompound(target, trimmed)
  if (split.combinator === '>') {
    return target.parent !== null
      && matchesSelector(target.parent, split.left)
      && matchesCompound(target, split.right)
  }
  if (split.combinator === '~') {
    // General sibling; order matters, and upstream places the card before the dock.
    const parent = target.parent
    if (parent === null) return false
    if (!matchesCompound(target, split.right)) return false
    const index = parent.children.indexOf(target)
    return parent.children.slice(0, index).some(sibling => matchesSelector(sibling, split.left))
  }
  for (let ancestor = target.parent; ancestor !== null; ancestor = ancestor.parent) {
    if (matchesSelector(ancestor, split.left) && matchesCompound(target, split.right)) return true
  }
  return false
}

interface RuleSpec {
  readonly name: string
  /** Unique fragment identifying this rule's selector line in the source. */
  readonly anchor: string
  /** What the selector is meant to match. */
  readonly target: 'dock' | 'dockChild' | 'pill' | 'pillDescendant' | 'slotChild' | 'slotNonStat' | 'ringRoot'
}

const RULES: readonly RuleSpec[] = [
  { name: 'dock flex-wrap', anchor: '[class*="_dock"]:has([data-composer-stat]) { display:flex', target: 'dock' },
  { name: 'dock child margins', anchor: '[class*="_dock"]:has([data-composer-stat]) > *,', target: 'dockChild' },
  { name: 'slot child margins', anchor: '[class*="_dock"]:has([data-composer-stat]) [data-slot="conversation.composer.dock"] > * { margin-bottom:0', target: 'slotChild' },
  { name: 'non-stat entries full row', anchor: '[data-slot="conversation.composer.dock"] > :not([data-composer-stat]) { flex:0 1 100%', target: 'slotNonStat' },
  { name: 'pill order', anchor: '[class*="_dock"]:has([data-composer-stat]) [data-composer-stat] { order:-2', target: 'pill' },
  { name: 'context ring order', anchor: '[class*="_dock"]:has([data-composer-stat]) > [class*="_root"]:has(> [class*="_trigger"][aria-haspopup="dialog"]) { order:-1', target: 'ringRoot' },
  { name: 'pill anchor size', anchor: '[data-composer-card] ~ * [data-composer-stat] { box-sizing:border-box', target: 'pill' },
  { name: 'pill children shrink', anchor: '[data-composer-stat] > * { min-width:0', target: 'pillDescendant' },
  { name: 'pill label ellipsis', anchor: '[data-composer-stat] [class*="_pill"] { display:block', target: 'pillDescendant' },
  { name: 'disclosed pill wraps', anchor: '[data-composer-stat]:has(span[class*="_pill"]) { flex-wrap:wrap', target: 'pill' },
  { name: 'pill label wraps', anchor: '[data-composer-stat] span[class*="_pill"] { flex:0 1 auto', target: 'pillDescendant' },
]

/** The selector text of the rule whose declaration contains `anchor`. */
function extractSelector(anchor: string): string {
  const at = NATIVE_MOBILE_STYLES.indexOf(anchor)
  if (at < 0) throw new Error(`anchor not found in NATIVE_MOBILE_STYLES: ${anchor}`)
  const lineStart = NATIVE_MOBILE_STYLES.lastIndexOf('\n', at) + 1
  const lineEnd = NATIVE_MOBILE_STYLES.indexOf('\n', at)
  let line = NATIVE_MOBILE_STYLES.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).trim()
  const braceAt = line.indexOf('{')
  if (braceAt !== -1) line = line.slice(0, braceAt)
  return line.replace(/,\s*$/u, '').trim()
}

describe('composer statistic pill selectors match the upstream DOM', () => {
  const document = buildDocument()
  const nodes = everyNode(document)
  const dock = nodes.find(candidate => hasClassFragment(candidate, '_dock'))
  const slot = nodes.find(candidate => candidate.attrs['data-slot'] === 'conversation.composer.dock')
  const pill = nodes.find(candidate => hasAttr(candidate, 'data-composer-stat'))
  const ring = nodes.find(candidate => hasClassFragment(candidate, '_root')
    && candidate.children.some(child => hasClassFragment(child, '_trigger')))

  if (dock === undefined || slot === undefined || pill === undefined || ring === undefined) {
    throw new Error('the fixture does not contain the nodes these rules address')
  }
  // Captured by the closures below; TypeScript drops the narrowing across a closure boundary.
  const dockNode: Node = dock
  const slotNode: Node = slot
  const pillNode: Node = pill
  const ringNode: Node = ring

  const hits = (selector: string, target: RuleSpec['target']): boolean => {
    switch (target) {
      case 'dock':
        return matchesSelector(dockNode, selector)
      case 'dockChild':
        return dockNode.children.some(child => matchesSelector(child, selector))
      case 'slotChild':
        return slotNode.children.some(child => matchesSelector(child, selector))
      case 'slotNonStat':
        return slotNode.children
          .filter(child => !hasAttr(child, 'data-composer-stat'))
          .every(child => matchesSelector(child, selector))
      case 'pill':
        return matchesSelector(pillNode, selector)
      case 'pillDescendant':
        return everyNode(pillNode).some(child => child !== pillNode && matchesSelector(child, selector))
      case 'ringRoot':
        return matchesSelector(ringNode, selector)
      default:
        throw new Error(`unhandled target: ${String(target)}`)
    }
  }

  it('extracts every rule by its anchor', () => {
    for (const rule of RULES) expect(() => extractSelector(rule.anchor)).not.toThrow()
  })

  it('each extracted selector matches the node it is written for', () => {
    for (const rule of RULES) {
      const selector = extractSelector(rule.anchor)
      expect(hits(selector, rule.target), `${rule.name}: "${selector}" should match its ${rule.target}`).toBe(true)
    }
  })

  it('a container rule does not also match the pill itself', () => {
    for (const rule of RULES.filter(candidate => candidate.target === 'dock' || candidate.target === 'ringRoot')) {
      const selector = extractSelector(rule.anchor)
      expect(matchesSelector(pillNode, selector), `${rule.name} must not apply to the pill`).toBe(false)
    }
  })

  it('the plural attribute each rule used to carry matches nothing', () => {
    for (const rule of RULES) {
      const singular = extractSelector(rule.anchor)
      const plural = singular.replaceAll('[data-composer-stat]', '[data-composer-stats]')
      expect(plural).not.toBe(singular)
      expect(nodes.some(candidate => matchesSelector(candidate, plural)),
        `the retired selector "${plural}" must match nothing upstream`).toBe(false)
    }
  })

  it('the source block names only the singular attribute', () => {
    const start = NATIVE_MOBILE_STYLES.indexOf('Slot entries participate in this flex layout')
    expect(start).toBeGreaterThan(-1)
    const endMarker = '[data-composer-stat] span[class*="_pill"] {'
    const end = NATIVE_MOBILE_STYLES.indexOf(endMarker, start)
    expect(end).toBeGreaterThan(start)
    expect(NATIVE_MOBILE_STYLES.slice(start, end + endMarker.length)).not.toContain('data-composer-stats')
  })
})