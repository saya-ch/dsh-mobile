import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IrohController } from '../src/iroh.js'
import { decodeIrohEvent } from '../src/iroh-sidecar.js'
import type { IrohComponentManager } from '../src/iroh-component.js'
import { irohOrigin } from '../src/iroh-origin.js'

const ENDPOINT = 'a'.repeat(64)
const roots: string[] = []
const prefix = 'dsh-mobile-iroh-relay-unreachable-test-'

afterEach(async () => {
  for (const root of roots.splice(0)) {
    if (resolve(root) === root && basename(root).startsWith(prefix) && resolve(root, '..') === resolve(tmpdir())) {
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } else throw new Error('Refusing to remove an unowned fixture')
  }
})

class FakeStdio extends EventEmitter {
  destroyed = false
  writableLength = 0
  readonly written: string[] = []
  private readonly buffered: Array<string | Buffer> = []
  read(): string | Buffer | null { return null }
  write(chunk: string): boolean {
    this.written.push(chunk)
    return true
  }
  resume(): void { /* no-op */ }
}

class FakeChild extends EventEmitter {
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  readonly stdin = new FakeStdio()
  readonly stdout = new FakeStdio()
  readonly stderr = new FakeStdio()
  kill(): boolean {
    if (this.exitCode !== null) return false
    this.exitCode = 0
    queueMicrotask(() => this.emit('close', 0, null))
    return true
  }
}

function fakeStore(enabled = false): { load: () => Promise<{ version: 1; enabled: boolean }>; save: (state: { version: 1; enabled: boolean }) => Promise<void> } {
  return {
    load: async () => ({ version: 1 as const, enabled }),
    save: async () => undefined,
  }
}

function fakeComponent(executable: string | null = '/sidecar/host', version = '0.1.0-alpha.3'): IrohComponentManager {
  const status = () => {
    if (executable === null) throw new Error('iroh_companion_missing')
    return { supported: true, installed: true, version, downloadBytes: 128, installedBytes: 128, sourceUrl: '', releasePage: '', storagePath: executable }
  }
  return {
    executable: executable ?? undefined,
    install: async () => status(),
    ensureAvailable: async () => status(),
    status: () => status(),
  } as unknown as IrohComponentManager
}

function fakeGateway() {
  return {
    address: () => ({ host: '127.0.0.1', port: 23443, origin: 'https://127.0.0.1:23443' }),
    close: vi.fn(async () => undefined),
  }
}

async function fixtureDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

/** A controller that reached the ready state with a live sidecar. */
async function readyController(): Promise<{ controller: IrohController; child: FakeChild; gateway: ReturnType<typeof fakeGateway> }> {
  const gateway = fakeGateway()
  const child = new FakeChild()
  const controller = new IrohController({
    store: fakeStore(false), component: fakeComponent(), dataDirectory: await fixtureDir(),
    createGateway: async () => gateway as never,
    launchSidecar: (() => {
      queueMicrotask(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`)))
      return child
    }) as never,
    resolveIdentity: async () => ENDPOINT,
    readyTimeoutMs: 5_000,
  })
  await controller.initialize()
  const status = await controller.setEnabled(true)
  expect(status.state).toBe('ready')
  return { controller, child, gateway }
}

describe('iroh relay reachability', () => {
  it('keeps the channel usable when the sidecar reports an unreachable relay', async () => {
    const { controller, child, gateway } = await readyController()
    child.stdout.emit('data', Buffer.from(`${JSON.stringify({
      version: 1,
      type: 'error',
      code: 'relay_unreachable',
      message: 'relay.one.example: timed out',
      fatal: false,
    })}\n`))
    await new Promise(resolve => setTimeout(resolve, 50))
    const status = controller.status()
    // The channel still works: the relay hint is not a channel failure.
    expect(status.state).toBe('ready')
    expect(status.errorCode).toBe('iroh_relay_unreachable')
    expect(status.relayDiagnostic).toBe('relay.one.example: timed out')
    // The sidecar keeps running and the gateway stays open.
    expect(child.exitCode).toBeNull()
    expect(child.stdin.written.join('')).not.toContain('shutdown')
    expect(gateway.close).not.toHaveBeenCalled()
    await controller.close()
  })

  it('clears the relay hint when the sidecar reports the relay recovered', async () => {
    const { controller, child, gateway } = await readyController()
    child.stdout.emit('data', Buffer.from(`${JSON.stringify({
      version: 1,
      type: 'error',
      code: 'relay_unreachable',
      message: 'relay.one.example: timed out',
      fatal: false,
    })}\n`))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(controller.status().errorCode).toBe('iroh_relay_unreachable')
    expect(controller.status().relayDiagnostic).toBe('relay.one.example: timed out')

    child.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'relay-recovered' })}\n`))
    await new Promise(resolve => setTimeout(resolve, 50))
    const status = controller.status()
    // The channel stayed ready and the degradation hint is gone.
    expect(status.state).toBe('ready')
    expect(status.errorCode).toBeUndefined()
    expect(status.relayDiagnostic).toBeUndefined()
    expect('errorCode' in status).toBe(false)
    expect('relayDiagnostic' in status).toBe(false)
    // The sidecar keeps running and the gateway stays open.
    expect(child.exitCode).toBeNull()
    expect(gateway.close).not.toHaveBeenCalled()
    await controller.close()
  })

  it('leaves a real channel failure alone when a recovery event arrives', async () => {
    const { controller, child } = await readyController()
    child.stdout.emit('data', Buffer.from(`${JSON.stringify({
      version: 1,
      type: 'error',
      code: 'relay_unreachable',
      message: 'relay.one.example: timed out',
    })}\n`))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(controller.status().state).toBe('error')
    expect(controller.status().errorCode).toBe('iroh_relay_unreachable')
    child.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'relay-recovered' })}\n`))
    await new Promise(resolve => setTimeout(resolve, 50))
    // A fatal relay failure is a channel failure, not a degradation hint.
    expect(controller.status().state).toBe('error')
    expect(controller.status().errorCode).toBe('iroh_relay_unreachable')
    await controller.close()
  })

  it('accepts the recovery event and refuses any payload on it', () => {
    expect(decodeIrohEvent(JSON.stringify({ version: 1, type: 'relay-recovered' }))).toEqual({
      version: 1,
      type: 'relay-recovered',
    })
    // The event carries no payload: an extra field is refused like any other.
    expect(() => decodeIrohEvent(JSON.stringify({ version: 1, type: 'relay-recovered', message: 'relay recovered' }))).toThrow()
    expect(() => decodeIrohEvent(JSON.stringify({ version: 1, type: 'relay-recovered', code: 'relay_unreachable' }))).toThrow()
    expect(() => decodeIrohEvent(JSON.stringify({ version: 2, type: 'relay-recovered' }))).toThrow()
  })

  it('still fails the channel when the sidecar reports the relay as fatal', async () => {
    const { controller, child } = await readyController()
    child.stdout.emit('data', Buffer.from(`${JSON.stringify({
      version: 1,
      type: 'error',
      code: 'relay_unreachable',
      message: 'relay.one.example: timed out',
    })}\n`))
    await new Promise(resolve => setTimeout(resolve, 50))
    const status = controller.status()
    expect(status.state).toBe('error')
    expect(status.errorCode).toBe('iroh_relay_unreachable')
    expect(child.exitCode).not.toBeNull()
    await controller.close()
  })

  it('accepts the optional fatal flag and refuses an unusable one', () => {
    const event = decodeIrohEvent(JSON.stringify({
      version: 1,
      type: 'error',
      code: 'relay_unreachable',
      message: 'relay.one.example: timed out',
      fatal: false,
    }))
    expect(event).toEqual({
      version: 1,
      type: 'error',
      code: 'relay_unreachable',
      message: 'relay.one.example: timed out',
      fatal: false,
    })
    // An absent flag keeps the old meaning: the failure ends the channel.
    const legacy = decodeIrohEvent(JSON.stringify({
      version: 1,
      type: 'error',
      code: 'relay_unreachable',
      message: 'relay unreachable',
    }))
    expect(legacy).toEqual({
      version: 1,
      type: 'error',
      code: 'relay_unreachable',
      message: 'relay unreachable',
    })
    expect(() => decodeIrohEvent(JSON.stringify({
      version: 1,
      type: 'error',
      code: 'relay_unreachable',
      message: 'relay unreachable',
      fatal: 'no',
    }))).toThrow()
    expect(() => decodeIrohEvent(JSON.stringify({
      version: 1,
      type: 'error',
      code: 'relay_unreachable',
      message: 'relay unreachable',
      fatal: false,
      extra: 1,
    }))).toThrow()
  })

  it('reports the origin of the channel while the relay hint is published', async () => {
    const { controller } = await readyController()
    expect(controller.status().origin).toBe(irohOrigin(ENDPOINT))
    await controller.close()
  })
})
