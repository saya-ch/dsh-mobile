import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CLOUDFLARED_COMPONENT_RELEASE, CloudflaredComponentManager } from '../src/cloudflared-component.js'
import { IrohComponentManager, type IrohArtifact } from '../src/iroh-component.js'

const cleanup = vi.hoisted(() => ({
  failStaging: false,
  failBackup: false,
  targets: [] as string[],
}))

vi.mock('../src/managed-files.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/managed-files.js')>()
  return {
    ...actual,
    removeManagedTree: async (root: string, target: string, prefix: string): Promise<void> => {
      cleanup.targets.push(target)
      const segments = target.split(/[\\/]/u)
      if (cleanup.failStaging && segments.includes('staging')) {
        throw Object.assign(new Error(`EPERM: operation not permitted, rmdir '${target}'`), { code: 'EPERM' })
      }
      if (cleanup.failBackup && basename(target).includes('.previous-')) {
        throw Object.assign(new Error(`EPERM: operation not permitted, rmdir '${target}'`), { code: 'EPERM' })
      }
      await actual.removeManagedTree(root, target, prefix)
    },
  }
})

const roots: string[] = []
const prefix = 'dsh-mobile-component-cleanup-test-'
const warnings: Array<{ message: string; options: unknown }> = []

beforeEach(() => {
  cleanup.failStaging = false
  cleanup.failBackup = false
  cleanup.targets.length = 0
  warnings.length = 0
  vi.spyOn(process, 'emitWarning').mockImplementation((warning: string | Error, ...rest: unknown[]) => {
    warnings.push({ message: warning instanceof Error ? warning.message : warning, options: rest[0] })
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  cleanup.failStaging = false
  cleanup.failBackup = false
  cleanup.targets.length = 0
  warnings.length = 0
  for (const root of roots.splice(0)) {
    if (resolve(root) === root && basename(root).startsWith(prefix) && resolve(root, '..') === resolve(tmpdir())) {
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } else throw new Error('Refusing to remove an unowned fixture')
  }
})

async function fixtureState(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

function irohFixture(): { artifact: IrohArtifact; bytes: Buffer } {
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

const cleanupCode = { code: 'DSH_MOBILE_COMPONENT_CLEANUP_FAILED' }

describe('component install cleanup failures', () => {
  it('keeps a successful iroh install when staging cleanup fails', async () => {
    const stateDirectory = await fixtureState()
    const { artifact, bytes } = irohFixture()
    const manager = new IrohComponentManager({
      stateDirectory,
      platform: 'win32',
      arch: 'x64',
      locateCompanionRoots: () => [],
      artifact,
      fetchArtifact: async () => bytes,
    })
    await manager.initialize()
    cleanup.failStaging = true

    const installed = await manager.install()

    expect(installed).toMatchObject({ installed: true, version: artifact.version })
    expect(manager.status().installed).toBe(true)
    expect(manager.executable).toBe(join(stateDirectory, 'components', 'iroh', artifact.version, artifact.executableName))
    expect(await readFile(manager.executable!, 'utf8')).toBe(bytes.toString('utf8'))
    const staging = cleanup.targets.find(target => target.split(/[\\/]/u).includes('staging'))
    expect(staging).toBeDefined()
    expect(warnings).toContainEqual({
      message: expect.stringContaining(`iroh staging directory remains at ${staging}`),
      options: cleanupCode,
    })
  })

  it('keeps a successful iroh upgrade when previous-copy cleanup fails', async () => {
    const stateDirectory = await fixtureState()
    const { artifact, bytes } = irohFixture()
    const manager = new IrohComponentManager({
      stateDirectory,
      platform: 'win32',
      arch: 'x64',
      locateCompanionRoots: () => [],
      artifact,
      fetchArtifact: async () => bytes,
    })
    await manager.initialize()
    await manager.install()
    // A same-length, wrong-content state copy forces the next install to replace it.
    await writeFile(manager.executable!, Buffer.alloc(bytes.length, 9))
    cleanup.failBackup = true

    const installed = await manager.install()

    expect(installed).toMatchObject({ installed: true, version: artifact.version })
    expect(await readFile(manager.executable!, 'utf8')).toBe(bytes.toString('utf8'))
    const backup = cleanup.targets.find(target => basename(target).includes('.previous-'))
    expect(backup).toBeDefined()
    expect(warnings).toContainEqual({
      message: expect.stringContaining(`iroh previous component remains at ${backup}`),
      options: cleanupCode,
    })
  })

  it('keeps the original cloudflared install error when staging cleanup also fails', async () => {
    const stateDirectory = await fixtureState()
    const manager = new CloudflaredComponentManager({
      stateDirectory,
      platform: 'win32',
      arch: 'x64',
      fetchArtifact: async () => new Uint8Array(16),
    })
    await manager.initialize()
    cleanup.failStaging = true

    const failure = await manager.install().catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toBe('cloudflared_download_size_mismatch')
    expect((failure as NodeJS.ErrnoException).code).toBeUndefined()
    expect(manager.status().installed).toBe(false)
    const staging = cleanup.targets.find(target => target.split(/[\\/]/u).includes('staging'))
    expect(staging).toBeDefined()
    expect(warnings).toContainEqual({
      message: expect.stringContaining(`cloudflared staging directory remains at ${staging}`),
      options: cleanupCode,
    })
  })

  it('keeps a successful cloudflared install when staging cleanup fails', async () => {
    const stateDirectory = await fixtureState()
    const bytes = Buffer.alloc(64, 5)
    const digest = createHash('sha256').update(bytes).digest('hex')
    const manager = new CloudflaredComponentManager({
      stateDirectory,
      platform: 'win32',
      arch: 'x64',
      fetchArtifact: async () => bytes,
    })
    // Swap only the pinned artifact metadata for a tiny fixture so the success
    // path runs without the real tens-of-megabytes download.
    Object.assign(manager, {
      release: {
        version: CLOUDFLARED_COMPONENT_RELEASE.version,
        platform: 'win32',
        arch: 'x64',
        downloadUrl: 'https://example.test/cloudflared-fixture.exe',
        downloadBytes: bytes.length,
        downloadSha256: digest,
        executableName: 'cloudflared.exe',
        executableBytes: bytes.length,
        executableSha256: digest,
      },
    })
    await manager.initialize()
    cleanup.failStaging = true

    const installed = await manager.install()

    expect(installed).toMatchObject({ installed: true, version: CLOUDFLARED_COMPONENT_RELEASE.version })
    expect(manager.status().installed).toBe(true)
    expect(await readFile(manager.executable)).toEqual(bytes)
    // A fresh inspection from disk agrees the promoted binary is installed.
    await manager.initialize()
    expect(manager.status()).toMatchObject({ installed: true })
    const staging = cleanup.targets.find(target => target.split(/[\\/]/u).includes('staging'))
    expect(staging).toBeDefined()
    expect(warnings).toContainEqual({
      message: expect.stringContaining(`cloudflared staging directory remains at ${staging}`),
      options: cleanupCode,
    })
  })
})
