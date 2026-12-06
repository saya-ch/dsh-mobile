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
    expect(names).not.toContain('devices.json')
  })

  it('gives each quarantine a distinct name, so a second one cannot overwrite the first', async () => {
    // The suffix used to be a timestamp; two quarantines in the same millisecond renamed onto the same path
    // and the second damaged copy replaced the first.
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-corrupt-names-'))
    directories.push(directory)

    for (let index = 0; index < 3; index += 1) {
      const file = join(directory, `state-${String(index)}.json`)
      await writeFile(file, Buffer.alloc(16, index))
      await new JsonDeviceStore(file).load()
    }

    const quarantined = (await readdir(directory)).filter(name => name.includes('.corrupt-'))
    expect(quarantined).toHaveLength(3)
    expect(new Set(quarantined).size).toBe(3)
  })
})
