import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const commands = vi.hoisted(() => ({ exec: vi.fn() }))
const fsState = vi.hoisted(() => ({
  chmod: vi.fn().mockResolvedValue(undefined),
  ctimeOffsets: new Map<string, number>(),
}))
const nativeWhoami = 'C:\\Windows\\System32\\whoami.exe'
const nativeIcacls = 'C:\\Windows\\System32\\icacls.exe'
vi.mock('node:child_process', () => ({ execFile: commands.exec }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    chmod: fsState.chmod,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const entry = await actual.lstat(...args)
      const offset = fsState.ctimeOffsets.get(resolve(String(args[0]))) ?? 0
      if (offset === 0) return entry
      return new Proxy(entry, {
        get(target, property, receiver) {
          if (property === 'ctimeMs') return (target as { ctimeMs: number }).ctimeMs + offset
          const value = Reflect.get(target, property, receiver)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    },
  }
})

const roots: string[] = []
beforeEach(() => {
  vi.resetModules()
  vi.stubGlobal('process', {
    ...process,
    platform: 'win32',
    env: { ...process.env, SystemRoot: 'C:\\Windows' },
  })
  fsState.ctimeOffsets.clear()
  fsState.chmod.mockReset().mockResolvedValue(undefined)
  commands.exec.mockReset()
  commands.exec.mockImplementation((file, args, _options, callback) => {
    if (file === nativeWhoami) {
      callback(null, '"desktop\\user","S-1-5-21-123-456-789-1001"\r\n', '')
      return
    }
    // Real icacls updates the target's metadata (its ctime changes on every run).
    // Simulate that side effect deterministically without touching filesystem clocks.
    const key = resolve(String(args[0]))
    fsState.ctimeOffsets.set(key, (fsState.ctimeOffsets.get(key) ?? 0) + 1000)
    callback(null, '', '')
  })
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function root(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'dsh-mobile-icacls-spawns-'))
  roots.push(path)
  return path
}

const icaclsCalls = () => commands.exec.mock.calls.filter(call => call[0] === nativeIcacls)
const whoamiCalls = () => commands.exec.mock.calls.filter(call => call[0] === nativeWhoami)

describe('Windows icacls spawn reduction', () => {
  it('restricts each written device state file once and serves repeated reads without more spawns', async () => {
    const file = join(await root(), 'state', 'devices.json')
    const { AccessController } = await import('../src/access.js')
    const { JsonDeviceStore } = await import('../src/storage.js')
    const store = new JsonDeviceStore(file)
    let current = 100_000
    const access = new AccessController(store, {
      pairingTtlMs: 60_000,
      deviceTtlMs: 3_600_000,
      sessionTtlMs: 30_000,
      maxDevices: 4,
      maxSessions: 4,
      rateLimitWindowMs: 60_000,
      maxPairingAttempts: 4,
      maxRateLimitKeys: 4,
      now: () => current,
    })
    await access.initialize()
    expect(icaclsCalls()).toHaveLength(0)
    const opened = await access.openPairing()
    const paired = await access.pair('peer', opened.token)
    expect(icaclsCalls()).toHaveLength(1)
    expect(whoamiCalls()).toHaveLength(1)

    current += 10
    await access.renew(paired.deviceToken)
    expect(icaclsCalls()).toHaveLength(2)
    current += 10
    await access.probe(paired.deviceToken)
    expect(icaclsCalls()).toHaveLength(3)
    expect(await access.authorizedDevices()).toEqual([{ id: paired.deviceId, expiresAt: paired.deviceExpiresAt }])
    for (let index = 0; index < 5; index++) await store.load()
    expect(icaclsCalls()).toHaveLength(3)
    await access.close()
  })

  it('restricts each written push state file once and serves repeated reads without more spawns', async () => {
    const file = join(await root(), 'notifications', 'state-v1.json')
    const { JsonPushStore } = await import('../src/mobile-push/store.js')
    const store = new JsonPushStore(file)
    const empty = { version: 1, ownerGenerations: [], registrations: [], pending: [], receipts: [], references: [] } as const
    await store.save(empty)
    expect(icaclsCalls()).toHaveLength(1)
    expect(whoamiCalls()).toHaveLength(1)
    for (let index = 0; index < 5; index++) expect(await store.load()).toEqual(empty)
    expect(icaclsCalls()).toHaveLength(1)
    await store.save(empty)
    expect(icaclsCalls()).toHaveLength(2)
    for (let index = 0; index < 5; index++) expect(await store.load()).toEqual(empty)
    expect(icaclsCalls()).toHaveLength(2)
  })

  it('verifies an existing private file once and re-verifies after its identity changes', async () => {
    const file = join(await root(), 'devices.json')
    await writeFile(file, JSON.stringify({ version: 2, devices: [] }))
    const { JsonDeviceStore } = await import('../src/storage.js')
    const store = new JsonDeviceStore(file)
    for (let index = 0; index < 5; index++) {
      expect(await store.load()).toEqual({ version: 2, devices: [] })
    }
    expect(icaclsCalls()).toHaveLength(1)
    expect(whoamiCalls()).toHaveLength(1)

    // Replacing the contents changes the file identity, so the next read checks the ACL again.
    await writeFile(file, JSON.stringify({ version: 2, devices: [] }, null, 2))
    await store.load()
    expect(icaclsCalls()).toHaveLength(2)
  })

  it('re-restricts a directory when an external ACL edit changes its metadata', async () => {
    const directory = await root()
    const { restrictPrivateDirectory } = await import('../src/private-file.js')
    await restrictPrivateDirectory(directory, { recursive: false })
    await restrictPrivateDirectory(directory, { recursive: false })
    expect(icaclsCalls()).toHaveLength(1)
    // An external ACL edit moves the directory ctime without replacing dev/ino/birthtime.
    const key = resolve(directory)
    fsState.ctimeOffsets.set(key, (fsState.ctimeOffsets.get(key) ?? 0) + 120_000)
    await restrictPrivateDirectory(directory, { recursive: false })
    expect(icaclsCalls()).toHaveLength(2)
  })
})
