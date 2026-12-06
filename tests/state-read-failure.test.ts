import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

/*
 * A read error is not corruption.
 *
 * An antivirus scan, a backup agent or a concurrent writer can hold a state file for a moment. Treating
 * that as a damaged file would rename a perfectly healthy `devices.json` out of the way, start with no
 * devices, and let the next pairing overwrite the path — so every existing pairing would be lost while the
 * file itself was fine. The store therefore separates "could not read" from "read and did not parse", and
 * only the second is quarantined.
 *
 * The read failure is injected here rather than produced with permissions, so the same case runs on
 * Windows and POSIX.
 */
const failNextRead = { value: false }

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (failNextRead.value) {
        failNextRead.value = false
        throw Object.assign(new Error('resource busy'), { code: 'EBUSY' })
      }
      return actual.readFile(...args)
    },
  }
})

const { JsonDeviceStore } = await import('../src/storage.js')

const directories: string[] = []

afterEach(async () => {
  failNextRead.value = false
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function seeded(): Promise<{ directory: string; file: string; before: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-readfail-'))
  directories.push(directory)
  const file = join(directory, 'devices.json')
  await writeFile(file, '{"version":2,"devices":[]}\n')
  return { directory, file, before: await readFile(file, 'utf8') }
}

describe('a state file that cannot be read', () => {
  it('is not quarantined, and the failure is reported as a read error', async () => {
    const { directory, file, before } = await seeded()

    failNextRead.value = true
    await expect(new JsonDeviceStore(file).load()).rejects.toThrow(/could not be read/u)

    // The whole point: the healthy file is still there, under its own name, unchanged.
    expect(await readdir(directory)).toEqual(['devices.json'])
    expect(await readFile(file, 'utf8')).toBe(before)
  })

  it('is still quarantined when the file reads fine but does not parse', async () => {
    // The contrast case, so the separation above cannot be satisfied by simply never quarantining.
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-parsefail-'))
    directories.push(directory)
    const file = join(directory, 'devices.json')
    await writeFile(file, Buffer.alloc(32, 0))

    await expect(new JsonDeviceStore(file).load()).resolves.toMatchObject({ devices: [] })
    const names = await readdir(directory)
    expect(names.some(name => name.startsWith('devices.json.corrupt-'))).toBe(true)
    // The fallback is written back so the next load answers the same way. Without it a second load would
    // find no file, take the ENOENT branch, and in the control store return `initiallyEnabled` — a
    // different answer, and a worse one when that default is `true`.
    expect(names).toContain('devices.json')
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ devices: [] })
  })

  it('gives each quarantine a distinct name, so a second one cannot overwrite the first', async () => {
    // The suffix used to be a timestamp; two quarantines in the same millisecond renamed onto the same path
    // and the second damaged copy replaced the first. Three separate files are not enough to catch that —
    // they were what the earlier version of this test used, and a timestamp suffix passed it, because three
    // different files are three different names regardless. The same file twice, in the same millisecond, is
    // the case that distinguishes them.
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-corrupt-names-'))
    directories.push(directory)
    const file = join(directory, 'devices.json')

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await writeFile(file, Buffer.alloc(16, attempt))
      await new JsonDeviceStore(file).load()
    }

    const quarantined = (await readdir(directory)).filter(name => name.includes('.corrupt-'))
    expect(quarantined).toHaveLength(3)
    expect(new Set(quarantined).size).toBe(3)
  })

  it('reports a quarantine through the plugin log as well as a Node warning', async () => {
    // The Node warning reaches stderr only; the plugin's own log is a Cordis exporter that never sees it, so
    // the one message explaining why every phone must pair again was invisible. The reporter is what makes
    // it visible, and nothing asserted that before.
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-reporter-'))
    directories.push(directory)
    const file = join(directory, 'devices.json')
    await writeFile(file, Buffer.alloc(16, 0))

    const reported: string[] = []
    const store = new JsonDeviceStore(file, 256, {
      warn: (form: string, ...args: unknown[]) => { reported.push(form + ' ' + args.map(String).join(' ')) },
    })
    await store.load()

    expect(reported).toHaveLength(1)
    expect(reported[0]).toContain('not valid JSON')
    expect(reported[0]).toContain('.corrupt-')
  })

  it('reads back the same empty state on a second load instead of a different answer', async () => {
    // The fallback is written back, so a second load must not take the ENOENT branch. For the control store
    // that branch returns `initiallyEnabled`, which is how a damaged file made activation fail outright.
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-idempotent-'))
    directories.push(directory)
    const file = join(directory, 'devices.json')
    await writeFile(file, Buffer.alloc(16, 0))

    const store = new JsonDeviceStore(file)
    await expect(store.load()).resolves.toMatchObject({ devices: [] })
    await expect(store.load()).resolves.toMatchObject({ devices: [] })
    // Only one quarantine file: the rewrite means the state is not damaged a second time.
    expect((await readdir(directory)).filter(name => name.includes('.corrupt-'))).toHaveLength(1)
  })
})
