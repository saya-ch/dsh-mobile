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
    expect(valueSpecifiers("import { type Helper } from './helper.js'")).toEqual([])
    expect(valueSpecifiers("const module = await import type('./helper.js')")).toEqual([])
  })

  it('counts an import that binds a value next to a type', () => {
    expect(valueSpecifiers("import { type Helper, helper } from './helper.js'")).toEqual(['./helper.js'])
    expect(valueSpecifiers("import helper, { type Helper } from './helper.js'")).toEqual(['./helper.js'])
    expect(valueSpecifiers("import './side-effect.js'")).toEqual(['./side-effect.js'])
  })

  it('counts the asset a URL of the module itself names', () => {
    expect(valueSpecifiers("const asset = new URL('./asset.js', import.meta.url)")).toEqual(['./asset.js'])
    expect(valueSpecifiers("const root = new URL('..', import.meta.url)")).toEqual([])
  })
})
