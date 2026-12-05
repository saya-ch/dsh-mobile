import { describe, expect, it } from 'vitest'
import { parseJsonText, stripBom } from '../src/json-file.js'

/*
 * The mobile-access control state was reported twice as `Unexpected token '\uFEFF'` and once as "not
 * valid JSON" (#DSH-MOBILE-PLUGIN-E, #DSH-MOBILE-PLUGIN-F). Windows editors and PowerShell 5's
 * `Set-Content` prepend a BOM to a hand-edited file, so the state has to parse rather than be rejected.
 */
describe('JSON reads tolerate a byte-order mark', () => {
  it('parses an object that carries a BOM', () => {
    expect(parseJsonText('\uFEFF{"version":1,"enabled":true}')).toEqual({ version: 1, enabled: true })
  })

  it('parses the same object without one', () => {
    expect(parseJsonText('{"version":1,"enabled":true}')).toEqual({ version: 1, enabled: true })
  })

  it('strips only a single leading BOM, not one in the middle of a value', () => {
    expect(stripBom('\uFEFFa\uFEFFb')).toBe('a\uFEFFb')
    expect(parseJsonText('\uFEFF["a\uFEFFb"]')).toEqual(['a\uFEFFb'])
  })

  it('still rejects text that is genuinely not JSON', () => {
    // The point of stripping a BOM is to accept a hand-edited file, not to accept arbitrary input.
    expect(() => parseJsonText('\uFEFF{"version":}')).toThrow(SyntaxError)
    expect(() => parseJsonText('\uFEFF')).toThrow(SyntaxError)
    expect(() => parseJsonText('')).toThrow(SyntaxError)
  })

  it('leaves trailing whitespace and newlines alone', () => {
    expect(parseJsonText('\uFEFF{"a":1}\n')).toEqual({ a: 1 })
  })
})
