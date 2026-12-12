import { createHash, generateKeyPairSync } from 'node:crypto'
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApnsConfigStore, apnsConfigFingerprint, describeApnsConfig, prepareApnsConfig } from '../src/mobile-push/apns-config.js'
import { ApnsAdminError, type ApnsAdminUpdate } from '../src/mobile-push/apns-contracts.js'
import { apnsPrivateFilePresence, readApnsPrivateFile, writeApnsPrivateFile } from '../src/mobile-push/apns-private-io.js'
import { boundedSnapshot, createCustomPushSource, guardDeliveryIntent, sourceId } from '../src/mobile-push/delivery-core.js'

const input = { teamId: 'TEAMABC123', keyId: 'KEYABCD123', bundleId: 'io.example.app', environment: 'auto' } as const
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
  })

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
  })

  it('distinguishes malformed or oversized private files from absence without echoing data', async () => {
    const config = prepareApnsConfig({ ...input, p8PrivateKey: p8 })
    await store.save(config)
    for (const bytes of ['malformed-private-value', JSON.stringify({ ...config, extra: 1 }), 'x'.repeat(64_000)]) {
      await writeFile(file, bytes)
      await expect(store.load()).rejects.toEqual(new ApnsAdminError('apns_admin_unavailable'))
    }
  })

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
  })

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
  })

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
  })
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
