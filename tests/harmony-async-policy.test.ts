import { describe, expect, it } from 'vitest'
import { importArkts } from './harmony-arkts-loader.js'

interface Gate { next(): number; current(candidate: number): boolean }
interface Queue { run<T>(operation: () => Promise<T>): Promise<T> }
interface Owner { begin(generation: number): void; cancel(): void; admit<T>(generation: number, factory: () => T): T }
const pause = () => new Promise<void>(resolve => setTimeout(resolve, 3))

interface DeviceModel { instanceId: string; status: string; deviceToken: string; origin: { host: string; port: number; serialized: string } }
interface PairingModels {
  PairedDevice: new (...args: Array<Object | null>) => DeviceModel
  copyDevice(device: DeviceModel): DeviceModel
  encodeDevices(devices: DeviceModel[]): string
  decodeDevice(value: unknown): DeviceModel | null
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
})
