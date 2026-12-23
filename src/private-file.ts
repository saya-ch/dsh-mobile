import { chmod, lstat, readdir } from 'node:fs/promises'
import { dirname, join, resolve, win32 } from 'node:path'
import { performance } from 'node:perf_hooks'
import { execFileText as execFile } from './exec-file.js'

let userSidTask: Promise<string> | undefined

/**
 * Paths whose current file or directory identity already carries the restrictive
 * Windows access list. The identity changes on rewrite, rename or ACL edits, so
 * a replaced or re-permissioned path is verified again instead of trusted.
 */
const MAX_VERIFIED_FILES = 1024
const MAX_PROTECTED_DIRECTORIES = 256
interface ProtectedDirectory {
  readonly identity: string
  /** Whether every existing child was visited when the directory was protected. */
  readonly recursive: boolean
}
const verifiedFiles = new Map<string, string>()
const protectedDirectories = new Map<string, ProtectedDirectory>()
const inheritedFiles = new Map<string, string>()
const FILE_IDENTITY_FIELDS = ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs', 'birthtimeMs'] as const
// Directory timestamps change whenever a child is created or renamed, so identity uses only
// fields that survive child writes; replacing the directory still changes inode/birth time.
const DIRECTORY_IDENTITY_FIELDS = ['dev', 'ino', 'birthtimeMs'] as const

function normalizedPath(path: string): string {
  return resolve(path)
}

/** A metadata signature that changes when the entry is replaced or its ACL is edited. */
function statIdentity(stat: unknown, fields: readonly string[]): string | undefined {
  if (stat === null || typeof stat !== 'object') return undefined
  const record = stat as Record<string, unknown>
  const values: string[] = []
  for (const field of fields) {
    const value = record[field]
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
    values.push(String(value))
  }
  return values.join(':')
}

async function identityOf(path: string, fields: readonly string[]): Promise<string | undefined> {
  try { return statIdentity(await lstat(path), fields) } catch { return undefined }
}

function rememberVerifiedFile(key: string, identity: string): void {
  verifiedFiles.delete(key)
  verifiedFiles.set(key, identity)
  while (verifiedFiles.size > MAX_VERIFIED_FILES) {
    const oldest = verifiedFiles.keys().next().value
    if (oldest === undefined) break
    verifiedFiles.delete(oldest)
  }
}

function rememberProtectedDirectory(key: string, value: ProtectedDirectory): void {
  protectedDirectories.delete(key)
  protectedDirectories.set(key, value)
  while (protectedDirectories.size > MAX_PROTECTED_DIRECTORIES) {
    const oldest = protectedDirectories.keys().next().value
    if (oldest === undefined) break
    protectedDirectories.delete(oldest)
  }
}

/** Windows permission operation that failed before the private file became usable. */
export type PrivateFilePermissionStage = 'sid-query' | 'acl-apply'

interface CommandFailureDetails {
  readonly code?: string | number | null
  readonly signal?: string | null
  readonly killed?: boolean
}

function commandFailureDetails(error: unknown): CommandFailureDetails {
  if (error === null || typeof error !== 'object') return {}
  let descriptors: PropertyDescriptorMap
  try { descriptors = Object.getOwnPropertyDescriptors(error) } catch (_error) {
    // A host wrapper can supply an error whose proxy refuses inspection.
    return {}
  }
  const code: unknown = descriptors.code?.value
  const signal: unknown = descriptors.signal?.value
  const killed: unknown = descriptors.killed?.value
  return {
    ...(code === null || (typeof code === 'number' && Number.isSafeInteger(code))
      || (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/u.test(code)) ? { code } : {}),
    ...(signal === null || (typeof signal === 'string' && /^SIG[A-Z0-9]{1,16}$/u.test(signal)) ? { signal } : {}),
    ...(typeof killed === 'boolean' ? { killed } : {}),
  }
}

/** Phase and full await duration, including subprocess creation, without arguments, output or private paths. */
export class PrivateFilePermissionError extends Error {
  readonly code: string | number | null | undefined
  readonly signal: string | null | undefined
  readonly killed: boolean | undefined

  constructor(readonly stage: PrivateFilePermissionStage, readonly elapsedMs: number, error: unknown) {
    const details = commandFailureDetails(error)
    const fields = [
      ...(details.code === undefined ? [] : [`code=${String(details.code)}`]),
      ...(details.signal === undefined ? [] : [`signal=${String(details.signal)}`]),
      ...(details.killed === undefined ? [] : [`killed=${String(details.killed)}`]),
    ]
    const summary = `Windows private-file ${stage} failed after ${String(elapsedMs)} ms${fields.length === 0 ? '' : ` (${fields.join(', ')})`}`
    // Cordis logs causes recursively; raw execFile errors can contain SID arguments and private paths.
    const cause = Object.assign(new Error('Windows permission operation failed'), details)
    super(summary, { cause })
    this.name = 'PrivateFilePermissionError'
    this.code = details.code
    this.signal = details.signal
    this.killed = details.killed
  }
}

/** The permission a host refuses to apply, once it has refused one. */
export interface PrivateFileProtection {
  /** Whether at least one file is stored without the user-only access list. */
  readonly degraded: boolean
  /** The stage that was refused, for the operator's diagnosis. */
  readonly stage?: PrivateFilePermissionStage
  /** The refusal's code, when the tool reported one. */
  readonly code?: string | number
}

let protection: PrivateFileProtection = Object.freeze({ degraded: false })

/**
 * What has been refused so far.
 *
 * Read by the status payload so the panel can say the files are less protected,
 * rather than the failure being invisible.
 */
export function privateFileProtection(): PrivateFileProtection {
  return protection
}

/** Clear the record between cases; the plugin never needs this outside a test. */
export function resetPrivateFileProtection(): void {
  protection = Object.freeze({ degraded: false })
}

/**
 * Whether the host refused the operation, as opposed to the operation failing.
 *
 * `EPERM` and `EACCES` come from a spawn that policy blocked, `5` from `icacls`
 * itself when it is denied. A timeout, a signal or another exit code is a broken
 * machine and stays fatal.
 */
function isRefusedPermission(error: unknown): error is PrivateFilePermissionError {
  if (!(error instanceof PrivateFilePermissionError)) return false
  return error.code === 'EPERM' || error.code === 'EACCES' || error.code === 5
}

/** Record the refusal once and continue without the user-only access list. */
function degradeProtection(error: PrivateFilePermissionError): void {
  const first = !protection.degraded
  protection = Object.freeze({
    degraded: true,
    stage: error.stage,
    ...(error.code === undefined || error.code === null ? {} : { code: error.code }),
  })
  if (!first) return
  // The host's log is where an operator looks; the panel reads the record above.
  process.emitWarning(
    'DSH Mobile could not restrict a private file to this account; it is stored with '
    + 'inherited access instead. Use a local NTFS profile if other accounts share this computer.',
    { code: 'DSH_MOBILE_PRIVATE_FILE_UNPROTECTED' },
  )
}

async function permissionOperation<T>(stage: PrivateFilePermissionStage, operation: () => Promise<T>): Promise<T> {
  const started = performance.now()
  try { return await operation() } catch (error) {
    throw new PrivateFilePermissionError(stage, Math.max(0, Math.round(performance.now() - started)), error)
  }
}

/** Windows chmod failures that must not skip the ACL step that actually protects the file. */
const WINDOWS_CHMOD_TOLERATED = new Set(['EPERM', 'EACCES', 'EBUSY'])

/**
 * Apply the portable mode, tolerating the failures Windows reports for it.
 *
 * On Windows `chmod` only toggles the read-only attribute and is not the access
 * control boundary — `icacls` is. A scanner or inherited ACL can make it fail
 * with EPERM/EACCES/EBUSY; failing the whole restriction there would skip the
 * ACL step entirely. Everywhere else, and for any other error, the mode is
 * still part of the protection and a failure stays fatal.
 */
async function applyPrivateMode(target: string, mode: number): Promise<void> {
  try {
    await chmod(target, mode)
  } catch (error) {
    const code = error !== null && typeof error === 'object' ? (error as NodeJS.ErrnoException).code : undefined
    if (process.platform !== 'win32' || typeof code !== 'string' || !WINDOWS_CHMOD_TOLERATED.has(code)) throw error
  }
}

function windowsSystemTool(name: 'whoami.exe' | 'icacls.exe'): string {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR
  if (systemRoot === undefined || !win32.isAbsolute(systemRoot)) {
    throw Object.assign(new Error('Windows system root is unavailable'), { code: 'WINDOWS_SYSTEM_ROOT_UNAVAILABLE' })
  }
  return win32.join(systemRoot, 'System32', name)
}

async function currentWindowsUserSid(): Promise<string> {
  userSidTask ??= permissionOperation('sid-query', async () => {
    const { stdout } = await execFile(windowsSystemTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
    })
    const match = /,"(S-\d(?:-\d+)+)"\s*$/u.exec(stdout.trim())
    if (match?.[1] === undefined) throw Object.assign(new Error('unable to resolve the current Windows user SID'), { code: 'WINDOWS_USER_SID_INVALID' })
    return match[1]
  }).catch((error: unknown) => {
    userSidTask = undefined
    throw error
  })
  return userSidTask
}

/**
 * The current user's SID, or undefined when the host refuses to report it.
 *
 * A refusal here means the access list cannot be built at all, and it is the first
 * Windows tool this module runs — so without this the `acl-apply` degradation would
 * never be reached on exactly the locked-down hosts it exists for. The file is still
 * written, and the protection record carries the refusal instead.
 */
async function permittedUserSid(): Promise<string | undefined> {
  try {
    return await currentWindowsUserSid()
  } catch (error) {
    if (!isRefusedPermission(error)) throw error
    degradeProtection(error)
    return undefined
  }
}

/** Restrict a sensitive regular file to the current user and Windows administrators; reject Windows permission failures with redacted phase and duration. */
export async function restrictPrivateFile(file: string, mode = 0o600): Promise<void> {
  await applyPrivateMode(file, mode)
  if (process.platform !== 'win32') return
  const key = normalizedPath(file)
  const identity = await identityOf(file, FILE_IDENTITY_FIELDS)
  if (inheritedFiles.has(key)) {
    // The file was just created in a directory whose inheritable ACL was applied
    // and verified; it already carries exactly those entries.
    if (identity !== undefined) rememberVerifiedFile(key, identity)
    return
  }
  if (identity !== undefined && verifiedFiles.get(key) === identity) return
  verifiedFiles.delete(key)
  const userSid = await permittedUserSid()
  if (userSid === undefined) return
  try {
    await permissionOperation('acl-apply', () => execFile(windowsSystemTool('icacls.exe'), [
      file,
      '/inheritance:r',
      '/grant:r',
      `*${userSid}:(F)`,
      '*S-1-5-18:(F)',
      '*S-1-5-32-544:(F)',
      '/remove:g',
      '*S-1-1-0',
      '*S-1-5-11',
      '*S-1-5-32-545',
    ], { encoding: 'utf8', windowsHide: true, timeout: 10_000 }))
    if (identity !== undefined) rememberVerifiedFile(key, identity)
  } catch (error) {
    if (!isRefusedPermission(error)) throw error
    degradeProtection(error)
  }
}

/** Options for restricting a private directory. */
export interface RestrictPrivateDirectoryOptions {
  /**
   * When false, only the directory itself is restricted and existing children
   * are left untouched; files created later inherit its access list.
   */
  readonly recursive?: boolean
}

/**
 * Restrict a plugin-owned private directory (and, unless `recursive` is false,
 * what already sits inside it) so a strict native consumer can verify every
 * ancestor and the leaf itself. Inheritance is disabled and re-granted to the
 * current user, SYSTEM and administrators only; future children inherit the
 * same compliant entries. Reparse points are never followed: a linked child is
 * left alone and fails closed downstream instead of being repaired here.
 */
export async function restrictPrivateDirectory(
  directory: string,
  options: RestrictPrivateDirectoryOptions = {},
): Promise<void> {
  await applyPrivateMode(directory, 0o700)
  const entry = await lstat(directory)
  if (!entry.isDirectory() || entry.isSymbolicLink()) {
    throw Object.assign(new Error('private directory is not a real directory'), { code: 'PRIVATE_DIRECTORY_INVALID' })
  }
  if (process.platform !== 'win32') return
  const key = normalizedPath(directory)
  const identity = statIdentity(entry, DIRECTORY_IDENTITY_FIELDS)
  const cached = identity === undefined ? undefined : protectedDirectories.get(key)
  let protectedDirectory = cached !== undefined && cached.identity === identity
  if (protectedDirectory && (options.recursive === false || cached?.recursive === true)) return
  if (!protectedDirectory) {
    const userSid = await permittedUserSid()
    if (userSid !== undefined) {
      try {
        await permissionOperation('acl-apply', () => execFile(windowsSystemTool('icacls.exe'), [
          directory,
          '/inheritance:r',
          '/grant:r',
          `*${userSid}:(OI)(CI)(F)`,
          '*S-1-5-18:(OI)(CI)(F)',
          '*S-1-5-32-544:(OI)(CI)(F)',
          '/remove:g',
          '*S-1-1-0',
          '*S-1-5-11',
          '*S-1-5-32-545',
        ], { encoding: 'utf8', windowsHide: true, timeout: 10_000 }))
        protectedDirectory = true
        if (identity !== undefined) rememberProtectedDirectory(key, { identity, recursive: false })
      } catch (error) {
        if (!isRefusedPermission(error)) throw error
        // The directory keeps its inherited access; its children are still visited,
        // because a refusal here does not mean every child will be refused.
        degradeProtection(error)
      }
    }
  }
  if (options.recursive === false) return
  for (const name of await readdir(directory)) {
    const child = join(directory, name)
    const info = await lstat(child)
    if (info.isSymbolicLink()) continue
    if (info.isDirectory()) await restrictPrivateDirectory(child)
    else if (info.isFile()) await restrictPrivateFile(child)
  }
  if (protectedDirectory && identity !== undefined) {
    rememberProtectedDirectory(key, { identity, recursive: true })
  }
}

/**
 * Register a freshly created temporary file as protected by its already
 * restricted parent directory. The returned disposer clears the registration
 * when the write ends, so an unrelated later file at the same path is not
 * trusted merely because it shares the name.
 */
export async function inheritPrivateFileProtection(file: string): Promise<() => void> {
  if (process.platform !== 'win32') return () => {}
  const key = normalizedPath(file)
  const parent = dirname(file)
  const parentKey = normalizedPath(parent)
  const cached = protectedDirectories.get(parentKey)
  if (cached === undefined) return () => {}
  const identity = await identityOf(parent, DIRECTORY_IDENTITY_FIELDS)
  if (identity === undefined || identity !== cached.identity) {
    protectedDirectories.delete(parentKey)
    return () => {}
  }
  inheritedFiles.set(key, parentKey)
  let active = true
  return () => {
    if (!active) return
    active = false
    if (inheritedFiles.get(key) === parentKey) inheritedFiles.delete(key)
  }
}

/**
 * Carry a verified temporary file's cache entry to the path it was renamed to,
 * so the next read of the promoted file does not spawn icacls again. A refused
 * or failed restriction never enters the cache and is therefore retried.
 */
export async function promotePrivateFileProtection(temporary: string, file: string): Promise<void> {
  if (process.platform !== 'win32') return
  const temporaryKey = normalizedPath(temporary)
  const verified = verifiedFiles.get(temporaryKey)
  verifiedFiles.delete(temporaryKey)
  inheritedFiles.delete(temporaryKey)
  if (verified === undefined) return
  const identity = await identityOf(file, FILE_IDENTITY_FIELDS)
  if (identity !== undefined) rememberVerifiedFile(normalizedPath(file), identity)
}
