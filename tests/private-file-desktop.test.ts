import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context, Logger, type Exporter } from '@deepseek-ai/cordis'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { inspect } from 'node:util'

const commands = vi.hoisted(() => ({
  exec: vi.fn(),
  chmod: vi.fn().mockResolvedValue(undefined),
  lstat: vi.fn(),
  readdir: vi.fn(),
}))
const nativeWhoami = 'C:\\Windows\\System32\\whoami.exe'
const nativeIcacls = 'C:\\Windows\\System32\\icacls.exe'
vi.mock('node:child_process', () => ({ execFile: commands.exec }))
vi.mock('node:fs/promises', () => ({
  chmod: commands.chmod,
  lstat: commands.lstat,
  readdir: commands.readdir,
}))

beforeEach(() => {
  vi.resetModules()
  vi.stubGlobal('process', {
    ...process,
    platform: 'win32',
    env: { ...process.env, SystemRoot: 'C:\\Windows', WINDIR: 'C:\\OtherWindows', PATH: 'C:\\Program Files\\Git\\usr\\bin' },
  })
  commands.exec.mockReset()
  commands.chmod.mockReset().mockResolvedValue(undefined)
  commands.lstat.mockReset().mockResolvedValue({ isDirectory: () => true, isSymbolicLink: () => false })
  commands.readdir.mockReset().mockResolvedValue([])
  commands.exec.mockImplementation((file, _args, _options, callback) => {
    callback(null, file === nativeWhoami ? '"desktop\\user","S-1-5-21-123-456-789-1001"\r\n' : '', '')
  })
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('Windows private files under a desktop execFile wrapper', () => {
  it('resolves a SID and still applies restrictive ACLs', async () => {
    const { restrictPrivateFile } = await import('../src/private-file.js')
    await restrictPrivateFile('fixture.json')
    expect(commands.chmod).toHaveBeenCalledWith('fixture.json', 0o600)
    expect(commands.exec).toHaveBeenLastCalledWith(nativeIcacls, expect.arrayContaining([
      'fixture.json', '/inheritance:r', '*S-1-5-21-123-456-789-1001:(F)', '/remove:g', '*S-1-1-0',
    ]), expect.objectContaining({ timeout: 10_000, windowsHide: true }), expect.any(Function))
    await restrictPrivateFile('second.json')
    expect(commands.exec.mock.calls.filter(call => call[0] === nativeWhoami)).toHaveLength(1)
  })

  it.each(['EPERM', 'EACCES', 'EBUSY'] as const)(
    'still applies the Windows ACL when chmod is refused with %s',
    async (code) => {
      // On Windows chmod only touches the read-only attribute and can fail for
      // reasons unrelated to access control; icacls is the protection boundary.
      commands.chmod.mockRejectedValueOnce(Object.assign(new Error(`chmod ${code}`), { code }))
      const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
      const { restrictPrivateFile, privateFileProtection } = await import('../src/private-file.js')
      await expect(restrictPrivateFile('fixture.json')).resolves.toBeUndefined()
      expect(commands.chmod).toHaveBeenCalledWith('fixture.json', 0o600)
      expect(commands.exec).toHaveBeenLastCalledWith(nativeIcacls, expect.arrayContaining([
        'fixture.json', '/inheritance:r', '*S-1-5-21-123-456-789-1001:(F)', '/remove:g', '*S-1-1-0',
      ]), expect.objectContaining({ timeout: 10_000, windowsHide: true }), expect.any(Function))
      expect(privateFileProtection()).toEqual({ degraded: false })
      expect(warning).not.toHaveBeenCalled()
    },
  )

  it('keeps a non-Windows chmod refusal fatal and does not run Windows ACL tools', async () => {
    vi.stubGlobal('process', { ...process, platform: 'linux' })
    const failure = Object.assign(new Error('chmod denied'), { code: 'EPERM' })
    commands.chmod.mockRejectedValueOnce(failure)
    const { restrictPrivateFile } = await import('../src/private-file.js')
    await expect(restrictPrivateFile('fixture.json')).rejects.toBe(failure)
    expect(commands.exec).not.toHaveBeenCalled()
  })

  it('still fails closed on Windows when chmod fails for an unexpected reason', async () => {
    const failure = Object.assign(new Error('missing file'), { code: 'ENOENT' })
    commands.chmod.mockRejectedValueOnce(failure)
    const { restrictPrivateFile } = await import('../src/private-file.js')
    await expect(restrictPrivateFile('fixture.json')).rejects.toBe(failure)
    expect(commands.exec).not.toHaveBeenCalled()
  })

  it('still applies the Windows directory ACL when chmod is refused with EPERM', async () => {
    commands.chmod.mockRejectedValueOnce(Object.assign(new Error('chmod denied'), { code: 'EPERM' }))
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const { restrictPrivateDirectory, privateFileProtection } = await import('../src/private-file.js')
    await expect(restrictPrivateDirectory('private-dir')).resolves.toBeUndefined()
    expect(commands.chmod).toHaveBeenCalledWith('private-dir', 0o700)
    expect(commands.exec).toHaveBeenLastCalledWith(nativeIcacls, expect.arrayContaining([
      'private-dir', '/inheritance:r', '*S-1-5-21-123-456-789-1001:(OI)(CI)(F)', '/remove:g', '*S-1-1-0',
    ]), expect.objectContaining({ timeout: 10_000, windowsHide: true }), expect.any(Function))
    expect(privateFileProtection()).toEqual({ degraded: false })
    expect(warning).not.toHaveBeenCalled()
  })

  it('rejects an invalid SID without running icacls and retries on the next request', async () => {
    commands.exec.mockImplementationOnce((_file, _args, _options, callback) => callback(null, 'invalid SID', ''))
    const { restrictPrivateFile } = await import('../src/private-file.js')
    await expect(restrictPrivateFile('fixture.json')).rejects.toMatchObject({ stage: 'sid-query', code: 'WINDOWS_USER_SID_INVALID' })
    expect(commands.exec).toHaveBeenCalledTimes(1)
    await expect(restrictPrivateFile('fixture.json')).resolves.toBeUndefined()
    expect(commands.exec).toHaveBeenCalledTimes(3)
  })

  it('does not report success when applying the ACL fails', async () => {
    commands.exec.mockImplementation((file, _args, _options, callback) => {
      callback(file === nativeIcacls ? new Error('ACL denied') : null, '"user","S-1-5-21-123"', '')
    })
    const { restrictPrivateFile } = await import('../src/private-file.js')
    await expect(restrictPrivateFile('fixture.json')).rejects.toMatchObject({ stage: 'acl-apply' })
  })

  it('fails closed if Windows does not identify its system directory', async () => {
    vi.stubGlobal('process', { ...process, platform: 'win32', env: { PATH: 'C:\\Program Files\\Git\\usr\\bin' } })
    const { restrictPrivateFile } = await import('../src/private-file.js')
    await expect(restrictPrivateFile('fixture.json')).rejects.toMatchObject({ stage: 'sid-query', code: 'WINDOWS_SYSTEM_ROOT_UNAVAILABLE' })
    expect(commands.exec).not.toHaveBeenCalled()
  })

  it('shares a delayed SID query and does not apply ACLs before its result arrives', async () => {
    let completeSid: (() => void) | undefined
    commands.exec.mockImplementation((file, _args, _options, callback) => {
      if (file === nativeWhoami) {
        completeSid = () => callback(null, '"user","S-1-5-21-123"', '')
      } else callback(null, '', '')
    })
    const { restrictPrivateFile } = await import('../src/private-file.js')
    let settled = 0
    const first = restrictPrivateFile('first.json').then(() => { settled++ })
    const second = restrictPrivateFile('second.json').then(() => { settled++ })
    await vi.waitFor(() => expect(completeSid).toBeTypeOf('function'))
    expect(commands.exec.mock.calls.filter(call => call[0] === nativeWhoami)).toHaveLength(1)
    expect(commands.exec.mock.calls.filter(call => call[0] === nativeIcacls)).toHaveLength(0)
    expect(settled).toBe(0)
    completeSid!()
    await Promise.all([first, second])
    expect(settled).toBe(2)
    expect(commands.exec.mock.calls.filter(call => call[0] === nativeIcacls)).toHaveLength(2)
  })

  it.each([
    { tool: nativeWhoami, stage: 'sid-query' },
    { tool: nativeIcacls, stage: 'acl-apply' },
  ] as const)('attributes a $stage timeout and preserves safe machine fields and duration', async ({ tool, stage }) => {
    const raw = Object.assign(new Error('command timed out with private arguments'), {
      code: null, signal: 'SIGTERM', killed: true,
    })
    let failCommand: (() => void) | undefined
    commands.exec.mockImplementation((file, _args, _options, callback) => {
      if (file === tool) failCommand = () => callback(raw, '', '')
      else callback(null, '"user","S-1-5-21-123"', '')
    })
    const now = vi.spyOn(performance, 'now').mockReturnValue(100)
    const { restrictPrivateFile } = await import('../src/private-file.js')
    const task = restrictPrivateFile('fixture.json')
    await vi.waitFor(() => expect(failCommand).toBeTypeOf('function'))
    now.mockReturnValue(250)
    failCommand!()
    await expect(task).rejects.toMatchObject({
      name: 'PrivateFilePermissionError', stage, elapsedMs: 150,
      code: null, signal: 'SIGTERM', killed: true,
      cause: { code: null, signal: 'SIGTERM', killed: true },
    })
    expect(commands.exec).toHaveBeenCalledWith(tool, expect.any(Array), expect.objectContaining({ timeout: 10_000 }), expect.any(Function))
  })

  it('shares one refused SID query and degrades both waiting files instead of failing them', async () => {
    let failSid: (() => void) | undefined
    commands.exec.mockImplementationOnce((_file, _args, _options, callback) => {
      failSid = () => callback(Object.assign(new Error('SID unavailable'), { code: 'EACCES' }), '', '')
    })
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const { restrictPrivateFile, privateFileProtection } = await import('../src/private-file.js')
    const first = restrictPrivateFile('first.json')
    const second = restrictPrivateFile('second.json')
    const results = Promise.allSettled([first, second])
    await vi.waitFor(() => expect(failSid).toBeTypeOf('function'))
    failSid!()
    // `whoami` is the first Windows tool this module runs, so a host that blocks it
    // never reaches the ACL step. Both waiters see the refusal and store their file
    // with inherited access rather than failing the whole setup.
    expect(await results).toEqual([
      { status: 'fulfilled', value: undefined },
      { status: 'fulfilled', value: undefined },
    ])
    expect(privateFileProtection()).toMatchObject({ degraded: true, stage: 'sid-query', code: 'EACCES' })
    expect(commands.exec).toHaveBeenCalledTimes(1)
    // The refusal is recorded once, not once per file.
    expect(warning).toHaveBeenCalledTimes(1)
    // The failed resolution is not cached, so the next file asks again.
    await expect(restrictPrivateFile('retry.json')).resolves.toBeUndefined()
    expect(commands.exec.mock.calls.filter(call => call[0] === nativeWhoami)).toHaveLength(2)
  })

  it('records a numeric ACL denial and reuses the resolved SID when the ACL is retried', async () => {
    let denied = true
    commands.exec.mockImplementation((file, _args, _options, callback) => {
      const failure = file === nativeIcacls && denied ? Object.assign(new Error('ACL command failed'), { code: 5 }) : null
      if (file === nativeIcacls) denied = false
      callback(failure, '"user","S-1-5-21-123"', '')
    })
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const { restrictPrivateFile, privateFileProtection } = await import('../src/private-file.js')
    // icacls exit code 5 is a denial. The file is still written — a plugin that will
    // not start protects nothing — and the record says the access list is missing.
    await expect(restrictPrivateFile('fixture.json')).resolves.toBeUndefined()
    expect(privateFileProtection()).toMatchObject({ degraded: true, stage: 'acl-apply', code: 5 })
    // The retry still goes to the tool, and still reuses the SID it already resolved.
    await expect(restrictPrivateFile('fixture.json')).resolves.toBeUndefined()
    expect(commands.exec.mock.calls.filter(call => call[0] === nativeWhoami)).toHaveLength(1)
    expect(commands.exec.mock.calls.filter(call => call[0] === nativeIcacls)).toHaveLength(2)
    expect(warning).toHaveBeenCalledTimes(1)
  })

  it('still fails when the ACL tool times out rather than being refused', async () => {
    commands.exec.mockImplementation((file, _args, _options, callback) => {
      const failure = file === nativeIcacls
        ? Object.assign(new Error('command timed out'), { code: null, killed: true, signal: 'SIGTERM' })
        : null
      callback(failure, '"user","S-1-5-21-123"', '')
    })
    const { restrictPrivateFile, privateFileProtection } = await import('../src/private-file.js')
    // A hung machine is not a host that forbids the access list; hiding it would be
    // the same mistake as reporting a cancellation as a fault, in reverse.
    await expect(restrictPrivateFile('fixture.json')).rejects.toMatchObject({ stage: 'acl-apply', killed: true })
    expect(privateFileProtection().degraded).toBe(false)
  })

  it('retains no raw path, SID argument or tool output when the ACL is refused', async () => {
    const sensitive = 'SECRET-SID-TOKEN-and-private-path'
    const raw = Object.assign(new Error(sensitive), {
      code: 'EACCES', signal: null, killed: false,
      cmd: sensitive, stdout: sensitive, stderr: sensitive,
      cause: new Error(sensitive),
    })
    commands.exec.mockImplementation((file, _args, _options, callback) => {
      callback(file === nativeIcacls ? raw : null, '"user","S-1-5-21-123"', '')
    })
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const { restrictPrivateFile, privateFileProtection } = await import('../src/private-file.js')
    // A refusal is a host that will not apply the access list, so the file is still
    // written. What must not happen is the refusal carrying private data anywhere it
    // is retained, logged or shown.
    await expect(restrictPrivateFile(sensitive)).resolves.toBeUndefined()
    const record = privateFileProtection()
    expect(record).toMatchObject({ degraded: true, stage: 'acl-apply', code: 'EACCES' })
    expect(inspect(record, { depth: 10 })).not.toContain(sensitive)
    expect(JSON.stringify(record)).not.toContain(sensitive)
    const raised = warning.mock.calls.map(call => JSON.stringify(call)).join('\n')
    expect(raised).toContain('DSH_MOBILE_PRIVATE_FILE_UNPROTECTED')
    expect(raised).not.toContain(sensitive)

    const context = new Context()
    const messages: string[] = []
    const exporter: Exporter = {
      colors: false, levels: { default: 3 },
      export(message) { messages.push(Logger.format(exporter, message)) },
    }
    const remove = context.logger.exporter(exporter)
    try {
      context.logger('private-file-fixture').error(privateFileProtection())
      expect(messages.join('\n')).toContain('acl-apply')
      expect(messages.join('\n')).not.toContain(sensitive)
    } finally { await remove(); await context.fiber.dispose() }
  })

  it('drops untrusted error fields that are not bounded machine codes', async () => {
    const sensitive = 'S-1-5-21-private-token'
    const raw = Object.assign(new Error(sensitive), { code: sensitive, signal: sensitive, killed: sensitive })
    commands.exec.mockImplementationOnce((_file, _args, _options, callback) => callback(raw, '', ''))
    const { restrictPrivateFile } = await import('../src/private-file.js')
    const result = await restrictPrivateFile('fixture.json').catch((error: unknown) => error)
    expect(result).toMatchObject({ stage: 'sid-query', code: undefined, signal: undefined, killed: undefined })
    expect(inspect(result, { depth: 10 })).not.toContain(sensitive)
  })

  it('does not invoke error field getters or retain inherited fields', async () => {
    const inherited = { code: 'EACCES', signal: 'SIGTERM', killed: true }
    const raw: object = Object.create(inherited)
    const getter = vi.fn(() => { throw new Error('secret error field') })
    Object.defineProperty(raw, 'code', { get: getter })
    commands.exec.mockImplementationOnce((_file, _args, _options, callback) => callback(raw, '', ''))
    const { restrictPrivateFile } = await import('../src/private-file.js')
    await expect(restrictPrivateFile('fixture.json')).rejects.toMatchObject({
      stage: 'sid-query', code: undefined, signal: undefined, killed: undefined,
    })
    expect(getter).not.toHaveBeenCalled()
  })

  it('reports the failed phase when a host error refuses inspection', async () => {
    const raw = new Proxy({}, { ownKeys() { throw new Error('secret inspection failure') } })
    commands.exec.mockImplementationOnce((_file, _args, _options, callback) => callback(raw, '', ''))
    const { restrictPrivateFile } = await import('../src/private-file.js')
    const result = await restrictPrivateFile('fixture.json').catch((error: unknown) => error)
    expect(result).toMatchObject({ stage: 'sid-query', code: undefined })
    expect(inspect(result, { depth: 10 })).not.toContain('secret inspection failure')
  })

  it('caches a verified Windows file ACL by identity and retries changed or refused files', async () => {
    const file = 'cached.json'
    const stats = new Map<string, Record<string, unknown>>()
    const identity = (version: number): Record<string, unknown> => ({
      isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false,
      dev: 1, ino: 7, size: 1, mtimeMs: version, ctimeMs: version, birthtimeMs: 1,
    })
    stats.set(file, identity(1))
    commands.lstat.mockImplementation(async (path: string) => stats.get(path)
      ?? { isDirectory: () => true, isSymbolicLink: () => false })
    const icaclsCalls = () => commands.exec.mock.calls.filter(call => call[0] === nativeIcacls).length
    const { restrictPrivateFile } = await import('../src/private-file.js')

    await restrictPrivateFile(file)
    await restrictPrivateFile(file)
    expect(icaclsCalls()).toBe(1)
    // An unchanged, already-verified file skips both icacls and chmod.
    expect(commands.chmod).toHaveBeenCalledTimes(1)

    // An ACL edit or file replacement changes the identity and forces verification again.
    stats.set(file, identity(2))
    await restrictPrivateFile(file)
    expect(icaclsCalls()).toBe(2)

    // A refusal is never cached: the next call must try icacls again.
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    commands.exec.mockImplementation((tool, _args, _options, callback) => {
      callback(tool === nativeIcacls ? Object.assign(new Error('ACL denied'), { code: 5 }) : null,
        '"user","S-1-5-21-123"', '')
    })
    stats.set(file, identity(3))
    await expect(restrictPrivateFile(file)).resolves.toBeUndefined()
    expect(icaclsCalls()).toBe(3)
    expect(warning).toHaveBeenCalledTimes(1)

    commands.exec.mockImplementation((tool, _args, _options, callback) => {
      callback(null, tool === nativeWhoami ? '"user","S-1-5-21-123"' : '', '')
    })
    await restrictPrivateFile(file)
    expect(icaclsCalls()).toBe(4)
    await restrictPrivateFile(file)
    expect(icaclsCalls()).toBe(4)
  })

  it('promotes a verified temporary file only when the target preserves its stable identity', async () => {
    const parent = 'private-dir'
    const temporary = join(parent, 'state.tmp')
    const final = join(parent, 'state.json')
    const fileStat = (ino: number, version = 1): Record<string, unknown> => ({
      isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false,
      dev: 2, ino, size: version * 4, mtimeMs: version, ctimeMs: version, birthtimeMs: 1,
    })
    const stats = new Map<string, Record<string, unknown>>([[temporary, fileStat(11, 1)]])
    commands.lstat.mockImplementation(async (path: string) => stats.get(path)
      ?? { isDirectory: () => true, isSymbolicLink: () => false })
    const icaclsCalls = () => commands.exec.mock.calls.filter(call => call[0] === nativeIcacls).length
    const { promotePrivateFileProtection, restrictPrivateFile } = await import('../src/private-file.js')

    await restrictPrivateFile(temporary)
    expect(icaclsCalls()).toBe(1)

    // After rename and subsequent content write, dev/ino/birthtimeMs still match even
    // though size/mtimeMs/ctimeMs moved: promotion records the target's new metadata.
    stats.set(final, fileStat(11, 2))
    await promotePrivateFileProtection(temporary, final)
    await restrictPrivateFile(final)
    expect(icaclsCalls()).toBe(1)

    // A mismatched inode refuses promotion and clears any stale target cache entry.
    stats.set(temporary, fileStat(12, 1))
    await restrictPrivateFile(temporary)
    expect(icaclsCalls()).toBe(2)
    stats.set(final, fileStat(99, 1))
    await promotePrivateFileProtection(temporary, final)
    await restrictPrivateFile(final)
    expect(icaclsCalls()).toBe(3)

    // Re-seed target as verified, then attempt promotion from a symlinked target.
    stats.set(temporary, fileStat(13, 1))
    await restrictPrivateFile(temporary)
    expect(icaclsCalls()).toBe(4)
    stats.set(final, { ...fileStat(13, 1), isSymbolicLink: () => true })
    await promotePrivateFileProtection(temporary, final)
    stats.set(final, fileStat(13, 1))
    await restrictPrivateFile(final)
    expect(icaclsCalls()).toBe(5)

    // A refused temporary file clears any stale target entry instead of promoting.
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    stats.set(temporary, fileStat(14, 1))
    commands.exec.mockImplementation((tool, _args, _options, callback) => {
      callback(tool === nativeIcacls ? Object.assign(new Error('ACL denied'), { code: 5 }) : null,
        '"user","S-1-5-21-123"', '')
    })
    await restrictPrivateFile(temporary)
    expect(icaclsCalls()).toBe(6)
    expect(warning).toHaveBeenCalledTimes(1)
    commands.exec.mockImplementation((tool, _args, _options, callback) => {
      callback(null, tool === nativeWhoami ? '"user","S-1-5-21-123"' : '', '')
    })
    stats.set(final, fileStat(14, 1))
    await promotePrivateFileProtection(temporary, final)
    await restrictPrivateFile(final)
    expect(icaclsCalls()).toBe(7)
  })

  it('refuses to cache a file or directory replaced while icacls was running', async () => {
    const file = 'raced.json'
    const directory = 'raced-dir'
    const fileStat = (ino: number): Record<string, unknown> => ({
      isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false,
      dev: 1, ino, size: 4, mtimeMs: 1, ctimeMs: 1, birthtimeMs: 1,
    })
    const dirStat = (ino: number): Record<string, unknown> => ({
      isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false,
      dev: 1, ino, ctimeMs: 1, birthtimeMs: 1,
    })
    const stats = new Map<string, Record<string, unknown>>([
      [file, fileStat(10)],
      [directory, dirStat(20)],
    ])
    commands.lstat.mockImplementation(async (path: string) => stats.get(path)
      ?? { isDirectory: () => true, isSymbolicLink: () => false })
    commands.exec.mockImplementation((tool, args, _options, callback) => {
      if (tool === nativeIcacls) {
        if (args[0] === file && (stats.get(file)!.ino as number) === 10) stats.set(file, fileStat(11))
        if (args[0] === directory && (stats.get(directory)!.ino as number) === 20) stats.set(directory, dirStat(21))
      }
      callback(null, tool === nativeWhoami ? '"user","S-1-5-21-123"' : '', '')
    })
    const icaclsCalls = () => commands.exec.mock.calls.filter(call => call[0] === nativeIcacls).length
    const { restrictPrivateDirectory, restrictPrivateFile } = await import('../src/private-file.js')

    await restrictPrivateFile(file)
    await restrictPrivateFile(file)
    expect(icaclsCalls()).toBe(2)

    await restrictPrivateDirectory(directory, { recursive: false })
    await restrictPrivateDirectory(directory, { recursive: false })
    expect(icaclsCalls()).toBe(4)
  })

  it.each([
    ['SYSTEMROOT', 'C:\\AltRoot'],
    ['WINDIR', 'C:\\WinDir'],
    ['windir', 'C:\\LowerWinDir'],
  ] as const)('falls back to %s when SystemRoot is unset', async (envKey, rootPath) => {
    vi.stubGlobal('process', { ...process, platform: 'win32', env: { [envKey]: rootPath } })
    const whoami = `${rootPath}\\System32\\whoami.exe`
    const icacls = `${rootPath}\\System32\\icacls.exe`
    commands.exec.mockImplementation((file, _args, _options, callback) => {
      callback(null, file === whoami ? '"desktop\\user","S-1-5-21-123-456-789-1001"\r\n' : '', '')
    })
    const { restrictPrivateFile } = await import('../src/private-file.js')
    await restrictPrivateFile('fixture.json')
    expect(commands.exec).toHaveBeenNthCalledWith(
      1,
      whoami,
      expect.any(Array),
      expect.any(Object),
      expect.any(Function),
    )
    expect(commands.exec).toHaveBeenNthCalledWith(
      2,
      icacls,
      expect.any(Array),
      expect.any(Object),
      expect.any(Function),
    )
  })

  it('still visits existing children when a directory was only protected non-recursively', async () => {
    const parent = 'mixed-dir'
    const child = join(parent, 'old.json')
    const added = join(parent, 'added.json')
    const dirStat = { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, dev: 3, ino: 20, ctimeMs: 1, birthtimeMs: 1 }
    const childStat = {
      isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false,
      dev: 3, ino: 21, size: 2, mtimeMs: 1, ctimeMs: 1, birthtimeMs: 1,
    }
    const addedStat = { ...childStat, ino: 22 }
    const stats = new Map<string, Record<string, unknown>>([[parent, dirStat], [child, childStat]])
    commands.lstat.mockImplementation(async (path: string) => stats.get(path)
      ?? { isDirectory: () => true, isSymbolicLink: () => false })
    commands.readdir.mockResolvedValue(['old.json'])
    const icaclsCalls = () => commands.exec.mock.calls.filter(call => call[0] === nativeIcacls).length
    const { restrictPrivateDirectory } = await import('../src/private-file.js')

    await restrictPrivateDirectory(parent, { recursive: false })
    expect(icaclsCalls()).toBe(1)
    expect(commands.readdir).not.toHaveBeenCalled()

    await restrictPrivateDirectory(parent)
    expect(icaclsCalls()).toBe(2)
    expect(commands.readdir).toHaveBeenCalledTimes(1)

    // A recursive pass still walks children, but already-verified files skip icacls.
    await restrictPrivateDirectory(parent)
    expect(icaclsCalls()).toBe(2)
    expect(commands.readdir).toHaveBeenCalledTimes(2)

    // A child added after the earlier pass is discovered and restricted instead of
    // being assumed covered by a stale recursive directory entry.
    stats.set(added, addedStat)
    commands.readdir.mockResolvedValue(['old.json', 'added.json'])
    await restrictPrivateDirectory(parent)
    expect(icaclsCalls()).toBe(3)
    expect(commands.readdir).toHaveBeenCalledTimes(3)
  })

  it('re-restricts a directory when its change time moves after an ACL edit', async () => {
    const parent = 'edited-dir'
    const stats = new Map<string, Record<string, unknown>>()
    const dirStat = (ctimeMs: number): Record<string, unknown> => ({
      isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false,
      dev: 4, ino: 30, ctimeMs, birthtimeMs: 1,
    })
    stats.set(parent, dirStat(10))
    commands.lstat.mockImplementation(async (path: string) => stats.get(path)
      ?? { isDirectory: () => true, isSymbolicLink: () => false })
    commands.exec.mockImplementation((tool, args, _options, callback) => {
      if (tool === nativeWhoami) {
        callback(null, '"user","S-1-5-21-123"', '')
        return
      }
      // icacls updates the target's ctime; a second spawn must see the new value.
      if (String(args[0]) === parent) stats.set(parent, dirStat((stats.get(parent)!.ctimeMs as number) + 1))
      callback(null, '', '')
    })
    const icaclsCalls = () => commands.exec.mock.calls.filter(call => call[0] === nativeIcacls).length
    const { restrictPrivateDirectory } = await import('../src/private-file.js')

    await restrictPrivateDirectory(parent, { recursive: false })
    await restrictPrivateDirectory(parent, { recursive: false })
    expect(icaclsCalls()).toBe(1)

    // An external ACL edit changes only the directory ctime, not dev/ino/birthtime.
    stats.set(parent, dirStat(50))
    await restrictPrivateDirectory(parent, { recursive: false })
    expect(icaclsCalls()).toBe(2)
    await restrictPrivateDirectory(parent, { recursive: false })
    expect(icaclsCalls()).toBe(2)
  })
})
