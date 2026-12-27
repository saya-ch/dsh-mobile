/** Managed view of the iroh transport host sidecar.
 *
 * Explicit installation verifies and promotes a pinned sidecar release into
 * private storage. A verified independent companion copy can be reused without
 * downloading. Enabling the channel alone never downloads a component.
 */
import { parseJsonText } from './json-file.js'
import { createHash } from 'node:crypto'
import { chmod, lstat, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { downloadPinnedArtifact, COMPONENT_TOTAL_BUDGET_MS } from './component-download.js'
import { assertIrohParents, ensureIrohDirectory, removeIrohTree, renameIrohPath } from './iroh-files.js'
import { resolveIrohSidecarAt } from './iroh-manifest.js'
import { compareIrohVersions } from './iroh-relay-config.js'

/** How long the stream may deliver nothing before the attempt is abandoned. */
const IDLE_TIMEOUT_MS = 120_000
const STRICT_IROH_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u
export const IROH_VERSION = '0.1.0-alpha.3'
export const IROH_DOWNLOAD_PAGE = 'https://www.npmjs.com/package/dsh-mobile-iroh'
export const IROH_RELEASE_PAGE = 'https://github.com/saya-ch/dsh-mobile-iroh/releases'

/** A size- and content-pinned sidecar release asset with independent wire and installed-byte checks. */
export interface IrohArtifact {
  readonly version: string
  readonly platform: NodeJS.Platform
  readonly arch: string
  readonly downloadUrl: string
  readonly downloadBytes: number
  readonly downloadSha256: string
  readonly executableName: string
  readonly executableBytes: number
  readonly executableSha256: string
}

// Only independently verified official assets enter this source-owned catalog.
// The bytes are the companion 0.1.0-alpha.3 release payloads, served verbatim
// by the npm CDN; the SHA-256 pins make the mirror irrelevant to trust.
export const IROH_COMPONENT_RELEASES: Readonly<Record<string, IrohArtifact>> = Object.freeze({
  'linux-x64': Object.freeze({
    version: IROH_VERSION, platform: 'linux', arch: 'x64', executableName: 'dsh-mobile-iroh-host-linux-x64',
    downloadUrl: 'https://unpkg.com/dsh-mobile-iroh@0.1.0-alpha.3/native/dsh-mobile-iroh-host-linux-x64',
    downloadBytes: 24775016, executableBytes: 24775016,
    downloadSha256: '6eb8e39620d0186022477a41035d43593cb66620563357c3eaf4abd5e2c459a2',
    executableSha256: '6eb8e39620d0186022477a41035d43593cb66620563357c3eaf4abd5e2c459a2',
  }),
  'win32-x64': Object.freeze({
    version: IROH_VERSION, platform: 'win32', arch: 'x64', executableName: 'dsh-mobile-iroh-host-win32-x64.exe',
    downloadUrl: 'https://unpkg.com/dsh-mobile-iroh@0.1.0-alpha.3/native/dsh-mobile-iroh-host-win32-x64.exe',
    downloadBytes: 15151616, executableBytes: 15151616,
    downloadSha256: '86ce7750b8f7b952f2b2b7eecb7c613e9377a0e334da2df545ce9e0191df4a8b',
    executableSha256: '86ce7750b8f7b952f2b2b7eecb7c613e9377a0e334da2df545ce9e0191df4a8b',
  }),
  'darwin-x64': Object.freeze({
    version: IROH_VERSION, platform: 'darwin', arch: 'x64', executableName: 'dsh-mobile-iroh-host-darwin-x64',
    downloadUrl: 'https://unpkg.com/dsh-mobile-iroh@0.1.0-alpha.3/native/dsh-mobile-iroh-host-darwin-x64',
    downloadBytes: 18409320, executableBytes: 18409320,
    downloadSha256: 'f9b452f7a0e9d032ed7c8c847644a440428bc65bfa8c12aacb984eb333a84b58',
    executableSha256: 'f9b452f7a0e9d032ed7c8c847644a440428bc65bfa8c12aacb984eb333a84b58',
  }),
  'darwin-arm64': Object.freeze({
    version: IROH_VERSION, platform: 'darwin', arch: 'arm64', executableName: 'dsh-mobile-iroh-host-darwin-arm64',
    downloadUrl: 'https://unpkg.com/dsh-mobile-iroh@0.1.0-alpha.3/native/dsh-mobile-iroh-host-darwin-arm64',
    downloadBytes: 17959312, executableBytes: 17959312,
    downloadSha256: 'c6a27e55a82069917593b29c86518383e4dfd1a2dc8d3631c6b45af187d403a2',
    executableSha256: 'c6a27e55a82069917593b29c86518383e4dfd1a2dc8d3631c6b45af187d403a2',
  }),
})

/** Public, credential-free description of the iroh sidecar. */
export interface IrohComponentStatus {
  readonly supported: boolean
  readonly installed: boolean
  readonly version: string
  readonly targetVersion?: string
  readonly updateAvailable?: boolean
  readonly previousVersion?: string
  readonly downloadBytes: number
  readonly installedBytes: number
  readonly sourceUrl: string
  readonly releasePage: string
  readonly storagePath: string
  readonly errorCode?: string
}

/** What a caller may add to an install. */
export interface IrohInstallOptions {
  /** Aborting this stops the install, as closing the panel used to by accident. */
  readonly signal?: AbortSignal
  /** Reports bytes received so far, for a progress indicator. */
  readonly onProgress?: (received: number, total: number, attempt?: number) => void
}

export interface IrohComponentManagerOptions {
  readonly stateDirectory: string
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  /** Candidate companion package directories, in preference order. */
  readonly locateCompanionRoots?: () => readonly string[]
  /** Instance-local release metadata for tests or a verified immutable release. */
  readonly artifact?: IrohArtifact
  readonly fetchArtifact?: (
    url: string,
    signal: AbortSignal,
    onProgress?: (received: number, total: number, attempt?: number) => void,
  ) => Promise<Uint8Array>
  readonly resolveSidecar?: (companionRoot: string, platform: string, arch: string) => Promise<string>
}

type IrohInstallOrigin = 'state' | 'companion'

async function digest(file: string): Promise<string> {
  return createHash('sha256').update(await readFile(file)).digest('hex')
}

function digestBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export class IrohComponentManager {
  private readonly stateDirectory: string
  private readonly platform: NodeJS.Platform
  private readonly arch: string
  private readonly locateCompanionRoots: () => readonly string[]
  private readonly resolveSidecar: (companionRoot: string, platform: string, arch: string) => Promise<string>
  private readonly artifact: IrohArtifact | undefined
  private readonly fetchArtifact: (
    url: string,
    signal: AbortSignal,
    onProgress?: (received: number, total: number, attempt?: number) => void,
  ) => Promise<Uint8Array>
  private readonly componentRoot: string
  private readonly componentStorage: string
  private readonly executablePath: string
  private readonly stagingRoot: string
  private cached: IrohComponentStatus
  private cachedExecutable: string | undefined
  private origin: IrohInstallOrigin | undefined
  private queue: Promise<void> = Promise.resolve()

  constructor(options: IrohComponentManagerOptions) {
    if (typeof options.stateDirectory !== 'string' || options.stateDirectory === '' || !isAbsolute(options.stateDirectory)) {
      throw new Error('iroh component state directory invalid')
    }
    this.stateDirectory = resolve(options.stateDirectory)
    this.platform = options.platform ?? process.platform
    this.arch = options.arch ?? process.arch
    const artifact = options.artifact ?? IROH_COMPONENT_RELEASES[`${this.platform}-${this.arch}`]
    if (artifact !== undefined && (artifact.platform !== this.platform || artifact.arch !== this.arch
      || !/^https:\/\//u.test(artifact.downloadUrl) || !/^[a-f0-9]{64}$/u.test(artifact.downloadSha256)
      || !/^[a-f0-9]{64}$/u.test(artifact.executableSha256) || artifact.downloadBytes < 1 || artifact.executableBytes < 1
      || !/^[a-z0-9.-]+$/u.test(artifact.executableName))) throw new Error('iroh_artifact_invalid')
    this.artifact = artifact
    this.locateCompanionRoots = options.locateCompanionRoots ?? (() => [])
    this.resolveSidecar = options.resolveSidecar ?? resolveIrohSidecarAt
    this.fetchArtifact = options.fetchArtifact
      ?? ((url: string, signal: AbortSignal, onProgress?: (received: number, total: number) => void) =>
        downloadPinnedArtifact({
          url,
          signal,
          expectedBytes: artifact?.downloadBytes ?? 0,
          errorPrefix: 'iroh',
       idleTimeoutMs: IDLE_TIMEOUT_MS,
          redirectHosts: ['unpkg.com'],
          ...(onProgress === undefined ? {} : { onProgress }),
        }))
    this.componentRoot = join(this.stateDirectory, 'components', 'iroh')
    this.componentStorage = join(this.componentRoot, artifact?.version ?? IROH_VERSION)
    this.executablePath = join(this.componentStorage, artifact?.executableName ?? (this.platform === 'win32' ? 'dsh-mobile-iroh-host-win32-x64.exe' : 'dsh-mobile-iroh-host-linux-x64'))
    this.stagingRoot = join(this.stateDirectory, 'staging', 'iroh')
    this.cached = this.baseStatus()
  }

  /** Resolved, verified sidecar executable, or undefined when unavailable. */
  get executable(): string | undefined {
    return this.cachedExecutable
  }

  /** Cached component state; refresh with {@link initialize} or {@link install}. */
  status(): IrohComponentStatus {
    return this.cached
  }

  /** Verify the sidecar once at startup; safe to call before any status read. */
  async initialize(): Promise<void> {
    await this.enqueue(() => this.refresh())
  }

  /**
   * Confirm a usable sidecar without downloading anything.
   *
   * Enabling the channel calls this: starting must never trigger a download
   * on its own. Only the explicit install button below may fetch bytes.
   */
  async ensureAvailable(): Promise<IrohComponentStatus> {
    return this.enqueue(async () => {
      const current = await this.refresh()
      const supported = this.artifact !== undefined
      if (!supported) throw new Error('iroh_platform_unsupported')
      if (!current.installed) throw new Error('iroh_companion_missing')
      return current
    })
  }

  /**
   * Ensure a verified sidecar in the plugin private directory.
   *
   * Prefers an already installed companion copy (no network), otherwise
   * downloads the pinned release and verifies size and SHA-256 before
   * promoting it. A companion that exists but fails verification is reported
   * instead of being silently replaced by a download.
   */
  async install(options: IrohInstallOptions = {}): Promise<IrohComponentStatus> {
    return this.enqueue(async () => {
      const artifact = this.artifact
      if (artifact === undefined) throw new Error('iroh_platform_unsupported')
      const stateValid = await this.checkStateExecutable(artifact).catch(() => undefined)
      if (stateValid !== undefined) {
        this.publishInstalled(artifact, this.executablePath, stateValid, 'state')
        return this.cached
      }
      const companion = await this.findCompanionExecutable().catch(() => undefined)
      if (companion !== undefined) {
        if (companion.valid) {
          const companionBytes = await readFile(companion.executable)
          if (companionBytes.byteLength === artifact.executableBytes && digestBytes(companionBytes) === artifact.executableSha256) {
            await this.publishBytes(artifact, companionBytes)
            return this.cached
          }
          // A verified companion carrying another version must not block downloading the pinned artifact.
        } else {
          this.origin = undefined
          this.cachedExecutable = undefined
          this.cached = Object.freeze({ ...this.baseStatus(), installed: false, errorCode: 'irohSidecarInvalid' })
          throw new Error('iroh_sidecar_invalid')
        }
      }
      let bytes: Uint8Array
      try {
        bytes = await this.downloadArtifact(artifact, options)
      } catch (error) {
        // Transport faults (DNS, reset, proxy) carry no stable code of their
        // own; report them as a download failure instead of a generic 500 so
        // the panel can suggest a retry.
        if (error instanceof Error && error.message.startsWith('iroh_')) throw error
        throw new Error('iroh_download_failed', { cause: error })
      }
      await this.publishBytes(artifact, bytes)
      return this.cached
    })
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.queue.then(operation, operation)
    this.queue = task.then(() => undefined, () => undefined)
    return task
  }

  private baseStatus(previousVersion?: string): IrohComponentStatus {
    const supported = this.artifact !== undefined
    const targetVersion = this.artifact?.version ?? IROH_VERSION
    return Object.freeze({
      supported,
      installed: false,
      version: '',
      targetVersion,
      updateAvailable: supported && previousVersion !== undefined,
      ...(previousVersion === undefined ? {} : { previousVersion }),
      downloadBytes: this.artifact?.downloadBytes ?? 0,
      installedBytes: 0,
      sourceUrl: this.artifact?.downloadUrl ?? IROH_DOWNLOAD_PAGE,
      releasePage: IROH_RELEASE_PAGE,
      storagePath: this.stateDirectory,
      ...(supported ? {} : { errorCode: 'irohPlatformUnsupported' }),
    })
  }

  private publishInstalled(artifact: IrohArtifact, executable: string, version: string, origin: IrohInstallOrigin): void {
    const updateAvailable = STRICT_IROH_VERSION.test(version) && compareIrohVersions(version, artifact.version) < 0
    this.origin = origin
    this.cachedExecutable = executable
    this.cached = Object.freeze({
      supported: true,
      installed: true,
      version,
      targetVersion: artifact.version,
      updateAvailable,
      downloadBytes: artifact.downloadBytes,
      installedBytes: artifact.executableBytes,
      sourceUrl: artifact.downloadUrl,
      releasePage: IROH_RELEASE_PAGE,
      storagePath: executable,
    })
  }

  /** Detect the newest older sidecar directory kept in state storage without executing it. */
  private async findPreviousStateVersion(artifact: IrohArtifact): Promise<string | undefined> {
    try {
      await assertIrohParents(this.stateDirectory, this.componentRoot)
      const rootInfo = await lstat(this.componentRoot)
      if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return undefined
    } catch {
      return undefined
    }
    let entries: string[]
    try {
      entries = await readdir(this.componentRoot)
    } catch {
      return undefined
    }
    let newest: string | undefined
    for (const entry of entries) {
      if (entry === artifact.version || !STRICT_IROH_VERSION.test(entry)) continue
      if (compareIrohVersions(entry, artifact.version) >= 0) continue
      const versionDir = join(this.componentRoot, entry)
      const dirOk = await lstat(versionDir)
        .then(info => info.isDirectory() && !info.isSymbolicLink())
        .catch(() => false)
      if (!dirOk) continue
      const candidate = join(versionDir, artifact.executableName)
      const valid = await lstat(candidate)
        .then(info => info.isFile() && !info.isSymbolicLink() && info.size > 0
          && (this.platform === 'win32' || (info.mode & 0o111) !== 0))
        .catch(() => false)
      if (!valid) continue
      if (newest === undefined || compareIrohVersions(entry, newest) > 0) newest = entry
    }
    return newest
  }

  private async checkStateExecutable(artifact: IrohArtifact): Promise<string> {
    const entry = await lstat(this.executablePath)
    if (!entry.isFile() || entry.isSymbolicLink() || entry.size !== artifact.executableBytes) {
      throw new Error('iroh_sidecar_invalid')
    }
    // The companion lookup enforces this too: a byte-identical binary that
    // the OS refuses to execute must not read as installed.
    if (this.platform !== 'win32' && (entry.mode & 0o111) === 0) throw new Error('iroh_sidecar_invalid')
    if (await digest(this.executablePath) !== artifact.executableSha256) throw new Error('iroh_sidecar_invalid')
    return artifact.version
  }

  private async findCompanionExecutable(): Promise<{ executable: string; version: string; valid: boolean } | undefined> {
    for (const root of this.locateCompanionRoots()) {
      try {
        const executable = await this.resolveSidecar(root, this.platform, this.arch)
        const stat = await lstat(executable)
        let version = ''
        try {
          const pkg = parseJsonText(await readFile(join(root, 'package.json'), 'utf8')) as { name?: unknown; version?: unknown }
          if (pkg.name === 'dsh-mobile-iroh' && typeof pkg.version === 'string') version = pkg.version
        } catch { /* version stays empty */ }
        return { executable, version, valid: true }
      } catch (error) {
        if (error instanceof Error && error.message === 'iroh_native_platform_unsupported') continue
        if (error instanceof Error && (error.message === 'iroh_native_hash_mismatch' || error.message === 'iroh_native_file_changed'
          || error.message === 'iroh_native_file_invalid' || error.message === 'iroh_native_manifest_invalid'
          || error.message === 'iroh_native_not_executable')) {
          return { executable: '', version: '', valid: false }
        }
      }
    }
    return undefined
  }

  private async downloadArtifact(artifact: IrohArtifact, options: IrohInstallOptions = {}): Promise<Uint8Array> {
    const controller = new AbortController()
    const timeout = setTimeout(() => { controller.abort(new Error('iroh_download_timeout')) }, COMPONENT_TOTAL_BUDGET_MS)
    timeout.unref()
    let stoppedByCaller = false
    // A named handler: addEventListener returns void, so there is no handle to
    // keep and the removal below has to name it.
    const stop = (): void => {
      stoppedByCaller = true
      controller.abort()
    }
    options.signal?.addEventListener('abort', stop)
    // A signal aborted before this point never fires a listener added now.
    if (options.signal?.aborted === true) stop()
    try {
      const bytes = await this.fetchArtifact(artifact.downloadUrl, controller.signal, options.onProgress)
      if (bytes.byteLength !== artifact.downloadBytes) throw new Error('iroh_download_size_mismatch')
      if (digestBytes(bytes) !== artifact.downloadSha256) throw new Error('iroh_download_hash_mismatch')
      return bytes
    } catch (error) {
      // A caller that asked to stop should read as stopped, not as a timeout.
      if (stoppedByCaller) throw new Error('iroh_download_cancelled', { cause: error })
      throw error
    } finally {
      clearTimeout(timeout)
      options.signal?.removeEventListener('abort', stop)
    }
  }

  private async publishBytes(artifact: IrohArtifact, bytes: Uint8Array): Promise<void> {
    if (bytes.byteLength !== artifact.executableBytes || digestBytes(bytes) !== artifact.executableSha256) {
      throw new Error('iroh_download_hash_mismatch')
    }
    await ensureIrohDirectory(this.stateDirectory, this.stagingRoot)
    await ensureIrohDirectory(this.stateDirectory, this.componentRoot)
    const staging = await mkdtemp(join(this.stagingRoot, 'install-'))
    const staged = join(staging, artifact.executableName)
    const backup = join(this.componentRoot, `.previous-${Date.now().toString(36)}`)
    let movedPrevious = false
    let restoreFailed = false
    try {
      await writeFile(staged, bytes, { flag: 'wx', mode: 0o700 })
      await chmod(staged, 0o700)
      if (digestBytes(await readFile(staged)) !== artifact.executableSha256) throw new Error('iroh_download_hash_mismatch')
      await ensureIrohDirectory(this.stateDirectory, this.componentStorage)
      try {
        // Move the previous install aside only when one exists, then
        // recreate the storage directory: rename needs its parent present.
        await lstat(this.executablePath)
        await renameIrohPath(this.stateDirectory, this.componentStorage, backup)
        movedPrevious = true
        await ensureIrohDirectory(this.stateDirectory, this.componentStorage)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      try {
        // Antivirus scanners can briefly hold the staged executable on Windows;
        // renameIrohPath retries EPERM/EBUSY and re-checks parents on every attempt.
        await renameIrohPath(this.stateDirectory, staged, this.executablePath)
      } catch (error) {
        if (movedPrevious) {
          try {
            // `ensureIrohDirectory` recreated an empty storage directory above.
            // Windows cannot rename a directory over an existing one, so remove
            // it before restoring the previous version.
            await removeIrohTree(this.stateDirectory, this.componentStorage)
            await renameIrohPath(this.stateDirectory, backup, this.componentStorage)
            movedPrevious = false
          } catch (restoreError) {
            // Keep the backup for recovery: the cleanup below must not delete
            // the only copy of the previous install.
            restoreFailed = true
            const reason = restoreError instanceof Error ? restoreError.message : String(restoreError)
            process.emitWarning(`iroh previous component remains at ${backup}; automatic rollback failed: ${reason}`, {
              code: 'DSH_MOBILE_COMPONENT_CLEANUP_FAILED',
            })
          }
        }
        throw error
      }
      this.publishInstalled(artifact, this.executablePath, artifact.version, 'state')
      // Best-effort removal of superseded sibling version directories and
      // orphaned `.previous-*` backups from prior interrupted installs so
      // upgrades do not keep 15–25 MB per old release on disk. The current
      // attempt's `backup` is handled in `finally` below.
      try {
        const currentBackup = basename(backup)
        for (const entry of await readdir(this.componentRoot)) {
          if (entry === artifact.version || entry === currentBackup) continue
          try {
            await removeIrohTree(this.stateDirectory, join(this.componentRoot, entry))
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error)
            process.emitWarning(`iroh previous version directory remains at ${join(this.componentRoot, entry)}; cleanup failed: ${reason}`, {
              code: 'DSH_MOBILE_COMPONENT_CLEANUP_FAILED',
            })
          }
        }
      } catch { /* Listing failure cannot undo an already-verified promotion. */ }
    } finally {
      // Antivirus that blocks the staged binary can also hold its directory, so
      // removal can fail. Throwing from `finally` would replace a successful
      // install (or the original failure) with a bare EPERM; warn and leave the
      // leftover for a later purge instead.
      const leftovers = movedPrevious && !restoreFailed ? [staging, backup] : [staging]
      for (const path of leftovers) {
        try {
          await removeIrohTree(this.stateDirectory, path)
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          const label = path === staging ? 'staging directory' : 'previous component'
          process.emitWarning(`iroh ${label} remains at ${path}; cleanup failed: ${reason}`, {
            code: 'DSH_MOBILE_COMPONENT_CLEANUP_FAILED',
          })
        }
      }
    }
  }

  /** Remove the installed sidecar component from the plugin private directory. */
  async purge(): Promise<IrohComponentStatus> {
    return this.enqueue(async () => {
      const failures: unknown[] = []
      // Refuse a link-shaped component root before removing it, matching the
      // parent-link guard that previously protected `this.componentStorage`.
      try {
        await assertIrohParents(this.stateDirectory, this.componentStorage)
        await removeIrohTree(this.stateDirectory, this.componentRoot)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failures.push(error)
      }
      try {
        await removeIrohTree(this.stateDirectory, this.stagingRoot)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failures.push(error)
      }
      this.cachedExecutable = undefined
      this.origin = undefined
      this.cached = this.baseStatus()
      if (failures.length > 0) throw new AggregateError(failures, 'iroh_component_cleanup_failed')
      return this.cached
    })
  }

  private async refresh(): Promise<IrohComponentStatus> {
    if (this.artifact === undefined) {
      this.origin = undefined
      this.cachedExecutable = undefined
      this.cached = this.baseStatus()
      return this.cached
    }
    const stateVersion = await this.checkStateExecutable(this.artifact).catch(() => undefined)
    if (stateVersion !== undefined) {
      this.publishInstalled(this.artifact, this.executablePath, stateVersion, 'state')
      return this.cached
    }
    const companion = await this.findCompanionExecutable().catch(() => undefined)
    if (companion !== undefined && companion.valid) {
      this.publishInstalled(this.artifact, companion.executable, companion.version, 'companion')
      return this.cached
    }
    // A stale or tampered state copy (or companion) must not read as merely
    // absent: that sends the user to install over something already broken
    // without naming it.
    const stateExists = await lstat(this.executablePath)
      .then(entry => entry.isFile() && !entry.isSymbolicLink())
      .catch(() => false)
    const previousVersion = await this.findPreviousStateVersion(this.artifact)
    this.origin = undefined
    this.cachedExecutable = undefined
    this.cached = Object.freeze({
      ...this.baseStatus(previousVersion),
      installed: false,
      ...(stateExists || (companion !== undefined && !companion.valid) ? { errorCode: 'irohSidecarInvalid' } : {}),
    })
    return this.cached
  }
}
