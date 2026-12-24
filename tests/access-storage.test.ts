import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AccessController, AccessError, BoundedRateLimiter } from '../src/access.js'
import { JsonDeviceStore, MemoryDeviceStore, parseDeviceSnapshot, type DeviceSnapshot, type DeviceStore } from '../src/storage.js'

function controller(store: DeviceStore, now: () => number, overrides: Partial<ConstructorParameters<typeof AccessController>[1]> = {}): AccessController {
  return new AccessController(store, {
    pairingTtlMs: 60_000,
    deviceTtlMs: 3_600_000,
    sessionTtlMs: 30_000,
    maxDevices: 4,
    maxSessions: 4,
    rateLimitWindowMs: 60_000,
    maxPairingAttempts: 4,
    maxRateLimitKeys: 4,
    now,
    ...overrides,
  })
}

function legacySnapshot(token: string): DeviceSnapshot {
  return {
    version: 1,
    devices: [{
      id: 'a'.repeat(32),
      label: 'Legacy phone',
      tokenDigest: createHash('sha256').update(token).digest('hex'),
      createdAt: 1_000,
      expiresAt: 120_000,
      lastSeenAt: 1_000,
    }],
  }
}

describe('device and Session state', () => {
  it('validates a persistent credential without changing last-seen state or opening a Session', async () => {
    let current = 10_000
    const store = new MemoryDeviceStore()
    const access = controller(store, () => current)
    await access.initialize()
    const opened = await access.openPairing()
    const paired = await access.pair('source', opened.token)
    const durable = store.inspect()
    const sessions = access.metrics().sessions
    current += 1_000
    expect(access.authorizeDevice(paired.deviceToken)).toEqual({ deviceId: paired.deviceId, deviceExpiresAt: paired.deviceExpiresAt })
    expect(store.inspect()).toEqual(durable)
    expect(access.metrics().sessions).toBe(sessions)
    expect(() => access.authorizeDevice('unknown')).toThrow(AccessError)
    current = paired.deviceExpiresAt
    expect(() => access.authorizeDevice(paired.deviceToken)).toThrow(AccessError)
    await access.close()
  })

  it('names an unnamed device after what it is, so rows can be told apart', async () => {
    // The phone's pairing screen asks for the pairing code and nothing else, so a name is
    // almost never supplied. Without a fallback that carries the description, every row
    // read "Mobile device" and revoking one meant guessing.
    const store = new MemoryDeviceStore()
    const access = controller(store, () => 20_000)
    await access.initialize()
    const first = await access.openPairing()
    await access.pair('192.168.1.10', first.token, undefined, 'iPhone · Safari')
    const second = await access.openPairing()
    await access.pair('192.168.1.11', second.token, undefined, 'Android · Chrome')

    const devices = await access.authorizedDevices()
    const summaries = await access.listDevices()
    expect(summaries.map(summary => summary.label)).toEqual(['iPhone · Safari', 'Android · Chrome'])
    expect(summaries.map(summary => summary.client)).toEqual(['iPhone · Safari', 'Android · Chrome'])
    expect(new Set(summaries.map(summary => summary.id)).size).toBe(2)
    expect(devices).toHaveLength(2)
    await access.close()
  })

  it('keeps a name the phone actually supplied', async () => {
    const store = new MemoryDeviceStore()
    const access = controller(store, () => 21_000)
    await access.initialize()
    const opened = await access.openPairing()
    await access.pair('source', opened.token, 'Alice phone', 'iPhone · Safari')
    const summaries = await access.listDevices()
    expect(summaries[0]?.label).toBe('Alice phone')
    // The description is still recorded, so the row can show both.
    expect(summaries[0]?.client).toBe('iPhone · Safari')
    await access.close()
  })

  it('keeps a plain fallback name when there is neither a name nor a description', async () => {
    // The row renders the short id separately, so putting it in the name too showed the same
    // identifier twice and read like two different ones.
    const store = new MemoryDeviceStore()
    const access = controller(store, () => 22_000)
    await access.initialize()
    const opened = await access.openPairing()
    await access.pair('source', opened.token)
    const summaries = await access.listDevices()
    expect(summaries[0]?.label).toBe('Mobile device')
    expect(summaries[0]?.client).toBeUndefined()
    // The id is still the thing that separates two such devices.
    expect(summaries[0]?.id).toMatch(/^[0-9a-f]{32}$/u)
    await access.close()
  })

  it('persists only a device digest and consumes pairing exactly once', async () => {
    let current = 1_000_000
    const store = new MemoryDeviceStore()
    const access = controller(store, () => current)
    await access.initialize()
    const opened = await access.openPairing()
    const [first, second] = await Promise.allSettled([
      access.pair('192.168.1.3', opened.token, 'Phone'),
      access.pair('192.168.1.3', opened.token, 'Phone'),
    ])
    const successful = [first, second].find(result => result.status === 'fulfilled')
    const failed = [first, second].find(result => result.status === 'rejected')
    expect(successful?.status).toBe('fulfilled')
    expect(failed?.status).toBe('rejected')
    if (successful?.status !== 'fulfilled') throw new Error('pairing did not succeed')
    const durable = JSON.stringify(store.inspect())
    expect(durable).not.toContain(opened.token)
    expect(durable).not.toContain(successful.value.deviceToken)
    expect(store.inspect().devices[0]?.tokenDigest).toMatch(/^[a-f\d]{64}$/)
    expect(successful.value).not.toHaveProperty('nativeInstanceId')
    expect(store.inspect().devices[0]).not.toHaveProperty('nativeInstanceId')
    expect(store.inspect().version).toBe(2)

    const authorization = access.authorizeSession(successful.value.sessionToken)
    expect(() => access.assertCsrf(authorization, 'wrong')).toThrowError(AccessError)
    expect(() => access.assertCsrf(authorization, successful.value.csrfToken)).not.toThrow()

    current += 1_000
    const reloaded = controller(store, () => current)
    await reloaded.initialize()
    const renewed = await reloaded.renew(successful.value.deviceToken)
    expect(renewed).not.toHaveProperty('nativeInstanceId')
    expect(reloaded.authorizeSession(renewed.sessionToken).deviceId).toBe(successful.value.deviceId)
  })

  it('expires Sessions, logs out one Session, and revokes every Session for a device', async () => {
    let current = 5_000
    const access = controller(new MemoryDeviceStore(), () => current, { sessionTtlMs: 1_000 })
    const ended: string[] = []
    access.onSessionEnded((_authorization, reason) => { ended.push(reason) })
    await access.initialize()
    const opened = await access.openPairing()
    const paired = await access.pair('source', opened.token)
    const authorization = access.authorizeSession(paired.sessionToken)
    access.logout(authorization)
    expect(() => access.authorizeSession(paired.sessionToken)).toThrowError(AccessError)

    const renewed = await access.renew(paired.deviceToken)
    current += 1_001
    expect(() => access.authorizeSession(renewed.sessionToken)).toThrowError(AccessError)

    current += 1
    const again = await access.renew(paired.deviceToken)
    expect(await access.revokeDevice(paired.deviceId)).toBe(true)
    expect(ended).toContain('revoked')
    expect(() => access.authorizeSession(again.sessionToken)).toThrowError(AccessError)
    await expect(access.renew(paired.deviceToken)).rejects.toMatchObject({ status: 401, code: 'authentication_failed' })
  })

  it('distinguishes an expired device from a deleted, no-longer-known credential', async () => {
    let current = 20_000
    const access = controller(new MemoryDeviceStore(), () => current, { deviceTtlMs: 1_000 })
    await access.initialize()
    const firstWindow = await access.openPairing()
    const first = await access.pair('source-a', firstWindow.token)
    current = 21_001
    await expect(access.renew(first.deviceToken)).rejects.toMatchObject({ status: 401, code: 'device_expired' })

    current = 30_000
    const secondWindow = await access.openPairing()
    const second = await access.pair('source-b', secondWindow.token)
    await access.revokeDevice(second.deviceId)
    await expect(access.renew(second.deviceToken)).rejects.toMatchObject({ status: 401, code: 'authentication_failed' })
  })

  it('probes a device without creating a short-lived Session', async () => {
    let current = 25_000
    const access = controller(new MemoryDeviceStore(), () => current)
    await access.initialize()
    const opened = await access.openPairing()
    const paired = await access.pair('source', opened.token)
    const before = access.metrics().sessions

    const result = await access.probe(paired.deviceToken)

    expect(result).toMatchObject({ deviceId: paired.deviceId, deviceExpiresAt: paired.deviceExpiresAt })
    expect(access.metrics().sessions).toBe(before)
    await access.revokeDevice(paired.deviceId)
    await expect(access.probe(paired.deviceToken)).rejects.toMatchObject({ status: 401, code: 'authentication_failed' })
  })

  it.each(['renew', 'probe'] as const)('keeps lastSeenAt monotonic on %s after the host clock moves back', async operation => {
    let current = 50_000
    const store = new MemoryDeviceStore()
    const access = controller(store, () => current)
    await access.initialize()
    const paired = await access.pair('peer', (await access.openPairing()).token)
    current = 60_000
    await access[operation](paired.deviceToken)
    const beforeRollback = store.inspect()
    expect(beforeRollback.devices[0]?.lastSeenAt).toBe(current)

    current = 40_000
    const result = await access[operation](paired.deviceToken)
    expect(result.deviceId).toBe(paired.deviceId)
    if ('sessionExpiresAt' in result) expect(result.sessionExpiresAt).toBe(current + 30_000)
    expect(store.inspect()).toEqual(beforeRollback)
    expect(access.listDevices()[0]?.lastSeenAt).toBe(60_000)

    current = -1
    await expect(access[operation](paired.deviceToken)).rejects.toThrow('non-negative integer')
    expect(store.inspect()).toEqual(beforeRollback)

    current = 70_000
    await access[operation](paired.deviceToken)
    expect(store.inspect().devices[0]?.lastSeenAt).toBe(current)
    current = paired.deviceExpiresAt
    await expect(access[operation](paired.deviceToken)).rejects.toMatchObject({ code: 'device_expired' })
    await access.close()
  })

  it.each([
    ['lastSeenAt', 999],
    ['expiresAt', 1_000],
  ] as const)('identifies inconsistent %s on startup and leaves the complete pairing file intact', async (field, value) => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-timestamps-'))
    try {
      const file = join(directory, 'devices.json')
      const other = { ...legacySnapshot('another-token').devices[0], id: 'b'.repeat(32) }
      const body = JSON.stringify({
        version: 2,
        devices: [other, { ...legacySnapshot('legacy-token').devices[0], [field]: value }],
      })
      await writeFile(file, body)
      const access = controller(new JsonDeviceStore(file), () => 2_000)
      await expect(access.initialize()).rejects.toThrow(`device state contains inconsistent timestamps (${field}`)
      expect(() => access.authorizeDevice('another-token')).toThrow('not available')
      expect(await readFile(file, 'utf8')).toBe(body)
      expect(await readdir(directory)).toEqual(['devices.json'])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('caps a renewed Session at the persistent device expiry', async () => {
    let current = 30_000
    const access = controller(new MemoryDeviceStore(), () => current, {
      deviceTtlMs: 2_000,
      sessionTtlMs: 1_500,
    })
    await access.initialize()
    const opened = await access.openPairing()
    const paired = await access.pair('source', opened.token)
    current += 1_500

    const renewed = await access.renew(paired.deviceToken)
    expect(renewed.sessionExpiresAt).toBe(32_000)
    current = renewed.sessionExpiresAt
    expect(() => access.authorizeSession(renewed.sessionToken)).toThrowError(AccessError)
  })

  it('bounds Session eviction and attacker-controlled limiter keys', async () => {
    let current = 10_000
    const access = controller(new MemoryDeviceStore(), () => current, { maxSessions: 2 })
    await access.initialize()
    const opened = await access.openPairing()
    const paired = await access.pair('a', opened.token)
    current += 1
    const second = await access.renew(paired.deviceToken)
    current += 1
    const third = await access.renew(paired.deviceToken)
    expect(() => access.authorizeSession(paired.sessionToken)).toThrowError(AccessError)
    expect(access.authorizeSession(second.sessionToken).deviceId).toBe(paired.deviceId)
    expect(access.authorizeSession(third.sessionToken).deviceId).toBe(paired.deviceId)
    expect(access.metrics().sessions).toBe(2)

    const limiter = new BoundedRateLimiter(1, 1_000, 2)
    expect(limiter.take('one', current)).toBe(true)
    expect(limiter.take('one', current)).toBe(false)
    expect(limiter.take('two', current)).toBe(true)
    expect(limiter.take('three', current)).toBe(false)
    expect(limiter.size).toBe(2)
  })

  it('evicts the least recently used Session so an active phone survives renewal churn', async () => {
    let current = 10_000
    const access = controller(new MemoryDeviceStore(), () => current, { maxSessions: 3 })
    await access.initialize()
    const firstOpen = await access.openPairing()
    const android = await access.pair('android', firstOpen.token)
    current += 1
    const secondOpen = await access.openPairing()
    const iphone = await access.pair('iphone', secondOpen.token)
    current += 1
    const androidSecond = await access.renew(android.deviceToken)
    current += 1
    const androidThird = await access.renew(android.deviceToken)
    expect(() => access.authorizeSession(android.sessionToken)).toThrowError(AccessError)
    expect(access.authorizeSession(iphone.sessionToken).deviceId).toBe(iphone.deviceId)
    expect(access.authorizeSession(androidThird.sessionToken).deviceId).toBe(android.deviceId)

    current += 1
    const androidFourth = await access.renew(android.deviceToken)
    expect(access.authorizeSession(iphone.sessionToken).deviceId).toBe(iphone.deviceId)
    expect(() => access.authorizeSession(androidSecond.sessionToken)).toThrowError(AccessError)
    expect(access.authorizeSession(androidThird.sessionToken).deviceId).toBe(android.deviceId)
    expect(access.authorizeSession(androidFourth.sessionToken).deviceId).toBe(android.deviceId)
    expect(access.metrics().sessions).toBe(3)
    await access.close()
  })

  it('touchSession protects an active stream within a device share', async () => {
    let current = 10_000
    const access = controller(new MemoryDeviceStore(), () => current, { maxSessions: 3 })
    await access.initialize()
    const firstOpen = await access.openPairing()
    const stream = await access.pair('stream', firstOpen.token)
    const authorization = access.authorizeSession(stream.sessionToken)
    current += 1
    const streamSecond = await access.renew(stream.deviceToken)
    current += 1
    const secondOpen = await access.openPairing()
    const other = await access.pair('other', secondOpen.token)
    current += 1
    access.touchSession(authorization)
    current += 1
    const streamThird = await access.renew(stream.deviceToken)
    expect(access.authorizeSession(stream.sessionToken).deviceId).toBe(stream.deviceId)
    expect(() => access.authorizeSession(streamSecond.sessionToken)).toThrowError(AccessError)
    expect(access.authorizeSession(streamThird.sessionToken).deviceId).toBe(stream.deviceId)
    expect(access.authorizeSession(other.sessionToken).deviceId).toBe(other.deviceId)
    expect(access.metrics().sessions).toBe(3)
    await access.close()
  })

  it('keeps a device at fair share from evicting another device Session', async () => {
    let current = 10_000
    const access = controller(new MemoryDeviceStore(), () => current, { maxSessions: 3 })
    await access.initialize()
    const firstOpen = await access.openPairing()
    const busy = await access.pair('busy', firstOpen.token)
    current += 1
    const secondOpen = await access.openPairing()
    const other = await access.pair('other', secondOpen.token)
    current += 1
    const busySecond = await access.renew(busy.deviceToken)
    current += 1
    access.authorizeSession(busy.sessionToken)
    current += 1
    access.authorizeSession(busySecond.sessionToken)
    current += 1
    const busyThird = await access.renew(busy.deviceToken)
    expect(() => access.authorizeSession(busy.sessionToken)).toThrowError(AccessError)
    expect(access.authorizeSession(busySecond.sessionToken).deviceId).toBe(busy.deviceId)
    expect(access.authorizeSession(busyThird.sessionToken).deviceId).toBe(busy.deviceId)
    expect(access.authorizeSession(other.sessionToken).deviceId).toBe(other.deviceId)
    expect(access.metrics().sessions).toBe(3)
    await access.close()
  })

  it('compares all tied largest holders by recency when an under-share device arrives', async () => {
    let current = 10_000
    const access = controller(new MemoryDeviceStore(), () => current, { maxSessions: 4 })
    await access.initialize()
    const firstOpen = await access.openPairing()
    const first = await access.pair('first', firstOpen.token)
    current += 1
    const secondOpen = await access.openPairing()
    const second = await access.pair('second', secondOpen.token)
    current += 1
    const firstSecond = await access.renew(first.deviceToken)
    current += 1
    const secondSecond = await access.renew(second.deviceToken)
    current += 1
    access.authorizeSession(first.sessionToken)
    current += 1
    access.authorizeSession(firstSecond.sessionToken)
    current += 1
    const thirdOpen = await access.openPairing()
    const third = await access.pair('third', thirdOpen.token)
    expect(access.authorizeSession(first.sessionToken).deviceId).toBe(first.deviceId)
    expect(access.authorizeSession(firstSecond.sessionToken).deviceId).toBe(first.deviceId)
    expect(() => access.authorizeSession(second.sessionToken)).toThrowError(AccessError)
    expect(access.authorizeSession(secondSecond.sessionToken).deviceId).toBe(second.deviceId)
    expect(access.authorizeSession(third.sessionToken).deviceId).toBe(third.deviceId)
    expect(access.metrics().sessions).toBe(4)
    await access.close()
  })

  it('rate-limits failed pairing without blocking the valid one-time secret', async () => {
    const access = controller(new MemoryDeviceStore(), () => 20_000, { maxPairingAttempts: 2 })
    await access.initialize()
    const opened = await access.openPairing()
    await expect(access.pair('source', 'wrong')).rejects.toMatchObject({ status: 401 })
    await expect(access.pair('source', 'wrong-again')).rejects.toMatchObject({ status: 401 })
    await expect(access.pair('source', 'wrong-third')).rejects.toMatchObject({ status: 429 })
    const paired = await access.pair('source', opened.token)
    expect(paired.deviceId).toMatch(/^[a-f\d]{32}$/)
  })

  it('waits for an accepted durable mutation before teardown completes', async () => {
    const backing = new MemoryDeviceStore()
    let releaseSave!: () => void
    const saveGate = new Promise<void>(resolve => { releaseSave = resolve })
    let announceSave!: () => void
    const saveStarted = new Promise<void>(resolve => { announceSave = resolve })
    const store: DeviceStore = {
      load: () => backing.load(),
      async save(snapshot: DeviceSnapshot) {
        announceSave()
        await saveGate
        await backing.save(snapshot)
      },
    }
    const access = controller(store, () => 30_000)
    await access.initialize()
    const opened = await access.openPairing()
    const pairing = access.pair('source', opened.token)
    await saveStarted

    let closed = false
    const closing = access.close().then(() => { closed = true })
    await Promise.resolve()
    expect(closed).toBe(false)
    await expect(access.openPairing()).rejects.toThrow(/not available/)

    releaseSave()
    await Promise.all([pairing, closing])
    expect(closed).toBe(true)
    expect(access.metrics().sessions).toBe(0)
  })

  it('fails closed on malformed or duplicate durable identities', () => {
    expect(() => parseDeviceSnapshot({ version: 0, devices: [] })).toThrow(/unsupported/)
    const device = {
      id: 'a'.repeat(32),
      label: 'Phone',
      tokenDigest: 'b'.repeat(64),
      createdAt: 1,
      expiresAt: 2,
      lastSeenAt: 1,
    }
    expect(() => parseDeviceSnapshot({ version: 1, devices: [device, device] })).toThrow(/duplicate/)
    expect(() => parseDeviceSnapshot({ version: 1, devices: [{ ...device, tokenDigest: 'raw-token' }] })).toThrow(/digest/)
  })
})

describe('persistent device authorization metadata', () => {
  it('reads each time from the shared authoritative store instead of using a stale controller cache', async () => {
    let current = 100_000
    const store = new MemoryDeviceStore()
    const writer = controller(store, () => current)
    await writer.initialize()
    const opened = await writer.openPairing()
    const paired = await writer.pair('peer', opened.token)
    const reader = controller(store, () => current)
    await reader.initialize()

    const before = store.inspect()
    const metadata = await reader.authorizedDevices()
    expect(metadata).toEqual([{ id: paired.deviceId, expiresAt: paired.deviceExpiresAt }])
    expect(metadata[0]).not.toHaveProperty('tokenDigest')
    expect(JSON.stringify(metadata)).not.toContain(paired.deviceToken)
    expect(reader.metrics().sessions).toBe(0)
    expect(store.inspect()).toEqual(before)

    expect(await writer.revokeDevice(paired.deviceId)).toBe(true)
    expect(reader.listDevices()).toHaveLength(1)
    expect(await reader.authorizedDevices()).toEqual([])
    await writer.close()
    await reader.close()
  })

  it('returns frozen metadata only and filters persistent expiry without renewing or writing', async () => {
    let current = 20_000
    const backing = new MemoryDeviceStore()
    let saves = 0
    const store: DeviceStore = {
      load: () => backing.load(),
      async save(snapshot) { saves++; await backing.save(snapshot) },
    }
    const access = controller(store, () => current, { deviceTtlMs: 1_000 })
    await access.initialize()
    const opened = await access.openPairing()
    const paired = await access.pair('peer', opened.token)
    const before = backing.inspect()
    const sessions = access.metrics().sessions
    const initialSaves = saves
    const visible = await access.authorizedDevices()
    expect(visible).toEqual([{ id: paired.deviceId, expiresAt: 21_000 }])
    expect(Object.keys(visible[0]!)).toEqual(['id', 'expiresAt'])
    expect(Object.isFrozen(visible)).toBe(true)
    expect(Object.isFrozen(visible[0])).toBe(true)
    expect(Reflect.set(visible[0]!, 'expiresAt', 1)).toBe(false)
    expect(await access.authorizedDevices()).toEqual([{ id: paired.deviceId, expiresAt: 21_000 }])
    current = paired.deviceExpiresAt
    expect(await access.authorizedDevices()).toEqual([])
    expect(backing.inspect()).toEqual(before)
    expect(saves).toBe(initialSaves)
    expect(access.metrics().sessions).toBe(sessions)
    await access.close()
  })

  it('allows a plugin removal observer to register before controller initialization', async () => {
    const access = controller(new MemoryDeviceStore(), () => 30_000)
    const removed: string[] = []
    access.onDevicesRemoved(ids => { removed.push(...ids) })
    await access.initialize()
    const opened = await access.openPairing()
    const paired = await access.pair('peer', opened.token)
    await access.revokeDevice(paired.deviceId)
    expect(removed).toEqual([paired.deviceId])
    await access.close()
  })

  it('keeps persistent authorization after short-session logout without emitting removal', async () => {
    const store = new MemoryDeviceStore()
    const access = controller(store, () => 40_000)
    await access.initialize()
    const opened = await access.openPairing()
    const paired = await access.pair('peer', opened.token)
    const removed: string[] = []
    access.onDevicesRemoved(ids => { removed.push(...ids) })
    access.logout(access.authorizeSession(paired.sessionToken))
    expect(await access.authorizedDevices()).toEqual([{ id: paired.deviceId, expiresAt: paired.deviceExpiresAt }])
    expect(removed).toEqual([])
    await access.close()
  })

  it('reports dormant and expired stored ids on revoke and reset only after durable commit', async () => {
    let current = 50_000
    const backing = new MemoryDeviceStore()
    const access = controller(backing, () => current, { deviceTtlMs: 1_000 })
    await access.initialize()
    const firstWindow = await access.openPairing()
    const first = await access.pair('peer-a', firstWindow.token)
    const secondWindow = await access.openPairing()
    const second = await access.pair('peer-b', secondWindow.token)
    const thirdWindow = await access.openPairing()
    const third = await access.pair('peer-c', thirdWindow.token)
    access.logout(access.authorizeSession(first.sessionToken))
    access.logout(access.authorizeSession(second.sessionToken))
    access.logout(access.authorizeSession(third.sessionToken))

    expect(access.metrics().sessions).toBe(0)
    const notifications: Array<{ ids: readonly string[]; reason: string; durableCount: number; memoryCount: number }> = []
    access.onDevicesRemoved((ids, reason) => { notifications.push({ ids, reason, durableCount: backing.inspect().devices.length, memoryCount: access.listDevices().length }) })
    await access.revokeDevice(first.deviceId)
    expect(notifications).toEqual([{ ids: [first.deviceId], reason: 'revoked', durableCount: 2, memoryCount: 2 }])
    await expect(access.revokeDevice(first.deviceId)).resolves.toBe(false)
    expect(notifications).toHaveLength(1)

    current = Math.max(second.deviceExpiresAt, third.deviceExpiresAt)
    expect(await access.authorizedDevices()).toEqual([])
    await access.resetDevices()
    expect(notifications).toHaveLength(2)
    expect(notifications[1]).toEqual({ ids: [second.deviceId, third.deviceId], reason: 'reset', durableCount: 0, memoryCount: 0 })
    expect(backing.inspect().devices).toEqual([])
    await access.close()
  })

  it('does not emit before a slow durable revocation commits', async () => {
    const backing = new MemoryDeviceStore()
    let hold = false
    let announceSave!: () => void
    let releaseSave!: () => void
    const saveStarted = new Promise<void>(resolve => { announceSave = resolve })
    const saveBarrier = new Promise<void>(resolve => { releaseSave = resolve })
    const store: DeviceStore = {
      load: () => backing.load(),
      async save(snapshot) { if (hold) { hold = false; announceSave(); await saveBarrier }; await backing.save(snapshot) },
    }
    const access = controller(store, () => 60_000)
    await access.initialize()
    const opened = await access.openPairing()
    const paired = await access.pair('peer', opened.token)
    const notifications: string[][] = []
    access.onDevicesRemoved(ids => { notifications.push([...ids]) })
    hold = true
    const revoking = access.revokeDevice(paired.deviceId)
    await saveStarted
    expect(notifications).toEqual([])
    releaseSave()
    await expect(revoking).resolves.toBe(true)
    expect(notifications).toEqual([[paired.deviceId]])
    expect(backing.inspect().devices).toEqual([])
    await access.close()
  })

  it('does not emit or change authorization when the durable revoke save fails at a barrier', async () => {
    const backing = new MemoryDeviceStore()
    let failSave = false
    let holdFailure = false
    let announceFailure!: () => void
    let releaseFailure!: () => void
    const failureStarted = new Promise<void>(resolve => { announceFailure = resolve })
    const failureBarrier = new Promise<void>(resolve => { releaseFailure = resolve })
    const store: DeviceStore = {
      load: () => backing.load(),
      async save(snapshot) {
        if (failSave) {
          if (holdFailure) { holdFailure = false; announceFailure(); await failureBarrier }
          throw new Error('disk full')
        }
        await backing.save(snapshot)
      },
    }
    const access = controller(store, () => 70_000)
    await access.initialize()
    const opened = await access.openPairing()
    const paired = await access.pair('peer', opened.token)
    const before = backing.inspect()
    const notifications: string[][] = []
    access.onDevicesRemoved(ids => { notifications.push([...ids]) })
    failSave = true
    holdFailure = true
    const revoking = access.revokeDevice(paired.deviceId)
    await failureStarted
    expect(notifications).toEqual([])
    expect(access.authorizeDevice(paired.deviceToken).deviceId).toBe(paired.deviceId)
    releaseFailure()
    await expect(revoking).rejects.toThrow('disk full')
    expect(notifications).toEqual([])
    expect(backing.inspect()).toEqual(before)
    expect(access.authorizeDevice(paired.deviceToken).deviceId).toBe(paired.deviceId)
    await access.close()
  })

  it('isolates synchronous and asynchronous observer failures from other observers and session cleanup', async () => {
    const access = controller(new MemoryDeviceStore(), () => 80_000)
    await access.initialize()
    const opened = await access.openPairing()
    const paired = await access.pair('peer', opened.token)
    const ended: string[] = []
    const observed: string[] = []
    access.onSessionEnded(authorization => { ended.push(authorization.deviceId) })
    access.onDevicesRemoved(() => { throw new Error('private listener error') })
    access.onDevicesRemoved(async () => { throw new Error('private async listener error') })
    access.onDevicesRemoved(ids => { observed.push(...ids) })
    await expect(access.revokeDevice(paired.deviceId)).resolves.toBe(true)
    expect(observed).toEqual([paired.deviceId])
    expect(ended).toEqual([paired.deviceId])
    expect(access.metrics().sessions).toBe(0)
    await access.close()
  })

  it('rejects a failed fresh metadata load and stops disposed listeners', async () => {
    const backing = new MemoryDeviceStore()
    let failLoad = false
    const store: DeviceStore = {
      async load() { if (failLoad) throw new Error('metadata store unavailable'); return backing.load() },
      save: snapshot => backing.save(snapshot),
    }
    const access = controller(store, () => 90_000)
    await access.initialize()
    const opened = await access.openPairing()
    const paired = await access.pair('peer', opened.token)
    const calls: string[] = []
    const unsubscribe = access.onDevicesRemoved(ids => { calls.push(...ids) })
    unsubscribe()
    await access.revokeDevice(paired.deviceId)
    expect(calls).toEqual([])

    failLoad = true
    await expect(access.authorizedDevices()).rejects.toThrow('metadata store unavailable')
    await access.close()
    expect(calls).toEqual([])
    expect(() => access.onDevicesRemoved(() => undefined)).toThrow(/not available/u)
    await expect(access.authorizedDevices()).rejects.toThrow(/not available/u)
    await expect(access.revokeDevice(paired.deviceId)).rejects.toThrow(/not available/u)
  })

  it('does not emit for unknown-id revocation', async () => {
    const access = controller(new MemoryDeviceStore(), () => 100_000)
    await access.initialize()
    const calls: string[] = []
    access.onDevicesRemoved(ids => { calls.push(...ids) })
    await expect(access.revokeDevice('a'.repeat(32))).resolves.toBe(false)
    expect(calls).toEqual([])
    await access.close()
  })

  it('shares authorization metadata reads for a short TTL and still filters expiry on every call', async () => {
    let current = 20_000
    const backing = new MemoryDeviceStore()
    let loads = 0
    const store: DeviceStore = {
      async load() { loads++; return backing.load() },
      async save(snapshot) { await backing.save(snapshot) },
    }
    const access = controller(store, () => current, { deviceTtlMs: 500 })
    await access.initialize()
    expect(loads).toBe(1)
    const opened = await access.openPairing()
    const paired = await access.pair('peer', opened.token)
    const afterPairLoads = loads
    const first = await access.authorizedDevices()
    expect(first).toEqual([{ id: paired.deviceId, expiresAt: paired.deviceExpiresAt }])
    expect(loads).toBe(afterPairLoads + 1)
    expect(await access.authorizedDevices()).toEqual(first)
    expect(loads).toBe(afterPairLoads + 1)

    // Expiry is evaluated against the current clock even while cached metadata is still fresh.
    current = paired.deviceExpiresAt
    expect(await access.authorizedDevices()).toEqual([])
    expect(loads).toBe(afterPairLoads + 1)

    // Once the short TTL passes, the authoritative store is read again.
    current = paired.deviceExpiresAt + 1_000
    expect(await access.authorizedDevices()).toEqual([])
    expect(loads).toBe(afterPairLoads + 2)
    await access.close()
  })

  it('invalidates the shared authorization metadata cache on pair, revoke and reset across controllers', async () => {
    let current = 100_000
    const backing = new MemoryDeviceStore()
    let loads = 0
    const store: DeviceStore = {
      async load() { loads++; return backing.load() },
      async save(snapshot) { await backing.save(snapshot) },
    }
    const writer = controller(store, () => current)
    const reader = controller(store, () => current)
    await writer.initialize()
    await reader.initialize()
    const initialLoads = loads
    expect(await reader.authorizedDevices()).toEqual([])
    expect(loads).toBe(initialLoads + 1)
    expect(await reader.authorizedDevices()).toEqual([])
    expect(loads).toBe(initialLoads + 1)

    const firstWindow = await writer.openPairing()
    const first = await writer.pair('first', firstWindow.token)
    expect(await reader.authorizedDevices()).toEqual([{ id: first.deviceId, expiresAt: first.deviceExpiresAt }])
    expect(loads).toBe(initialLoads + 2)

    const secondWindow = await writer.openPairing()
    const second = await writer.pair('second', secondWindow.token)
    expect(await reader.authorizedDevices()).toEqual([
      { id: first.deviceId, expiresAt: first.deviceExpiresAt },
      { id: second.deviceId, expiresAt: second.deviceExpiresAt },
    ])
    expect(loads).toBe(initialLoads + 3)

    expect(await writer.revokeDevice(first.deviceId)).toBe(true)
    expect(await reader.authorizedDevices()).toEqual([{ id: second.deviceId, expiresAt: second.deviceExpiresAt }])
    expect(loads).toBe(initialLoads + 4)

    await writer.resetDevices()
    expect(await reader.authorizedDevices()).toEqual([])
    expect(loads).toBe(initialLoads + 5)
    await writer.close()
    await reader.close()
  })

  it('invalidates cached authorization when a built-in store is saved directly', async () => {
    const current = 100_000
    const store = new MemoryDeviceStore()
    const access = controller(store, () => current)
    await access.initialize()
    const opened = await access.openPairing()
    const paired = await access.pair('peer', opened.token)
    expect(await access.authorizedDevices()).toEqual([{ id: paired.deviceId, expiresAt: paired.deviceExpiresAt }])
    await store.save({ version: 2, devices: [] })
    expect(await access.authorizedDevices()).toEqual([])
    await access.close()
  })
})

describe('native credential identity', () => {
  it.each([1, 2] as const)('retains optional bindings and the input snapshot version %s', version => {
    const device = { ...legacySnapshot('legacy-token').devices[0]!, nativeInstanceId: 'b'.repeat(64) }
    const parsed = parseDeviceSnapshot({ version, devices: [{ ...device, discarded: 'not persisted' }] })
    expect(parsed).toEqual({ version, devices: [device] })
    expect(parseDeviceSnapshot({ version, devices: legacySnapshot('legacy-token').devices }).devices[0])
      .not.toHaveProperty('nativeInstanceId')
  })

  it.each([1, 2] as const)('rejects an invalid binding rather than treating version %s as legacy', version => {
    for (const nativeInstanceId of [null, '', 'a'.repeat(63), 'A'.repeat(64), 3]) {
      expect(() => parseDeviceSnapshot({
        version,
        devices: [{ ...legacySnapshot('legacy-token').devices[0], nativeInstanceId }],
      })).toThrow('invalid native instance id')
    }
    expect(() => parseDeviceSnapshot({ version: 3, devices: [] })).toThrow('unsupported version')
  })

  it('keeps legacy identities unbound and new identities bound across writes and restart', async () => {
    const legacyToken = 'legacy-token'
    const pairingInstanceId = 'b'.repeat(64)
    const legacyInstanceId = 'c'.repeat(64)
    const store = new MemoryDeviceStore(legacySnapshot(legacyToken))
    const access = controller(store, () => 2_000, { pairingInstanceId, legacyInstanceId })
    await access.initialize()
    expect(store.inspect().version).toBe(1)

    const legacyRenewed = await access.renew(legacyToken)
    expect(legacyRenewed.nativeInstanceId).toBe(legacyInstanceId)
    expect((await access.probe(legacyToken)).nativeInstanceId).toBe(legacyInstanceId)
    expect(access.authorizeDevice(legacyToken).nativeInstanceId).toBe(legacyInstanceId)
    expect(store.inspect().version).toBe(2)
    expect(store.inspect().devices[0]).not.toHaveProperty('nativeInstanceId')

    const opened = await access.openPairing()
    const paired = await access.pair('source', opened.token)
    expect(paired.nativeInstanceId).toBe(pairingInstanceId)
    expect(store.inspect().devices.find(device => device.id === paired.deviceId)?.nativeInstanceId).toBe(pairingInstanceId)
    expect(access.listDevices().every(device => !('nativeInstanceId' in device))).toBe(true)
    await access.close()

    const restarted = controller(store, () => 3_000, { pairingInstanceId: 'd'.repeat(64), legacyInstanceId })
    await restarted.initialize()
    expect((await restarted.renew(legacyToken)).nativeInstanceId).toBe(legacyInstanceId)
    expect((await restarted.renew(paired.deviceToken)).nativeInstanceId).toBe(pairingInstanceId)
    expect((await restarted.probe(paired.deviceToken)).nativeInstanceId).toBe(pairingInstanceId)
    expect(restarted.authorizeDevice(paired.deviceToken).nativeInstanceId).toBe(pairingInstanceId)
    expect(store.inspect().devices.find(device => device.id === 'a'.repeat(32))).not.toHaveProperty('nativeInstanceId')
    await restarted.close()
  })

  it('falls back to the pairing identity for an unbound credential without a legacy option', async () => {
    const store = new MemoryDeviceStore(legacySnapshot('legacy-token'))
    const access = controller(store, () => 2_000, { pairingInstanceId: 'b'.repeat(64) })
    await access.initialize()
    expect((await access.renew('legacy-token')).nativeInstanceId).toBe('b'.repeat(64))
    expect((await access.probe('legacy-token')).nativeInstanceId).toBe('b'.repeat(64))
    expect(store.inspect().devices[0]).not.toHaveProperty('nativeInstanceId')
    await access.close()
  })

  it('omits native identity fields for an unbound credential without either identity option', async () => {
    const store = new MemoryDeviceStore(legacySnapshot('legacy-token'))
    const access = controller(store, () => 2_000)
    await access.initialize()
    expect(await access.renew('legacy-token')).not.toHaveProperty('nativeInstanceId')
    expect(await access.probe('legacy-token')).not.toHaveProperty('nativeInstanceId')
    expect(access.authorizeDevice('legacy-token')).not.toHaveProperty('nativeInstanceId')
    expect(store.inspect().devices[0]).not.toHaveProperty('nativeInstanceId')
    await access.close()
  })

  it('loads legacy memory snapshots unchanged and writes the current format with or without bindings', async () => {
    const legacy = legacySnapshot('legacy-token')
    const store = new MemoryDeviceStore(legacy)
    expect(await store.load()).toEqual(legacy)
    await store.save(legacy)
    expect(await store.load()).toEqual({ version: 2, devices: legacy.devices })
    const bound = { ...legacy.devices[0]!, nativeInstanceId: 'b'.repeat(64) }
    await store.save({ version: 1, devices: [bound] })
    expect(await store.load()).toEqual({ version: 2, devices: [bound] })
  })

  it.each(['unknown', 'revoked', 'expired'] as const)('rejects a %s token before returning an identity or changing state', async mode => {
    let current = 2_000
    const store = new MemoryDeviceStore()
    const access = controller(store, () => current, {
      pairingInstanceId: 'b'.repeat(64),
      legacyInstanceId: 'c'.repeat(64),
      deviceTtlMs: 1_000,
    })
    await access.initialize()
    const opened = await access.openPairing()
    const paired = await access.pair('source', opened.token)
    if (mode === 'revoked') await access.revokeDevice(paired.deviceId)
    if (mode === 'expired') current = paired.deviceExpiresAt
    const token = mode === 'unknown' ? 'unknown-token' : paired.deviceToken
    const before = store.inspect()
    const sessions = access.metrics().sessions
    const code = mode === 'expired' ? 'device_expired' : 'authentication_failed'
    await expect(access.renew(token)).rejects.toMatchObject({ status: 401, code })
    await expect(access.probe(token)).rejects.toMatchObject({ status: 401, code })
    expect(() => access.authorizeDevice(token)).toThrow(AccessError)
    expect(store.inspect()).toEqual(before)
    expect(access.metrics().sessions).toBe(sessions)
    await access.close()
  })

  it('does not issue a bound device credential or Session when the pairing write fails', async () => {
    const backing = new MemoryDeviceStore()
    const store: DeviceStore = {
      load: () => backing.load(),
      async save() { throw new Error('disk full') },
    }
    const access = controller(store, () => 2_000, { pairingInstanceId: 'b'.repeat(64) })
    await access.initialize()
    const opened = await access.openPairing()
    await expect(access.pair('source', opened.token)).rejects.toThrow('disk full')
    expect(backing.inspect()).toEqual({ version: 1, devices: [] })
    expect(access.listDevices()).toEqual([])
    expect(access.metrics().sessions).toBe(0)
    expect(access.pairingStatus().open).toBe(false)
    await access.close()
  })

  it.each(['renew', 'probe'] as const)('retains the binding and existing Session when a %s write fails', async operation => {
    let current = 2_000
    const backing = new MemoryDeviceStore()
    let rejectSave = false
    const store: DeviceStore = {
      load: () => backing.load(),
      async save(snapshot) {
        if (rejectSave) throw new Error('disk full')
        await backing.save(snapshot)
      },
    }
    const access = controller(store, () => current, { pairingInstanceId: 'b'.repeat(64) })
    await access.initialize()
    const opened = await access.openPairing()
    const paired = await access.pair('source', opened.token)
    const before = backing.inspect()
    const sessions = access.metrics().sessions
    current += 1_000
    rejectSave = true
    await expect(access[operation](paired.deviceToken)).rejects.toThrow('disk full')
    expect(backing.inspect()).toEqual(before)
    expect(access.metrics().sessions).toBe(sessions)
    expect(access.authorizeSession(paired.sessionToken).deviceId).toBe(paired.deviceId)
    expect(access.authorizeDevice(paired.deviceToken).nativeInstanceId).toBe('b'.repeat(64))
    await access.close()
  })

  it('coalesces concurrent authorizedDevices loads, evaluates expiry per caller, fences invalidation, and retries failures', async () => {
    let clockA = 1_000
    let clockB = 50_000
    const pendingLoads: Array<{
      resolve(snapshot: DeviceSnapshot): void
      reject(error: unknown): void
    }> = []
    const makeSnapshot = (idChar: string, expiresAt: number): DeviceSnapshot => ({
      version: 2,
      devices: [{
        id: idChar.repeat(32),
        label: 'Phone',
        tokenDigest: '2'.repeat(64),
        createdAt: 100,
        expiresAt,
        lastSeenAt: 100,
      }],
    })
    const backing = new MemoryDeviceStore(makeSnapshot('1', 100_000))
    const wrappedStore: DeviceStore = {
      load() {
        return new Promise<DeviceSnapshot>((resolve, reject) => {
          pendingLoads.push({ resolve, reject })
        })
      },
      save(snapshot) {
        return backing.save(snapshot)
      },
    }
    const accessA = controller(wrappedStore, () => clockA)
    const accessB = controller(wrappedStore, () => clockB)
    const initA = accessA.initialize()
    const initB = accessB.initialize()
    expect(pendingLoads).toHaveLength(2)
    pendingLoads.shift()!.resolve(makeSnapshot('1', 100_000))
    pendingLoads.shift()!.resolve(makeSnapshot('1', 100_000))
    await Promise.all([initA, initB])

    // Concurrent authorizedDevices() calls share one store load; each caller evaluates expiry with its own clock.
    const callA = accessA.authorizedDevices()
    const callB = accessB.authorizedDevices()
    expect(pendingLoads).toHaveLength(1)
    pendingLoads.shift()!.resolve(makeSnapshot('1', 20_000))
    const [resultA, resultB] = await Promise.all([callA, callB])
    expect(resultA).toEqual([{ id: '1'.repeat(32), expiresAt: 20_000 }])
    expect(resultB).toEqual([])

    // Error does not poison the cache; the next call retries.
    clockA = 5_000
    const failing = accessA.authorizedDevices()
    expect(pendingLoads).toHaveLength(1)
    pendingLoads.shift()!.reject(new Error('transient read failure'))
    await expect(failing).rejects.toThrow('transient read failure')

    // Invalidation (revokeDevice) during an in-flight load fences the stale result and starts a fresh load.
    const staleCall = accessA.authorizedDevices()
    expect(pendingLoads).toHaveLength(1)
    const staleLoad = pendingLoads.shift()!
    await accessA.revokeDevice('1'.repeat(32))
    const freshCall = accessA.authorizedDevices()
    expect(pendingLoads).toHaveLength(1)
    staleLoad.resolve(makeSnapshot('1', 100_000))
    pendingLoads.shift()!.resolve(makeSnapshot('3', 100_000))
    await staleCall
    expect(await freshCall).toEqual([{ id: '3'.repeat(32), expiresAt: 100_000 }])
    // Cached entry must reflect the fresh load, never the stale one.
    expect(await accessA.authorizedDevices()).toEqual([{ id: '3'.repeat(32), expiresAt: 100_000 }])

    // Closing controller A while shared load is in flight fails only A; controller B still succeeds.
    clockA = 10_000
    const retryA = accessA.authorizedDevices()
    const waiterB = accessB.authorizedDevices()
    expect(pendingLoads).toHaveLength(1)
    const closingA = accessA.close()
    pendingLoads.shift()!.resolve(makeSnapshot('4', 100_000))
    await closingA
    await expect(retryA).rejects.toThrow('access controller is not available')
    expect(await waiterB).toEqual([{ id: '4'.repeat(32), expiresAt: 100_000 }])
    await accessB.close()
  })
})
