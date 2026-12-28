import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

// @ts-expect-error Bundled ESM provider ships without TypeScript declarations.
import { apply, inject, name } from '../packages/mobile-skill/index.mjs'

const SKILL_DIR = fileURLToPath(new URL('../packages/mobile-skill/', import.meta.url))
const ACCESS_MD_PATH = fileURLToPath(new URL('../packages/mobile-skill/access.md', import.meta.url))

describe('dsh-mobile bundled skill provider', () => {
  it('registers the provider and returns its disposer', async () => {
    expect(name).toBe('dsh-mobile-skill')
    expect(inject).toEqual(['skills'])

    const disposer = vi.fn()
    let registeredFactory: (() => unknown) | undefined
    const mockCtx = {
      skills: {
        registerProvider: vi.fn((factory: () => unknown) => {
          registeredFactory = factory
          return disposer
        }),
      },
    }

    const result = apply(mockCtx)
    expect(result).toBe(disposer)
    expect(mockCtx.skills.registerProvider).toHaveBeenCalledTimes(1)
    expect(typeof registeredFactory).toBe('function')

    const provider = registeredFactory?.() as {
      list: () => Promise<Array<Record<string, unknown>>>
      get: (candidate?: unknown, options?: { signal?: AbortSignal }) => Promise<Record<string, unknown>>
    }
    const candidates = await provider.list()
    expect(candidates).toHaveLength(1)

    const [candidate] = candidates
    expect(candidate).toBeDefined()
    expect(candidate!.name).toBe('dsh-mobile-access')
    expect(typeof candidate!.description).toBe('string')
    expect((candidate!.description as string).length).toBeLessThanOrEqual(500)
    expect(candidate!.path).toBe(ACCESS_MD_PATH)
    expect(candidate!.resourceBase).toEqual({
      kind: 'directory',
      path: SKILL_DIR,
    })

    const loaded = await provider.get(candidate)
    const diskContent = await readFile(ACCESS_MD_PATH, 'utf8')
    expect(loaded.content).toBe(diskContent)
    expect(loaded.path).toBe(ACCESS_MD_PATH)
    expect(loaded.resourceBase).toEqual({
      kind: 'directory',
      path: SKILL_DIR,
    })
  })

  it('rejects get() with AbortError when passed an aborted signal', async () => {
    let registeredFactory: (() => unknown) | undefined
    apply({
      skills: {
        registerProvider: (factory: () => unknown) => {
          registeredFactory = factory
          return () => {}
        },
      },
    })

    const provider = registeredFactory?.() as {
      list: () => Promise<Array<Record<string, unknown>>>
      get: (candidate?: unknown, options?: { signal?: AbortSignal }) => Promise<Record<string, unknown>>
    }
    const [candidate] = await provider.list()
    const controller = new AbortController()
    controller.abort()

    await expect(provider.get(candidate, { signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    })
  })
})
