import { randomBytes } from 'node:crypto'
import type { Stats } from 'node:fs'
import { link, lstat, open, readFile, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { assertManagedParents, ensureManagedDirectory } from './managed-files.js'
import { restrictPrivateFile } from './private-file.js'

const INSTALLATION_ID_PATTERN = /^[a-f0-9]{64}\n$/u
const INSTALLATION_ID_BYTES = 65

/**
 * Errors that mean the filesystem will not create a hard link at all.
 *
 * `EACCES` and `EPERM` are here because a mount without link support reports the
 * refusal that way rather than as `ENOTSUP`; if the directory is genuinely not
 * writable the fallback fails too and the real error surfaces. `EISDIR` is here
 * because 0.9.17 saw some volumes report it from `link`: the fallback still
 * reports a directory occupying the target as an invalid marker, while an
 * absent target is published by exclusive create. `ENOSYS` is deliberately not
 * included: no observed host reports it, and an unimplemented runtime should
 * not be mistaken for a filesystem that only refuses links.
 */
const LINK_UNSUPPORTED = new Set(['EACCES', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK', 'EISDIR'])

async function readInstallationId(file: string, initial?: Stats): Promise<string> {
  let entry = initial ?? await lstat(file)
  // Exclusive creation on a filesystem without hard links exposes the marker
  // before its first write. Only a short regular file may still be in progress.
  for (const delay of [10, 20, 40, 80, 160]) {
    if (!entry.isFile() || entry.isSymbolicLink() || entry.size >= INSTALLATION_ID_BYTES) break
    await new Promise<void>(resolve => setTimeout(resolve, delay))
    await assertManagedParents(dirname(file), file, 'installation_id')
    entry = await lstat(file)
  }
  if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('installation_id_invalid (expected a regular file)')
  if (entry.size !== INSTALLATION_ID_BYTES) throw new Error('installation_id_invalid (unexpected length)')
  const contents = await readFile(file, 'utf8')
  if (!INSTALLATION_ID_PATTERN.test(contents)) throw new Error('installation_id_invalid (unexpected format)')
  await restrictPrivateFile(file)
  return contents.slice(0, -1)
}

/**
 * Publish by exclusive create where `link` is unavailable.
 *
 * `open` with `wx` fails when the target exists, which is the property the hard
 * link provided; a writer that loses that race simply reads the winner's file.
 * `EEXIST` and `EISDIR` from `open` mean the target is occupied (possibly by a
 * directory), so the caller reads it and reports an invalid marker instead.
 */
async function publishWithoutLink(temporary: string, target: string): Promise<void> {
  const contents = await readFile(temporary)
  let handle
  try {
    handle = await open(target, 'wx', 0o600)
  } catch (error) {
    // Another writer published first, or a directory occupies the target. The
    // caller reads the target, which rejects a non-file as installation_id_invalid.
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EEXIST' || code === 'EISDIR') return
    throw error
  }
  try {
    await handle.writeFile(contents)
    await handle.sync()
  } finally {
    await handle.close()
  }
  await restrictPrivateFile(target)
}

/** Keep one random plugin identity across setup changes, restarts, and FRP resets; creation prefers a hard link and falls back to an exclusive create. */
export async function loadOrCreateInstallationId(file: string): Promise<string> {
  if (!isAbsolute(file)) throw new Error('installation ID path must be absolute')
  const target = resolve(file)
  const directory = dirname(target)
  await ensureManagedDirectory(directory, directory, 'installation_id')
  // Only an initially absent marker permits creation. Failure after a marker
  // was observed must not rotate the installation identity.
  let existing
  try {
    existing = await lstat(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (existing !== undefined) return readInstallationId(target, existing)
  const temporary = join(directory, `.${basename(target)}.${randomBytes(12).toString('hex')}.tmp`)
  let created = false
  let failure: unknown
  try {
    await assertManagedParents(directory, temporary, 'installation_id')
    const handle = await open(temporary, 'wx', 0o600)
    created = true
    let writeFailure: unknown
    try {
      await handle.writeFile(`${randomBytes(32).toString('hex')}\n`, 'utf8')
      await handle.sync()
    } catch (error) {
      writeFailure = error
      throw error
    } finally {
      try {
        await handle.close()
      } catch (closeError) {
        if (writeFailure !== undefined) throw new AggregateError([writeFailure, closeError], 'installation ID candidate write and close failed')
        throw closeError
      }
    }
    await restrictPrivateFile(temporary)
    await assertManagedParents(directory, target, 'installation_id')
    try {
      await link(temporary, target)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') {
        // Another writer published first; read its file below.
      } else if (code !== undefined && LINK_UNSUPPORTED.has(code)) {
        // The filesystem cannot link. Publishing anyway is what keeps the plugin
        // loadable on those hosts; refusing here fails activation outright.
        await publishWithoutLink(temporary, target)
      } else {
        throw new Error('installation ID publication failed; the state filesystem must support hard links', { cause: error })
      }
    }
    return await readInstallationId(target)
  } catch (error) {
    failure = error
    throw error
  } finally {
    if (created) {
      try {
        await assertManagedParents(directory, temporary, 'installation_id')
        await unlink(temporary)
      } catch (cleanupError) {
        if (failure !== undefined) throw new AggregateError([failure, cleanupError], 'installation ID publication and temporary cleanup failed')
        throw cleanupError
      }
    }
  }
}
