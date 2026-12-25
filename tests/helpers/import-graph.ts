/**
 * The value imports of a source file.
 *
 * The extraction runs on the token stream of the TypeScript scanner instead of
 * on the raw text, so a comment that carries an import, a string that carries
 * a comment marker and a regular expression that carries a quote are read as
 * what they are: a comment, a string and a regular expression. A raw text scan
 * cannot tell them apart, and it mistakes the sample of a comment for code.
 */
import { createScanner, LanguageVariant, SyntaxKind } from 'typescript/unstable/ast'

/** A token of a source file. */
interface Token {
  readonly kind: SyntaxKind
  readonly text: string
  readonly value: string
}

/** The tokens of a source file, with the comments and the whitespace removed. */
function tokenize(source: string): Token[] {
  const scanner = createScanner(true, LanguageVariant.Standard, source)
  const tokens: Token[] = []
  // The brace depth of every open template substitution. A closing brace of a
  // substitution ends the substitution instead of the block around it, so the
  // template continues after it.
  const substitutions: number[] = []
  let previousEnd = -1
  for (;;) {
    let kind = scanner.scan()
    if (kind === SyntaxKind.EndOfFile) break
    if (kind === SyntaxKind.SlashToken && startsRegularExpression(tokens.at(-1))) kind = scanner.reScanSlashToken()
    if (substitutions.length > 0) {
      const depth = substitutions.at(-1)!
      if (kind === SyntaxKind.OpenBraceToken) substitutions[substitutions.length - 1] = depth + 1
      else if (kind === SyntaxKind.CloseBraceToken) {
        if (depth > 0) substitutions[substitutions.length - 1] = depth - 1
        else {
          kind = scanner.reScanTemplateToken(false)
          if (kind === SyntaxKind.TemplateTail) substitutions.pop()
        }
      }
    }
    // A text that is not a script, a document with an unterminated comment for
    // an example, can leave the scanner without a token to read. It stops
    // there instead of reading the same place for ever.
    if (scanner.getTokenEnd() <= previousEnd) break
    previousEnd = scanner.getTokenEnd()
    if (kind === SyntaxKind.TemplateHead) substitutions.push(0)
    tokens.push({ kind, text: scanner.getTokenText(), value: scanner.getTokenValue() })
  }
  return tokens
}

/**
 * Whether a slash opens a regular expression. The scanner cannot tell a
 * regular expression from a division on its own: the token before it decides.
 */
function startsRegularExpression(previous: Token | undefined): boolean {
  if (previous === undefined) return true
  switch (previous.kind) {
    case SyntaxKind.Identifier:
    case SyntaxKind.NumericLiteral:
    case SyntaxKind.BigIntLiteral:
    case SyntaxKind.StringLiteral:
    case SyntaxKind.NoSubstitutionTemplateLiteral:
    case SyntaxKind.TemplateHead:
    case SyntaxKind.TemplateMiddle:
    case SyntaxKind.TemplateTail:
    case SyntaxKind.RegularExpressionLiteral:
    case SyntaxKind.CloseParenToken:
    case SyntaxKind.CloseBracketToken:
    case SyntaxKind.CloseBraceToken:
    case SyntaxKind.PlusPlusToken:
    case SyntaxKind.MinusMinusToken:
    case SyntaxKind.ThisKeyword:
    case SyntaxKind.SuperKeyword:
    case SyntaxKind.TrueKeyword:
    case SyntaxKind.FalseKeyword:
    case SyntaxKind.NullKeyword:
      return false
    default:
      return true
  }
}

/** The index of the brace that closes the group at `open`, or undefined. */
function closingBrace(tokens: readonly Token[], open: number): number | undefined {
  let depth = 0
  for (let index = open; index < tokens.length; index++) {
    const kind = tokens[index]!.kind
    if (kind === SyntaxKind.OpenBraceToken) depth++
    else if (kind === SyntaxKind.CloseBraceToken) {
      depth--
      if (depth === 0) return index
    }
  }
  return undefined
}

/** The named bindings of an import clause, one entry per binding. */
function namedBindings(tokens: readonly Token[], from: number, to: number): Token[][] {
  const entries: Token[][] = []
  let entry: Token[] = []
  let depth = 0
  for (let index = from; index < to; index++) {
    const token = tokens[index]!
    if (token.kind === SyntaxKind.OpenBraceToken) depth++
    if (token.kind === SyntaxKind.CloseBraceToken) depth--
    if (token.kind === SyntaxKind.CommaToken && depth === 0) {
      entries.push(entry)
      entry = []
      continue
    }
    entry.push(token)
  }
  entries.push(entry)
  return entries.filter(binding => binding.length > 0)
}

/**
 * Whether a token can name a binding.
 *
 * The scanner reads every word as the keyword it is, so the default binding of
 * `import get from './get.js'` arrives as `SyntaxKind.GetKeyword` instead of
 * as an identifier. A binding name accepts every word that TypeScript reads
 * as a contextual keyword: `SyntaxKind` groups exactly those words between
 * `FirstContextualKeyword` and `LastContextualKeyword`, and they are the words
 * the grammar of a module lets a binding use. The reserved words and the
 * future reserved words stay reserved, and the relaxation applies to the
 * binding positions alone.
 */
function isBindingName(token: Token | undefined): boolean {
  if (token === undefined) return false
  if (token.kind === SyntaxKind.Identifier) return true
  return token.kind >= SyntaxKind.FirstContextualKeyword && token.kind <= SyntaxKind.LastContextualKeyword
}

/**
 * The namespace binding of a clause, from its `*` token.
 *
 * The name follows the `as` keyword. Without that keyword the clause is
 * `export * from './m.js'`, whose next token is the `from` keyword and not a
 * name.
 */
function readNamespaceBinding(tokens: readonly Token[], open: number): number {
  let cursor = open + 1
  if (tokens[cursor]?.kind !== SyntaxKind.AsKeyword) return cursor
  cursor++
  if (isBindingName(tokens[cursor])) cursor++
  return cursor
}

/** The named bindings of a clause, from its `{` token. */
interface NamedBindingGroup {
  /** The index of the token after the closing brace. */
  readonly next: number
  /** Whether the group names a binding. */
  readonly sawBinding: boolean
  /** Whether every binding of the group is erased at runtime. */
  readonly typeOnly: boolean
}

/**
 * The named bindings of a clause, from its `{` token.
 *
 * A binding is erased at runtime when a `type` marks it. The group is
 * type-only when every one of its bindings is erased. A group without a
 * closing brace names nothing and has no end.
 */
function readNamedBindingGroup(tokens: readonly Token[], open: number): NamedBindingGroup | undefined {
  const end = closingBrace(tokens, open)
  if (end === undefined) return undefined
  let sawBinding = false
  let typeOnly = true
  for (const binding of namedBindings(tokens, open + 1, end)) {
    sawBinding = true
    const isTypeOnly = binding[0]!.kind === SyntaxKind.TypeKeyword && binding.length > 1
    if (!isTypeOnly) typeOnly = false
  }
  return { next: end + 1, sawBinding, typeOnly }
}

/** The clause of an import or an export, with the kind of import it declares. */
interface Clause {
  /** The index of the token after the clause, the `from` keyword. */
  readonly next: number
  /** Whether the clause is erased at runtime. */
  readonly typeOnly: boolean
}

/**
 * The clause of an import or an export.
 *
 * An import clause may name a default binding; an export clause has no
 * default binding, so `allowDefaultBinding` is false for an export. That
 * keeps the `type` of `export type { T } from './t.js'` a marker of a
 * type-only export instead of the name of a binding.
 */
function parseClause(tokens: readonly Token[], index: number, allowDefaultBinding: boolean): Clause {
  let cursor = index
  let hasValueBinding = false
  let sawNamedBinding = false
  let namedBindingsAreTypeOnly = true

  // The default binding: `import value from './m.js'`.
  if (allowDefaultBinding && isBindingName(tokens[cursor])) {
    cursor++
    hasValueBinding = true
  }
  // The comma of a default binding that another binding follows:
  // `import value, * as ns from './m.js'` and `import value, { a } from './m.js'`.
  if (tokens[cursor]?.kind === SyntaxKind.CommaToken) {
    cursor++
    hasValueBinding = true
  }
  // The namespace binding: `import * as ns from './m.js'`.
  if (tokens[cursor]?.kind === SyntaxKind.AsteriskToken) {
    cursor = readNamespaceBinding(tokens, cursor)
    hasValueBinding = true
  } else if (tokens[cursor]?.kind === SyntaxKind.OpenBraceToken) {
    // The named bindings: `import { a } from './m.js'`.
    const group = readNamedBindingGroup(tokens, cursor)
    if (group !== undefined) {
      cursor = group.next
      sawNamedBinding = group.sawBinding
      namedBindingsAreTypeOnly = group.typeOnly
      // An empty group still loads the module: `import {} from './m.js'`.
      if (!group.sawBinding) hasValueBinding = true
    }
  }
  return { next: cursor, typeOnly: !hasValueBinding && sawNamedBinding && namedBindingsAreTypeOnly }
}

/** Whether a token names a module without a substitution in it. */
function isConstantSpecifier(token: Token | undefined): boolean {
  if (token === undefined) return false
  if (token.kind === SyntaxKind.StringLiteral) return true
  return token.kind === SyntaxKind.NoSubstitutionTemplateLiteral
}

/** The specifier a token names, without its quotes. */
function specifierOf(token: Token): string {
  if (token.kind === SyntaxKind.NoSubstitutionTemplateLiteral) return token.text.slice(1, -1)
  return token.value
}

/**
 * The specifiers a file loads as values.
 *
 * A type-only import is erased at runtime: `import type ... from`,
 * `export type ... from` and an import whose named bindings are all `type` do
 * not load the module.
 */
export function valueSpecifiers(source: string): string[] {
  const tokens = tokenize(source)
  const found: string[] = []
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    if (token.kind === SyntaxKind.ImportKeyword) {
      const next = tokens[index + 1]
      if (next === undefined) continue
      if (next.kind === SyntaxKind.DotToken) continue
      if (next.kind === SyntaxKind.OpenParenToken) {
        const specifier = tokens[index + 2]
        if (isConstantSpecifier(specifier)) found.push(specifierOf(specifier!))
        continue
      }
      if (next.kind === SyntaxKind.TypeKeyword) {
        const after = tokens[index + 2]
        if (after?.kind === SyntaxKind.OpenParenToken) continue
        if (after?.kind !== SyntaxKind.FromKeyword && after?.kind !== SyntaxKind.CommaToken) continue
      }
      if (next.kind === SyntaxKind.StringLiteral) {
        // `import './side-effect.js'` loads the module without naming a binding.
        found.push(specifierOf(next))
        continue
      }
      // An import clause may name a default binding.
      const clause = parseClause(tokens, index + 1, true)
      if (clause.typeOnly) continue
      if (tokens[clause.next]?.kind !== SyntaxKind.FromKeyword) continue
      const specifier = tokens[clause.next + 1]
      if (isConstantSpecifier(specifier)) found.push(specifierOf(specifier!))
      continue
    }
    if (token.kind === SyntaxKind.ExportKeyword) {
      // An export clause has no default binding.
      const clause = parseClause(tokens, index + 1, false)
      if (clause.typeOnly) continue
      if (tokens[clause.next]?.kind !== SyntaxKind.FromKeyword) continue
      const specifier = tokens[clause.next + 1]
      if (isConstantSpecifier(specifier)) found.push(specifierOf(specifier!))
      continue
    }
    if (token.text === 'require' && tokens[index + 1]?.kind === SyntaxKind.OpenParenToken) {
      const specifier = tokens[index + 2]
      if (isConstantSpecifier(specifier)) found.push(specifierOf(specifier!))
      continue
    }
    if (token.kind === SyntaxKind.NewKeyword && tokens[index + 1]?.kind === SyntaxKind.Identifier && tokens[index + 1]!.text === 'URL' && tokens[index + 2]?.kind === SyntaxKind.OpenParenToken) {
      const specifier = tokens[index + 3]
      if (!isConstantSpecifier(specifier)) continue
      if (tokens[index + 4]?.kind !== SyntaxKind.CommaToken) continue
      const meta = tokens.slice(index + 5, index + 10)
      if (meta[0]?.kind !== SyntaxKind.ImportKeyword || meta[1]?.kind !== SyntaxKind.DotToken) continue
      if (meta[2]?.text !== 'meta' || meta[3]?.kind !== SyntaxKind.DotToken || meta[4]?.text !== 'url') continue
      // `new URL('..', import.meta.url)` and `new URL('../', import.meta.url)`
      // name the repository root directory, not a file the script loads.
      if (!/(?:^|\/)\.{1,2}\/?$/u.test(specifierOf(specifier!))) found.push(specifierOf(specifier!))
    }
  }
  return [...new Set(found)]
}
