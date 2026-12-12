import { createHash, generateKeyPairSync } from 'node:crypto'
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ApnsConfigStore, apnsConfigFingerprint, describeApnsConfig, prepareApnsConfig } from '../src/mobile-push/apns-config.js'
import { ApnsAdminError, type ApnsAdminUpdate } from '../src/mobile-push/apns-contracts.js'
import { readApnsPrivateFile, writeApnsPrivateFile } from '../src/mobile-push/apns-private-io.js'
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

  it.skipIf(process.platform === 'win32')('accepts operator-owned group-writable ancestors but keeps the private directory owner-only', async () => {
    const config = prepareApnsConfig({ ...input, p8PrivateKey: p8 })
    // Linux user-private groups (umask 0002) create 0775 ancestors above the state directory.
    const home = join(root, 'home')
    const nested = join(home, 'profiles', 'web', 'mobile-access')
    await mkdir(nested, { recursive: true })
    for (const directory of [home, join(home, 'profiles'), join(home, 'profiles', 'web'), nested]) await chmod(directory, 0o775)
    const privateDirectory = join(nested, 'mobile-push')
    await mkdir(privateDirectory, { mode: 0o700 })
    const nestedStore = new ApnsConfigStore(join(privateDirectory, 'apns-config.json'))
    await nestedStore.save(config)
    expect(await nestedStore.load()).toEqual(config)

    await chmod(privateDirectory, 0o755)
    await expect(nestedStore.load()).rejects.toThrow('apns_admin_unavailable')
    await chmod(privateDirectory, 0o700)
    await chmod(nested, 0o777)
    await expect(nestedStore.load()).rejects.toThrow('apns_admin_unavailable')
    await chmod(nested, 0o775)
    expect(await nestedStore.load()).toEqual(config)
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
