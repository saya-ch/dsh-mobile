import { randomBytes } from 'node:crypto'
import { constants, type BigIntStats, type Stats } from 'node:fs'
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join, parse, relative, resolve, sep, win32 } from 'node:path'
import { execFileText } from '../exec-file.js'
import { restrictPrivateFile } from '../private-file.js'
import { ApnsAdminError } from './apns-contracts.js'

const MAX_PRIVATE_FILE_BYTES = 4 * 1024 * 1024
const READ_CHUNK_BYTES = 16 * 1024
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0
const windows = process.platform === 'win32'
const uid = process.getuid?.()
const absent = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
const unavailable = () => new ApnsAdminError('apns_admin_unavailable')

type FileEntryStats = Stats | BigIntStats

export interface WriteApnsPrivateFileOptions {
  /**
   * Synchronous final fence evaluated immediately before submitting `rename(temporary, file)`.
   * Linearization boundary: no `await` occurs between `beforePromote()` and `rename()`. Any
   * invalidation before that check aborts promotion and cleans up the staged temp file; once
   * `rename()` is submitted to libuv/kernel, JS cannot cancel the in-flight syscall.
   */
  readonly beforePromote?: () => boolean
}

function checkLimit(maxBytes: number): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_PRIVATE_FILE_BYTES) throw unavailable()
}

async function statEntry(path: string): Promise<Stats | undefined> {
  try { return await lstat(path) } catch (error) { if (!absent(error)) throw error }
}

async function statFileVersion(path: string): Promise<BigIntStats | undefined> {
  try { return await lstat(path, { bigint: true }) } catch (error) { if (!absent(error)) throw error }
}

function* ancestorPaths(file: string): Generator<string> {
  const root = parse(file).root
  let current = root
  if (!windows) yield root
  for (const part of relative(root, dirname(file)).split(sep).filter(Boolean)) {
    current = join(current, part)
    yield current
  }
}

function assertDirectory(entry: Stats, allowGroupWrite = false): void {
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw unavailable()
  // Windows mode bits are synthetic. Private leaves still require ACL verification.
  if (windows) return
  const writeMask = allowGroupWrite ? 0o002 : 0o022
  if ((entry.uid !== uid && entry.uid !== 0) || ((entry.mode & writeMask) !== 0 && (entry.mode & 0o1000) === 0)) throw unavailable()
}

/** Walk ancestors individually; recursive mkdir and realpath would follow an existing directory link. */
async function parents(file: string, create = false): Promise<boolean> {
  const parent = dirname(file)
  for (const current of ancestorPaths(file)) {
    let entry = await statEntry(current)
    if (!entry && create) {
      try { await mkdir(current, { mode: 0o700 }) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      entry = await lstat(current)
    }
    if (!entry) return false
    assertDirectory(entry)
    if (!windows && current === parent && (entry.mode & 0o077) !== 0) throw unavailable()
  }
  return true
}

function assertPrivate(entry: FileEntryStats): void {
  if (!entry.isFile() || Number(entry.nlink) !== 1 || (!windows && (Number(entry.uid) !== uid || (Number(entry.mode) & 0o077) !== 0))) throw unavailable()
}

async function verifyWindowsAcl(path: string): Promise<void> {
  if (!windows) return
  // chmod on Windows is not an ACL check, and restrictPrivateFile may degrade on
  // a locked-down host. Verify the descriptor before reading or writing any key bytes.
  const root = [process.env.SystemRoot, process.env.SYSTEMROOT, process.env.WINDIR, process.env.windir]
    .find(value => typeof value === 'string' && value.length > 0)
  if (!root || !win32.isAbsolute(root)) throw unavailable()
  const check = [
    "$ErrorActionPreference = 'Stop'",
    "$PSModuleAutoloadingPreference = 'None'",
    '$sid = [System.Security.Principal.SecurityIdentifier]',
    '$current = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    '$acl = [System.IO.File]::GetAccessControl($env:DSH_APNS_ACL_TARGET)',
    // An elevated token makes new objects owned by BUILTIN\Administrators; the owner must still be
    // one of the identities whose access rules are accepted below.
    'if (!$acl.AreAccessRulesProtected -or @($current, \'S-1-5-18\', \'S-1-5-32-544\') -notcontains $acl.GetOwner($sid).Value) { exit 1 }',
    'foreach ($rule in $acl.GetAccessRules($true, $true, $sid)) {',
    "  if ($rule.IsInherited -or @($current, 'S-1-5-18', 'S-1-5-32-544') -notcontains $rule.IdentityReference.Value) { exit 1 }",
    '}',
  ].join('\n')
  // Strip PSModulePath case-insensitively so a PowerShell 7 host environment cannot collide
  // with Windows PowerShell 5.1 module autoloading, without mutating process.env.
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    const lower = key.toLowerCase()
    if (lower === 'psmodulepath' || lower === 'dsh_apns_acl_target') continue
    if (value !== undefined) env[key] = value
  }
  env.DSH_APNS_ACL_TARGET = path
  await execFileText(win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
    '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(check, 'utf16le').toString('base64'),
  ], { env, timeout: 10_000, maxBuffer: 8_192 })
}

function sameEntry(first: FileEntryStats, latest: FileEntryStats): boolean {
  return BigInt(first.dev) === BigInt(latest.dev) && BigInt(first.ino) === BigInt(latest.ino)
}

function sameFileVersion(first: FileEntryStats, latest: FileEntryStats): boolean {
  if (!sameEntry(first, latest)
    || BigInt(first.size) !== BigInt(latest.size)
    || Number(first.mode) !== Number(latest.mode)
    || Number(first.uid) !== Number(latest.uid)
    || Number(first.nlink) !== Number(latest.nlink)) {
    return false
  }
  if ('mtimeNs' in first && 'mtimeNs' in latest) {
    return first.mtimeNs === latest.mtimeNs && first.ctimeNs === latest.ctimeNs
  }
  return first.mtimeMs === latest.mtimeMs && first.ctimeMs === latest.ctimeMs
}

/** Metadata only: allow an absence check through a 0775 state tree, never private I/O. */
export async function apnsPrivateFilePresence(path: string): Promise<'absent' | 'present' | 'unavailable'> {
  try {
    const file = resolve(path)
    const directories: Array<[string, Stats]> = []
    for (const current of [...ancestorPaths(file), file]) {
      const entry = await statEntry(current)
      if (!entry) {
        // ENOENT also occurs when a parent disappears during lookup. Recheck the
        // same directory entries, in order, before relying on the missing name.
        for (const [prefix, before] of directories) {
          const after = await lstat(prefix)
          assertDirectory(after, true)
          if (!sameEntry(before, after)) return 'unavailable'
        }
        return await statEntry(current) ? 'unavailable' : 'absent'
      }
      if (current === file) return 'present' // Includes links, unreadable files and non-files.
      assertDirectory(entry, true)
      directories.push([current, entry])
    }
    return 'unavailable'
  } catch {
    return 'unavailable'
  }
}

async function privateEntry(file: string): Promise<BigIntStats | undefined> {
  const entry = await statFileVersion(file)
  if (entry) {
    assertPrivate(entry)
    await verifyWindowsAcl(file)
  }
  return entry
}

async function syncParent(file: string): Promise<void> {
  // Windows has no POSIX directory fsync. The temporary file itself is flushed on every platform.
  if (windows) return
  if (!await parents(file)) throw unavailable()
  const handle = await open(dirname(file), constants.O_RDONLY | constants.O_DIRECTORY | NO_FOLLOW)
  try { await handle.sync() } finally { await handle.close() }
}

export async function readApnsPrivateFile(path: string, maxBytes: number): Promise<string | undefined> {
  try {
    checkLimit(maxBytes)
    const file = resolve(path)
    if (!await parents(file)) return undefined
    const entry = await privateEntry(file)
    if (!entry) return undefined
    const handle = await open(file, constants.O_RDONLY | NO_FOLLOW | (constants.O_NONBLOCK ?? 0))
    try {
      const opened = await handle.stat({ bigint: true })
      assertPrivate(opened)
      if (!sameEntry(entry, opened) || opened.size > BigInt(maxBytes)) throw unavailable()
      const buffer = Buffer.alloc(Math.min(READ_CHUNK_BYTES, maxBytes + 1))
      const decoder = new TextDecoder('utf-8', { fatal: true })
      let contents = ''
      let offset = 0
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, maxBytes - offset + 1), offset)
        if (bytesRead === 0) break
        offset += bytesRead
        if (offset > maxBytes) throw unavailable()
        contents += decoder.decode(buffer.subarray(0, bytesRead), { stream: true })
      }
      return contents + decoder.decode()
    } finally { await handle.close() }
  } catch { throw unavailable() }
}

export async function writeApnsPrivateFile(
  path: string,
  contents: string,
  maxBytes: number,
  options?: WriteApnsPrivateFileOptions,
): Promise<void> {
  const file = resolve(path)
  const temporary = join(dirname(file), `.${basename(file)}.${randomBytes(12).toString('hex')}.tmp`)
  let created = false
  try {
    checkLimit(maxBytes)
    if (Buffer.byteLength(contents) > maxBytes) throw unavailable()
    await parents(file, true)
    const prior = await privateEntry(file)
    const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW, 0o600)
    created = true
    let entry: BigIntStats
    try {
      if (windows) await restrictPrivateFile(temporary)
      else await handle.chmod(0o600)
      entry = await handle.stat({ bigint: true })
      assertPrivate(entry)
      await verifyWindowsAcl(temporary)
      await handle.writeFile(contents, 'utf8')
      await handle.sync()
      entry = await handle.stat({ bigint: true })
      assertPrivate(entry)
    } finally { await handle.close() }
    const staged = await lstat(temporary, { bigint: true })
    assertPrivate(staged)
    if (!sameEntry(entry, staged) || entry.size !== staged.size) throw unavailable()
    if (!await parents(file)) throw unavailable()
    const current = await privateEntry(file)
    if (prior ? !current || !sameFileVersion(prior, current) : current !== undefined) throw unavailable()
    // Last synchronous pre-submit fence before atomic rename; no await may occur between this check and rename().
    if (options?.beforePromote && !options.beforePromote()) throw unavailable()
    await rename(temporary, file)
    created = false
    await syncParent(file)
  } catch { throw unavailable() } finally {
    if (created) {
      // A replaced directory is not ours. Never clean up through an unsafe ancestor.
      await (async () => { if (await parents(file)) await unlink(temporary) })().catch(() => undefined)
    }
  }
}

export async function deleteApnsPrivateFile(path: string): Promise<void> {
  try {
    const file = resolve(path)
    if (!await parents(file) || !await privateEntry(file)) return
    await unlink(file)
    await syncParent(file)
  } catch { throw unavailable() }
}
