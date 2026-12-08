import { createHash, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { downloadPinnedArtifact, COMPONENT_TOTAL_BUDGET_MS } from './component-download.js'
import { restrictPrivateFile } from './private-file.js'
import { cpolarWindowsExtractionStep, cpolarWindowsSystemTool, extractWindowsMsiArchive, extractWindowsMsiBinary } from './windows-msi-extract.js'
import { assertManagedParents, ensureManagedDirectory, removeManagedPaths, removeManagedTree, renameManagedPath, writeManagedPrivateFile } from './managed-files.js'

/** Pinned cpolar components fetched only after an explicit user action. */
interface CpolarArtifact {
  readonly version: string
  readonly platform: NodeJS.Platform
  readonly arch: string
  readonly downloadUrl: string
  readonly downloadBytes: number
  readonly downloadSha256: string
  readonly executableName: string
  readonly executableBytes: number
  readonly executableSha256: string
  /** Windows ships an MSI inside a zip; Linux ships the binary in a tarball. */
  readonly archiveKind: 'msi-zip' | 'tar.gz'
}

/** How long the stream may deliver nothing before the attempt is abandoned. */
const IDLE_TIMEOUT_MS = 120_000
const CPOLAR_VERSION = '3.3.18'

const releases = [
  {
    version: CPOLAR_VERSION,
    platform: 'win32',
    arch: 'x64',
    downloadUrl: `https://www.cpolar.com/static/downloads/releases/${CPOLAR_VERSION}/cpolar-stable-windows-amd64-setup.zip`,
    downloadBytes: 7_603_505,
    downloadSha256: 'fb8cf60289058ee26079f995d2eeea0b21768a742d90c93015afe96e83428830',
    executableName: 'cpolar.exe',
    executableBytes: 19_637_680,
    executableSha256: 'b2d865ee505e842d22ceca5493a872efa893a79b079a7a8ee2bd3aa5343a5c41',
    archiveKind: 'msi-zip',
  },
  {
    version: CPOLAR_VERSION,
    platform: 'linux',
    arch: 'x64',
    downloadUrl: `https://www.cpolar.com/static/downloads/releases/${CPOLAR_VERSION}/cpolar-stable-linux-amd64.tar.gz`,
    downloadBytes: 7_404_781,
    downloadSha256: '5cd3320c4369928ccb509c4f5fa2ec3b86151ead77e1b77c1694aa64c43e32e7',
    executableName: 'cpolar',
    executableBytes: 19_328_632,
    executableSha256: 'c076e1109372a3f88031841c5989030e49b6871b54aee3260c796da9122dec05',
    archiveKind: 'tar.gz',
  },
  {
    version: CPOLAR_VERSION,
    platform: 'darwin',
    arch: 'x64',
    downloadUrl: `https://www.cpolar.com/static/downloads/releases/${CPOLAR_VERSION}/cpolar-stable-darwin-amd64.tar.gz`,
    downloadBytes: 7_520_764,
    downloadSha256: '66b4f20558de0de6fe9c2c9c0495aecb71dcbbf73ed830021a3adc0a89120b0c',
    executableName: 'cpolar',
    executableBytes: 19_379_664,
    executableSha256: '64889b816d82b98953d88bcce4e9056791d291ca7b07db819f4c5f1ee3f9a32d',
    archiveKind: 'tar.gz',
  },
  {
    version: CPOLAR_VERSION,
    platform: 'darwin',
    arch: 'arm64',
    downloadUrl: `https://www.cpolar.com/static/downloads/releases/${CPOLAR_VERSION}/cpolar-stable-darwin-arm64.tar.gz`,
    downloadBytes: 7_224_329,
    downloadSha256: '08a5f5e708b01576efa453419d0844cbe7fd8ffd4cd9d515edc654defffd19b9',
    executableName: 'cpolar',
    executableBytes: 19_764_592,
    executableSha256: '77bb1442b74840e071fd9ac66436a47869ef9b385216a075687f5d5cac6d41d3',
    archiveKind: 'tar.gz',
  },
  {
    version: CPOLAR_VERSION,
    platform: 'linux',
    arch: 'arm64',
    downloadUrl: `https://www.cpolar.com/static/downloads/releases/${CPOLAR_VERSION}/cpolar-stable-linux-arm64.tar.gz`,
    downloadBytes: 6_855_666,
    downloadSha256: '8a61a97983f18ae5ffb4b8bac4c9b3d8e2399a6ee101844e7b0b30d7f326157c',
    executableName: 'cpolar',
    executableBytes: 19_017_169,
    executableSha256: '8d76a1b7e518df45f387f107c7a428079c67ecd9b971a2915c53b947ea9b443a',
    archiveKind: 'tar.gz',
  },
] as const satisfies readonly CpolarArtifact[]

/** Pinned official cpolar release metadata for supported desktop targets. */
export const CPOLAR_COMPONENT_RELEASES: Readonly<Record<string, CpolarArtifact>> = Object.freeze(Object.fromEntries(
  releases.map(release => [`${release.platform}-${release.arch}`, Object.freeze(release)]),
))

/**
 * Canonical release metadata. New code should select from
 * {@link CPOLAR_COMPONENT_RELEASES} by platform and architecture; this alias
 * preserves the original Windows x64 entry for existing callers.
 */
export const CPOLAR_COMPONENT_RELEASE = CPOLAR_COMPONENT_RELEASES['win32-x64'] as CpolarArtifact

const DOWNLOAD_PAGE = 'https://www.cpolar.com/download'
const SIGNUP_URL = 'https://i.cpolar.com/m/6WmV'
const DASHBOARD_URL = 'https://dashboard.cpolar.com/auth'
const TERMS_URL = 'https://www.cpolar.com/tos'

/** Public, credential-free description of the managed cpolar component. */
export interface CpolarComponentStatus {
  readonly supported: boolean
  readonly installed: boolean
  readonly configured: boolean
  readonly version: string
  readonly downloadBytes: number
  readonly installedBytes: number
  readonly sourceUrl: string
  readonly downloadPage: string
  readonly signupUrl: string
  readonly dashboardUrl: string
  readonly termsUrl: string
  readonly storagePath: string
  readonly errorCode?: string
}

/** What a caller may add to an install. */
export interface CpolarInstallOptions {
  /** Aborting this stops the install, as closing the panel used to by accident. */
  readonly signal?: AbortSignal
  /** Reports bytes received so far, for a progress indicator. */
  readonly onProgress?: (received: number, total: number, attempt?: number) => void
}

interface CpolarComponentManagerOptions {
  readonly stateDirectory: string
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly fetchArtifact?: (
    url: string,
    signal: AbortSignal,
    onProgress?: (received: number, total: number, attempt?: number) => void,
  ) => Promise<Uint8Array>
  readonly extractArtifact?: (archive: string, destination: string) => Promise<void>
}

function inside(parent: string, child: string): boolean {
  const candidate = relative(parent, child)
  return candidate !== '' && !candidate.startsWith('..') && !isAbsolute(candidate)
}

async function sha256(file: string): Promise<string> {
  return createHash('sha256').update(await readFile(file)).digest('hex')
}

async function regularFile(file: string, expectedBytes?: number): Promise<boolean> {
  try {
    const stat = await lstat(file)
    return stat.isFile() && !stat.isSymbolicLink() && (expectedBytes === undefined || stat.size === expectedBytes)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

type InstallFailureCode = 'cpolar_download_failed' | 'cpolar_extract_failed' | 'cpolar_storage_failed'

async function installStep<T>(code: InstallFailureCode, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('cpolar_')) throw error
    throw new Error(code, { cause: error })
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

interface CpolarPublishOperations {
  readonly move?: (from: string, to: string) => Promise<void>
  readonly remove?: (path: string) => Promise<void>
}

/** Replace only this version's verified binary, retaining the previous directory until promotion succeeds. */
export async function publishVerifiedCpolarExecutable(
  extracted: string,
  componentRoot: string,
  componentStorage: string,
  executableName: string,
  operations: CpolarPublishOperations = {},
): Promise<void> {
  if (dirname(componentStorage) !== componentRoot || !inside(componentRoot, componentStorage)
    || basename(executableName) !== executableName || executableName === '.' || executableName === '..') {
    throw new Error('cpolar component storage escaped its private root')
  }
  const move = async (from: string, to: string): Promise<void> => {
    await assertManagedParents(componentRoot, from, 'cpolar')
    await assertManagedParents(componentRoot, to, 'cpolar')
    if (operations.move === undefined) await renameManagedPath(componentRoot, from, to, 'cpolar')
    else await operations.move(from, to)
  }
  const remove = operations.remove ?? (path => removeManagedTree(componentRoot, path, 'cpolar'))
  const candidate = join(componentRoot, `.install-${randomBytes(12).toString('hex')}`)
  const backup = join(componentRoot, `.previous-${randomBytes(12).toString('hex')}`)
  let backupContainsPrevious = false
  let replacementInstalled = false
  try {
    await ensureManagedDirectory(componentRoot, candidate, 'cpolar')
    await copyFile(extracted, join(candidate, executableName))
    await chmod(join(candidate, executableName), 0o700)
    if (await pathExists(componentStorage)) {
      await move(componentStorage, backup)
      backupContainsPrevious = true
    }
    try {
      await move(candidate, componentStorage)
      replacementInstalled = true
    } catch (error) {
      if (backupContainsPrevious) {
        try {
          await move(backup, componentStorage)
          backupContainsPrevious = false
        } catch (rollbackError) {
          process.emitWarning(`cpolar previous component remains at ${backup}; automatic rollback failed`, {
            code: 'DSH_MOBILE_CPOLAR_ROLLBACK_FAILED',
          })
          throw new Error('cpolar_storage_failed', { cause: new AggregateError([error, rollbackError]) })
        }
      }
      throw error
    }
  } finally {
    try {
      await remove(candidate)
    } catch {
      process.emitWarning(`cpolar temporary component remains at ${candidate}; cleanup failed`, {
        code: 'DSH_MOBILE_CPOLAR_CLEANUP_FAILED',
      })
    }
    if (replacementInstalled && backupContainsPrevious) {
      try {
        await remove(backup)
      } catch {
        process.emitWarning(`cpolar previous component remains at ${backup}; cleanup failed`, {
          code: 'DSH_MOBILE_CPOLAR_CLEANUP_FAILED',
        })
      }
    }
  }
}

/** Remove only this install's staging directory without replacing a preceding failure. */
export async function cleanupCpolarInstallStaging(
  staging: string,
  installFailed: boolean,
  remove: (path: string) => Promise<void> = path => removeManagedTree(dirname(path), path, 'cpolar'),
): Promise<void> {
  try {
    await remove(staging)
  } catch (error) {
    if (installFailed) {
      process.emitWarning(`cpolar staging directory remains at ${staging}; cleanup failed`, {
        code: 'DSH_MOBILE_CPOLAR_CLEANUP_FAILED',
      })
      return
    }
    throw new Error('cpolar_storage_failed', { cause: error })
  }
}

async function run(file: string, args: readonly string[]): Promise<void> {
  await new Promise<void>((resolveRun, reject) => {
    execFile(file, [...args], { windowsHide: true, timeout: 120_000 }, (error) => {
      if (error === null) resolveRun()
      else reject(error)
    })
  })
}

async function defaultFetchArtifact(
  url: string,
  signal: AbortSignal,
  expectedBytes: number,
  onProgress?: (received: number, total: number, attempt?: number) => void,
): Promise<Uint8Array> {
  return downloadPinnedArtifact({
    url,
    expectedBytes,
    errorPrefix: 'cpolar',
    idleTimeoutMs: IDLE_TIMEOUT_MS,
    signal,
    // Spread: the option is a function, so an explicit undefined is a different
    // type under exactOptionalPropertyTypes.
    ...(onProgress === undefined ? {} : { onProgress }),
  })
}

async function extractWindowsMsi(archive: string, destination: string, executableName: string, expectedBytes: number): Promise<void> {
  if (process.platform !== 'win32') throw new Error('cpolar_component_unsupported')
  const unpacked = join(destination, 'archive')
  await cpolarWindowsExtractionStep('archive', () => mkdir(unpacked, { mode: 0o700 }))
  const msi = await extractWindowsMsiArchive(archive, unpacked)
  await extractWindowsMsiBinary(msi, destination, executableName, expectedBytes)
}

async function extractLinuxTarball(archive: string, destination: string, executableName: string): Promise<void> {
  const unpacked = join(destination, 'archive')
  await mkdir(unpacked, { recursive: true, mode: 0o700 })
  // The Linux tarball carries the binary at its root; no installer involved.
  await run(process.platform === 'win32' ? cpolarWindowsSystemTool('tar.exe') : 'tar', ['-xzf', archive, '-C', unpacked])
  const archiveEntries = await readdir(unpacked, { recursive: true })
  const executableRelative = archiveEntries.find(entry => basename(entry).toLowerCase() === executableName.toLowerCase())
  if (executableRelative === undefined) throw new Error('cpolar_executable_missing')
  await copyFile(join(unpacked, executableRelative), join(destination, executableName))
}

async function defaultExtractArtifact(archive: string, destination: string, release: CpolarArtifact): Promise<void> {
  if (release.archiveKind === 'tar.gz') return extractLinuxTarball(archive, destination, release.executableName)
  return extractWindowsMsi(archive, destination, release.executableName, release.executableBytes)
}

/** Validate a cpolar Authtoken before it crosses the durable-file boundary. */
export function validateCpolarAuthtoken(value: unknown): string {
  if (typeof value !== 'string' || value.length < 20 || value.length > 512
    || /[\s\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error('cpolar_authtoken_invalid')
  }
  return value
}

/** Owns the optional cpolar binary and account configuration inside DSH Mobile state. */
export class CpolarComponentManager {
  readonly executable: string
  readonly configFile: string
  readonly componentRoot: string
  readonly componentStorage: string
  readonly stateRoot: string
  readonly logRoot: string
  private readonly stagingRoot: string
  private readonly stateDirectory: string
  private readonly platform: NodeJS.Platform
  private readonly arch: string
  private readonly release: CpolarArtifact | undefined
  private readonly fetchArtifact: (
    url: string,
    signal: AbortSignal,
    onProgress?: (received: number, total: number, attempt?: number) => void,
  ) => Promise<Uint8Array>
  private readonly extractArtifact: (archive: string, destination: string) => Promise<void>
  private installed = false
  private configured = false
  private errorCode: string | undefined
  private queue: Promise<void> = Promise.resolve()

  constructor(options: CpolarComponentManagerOptions) {
    if (!isAbsolute(options.stateDirectory)) throw new Error('cpolar state directory must be absolute')
    const stateDirectory = resolve(options.stateDirectory)
    this.stateDirectory = stateDirectory
    this.platform = options.platform ?? process.platform
    this.arch = options.arch ?? process.arch
    this.release = CPOLAR_COMPONENT_RELEASES[`${this.platform}-${this.arch}`]
    this.componentRoot = join(stateDirectory, 'components', 'cpolar')
    this.componentStorage = join(this.componentRoot, this.release?.version ?? CPOLAR_VERSION)
    this.executable = join(this.componentStorage, this.release?.executableName ?? 'cpolar')
    this.stateRoot = join(stateDirectory, 'state', 'cpolar')
    this.configFile = join(this.stateRoot, 'cpolar.yml')
    this.logRoot = join(stateDirectory, 'logs', 'cpolar')
    this.stagingRoot = join(stateDirectory, 'staging', 'cpolar')
    for (const child of [this.componentRoot, this.componentStorage, this.stateRoot, this.logRoot, this.stagingRoot]) {
      if (!inside(stateDirectory, child)) throw new Error('cpolar component path escaped its state directory')
    }
    const release = this.release
    this.fetchArtifact = options.fetchArtifact
      ?? ((url: string, signal: AbortSignal, onProgress?: (received: number, total: number) => void) =>
        defaultFetchArtifact(url, signal, release?.downloadBytes ?? 0, onProgress))
    this.extractArtifact = options.extractArtifact
      ?? ((archive, destination) => {
        if (release === undefined) throw new Error('cpolar_component_unsupported')
        return defaultExtractArtifact(archive, destination, release)
      })
  }

  /** Inspect the managed binary and configuration without using global cpolar state. */
  async initialize(): Promise<void> {
    const release = this.release
    this.installed = false
    this.configured = false
    this.errorCode = undefined
    try {
      await assertManagedParents(this.stateDirectory, this.executable, 'cpolar')
      await assertManagedParents(this.stateDirectory, this.configFile, 'cpolar')
      this.installed = release !== undefined && await regularFile(this.executable, release.executableBytes)
      if (this.installed && release !== undefined && await sha256(this.executable) !== release.executableSha256) {
        this.installed = false
        this.errorCode = 'cpolar_component_invalid'
      }
      this.configured = await regularFile(this.configFile)
      if (this.configured) await restrictPrivateFile(this.configFile)
    } catch (_error) {
      this.installed = false
      this.configured = false
      this.errorCode = 'cpolar_component_invalid'
    }
  }

  /** Return a safe status that never includes the account token. */
  status(): CpolarComponentStatus {
    // Unsupported hosts still report the canonical entry so the panel can show
    // what would be installed elsewhere; `supported` carries the actual gate.
    const release = this.release ?? CPOLAR_COMPONENT_RELEASE
    return Object.freeze({
      supported: this.release !== undefined,
      installed: this.installed,
      configured: this.configured,
      version: release.version,
      downloadBytes: release.downloadBytes,
      installedBytes: release.executableBytes,
      sourceUrl: release.downloadUrl,
      downloadPage: DOWNLOAD_PAGE,
      signupUrl: SIGNUP_URL,
      dashboardUrl: DASHBOARD_URL,
      termsUrl: TERMS_URL,
      storagePath: this.componentRoot,
      ...(this.errorCode === undefined ? {} : { errorCode: this.errorCode }),
    })
  }

  /** Download and verify cpolar, reading archive data without running installer actions. */
  install(options: CpolarInstallOptions = {}): Promise<CpolarComponentStatus> {
    return this.enqueue(async () => {
      const release = this.release
      if (release === undefined) throw new Error('cpolar_component_unsupported')
      await assertManagedParents(this.stateDirectory, this.executable, 'cpolar')
      const staging = await installStep('cpolar_storage_failed', async () => {
        await ensureManagedDirectory(this.stateDirectory, this.stagingRoot, 'cpolar')
        return mkdtemp(join(this.stagingRoot, 'install-'))
      })
      let installFailed = false
      try {
        const controller = new AbortController()
        const timeout = setTimeout(() => { controller.abort() }, COMPONENT_TOTAL_BUDGET_MS)
        timeout.unref()
        // A caller that asked to stop should read as stopped, not as a timeout.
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
          bytes = await installStep('cpolar_download_failed', () => this.fetchArtifact(
            release.downloadUrl,
            controller.signal,
            options.onProgress,
          ))
        } catch (error) {
          if (stoppedByCaller) throw new Error('cpolar_download_cancelled', { cause: error })
          if (controller.signal.aborted) throw new Error('cpolar_download_timeout', { cause: error })
          throw error
        } finally {
          clearTimeout(timeout)
          options.signal?.removeEventListener('abort', stop)
        }
        const digest = createHash('sha256').update(bytes).digest('hex')
        if (digest !== release.downloadSha256) throw new Error('cpolar_download_hash_mismatch')
        const archive = join(staging, release.archiveKind === 'tar.gz' ? 'cpolar.tar.gz' : 'cpolar.zip')
        await installStep('cpolar_storage_failed', () => writeFile(archive, bytes, { flag: 'wx', mode: 0o600 }))
        await installStep('cpolar_extract_failed', () => this.extractArtifact(archive, staging))
        const extracted = join(staging, release.executableName)
        const valid = await installStep('cpolar_extract_failed', async () => (
          await regularFile(extracted, release.executableBytes)
          && await sha256(extracted) === release.executableSha256
        ))
        if (!valid) {
          throw new Error('cpolar_executable_hash_mismatch')
        }
        await installStep('cpolar_storage_failed', async () => {
          await ensureManagedDirectory(this.stateDirectory, this.componentRoot, 'cpolar')
          await assertManagedParents(this.stateDirectory, this.executable, 'cpolar')
          await publishVerifiedCpolarExecutable(extracted, this.componentRoot, this.componentStorage, release.executableName)
        })
        this.installed = true
        this.errorCode = undefined
      } catch (error) {
        installFailed = true
        try {
          await assertManagedParents(this.stateDirectory, this.executable, 'cpolar')
          this.installed = await regularFile(this.executable, release.executableBytes)
            && await sha256(this.executable) === release.executableSha256
        } catch (_inspectionError) {
          this.installed = false
        }
        throw error
      } finally {
        await cleanupCpolarInstallStaging(staging, installFailed, path => removeManagedTree(this.stateDirectory, path, 'cpolar'))
      }
    })
  }

  /** Store only the cpolar token in a private, self-update-disabled configuration. */
  configure(authtoken: unknown): Promise<CpolarComponentStatus> {
    return this.enqueue(async () => {
      const token = validateCpolarAuthtoken(authtoken)
      const body = `authtoken: ${JSON.stringify(token)}\nconsole_ui: false\nupdate: false\ninspect_db_size: -1\n`
      await writeManagedPrivateFile(this.stateDirectory, this.configFile, body, 'cpolar')
      this.configured = true
      this.errorCode = undefined
    })
  }

  /** Remove every cpolar file owned by DSH Mobile without touching global state. */
  purge(): Promise<CpolarComponentStatus> {
    return this.enqueue(async () => {
      await removeManagedPaths(this.stateDirectory, [this.componentRoot, this.stateRoot, this.logRoot, this.stagingRoot], 'cpolar')
      this.installed = false
      this.configured = false
      this.errorCode = undefined
    })
  }

  private enqueue(operation: () => Promise<void>): Promise<CpolarComponentStatus> {
    const task = this.queue.then(operation, operation)
    this.queue = task.then(() => undefined, () => undefined)
    return task.then(() => this.status())
  }
}
