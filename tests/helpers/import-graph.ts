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
 * binding positions alone. The name of an import stays a binding name for
 * that reason: `import default from './m.js'` is a syntax error, and the
 * compiler refuses it before any module is named.
 */
function isBindingName(token: Token | undefined): boolean {
  if (token === undefined) return false
  if (token.kind === SyntaxKind.Identifier) return true
  return token.kind >= SyntaxKind.FirstContextualKeyword && token.kind <= SyntaxKind.LastContextualKeyword
}

/**
 * Whether a token can name a module export.
 *
 * The name of an export is a `ModuleExportName`, and the grammar of a module
 * defines it as an `IdentifierName` or a string literal. An `IdentifierName`
 * covers the reserved words, so `export * as default from './m.js'` names the
 * export `default` and `export * as 'x-y' from './m.js'` names the export
 * `x-y`. The scanner reads every word as the keyword it is, so the reserved
 * words arrive as their own `SyntaxKind` instead of as an identifier.
 */
function isModuleExportName(token: Token | undefined): boolean {
  if (token === undefined) return false
  if (token.kind === SyntaxKind.Identifier) return true
  if (token.kind === SyntaxKind.StringLiteral) return true
  // The reserved words, the future reserved words and the contextual keywords
  // are the words that an export may name.
  if (token.kind >= SyntaxKind.FirstKeyword && token.kind <= SyntaxKind.LastKeyword) return true
  if (token.kind >= SyntaxKind.FirstFutureReservedWord && token.kind <= SyntaxKind.LastFutureReservedWord) return true
  return token.kind >= SyntaxKind.FirstContextualKeyword && token.kind <= SyntaxKind.LastContextualKeyword
}

/**
 * The namespace binding of a clause, from its `*` token.
 *
 * The name follows the `as` keyword. Without that keyword the clause is
 * `export * from './m.js'`, whose next token is the `from` keyword and not a
 * name. The name of an export is a `ModuleExportName` and may be a reserved
 * word or a string literal; the name of an import is a binding name, and the
 * reserved words stay reserved there.
 */
function readNamespaceBinding(tokens: readonly Token[], open: number, isExportName: boolean): number {
  let cursor = open + 1
  if (tokens[cursor]?.kind !== SyntaxKind.AsKeyword) return cursor
  cursor++
  if (isExportName ? isModuleExportName(tokens[cursor]) : isBindingName(tokens[cursor])) cursor++
  return cursor
}

/**
 * The index of the token after the named bindings of a clause, from its `{`
 * token.
 *
 * A named group loads the module of its clause, even when every binding of it
 * is erased at runtime: with the `verbatimModuleSyntax` of this repository
 * the compiler emits `import {} from './t.js'` for `import { type T } from
 * './t.js'`, and that still loads the module. The `type` modifier marks a
 * binding as a type, and the `as` of a rename is not a modifier: it separates
 * the name that is imported from the name that is bound, so the `type` of
 * `import { type as value } from './t.js'` is the name of an imported value.
 * Both forms load the module, so the helper does not tell them apart.
 *
 * A group without a closing brace names nothing and has no end.
 */
function readNamedBindingGroup(tokens: readonly Token[], open: number): number | undefined {
  const end = closingBrace(tokens, open)
  if (end === undefined) return undefined
  return end + 1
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
 * default binding, and the name of its namespace is an export name.
 */
function parseClause(tokens: readonly Token[], index: number, kind: 'import' | 'export'): Clause {
  let cursor = index
  // The `type` marker erases the clause as a whole: `import type { T } from
  // './t.js'` and `export type { T } from './t.js'` load nothing. The marker is
  // the name of a binding when the `from` keyword or a comma follows it:
  // `import type from './m.js'` imports the value `type`.
  if (tokens[cursor]?.kind === SyntaxKind.TypeKeyword) {
    const after = tokens[cursor + 1]
    if (after?.kind !== SyntaxKind.FromKeyword && after?.kind !== SyntaxKind.CommaToken) {
      return { next: cursor, typeOnly: true }
    }
  }
  // The default binding: `import value from './m.js'`.
  if (kind === 'import' && isBindingName(tokens[cursor])) cursor++
  // The comma of a default binding that another binding follows:
  // `import value, * as ns from './m.js'` and `import value, { a } from './m.js'`.
  if (tokens[cursor]?.kind === SyntaxKind.CommaToken) cursor++
  // The namespace binding: `import * as ns from './m.js'`.
  if (tokens[cursor]?.kind === SyntaxKind.AsteriskToken) {
    cursor = readNamespaceBinding(tokens, cursor, kind === 'export')
  } else if (tokens[cursor]?.kind === SyntaxKind.OpenBraceToken) {
    // The named bindings: `import { a } from './m.js'`.
    const group = readNamedBindingGroup(tokens, cursor)
    if (group !== undefined) cursor = group
  }
  return { next: cursor, typeOnly: false }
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
 * A clause that names only types is erased at runtime: `import type ... from`
 * and `export type ... from` load no module. A named group of type modifiers
 * loads its module all the same, because the compiler emits `import {} from
 * './t.js'` for `import { type T } from './t.js'`.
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
        // `import type('./m.js')` is a type expression and not the import of a
        // module. A clause that names only types is erased at runtime, and
        // `parseClause` reads that.
        if (tokens[index + 2]?.kind === SyntaxKind.OpenParenToken) continue
      }
      if (next.kind === SyntaxKind.StringLiteral) {
        // `import './side-effect.js'` loads the module without naming a binding.
        found.push(specifierOf(next))
        continue
      }
      // An import clause may name a default binding.
      const clause = parseClause(tokens, index + 1, 'import')
      if (clause.typeOnly) continue
      if (tokens[clause.next]?.kind !== SyntaxKind.FromKeyword) continue
      const specifier = tokens[clause.next + 1]
      if (isConstantSpecifier(specifier)) found.push(specifierOf(specifier!))
      continue
    }
    if (token.kind === SyntaxKind.ExportKeyword) {
      // An export clause has no default binding.
      const clause = parseClause(tokens, index + 1, 'export')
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
