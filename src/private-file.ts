import { chmod, lstat, readdir } from 'node:fs/promises'
import { join, win32 } from 'node:path'
import { performance } from 'node:perf_hooks'
import { execFileText as execFile } from './exec-file.js'

let userSidTask: Promise<string> | undefined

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
  const systemRoot = [process.env.SystemRoot, process.env.SYSTEMROOT, process.env.WINDIR, process.env.windir]
    .find(value => typeof value === 'string' && value.length > 0)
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
  } catch (error) {
    if (!isRefusedPermission(error)) throw error
    degradeProtection(error)
  }
}

/**
 * Restrict a plugin-owned private directory (and what already sits inside it)
 * so a strict native consumer can verify every ancestor and the leaf itself.
 * Inheritance is disabled and re-granted to the current user, SYSTEM and
 * administrators only; future children inherit the same compliant entries.
 * Reparse points are never followed: a linked child is left alone and fails
 * closed downstream instead of being repaired here.
 */
export async function restrictPrivateDirectory(directory: string): Promise<void> {
  await applyPrivateMode(directory, 0o700)
  const entry = await lstat(directory)
  if (!entry.isDirectory() || entry.isSymbolicLink()) {
    throw Object.assign(new Error('private directory is not a real directory'), { code: 'PRIVATE_DIRECTORY_INVALID' })
  }
  if (process.platform !== 'win32') return
  const userSid = await permittedUserSid()
  if (userSid === undefined) return
  const apply = (target: string): Promise<unknown> => permissionOperation('acl-apply', () => execFile(windowsSystemTool('icacls.exe'), [
    target,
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
  try {
    await apply(directory)
  } catch (error) {
    if (!isRefusedPermission(error)) throw error
    // The directory keeps its inherited access; its children are still visited,
    // because a refusal here does not mean every child will be refused.
    degradeProtection(error)
  }
  for (const name of await readdir(directory)) {
    const child = join(directory, name)
    const info = await lstat(child)
    if (info.isSymbolicLink()) continue
    if (info.isDirectory()) await restrictPrivateDirectory(child)
    else if (info.isFile()) await restrictPrivateFile(child)
  }
}
