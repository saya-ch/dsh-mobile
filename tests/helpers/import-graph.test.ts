import { describe, expect, it } from 'vitest'
import { valueSpecifiers } from './import-graph.js'

describe('the value imports of a source file', () => {
  it('counts the import of a module in code', () => {
    expect(valueSpecifiers("import { readFile } from '../src/read-file.js'")).toEqual(['../src/read-file.js'])
    expect(valueSpecifiers("export { helper } from '../src/helper.js'")).toEqual(['../src/helper.js'])
    expect(valueSpecifiers("export * from '../src/helper.js'")).toEqual(['../src/helper.js'])
  })

  it('ignores an import that a comment only mentions', () => {
    expect(valueSpecifiers("// import { server } from './server.js'\n")).toEqual([])
    expect(valueSpecifiers("/*\n * const server = require('./server')\n */\n")).toEqual([])
    expect(valueSpecifiers("/**\n * module.exports = require('./server')\n */\n")).toEqual([])
  })

  it('reads a comment marker inside a string as text', () => {
    expect(valueSpecifiers("const note = 'a // b'\nimport { helper } from './helper.js'")).toEqual(['./helper.js'])
    expect(valueSpecifiers('const note = "a // require(\'./server\')"\n')).toEqual([])
    expect(valueSpecifiers("const note = `a // b`\n")).toEqual([])
  })

  it('reads a template as one value instead of as code', () => {
    expect(valueSpecifiers("const fixture = `\n  import { helper } from './helper.js'\n`\n")).toEqual([])
    expect(valueSpecifiers("const fixture = `a ${'b'} c`\n")).toEqual([])
  })

  it('reads a regular expression as one value instead of as code', () => {
    expect(valueSpecifiers("const pattern = /['\"]/u\n")).toEqual([])
    expect(valueSpecifiers("const pattern = /require\\('\\.\\/server'\\)/u\n")).toEqual([])
    expect(valueSpecifiers("const ratio = total / count\n")).toEqual([])
  })

  it('counts the dynamic import of a module', () => {
    expect(valueSpecifiers("const module = await import('./helper.js')")).toEqual(['./helper.js'])
    expect(valueSpecifiers("const module = require('./helper.js')")).toEqual(['./helper.js'])
    expect(valueSpecifiers('const module = require("./helper.js")')).toEqual(['./helper.js'])
  })

  it('ignores a type-only import, which is erased at runtime', () => {
    expect(valueSpecifiers("import type { Helper } from './helper.js'")).toEqual([])
    expect(valueSpecifiers("export type { Helper } from './helper.js'")).toEqual([])
    expect(valueSpecifiers("const module = await import type('./helper.js')")).toEqual([])
  })

  it('counts the module of a named group of type modifiers, which the compiler keeps', () => {
    // The compiler emits `import {} from './helper.js'` for
    // `import { type Helper } from './helper.js'`, and that still loads the
    // module. The whole-clause form is erased instead. The two forms sit next
    // to each other, so a change of the criterion shows on one of them.
    expect(valueSpecifiers("import { type Helper } from './helper.js'")).toEqual(['./helper.js'])
    expect(valueSpecifiers("import type { Helper } from './helper.js'")).toEqual([])
    expect(valueSpecifiers("export { type Helper } from './helper.js'")).toEqual(['./helper.js'])
    expect(valueSpecifiers("export type { Helper } from './helper.js'")).toEqual([])
  })

  it('counts an import that binds a value next to a type', () => {
    expect(valueSpecifiers("import { type Helper, helper } from './helper.js'")).toEqual(['./helper.js'])
    expect(valueSpecifiers("import helper, { type Helper } from './helper.js'")).toEqual(['./helper.js'])
    expect(valueSpecifiers("import './side-effect.js'")).toEqual(['./side-effect.js'])
  })

  it('reads a binding of every shape', () => {
    expect(valueSpecifiers("import value from './m.js'")).toEqual(['./m.js'])
    expect(valueSpecifiers("import * as ns from './m.js'")).toEqual(['./m.js'])
    expect(valueSpecifiers("import { a } from './m.js'")).toEqual(['./m.js'])
    expect(valueSpecifiers("import value, * as ns from './m.js'")).toEqual(['./m.js'])
    expect(valueSpecifiers("import value, { a } from './m.js'")).toEqual(['./m.js'])
    expect(valueSpecifiers("export { a } from './m.js'")).toEqual(['./m.js'])
    expect(valueSpecifiers("export * from './m.js'")).toEqual(['./m.js'])
  })

  it('reads a context keyword as the name of a binding', () => {
    expect(valueSpecifiers("import get from './get.js'")).toEqual(['./get.js'])
    expect(valueSpecifiers("export * as get from './get.js'")).toEqual(['./get.js'])
  })

  it('reads the name of a namespace export, which may be a reserved word', () => {
    // The name of an export is a `ModuleExportName`: an `IdentifierName` or a
    // string literal. The reserved words belong to the `IdentifierName`.
    expect(valueSpecifiers("export * as default from './m.js'")).toEqual(['./m.js'])
    expect(valueSpecifiers("export * as if from './m.js'")).toEqual(['./m.js'])
    expect(valueSpecifiers("export * as 'x-y' from './m.js'")).toEqual(['./m.js'])
    expect(valueSpecifiers("export * as ns from './m.js'")).toEqual(['./m.js'])
  })

  it('keeps the reserved words reserved in the name of an import', () => {
    // The name of an import is a binding name, and `import default from
    // './m.js'` is a syntax error that the compiler refuses. The context
    // keyword of the import beside it is a binding name all the same.
    expect(valueSpecifiers("import default from './m.js'")).toEqual([])
    expect(valueSpecifiers("import get from './get.js'")).toEqual(['./get.js'])
  })

  it('counts the value that a rename binds', () => {
    // The `as` of a rename separates the name that is imported from the name
    // that is bound, so the `type` of `import { type as value }` is the name
    // of an imported value and not the marker of a type.
    expect(valueSpecifiers("import { type as value } from './m.js'")).toEqual(['./m.js'])
    expect(valueSpecifiers("export { type as value } from './m.js'")).toEqual(['./m.js'])
    expect(valueSpecifiers("import { type as value, other } from './m.js'")).toEqual(['./m.js'])
  })

  it('counts a value binding that a type-only one follows', () => {
    expect(valueSpecifiers("import { type T, a } from './m.js'")).toEqual(['./m.js'])
    expect(valueSpecifiers("export { type T, a } from './m.js'")).toEqual(['./m.js'])
    expect(valueSpecifiers("import value, { type T } from './m.js'")).toEqual(['./m.js'])
    expect(valueSpecifiers("import value, { type T, a } from './m.js'")).toEqual(['./m.js'])
  })

  it('counts the asset a URL of the module itself names', () => {
    expect(valueSpecifiers("const asset = new URL('./asset.js', import.meta.url)")).toEqual(['./asset.js'])
    expect(valueSpecifiers("const root = new URL('..', import.meta.url)")).toEqual([])
  })
})
