import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as privateFiles from '../src/private-file.js'
import { execFileText } from '../src/exec-file.js'
import { JsonPushStore, MemoryPushStore, parsePushSnapshot } from '../src/mobile-push/store.js'
import { PushRegistry } from '../src/mobile-push/registry.js'
import { createVapidKeys } from '../src/mobile-push/sender.js'
import type { PushRegistration, PushRetiredSubscription, PushSnapshot } from '../src/mobile-push/contracts.js'

const roots: string[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })
async function root() { const path = await mkdtemp(join(tmpdir(), 'dsh-mobile-push-store-')); roots.push(path); return path }
const empty: PushSnapshot = { version: 1, ownerGenerations: [], registrations: [], pending: [], receipts: [], references: [] }

describe('private push snapshot stores', () => {
  it('keeps a candidate empty until private permissions succeed and preserves the prior state on denial', async () => {
    const file = join(await root(), 'notifications', 'state-v1.json')
    const store = new JsonPushStore(file)
    await store.save(empty)
    const previous = await readFile(file, 'utf8')
    let beforePermissions: string | undefined
    vi.spyOn(privateFiles, 'restrictPrivateFile').mockImplementation(async candidate => {
      beforePermissions = await readFile(candidate, 'utf8')
      throw new Error('owned fixture permission denial')
    })
    const withKeys: PushSnapshot = { ...empty, keys: { publicKey: 'public-A', privateKey: 'private-A', fingerprint: 'fingerprint-A' } }
    await expect(store.save(withKeys)).rejects.toThrow('owned fixture permission denial')
    expect(beforePermissions).toBe('')
    expect(await readFile(file, 'utf8')).toBe(previous)
    expect(await readdir(dirname(file))).toEqual(['state-v1.json'])
  })

  it('round-trips versioned snapshots and returns defensive memory copies', async () => {
    const store = new MemoryPushStore()
    const input = structuredClone(empty)
    await store.save(input)
    const loaded = await store.load()
    expect(loaded).toEqual(empty)
    expect(loaded).not.toBe(input)
  })

  it('round-trips a safe owner-generation floor and accepts legacy snapshots without one', async () => {
    const legacy = new MemoryPushStore(empty)
    expect(legacy.inspect()).toEqual(empty)
    const withFloor: PushSnapshot = { ...empty, ownerGenerationFloor: 9 }
    const store = new MemoryPushStore(withFloor)
    await store.save(withFloor)
    expect(await store.load()).toEqual(withFloor)
    expect(store.inspect().ownerGenerationFloor).toBe(9)
  })

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Number.POSITIVE_INFINITY])('rejects an invalid owner-generation floor (%s)', floor => {
    const invalid = { ...empty, ownerGenerationFloor: floor }
    expect(() => new MemoryPushStore(invalid)).toThrow(/owner generation floor/u)
  })

  it('persists the owner-generation floor across a JSON store restart', async () => {
    const file = join(await root(), 'notifications', 'state-v1.json')
    const first = new JsonPushStore(file)
    const withFloor: PushSnapshot = { ...empty, ownerGenerationFloor: 9 }
    await first.save(withFloor)
    expect(await new JsonPushStore(file).load()).toEqual(withFloor)
  })

  it('round-trips mixed Apple and FCM consent through the unchanged v1 parser', async () => {
    const file = join(await root(), 'notifications', 'state-v1.json')
    const registry = new PushRegistry(new JsonPushStore(file), createVapidKeys)
    await registry.initialize()
    const owner = { scopeId: 'scope-a', deviceId: 'device-a', origin: 'https://mobile.example.test' }
    const keys = { p256dh: 'BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU', auth: 'AAAAAAAAAAAAAAAAAAAAAA' }
    const config = await registry.config(owner, 'install-apple')
    for (const [installationId, endpoint] of [
      ['install-apple', 'https://web.push.apple.com/topic/apple-token'],
      ['install-fcm', 'https://fcm.googleapis.com/wp/device:token'],
    ] as const) {
      await registry.upsert(owner, {
        installationId, subscription: { endpoint, keys }, locale: 'en', preferences: config.preferences,
        keyFingerprint: config.keyFingerprint!, ownerGeneration: config.ownerGeneration, registrationGeneration: 0,
      })
    }
    const before = registry.snapshot()
    await registry.close()
    const wire = JSON.parse(await readFile(file, 'utf8')) as unknown
    expect(parsePushSnapshot(wire)).toEqual(before)
    const restarted = new PushRegistry(new JsonPushStore(file), () => { throw new Error('existing VAPID keys must survive') })
    await restarted.initialize()
    expect(restarted.snapshot()).toEqual(before)
    expect(await restarted.config(owner, 'install-apple')).not.toHaveProperty('subscriptionFingerprint')
    expect(await restarted.config(owner, 'install-fcm')).toMatchObject({
      status: 'enabled', subscriptionFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u),
    })
    await restarted.close()
  })

  it('persists key material atomically with owner-only file permissions', async () => {
    const file = join(await root(), 'notifications', 'state-v1.json')
    const first = new JsonPushStore(file)
    const withKeys: PushSnapshot = { ...empty, keys: { publicKey: 'public-A', privateKey: 'private-A', fingerprint: 'fingerprint-A' } }
    await first.save(withKeys)
    if (process.platform === 'win32') {
      const systemRoot = process.env.SystemRoot ?? process.env.WINDIR
      if (systemRoot === undefined || !win32.isAbsolute(systemRoot)) throw new Error('Windows fixture system directory is unavailable')
      const { stdout } = await execFileText(win32.join(systemRoot, 'System32', 'icacls.exe'), [file], { timeout: 10_000 })
      expect(/\(I\)|Everyone|Authenticated Users|BUILTIN\\Users|CodexSandboxUsers/iu.test(stdout)).toBe(false)
    } else expect((await stat(file)).mode & 0o777).toBe(0o600)
    const raw = await readFile(file, 'utf8')
    expect(JSON.parse(raw)).toEqual(withKeys)
    expect(await new JsonPushStore(file).load()).toEqual(withKeys)
    expect(raw).not.toContain('question text')
  })

  it('rejects symlinks, non-files, oversized snapshots, and corrupt JSON', async () => {
    const dir = await root()
    const target = join(dir, 'target.json')
    const link = join(dir, 'link.json')
    await writeFile(target, JSON.stringify(empty))
    let symlinkCapable = true
    try {
      await symlink(target, link)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EPERM' && code !== 'EACCES') throw error
      // Windows without developer mode cannot create symlinks; Linux/macOS CI covers this.
      symlinkCapable = false
    }
    if (symlinkCapable) await expect(new JsonPushStore(link).load()).rejects.toThrow(/regular file/u)
    const directory = join(dir, 'directory')
    await mkdir(directory)
    await expect(new JsonPushStore(directory).load()).rejects.toThrow(/regular file/u)
    const huge = join(dir, 'huge.json')
    await writeFile(huge, ' '.repeat(4 * 1024 * 1024 + 1))
    await expect(new JsonPushStore(huge).load()).rejects.toThrow(/4 MiB/u)
    const corrupt = join(dir, 'corrupt.json')
    await writeFile(corrupt, '{')
    await expect(new JsonPushStore(corrupt).load()).rejects.toThrow(/valid JSON/u)
  })

  it('refuses a symlinked parent and rejects text-bearing intent records', async () => {
    const dir = await root()
    const real = join(dir, 'real')
    const alias = join(dir, 'alias')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(real)
    let symlinkCapable = true
    try {
      await symlink(real, alias)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EPERM' && code !== 'EACCES') throw error
      // Windows without developer mode cannot create symlinks; Linux/macOS CI covers this.
      symlinkCapable = false
    }
    if (symlinkCapable) await expect(new JsonPushStore(join(alias, 'state.json')).save(empty)).rejects.toThrow(/symlink/u)
    if (symlinkCapable && process.platform !== 'win32') {
      const insecure = join(dir, 'insecure')
      await mkdir(insecure)
      const { chmod } = await import('node:fs/promises')
      await chmod(insecure, 0o755)
      await expect(new JsonPushStore(join(insecure, 'state.json')).save(empty)).rejects.toThrow(/owner-only/u)
    }
    const leaking = { ...empty, pending: [{ id: 'x', key: { scopeId: 's', deviceId: 'd', origin: 'https://x', installationId: 'i' }, source: { sourceId: 'x', sessionId: 's', targetSessionId: 's', category: 'question', createdAt: 1, expiresAt: 2, lifetime: 'live', question: 'private question text' }, ownerGeneration: 0, recipientGeneration: 0, attempts: 0, nextAttemptAt: 1 }] }
    await expect(new MemoryPushStore().save(leaking as unknown as PushSnapshot)).rejects.toThrow(/invalid records/u)
  })

  it('counts four registrations per scoped device across origins, including disabled rows, after checking duplicates', () => {
    const row = (i: number, scopeId = 'a:b', deviceId = 'c'): PushRegistration => ({
      scopeId, deviceId, origin: `https://${i}.example.test`, installationId: 'install',
      subscription: { endpoint: `https://web.push.apple.com/topic/${i}`, keys: { p256dh: 'p', auth: 'a' } },
      preferences: { question: true, plan: true, approval: true, response: true, goal: true, failure: true },
      locale: 'en', generation: 1, keyFingerprint: 'fp', enabled: i !== 0, health: 'ready',
    })
    const four = [row(0), row(1), row(2), row(3)]
    const registrations = [...four, row(4, 'a', 'b:c'), row(5, 'a'), row(6, 'a:b', 'd')]
    expect(new MemoryPushStore({ ...empty, registrations }).inspect().registrations).toHaveLength(7)
    expect(() => new MemoryPushStore({ ...empty, registrations: [...four, row(4)] })).toThrow(/per-device registration limit/u)
    expect(() => new MemoryPushStore({ ...empty, registrations: [...four, row(0)] })).toThrow(/duplicate ownership/u)
  })

  it('rejects case and default-port aliases of an already-owned Apple endpoint', () => {
    const registrations = [
      { scopeId: 'scope-a', deviceId: 'device-a', origin: 'https://mobile.example.test', installationId: 'install-a', subscription: { endpoint: 'https://web.push.apple.com/topic/token-a', keys: { p256dh: 'p', auth: 'a' } }, locale: 'en' as const, preferences: { question: true, plan: true, approval: true, response: true, goal: true, failure: true }, generation: 1, keyFingerprint: 'fp', enabled: true, health: 'ready' as const },
      { scopeId: 'scope-a', deviceId: 'device-b', origin: 'https://mobile.example.test', installationId: 'install-b', subscription: { endpoint: 'https://WEB.PUSH.APPLE.COM:443/topic/token-a', keys: { p256dh: 'q', auth: 'b' } }, locale: 'en' as const, preferences: { question: true, plan: true, approval: true, response: true, goal: true, failure: true }, generation: 1, keyFingerprint: 'fp', enabled: true, health: 'ready' as const },
    ]
    expect(() => new MemoryPushStore({ version: 1, keys: { publicKey: 'public', privateKey: 'private', fingerprint: 'fp' }, ownerGenerations: [], registrations, pending: [], receipts: [], references: [] })).toThrow(/duplicate ownership/u)
  })

  it('leaves the last valid state intact when a replacement is rejected', async () => {
    const file = join(await root(), 'state.json')
    const store = new JsonPushStore(file)
    await store.save(empty)
    await expect(store.save({ ...empty, version: 9 } as unknown as PushSnapshot)).rejects.toThrow()
    expect(await store.load()).toEqual(empty)
  })
})

const subscriptionKeys = { p256dh: 'BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU', auth: 'AAAAAAAAAAAAAAAAAAAAAA' }
const retiredRow = (overrides: Partial<PushRetiredSubscription> = {}): PushRetiredSubscription => ({
  scopeId: 'scope-a', deviceId: 'device-a', origin: 'https://mobile.example.test', installationId: 'install-fcm',
  fingerprint: 'a'.repeat(64), retiredAt: 1_700_000_000_000, ...overrides,
})
/** The snapshot and its sidecar, next to each other in a private directory below a fresh root. */
async function sidecar() {
  const directory = join(await root(), 'mobile-push')
  const file = join(directory, 'push-state.json')
  const retired = join(directory, 'push-state.retired.json')
  return { directory, file, retired, store: new JsonPushStore(file, retired) }
}
/** Creates a symlink when the host allows it; Windows without developer mode cannot. */
async function symlinkTo(target: string, link: string): Promise<boolean> {
  try { await symlink(target, link); return true }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EPERM' && code !== 'EACCES') throw error
    return false
  }
}

describe('retired subscription sidecar', () => {
  it('round-trips retired records in the sidecar across a JSON restart', async () => {
    const { file, retired, store } = await sidecar()
    const rows = [retiredRow(), retiredRow({ installationId: 'install-fcm-2', fingerprint: 'b'.repeat(64), retiredAt: 1_700_000_000_001 })]
    await store.saveRetired(rows)
    expect(await new JsonPushStore(file, retired).loadRetired()).toEqual(rows)
    // The sidecar never stands in for the snapshot, and a store built without a sidecar path has none.
    expect(await readdir(dirname(file))).toEqual(['push-state.retired.json'])
    expect(await new JsonPushStore(file).loadRetired()).toEqual([])
  })

  it('leaves no sidecar until a retirement and removes it when the last record goes', async () => {
    const { directory, store } = await sidecar()
    const registry = new PushRegistry(store, createVapidKeys)
    try {
      await registry.initialize()
      expect(await readdir(directory)).toEqual(['push-state.json'])
      const owner = { scopeId: 'scope-a', deviceId: 'device-a', origin: 'https://mobile.example.test' }
      const enroll = async (endpoint: string) => {
        const config = await registry.config(owner, 'install-fcm')
        return registry.upsert(owner, { installationId: 'install-fcm', subscription: { endpoint, keys: subscriptionKeys }, locale: 'en', preferences: config.preferences,
          keyFingerprint: config.keyFingerprint!, ownerGeneration: config.ownerGeneration, registrationGeneration: config.registrationGeneration })
      }
      const first = await enroll('https://fcm.googleapis.com/wp/device:token')
      await registry.settleRecipient({ ...owner, installationId: 'install-fcm' }, first.registration.generation, 'gone')
      expect(await readdir(directory)).toEqual(['push-state.json', 'push-state.retired.json'])
      expect(await store.loadRetired()).toMatchObject([{ ...owner, installationId: 'install-fcm' }])
      await enroll('https://fcm.googleapis.com/wp/device:fresh')
      expect(await readdir(directory)).toEqual(['push-state.json'])
      expect(await store.loadRetired()).toEqual([])
    } finally { await registry.close() }
  })

  it('keeps the version-1 snapshot shape: a retired root key is still rejected', () => {
    // The record lives beside the snapshot, never inside it, so every earlier build still loads the file.
    expect(() => parsePushSnapshot({ ...empty, retired: [retiredRow()] })).toThrow(/unsupported version/u)
    expect(parsePushSnapshot(empty)).toEqual(empty)
  })

  it('writes the sidecar with owner-only permissions in a private directory', async () => {
    const { directory, retired, store } = await sidecar()
    await store.saveRetired([retiredRow()])
    if (process.platform === 'win32') {
      const systemRoot = process.env.SystemRoot ?? process.env.WINDIR
      if (systemRoot === undefined || !win32.isAbsolute(systemRoot)) throw new Error('Windows fixture system directory is unavailable')
      const { stdout } = await execFileText(win32.join(systemRoot, 'System32', 'icacls.exe'), [retired], { timeout: 10_000 })
      expect(/\(I\)|Everyone|Authenticated Users|BUILTIN\\Users|CodexSandboxUsers/iu.test(stdout)).toBe(false)
    } else expect((await stat(retired)).mode & 0o777).toBe(0o600)
    expect(JSON.parse(await readFile(retired, 'utf8'))).toEqual([retiredRow()])
    expect(await store.loadRetired()).toEqual([retiredRow()])

    // A symlinked parent is refused exactly like the snapshot's.
    const dir = await root()
    const real = join(dir, 'real')
    await mkdir(real)
    if (await symlinkTo(real, join(dir, 'alias'))) {
      const linked = new JsonPushStore(join(dir, 'alias', 'push-state.json'), join(dir, 'alias', 'push-state.retired.json'))
      await expect(linked.saveRetired([retiredRow()])).rejects.toThrow(/symlink/u)
    }

    // A denied write leaves the previous file and no temporary file behind.
    const before = await readdir(directory)
    vi.spyOn(privateFiles, 'restrictPrivateFile').mockImplementation(async () => { throw new Error('owned fixture permission denial') })
    const more = [retiredRow(), retiredRow({ installationId: 'install-fcm-2', fingerprint: 'b'.repeat(64) })]
    await expect(store.saveRetired(more)).rejects.toThrow('owned fixture permission denial')
    expect(await readdir(directory)).toEqual(before)
    expect(JSON.parse(await readFile(retired, 'utf8'))).toEqual([retiredRow()])
  })

  it('treats a missing sidecar as empty and rejects malformed rows', async () => {
    const { directory, retired, store } = await sidecar()
    expect(await store.loadRetired()).toEqual([])
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const malformed: ReadonlyArray<readonly [string, unknown]> = [
      ['an unknown key', [{ ...retiredRow(), endpoint: 'https://fcm.googleapis.com/wp/device:token' }]],
      ['a non-hex fingerprint', [retiredRow({ fingerprint: 'z'.repeat(64) })]],
      ['a negative retiredAt', [retiredRow({ retiredAt: -1 })]],
      ['a non-numeric retiredAt', [retiredRow({ retiredAt: 'soon' as unknown as number })]],
      ['a duplicate key', [retiredRow(), retiredRow({ fingerprint: 'b'.repeat(64) })]],
      ['five rows for one device', [1, 2, 3, 4, 5].map(n => retiredRow({ installationId: `install-${n}`, fingerprint: String(n).repeat(64) }))],
      ['257 rows for one scope', Array.from({ length: 257 }, (_, n) => retiredRow({ deviceId: `device-${n}`, installationId: `install-${n}`, fingerprint: String(n % 10).repeat(64) }))],
      ['a non-array document', { scopeId: 'scope-a' }],
    ]
    for (const [label, value] of malformed) {
      await expect(store.saveRetired(value as PushRetiredSubscription[]), label).rejects.toThrow()
      await writeFile(retired, JSON.stringify(value))
      await expect(store.loadRetired(), label).rejects.toThrow()
    }
    await writeFile(retired, '{')
    await expect(store.loadRetired(), 'invalid JSON').rejects.toThrow(/valid JSON/u)
    await writeFile(retired, ' '.repeat(1024 * 1024 + 1))
    await expect(store.loadRetired(), 'oversized').rejects.toThrow(/1 MiB/u)
    // An empty leftover document is not malformed: it simply holds no records.
    await writeFile(retired, '[]\n')
    expect(await store.loadRetired()).toEqual([])
  })
})
