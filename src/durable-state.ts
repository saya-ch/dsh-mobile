/**
 * Write a private state file so that a crash cannot leave a correctly-sized file of zeros.
 *
 * The stores in this repository write a temporary file and rename it, which makes the *replacement*
 * atomic: a reader never sees a half-written file. It does not make the *content* durable. Without a
 * flush, the rename can reach the disk while the data is still in the page cache, and after an unclean
 * shutdown the filesystem restores the rename and leaves the file's clusters zero-filled — a state file
 * that parses as nothing and, before the corruption fallback existed, stopped the plugin from activating.
 *
 * So: write, flush the file, rename, then flush the directory entry. The directory flush is the part that
 * is easy to forget and the part that makes the rename itself durable on a journaling filesystem.
 *
 * Cost is two flush calls per save, both awaited rather than blocking the event loop. These stores are
 * written when a device pairs or is revoked and when the runtime preference changes, so that is not a hot
 * path.
 */
import { open, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'

/** Total attempts for a Windows rename held up by a scanner or indexer. */
const WINDOWS_RENAME_ATTEMPTS = 8
/** First retry delay; doubles per attempt up to the cap below. */
const WINDOWS_RENAME_RETRY_BASE_MS = 50
/** Longest wait between two rename attempts. */
const WINDOWS_RENAME_RETRY_MAX_MS = 400

/**
 * Rename a private temporary file into place, retrying transient Windows contention.
 *
 * Antivirus scanners and search indexers briefly hold a handle on the freshly
 * written file, so `rename` can fail with EPERM or EBUSY even though the file is
 * ours. On Windows only, retry a bounded number of times with exponential
 * backoff, matching `mutateManagedPath` in managed-files.ts: 50 ms doubling to
 * a 400 ms cap, eight attempts in total. Other platforms and other errors fail
 * immediately. If every attempt is refused, the first error is thrown, again
 * like `mutateManagedPath`: it is the one that explains why the rename started
 * failing rather than only how the final attempt looked.
 */
export async function renamePrivateFileWithRetry(temporary: string, file: string): Promise<void> {
  let original: unknown
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temporary, file)
      return
    } catch (error) {
      const code = error !== null && typeof error === 'object' ? (error as NodeJS.ErrnoException).code : undefined
      if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY')) throw error
      if (attempt === 0) original = error
      if (attempt === WINDOWS_RENAME_ATTEMPTS - 1) throw original
      await wait(Math.min(WINDOWS_RENAME_RETRY_BASE_MS * 2 ** attempt, WINDOWS_RENAME_RETRY_MAX_MS))
    }
  }
}

/**
 * Flush a directory so that a rename inside it survives a power loss.
 *
 * The handle is opened for writing, not reading, because `FlushFileBuffers` requires `GENERIC_WRITE`: a
 * read-only handle fails with `EPERM` on Windows and would report the flush as unavailable even where the
 * filesystem supports it. On POSIX a directory cannot be opened for writing at all, so the flush is skipped
 * there by the same code path — which is the correct answer for `fsync` on a directory, but it means this
 * reports false there.
 *
 * Worth being precise about what this buys: Windows has no equivalent of a POSIX directory fsync, so even a
 * successful flush of a directory handle does not make the rename durable there. What does is the file flush
 * in `writePrivateStateDurably`, which is why that one is not optional.
 *
 * A failure here is reported rather than thrown: losing durability on a host that cannot provide it must
 * not turn a successful save into an error.
 */
async function syncDirectory(directory: string): Promise<boolean> {
  let handle
  try {
    handle = await open(directory, 'r+')
    await handle.sync()
    return true
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

/** Optional cache/protection hooks supplied by stores that write into a hardened parent directory. */
export interface PrivateStateWriteOptions {
  /** Runs before the temporary file is created, e.g. to apply the parent directory's inheritable ACL. */
  readonly prepareDirectory?: (directory: string) => Promise<void>
  /** Runs immediately before each child creation/rename so the write hook may refresh the directory cache afterwards. */
  readonly verifyDirectory?: (directory: string) => Promise<void>
  /** Marks the freshly created temporary file as protected by its parent; resolves to a disposer. */
  readonly inheritTemporary?: (temporary: string) => Promise<() => void>
  /** Runs after the temporary file is renamed into place, e.g. to carry over a verified-path cache entry. */
  readonly promoteTemporary?: (temporary: string, file: string) => Promise<void>
}

/**
 * Write `contents` to `file` durably: temporary file, restrict, flush, rename, flush the directory.
 *
 * `restrict` runs against the temporary file **before** the rename, which is what the stores need: the
 * promoted file inherits the permissions already applied, so there is no window where the state file is
 * readable at the default mode, and a failure leaves the previous file untouched. Passing it in keeps the
 * ACL work where it belongs instead of duplicating the sequence in every store.
 *
 * `temporary` is removed on any failure so a failed save leaves no scratch file behind. Returns whether
 * the directory flush was possible on this host.
 */
export async function writePrivateStateDurably(
  file: string,
  contents: string | Uint8Array,
  restrict: (temporary: string) => Promise<void>,
  options: PrivateStateWriteOptions = {},
): Promise<{ readonly directorySynced: boolean }> {
  const directory = dirname(file)
  const temporary = join(directory, `.${basename(file)}.${randomBytes(12).toString('hex')}.tmp`)
  try {
    await options.prepareDirectory?.(directory)
    await options.verifyDirectory?.(directory)
    await writeFile(temporary, contents, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    const release = await options.inheritTemporary?.(temporary)
    try {
      await restrict(temporary)
    } finally {
      release?.()
    }
    // Flush the data before the rename publishes it. Without this the rename can land while the content
    // is still cached, which is exactly the zero-filled file this guards against.
    const handle = await open(temporary, 'r+')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
    await options.verifyDirectory?.(directory)
    await renamePrivateFileWithRetry(temporary, file)
    if (options.promoteTemporary !== undefined) {
      // The rename already succeeded; a cache bookkeeping failure must not turn the save into an error.
      try { await options.promoteTemporary(temporary, file) } catch { /* cache only */ }
    }
    return { directorySynced: await syncDirectory(directory) }
  } catch (error) {
    try {
      await rm(temporary, { force: true })
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `${basename(file)}: the write failed and its temporary file could not be removed`,
      )
    }
    throw error
  }
}
