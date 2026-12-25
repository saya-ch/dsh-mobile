import { describe, expect, it } from 'vitest'
import { importArkts } from './harmony-arkts-loader.js'

interface Gate { next(): number; current(candidate: number): boolean }
interface Queue { run<T>(operation: () => Promise<T>): Promise<T> }
interface Owner { begin(generation: number): void; cancel(): void; admit<T>(generation: number, factory: () => T): T }
interface SslTracker {
  admit(generation: number, cancel: () => void): number | null
  take(requestId: number): boolean
  cancelAll(): void
  size(): number
}
interface BodyCollector {
  checkContentLength(raw: string | string[] | undefined): boolean
  append(chunk: ArrayBuffer): boolean
  isOverflowed(): boolean
  byteLength(): number
  toUint8Array(): Uint8Array
}
const pause = () => new Promise<void>(resolve => setTimeout(resolve, 3))

interface DeviceModel {
  instanceId: string
  installationId: string | null
  deviceId: string
  displayName: string
  status: string
  deviceToken: string
  expiresAt: number
  caPem: string
  lastDocumentPath: string
  origin: { host: string; port: number; serialized: string }
  mode: 'LAN' | 'REMOTE'
  requiresCa: boolean
  lastConnectedAt: number
}
interface PairingModels {
  PairedDevice: new (...args: Array<Object | null>) => DeviceModel
  copyDevice(device: DeviceModel): DeviceModel
  encodeDevices(devices: DeviceModel[]): string
  decodeDevice(value: unknown): DeviceModel | null
  deviceKey(device: DeviceModel): string
  sameCredential(left: DeviceModel, right: DeviceModel): boolean
  safeDocumentPath(path: string): string
}

async function pairingModels(): Promise<PairingModels> {
  return await importArkts('../apps/harmony/entry/src/main/ets/model/PairingModels.ets') as PairingModels
}

describe('Harmony async ownership', () => {
  it('serialises an entire storage read-modify-write transaction', async () => {
    const { SerialQueue } = await importArkts('../apps/harmony/entry/src/main/ets/security/SerialQueue.ets') as { SerialQueue: new () => Queue }
    const queue = new SerialQueue()
    let rows: string[] = ['A']
    const events: string[] = []
    await Promise.all([
      queue.run(async () => {
        events.push('remove:read')
        await pause()
        rows = rows.filter(row => row !== 'A')
        await pause()
        events.push('remove:write')
      }),
      queue.run(async () => {
        events.push('upsert:read')
        rows.push('A')
        events.push('upsert:write')
      }),
    ])
    expect(events).toEqual(['remove:read', 'remove:write', 'upsert:read', 'upsert:write'])
    expect(rows).toEqual(['A'])
  })

  it('fences late callbacks and lets a later transaction recover after rejection', async () => {
    const { OperationGate } = await importArkts('../apps/harmony/entry/src/main/ets/security/OperationGate.ets') as { OperationGate: new () => Gate }
    const gate = new OperationGate()
    const first = gate.next()
    expect(gate.current(first)).toBe(true)
    const second = gate.next()
    expect(gate.current(first)).toBe(false)
    expect(gate.current(second)).toBe(true)

    const { SerialQueue } = await importArkts('../apps/harmony/entry/src/main/ets/security/SerialQueue.ets') as { SerialQueue: new () => Queue }
    const queue = new SerialQueue()
    await expect(queue.run(async () => { throw new Error('simulated storage failure') })).rejects.toThrow('simulated storage failure')
    await expect(queue.run(async () => 'readable again')).resolves.toBe('readable again')
  })

  it('does not create a native session after cancellation at an async boundary', async () => {
    const { RequestOwner } = await importArkts('../apps/harmony/entry/src/main/ets/security/RequestOwner.ets') as { RequestOwner: new () => Owner }
    const owner = new RequestOwner()
    owner.begin(1)
    owner.cancel()
    let created: number = 0
    expect(() => owner.admit(1, () => { created += 1; return {} })).toThrow('CANCELLED')
    expect(created).toBe(0)
    owner.begin(2)
    expect(owner.admit(2, () => 'new session')).toBe('new session')
  })

  it('preserves device fields through the native class copy and rejects encoded auth paths', async () => {
    const models = await pairingModels()
    const origin = { host: 'localhost', port: 3443, serialized: 'https://localhost:3443' }
    const device = new models.PairedDevice('a'.repeat(64), null, 'b'.repeat(32), 'Workstation', origin, 'c'.repeat(43), 10_000, '', '/', 'REACHABLE')
    const copy = models.copyDevice(device)
    expect(copy).not.toBe(device)
    expect(copy).toEqual(device)
    expect(models.safeDocumentPath('/%6dobile-access/login')).toBe('/')
    expect(models.safeDocumentPath('/safe/%2e%2e/mobile-access/login')).toBe('/')
    expect(models.safeDocumentPath('/dsh/file?name=a%20b')).toBe('/dsh/file?name=a%20b')
  })

  it('round trips a saved device with a canonical Origin and no installation ID', async () => {
    const models = await pairingModels()
    const origin = { host: '2001:db8::1', port: 3443, serialized: 'https://[2001:db8::1]:3443' }
    const device = new models.PairedDevice('a'.repeat(64), null, 'b'.repeat(32), 'Workstation', origin, 'c'.repeat(43), 10_000, '', '/', 'REACHABLE')
    const [stored] = JSON.parse(models.encodeDevices([device]))
    expect(stored.origin).toBe(origin.serialized)
    expect(models.decodeDevice(stored)).toEqual(device)
    expect(models.decodeDevice({ ...stored, origin })).toBeNull()
    expect(models.decodeDevice({ ...stored, origin: `${origin.serialized}/other` })).toBeNull()
    expect(models.decodeDevice({ ...stored, installationId: 12 })).toBeNull()
  })

  it('tracks concurrent SSL callbacks and cancels each pending request at most once', async () => {
    const { SslRequestTracker } = await importArkts('../apps/harmony/entry/src/main/ets/security/SslRequestTracker.ets') as {
      SslRequestTracker: new (maxPending?: number) => SslTracker
    }
    const tracker = new SslRequestTracker(32)
    const cancelled: string[] = []
    const ids: number[] = []
    for (let i = 0; i < 32; i++) {
      const id = tracker.admit(1, () => {
        if (i === 0) throw new Error('already settled')
        cancelled.push(`req-${i}`)
      })
      expect(id).not.toBeNull()
      ids.push(id!)
    }
    expect(tracker.size()).toBe(32)
    expect(tracker.admit(1, () => cancelled.push('overflow'))).toBeNull()

    expect(tracker.take(ids[1]!)).toBe(true)
    expect(tracker.take(ids[1]!)).toBe(false)
    expect(tracker.size()).toBe(31)

    tracker.cancelAll()
    expect(tracker.size()).toBe(0)
    expect(cancelled).not.toContain('req-1')
    expect(cancelled).toHaveLength(30)
    expect(tracker.take(ids[2]!)).toBe(false)
    tracker.cancelAll()
    expect(cancelled).toHaveLength(30)
  })

  it('bounds streaming response bodies and defensively copies chunks', async () => {
    const { BoundedBodyCollector } = await importArkts('../apps/harmony/entry/src/main/ets/security/BoundedBodyCollector.ets') as {
      BoundedBodyCollector: new (maxBytes: number) => BodyCollector
    }
    const collector = new BoundedBodyCollector(8)
    expect(collector.checkContentLength(undefined)).toBe(true)
    expect(collector.checkContentLength('8')).toBe(true)
    expect(collector.checkContentLength(['4', '8'])).toBe(true)

    const source = new Uint8Array([1, 2, 3, 4])
    expect(collector.append(source.buffer)).toBe(true)
    source.fill(9)
    expect(collector.byteLength()).toBe(4)

    const tail = new Uint8Array([5, 6, 7, 8])
    expect(collector.append(tail.buffer)).toBe(true)
    expect(collector.toUint8Array()).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))
    expect(collector.isOverflowed()).toBe(false)

    const overflow = new BoundedBodyCollector(8)
    expect(overflow.append(new Uint8Array([1, 2, 3, 4, 5]).buffer)).toBe(true)
    expect(overflow.append(new Uint8Array([6, 7, 8, 9]).buffer)).toBe(false)
    expect(overflow.isOverflowed()).toBe(true)
    expect(overflow.byteLength()).toBe(0)
    expect(overflow.toUint8Array()).toEqual(new Uint8Array(0))

    const headerOverflow = new BoundedBodyCollector(8)
    expect(headerOverflow.checkContentLength(['4', '9'])).toBe(false)
    expect(headerOverflow.isOverflowed()).toBe(true)
    expect(headerOverflow.append(new Uint8Array([1]).buffer)).toBe(false)
  })

  it('supports 13-arg PairedDevice, migrates legacy 10-field records, and enforces mode/credential rules', async () => {
    const models = await pairingModels()
    const lanOrigin = { host: '192.168.1.50', port: 3443, serialized: 'https://192.168.1.50:3443' }
    const remoteOrigin = { host: 'dsh.example.com', port: 443, serialized: 'https://dsh.example.com' }
    const inst = 'a'.repeat(64)
    const devId = 'b'.repeat(32)
    const tok = 'c'.repeat(43)

    const full = new models.PairedDevice(
      inst, null, devId, 'Studio', remoteOrigin, tok, 50_000, '', '/session/1', 'REACHABLE',
      'REMOTE', false, 12_345,
    )
    expect(full.mode).toBe('REMOTE')
    expect(full.requiresCa).toBe(false)
    expect(full.lastConnectedAt).toBe(12_345)
    expect(models.deviceKey(full)).toBe(`REMOTE:${inst}`)

    const [encoded] = JSON.parse(models.encodeDevices([full]))
    expect(encoded).toMatchObject({ mode: 'REMOTE', requiresCa: false, lastConnectedAt: 12_345 })
    expect(models.decodeDevice(encoded)).toEqual(full)

    // Legacy 10-field record without mode/requiresCa/lastConnectedAt
    const legacyLan = {
      instanceId: inst,
      installationId: null,
      deviceId: devId,
      displayName: 'Home PC',
      origin: lanOrigin.serialized,
      deviceToken: tok,
      expiresAt: 50_000,
      caPem: '-----BEGIN CERTIFICATE-----\nAQID\n-----END CERTIFICATE-----',
      lastDocumentPath: '/',
      status: 'REACHABLE',
    }
    const migratedLan = models.decodeDevice(legacyLan)
    expect(migratedLan).not.toBeNull()
    expect(migratedLan!.mode).toBe('LAN')
    expect(migratedLan!.requiresCa).toBe(true)
    expect(migratedLan!.lastConnectedAt).toBe(0)
    expect(models.deviceKey(migratedLan!)).toBe(`LAN:${inst}`)

    const migratedRemote = models.decodeDevice({ ...legacyLan, origin: remoteOrigin.serialized, caPem: '' })
    expect(migratedRemote).not.toBeNull()
    expect(migratedRemote!.mode).toBe('REMOTE')
    expect(migratedRemote!.requiresCa).toBe(false)
    expect(migratedRemote!.lastConnectedAt).toBe(0)

    // sameCredential differentiates mode and requiresCa
    const same = models.copyDevice(full)
    expect(models.sameCredential(full, same)).toBe(true)
    const differentMode = models.copyDevice(full)
    differentMode.mode = 'LAN'
    expect(models.sameCredential(full, differentMode)).toBe(false)
    const differentCa = models.copyDevice(full)
    differentCa.requiresCa = true
    expect(models.sameCredential(full, differentCa)).toBe(false)

    // Reject invalid mode, requiresCa, and lastConnectedAt
    expect(models.decodeDevice({ ...encoded, mode: 'VPN' })).toBeNull()
    expect(models.decodeDevice({ ...encoded, mode: 1 })).toBeNull()
    expect(models.decodeDevice({ ...encoded, requiresCa: 'yes' })).toBeNull()
    expect(models.decodeDevice({ ...encoded, requiresCa: true, caPem: '' })).toBeNull()
    expect(models.decodeDevice({ ...encoded, lastConnectedAt: -1 })).toBeNull()
    expect(models.decodeDevice({ ...encoded, lastConnectedAt: 1.5 })).toBeNull()
    expect(models.decodeDevice({ ...encoded, lastConnectedAt: '100' })).toBeNull()
  })
})
