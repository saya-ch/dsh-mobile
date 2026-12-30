import { mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { writePrivateStateDurably } from '../src/durable-state.js'

const mocks = vi.hoisted(() => ({
  rename: vi.fn(),
  wait: vi.fn(),
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open), rename: mocks.rename }
})

vi.mock('node:timers/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:timers/promises')>()
  return { ...actual, setTimeout: mocks.wait }
})

const directories: string[] = []

beforeEach(() => {
  vi.mocked(open).mockReset()
  mocks.rename.mockReset()
  mocks.wait.mockReset().mockResolvedValue(undefined)
})

afterEach(async () => {
  vi.unstubAllGlobals()
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

function usePlatform(platform: NodeJS.Platform): void {
  vi.stubGlobal('process', { ...process, platform })
}

async function target(): Promise<{ directory: string; file: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-durable-retry-'))
  directories.push(directory)
  return { directory, file: join(directory, 'state.json') }
}

async function actualRename(source: string, destination: string): Promise<void> {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  await actual.rename(source, destination)
}

describe('opening the temporary private state file', () => {
  it('retries creation and reopening independently before publishing the new content', async () => {
    usePlatform('win32')
    const { directory, file } = await target()
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    const failures = { wx: ['EPERM', 'EBUSY'], 'r+': ['EBUSY', 'EPERM'] }
    vi.mocked(open).mockImplementation(async (path, flags, mode) => {
      if (path !== directory && (flags === 'wx' || flags === 'r+')) {
        const code = failures[flags].shift()
        if (code !== undefined) throw Object.assign(new Error(`open ${code}`), { code })
      }
      return actual.open(path, flags, mode)
    })
    mocks.rename.mockImplementation(actualRename)
    const restrict = vi.fn(async () => undefined)

    await writePrivateStateDurably(file, '{"new":true}\n', restrict)

    expect(mocks.wait.mock.calls.map(call => call[0])).toEqual([50, 100, 50, 100])
    expect(restrict).toHaveBeenCalledTimes(1)
    expect(mocks.rename).toHaveBeenCalledTimes(1)
    expect(await readFile(file, 'utf8')).toBe('{"new":true}\n')
    expect(await readdir(directory)).toEqual(['state.json'])
  })

  it.each(['win32', 'linux'] as const)('preserves the old file when open keeps failing on %s', async (platform) => {
    usePlatform(platform)
    const { directory, file } = await target()
    await writeFile(file, '{"old":true}\n')
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    for (const stage of ['wx', 'r+']) {
      const errors: Error[] = []
      mocks.wait.mockClear()
      vi.mocked(open).mockImplementation(async (path, flags, mode) => {
        if (flags !== stage) return actual.open(path, flags, mode)
        const failure = Object.assign(new Error(`open ${stage} ${errors.length}`), { code: 'EPERM' })
        errors.push(failure)
        throw failure
      })

      const rejection: unknown = await writePrivateStateDurably(file, '{"new":true}\n', async () => undefined)
        .then(() => undefined, (error: unknown) => error)

      expect(errors).toHaveLength(platform === 'win32' ? 8 : 1)
      expect(rejection).toBe(errors[0])
      expect(mocks.wait.mock.calls.map(call => call[0])).toEqual(platform === 'win32' ? [50, 100, 200, 400, 400, 400, 400] : [])
      expect(mocks.rename).not.toHaveBeenCalled()
      expect(await readFile(file, 'utf8')).toBe('{"old":true}\n')
      expect(await readdir(directory)).toEqual(['state.json'])
    }
  })

  it('does not replay a partial write or publish it after a Windows write failure', async () => {
    usePlatform('win32')
    const { directory, file } = await target()
    await writeFile(file, 'old')
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    const failure = Object.assign(new Error('partial write'), { code: 'EPERM' })
    const write = vi.fn()
    const close = vi.fn()
    vi.mocked(open).mockImplementationOnce(async (path, flags, mode) => {
      const handle = await actual.open(path, flags, mode)
      const originalClose = handle.close.bind(handle)
      handle.close = async () => { close(); await originalClose() }
      handle.writeFile = async () => {
        write()
        await handle.write('partial')
        throw failure
      }
      return handle
    })

    await expect(writePrivateStateDurably(file, 'new', async () => undefined)).rejects.toBe(failure)
    expect(write).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
    expect(mocks.wait).not.toHaveBeenCalled()
    expect(mocks.rename).not.toHaveBeenCalled()
    expect(await readFile(file, 'utf8')).toBe('old')
    expect(await readdir(directory)).toEqual(['state.json'])
  })

  it('leaves an existing temporary file intact when exclusive creation fails', async () => {
    usePlatform('win32')
    const { file } = await target()
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    let temporary = ''
    vi.mocked(open).mockImplementationOnce(async (path, flags, mode) => {
      temporary = String(path)
      await writeFile(path, 'another writer', { flag: 'wx' })
      return actual.open(path, flags, mode)
    })

    await expect(writePrivateStateDurably(file, '{"new":true}\n', async () => undefined)).rejects.toMatchObject({ code: 'EEXIST' })

    expect(mocks.wait).not.toHaveBeenCalled()
    expect(mocks.rename).not.toHaveBeenCalled()
    expect(open).toHaveBeenCalledWith(temporary, 'wx', 0o600)
    expect(await readFile(temporary, 'utf8')).toBe('another writer')
  })
})

describe('durable private state writes under Windows rename contention', () => {
  it('retries transient EPERM/EBUSY contention and then publishes the new content', async () => {
    usePlatform('win32')
    const { directory, file } = await target()
    await writeFile(file, '{"old":true}\n')
    const codes = ['EPERM', 'EBUSY'] as const
    let attempts = 0
    mocks.rename.mockImplementation(async (source: string, destination: string) => {
      const code = codes[attempts]
      attempts++
      if (code !== undefined) throw Object.assign(new Error(`rename ${code}`), { code })
      await actualRename(source, destination)
    })

    const result = await writePrivateStateDurably(file, '{"new":true}\n', async () => undefined)

    expect(typeof result.directorySynced).toBe('boolean')
    expect(mocks.rename).toHaveBeenCalledTimes(3)
    expect(mocks.wait.mock.calls.map(call => call[0])).toEqual([50, 100])
    expect(await readFile(file, 'utf8')).toBe('{"new":true}\n')
    expect(await readdir(directory)).toEqual(['state.json'])
  })

  it('does not retry EPERM on non-Windows platforms and leaves the old file in place', async () => {
    usePlatform('linux')
    const { directory, file } = await target()
    await writeFile(file, '{"old":true}\n')
    const failure = Object.assign(new Error('rename denied'), { code: 'EPERM' })
    mocks.rename.mockRejectedValue(failure)

    await expect(writePrivateStateDurably(file, '{"new":true}\n', async () => undefined)).rejects.toBe(failure)

    expect(mocks.rename).toHaveBeenCalledTimes(1)
    expect(mocks.wait).not.toHaveBeenCalled()
    expect(await readFile(file, 'utf8')).toBe('{"old":true}\n')
    expect(await readdir(directory)).toEqual(['state.json'])
  })

  it.each(['EACCES', 'EXDEV'] as const)('does not retry the non-transient Windows error %s', async (code) => {
    usePlatform('win32')
    const { directory, file } = await target()
    await writeFile(file, '{"old":true}\n')
    const failure = Object.assign(new Error(`rename ${code}`), { code })
    mocks.rename.mockRejectedValue(failure)

    await expect(writePrivateStateDurably(file, '{"new":true}\n', async () => undefined)).rejects.toBe(failure)

    expect(mocks.rename).toHaveBeenCalledTimes(1)
    expect(mocks.wait).not.toHaveBeenCalled()
    expect(await readFile(file, 'utf8')).toBe('{"old":true}\n')
    expect(await readdir(directory)).toEqual(['state.json'])
  })

  it('gives up after eight Windows attempts with the first error and removes the temporary file', async () => {
    usePlatform('win32')
    const { directory, file } = await target()
    await writeFile(file, '{"old":true}\n')
    const errors: Error[] = []
    mocks.rename.mockImplementation(async () => {
      const failure = Object.assign(new Error(`rename busy ${errors.length}`), { code: 'EBUSY' })
      errors.push(failure)
      throw failure
    })

    const rejection: unknown = await writePrivateStateDurably(file, '{"new":true}\n', async () => undefined)
      .then(() => undefined, (error: unknown) => error)

    expect(errors).toHaveLength(8)
    expect(rejection).toBe(errors[0])
    expect(mocks.rename).toHaveBeenCalledTimes(8)
    expect(mocks.wait.mock.calls.map(call => call[0])).toEqual([50, 100, 200, 400, 400, 400, 400])
    // The old file is untouched and the scratch file was cleaned up.
    expect(await readFile(file, 'utf8')).toBe('{"old":true}\n')
    expect(await readdir(directory)).toEqual(['state.json'])
  })
})
