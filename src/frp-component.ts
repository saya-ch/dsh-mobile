import { createHash, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  stat,
  writeFile,
} from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { assertManagedParents, ensureManagedDirectory, removeManagedPaths, removeManagedTree, replaceManagedDirectory } from './managed-files.js'
import { downloadPinnedArtifact, COMPONENT_TOTAL_BUDGET_MS } from './component-download.js'
import { windowsSystemTool } from './windows-msi-extract.js'

const FRP_VERSION = '0.70.1'
/** How long the stream may deliver nothing before the attempt is abandoned. */
const IDLE_TIMEOUT_MS = 120_000
const MAX_ARCHIVE_ENTRIES = 128
const MAX_ARCHIVE_LIST_BYTES = 256 * 1024

interface FrpArtifact {
  readonly platform: NodeJS.Platform
  readonly arch: string
  readonly downloadUrl: string
  readonly downloadBytes: number
  readonly downloadSha256: string
  readonly archiveName: string
  readonly executableName: string
}

const releases = [
  {
    platform: 'win32', arch: 'x64', archiveName: 'frp.zip', executableName: 'frpc.exe',
    downloadBytes: 13_924_309,
    downloadSha256: '531f3cd3cc41c0b4f077b54fe6b7dd83c0ff727e7f0bf412a4c78fa279165de5',
    downloadUrl: `https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}/frp_${FRP_VERSION}_windows_amd64.zip`,
  },
  {
    platform: 'win32', arch: 'arm64', archiveName: 'frp.zip', executableName: 'frpc.exe',
    downloadBytes: 12_204_751,
    downloadSha256: '74d3acaf0f03ee190dd0462f9b49861dca50b0559c5488af4b36572fc951fcca',
    downloadUrl: `https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}/frp_${FRP_VERSION}_windows_arm64.zip`,
  },
  {
    platform: 'linux', arch: 'x64', archiveName: 'frp.tar.gz', executableName: 'frpc',
    downloadBytes: 13_924_042,
    downloadSha256: '333da23d1b9009d7c01638e9ba38cf4600f7d37d393f854e96ee1396adefa9a6',
    downloadUrl: `https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}/frp_${FRP_VERSION}_linux_amd64.tar.gz`,
  },
  {
    platform: 'linux', arch: 'arm64', archiveName: 'frp.tar.gz', executableName: 'frpc',
    downloadBytes: 12_371_290,
    downloadSha256: '3990f396a9a490ee7f0e5f355287750ed41520064ed999eab443b5e9a78d773d',
    downloadUrl: `https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}/frp_${FRP_VERSION}_linux_arm64.tar.gz`,
  },
  {
    platform: 'darwin', arch: 'x64', archiveName: 'frp.tar.gz', executableName: 'frpc',
    downloadBytes: 13_951_979,
    downloadSha256: 'cbf69cf26e5553e914e97d37f5d4367fa30f5f531d073a889465af4719281e25',
    downloadUrl: `https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}/frp_${FRP_VERSION}_darwin_amd64.tar.gz`,
  },
  {
    platform: 'darwin', arch: 'arm64', archiveName: 'frp.tar.gz', executableName: 'frpc',
    downloadBytes: 12_670_664,
    downloadSha256: 'cfa733b5a261c1647edee3c1fc4133d2542989b28f5602e81d47fc821d25c55f',
    downloadUrl: `https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}/frp_${FRP_VERSION}_darwin_arm64.tar.gz`,
  },
] as const satisfies readonly FrpArtifact[]

/** Pinned official FRP release metadata for supported desktop targets. */
export const FRP_COMPONENT_RELEASES: Readonly<Record<string, FrpArtifact>> = Object.freeze(Object.fromEntries(
  releases.map(release => [`${release.platform}-${release.arch}`, Object.freeze(release)]),
))

/** Public, credential-free description of the managed FRP client. */
export interface FrpComponentStatus {
  readonly supported: boolean
  readonly installed: boolean
  readonly version: string
  readonly downloadBytes: number
  readonly installedBytes: number
  readonly sourceUrl: string
  readonly releasePage: string
  readonly storagePath: string
  readonly errorCode?: string
}

/** What a caller may add to an install. */
export interface FrpInstallOptions {
  /** Aborting this stops the install, as closing the panel used to by accident. */
  readonly signal?: AbortSignal
  /** Reports bytes received so far, for a progress indicator. */
  readonly onProgress?: (received: number, total: number, attempt?: number) => void
}

interface FrpComponentManagerOptions {
  readonly stateDirectory: string
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly fetchArtifact?: (
    artifact: FrpArtifact,
    signal: AbortSignal,
    onProgress?: (received: number, total: number, attempt?: number) => void,
  ) => Promise<Uint8Array>
  readonly extractArtifact?: (archive: string, destination: string, executableName: string) => Promise<void>
  readonly inspectExecutable?: (executable: string) => Promise<string>
}

function inside(parent: string, child: string): boolean {
  const candidate = relative(parent, child)
  return candidate !== '' && !candidate.startsWith('..') && !isAbsolute(candidate)
}

async function regularFile(file: string): Promise<boolean> {
  try {
    const entry = await lstat(file)
    return entry.isFile() && !entry.isSymbolicLink()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function runCapture(file: string, args: readonly string[], timeoutMs = 120_000): Promise<string> {
  return new Promise<string>((resolveRun, reject) => {
    execFile(file, [...args], {
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: MAX_ARCHIVE_LIST_BYTES,
      encoding: 'utf8',
    }, (error, stdout) => {
      if (error === null) resolveRun(stdout)
      else reject(error)
    })
  })
}

function validatedArchiveEntry(rawEntry: string): readonly string[] {
  if (rawEntry.length === 0 || rawEntry.includes('\\') || rawEntry.includes('\u0000')
    || rawEntry.startsWith('/') || /^[a-zA-Z]:/u.test(rawEntry)) {
    throw new Error('frp_archive_path_invalid')
  }
  const segments = rawEntry.replace(/\/$/u, '').split('/')
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error('frp_archive_path_invalid')
  }
  return segments
}

/** Select exactly one nested frpc executable from a safe archive listing. */
export function selectFrpExecutableEntry(entries: readonly string[], executableName: string): string {
  if (entries.length === 0 || entries.length > MAX_ARCHIVE_ENTRIES) throw new Error('frp_archive_entries_invalid')
  let executableEntry: string | undefined
  for (const entry of entries) {
    const segments = validatedArchiveEntry(entry)
    if (segments.length >= 2 && segments.at(-1) === executableName) {
      if (executableEntry !== undefined) throw new Error('frp_archive_executable_ambiguous')
      executableEntry = entry.replace(/\/$/u, '')
    }
  }
  if (executableEntry === undefined) throw new Error('frp_archive_executable_missing')
  return executableEntry
}

/** Errors a security product or a permission layer produces when it refuses a file outright. */
export function isRefusal(error: unknown): boolean {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined
  // `UNKNOWN` is what Windows reports when Defender refuses a file, and `EBUSY` is what it reports when the
  // scanner is holding it — those mean the same thing on every platform this ships to.
  if (code === 'UNKNOWN' || code === 'EBUSY') return true
  // `EACCES`/`EPERM` are ordinary permission errors on POSIX: a file this process just wrote into its own
  // staging directory, unreadable because of an inherited ACL, is not an antivirus decision, and reporting it as
  // one sends the person to change security software that is not involved. On Windows the same codes come from
  // the ACL a security product installs, so there they do mean a refusal.
  return process.platform === 'win32' && (code === 'EACCES' || code === 'EPERM')
}

// bsdtar exits 1 for a rejected archive and GNU tar exits 2 on fatal errors.
const ARCHIVE_EXIT_CODES = new Set(['1', '2'])

/** A missing or interrupted tool gives no evidence about the archive. */
export function classifyArchiveFailure(exitCode: string, refused: boolean, stage: 'list' | 'extract' = 'list'): string | undefined {
  if (!ARCHIVE_EXIT_CODES.has(exitCode)) return undefined
  if (refused) return 'frp_archive_blocked'
  return stage === 'list' ? 'frp_archive_unreadable' : 'frp_archive_extract_failed'
}

/**
 * Whether something outside this process refuses to read the file.
 *
 * Proven by reading, not by opening: an antivirus that permits `CreateFile` and refuses `ReadFile` would pass
 * an open-only probe, and the person would be back to the opaque `tar.exe: Failed to open`. Four bytes are
 * enough to prove a read works; the archive is tens of megabytes, its header is not.
 *
 * Only refusal codes count. `ENOENT` and genuine I/O faults are not evidence of an antivirus decision, and
 * reporting them as one sends the person to add an exclusion that cannot change anything.
 */
export async function archiveIsRefused(file: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(file, 'r')
  } catch (error) {
    return isRefusal(error)
  }
  try {
    await handle.read(Buffer.alloc(4), 0, 4, 0)
    return false
  } catch (error) {
    return isRefusal(error)
  } finally {
    // Closing cannot decide the answer: a failed close says nothing about whether the read was refused. Left in
    // the same `try` it would report a successfully read file as unreadable.
    await handle.close().catch(() => undefined)
  }
}

/** Keep the process result for diagnostics without logging the command, private paths or stderr. */
function commandResult(error: unknown): string {
  if (error !== null && typeof error === 'object') {
    const code = 'code' in error ? error.code : undefined
    if (typeof code === 'number' && Number.isSafeInteger(code)) return String(code)
    if (typeof code === 'string' && /^(?:\d{1,10}|UNKNOWN|E[A-Z0-9_]{1,63})$/u.test(code)) return code
    if ('signal' in error && typeof error.signal === 'string' && /^SIG[A-Z0-9]{1,16}$/u.test(error.signal)) return error.signal
  }
  return 'unknown'
}

async function runFrpTar(archive: string, member?: { directory: string; entry: string }): Promise<string> {
  try {
    // A PATH-selected GNU tar on Windows can interpret the drive letter as a remote hostname.
    const tar = process.platform === 'win32' ? windowsSystemTool('tar.exe') : 'tar'
    return await runCapture(tar, member === undefined
      ? ['-tf', archive]
      : ['-xf', archive, '-C', member.directory, member.entry])
  } catch (error) {
    const stage = member === undefined ? 'list' : 'extract'
    const result = commandResult(error)
    const refused = ARCHIVE_EXIT_CODES.has(result) && await archiveIsRefused(archive)
    const code = classifyArchiveFailure(result, refused, stage) ?? 'frp_archive_tool_failed'
    // The component logger prints the direct cause first. Keep the classification visible there.
    throw new Error(code, { cause: new Error(`${code} (tar ${stage}, ${result})`) })
  }
}

async function defaultExtractArtifact(archive: string, destination: string, executableName: string): Promise<void> {
  const listing = await runFrpTar(archive)
  const entries = listing.split(/\r?\n/u).filter(entry => entry.length > 0)
  const executableEntry = selectFrpExecutableEntry(entries, executableName)
  const unpacked = join(destination, 'archive')
  await mkdir(unpacked, { recursive: true, mode: 0o700 })
  await runFrpTar(archive, { directory: unpacked, entry: executableEntry })
  const extracted = join(unpacked, ...validatedArchiveEntry(executableEntry))
  if (!await regularFile(extracted)) throw new Error('frp_archive_executable_invalid')
  await copyFile(extracted, join(destination, executableName))
}

async function defaultFetchArtifact(
  artifact: FrpArtifact,
  signal: AbortSignal,
  onProgress?: (received: number, total: number, attempt?: number) => void,
): Promise<Uint8Array> {
  return downloadPinnedArtifact({
    url: artifact.downloadUrl,
    expectedBytes: artifact.downloadBytes,
    errorPrefix: 'frp',
    idleTimeoutMs: IDLE_TIMEOUT_MS,
    signal,
    ...(onProgress === undefined ? {} : { onProgress }),
  })
}

async function defaultInspectExecutable(executable: string): Promise<string> {
  try {
    // Version inspection also runs in the desktop diagnostics request; execFile owns
    // the deadline and child termination, unlike a race that leaves frpc running.
    return (await runCapture(executable, ['--version'], 5_000)).trim()
  } catch (error) {
    const result = commandResult(error)
    const code = ['UNKNOWN', 'ENOENT', 'EACCES', 'EPERM', 'ENOEXEC'].includes(result)
      ? 'frp_component_launch_failed' : 'frp_component_verify_failed'
    throw new Error(code, { cause: new Error(`${code} (frpc version, ${result})`) })
  }
}

/** Owns the optional official frpc binary inside the DSH Mobile state directory. */
export class FrpComponentManager {
  readonly executable: string
  readonly componentRoot: string
  readonly componentStorage: string
  readonly logRoot: string
  private readonly stagingRoot: string
  private readonly stateDirectory: string
  private readonly artifact: FrpArtifact | undefined
  private readonly fetchArtifact: (
    artifact: FrpArtifact,
    signal: AbortSignal,
    onProgress?: (received: number, total: number, attempt?: number) => void,
  ) => Promise<Uint8Array>
  private readonly extractArtifact: (archive: string, destination: string, executableName: string) => Promise<void>
  private readonly inspectExecutable: (executable: string) => Promise<string>
  private installed = false
  private installedBytes = 0
  private errorCode: string | undefined
  private queue: Promise<void> = Promise.resolve()

  constructor(options: FrpComponentManagerOptions) {
    if (!isAbsolute(options.stateDirectory)) throw new Error('frp state directory must be absolute')
    const stateDirectory = resolve(options.stateDirectory)
    this.stateDirectory = stateDirectory
    const platform = options.platform ?? process.platform
    const arch = options.arch ?? process.arch
    this.artifact = FRP_COMPONENT_RELEASES[`${platform}-${arch}`]
    this.componentRoot = join(stateDirectory, 'components', 'frp')
    this.componentStorage = join(this.componentRoot, FRP_VERSION)
    this.executable = join(this.componentStorage, platform === 'win32' ? 'frpc.exe' : 'frpc')
    this.logRoot = join(stateDirectory, 'logs', 'frp')
    this.stagingRoot = join(stateDirectory, 'staging', 'frp')
    for (const child of [this.componentRoot, this.componentStorage, this.logRoot, this.stagingRoot]) {
      if (!inside(stateDirectory, child)) throw new Error('frp component path escaped its state directory')
    }
    this.fetchArtifact = options.fetchArtifact ?? defaultFetchArtifact
    this.extractArtifact = options.extractArtifact ?? defaultExtractArtifact
    this.inspectExecutable = options.inspectExecutable ?? defaultInspectExecutable
  }

  /** Inspect the managed executable without relying on global FRP installations. */
  async initialize(): Promise<void> {
    await this.refreshStatus()
  }

  /** Serialize fresh executable evidence with installation and removal, returning that observation. */
  refreshStatus(): Promise<FrpComponentStatus> {
    return this.enqueue(async () => {
      this.installed = false
      this.installedBytes = 0
      this.errorCode = undefined
      try {
        await assertManagedParents(this.stateDirectory, this.executable, 'frp')
        this.installed = await regularFile(this.executable)
        this.installedBytes = this.installed ? (await stat(this.executable)).size : 0
        if (this.installed) {
          const version = await this.inspectExecutable(this.executable)
          if (version !== FRP_VERSION) throw new Error('frp_component_version_mismatch')
        }
      } catch (error) {
        this.installed = false
        this.installedBytes = 0
        // Keep a launch or verification failure distinct: the files are intact, so reinstalling
        // is not the remedy for a blocked or unstartable executable.
        const code = error instanceof Error ? error.message : ''
        this.errorCode = code === 'frp_component_launch_failed' || code === 'frp_component_verify_failed'
          ? code : 'frp_component_invalid'
      }
    })
  }

  /** Return component metadata without exposing configuration or credentials. */
  status(): FrpComponentStatus {
    return Object.freeze({
      supported: this.artifact !== undefined,
      installed: this.installed,
      version: FRP_VERSION,
      downloadBytes: this.artifact?.downloadBytes ?? 0,
      installedBytes: this.installedBytes,
      sourceUrl: this.artifact?.downloadUrl ?? 'https://github.com/fatedier/frp/releases',
      releasePage: `https://github.com/fatedier/frp/releases/tag/v${FRP_VERSION}`,
      storagePath: this.componentRoot,
      ...(this.errorCode === undefined ? {} : { errorCode: this.errorCode }),
    })
  }

  /** Download, verify, and extract only frpc after explicit confirmation. */
  install(options: FrpInstallOptions = {}): Promise<FrpComponentStatus> {
    return this.enqueue(async () => {
      const artifact = this.artifact
      if (artifact === undefined) throw new Error('frp_component_unsupported')
      await assertManagedParents(this.stateDirectory, this.executable, 'frp')
      await ensureManagedDirectory(this.stateDirectory, this.stagingRoot, 'frp')
      const staging = await mkdtemp(join(this.stagingRoot, 'install-'))
      try {
        const controller = new AbortController()
        const timeout = setTimeout(() => { controller.abort() }, COMPONENT_TOTAL_BUDGET_MS)
        timeout.unref()
        let stoppedByCaller = false
        // A named handler: addEventListener returns void, so there is no handle
        // to keep and the removal below has to name it.
        const stop = (): void => {
          stoppedByCaller = true
          controller.abort()
        }
        options.signal?.addEventListener('abort', stop)
        // A signal aborted before this point never fires a listener added now.
        if (options.signal?.aborted === true) stop()
        let bytes: Uint8Array
        try {
          bytes = await this.fetchArtifact(artifact, controller.signal, options.onProgress)
        } catch (error) {
          // Three outcomes, three codes, as in the other managers: a caller that
          // asked to stop, a transfer that hit its own deadline, and a network
          // failure that is neither.
          if (stoppedByCaller) throw new Error('frp_download_cancelled', { cause: error })
          if (controller.signal.aborted) throw new Error('frp_download_timeout', { cause: error })
          throw error
        } finally {
          clearTimeout(timeout)
          options.signal?.removeEventListener('abort', stop)
        }
        if (bytes.byteLength !== artifact.downloadBytes) throw new Error('frp_download_size_mismatch')
        if (sha256(bytes) !== artifact.downloadSha256) throw new Error('frp_download_hash_mismatch')
        const archive = join(staging, artifact.archiveName)
        await writeFile(archive, bytes, { flag: 'wx', mode: 0o600 })
        await this.extractArtifact(archive, staging, artifact.executableName)
        const extracted = join(staging, artifact.executableName)
        if (!await regularFile(extracted)) throw new Error('frp_executable_missing')
        await chmod(extracted, 0o700)
        const version = await this.inspectExecutable(extracted)
        if (version !== FRP_VERSION) throw new Error('frp_component_version_mismatch')
        const candidate = join(this.componentRoot, `.install-${randomBytes(12).toString('hex')}`)
        await ensureManagedDirectory(this.stateDirectory, candidate, 'frp')
        try {
          const candidateExecutable = join(candidate, artifact.executableName)
          await copyFile(extracted, candidateExecutable)
          await chmod(candidateExecutable, 0o700)
          await replaceManagedDirectory(this.stateDirectory, this.componentStorage, candidate, 'frp')
        } catch (error) {
          try { await removeManagedTree(this.stateDirectory, candidate, 'frp') } catch (_cleanupError) {
            process.emitWarning('FRP candidate cleanup failed', { code: 'DSH_MOBILE_COMPONENT_CLEANUP_FAILED' })
          }
          throw error
        }
        this.installed = true
        this.installedBytes = (await stat(this.executable)).size
        this.errorCode = undefined
      } finally {
        // The antivirus that blocks the archive can also hold the staging directory, so this removal can fail.
        // Thrown from a `finally` it would replace `frp_archive_blocked` with a bare `EPERM` and leave the
        // person with a worse message and 13 MB behind — the same case `cleanupCpolarInstallStaging` handles.
        try {
          await removeManagedTree(this.stateDirectory, staging, 'frp')
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          process.emitWarning(`FRP staging directory remains at ${staging}; cleanup failed: ${reason}`, {
            code: 'DSH_MOBILE_COMPONENT_CLEANUP_FAILED',
          })
        }
      }
    })
  }

  /** Remove all FRP executable, staging, and log files owned by DSH Mobile. */
  purge(): Promise<FrpComponentStatus> {
    return this.enqueue(async () => {
      await removeManagedPaths(this.stateDirectory, [this.componentRoot, this.logRoot, this.stagingRoot], 'frp')
      this.installed = false
      this.installedBytes = 0
      this.errorCode = undefined
    })
  }

  private enqueue(operation: () => Promise<void>): Promise<FrpComponentStatus> {
    const observe = async (): Promise<FrpComponentStatus> => {
      await operation()
      return this.status()
    }
    const task = this.queue.then(observe, observe)
    this.queue = task.then(() => undefined, () => undefined)
    return task
  }
}
