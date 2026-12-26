import { describe, expect, it } from 'vitest'

const validator: {
  validateVersionList: (input: string) => { ok: true, versions: string[] } | { ok: false, message: string }
} = await import(new URL('../scripts/validate-dsh-version-list.mjs', import.meta.url).href)

describe('the DSH version list a dispatched sweep asks for', () => {
  it('accepts a list of version numbers', () => {
    expect(validator.validateVersionList('["0.3.0-rc.4"]')).toEqual({ ok: true, versions: ['0.3.0-rc.4'] })
    expect(validator.validateVersionList('["0.2.1-rc.5","0.3.0-rc.1"]')).toEqual({ ok: true, versions: ['0.2.1-rc.5', '0.3.0-rc.1'] })
    expect(validator.validateVersionList('["1.0.0"]')).toEqual({ ok: true, versions: ['1.0.0'] })
  })

  it('reads an empty request as a request for no list at all', () => {
    expect(validator.validateVersionList('')).toEqual({ ok: true, versions: [] })
  })

  it('refuses a request that is not a list of version numbers', () => {
    // The list becomes the matrix of the sweep and reaches the install
    // command, so a request that is not a list of version numbers is refused
    // instead of becoming a matrix.
    for (const request of ['0.3.0-rc.4', '["0.3.0-rc.4",]', '{"dsh":"0.3.0-rc.4"}', '[]', '["0.3.0-rc.4", 1]', '[""]']) {
      expect(validator.validateVersionList(request).ok, request).toBe(false)
    }
  })

  it('refuses a version that carries anything but a version number', () => {
    // A version that reaches a shell as anything but its own characters would
    // run what it carries, so the shape has to exclude it.
    for (const version of ['0.3.0-rc.4; rm -rf /', '0.3.0-rc.4 $(id)', '`id`', "0.3.0-rc.4'", '0.3.0-rc.4 && id', 'v0.3.0', '0.3', '0.3.0-rc.4\nid']) {
      const result = validator.validateVersionList(JSON.stringify([version]))
      expect(result.ok, version).toBe(false)
      // The message quotes the entry, so a version that carries a line break
      // cannot break the line of the log it is named in.
      if (!result.ok) expect(result.message, version).toContain(JSON.stringify(version))
    }
  })

  it('rejects duplicate jobs, oversized matrices and malformed tags', () => {
    for (const versions of [['1.0.0', '1.0.0'], ['1.0.0-RC', '1.0.0-rc'], ['1.0.0-...'], ['1.0.0-' + 'a'.repeat(256)], Array.from({ length: 257 }, (_, i) => `1.0.${i}`)]) {
      expect(validator.validateVersionList(JSON.stringify(versions)).ok).toBe(false)
    }
  })

  it('names the entry it refuses', () => {
    const result = validator.validateVersionList('["0.3.0-rc.4","0.3.0-rc.5; id"]')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('0.3.0-rc.5; id')
  })
})
