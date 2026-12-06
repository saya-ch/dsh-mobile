import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { writePrivateStateDurably } from '../src/durable-state.js'

/*
 * A rename makes the replacement atomic but not durable: without a flush the rename can reach the disk
 * while the content is still cached, and an unclean shutdown then restores the rename over zero-filled
 * clusters. That produced a `devices.json` of NUL bytes, which stopped the whole plugin from activating.
 *
 * These tests pin the parts that are observable: the data is written and the restriction runs against the
 * temporary file so the promoted file inherits it, and a failure leaves neither a scratch file nor a
 * replaced target.
 *
 * They do **not** prove the flush. An `fsync` has no observable effect on a filesystem that is not
 * crashing, so removing it leaves every one of these green — verified by deleting the call. The flush is
 * therefore unverified here and rests on the reasoning in `writePrivateStateDurably`, not on a test. What
 * a test can catch is the ordering, and that is what the second case asserts.
 */
const directories: string[] = []

afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function target(): Promise<{ directory: string; file: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-durable-'))
  directories.push(directory)
  return { directory, file: join(directory, 'state.json') }
}

describe('durable private state writes', () => {
  it('writes the content and leaves no scratch file', async () => {
    const { directory, file } = await target()
    const restricted: string[] = []
    const result = await writePrivateStateDurably(file, '{"version":1}\n', async temporary => {
      restricted.push(temporary)
    })
    expect(await readFile(file, 'utf8')).toBe('{"version":1}\n')
    expect(await readdir(directory)).toEqual(['state.json'])
    // The restriction ran against the temporary file, not the published one: that is what makes the
    // promoted file inherit its permissions with no window at the default mode.
    expect(restricted).toHaveLength(1)
    expect(restricted[0]).toMatch(/\.state\.json\.[a-f0-9]+\.tmp$/u)
    expect(typeof result.directorySynced).toBe('boolean')
  })

  it('restricts before publishing, so the target is never at the default mode', async () => {
    const { file } = await target()
    const seen: Array<string | undefined> = []
    await writePrivateStateDurably(file, '{}\n', async temporary => {
      // The target must not exist yet: the restriction happens on the temporary file, before the rename.
      const { lstat } = await import('node:fs/promises')
      seen.push(await lstat(file).then(() => 'exists', () => 'absent'))
      expect(temporary).not.toBe(file)
    })
    expect(seen).toEqual(['absent'])
  })

  it('replaces an existing file and keeps only the new content', async () => {
    const { directory, file } = await target()
    await writeFile(file, '{"old":true}\n')
    await writePrivateStateDurably(file, '{"new":true}\n', async () => undefined)
    expect(await readFile(file, 'utf8')).toBe('{"new":true}\n')
    expect(await readdir(directory)).toEqual(['state.json'])
  })

  it('leaves the previous file and no scratch file when the restriction fails', async () => {
    const { directory, file } = await target()
    await writeFile(file, '{"old":true}\n')
    const failure = new Error('fixture ACL failure')
    await expect(writePrivateStateDurably(file, '{"new":true}\n', async () => { throw failure })).rejects.toBe(failure)
    // A failed save must not have published anything.
    expect(await readFile(file, 'utf8')).toBe('{"old":true}\n')
    expect(await readdir(directory)).toEqual(['state.json'])
  })
})
