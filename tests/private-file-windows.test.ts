import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { execFileText } from '../src/exec-file.js'
import { restrictPrivateDirectory, restrictPrivateFile } from '../src/private-file.js'

const roots: string[] = []

function icacls(): string {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR
  if (systemRoot === undefined || !win32.isAbsolute(systemRoot)) throw new Error('Windows system directory is unavailable')
  return win32.join(systemRoot, 'System32', 'icacls.exe')
}

const UNTRUSTED = /Everyone|Authenticated Users|BUILTIN\\Users|CodexSandboxUsers|S-1-1-0/iu

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe.skipIf(process.platform !== 'win32')('real Windows private-file ACL cache and repair', () => {
  it('verifies a file once even though icacls changes its ctime, and repairs an external grant', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-mobile-acl-file-'))
    roots.push(root)
    const file = join(root, 'secret.json')
    await writeFile(file, '{}')

    await restrictPrivateFile(file)
    const afterFirst = await lstat(file)
    await restrictPrivateFile(file)
    const afterSecond = await lstat(file)
    // A second call must not spawn icacls again: a spawn would move ctime forward.
    expect(afterSecond.ctimeMs).toBe(afterFirst.ctimeMs)
    const { stdout: clean } = await execFileText(icacls(), [file], { timeout: 10_000 })
    expect(UNTRUSTED.test(clean)).toBe(false)

    await execFileText(icacls(), [file, '/grant', '*S-1-1-0:(F)'], { timeout: 10_000 })
    await restrictPrivateFile(file)
    const { stdout: repaired } = await execFileText(icacls(), [file], { timeout: 10_000 })
    expect(UNTRUSTED.test(repaired)).toBe(false)
    expect(repaired).not.toMatch(/\(I\)/u)
  })

  it('repairs a directory ACL after an external grant and restricts a moved-in child on the next pass', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-mobile-acl-dir-'))
    roots.push(root)
    const directory = join(root, 'private')
    const outside = join(root, 'outside.json')
    await mkdir(directory)
    await writeFile(outside, '{}')

    await restrictPrivateDirectory(directory, { recursive: false })
    const afterFirst = await lstat(directory)
    await restrictPrivateDirectory(directory, { recursive: false })
    const afterSecond = await lstat(directory)
    expect(afterSecond.ctimeMs).toBe(afterFirst.ctimeMs)

    await execFileText(icacls(), [directory, '/grant', '*S-1-1-0:(OI)(CI)(F)'], { timeout: 10_000 })
    await restrictPrivateDirectory(directory, { recursive: false })
    const { stdout: repaired } = await execFileText(icacls(), [directory], { timeout: 10_000 })
    expect(UNTRUSTED.test(repaired)).toBe(false)

    // A file created outside with an explicit broad grant and moved in after the
    // directory was already visited must still be restricted by the next pass.
    await execFileText(icacls(), [outside, '/grant', '*S-1-1-0:(F)'], { timeout: 10_000 })
    const moved = join(directory, 'moved.json')
    await rename(outside, moved)
    await restrictPrivateDirectory(directory)
    const { stdout: childAcl } = await execFileText(icacls(), [moved], { timeout: 10_000 })
    expect(UNTRUSTED.test(childAcl)).toBe(false)
  })
})
