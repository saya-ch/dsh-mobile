import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { X509Certificate } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IrohController, IrohIdentityProbeError } from '../src/iroh.js'
import type { IrohComponentManager } from '../src/iroh-component.js'
import type { IrohRelaySettings } from '../src/iroh-relay-config.js'
import { irohOrigin } from '../src/iroh-origin.js'
import { ensureIrohTls } from '../src/iroh-tls.js'
import { decodePairingDescriptor } from '../src/iroh-pairing.js'
import { RemoteProviderCoordinator } from '../src/remote.js'
import { ManagedOriginController, createVolatileRemoteControlStore } from '../src/managed-origin.js'

const ENDPOINT = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const sidecarPipeFixture = fileURLToPath(new URL('./fixtures/iroh-sidecar-pipe.mjs', import.meta.url))
const roots: string[] = []
const prefix = 'dsh-mobile-iroh-controller-test-'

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
  resumeCalls = 0
  /** Simulate bytes already sitting in the OS pipe buffer. */
  stageInput(chunk: string | Buffer): void {
    this.buffered.push(chunk)
  }
  read(): string | Buffer | null {
    const next = this.buffered.shift()
    return next === undefined ? null : next
  }
  write(chunk: string): boolean {
    this.written.push(chunk)
    return true
  }
  resume(): void { this.resumeCalls++ }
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

function fakeStore(enabled = false): { load: () => Promise<{ version: 1; enabled: boolean }>; save: (state: { version: 1; enabled: boolean }) => Promise<void>; saved: { version: 1; enabled: boolean }[] } {
  const saved: { version: 1; enabled: boolean }[] = []
  return {
    saved,
    load: async () => ({ version: 1 as const, enabled }),
    save: async (state) => { saved.push(state) },
  }
}

function fakeComponent(executable: string | null = '/sidecar/host', version = '0.1.0-alpha.2'): IrohComponentManager {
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

describe('iroh controller', () => {
  it('keeps concurrent close calls pending during an admitted startup', async () => {
    let releaseIdentity!: (id: string) => void
    let enteredIdentity!: () => void
    const entered = new Promise<void>(resolve => { enteredIdentity = resolve })
    const identity = new Promise<string>(resolve => { releaseIdentity = resolve })
    const createGateway = vi.fn(async () => fakeGateway() as never)
    const controller = new IrohController({
      store: fakeStore(true), component: fakeComponent(), dataDirectory: await fixtureDir(),
      createGateway, resolveIdentity: () => { enteredIdentity(); return identity },
    })
    const initializing = controller.initialize()
    await entered
    let closed = 0
    const first = controller.close().then(() => { closed++ })
    const second = controller.close().then(() => { closed++ })
    await Promise.resolve()
    expect(closed).toBe(0)
    releaseIdentity(ENDPOINT)
    await Promise.all([initializing, first, second])
    expect(closed).toBe(2)
    expect(createGateway).not.toHaveBeenCalled()
  })

  it('retains a child after failed termination so close can retry', async () => {
    const child = new FakeChild()
    let refuseStop = true
    const ordinaryKill = child.kill.bind(child)
    child.kill = () => {
      if (refuseStop) throw new Error('controlled stop failure')
      return ordinaryKill()
    }
    const gateway = fakeGateway()
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent(), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never, resolveIdentity: async () => ENDPOINT,
      launchSidecar: (() => {
        queueMicrotask(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`)))
        return child
      }) as never,
    })
    await controller.initialize()
    await controller.setEnabled(true)
    await expect(controller.close()).rejects.toThrow('controlled stop failure')
    expect(child.exitCode).toBeNull()
    expect(gateway.close).toHaveBeenCalledTimes(1)
    refuseStop = false
    await controller.close()
    expect(child.exitCode).toBe(0)
    expect(gateway.close).toHaveBeenCalledTimes(1)
  })

  it('stays off without spawning anything', async () => {
    const store = fakeStore(false)
    const launched: unknown[] = []
    const controller = new IrohController({
      store, component: fakeComponent(), dataDirectory: await fixtureDir(),
      createGateway: async () => { throw new Error('must not create') },
      launchSidecar: (() => { launched.push(1); throw new Error('must not launch') }) as never,
      resolveIdentity: async () => { throw new Error('must not resolve') },
    })
    await controller.initialize()
    expect(controller.status()).toEqual({ enabled: false, state: 'off' })
    expect(launched).toEqual([])
    await controller.close()
  })

  it('fails closed with guidance when the companion is missing', async () => {
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent(null), dataDirectory: await fixtureDir(),
      createGateway: async () => { throw new Error('must not create') },
    })
    await controller.initialize()
    const status = await controller.setEnabled(true)
    expect(status.enabled).toBe(true)
    expect(status.state).toBe('unavailable')
    expect(status.errorCode).toBe('iroh_companion_missing')
    await controller.close()
  })

  it('surfaces an insecure private directory with the native diagnostic', async () => {
    const failures: Array<{ errorCode: string; diagnostic?: string }> = []
    const controller = new IrohController({
      store: fakeStore(false),
      component: fakeComponent('/sidecar/host'),
      dataDirectory: await fixtureDir(),
      createGateway: async () => { throw new Error('must not create') },
      resolveIdentity: async () => {
        throw new IrohIdentityProbeError(
          'iroh_data_directory_insecure',
          'private path ACL grants access or replacement rights to another principal',
        )
      },
      onFailure: failure => { failures.push(failure) },
    })
    await controller.initialize()
    const status = await controller.setEnabled(true)
    expect(status).toMatchObject({ enabled: true, state: 'error', errorCode: 'iroh_data_directory_insecure' })
    expect(failures).toEqual([{
      errorCode: 'iroh_data_directory_insecure',
      diagnostic: 'private path ACL grants access or replacement rights to another principal',
    }])
    await controller.close()
  })

  it('reaches ready through identity, gateway and sidecar handshake', async () => {
    const gateway = fakeGateway()
    const children: FakeChild[] = []
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host'), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never,
      launchSidecar: ((() => {
        const child = new FakeChild()
        children.push(child)
        queueMicrotask(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`)))
        return child
      }) as never),
      resolveIdentity: async () => ENDPOINT,
      readyTimeoutMs: 5_000,
    })
    await controller.initialize()
    const pending = controller.setEnabled(true)
    const status = await pending
    expect(status).toEqual({ enabled: true, state: 'ready', origin: irohOrigin(ENDPOINT), relay: { mode: 'default', urls: [] } })
    expect(children).toHaveLength(1)
    expect(controller.gateway()).toBe(gateway)
    await controller.close()
    expect(gateway.close).toHaveBeenCalled()
  })

  it('rejects a sidecar ready for another endpoint', async () => {
    const gateway = fakeGateway()
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host'), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never,
      launchSidecar: ((() => {
        const child = new FakeChild()
        queueMicrotask(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'ready', endpoint_id: `${ENDPOINT.slice(0, 63)}0`, direct_addresses: [], local_only: false })}\n`)))
        return child
      }) as never),
      resolveIdentity: async () => ENDPOINT,
      readyTimeoutMs: 5_000,
    })
    await controller.initialize()
    const status = await controller.setEnabled(true)
    expect(status.state).toBe('error')
    expect(status.errorCode).toBe('iroh_start_timeout')
    await controller.close()
  })

  it('surfaces a distinguishable relay-unreachable start error', async () => {
    const gateway = fakeGateway()
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host'), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never,
      launchSidecar: ((() => {
        const child = new FakeChild()
        queueMicrotask(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'error', code: 'relay_unreachable', message: 'relay unreachable' })}\n`)))
        return child
      }) as never),
      resolveIdentity: async () => ENDPOINT,
      readyTimeoutMs: 5_000,
    })
    await controller.initialize()
    const status = await controller.setEnabled(true)
    expect(status.state).toBe('error')
    expect(status.errorCode).toBe('iroh_relay_unreachable')
    await controller.close()
  })

  it('disables, reconnects and resets without leaking resources', async () => {
    const gateways = [fakeGateway(), fakeGateway()]
    let created = 0
    const children: FakeChild[] = []
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host'), dataDirectory: await fixtureDir(),
      createGateway: async () => gateways[created++] as never,
      launchSidecar: ((() => {
        const child = new FakeChild()
        children.push(child)
        queueMicrotask(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`)))
        return child
      }) as never),
      resolveIdentity: async () => ENDPOINT,
      readyTimeoutMs: 5_000,
    })
    await controller.initialize()
    await controller.setEnabled(true)
    expect(controller.status().state).toBe('ready')
    await controller.reconnect()
    expect(controller.status().state).toBe('ready')
    expect(created).toBe(2)
    const firstGateway = gateways[0]
    const secondGateway = gateways[1]
    expect(firstGateway).toBeDefined()
    expect(secondGateway).toBeDefined()
    expect(firstGateway?.close).toHaveBeenCalled()
    const firstChild = children[0]
    expect(firstChild).toBeDefined()
    expect(firstChild?.stdin.written.join('')).toContain('shutdown')
    await controller.reset()
    expect(controller.status()).toEqual({ enabled: false, state: 'off' })
    expect(secondGateway?.close).toHaveBeenCalled()
    await controller.close()
    await expect(controller.setEnabled(true)).rejects.toThrow('unavailable')
  })

  it('refuses pairing windows while the channel is not ready', async () => {
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host'), dataDirectory: await fixtureDir(),
      createGateway: async () => { throw new Error('must not create') },
    })
    await controller.initialize()
    await expect(controller.beginPairing()).rejects.toThrow('iroh_not_ready')
    await controller.close()
  })

  it('drains the sidecar pipes and keeps only lifetime child listeners after ready, repeated pairings and a rejected pairing', async () => {
    const root = await fixtureDir()
    const tls = await ensureIrohTls(ENDPOINT, join(root, 'remote', 'devices.json'), root)
    const der = new X509Certificate(await readFile(tls.paths.caCertFile)).raw
    const gateway = {
      ...fakeGateway(),
      access: { openPairing: async (ttlMs: number) => ({ token: randomBytes(32).toString('base64url'), expiresAt: Date.now() + ttlMs }) },
    }
    const child = new FakeChild()
    const listeners = () => ({
      close: child.listenerCount('close'),
      error: child.listenerCount('error'),
      stdoutData: child.stdout.listenerCount('data'),
      stderrData: child.stderr.listenerCount('data'),
      stdoutError: child.stdout.listenerCount('error'),
      stderrError: child.stderr.listenerCount('error'),
    })
    const drained = () => ({ stdout: child.stdout.resumeCalls, stderr: child.stderr.resumeCalls })
    const controller = new IrohController({
      store: fakeStore(true), component: fakeComponent(), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never,
      resolveIdentity: async () => ENDPOINT,
      resolvePairingCa: async () => ({ der, fingerprint: tls.caFingerprint }),
      launchSidecar: () => {
        queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        return child as never
      },
    })
    try {
      await controller.initialize()
      expect(controller.status().state).toBe('ready')
      expect.soft(listeners()).toEqual({ close: 1, error: 1, stdoutData: 1, stderrData: 0, stdoutError: 1, stderrError: 1 })
      expect.soft(drained()).toEqual({ stdout: 1, stderr: 1 })
      for (let i = 0; i < 12; i++) {
        const pairing = controller.beginPairing()
        const code = String(482916 + i)
        queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'pairing', code, expires_in_sec: 300 })}\n`))
        await expect(pairing).resolves.toMatchObject({ code })
      }
      expect.soft(listeners()).toEqual({ close: 1, error: 1, stdoutData: 1, stderrData: 0, stdoutError: 1, stderrError: 1 })
      expect.soft(drained()).toEqual({ stdout: 1, stderr: 1 })
      const rejected = controller.beginPairing()
      queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'error', code: 'pairing_busy', message: 'busy' })}\n`))
      await expect(rejected).rejects.toThrow('iroh_pairing_failed')
      expect(listeners()).toEqual({ close: 1, error: 1, stdoutData: 1, stderrData: 0, stdoutError: 1, stderrError: 1 })
      expect(drained()).toEqual({ stdout: 1, stderr: 1 })

      child.emit('error', new Error('unexpected sidecar failure'))
      await expect.poll(() => controller.status().errorCode).toBe('iroh_exited')
      expect(child.stdout.listenerCount('data')).toBe(0)
    } finally {
      await controller.close()
    }
  })

  it('survives a non-fatal sidecar event while it waits for the pairing code', async () => {
    const root = await fixtureDir()
    const tls = await ensureIrohTls(ENDPOINT, join(root, 'remote', 'devices.json'), root)
    const der = new X509Certificate(await readFile(tls.paths.caCertFile)).raw
    const gateway = {
      ...fakeGateway(),
      access: { openPairing: async (ttlMs: number) => ({ token: randomBytes(32).toString('base64url'), expiresAt: Date.now() + ttlMs }) },
    }
    const child = new FakeChild()
    const controller = new IrohController({
      store: fakeStore(true), component: fakeComponent(), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never,
      resolveIdentity: async () => ENDPOINT,
      resolvePairingCa: async () => ({ der, fingerprint: tls.caFingerprint }),
      launchSidecar: () => {
        queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        return child as never
      },
    })
    try {
      await controller.initialize()
      expect(controller.status().state).toBe('ready')
      const pairing = controller.beginPairing()
      // The background relay probe reports a degradation before the pairing
      // window arrives. It is not fatal, so the pairing wait survives it.
      queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'error', code: 'relay_unreachable', message: 'relay.example.com: timed out', fatal: false })}\n`))
      queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'pairing', code: '482916', expires_in_sec: 300 })}\n`))
      await expect(pairing).resolves.toMatchObject({ code: '482916' })
    } finally {
      await controller.close()
    }
  })

  it('skips a relay recovery event while it waits for the pairing code', async () => {
    const root = await fixtureDir()
    const tls = await ensureIrohTls(ENDPOINT, join(root, 'remote', 'devices.json'), root)
    const der = new X509Certificate(await readFile(tls.paths.caCertFile)).raw
    const gateway = {
      ...fakeGateway(),
      access: { openPairing: async (ttlMs: number) => ({ token: randomBytes(32).toString('base64url'), expiresAt: Date.now() + ttlMs }) },
    }
    const child = new FakeChild()
    const controller = new IrohController({
      store: fakeStore(true), component: fakeComponent(), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never,
      resolveIdentity: async () => ENDPOINT,
      resolvePairingCa: async () => ({ der, fingerprint: tls.caFingerprint }),
      launchSidecar: () => {
        queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        return child as never
      },
    })
    try {
      await controller.initialize()
      expect(controller.status().state).toBe('ready')
      const pairing = controller.beginPairing()
      // The relay probe reports the configured relays recovered while the
      // pairing wait is open: it is not a pairing failure.
      queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'relay-recovered' })}\n`))
      queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'pairing', code: '482916', expires_in_sec: 300 })}\n`))
      await expect(pairing).resolves.toMatchObject({ code: '482916' })
    } finally {
      await controller.close()
    }
  })

  it('keeps sidecar stdout and stderr drained after ready so full pipes cannot stall the child', async () => {
    const root = await fixtureDir()
    const marker = join(root, 'pipes-drained')
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host'), dataDirectory: await fixtureDir(),
      createGateway: async () => fakeGateway() as never,
      resolveIdentity: async () => ENDPOINT,
      launchSidecar: (() => spawn(process.execPath, [sidecarPipeFixture, marker, ENDPOINT], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })) as never,
      readyTimeoutMs: 5_000,
    })
    try {
      await controller.initialize()
      expect((await controller.setEnabled(true)).state).toBe('ready')
      await expect.poll(() => access(marker).then(() => true, () => false), { timeout: 3_000, interval: 50 }).toBe(true)
    } finally {
      await controller.close()
    }
  })

  it('mints a bounded descriptor binding the sidecar code and gateway token', async () => {
    const tlsRoot = await fixtureDir()
    const tlsStateFile = join(tlsRoot, 'remote', 'devices.json')
    const tls = await ensureIrohTls(ENDPOINT, tlsStateFile, tlsRoot)
    const caDer = new X509Certificate(await readFile(tls.paths.caCertFile)).raw
    const gatewayToken = randomBytes(32).toString('base64url')
    const gateway = {
      ...fakeGateway(),
      config: { instanceId: tls.caFingerprint },
      access: { openPairing: vi.fn(async (ttlMs: number) => ({ token: gatewayToken, expiresAt: Date.now() + ttlMs })) },
    }
    const children: FakeChild[] = []
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host'), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never,
      launchSidecar: ((() => {
        const child = new FakeChild()
        children.push(child)
        queueMicrotask(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`)))
        return child
      }) as never),
      resolveIdentity: async () => ENDPOINT,
      resolvePairingCa: async () => ({ der: caDer, fingerprint: tls.caFingerprint }),
      readyTimeoutMs: 5_000,
      pairingTimeoutMs: 5_000,
    })
    await controller.initialize()
    await controller.setEnabled(true)
    expect(controller.status().state).toBe('ready')
    const child = children[0]
    expect(child).toBeDefined()
    const store = createVolatileRemoteControlStore()
    const inactive = {
      initialize: async () => {}, gateway: () => undefined, status: () => ({ enabled: false, state: 'off' }),
      setEnabled: async () => ({ enabled: false, state: 'off' }), reconnect: async () => ({ enabled: false, state: 'off' }),
      reset: async () => ({ enabled: false, state: 'off' }), close: async () => {},
    }
    const origin = new ManagedOriginController({
      store, external: inactive, managed: inactive,
      modeStore: { load: async () => ({ version: 1, mode: 'external' }), save: async () => {} },
    })
    await origin.initialize()
    const providers = new RemoteProviderCoordinator('iroh', {
      iroh: controller, origin, tailscale: inactive, cpolar: inactive, cloudflared: inactive, frp: inactive,
    }, { save: async () => {} })
    const save = vi.spyOn(store, 'save').mockRejectedValue(new Error('injected write failure'))
    const begin = () => providers.mutateSelectedAfterCleanup('iroh', async () => {
      const pairing = controller.beginPairing()
      queueMicrotask(() => child?.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'pairing', code: '482916', expires_in_sec: 300 })}\n`)))
      return pairing
    })
    await expect(begin()).rejects.toThrow()
    expect(child?.stdin.written.join('')).not.toContain('pairing-begin')
    expect(gateway.access.openPairing).not.toHaveBeenCalled()
    save.mockRestore()
    const result = await begin()
    expect(result.code).toBe('482916')
    expect(result.descriptor.endpointId).toBe(ENDPOINT)
    expect(result.descriptor.gatewayToken).toBe(gatewayToken)
    expect(result.descriptor.instanceId).toBe(tls.caFingerprint)
    expect(result.descriptor.irohCode).toBe('482916')
    // The minted payload already satisfies the wire validator phones enforce.
    expect(decodePairingDescriptor(result.encoded)).toEqual(result.descriptor)
    expect(child?.stdin.written.join('')).toContain('pairing-begin')
    await controller.close()
  })

  it('caps the gateway pairing window at five minutes', async () => {
    const tlsRoot = await fixtureDir()
    const tlsStateFile = join(tlsRoot, 'remote', 'devices.json')
    const tls = await ensureIrohTls(ENDPOINT, tlsStateFile, tlsRoot)
    const caDer = new X509Certificate(await readFile(tls.paths.caCertFile)).raw
    const gatewayToken = randomBytes(32).toString('base64url')
    const openPairing = vi.fn(async (ttlMs: number) => ({ token: gatewayToken, expiresAt: Date.now() + ttlMs }))
    const gateway = {
      ...fakeGateway(),
      config: { instanceId: tls.caFingerprint },
      access: { openPairing },
    }
    const children: FakeChild[] = []
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host'), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never,
      launchSidecar: ((() => {
        const child = new FakeChild()
        children.push(child)
        queueMicrotask(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`)))
        return child
      }) as never),
      resolveIdentity: async () => ENDPOINT,
      resolvePairingCa: async () => ({ der: caDer, fingerprint: tls.caFingerprint }),
      readyTimeoutMs: 5_000,
      pairingTimeoutMs: 5_000,
    })
    await controller.initialize()
    await controller.setEnabled(true)
    const child = children[0]
    expect(child).toBeDefined()
    const pairing = controller.beginPairing()
    // The sidecar offers a ten-minute window; the controller must not ask the
    // gateway for more than its five-minute pairing budget.
    queueMicrotask(() => child?.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'pairing', code: '482916', expires_in_sec: 600 })}\n`)))
    await pairing
    expect(openPairing).toHaveBeenCalledWith(300_000)
    await controller.close()
  })

  it('ignores a stale startup pairing event buffered before pairing begins', async () => {
    const tlsRoot = await fixtureDir()
    const tlsStateFile = join(tlsRoot, 'remote', 'devices.json')
    const tls = await ensureIrohTls(ENDPOINT, tlsStateFile, tlsRoot)
    const caDer = new X509Certificate(await readFile(tls.paths.caCertFile)).raw
    const gatewayToken = randomBytes(32).toString('base64url')
    const gateway = {
      ...fakeGateway(),
      config: { instanceId: tls.caFingerprint },
      access: { openPairing: vi.fn(async (ttlMs: number) => ({ token: gatewayToken, expiresAt: Date.now() + ttlMs })) },
    }
    const children: FakeChild[] = []
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host'), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never,
      launchSidecar: ((() => {
        const child = new FakeChild()
        children.push(child)
        queueMicrotask(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`)))
        return child
      }) as never),
      resolveIdentity: async () => ENDPOINT,
      resolvePairingCa: async () => ({ der: caDer, fingerprint: tls.caFingerprint }),
      readyTimeoutMs: 5_000,
      pairingTimeoutMs: 5_000,
    })
    await controller.initialize()
    await controller.setEnabled(true)
    const child = children[0]
    expect(child).toBeDefined()
    // The sidecar emits one pairing window on its own at startup when no
    // devices are paired yet. It sits buffered until the first real pairing
    // request and must not be mistaken for the fresh code.
    child?.stdout.stageInput(`${JSON.stringify({ version: 1, type: 'pairing', code: '000000', expires_in_sec: 600 })}\n`)
    const pairing = controller.beginPairing()
    queueMicrotask(() => child?.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'pairing', code: '482916', expires_in_sec: 600 })}\n`)))
    const result = await pairing
    expect(result.code).toBe('482916')
    expect(result.descriptor.irohCode).toBe('482916')
    await controller.close()
  })

  it('fails pairing when the sidecar reports an error', async () => {    const gateway = { ...fakeGateway(), config: { instanceId: 'x'.repeat(64) }, access: { openPairing: vi.fn() } }
    const children: FakeChild[] = []
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host'), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never,
      launchSidecar: ((() => {
        const child = new FakeChild()
        children.push(child)
        queueMicrotask(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`)))
        return child
      }) as never),
      resolveIdentity: async () => ENDPOINT,
      readyTimeoutMs: 5_000,
      pairingTimeoutMs: 5_000,
    })
    await controller.initialize()
    await controller.setEnabled(true)
    const child = children[0]
    const pairing = controller.beginPairing()
    queueMicrotask(() => child?.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'error', code: 'pairing_busy', message: 'busy' })}\n`)))
    await expect(pairing).rejects.toThrow('iroh_pairing_failed')
    expect(gateway.access.openPairing).not.toHaveBeenCalled()
    await controller.close()
  })

  it('surfaces an unexpected sidecar exit instead of a stale ready state', async () => {
    const gateway = fakeGateway()
    const children: FakeChild[] = []
    const statuses: string[] = []
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host'), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never,
      launchSidecar: ((() => {
        const child = new FakeChild()
        children.push(child)
        queueMicrotask(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`)))
        return child
      }) as never),
      resolveIdentity: async () => ENDPOINT,
      onStatus: status => { statuses.push(status.state) },
      readyTimeoutMs: 5_000,
    })
    await controller.initialize()
    await controller.setEnabled(true)
    expect(controller.status().state).toBe('ready')
    const child = children[0]
    expect(child).toBeDefined()
    child?.emit('close', 1, null)
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(controller.status()).toMatchObject({ enabled: true, state: 'error', errorCode: 'iroh_exited' })
    expect(statuses).toContain('error')
    expect(gateway.close).toHaveBeenCalled()
    await controller.close()
  })

  it('passes the configured relay to the sidecar and tracks relay path events', async () => {
    const gateway = fakeGateway()
    const children: FakeChild[] = []
    let launchedArgs: readonly string[] = []
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host', '0.1.0-alpha.3'), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never,
      relaySettings: () => ({ mode: 'official', urls: ['https://relay.saya.work/'] }),
      launchSidecar: ((_file: string, args: readonly string[]) => {
        launchedArgs = args
        const child = new FakeChild()
        children.push(child)
        queueMicrotask(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`)))
        return child
      }) as never,
      resolveIdentity: async () => ENDPOINT,
      readyTimeoutMs: 5_000,
    })
    await controller.initialize()
    const status = await controller.setEnabled(true)
    expect(launchedArgs).toContain('--relay-url')
    expect(launchedArgs).toContain('https://relay.saya.work/')
    expect(status.relay).toEqual({ mode: 'official', urls: ['https://relay.saya.work/'] })
    const child = children[0]
    child?.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'peer-path', peer: ENDPOINT, kind: 'relay', remote: 'relay.saya.work' })}\n`))
    expect(controller.status().path).toEqual({ kind: 'relay', remote: 'relay.saya.work' })
    child?.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'peer-disconnected', peer: ENDPOINT })}\n`))
    expect(controller.status().path).toBeUndefined()
    await controller.close()
  })

  it('asks for the recovery event only when a relay-capable sidecar is given a relay', async () => {
    const launch = async (version: string, relaySettings: IrohRelaySettings) => {
      let launchedArgs: readonly string[] = []
      const controller = new IrohController({
        store: fakeStore(false), component: fakeComponent('/sidecar/host', version), dataDirectory: await fixtureDir(),
        createGateway: async () => fakeGateway() as never,
        relaySettings: () => relaySettings,
        launchSidecar: ((_file: string, args: readonly string[]) => {
          launchedArgs = args
          const child = new FakeChild()
          queueMicrotask(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`)))
          return child
        }) as never,
        resolveIdentity: async () => ENDPOINT,
        readyTimeoutMs: 5_000,
      })
      await controller.initialize()
      const status = await controller.setEnabled(true)
      await controller.close()
      return { status, args: launchedArgs }
    }
    // A relay list on a sidecar that carries the relay release opts in.
    const supported = await launch('0.1.0-alpha.3', { mode: 'official', urls: ['https://relay.saya.work/'] })
    expect(supported.status.state).toBe('ready')
    expect(supported.args).toContain('--relay-url')
    expect(supported.args).toContain('--relay-recovery')
    // The default n0 path configures no relay: no relay arguments at all.
    const defaultMode = await launch('0.1.0-alpha.3', { mode: 'default', urls: [] })
    expect(defaultMode.args).not.toContain('--relay-url')
    expect(defaultMode.args).not.toContain('--relay-recovery')
    // The pinned 0.1.0-alpha.2 sidecar never sees the new flag: a relay
    // selection is refused before launch, and the default path keeps working.
    const pinned = await launch('0.1.0-alpha.2', { mode: 'official', urls: ['https://relay.saya.work/'] })
    expect(pinned.status.state).toBe('error')
    expect(pinned.status.errorCode).toBe('iroh_relay_sidecar_required')
    expect(pinned.args).toEqual([])
    const pinnedDefault = await launch('0.1.0-alpha.2', { mode: 'default', urls: [] })
    expect(pinnedDefault.status.state).toBe('ready')
    expect(pinnedDefault.args).not.toContain('--relay-recovery')
  })

  it('passes --relay-fallback-n0 only for official mode on sidecar 0.1.0-alpha.4 or newer', async () => {
    const launch = async (version: string, relaySettings: IrohRelaySettings) => {
      let launchedArgs: readonly string[] = []
      const controller = new IrohController({
        store: fakeStore(false), component: fakeComponent('/sidecar/host', version), dataDirectory: await fixtureDir(),
        createGateway: async () => fakeGateway() as never,
        relaySettings: () => relaySettings,
        launchSidecar: ((_file: string, args: readonly string[]) => {
          launchedArgs = args
          const child = new FakeChild()
          queueMicrotask(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`)))
          return child
        }) as never,
        resolveIdentity: async () => ENDPOINT,
        readyTimeoutMs: 5_000,
      })
      await controller.initialize()
      const status = await controller.setEnabled(true)
      await controller.close()
      return { status, args: launchedArgs }
    }
    const officialSupported = await launch('0.1.0-alpha.4', { mode: 'official', urls: ['https://relay.saya.work/'] })
    expect(officialSupported.status.state).toBe('ready')
    expect(officialSupported.args).toContain('--relay-fallback-n0')

    const officialOld = await launch('0.1.0-alpha.3', { mode: 'official', urls: ['https://relay.saya.work/'] })
    expect(officialOld.status.state).toBe('ready')
    expect(officialOld.args).not.toContain('--relay-fallback-n0')

    const customSupported = await launch('0.1.0-alpha.4', { mode: 'custom', urls: ['https://relay.example.com/'] })
    expect(customSupported.status.state).toBe('ready')
    expect(customSupported.args).not.toContain('--relay-fallback-n0')

    const defaultSupported = await launch('0.1.0-alpha.4', { mode: 'default', urls: [] })
    expect(defaultSupported.status.state).toBe('ready')
    expect(defaultSupported.args).not.toContain('--relay-fallback-n0')
  })

  it('passes --relay-probes only with configured relays on sidecar 0.1.0-alpha.5 or newer', async () => {
    const launch = async (version: string, relaySettings: IrohRelaySettings) => {
      let launchedArgs: readonly string[] = []
      const controller = new IrohController({
        store: fakeStore(false), component: fakeComponent('/sidecar/host', version), dataDirectory: await fixtureDir(),
        createGateway: async () => fakeGateway() as never,
        relaySettings: () => relaySettings,
        launchSidecar: ((_file: string, args: readonly string[]) => {
          launchedArgs = args
          const child = new FakeChild()
          queueMicrotask(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`)))
          return child
        }) as never,
        resolveIdentity: async () => ENDPOINT,
        readyTimeoutMs: 5_000,
      })
      await controller.initialize()
      const status = await controller.setEnabled(true)
      await controller.close()
      return { status, args: launchedArgs }
    }

    const alpha5Official = await launch('0.1.0-alpha.5', { mode: 'official', urls: ['https://relay.saya.work/'] })
    expect(alpha5Official.status.state).toBe('ready')
    expect(alpha5Official.args).toContain('--relay-probes')

    const alpha5Custom = await launch('0.1.0-alpha.5', { mode: 'custom', urls: ['https://relay.example.com/'] })
    expect(alpha5Custom.status.state).toBe('ready')
    expect(alpha5Custom.args).toContain('--relay-probes')

    const alpha5Default = await launch('0.1.0-alpha.5', { mode: 'default', urls: [] })
    expect(alpha5Default.status.state).toBe('ready')
    expect(alpha5Default.args).not.toContain('--relay-probes')

    const alpha4Official = await launch('0.1.0-alpha.4', { mode: 'official', urls: ['https://relay.saya.work/'] })
    expect(alpha4Official.status.state).toBe('ready')
    expect(alpha4Official.args).not.toContain('--relay-probes')

    const alpha3Official = await launch('0.1.0-alpha.3', { mode: 'official', urls: ['https://relay.saya.work/'] })
    expect(alpha3Official.status.state).toBe('ready')
    expect(alpha3Official.args).not.toContain('--relay-probes')
  })

  it('refuses a relay selection when the pinned sidecar cannot carry it', async () => {
    const gateway = fakeGateway()
    let launched = false
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host', '0.1.0-alpha.2'), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never,
      relaySettings: () => ({ mode: 'official', urls: ['https://relay.saya.work/'] }),
      launchSidecar: (() => { launched = true; return new FakeChild() }) as never,
      resolveIdentity: async () => ENDPOINT,
      readyTimeoutMs: 5_000,
    })
    await controller.initialize()
    const status = await controller.setEnabled(true)
    expect(status.state).toBe('error')
    expect(status.errorCode).toBe('iroh_relay_sidecar_required')
    expect(launched).toBe(false)
    await controller.close()
  })

  it('reports a sidecar relay configuration error instead of a timeout', async () => {
    const gateway = fakeGateway()
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host', '0.1.0-alpha.3'), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never,
      relaySettings: () => ({ mode: 'custom', urls: ['https://relay.example.com/'] }),
      launchSidecar: (() => {
        const child = new FakeChild()
        queueMicrotask(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'error', code: 'relay_invalid', message: 'relay URL must use https' })}\n`)))
        return child
      }) as never,
      resolveIdentity: async () => ENDPOINT,
      readyTimeoutMs: 5_000,
    })
    await controller.initialize()
    const status = await controller.setEnabled(true)
    expect(status.state).toBe('error')
    expect(status.errorCode).toBe('iroh_relay_invalid')
    await controller.close()
  })

  it('keeps one path per peer and drops it when that peer disconnects', async () => {
    const gateway = fakeGateway()
    const children: FakeChild[] = []
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host'), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never,
      launchSidecar: (() => {
        const child = new FakeChild()
        children.push(child)
        queueMicrotask(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`)))
        return child
      }) as never,
      resolveIdentity: async () => ENDPOINT,
      readyTimeoutMs: 5_000,
    })
    await controller.initialize()
    await controller.setEnabled(true)
    const child = children[0]
    const other = 'b'.repeat(64)
    child?.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'peer-path', peer: ENDPOINT, kind: 'direct', remote: '192.0.2.7:4433' })}\n`))
    child?.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'peer-path', peer: other, kind: 'relay', remote: 'relay.example.com' })}\n`))
    expect(controller.status().path).toEqual({ kind: 'relay', remote: 'relay.example.com' })
    child?.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'peer-disconnected', peer: other })}\n`))
    expect(controller.status().path).toEqual({ kind: 'direct', remote: '192.0.2.7:4433' })
    await controller.close()
  })

  it('surfaces a sidecar stream error as an unexpected exit', async () => {
    const gateway = fakeGateway()
    const children: FakeChild[] = []
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host'), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never,
      launchSidecar: ((() => {
        const child = new FakeChild()
        children.push(child)
        queueMicrotask(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`)))
        return child
      }) as never),
      resolveIdentity: async () => ENDPOINT,
      readyTimeoutMs: 5_000,
    })
    await controller.initialize()
    await controller.setEnabled(true)
    expect(controller.status().state).toBe('ready')
    const child = children[0]
    expect(child).toBeDefined()
    child?.stderr.emit('error', new Error('controlled sidecar stream failure'))
    await expect.poll(() => controller.status().errorCode).toBe('iroh_exited')
    expect(gateway.close).toHaveBeenCalled()
    await controller.close()
  })

  it('reports a cleanup failure when a pairing wait ends the sidecar and cleanup is refused', async () => {
    const gateway = { ...fakeGateway(), access: { openPairing: vi.fn() } }
    const child = new FakeChild()
    // The sidecar stays alive while the cleanup refuses to finish, so the
    // controller keeps the child and a later stop can retry.
    let refuseStop = true
    const ordinaryKill = child.kill.bind(child)
    child.kill = () => {
      if (refuseStop) throw new Error('controlled stop failure')
      return ordinaryKill()
    }
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host'), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never,
      launchSidecar: (() => {
        queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        return child as never
      }) as never,
      resolveIdentity: async () => ENDPOINT,
      readyTimeoutMs: 5_000,
      pairingTimeoutMs: 2_000,
    })
    try {
      await controller.initialize()
      expect((await controller.setEnabled(true)).state).toBe('ready')
      const pairing = controller.beginPairing()
      const rejected = expect(pairing).rejects.toThrow('iroh_not_ready')
      await expect.poll(() => child.stdin.written.join('')).toContain('pairing-begin')
      child.stderr.emit('error', new Error('controlled sidecar stream failure'))
      await rejected
      // The queued lifetime handler owns teardown after beginPairing() releases
      // the queue, so its cleanup failure surfaces on channel status.
      await expect.poll(() => controller.status().errorCode).toBe('iroh_cleanup_failed')
      expect(gateway.close).toHaveBeenCalled()
      expect(gateway.access.openPairing).not.toHaveBeenCalled()
      expect(child.exitCode).toBeNull()
    } finally {
      refuseStop = false
      await controller.close()
    }
  })

  it('reports a cleanup failure when a startup wait ends the sidecar and cleanup is refused', async () => {
    const gateway = fakeGateway()
    const child = new FakeChild()
    let refuseStop = true
    const ordinaryKill = child.kill.bind(child)
    child.kill = () => {
      if (refuseStop) throw new Error('controlled stop failure')
      return ordinaryKill()
    }
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host'), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never,
      launchSidecar: (() => child) as never,
      resolveIdentity: async () => ENDPOINT,
      readyTimeoutMs: 2_000,
    })
    try {
      await controller.initialize()
      const pending = controller.setEnabled(true)
      await expect.poll(() => child.stdout.listenerCount('data')).toBeGreaterThan(0)
      child.stderr.emit('error', new Error('controlled sidecar stream failure'))
      const status = await pending
      expect(status).toMatchObject({ enabled: true, state: 'error', errorCode: 'iroh_cleanup_failed' })
      expect(gateway.close).toHaveBeenCalled()
      expect(child.exitCode).toBeNull()
    } finally {
      refuseStop = false
      await controller.close()
    }
  })

  it.each(['stdout', 'stderr'] as const)('ends a startup wait promptly as iroh_exited when %s errors', async stream => {
    const gateway = fakeGateway()
    const children: FakeChild[] = []
    const failures: string[] = []
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host'), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never,
      launchSidecar: (() => {
        const child = new FakeChild()
        children.push(child)
        return child
      }) as never,
      resolveIdentity: async () => ENDPOINT,
      onFailure: failure => { failures.push(failure.errorCode) },
      readyTimeoutMs: 2_000,
    })
    try {
      await controller.initialize()
      const pending = controller.setEnabled(true)
      await expect.poll(() => children.length).toBe(1)
      const child = children[0]
      expect(child).toBeDefined()
      child![stream].emit('error', new Error('controlled sidecar stream failure'))
      const status = await pending
      expect(status).toMatchObject({ enabled: true, state: 'error', errorCode: 'iroh_exited' })
      expect(failures).toEqual(['iroh_exited'])
      expect(gateway.close).toHaveBeenCalled()
      expect(child?.exitCode).toBe(0)
      expect(child?.stdout.listenerCount('data')).toBe(0)
      expect(child?.stdout.listenerCount('error')).toBe(1)
      expect(child?.stderr.listenerCount('error')).toBe(1)
    } finally {
      await controller.close()
    }
  })

  it.each(['stdout', 'stderr'] as const)('ends a pairing wait promptly as iroh_exited when %s errors', async stream => {
    const openPairing = vi.fn()
    const gateway = { ...fakeGateway(), access: { openPairing } }
    const children: FakeChild[] = []
    const failures: string[] = []
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host'), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never,
      launchSidecar: (() => {
        const child = new FakeChild()
        children.push(child)
        queueMicrotask(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`)))
        return child
      }) as never,
      resolveIdentity: async () => ENDPOINT,
      resolvePairingCa: async () => { throw new Error('must not resolve pairing CA') },
      onFailure: failure => { failures.push(failure.errorCode) },
      readyTimeoutMs: 5_000,
      pairingTimeoutMs: 2_000,
    })
    try {
      await controller.initialize()
      expect((await controller.setEnabled(true)).state).toBe('ready')
      const child = children[0]
      expect(child).toBeDefined()
      const pairing = controller.beginPairing()
      const rejected = expect(pairing).rejects.toThrow('iroh_not_ready')
      await expect.poll(() => child?.stdin.written.join('')).toContain('pairing-begin')
      child![stream].emit('error', new Error('controlled sidecar stream failure'))
      await rejected
      await expect.poll(() => controller.status()).toMatchObject({ enabled: true, state: 'error', errorCode: 'iroh_exited' })
      expect(failures).toEqual(['iroh_exited'])
      expect(gateway.close).toHaveBeenCalled()
      expect(openPairing).not.toHaveBeenCalled()
      expect(child?.exitCode).toBe(0)
      expect(child?.stdout.listenerCount('data')).toBe(0)
      expect(child?.stdout.listenerCount('error')).toBe(1)
      expect(child?.stderr.listenerCount('error')).toBe(1)
    } finally {
      await controller.close()
    }
  })

  it('releases a pairing wait without waiting for teardown and still reports cleanup failure', async () => {
    let resolveClose!: () => void
    let rejectClose!: (reason?: unknown) => void
    let closeSettled = false
    const closeGate = new Promise<void>((resolve, reject) => {
      resolveClose = () => { closeSettled = true; resolve() }
      rejectClose = reason => { closeSettled = true; reject(reason) }
    })
    let closePending = true
    const gateway = {
      ...fakeGateway(),
      close: vi.fn(async () => {
        if (closePending) {
          closePending = false
          await closeGate
        }
      }),
      access: { openPairing: vi.fn() },
    }
    const child = new FakeChild()
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host'), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never,
      launchSidecar: (() => {
        queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        return child as never
      }) as never,
      resolveIdentity: async () => ENDPOINT,
      readyTimeoutMs: 5_000,
      pairingTimeoutMs: 2_000,
    })
    try {
      await controller.initialize()
      expect((await controller.setEnabled(true)).state).toBe('ready')
      const pairing = controller.beginPairing()
      const rejected = expect(pairing).rejects.toThrow('iroh_not_ready')
      await expect.poll(() => child.stdin.written.join('')).toContain('pairing-begin')
      child.stderr.emit('error', new Error('controlled sidecar stream failure'))
      // beginPairing() must reject promptly while teardown is still blocked on gateway.close().
      await rejected
      expect(closeSettled).toBe(false)
      await expect.poll(() => gateway.close.mock.calls.length).toBe(1)
      expect(closeSettled).toBe(false)
      rejectClose(new Error('controlled gateway close failure'))
      await expect.poll(() => controller.status().errorCode).toBe('iroh_cleanup_failed')
      expect(gateway.access.openPairing).not.toHaveBeenCalled()
    } finally {
      closePending = false
      resolveClose()
      await controller.close()
    }
  })

  it('publishes iroh_data_directory_invalid instead of throwing when dataDirectory cannot be created', async () => {
    const root = await fixtureDir()
    const blockingFile = join(root, 'not-a-directory')
    await writeFile(blockingFile, 'x')
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent(), dataDirectory: blockingFile,
      createGateway: async () => { throw new Error('must not create') },
      resolveIdentity: async () => { throw new Error('must not resolve') },
    })
    await controller.initialize()
    const status = await controller.setEnabled(true)
    expect(status).toMatchObject({ enabled: true, state: 'error', errorCode: 'iroh_data_directory_invalid' })
    await controller.close()
  })

  it('preserves iroh_* error codes thrown by ensureAvailable', async () => {
    const component = {
      executable: undefined,
      ensureAvailable: async () => { throw new Error('iroh_platform_unsupported') },
      status: () => ({ supported: false, installed: false, version: '', downloadBytes: 0, installedBytes: 0, sourceUrl: '', releasePage: '', storagePath: '' }),
    } as unknown as IrohComponentManager
    const controller = new IrohController({
      store: fakeStore(false), component, dataDirectory: await fixtureDir(),
      createGateway: async () => { throw new Error('must not create') },
    })
    await controller.initialize()
    const status = await controller.setEnabled(true)
    expect(status).toMatchObject({ enabled: true, state: 'unavailable', errorCode: 'iroh_platform_unsupported' })
    await controller.close()
  })

  it('forwards createGateway error message as failure diagnostic', async () => {
    const failures: Array<{ errorCode: string; diagnostic?: string }> = []
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent(), dataDirectory: await fixtureDir(),
      resolveIdentity: async () => ENDPOINT,
      createGateway: async () => { throw new Error('loopback listen EADDRINUSE') },
      onFailure: failure => { failures.push(failure) },
    })
    await controller.initialize()
    const status = await controller.setEnabled(true)
    expect(status).toMatchObject({ enabled: true, state: 'error', errorCode: 'gateway_start_failed' })
    expect(failures).toEqual([{ errorCode: 'gateway_start_failed', diagnostic: 'loopback listen EADDRINUSE' }])
    await controller.close()
  })

  it('ignores a startup pairing event emitted before beginPairing arms its waiter', async () => {
    const tlsRoot = await fixtureDir()
    const tls = await ensureIrohTls(ENDPOINT, join(tlsRoot, 'remote', 'devices.json'), tlsRoot)
    const caDer = new X509Certificate(await readFile(tls.paths.caCertFile)).raw
    const gateway = {
      ...fakeGateway(),
      config: { instanceId: tls.caFingerprint },
      access: { openPairing: vi.fn(async (ttlMs: number) => ({ token: randomBytes(32).toString('base64url'), expiresAt: Date.now() + ttlMs })) },
    }
    const child = new FakeChild()
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent(), dataDirectory: await fixtureDir(),
      createGateway: async () => gateway as never,
      launchSidecar: (() => {
        queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        return child
      }) as never,
      resolveIdentity: async () => ENDPOINT,
      resolvePairingCa: async () => ({ der: caDer, fingerprint: tls.caFingerprint }),
    })
    try {
      await controller.initialize()
      await controller.setEnabled(true)
      // Emitted spontaneously before beginPairing() runs.
      child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'pairing', code: '111111', expires_in_sec: 300 })}\n`)
      const pairing = controller.beginPairing()
      queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'pairing', code: '222222', expires_in_sec: 300 })}\n`))
      await expect(pairing).resolves.toMatchObject({ code: '222222' })
    } finally {
      await controller.close()
    }
  })

  it('schedules TLS renewal checks while ready and fails closed when renewal fails', async () => {
    let calls = 0
    const maintainTls = vi.fn(async () => {
      calls += 1
      if (calls === 2) throw new Error('iroh_tls_ca_invalid')
    })
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent(), dataDirectory: await fixtureDir(),
      createGateway: async () => fakeGateway() as never,
      resolveIdentity: async () => ENDPOINT,
      launchSidecar: (() => {
        const child = new FakeChild()
        queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        return child
      }) as never,
      maintainTls,
      tlsCheckIntervalMs: 15,
    })
    try {
      await controller.initialize()
      expect((await controller.setEnabled(true)).state).toBe('ready')
      await expect.poll(() => controller.status().errorCode, { timeout: 2_000 }).toBe('iroh_tls_renewal_failed')
      expect(maintainTls).toHaveBeenCalledTimes(2)
    } finally {
      await controller.close()
    }
  })

  it('restarts automatically with bounded backoff after an unexpected exit of a ready sidecar', async () => {
    const children: FakeChild[] = []
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent(), dataDirectory: await fixtureDir(),
      createGateway: async () => fakeGateway() as never,
      resolveIdentity: async () => ENDPOINT,
      launchSidecar: (() => {
        const child = new FakeChild()
        children.push(child)
        queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        return child
      }) as never,
      restartBackoffMs: [20, 20],
      healthyResetMs: 60_000,
    })
    try {
      await controller.initialize()
      expect((await controller.setEnabled(true)).state).toBe('ready')
      expect(children).toHaveLength(1)
      children[0]!.emit('close', 1, null)
      await expect.poll(() => children.length, { timeout: 2_000 }).toBe(2)
      await expect.poll(() => controller.status().state, { timeout: 2_000 }).toBe('ready')
      children[1]!.emit('close', 1, null)
      await expect.poll(() => children.length, { timeout: 2_000 }).toBe(3)
      await expect.poll(() => controller.status().state, { timeout: 2_000 }).toBe('ready')
      // Backoff budget exhausted (2 attempts): stays in error state.
      children[2]!.emit('close', 1, null)
      await expect.poll(() => controller.status().errorCode, { timeout: 2_000 }).toBe('iroh_exited')
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(children).toHaveLength(3)
    } finally {
      await controller.close()
    }
  })

  it('does not auto-restart after cleanup failure on unexpected exit', async () => {
    const children: FakeChild[] = []
    let refuseStop = true
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent(), dataDirectory: await fixtureDir(),
      createGateway: async () => fakeGateway() as never,
      resolveIdentity: async () => ENDPOINT,
      launchSidecar: (() => {
        const child = new FakeChild()
        const ordinaryKill = child.kill.bind(child)
        child.kill = () => {
          if (refuseStop) throw new Error('controlled stop failure')
          return ordinaryKill()
        }
        children.push(child)
        queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        return child
      }) as never,
      restartBackoffMs: [20],
    })
    try {
      await controller.initialize()
      expect((await controller.setEnabled(true)).state).toBe('ready')
      children[0]!.stderr.emit('error', new Error('boom'))
      await expect.poll(() => controller.status().errorCode, { timeout: 2_000 }).toBe('iroh_cleanup_failed')
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(children).toHaveLength(1)
    } finally {
      refuseStop = false
      await controller.close()
    }
  })

  it('lists, forgets, and clears transport devices while keeping identity.key intact', async () => {
    const dataDir = await fixtureDir()
    const peerId = 'c'.repeat(64)
    const child = new FakeChild()
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent(), dataDirectory: dataDir,
      createGateway: async () => fakeGateway() as never,
      resolveIdentity: async () => ENDPOINT,
      launchSidecar: (() => {
        queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        return child
      }) as never,
    })
    try {
      await controller.initialize()
      await writeFile(join(dataDir, 'paired.json'), '[]')
      await writeFile(join(dataDir, 'identity.key'), 'keep-identity')
      expect((await controller.setEnabled(true)).state).toBe('ready')
      const listPromise = controller.listDevices()
      queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({
        version: 1, type: 'devices',
        devices: [{ id: peerId, name: 'Pixel', paired_at: '2026-01-01T00:00:00Z', online: true }],
      })}\n`))
      await expect(listPromise).resolves.toEqual([{ id: peerId, name: 'Pixel', paired_at: '2026-01-01T00:00:00Z', online: true }])
      await expect(controller.forgetDevice('not-hex')).rejects.toThrow('iroh_device_id_invalid')
      const forgetPromise = controller.forgetDevice(peerId)
      queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'devices', devices: [] })}\n`))
      await expect(forgetPromise).resolves.toEqual([])
      expect(child.stdin.written.join('')).toContain('device-list')
      expect(child.stdin.written.join('')).toContain('device-forget')
      await controller.clearTransportDevices()
      await expect(access(join(dataDir, 'paired.json'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(join(dataDir, 'identity.key'), 'utf8')).toBe('keep-identity')
    } finally {
      await controller.close()
    }
  })

  it('cancels a stale restart timer when setEnabled(true) runs during backoff and fails before ready', async () => {
    const children: FakeChild[] = []
    let launchCount = 0
    let failIdentity = false
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent(), dataDirectory: await fixtureDir(),
      createGateway: async () => fakeGateway() as never,
      resolveIdentity: async () => {
        if (failIdentity) throw new Error('boom')
        return ENDPOINT
      },
      launchSidecar: (() => {
        launchCount += 1
        const child = new FakeChild()
        children.push(child)
        queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        return child
      }) as never,
      restartBackoffMs: [80],
    })
    try {
      await controller.initialize()
      expect((await controller.setEnabled(true)).state).toBe('ready')
      children[0]!.emit('close', 1, null)
      await expect.poll(() => controller.status().errorCode, { timeout: 2_000 }).toBe('iroh_exited')
      // Trigger a manual start during the backoff window that fails before reaching ready.
      failIdentity = true
      const manual = await controller.setEnabled(true)
      expect(manual.state).toBe('error')
      expect(manual.errorCode).toBe('iroh_identity_failed')
      // Past the backoff window, no stale restartTimer may relaunch the sidecar.
      await new Promise(resolve => setTimeout(resolve, 140))
      expect(launchCount).toBe(1)
    } finally {
      await controller.close()
    }
  })

  it('cancels an armed restart timer when clearTransportDevices runs with no active child or gateway', async () => {
    const children: FakeChild[] = []
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent(), dataDirectory: await fixtureDir(),
      createGateway: async () => fakeGateway() as never,
      resolveIdentity: async () => ENDPOINT,
      launchSidecar: (() => {
        const child = new FakeChild()
        children.push(child)
        queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        return child
      }) as never,
      restartBackoffMs: [80],
    })
    try {
      await controller.initialize()
      expect((await controller.setEnabled(true)).state).toBe('ready')
      children[0]!.emit('close', 1, null)
      await expect.poll(() => controller.status().errorCode, { timeout: 2_000 }).toBe('iroh_exited')
      // Child and gateway have already been torn down; the restart timer is still armed.
      await controller.clearTransportDevices()
      await new Promise(resolve => setTimeout(resolve, 140))
      expect(children).toHaveLength(1)
    } finally {
      await controller.close()
    }
  })

  it('cancels a pending waiter immediately inside stopResources', async () => {
    const child = new FakeChild()
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent(), dataDirectory: await fixtureDir(),
      createGateway: async () => fakeGateway() as never,
      resolveIdentity: async () => ENDPOINT,
      launchSidecar: (() => {
        queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        return child
      }) as never,
      devicesTimeoutMs: 15_000,
      pairingTimeoutMs: 15_000,
    })
    try {
      await controller.initialize()
      expect((await controller.setEnabled(true)).state).toBe('ready')
      const pendingDevices = controller.listDevices()
      // Let the queued listDevices call arm its waiter and write to stdin.
      await expect.poll(() => child.stdin.written.some(line => line.includes('device-list')), { timeout: 2_000 }).toBe(true)
      const started = Date.now()
      await (controller as unknown as { stopResources: () => Promise<void> }).stopResources()
      await expect(pendingDevices).rejects.toThrow('iroh_devices_failed')
      expect(Date.now() - started).toBeLessThan(2_000)
    } finally {
      await controller.close()
    }
  })

  it('discards the remainder of an oversized line before resuming stdout event parsing', async () => {
    const child = new FakeChild()
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent(), dataDirectory: await fixtureDir(),
      createGateway: async () => fakeGateway() as never,
      resolveIdentity: async () => ENDPOINT,
      launchSidecar: (() => {
        queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        return child
      }) as never,
      devicesTimeoutMs: 1_000,
    })
    try {
      await controller.initialize()
      expect((await controller.setEnabled(true)).state).toBe('ready')
      const firstList = controller.listDevices()
      await expect.poll(() => child.stdin.written.some(line => line.includes('device-list')), { timeout: 2_000 }).toBe(true)
      // Send >1 MiB without newline, then tail ending in newline followed by a valid event.
      child.stdout.emit('data', Buffer.alloc(1024 * 1024 + 128, 0x41))
      await expect(firstList).rejects.toThrow('iroh_devices_failed')
      const secondList = controller.listDevices()
      await expect.poll(() => child.stdin.written.filter(line => line.includes('device-list')).length, { timeout: 2_000 }).toBe(2)
      child.stdout.emit('data', Buffer.from(`tail-of-oversized-line\n${JSON.stringify({ version: 1, type: 'devices', devices: [] })}\n`))
      await expect(secondList).resolves.toEqual([])
    } finally {
      await controller.close()
    }
  })

  it('retries consecutive failed restart attempts across exit and timeout until a restart succeeds', async () => {
    const children: FakeChild[] = []
    let launchCount = 0
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host', '0.1.0-alpha.3'), dataDirectory: await fixtureDir(),
      createGateway: async () => fakeGateway() as never,
      resolveIdentity: async () => ENDPOINT,
      launchSidecar: (() => {
        const index = launchCount++
        const child = new FakeChild()
        children.push(child)
        if (index === 0 || index === 3) {
          queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        } else if (index === 1) {
          // First restart exits before reaching ready.
          queueMicrotask(() => child.emit('close', 1, null))
        }
        // index === 2 never emits ready -> iroh_start_timeout.
        return child
      }) as never,
      readyTimeoutMs: 40,
      restartBackoffMs: [15, 15, 15],
      healthyResetMs: 60_000,
    })
    try {
      await controller.initialize()
      expect((await controller.setEnabled(true)).state).toBe('ready')
      children[0]!.emit('close', 1, null)
      await expect.poll(() => launchCount, { timeout: 2_000 }).toBe(4)
      await expect.poll(() => controller.status().state, { timeout: 2_000 }).toBe('ready')
    } finally {
      await controller.close()
    }
  })

  it('stops retrying after exhausting backoff across failed restarts', async () => {
    const children: FakeChild[] = []
    let launchCount = 0
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host', '0.1.0-alpha.3'), dataDirectory: await fixtureDir(),
      createGateway: async () => fakeGateway() as never,
      resolveIdentity: async () => ENDPOINT,
      launchSidecar: (() => {
        const index = launchCount++
        const child = new FakeChild()
        children.push(child)
        if (index === 0) {
          queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        } else {
          queueMicrotask(() => child.emit('close', 1, null))
        }
        return child
      }) as never,
      readyTimeoutMs: 40,
      restartBackoffMs: [15, 15],
      healthyResetMs: 60_000,
    })
    try {
      await controller.initialize()
      expect((await controller.setEnabled(true)).state).toBe('ready')
      children[0]!.emit('close', 1, null)
      await expect.poll(() => launchCount, { timeout: 2_000 }).toBe(3)
      await expect.poll(() => controller.status().errorCode, { timeout: 2_000 }).toBe('iroh_exited')
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(launchCount).toBe(3)
    } finally {
      await controller.close()
    }
  })

  it('stops auto-recovery immediately on a non-transient error during restart', async () => {
    const children: FakeChild[] = []
    let failIdentity = false
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host', '0.1.0-alpha.3'), dataDirectory: await fixtureDir(),
      createGateway: async () => fakeGateway() as never,
      resolveIdentity: async () => {
        if (failIdentity) throw new Error('identity boom')
        return ENDPOINT
      },
      launchSidecar: (() => {
        const child = new FakeChild()
        children.push(child)
        queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        return child
      }) as never,
      restartBackoffMs: [15, 15, 15],
      healthyResetMs: 60_000,
    })
    try {
      await controller.initialize()
      expect((await controller.setEnabled(true)).state).toBe('ready')
      failIdentity = true
      children[0]!.emit('close', 1, null)
      await expect.poll(() => controller.status().errorCode, { timeout: 2_000 }).toBe('iroh_identity_failed')
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(children).toHaveLength(1)
    } finally {
      await controller.close()
    }
  })

  it('resets auto-recovery when cleanup fails during a restart attempt', async () => {
    const children: FakeChild[] = []
    let refuseStop = false
    let launchCount = 0
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host', '0.1.0-alpha.3'), dataDirectory: await fixtureDir(),
      createGateway: async () => fakeGateway() as never,
      resolveIdentity: async () => ENDPOINT,
      launchSidecar: (() => {
        const index = launchCount++
        const child = new FakeChild()
        const ordinaryKill = child.kill.bind(child)
        child.kill = () => {
          if (refuseStop) throw new Error('controlled stop failure')
          return ordinaryKill()
        }
        children.push(child)
        if (index === 0) {
          queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        } else {
          refuseStop = true
          queueMicrotask(() => child.stderr.emit('error', new Error('restart stream failure')))
        }
        return child
      }) as never,
      restartBackoffMs: [15, 15, 15],
      healthyResetMs: 60_000,
    })
    try {
      await controller.initialize()
      expect((await controller.setEnabled(true)).state).toBe('ready')
      children[0]!.emit('close', 1, null)
      await expect.poll(() => controller.status().errorCode, { timeout: 2_000 }).toBe('iroh_cleanup_failed')
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(launchCount).toBe(2)
    } finally {
      refuseStop = false
      await controller.close()
    }
  })

  it('restarts the sidecar on wake-from-sleep when running 0.1.0-alpha.3 without writing network-change', async () => {
    const children: FakeChild[] = []
    const gateways = [fakeGateway(), fakeGateway()]
    let gatewayIndex = 0
    let fakeNow = 1_000
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host', '0.1.0-alpha.3'), dataDirectory: await fixtureDir(),
      createGateway: async () => gateways[gatewayIndex++] as never,
      resolveIdentity: async () => ENDPOINT,
      launchSidecar: (() => {
        const child = new FakeChild()
        children.push(child)
        queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        return child
      }) as never,
      wakeCheckIntervalMs: 20,
      wakeJumpThresholdMs: 25,
      now: () => fakeNow,
    })
    try {
      await controller.initialize()
      expect((await controller.setEnabled(true)).state).toBe('ready')
      expect(children).toHaveLength(1)
      fakeNow += 100
      await expect.poll(() => children.length, { timeout: 2_000 }).toBe(2)
      await expect.poll(() => controller.status().state, { timeout: 2_000 }).toBe('ready')
      expect(children[0]!.stdin.written.join('')).not.toContain('network-change')
      expect(children[0]!.stdin.written.join('')).toContain('shutdown')
      expect(gateways[0]!.close).toHaveBeenCalled()
    } finally {
      await controller.close()
    }
  })

  it('writes network-change in-place on wake-from-sleep for 0.1.0-alpha.4 and re-arms the wake timer', async () => {
    const children: FakeChild[] = []
    const gateway = fakeGateway()
    const createGateway = vi.fn(async () => gateway as never)
    let fakeNow = 1_000
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host', '0.1.0-alpha.4'), dataDirectory: await fixtureDir(),
      createGateway,
      resolveIdentity: async () => ENDPOINT,
      launchSidecar: (() => {
        const child = new FakeChild()
        children.push(child)
        queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        return child
      }) as never,
      wakeCheckIntervalMs: 20,
      wakeJumpThresholdMs: 25,
      now: () => fakeNow,
    })
    try {
      await controller.initialize()
      expect((await controller.setEnabled(true)).state).toBe('ready')
      fakeNow += 100
      await expect.poll(
        () => children[0]!.stdin.written.filter(line => line === '{"version":1,"type":"network-change"}\n').length,
        { timeout: 2_000 },
      ).toBe(1)
      // Re-armed wake timer detects a second wake jump.
      fakeNow += 100
      await expect.poll(
        () => children[0]!.stdin.written.filter(line => line === '{"version":1,"type":"network-change"}\n').length,
        { timeout: 2_000 },
      ).toBe(2)
      expect(children).toHaveLength(1)
      expect(createGateway).toHaveBeenCalledTimes(1)
      expect(gateway.close).not.toHaveBeenCalled()
    } finally {
      await controller.close()
    }
  })

  it('ignores backward wall-clock jumps during wake checks', async () => {
    const children: FakeChild[] = []
    let fakeNow = 10_000
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host', '0.1.0-alpha.4'), dataDirectory: await fixtureDir(),
      createGateway: async () => fakeGateway() as never,
      resolveIdentity: async () => ENDPOINT,
      launchSidecar: (() => {
        const child = new FakeChild()
        children.push(child)
        queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        return child
      }) as never,
      wakeCheckIntervalMs: 15,
      wakeJumpThresholdMs: 25,
      now: () => fakeNow,
    })
    try {
      await controller.initialize()
      expect((await controller.setEnabled(true)).state).toBe('ready')
      fakeNow -= 5_000
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(children).toHaveLength(1)
      expect(children[0]!.stdin.written.join('')).not.toContain('network-change')
    } finally {
      await controller.close()
    }
  })

  it('handles notifyNetworkChange on 0.1.0-alpha.3 by restarting and on 0.1.0-alpha.4 in-place', async () => {
    const oldChildren: FakeChild[] = []
    const oldController = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host', '0.1.0-alpha.3'), dataDirectory: await fixtureDir(),
      createGateway: async () => fakeGateway() as never,
      resolveIdentity: async () => ENDPOINT,
      launchSidecar: (() => {
        const child = new FakeChild()
        oldChildren.push(child)
        queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        return child
      }) as never,
    })
    const newChildren: FakeChild[] = []
    const newController = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host', '0.1.0-alpha.4'), dataDirectory: await fixtureDir(),
      createGateway: async () => fakeGateway() as never,
      resolveIdentity: async () => ENDPOINT,
      launchSidecar: (() => {
        const child = new FakeChild()
        newChildren.push(child)
        queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        return child
      }) as never,
    })
    try {
      await oldController.initialize()
      await oldController.setEnabled(true)
      await oldController.notifyNetworkChange()
      expect(oldChildren).toHaveLength(2)
      expect(oldChildren[0]!.stdin.written.join('')).not.toContain('network-change')
      expect(oldController.status().state).toBe('ready')

      await newController.initialize()
      await newController.setEnabled(true)
      await newController.notifyNetworkChange()
      expect(newChildren).toHaveLength(1)
      expect(newChildren[0]!.stdin.written).toContain('{"version":1,"type":"network-change"}\n')
      expect(newController.status().state).toBe('ready')
    } finally {
      await oldController.close()
      await newController.close()
    }
  })

  it('preserves autoRecovering across wake restart on 0.1.0-alpha.3 and retries after transient start timeout', async () => {
    const children: FakeChild[] = []
    let launchCount = 0
    let fakeNow = 1_000
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host', '0.1.0-alpha.3'), dataDirectory: await fixtureDir(),
      createGateway: async () => fakeGateway() as never,
      resolveIdentity: async () => ENDPOINT,
      launchSidecar: (() => {
        const index = launchCount++
        const child = new FakeChild()
        children.push(child)
        // First launch and third launch succeed; second launch (immediately after wake) times out.
        if (index !== 1) {
          queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        }
        return child
      }) as never,
      readyTimeoutMs: 30,
      restartBackoffMs: [15, 15],
      wakeCheckIntervalMs: 20,
      wakeJumpThresholdMs: 25,
      now: () => fakeNow,
    })
    try {
      await controller.initialize()
      expect((await controller.setEnabled(true)).state).toBe('ready')
      fakeNow += 100
      await expect.poll(() => launchCount, { timeout: 2_000 }).toBe(3)
      await expect.poll(() => controller.status().state, { timeout: 2_000 }).toBe('ready')
    } finally {
      await controller.close()
    }
  })

  it('rescues transient iroh_exited error state on notifyNetworkChange', async () => {
    const children: FakeChild[] = []
    let launchCount = 0
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host', '0.1.0-alpha.4'), dataDirectory: await fixtureDir(),
      createGateway: async () => fakeGateway() as never,
      resolveIdentity: async () => ENDPOINT,
      launchSidecar: (() => {
        const index = launchCount++
        const child = new FakeChild()
        children.push(child)
        if (index === 0) {
          queueMicrotask(() => child.emit('close', 1, null))
        } else {
          queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        }
        return child
      }) as never,
      restartBackoffMs: [60_000],
    })
    try {
      await controller.initialize()
      const failed = await controller.setEnabled(true)
      expect(failed).toMatchObject({ state: 'error', errorCode: 'iroh_exited' })
      await controller.notifyNetworkChange()
      expect(launchCount).toBe(2)
      expect(controller.status().state).toBe('ready')
    } finally {
      await controller.close()
    }
  })

  it('does not rescue iroh_relay_invalid error state on notifyNetworkChange', async () => {
    let launchCount = 0
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host', '0.1.0-alpha.4'), dataDirectory: await fixtureDir(),
      createGateway: async () => fakeGateway() as never,
      relaySettings: () => ({ mode: 'custom', urls: ['http://not-https.example.com/'] }),
      resolveIdentity: async () => ENDPOINT,
      launchSidecar: (() => {
        launchCount++
        return new FakeChild()
      }) as never,
    })
    try {
      await controller.initialize()
      const failed = await controller.setEnabled(true)
      expect(failed).toMatchObject({ state: 'error', errorCode: 'iroh_relay_invalid' })
      await controller.notifyNetworkChange()
      expect(controller.status()).toMatchObject({ state: 'error', errorCode: 'iroh_relay_invalid' })
      expect(launchCount).toBe(0)
    } finally {
      await controller.close()
    }
  })

  it('rearms wake checks when a legacy restart is suppressed during cooldown', async () => {
    let fakeNow = 1_000
    const now = vi.fn(() => fakeNow)
    const createGateway = vi.fn(async () => fakeGateway() as never)
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host', '0.1.0-alpha.3'), dataDirectory: await fixtureDir(),
      createGateway,
      resolveIdentity: async () => ENDPOINT,
      launchSidecar: (() => {
        const child = new FakeChild()
        queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        return child
      }) as never,
      wakeCheckIntervalMs: 20,
      wakeJumpThresholdMs: 25,
      now,
    })
    try {
      await controller.initialize()
      await controller.setEnabled(true)
      await controller.notifyNetworkChange()
      now.mockClear()
      fakeNow += 100
      await expect.poll(() => now.mock.calls.length, { interval: 5 }).toBeGreaterThanOrEqual(3)
      expect(createGateway).toHaveBeenCalledTimes(2)
      fakeNow += 31_000
      await expect.poll(() => createGateway.mock.calls.length).toBe(3)
    } finally {
      await controller.close()
    }
  })

  it('throttles rapid notifyNetworkChange calls during transient error so backoff is not bypassed', async () => {
    const children: FakeChild[] = []
    let launchCount = 0
    let fakeNow = 10_000
    const controller = new IrohController({
      store: fakeStore(false), component: fakeComponent('/sidecar/host', '0.1.0-alpha.4'), dataDirectory: await fixtureDir(),
      createGateway: async () => fakeGateway() as never,
      resolveIdentity: async () => ENDPOINT,
      launchSidecar: (() => {
        const index = launchCount++
        const child = new FakeChild()
        children.push(child)
        if (index === 0) {
          queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ version: 1, type: 'ready', endpoint_id: ENDPOINT, direct_addresses: [], local_only: false })}\n`))
        } else {
          queueMicrotask(() => child.emit('close', 1, null))
        }
        return child
      }) as never,
      restartBackoffMs: [200],
      healthyResetMs: 60_000,
      now: () => fakeNow,
    })
    try {
      await controller.initialize()
      expect((await controller.setEnabled(true)).state).toBe('ready')
      children[0]!.emit('close', 1, null)
      await expect.poll(() => controller.status().errorCode, { timeout: 2_000 }).toBe('iroh_exited')

      // The first rescue starts immediately and exits again.
      await controller.notifyNetworkChange()
      expect(launchCount).toBe(2)
      await expect.poll(() => controller.status().errorCode, { timeout: 2_000 }).toBe('iroh_exited')

      // Rapid network changes leave the scheduled retry in place.
      for (let i = 0; i < 5; i++) {
        fakeNow += 2_000
        await controller.notifyNetworkChange()
      }
      expect(launchCount).toBe(2)

      // Rescues #2 and #3 are allowed after cooldown expires.
      fakeNow += 31_000
      await controller.notifyNetworkChange()
      expect(launchCount).toBe(3)
      await expect.poll(() => controller.status().errorCode, { timeout: 2_000 }).toBe('iroh_exited')

      fakeNow += 31_000
      await controller.notifyNetworkChange()
      expect(launchCount).toBe(4)
      await expect.poll(() => controller.status().errorCode, { timeout: 2_000 }).toBe('iroh_exited')

      // The fourth network change leaves the pending retry in place.
      fakeNow += 31_000
      await controller.notifyNetworkChange()
      expect(launchCount).toBe(4)
      await expect.poll(() => launchCount, { timeout: 2_000 }).toBe(5)
      await controller.notifyNetworkChange()
      expect(launchCount).toBe(5)
    } finally {
      await controller.close()
    }
  })
})
