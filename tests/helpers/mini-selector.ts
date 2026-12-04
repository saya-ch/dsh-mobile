/**
 * A tiny DOM stand-in and selector matcher for the suite that checks plugin
 * selectors against the structure upstream renders.
 *
 * These suites run in the plain node environment: a suite that needs a browser
 * binary fails every job that has not installed one. Only the syntax the
 * plugin's selectors use is supported — tag, `.class`, `[attr]`, and the
 * `=`, `*=`, `^=`, `$=` attribute operators, `:is(...)`, `:where(...)`,
 * `:has(...)` (including a relative `> ` start), and the descendant and child
 * combinators. An unsupported construct throws instead of passing silently.
 */
export interface Node {
  readonly tag: string
  readonly classes: readonly string[]
  readonly attrs: Readonly<Record<string, string>>
  parent: Node | null
  readonly children: Node[]
}

/**
 * Build one node.
 * @param tag - element name.
 * @param options - classes and attributes the element carries.
 * @param children - child nodes, whose `parent` links this node sets.
 * @returns the node.
 */
export function node(
  tag: string,
  options: { classes?: readonly string[], attrs?: Record<string, string> } = {},
  children: Node[] = [],
): Node {
  const self: Node = { tag, classes: options.classes ?? [], attrs: options.attrs ?? {}, parent: null, children }
  for (const child of children) child.parent = self
  return self
}

/**
 * Every node of a tree in document order.
 * @param root - tree root.
 * @returns the root and all descendants.
 */
export function everyNode(root: Node): Node[] {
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

function closingParen(text: string, openAt: number): number {
  let depth = 0
  for (let index = openAt; index < text.length; index += 1) {
    if (text[index] === '(') depth += 1
    else if (text[index] === ')') {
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
  const parsed = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*(?:([*^$]?=)\s*(.*?))?\s*$/u.exec(body)
  if (parsed === null) throw new Error(`unsupported attribute selector: [${body}]`)
  const name = parsed[1] as string
  const operator = parsed[2]
  const bare = (parsed[3] ?? '').replace(/^["']/u, '').replace(/["']$/u, '')
  // `class` is matched against the serialized class attribute, which is what a
  // browser compares: `[class$="_bar"]` means the last class ends with `_bar`.
  const value = name === 'class' ? target.classes.join(' ') : target.attrs[name]
  if (operator === undefined) return value !== undefined
  if (value === undefined) return false
  if (operator === '=') return value === bare
  if (operator === '*=') return value.includes(bare)
  if (operator === '^=') return value.startsWith(bare)
  return value.endsWith(bare)
}

function matchesCompound(target: Node, compound: string): boolean {
  const rest = compound.trim()
  if (rest === '' || rest === '*') return true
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
    if (character === ':') {
      const name = /^:([A-Za-z-]+)\(/u.exec(rest.slice(index))?.[1]
      if (name === undefined) throw new Error(`unsupported pseudo-class in: ${compound}`)
      const openAt = index + name.length + 1
      const closeAt = closingParen(rest, openAt)
      const inner = rest.slice(openAt + 1, closeAt)
      if (name === 'has') {
        if (!matchesHas(target, inner)) return false
      } else if (name === 'is' || name === 'where') {
        if (!splitArguments(inner).some(candidate => matchesCompound(target, candidate))) return false
      } else {
        throw new Error(`unsupported pseudo-class ":${name}(" in: ${compound}`)
      }
      index = closeAt + 1
      continue
    }
    throw new Error(`unsupported selector fragment "${rest.slice(index)}" in: ${compound}`)
  }
  return true
}

/** Matching downward from `start`, requiring the whole remaining compound chain. */
function matchesForward(start: Node, compounds: string[], combinators: (' ' | '>')[], index: number): boolean {
  if (!matchesCompound(start, compounds[index] as string)) return false
  if (index === compounds.length - 1) return true
  const relative = combinators[index]
  for (const child of start.children) {
    if (relative === '>') {
      if (matchesForward(child, compounds, combinators, index + 1)) return true
    } else if (matchesAnyDescendant(child, compounds, combinators, index + 1)) return true
  }
  return false
}

/** Matching downward from anywhere at or below `start`. */
function matchesAnyDescendant(start: Node, compounds: string[], combinators: (' ' | '>')[], index: number): boolean {
  if (matchesForward(start, compounds, combinators, index)) return true
  return start.children.some(child => matchesAnyDescendant(child, compounds, combinators, index))
}

/** `:has(<relative selector>)`, whose first compound may be introduced by `>`. */
function matchesHas(target: Node, inner: string): boolean {
  const trimmed = inner.trim()
  const childOnly = trimmed.startsWith('>')
  const { compounds, combinators } = parseSelector(childOnly ? trimmed.slice(1) : trimmed)
  return target.children.some(child => childOnly
    ? matchesForward(child, compounds, combinators, 0)
    : matchesAnyDescendant(child, compounds, combinators, 0))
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

/**
 * Whether one node matches one selector.
 * @param target - the node to test.
 * @param selector - a selector in the supported subset.
 * @returns whether the selector matches.
 */
export function matchesSelector(target: Node, selector: string): boolean {
  const { compounds, combinators } = parseSelector(selector)
  return matchesFrom(target, compounds, combinators, compounds.length - 1)
}

/**
 * The selector text of the rule whose line contains `anchor`.
 * @param styles - the stylesheet text.
 * @param anchor - a substring unique to the rule's selector line.
 * @returns the selector with its trailing comma and declaration block removed.
 */
export function selectorFor(styles: string, anchor: string): string {
  const at = styles.indexOf(anchor)
  if (at < 0) throw new Error(`anchor not found in the stylesheet: ${anchor}`)
  const lineStart = styles.lastIndexOf('\n', at) + 1
  const lineEnd = styles.indexOf('\n', at)
  let line = styles.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).trim()
  const braceAt = line.indexOf('{')
  if (braceAt !== -1) line = line.slice(0, braceAt)
  return line.replace(/,\s*$/u, '').trim()
}
