import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as privateFiles from '../src/private-file.js'
import { execFileText } from '../src/exec-file.js'
import { JsonPushStore, MemoryPushStore, parsePushSnapshot } from '../src/mobile-push/store.js'
import { PushRegistry } from '../src/mobile-push/registry.js'
import { createVapidKeys } from '../src/mobile-push/sender.js'
import type { PushSnapshot } from '../src/mobile-push/contracts.js'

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
