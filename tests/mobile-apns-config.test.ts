import { createHash, generateKeyPairSync } from 'node:crypto'
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileText } from '../src/exec-file.js'
import { ApnsConfigStore, apnsConfigFingerprint, describeApnsConfig, prepareApnsConfig } from '../src/mobile-push/apns-config.js'
import { ApnsAdminError, type ApnsAdminUpdate } from '../src/mobile-push/apns-contracts.js'
import { apnsPrivateFilePresence, deleteApnsPrivateFile, readApnsPrivateFile, writeApnsPrivateFile } from '../src/mobile-push/apns-private-io.js'
import { boundedSnapshot, createCustomPushSource, guardDeliveryIntent, sourceId } from '../src/mobile-push/delivery-core.js'

const input = { teamId: 'TEAMABC123', keyId: 'KEYABCD123', bundleId: 'io.example.app', environment: 'auto' } as const
const winConfigTimeout = process.platform === 'win32' ? 45_000 : undefined
const fixtureKey = (namedCurve: string) => String(generateKeyPairSync('ec', { namedCurve }).privateKey.export({ type: 'pkcs8', format: 'pem' }))
const p8 = fixtureKey('prime256v1')

describe('private APNs configuration', () => {
  let root: string
  let file: string
  let store: ApnsConfigStore

  beforeEach(async () => {
    root = await mkdtemp(join(await realpath(tmpdir()), 'mobile-apns-config-'))
    file = join(root, 'mobile-push', 'apns-config.json')
    store = new ApnsConfigStore(file)
  })
  afterEach(async () => { await rm(root, { recursive: true, force: true }) })

  it('persists private PKCS#8, preserves the key on blank updates, and redacts status', async () => {
    expect(await store.load()).toBeUndefined()
    expect(describeApnsConfig()).toEqual({ configured: false, hasPrivateKey: false })
    const config = prepareApnsConfig({ ...input, p8PrivateKey: `  ${p8.replaceAll('\n', '\r\n')}  ` })
    await store.save(config)
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(await store.load()).toEqual({ ...input, version: 1, p8PrivateKey: p8 })
    expect(describeApnsConfig(config)).toEqual({ ...input, configured: true, hasPrivateKey: true })
    expect(prepareApnsConfig(input, config).p8PrivateKey).toBe(p8)
    const updated = prepareApnsConfig({ ...input, environment: 'sandbox', p8PrivateKey: '' }, config)
    await store.save(updated)
    expect(await store.load()).toEqual({ ...config, environment: 'sandbox' })
    expect(apnsConfigFingerprint(updated)).toBe(createHash('sha256').update('["TEAMABC123","KEYABCD123","io.example.app"]').digest('hex'))
    await store.delete()
    await store.delete()
    expect(await store.load()).toBeUndefined()
  }, winConfigTimeout)

  it('rejects unknown, malformed, and wrong-format credentials without overwriting prior bytes', async () => {
    const config = prepareApnsConfig({ ...input, p8PrivateKey: p8 })
    await store.save(config)
    const prior = await readFile(file)
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' })
    const sec1 = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'sec1', format: 'pem' })
    for (const key of ['not a PEM', String(rsa), String(sec1), fixtureKey('secp384r1'), `${p8}${p8}`, 'x'.repeat(64_000)]) {
      expect(() => prepareApnsConfig({ ...input, p8PrivateKey: key }, config)).toThrow('apns_private_key_invalid')
      await expect(store.save({ ...config, p8PrivateKey: key })).rejects.toMatchObject({ code: 'apns_private_key_invalid' })
    }
    expect(() => prepareApnsConfig(input)).toThrow('apns_private_key_required')
    expect(() => prepareApnsConfig({ ...input, p8PrivateKey: '' })).toThrow('apns_private_key_required')
    for (const invalid of [
      { ...input, surprise: 'ignored?' }, { ...input, teamId: 'bad' },
      { ...input, bundleId: 'x\ny' }, { ...input, environment: 'custom' },
    ]) expect(() => prepareApnsConfig(invalid as ApnsAdminUpdate, config)).toThrow('apns_config_invalid')
    await expect(store.save({ ...config, extra: 'ignored?' } as typeof config)).rejects.toMatchObject({ code: 'apns_config_invalid' })
    expect(await readFile(file)).toEqual(prior)
  }, winConfigTimeout)

  it('distinguishes malformed or oversized private files from absence without echoing data', async () => {
    const config = prepareApnsConfig({ ...input, p8PrivateKey: p8 })
    await store.save(config)
    for (const bytes of ['malformed-private-value', JSON.stringify({ ...config, extra: 1 }), 'x'.repeat(64_000)]) {
      await writeFile(file, bytes)
      await expect(store.load()).rejects.toEqual(new ApnsAdminError('apns_admin_unavailable'))
    }
  }, winConfigTimeout)

  it('permits a larger private ledger without raising the credential file limit', async () => {
    const config = prepareApnsConfig({ ...input, p8PrivateKey: p8 })
    const ledger = join(root, 'mobile-push', 'apns-registrations.json')
    const limit = 4 * 1024 * 1024
    const contents = JSON.stringify({ registrations: Array.from({ length: 256 }, (_, id) => ({ id, tag: '界'.repeat(30) })) })
    const size = Buffer.byteLength(contents)
    expect(size).toBeGreaterThan(16 * 1024)
    await writeApnsPrivateFile(ledger, contents, limit)
    expect(await readApnsPrivateFile(ledger, size)).toBe(contents)
    await expect(readApnsPrivateFile(ledger, size - 1)).rejects.toThrow('apns_admin_unavailable')
    await expect(writeApnsPrivateFile(ledger, contents, size - 1)).rejects.toThrow('apns_admin_unavailable')
    await expect(readApnsPrivateFile(ledger, Infinity)).rejects.toThrow('apns_admin_unavailable')
    await expect(readApnsPrivateFile(ledger, limit + 1)).rejects.toThrow('apns_admin_unavailable')
    expect(await readApnsPrivateFile(ledger, limit)).toBe(contents)

    // This would parse as a valid configuration if the store used the registry's ceiling.
    await writeApnsPrivateFile(file, `${JSON.stringify(config)}${' '.repeat(16 * 1024)}`, limit)
    await expect(store.load()).rejects.toThrow('apns_admin_unavailable')
  }, winConfigTimeout)

  it.skipIf(process.platform === 'win32')('rejects linked ancestors, linked targets, broad modes and nonfiles', async () => {
    const config = prepareApnsConfig({ ...input, p8PrivateKey: p8 })
    const rejectAll = async (candidate: ApnsConfigStore) => {
      await expect(candidate.load()).rejects.toThrow('apns_admin_unavailable')
      await expect(candidate.save(config)).rejects.toThrow('apns_admin_unavailable')
      await expect(candidate.delete()).rejects.toThrow('apns_admin_unavailable')
    }
    await store.save(config)
    const dirLink = join(root, 'linked-parent')
    await symlink(join(root, 'mobile-push'), dirLink)
    await rejectAll(new ApnsConfigStore(join(dirLink, 'apns-config.json')))
    const original = await readFile(file)
    const fileLink = join(root, 'linked-leaf')
    await symlink(file, fileLink)
    await rejectAll(new ApnsConfigStore(fileLink))
    const hardLink = join(root, 'hard-linked-leaf')
    await link(file, hardLink)
    await rejectAll(new ApnsConfigStore(hardLink))
    await rm(hardLink)
    await chmod(file, 0o644)
    await rejectAll(store)
    await chmod(file, 0o600)
    const folder = join(root, 'not-a-file')
    await mkdir(folder)
    await rejectAll(new ApnsConfigStore(folder))
    expect(await readFile(file)).toEqual(original)
  })

  it.skipIf(process.platform === 'win32').each(['read', 'write', 'delete'] as const)('rejects private %s under a nonsticky group-writable ancestor', async operation => {
    const config = prepareApnsConfig({ ...input, p8PrivateKey: p8 })
    await store.save(config)
    const prior = await readFile(file)
    await chmod(root, 0o775)
    const perform = {
      read: () => store.load().then(() => undefined),
      write: () => store.save({ ...config, environment: 'sandbox' }),
      delete: () => store.delete(),
    }[operation]
    await expect(perform()).rejects.toThrow('apns_admin_unavailable')
    expect(await readFile(file)).toEqual(prior)
  })

  it.skipIf(process.platform === 'win32')('allows sticky shared ancestors, not a shared direct private parent', async () => {
    const config = prepareApnsConfig({ ...input, p8PrivateKey: p8 })
    await chmod(root, 0o1777)
    await store.save(config)
    expect(await store.load()).toEqual(config)
    await chmod(dirname(file), 0o1755)
    await expect(store.load()).rejects.toThrow('apns_admin_unavailable')
  })

  it.skipIf(process.platform === 'win32')('does not treat any existing leaf in a shared directory as absent consent', async () => {
    await mkdir(dirname(file))
    await chmod(dirname(file), 0o775)
    await expect(apnsPrivateFilePresence(file)).resolves.toBe('absent')

    const opaque = join(dirname(file), 'opaque')
    await writeFile(opaque, 'not valid JSON', { mode: 0o000 })
    await expect(apnsPrivateFilePresence(opaque)).resolves.toBe('present')
    await link(opaque, file)
    await expect(apnsPrivateFilePresence(file)).resolves.toBe('present')
    await rm(file)
    await symlink(join(dirname(file), 'missing-target'), file)
    await expect(apnsPrivateFilePresence(file)).resolves.toBe('present')
    await expect(apnsPrivateFilePresence(join(file, 'nested'))).resolves.toBe('unavailable')
    await expect(apnsPrivateFilePresence(join(opaque, 'nested'))).resolves.toBe('unavailable')
    const folder = join(dirname(file), 'not-a-file')
    await mkdir(folder)
    await expect(apnsPrivateFilePresence(folder)).resolves.toBe('present')
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('does not turn a permission failure into absent consent', async () => {
    const directory = dirname(file)
    await mkdir(directory)
    await chmod(directory, 0o000)
    try {
      await expect(lstat(file)).rejects.toMatchObject({ code: 'EACCES' })
      await expect(apnsPrivateFilePresence(file)).resolves.toBe('unavailable')
    } finally { await chmod(directory, 0o700) }
  })

  it.skipIf(process.platform === 'win32')('does not infer absent consent when a checked parent disappears during lookup', async () => {
    const directory = dirname(file)
    const movedDirectory = join(root, 'moved')
    await mkdir(directory, { mode: 0o700 })
    await writeFile(file, 'existing registry bytes', { mode: 0o600 })
    // Move the real directory immediately after lstat observes it, without racing a timer.
    let moved = false
    vi.resetModules()
    vi.doMock('node:fs/promises', async importOriginal => {
      const fs = await importOriginal<typeof import('node:fs/promises')>()
      return { ...fs, lstat: async (path: string) => {
        const entry = await fs.lstat(path)
        if (path === directory && !moved) {
          await rename(directory, movedDirectory)
          moved = true
        }
        return entry
      } }
    })
    try {
      const io = await import('../src/mobile-push/apns-private-io.js')
      const presence = await io.apnsPrivateFilePresence(file)
      expect(await readFile(join(movedDirectory, 'apns-config.json'), 'utf8')).toBe('existing registry bytes')
      expect(presence).toBe('unavailable')
    } finally {
      vi.doUnmock('node:fs/promises')
      vi.resetModules()
    }
  })

  it.skipIf(process.platform === 'win32')('does not reject Windows ancestors for synthetic writable mode bits', async () => {
    // Simulate only Windows platform selection and normal libuv directory mode bits with
    // a real missing leaf. This does not simulate or test a Windows ACL.
    const directory = dirname(file)
    await mkdir(directory)
    await chmod(directory, 0o777)
    expect((await lstat(directory)).mode & 0o1777).toBe(0o777)
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    vi.resetModules()
    Object.defineProperty(process, 'platform', { value: 'win32' })
    let windowsIo: typeof import('../src/mobile-push/apns-private-io.js')
    try { windowsIo = await import('../src/mobile-push/apns-private-io.js') } finally {
      Object.defineProperty(process, 'platform', platform)
      vi.resetModules()
    }
    await expect(windowsIo.readApnsPrivateFile(file, 1024)).resolves.toBeUndefined()
    await expect(windowsIo.apnsPrivateFilePresence(file)).resolves.toBe('absent')
    const linkedDirectory = join(root, 'windows-linked-parent')
    await symlink(directory, linkedDirectory)
    await expect(windowsIo.readApnsPrivateFile(join(linkedDirectory, 'missing.json'), 1024)).rejects.toThrow('apns_admin_unavailable')
  })

  it('verifies Windows ACLs via .NET GetAccessControl with module autoload disabled and stripped PSModulePath', async () => {
    const isWindows = process.platform === 'win32'
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    const savedSystemRoot = process.env.SystemRoot
    const savedModulePaths = Object.entries(process.env).filter(([key]) => key.toLowerCase() === 'psmodulepath')
    const expectedRoot = isWindows
      ? (process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows')
      : 'C:\\Windows'
    const expectedExe = win32.join(expectedRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const poisonedPrimary = 'C:\\Program Files\\PowerShell\\7\\Modules;C:\\Users\\test\\Documents\\PowerShell\\Modules'
    const poisonedMixed = 'C:\\Program Files\\PowerShell\\7\\Modules\\MixedCase'
    const execCalls: Array<{
      file: string
      args: readonly string[]
      options: { env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number } | undefined
    }> = []
    const restrictCalls: string[] = []
    const execMock = vi.fn(async (
      execFile: string,
      args: readonly string[],
      options?: { env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number },
    ) => {
      execCalls.push({ file: execFile, args, options })
      return { stdout: '', stderr: '' }
    })
    const restrictMock = vi.fn(async (target: string) => {
      restrictCalls.push(target)
    })

    const restoreEnv = () => {
      for (const key of Object.keys(process.env)) {
        if (key.toLowerCase() === 'psmodulepath') delete process.env[key]
      }
      for (const [key, value] of savedModulePaths) {
        if (value !== undefined) process.env[key] = value
      }
      if (!isWindows) {
        if (savedSystemRoot === undefined) delete process.env.SystemRoot
        else process.env.SystemRoot = savedSystemRoot
      }
    }

    vi.resetModules()
    if (!isWindows) process.env.SystemRoot = expectedRoot
    for (const key of Object.keys(process.env)) {
      if (key.toLowerCase() === 'psmodulepath') delete process.env[key]
    }
    process.env.PSModulePath = poisonedPrimary
    if (!isWindows) process.env.PsModulePath = poisonedMixed
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    vi.doMock('../src/exec-file.js', () => ({ execFileText: execMock }))
    vi.doMock('../src/private-file.js', () => ({ restrictPrivateFile: restrictMock }))
    try {
      const windowsIo = await import('../src/mobile-push/apns-private-io.js')
      await windowsIo.writeApnsPrivateFile(file, '{"state":"initial"}', 16_384)
      expect(restrictCalls).toHaveLength(1)
      expect(execCalls).toHaveLength(1)
      expect(execCalls[0]!.options?.env?.DSH_APNS_ACL_TARGET).toBe(restrictCalls[0])
      expect(process.env.PSModulePath).toBe(poisonedPrimary)
      if (!isWindows) expect(process.env.PsModulePath).toBe(poisonedMixed)

      // Updating an existing file verifies prior, temporary before byte write, and current before rename.
      await windowsIo.writeApnsPrivateFile(file, '{"state":"updated"}', 16_384)
      expect(execCalls).toHaveLength(4)
      expect(execCalls[1]!.options?.env?.DSH_APNS_ACL_TARGET).toBe(file)
      expect(execCalls[2]!.options?.env?.DSH_APNS_ACL_TARGET).toBe(restrictCalls[1])
      expect(execCalls[3]!.options?.env?.DSH_APNS_ACL_TARGET).toBe(file)

      // Also verify mixed-case PsModulePath is stripped on case-insensitive Windows hosts too.
      for (const key of Object.keys(process.env)) {
        if (key.toLowerCase() === 'psmodulepath') delete process.env[key]
      }
      process.env.PsModulePath = poisonedMixed
      expect(await windowsIo.readApnsPrivateFile(file, 16_384)).toBe('{"state":"updated"}')
      expect(process.env.PsModulePath).toBe(poisonedMixed)
      await windowsIo.deleteApnsPrivateFile(file)
      expect(execCalls).toHaveLength(6)
      expect(execCalls[4]!.options?.env?.DSH_APNS_ACL_TARGET).toBe(file)
      expect(execCalls[5]!.options?.env?.DSH_APNS_ACL_TARGET).toBe(file)

      // A non-zero exit from ACL verification must fail closed without exposing or mutating data.
      await windowsIo.writeApnsPrivateFile(file, '{"state":"guarded"}', 16_384)
      execMock.mockRejectedValueOnce(new Error('acl_check_failed'))
      await expect(windowsIo.readApnsPrivateFile(file, 16_384)).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
      execMock.mockRejectedValueOnce(new Error('acl_check_failed'))
      await expect(windowsIo.writeApnsPrivateFile(file, '{"state":"overwrite"}', 16_384)).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
      execMock.mockRejectedValueOnce(new Error('acl_check_failed'))
      await expect(windowsIo.deleteApnsPrivateFile(file)).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
      expect(await readFile(file, 'utf8')).toBe('{"state":"guarded"}')

      for (const call of execCalls) {
        expect(call.file).toBe(expectedExe)
        expect(call.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand'])
        expect(call.args).toHaveLength(4)
        const script = Buffer.from(call.args[3]!, 'base64').toString('utf16le')
        expect(script).toContain("$ErrorActionPreference = 'Stop'")
        expect(script).toContain("$PSModuleAutoloadingPreference = 'None'")
        expect(script.indexOf("$PSModuleAutoloadingPreference = 'None'"))
          .toBeGreaterThan(script.indexOf("$ErrorActionPreference = 'Stop'"))
        expect(script).toContain('[System.IO.File]::GetAccessControl($env:DSH_APNS_ACL_TARGET)')
        expect(script).not.toContain('Get-Acl')
        expect(script).toContain('$acl.AreAccessRulesProtected')
        expect(script).toContain('$acl.GetOwner($sid).Value')
        expect(script).toContain('$acl.GetAccessRules($true, $true, $sid)')
        expect(script).toContain('$rule.IsInherited')
        expect(script).toContain("$current, 'S-1-5-18', 'S-1-5-32-544'")
        expect(Object.keys(call.options?.env ?? {}).filter(key => /^psmodulepath$/i.test(key))).toEqual([])
      }
    } finally {
      restoreEnv()
      Object.defineProperty(process, 'platform', platform)
      vi.doUnmock('../src/exec-file.js')
      vi.doUnmock('../src/private-file.js')
      vi.resetModules()
    }
  })

  it.runIf(process.platform === 'win32')('enforces Windows NTFS ACLs under a poisoned PSModulePath and fails closed on inherited or broad ACEs', async () => {
    const savedModulePaths = Object.entries(process.env).filter(([key]) => key.toLowerCase() === 'psmodulepath')
    const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows'
    const icacls = win32.join(systemRoot, 'System32', 'icacls.exe')
    process.env.PSModulePath = 'C:\\Program Files\\PowerShell\\7\\Modules;C:\\Nonexistent\\PowerShell\\7\\Modules'
    try {
      await writeApnsPrivateFile(file, '{"ok":1}', 16_384)
      expect(await readApnsPrivateFile(file, 16_384)).toBe('{"ok":1}')
      await writeApnsPrivateFile(file, '{"ok":2}', 16_384)
      expect(await readApnsPrivateFile(file, 16_384)).toBe('{"ok":2}')
      await deleteApnsPrivateFile(file)
      expect(await readApnsPrivateFile(file, 16_384)).toBeUndefined()

      // Negative control 1: raw writeFile inherits an unprotected NTFS DACL and must fail closed.
      const inheritedFile = join(root, 'mobile-push', 'inherited-apns.json')
      await mkdir(dirname(inheritedFile), { recursive: true })
      await writeFile(inheritedFile, 'inherited-secret', { mode: 0o600 })
      await expect(readApnsPrivateFile(inheritedFile, 16_384)).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
      await expect(writeApnsPrivateFile(inheritedFile, 'replacement', 16_384)).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
      await expect(deleteApnsPrivateFile(inheritedFile)).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
      expect(await readFile(inheritedFile, 'utf8')).toBe('inherited-secret')

      // Negative control 2: granting Everyone read access on a restricted file must fail closed.
      const broadenedFile = join(root, 'mobile-push', 'broadened-apns.json')
      await writeApnsPrivateFile(broadenedFile, 'restricted-secret', 16_384)
      await execFileText(icacls, [broadenedFile, '/grant', '*S-1-1-0:(R)'], { timeout: 10_000 })
      await expect(readApnsPrivateFile(broadenedFile, 16_384)).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
      await expect(writeApnsPrivateFile(broadenedFile, 'replacement', 16_384)).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
      await expect(deleteApnsPrivateFile(broadenedFile)).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
      expect(await readFile(broadenedFile, 'utf8')).toBe('restricted-secret')
    } finally {
      for (const key of Object.keys(process.env)) {
        if (key.toLowerCase() === 'psmodulepath') delete process.env[key]
      }
      for (const [key, value] of savedModulePaths) {
        if (value !== undefined) process.env[key] = value
      }
    }
  }, 60_000)

  it('aborts private promotion before atomic rename when the synchronous pre-promote fence trips', async () => {
    await writeApnsPrivateFile(file, 'initial-private-bytes', 16_384)
    const enteredPrePromote = Promise.withResolvers<void>()
    const releasePrePromote = Promise.withResolvers<void>()
    let renameCalls = 0
    let paused = false
    vi.resetModules()
    vi.doMock('node:fs/promises', async importOriginal => {
      const fs = await importOriginal<typeof import('node:fs/promises')>()
      return {
        ...fs,
        lstat: async (path: Parameters<typeof fs.lstat>[0], opts?: Parameters<typeof fs.lstat>[1]) => {
          if (!paused && typeof path === 'string' && path.endsWith('.tmp')) {
            paused = true
            enteredPrePromote.resolve()
            await releasePrePromote.promise
          }
          return fs.lstat(path, opts as never)
        },
        rename: async (from: Parameters<typeof fs.rename>[0], to: Parameters<typeof fs.rename>[1]) => {
          if (to === file) renameCalls += 1
          return fs.rename(from, to)
        },
      }
    })
    try {
      const io = await import('../src/mobile-push/apns-private-io.js')
      let allowPromote = true
      const writePromise = io.writeApnsPrivateFile(file, 'stale-mutation-bytes', 16_384, { beforePromote: () => allowPromote })
      const outcome = writePromise.then(() => 'fulfilled' as const, (error: unknown) => error)
      await enteredPrePromote.promise
      allowPromote = false
      releasePrePromote.resolve()
      expect(await outcome).toMatchObject({ code: 'apns_admin_unavailable' })
      expect(renameCalls).toBe(0)
      expect(await readFile(file, 'utf8')).toBe('initial-private-bytes')
      expect((await readdir(dirname(file))).filter(name => name.endsWith('.tmp'))).toEqual([])
    } finally {
      releasePrePromote.resolve()
      vi.doUnmock('node:fs/promises')
      vi.resetModules()
    }
  }, winConfigTimeout)

  it('refuses private promotion when the target file changes in place on the same inode before rename', async () => {
    await writeApnsPrivateFile(file, 'initial-private-bytes', 16_384)
    const originalInode = (await lstat(file)).ino
    const enteredPrePromote = Promise.withResolvers<void>()
    const releasePrePromote = Promise.withResolvers<void>()
    let renameCalls = 0
    let paused = false
    vi.resetModules()
    vi.doMock('node:fs/promises', async importOriginal => {
      const fs = await importOriginal<typeof import('node:fs/promises')>()
      return {
        ...fs,
        lstat: async (path: Parameters<typeof fs.lstat>[0], opts?: Parameters<typeof fs.lstat>[1]) => {
          if (!paused && typeof path === 'string' && path.endsWith('.tmp')) {
            paused = true
            enteredPrePromote.resolve()
            await releasePrePromote.promise
          }
          return fs.lstat(path, opts as never)
        },
        rename: async (from: Parameters<typeof fs.rename>[0], to: Parameters<typeof fs.rename>[1]) => {
          if (to === file) renameCalls += 1
          return fs.rename(from, to)
        },
      }
    })
    try {
      const io = await import('../src/mobile-push/apns-private-io.js')
      const writePromise = io.writeApnsPrivateFile(file, 'stale-mutation-bytes', 16_384)
      const outcome = writePromise.then(() => 'fulfilled' as const, (error: unknown) => error)
      await enteredPrePromote.promise
      await writeFile(file, '{corrupt-in-place-bytes')
      expect((await lstat(file)).ino).toBe(originalInode)
      releasePrePromote.resolve()
      expect(await outcome).toMatchObject({ code: 'apns_admin_unavailable' })
      expect(renameCalls).toBe(0)
      expect(await readFile(file, 'utf8')).toBe('{corrupt-in-place-bytes')
      expect((await readdir(dirname(file))).filter(name => name.endsWith('.tmp'))).toEqual([])
    } finally {
      releasePrePromote.resolve()
      vi.doUnmock('node:fs/promises')
      vi.resetModules()
    }
  }, winConfigTimeout)
})

describe('shared push delivery core', () => {
  it('checks liveness and the recipient stamp on both sides of asynchronous checks', async () => {
    let stamp = 'before'
    let active = true
    const checks = {
      isCurrent: () => active,
      readRecipient: () => stamp,
      checkSource: async () => 'allowed' as const,
      checkAuthorization: async () => 'allowed' as const,
    }
    expect(await guardDeliveryIntent(checks)).toBe('allowed')
    expect(await guardDeliveryIntent({ ...checks, checkSource: async () => { stamp = 'replaced'; return 'allowed' } })).toBe('denied')
    expect(await guardDeliveryIntent({ ...checks, checkAuthorization: async () => { active = false; return 'allowed' } })).toBe('denied')
    active = true
    expect(await guardDeliveryIntent({ ...checks, checkAuthorization: async () => { throw new Error('transient') } })).toBe('unverifiable')
    expect(await guardDeliveryIntent({ ...checks, readRecipient: () => { throw new Error('transient') } })).toBe('unverifiable')
  })

  it('rejects blank custom text after replacing controls, not mixed visible content', () => {
    const input = { sessionId: 'session', title: '\0Hi\nthere\u007f', body: '\u0007 Body ' }
    expect(() => createCustomPushSource({ ...input, title: '\0 \n\u0007' }, 1000)).toThrow('push_title_invalid')
    expect(() => createCustomPushSource({ ...input, body: '\u007f' }, 1000)).toThrow('push_body_invalid')
    expect(createCustomPushSource(input, 1000).custom).toEqual({ title: 'Hi there', body: 'Body' })
  })

  it('normalizes custom sources, preserves ownership in deduplication, and bounds only expiring rows', () => {
    const now = 1000
    const source = createCustomPushSource({ sessionId: '  session ', title: ' Hello\nWorld ', body: 'Body', expiresAt: now + 10_000_000 }, now)
    expect(source).toMatchObject({ sessionId: 'session', targetSessionId: 'session', category: 'response', custom: { title: 'Hello World', body: 'Body' }, createdAt: now, expiresAt: now + 1_800_000 })
    expect(() => createCustomPushSource({ sessionId: 'session', title: 'x'.repeat(81), body: 'Body' }, now)).toThrow('push_title_invalid')
    const key = { scopeId: 'scope', deviceId: 'paired', origin: 'https://example.invalid', installationId: 'install' }
    expect(sourceId(source, key)).toBe(`${source.sourceId}\0["scope","paired","https://example.invalid","install"]`)
    const pending = { key, source: { ...source, expiresAt: now }, id: 'pending', ownerGeneration: 1, recipientGeneration: 1, attempts: 0, nextAttemptAt: now }
    const receipt = { key, sourceId: 'receipt', recipientGeneration: 1, expiresAt: now }
    const reference = { key, source, reference: 'reference', expiresAt: now + 1 }
    expect(boundedSnapshot({ pending: [pending], receipts: [receipt], references: [reference], sidecar: 'unchanged' }, now))
      .toEqual({ pending: [], receipts: [], references: [reference], sidecar: 'unchanged' })
  })
})
