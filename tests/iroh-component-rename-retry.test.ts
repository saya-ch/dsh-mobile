import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IrohComponentManager, type IrohArtifact } from '../src/iroh-component.js'

const fault = vi.hoisted(() => ({
  destination: '',
  versionDirectory: '',
  /** -1 fails every attempt, 0 disables injection, positive counts the injected failures. */
  remaining: 0,
  code: 'EBUSY',
  errors: [] as Error[],
  restoreError: undefined as Error | undefined,
  delays: [] as number[],
}))

// ACL behavior has its own desktop coverage; these fixtures exercise only the
// rename retry and rollback branches with a Windows platform stub on every OS.
vi.mock('../src/private-file.js', () => ({ restrictPrivateFile: vi.fn(async () => {}) }))

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: async (source: string, destination: string): Promise<void> => {
      if (destination === fault.versionDirectory && basename(source).startsWith('install-') && fault.remaining !== 0) {
        if (fault.remaining > 0) fault.remaining -= 1
        const error = Object.assign(new Error('injected promotion contention'), { code: fault.code })
        fault.errors.push(error)
        throw error
      }
      if (destination === fault.versionDirectory && fault.restoreError !== undefined) {
        throw fault.restoreError
      }
      await actual.rename(source, destination)
    },
  }
})

const roots: string[] = []
const nativeTimeout = globalThis.setTimeout

beforeEach(() => {
  fault.destination = ''
  fault.versionDirectory = ''
  fault.remaining = 0
  fault.code = 'EBUSY'
  fault.errors = []
  fault.restoreError = undefined
  fault.delays = []
  vi.stubGlobal('process', { ...process, platform: 'win32' })
  // Virtualize only the short managed-rename backoff; never touch install deadlines.
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, delay?: number) => {
    if (delay !== undefined && delay <= 400) {
      fault.delays.push(delay)
      queueMicrotask(callback)
      return {} as NodeJS.Timeout
    }
    return nativeTimeout(callback, delay)
  }) as typeof setTimeout)
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  }
})

function fixtureArtifact(): { artifact: IrohArtifact; bytes: Buffer } {
  const bytes = Buffer.alloc(64, 3)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return {
    bytes,
    artifact: {
      version: '9.9.9-fixture',
      platform: 'win32',
      arch: 'x64',
      downloadUrl: 'https://example.test/iroh-host-fixture.exe',
      downloadBytes: bytes.length,
      downloadSha256: sha256,
      executableName: 'dsh-mobile-iroh-host-win32-x64.exe',
      executableBytes: bytes.length,
      executableSha256: sha256,
    },
  }
}

async function fixture(): Promise<IrohComponentManager> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-mobile-iroh-rename-test-'))
  roots.push(root)
  const { artifact, bytes } = fixtureArtifact()
  const versionDirectory = join(root, 'components', 'iroh', artifact.version)
  fault.destination = join(versionDirectory, artifact.executableName)
  fault.versionDirectory = versionDirectory
  return new IrohComponentManager({
    stateDirectory: root,
    platform: 'win32',
    arch: 'x64',
    artifact,
    locateCompanionRoots: () => [],
    fetchArtifact: async () => bytes,
  })
}

async function fixtureWithPreviousVersion(): Promise<IrohComponentManager> {
  const manager = await fixture()
  await mkdir(dirname(fault.destination), { recursive: true })
  await writeFile(fault.destination, 'previous executable')
  return manager
}

describe('iroh component promotion contention', () => {
  it.each(['EPERM', 'EBUSY'])('retries transient Windows %s on the version directory rename', async code => {
    const manager = await fixture()
    fault.code = code
    fault.remaining = 2
    const installed = await manager.install()
    expect(installed).toMatchObject({ installed: true, version: '9.9.9-fixture' })
    expect(fault.errors).toHaveLength(2)
    expect(fault.delays).toEqual([50, 100])
    expect(await readFile(manager.executable!)).toHaveLength(64)
  })

  it('throws the first contention error after exhausting Windows retries', async () => {
    const manager = await fixture()
    fault.code = 'EBUSY'
    fault.remaining = -1
    const failure = await manager.install().catch(error => error)
    expect(failure).toBe(fault.errors[0])
    expect(failure.code).toBe('EBUSY')
    expect(fault.errors).toHaveLength(8)
    expect(fault.delays).toEqual([50, 100, 200, 400, 400, 400, 400])
    expect(manager.status().installed).toBe(false)
  })

  it('restores the previous version directory after promotion retries are exhausted', async () => {
    const manager = await fixtureWithPreviousVersion()
    fault.remaining = -1
    const failure = await manager.install().catch(error => error)
    expect(failure).toBe(fault.errors[0])
    expect(fault.errors).toHaveLength(8)
    const componentRoot = dirname(dirname(fault.destination))
    expect(await readdir(componentRoot)).toEqual([basename(dirname(fault.destination))])
    expect(await readFile(fault.destination, 'utf8')).toBe('previous executable')
    expect(manager.status().installed).toBe(false)
  })

  it('keeps the backup when restoring the previous version also fails', async () => {
    const manager = await fixtureWithPreviousVersion()
    fault.remaining = -1
    fault.restoreError = Object.assign(new Error('injected restore failure'), { code: 'EACCES' })
    const failure = await manager.install().catch(error => error)
    expect(failure).toBeInstanceOf(AggregateError)
    expect(failure.errors[0]).toBe(fault.errors[0])
    expect(failure.errors[1]).toBe(fault.restoreError)
    const componentRoot = dirname(dirname(fault.destination))
    const entries = await readdir(componentRoot)
    expect(entries).toHaveLength(1)
    const backup = entries[0] ?? ''
    expect(backup).toMatch(/^\.9\.9\.9-fixture\.previous-[a-f0-9]{24}$/)
    expect(await readFile(join(componentRoot, backup, basename(fault.destination)), 'utf8')).toBe('previous executable')
    expect(manager.status().installed).toBe(false)
  })

  it('fails immediately on a non-contention rename error', async () => {
    const manager = await fixture()
    fault.code = 'EACCES'
    fault.remaining = -1
    const failure = await manager.install().catch(error => error)
    expect(failure.code).toBe('EACCES')
    expect(fault.errors).toHaveLength(1)
    expect(fault.delays).toEqual([])
  })

  it('does not retry contention outside Windows', async () => {
    vi.stubGlobal('process', { ...process, platform: 'linux' })
    const manager = await fixture()
    fault.remaining = 2
    const failure = await manager.install().catch(error => error)
    expect(failure.code).toBe('EBUSY')
    expect(fault.errors).toHaveLength(1)
    expect(fault.delays).toEqual([])
  })
})
