import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  FRP_COMPONENT_RELEASES,
  FrpComponentManager,
  archiveIsRefused,
  classifyArchiveFailure,
  isRefusal,
  selectFrpExecutableEntry,
} from '../src/frp-component.js'

const temporaryDirectories: string[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

describe('what a failed tar invocation means', () => {
  it.each(['1', '2'])('classifies exit %s as an archive problem', code => {
    // bsdtar exits 1, GNU tar exits 2. Accepting only one of them leaves the other platform unclassified,
    // which is exactly the gap an earlier version had.
    expect(classifyArchiveFailure(code, false)).toBe('frp_archive_unreadable')
    expect(classifyArchiveFailure(code, true)).toBe('frp_archive_blocked')
  })

  it.each(['0', '127', 'null', 'ENOENT', ''])('leaves exit %s alone', code => {
    // A spawn failure or a killed process is not the archive's fault; reporting it as a damaged download
    // would send the person to re-download something that is fine.
    expect(classifyArchiveFailure(code, false)).toBeUndefined()
    expect(classifyArchiveFailure(code, true)).toBeUndefined()
  })

  it('separates a refusal from unreadable content', () => {
    // The two lead to different advice: allow the component through the antivirus, or install it again.
    expect(classifyArchiveFailure('1', true)).toBe('frp_archive_blocked')
    expect(classifyArchiveFailure('1', false)).toBe('frp_archive_unreadable')
  })
})

describe('classifying an archive that something refuses to read', () => {
  /**
   * Windows Defender classifies the official FRP release as `PUA:Win32/FRProxy` and refuses every read of it.
   * The write succeeds, so the download looks fine, and `tar` then reports only `Failed to open` — which reads
   * like a corrupt archive. Telling "held back" apart from "unreadable content" is what turns that into a
   * message the person can act on.
   *
   * What these cover is the decision: which error codes count, and that a readable file is not reported as
   * refused. The end-to-end path — tar fails, probe says refused, error becomes `frp_archive_blocked` — cannot
   * be produced without a security product that actually blocks a file, and was confirmed by hand on a machine
   * where Defender does block this archive. Treating these as proof of that path would be the mistake the
   * repository's own guidance warns about.
   */
  it.each(['UNKNOWN', 'EBUSY'])('counts %s as a refusal on every platform', code => {
    // `UNKNOWN` is what Windows reports when Defender refuses a file; `EBUSY` is what it reports while the
    // scanner holds it. Both mean the same thing wherever this runs.
    expect(isRefusal(Object.assign(new Error(code), { code }))).toBe(true)
  })

  it.each(['EACCES', 'EPERM'])('counts %s as a refusal only on Windows', code => {
    // On POSIX these are ordinary permission errors on a file this process just wrote into its own staging
    // directory. Reporting one as an antivirus decision would send the person to change security software that
    // is not involved; on Windows the same codes come from the ACL such a product installs.
    expect(isRefusal(Object.assign(new Error(code), { code }))).toBe(process.platform === 'win32')
  })

  it.each(['ENOENT', 'EISDIR', 'EMFILE', 'ENOSPC'])('does not count %s as a refusal', code => {
    // A missing file or a full disk is not an antivirus decision; reporting it as one sends the person to add
    // an exclusion that cannot change anything.
    expect(isRefusal(Object.assign(new Error(code), { code }))).toBe(false)
  })

  it('does not count an error without a code as a refusal', () => {
    expect(isRefusal(new Error('something else'))).toBe(false)
    expect(isRefusal('not an error')).toBe(false)
  })

  it('reports a readable file as not refused', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-frp-open-'))
    temporaryDirectories.push(directory)
    const archive = join(directory, 'frp.zip')
    await writeFile(archive, 'PK\u0003\u0004 not really a zip, but four bytes can be read')

    await expect(archiveIsRefused(archive)).resolves.toBe(false)
  })

  it('reports a missing file as not refused', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-frp-missing-'))
    temporaryDirectories.push(directory)

    await expect(archiveIsRefused(join(directory, 'absent.zip'))).resolves.toBe(false)
  })
})

describe('managed FRP component', () => {
  it.each([
    { status: 404, headers: {}, code: 'frp_download_http_404' },
    { status: 200, headers: { 'content-length': '99' }, code: 'frp_download_size_mismatch' },
    { status: 302, headers: { location: 'https://untrusted.githubusercontent.com/frpc' }, code: 'frp_download_redirect_rejected' },
  ])('cancels rejected download bodies through install for $code', async ({ status, headers, code }) => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-frp-download-'))
    temporaryDirectories.push(directory)
    const manager = new FrpComponentManager({ stateDirectory: directory, platform: 'win32', arch: 'x64' })
    await manager.initialize()
    const cancel = vi.fn(async () => undefined)
    const body = new ReadableStream<Uint8Array>({ cancel })
    const fetch = vi.fn(async () => new Response(body, { status, headers }))
    vi.stubGlobal('fetch', fetch)
    await expect(manager.install()).rejects.toThrow(code)
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
    expect(fetch).toHaveBeenCalledWith(FRP_COMPONENT_RELEASES['win32-x64']!.downloadUrl, expect.objectContaining({ redirect: 'manual' }))
    expect(await readdir(join(directory, 'staging', 'frp'))).toEqual([])
    expect(manager.status().installed).toBe(false)
  })

  it('releases the download reader before enforcing the unchanged archive hash pin', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-frp-download-'))
    temporaryDirectories.push(directory)
    const extract = vi.fn(async () => undefined)
    const manager = new FrpComponentManager({ stateDirectory: directory, platform: 'win32', arch: 'x64', extractArtifact: extract })
    await manager.initialize()
    const artifact = FRP_COMPONENT_RELEASES['win32-x64']!
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new Uint8Array(artifact.downloadBytes))
      controller.close()
    } })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200, headers: { 'content-length': String(artifact.downloadBytes) } })))
    await expect(manager.install()).rejects.toThrow('frp_download_hash_mismatch')
    expect(body.locked).toBe(false)
    expect(extract).not.toHaveBeenCalled()
    expect(await readdir(join(directory, 'staging', 'frp'))).toEqual([])
  })

  it('releases a reader after a transfer fails before extraction', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-frp-download-'))
    temporaryDirectories.push(directory)
    const manager = new FrpComponentManager({ stateDirectory: directory, platform: 'win32', arch: 'x64' })
    await manager.initialize()
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error('fixture connection reset')) } })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200 })))
    await expect(manager.install()).rejects.toThrow('fixture connection reset')
    expect(body.locked).toBe(false)
    expect(await readdir(join(directory, 'staging', 'frp'))).toEqual([])
  })

  it('pins official artifacts for each supported desktop target', () => {
    expect(Object.keys(FRP_COMPONENT_RELEASES).sort()).toEqual([
      'darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64',
    ])
    for (const release of Object.values(FRP_COMPONENT_RELEASES)) {
      expect(release.downloadUrl).toMatch(/^https:\/\/github\.com\/fatedier\/frp\/releases\/download\/v0\.70\.1\//u)
      expect(release.downloadSha256).toMatch(/^[a-f0-9]{64}$/u)
      expect(release.downloadBytes).toBeGreaterThan(10_000_000)
    }
  })

  it('recognizes only the managed version and purges all owned files', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-frp-component-'))
    temporaryDirectories.push(directory)
    const manager = new FrpComponentManager({
      stateDirectory: directory,
      platform: 'win32',
      arch: 'x64',
      inspectExecutable: async () => '0.70.1',
    })
    await mkdir(dirname(manager.executable), { recursive: true })
    await writeFile(manager.executable, 'fake-frpc')
    await manager.initialize()
    expect(manager.status()).toMatchObject({ supported: true, installed: true, version: '0.70.1' })
    await manager.purge()
    expect(manager.status()).toMatchObject({ supported: true, installed: false, installedBytes: 0 })
  })

  it('serializes fresh observations with each other and removal without returning later mutable state', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-frp-refresh-'))
    temporaryDirectories.push(directory)
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const inspect = vi.fn(async () => {
      if (inspect.mock.calls.length === 1) { entered(); await blocked; throw new Error('frp_component_launch_failed') }
      return '0.70.1'
    })
    const manager = new FrpComponentManager({ stateDirectory: directory, platform: 'win32', arch: 'x64', inspectExecutable: inspect })
    await mkdir(dirname(manager.executable), { recursive: true })
    await writeFile(manager.executable, 'fake-frpc')
    const first = manager.refreshStatus()
    await started
    const second = manager.refreshStatus()
    const purge = manager.purge()
    expect(inspect).toHaveBeenCalledTimes(1)
    release()
    const failed = await first
    const recovered = await second
    await purge
    expect(failed).toMatchObject({ installed: false, errorCode: 'frp_component_launch_failed' })
    expect(Object.isFrozen(failed)).toBe(true)
    expect(recovered).toMatchObject({ installed: true })
    expect(recovered.errorCode).toBeUndefined()
    expect(manager.status()).toMatchObject({ installed: false })
    expect(inspect).toHaveBeenCalledTimes(2)
  })

  it('queues installation behind a fresh inspection of an already installed executable', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-frp-refresh-install-'))
    temporaryDirectories.push(directory)
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const fetchArtifact = vi.fn(async () => new Uint8Array())
    const manager = new FrpComponentManager({
      stateDirectory: directory, platform: 'win32', arch: 'x64', fetchArtifact,
      inspectExecutable: async () => { entered(); await blocked; return '0.70.1' },
    })
    await mkdir(dirname(manager.executable), { recursive: true })
    await writeFile(manager.executable, 'fake-frpc')
    const refresh = manager.refreshStatus()
    await started
    const install = manager.install()
    const rejected = expect(install).rejects.toThrow('frp_download_size_mismatch')
    expect(fetchArtifact).not.toHaveBeenCalled()
    release()
    expect(await refresh).toMatchObject({ installed: true })
    await rejected
    expect(fetchArtifact).toHaveBeenCalledTimes(1)
  })

  it('reports unsupported targets without downloading', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-frp-component-'))
    temporaryDirectories.push(directory)
    const manager = new FrpComponentManager({ stateDirectory: directory, platform: 'freebsd', arch: 'x64' })
    await manager.initialize()
    expect(manager.status()).toMatchObject({ supported: false, installed: false })
    await expect(manager.install()).rejects.toThrow('frp_component_unsupported')
  })

  it('accepts the official top-level directory while rejecting archive escapes', () => {
    expect(selectFrpExecutableEntry([
      'frp_0.70.1_windows_amd64/',
      'frp_0.70.1_windows_amd64/LICENSE',
      'frp_0.70.1_windows_amd64/frpc.exe',
    ], 'frpc.exe')).toBe('frp_0.70.1_windows_amd64/frpc.exe')
    expect(() => selectFrpExecutableEntry([
      'frp_0.70.1_windows_amd64/',
      '../frpc.exe',
    ], 'frpc.exe')).toThrow('frp_archive_path_invalid')
  })

  it.each([
    ['frp_component_launch_failed', 'frp_component_launch_failed'],
    ['frp_component_verify_failed', 'frp_component_verify_failed'],
    ['frp_component_version_mismatch', 'frp_component_invalid'],
  ])('keeps %s distinct from a damaged install', async (failure, expected) => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-frp-component-'))
    temporaryDirectories.push(directory)
    const manager = new FrpComponentManager({
      stateDirectory: directory, platform: 'win32', arch: 'x64',
      inspectExecutable: async () => { throw new Error(failure) },
    })
    await mkdir(dirname(manager.executable), { recursive: true })
    await writeFile(manager.executable, 'fake-frpc')
    await manager.initialize()
    expect(manager.status()).toMatchObject({ installed: false, errorCode: expected })
  })
})
