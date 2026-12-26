import { EventEmitter } from 'node:events'
import { createServer } from 'node:net'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MobileAccessControlState, MobileAccessControlStore } from '../src/control.js'
import { CpolarController, type CpolarStatus, parseCpolarOrigin } from '../src/cpolar.js'
import type { MobileAccessGateway } from '../src/gateway.js'
import { assertListenerStopped, captureGatewayListener, startLoopbackGateway } from './helpers/loopback-lifecycle.js'

const temporaryDirectories: string[] = []
const controllers: CpolarController[] = []
const releaseBarriers: Array<() => void> = []

afterEach(async () => {
  for (const release of releaseBarriers.splice(0)) release()
  const results = await Promise.allSettled(controllers.splice(0).map(controller => controller.close()))
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
  const failure = results.find(result => result.status === 'rejected')
  if (failure?.status === 'rejected') throw failure.reason
})

class MemoryControlStore implements MobileAccessControlStore {
  state: MobileAccessControlState = { version: 1, enabled: true }

  async load(): Promise<MobileAccessControlState> { return this.state }
  async save(state: MobileAccessControlState): Promise<void> { this.state = state }
}

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null

  writeOrigin(origin: string): void {
    this.stdout.write(`time="now" level=info msg="Tunnel established at ${origin}"\n`)
  }

  kill(): boolean {
    if (this.exitCode !== null || this.signalCode !== null) return false
    this.exitCode = 0
    this.stdin.destroy()
    this.stdout.destroy()
    this.stderr.destroy()
    setImmediate(() => { this.emit('close', 0) })
    return true
  }
}

class StatusJournal {
  readonly values: CpolarStatus[] = []
  private readonly listeners = new Set<(status: CpolarStatus) => void>()

  readonly publish = (status: CpolarStatus): void => {
    this.values.push(status)
    for (const listener of [...this.listeners]) listener(status)
  }

  waitFor(predicate: (status: CpolarStatus) => boolean): Promise<CpolarStatus> {
    const current = this.values.findLast(predicate)
    if (current !== undefined) return Promise.resolve(current)
    return new Promise(resolve => {
      const listener = (status: CpolarStatus): void => {
        if (!predicate(status)) return
        this.listeners.delete(listener)
        resolve(status)
      }
      this.listeners.add(listener)
    })
  }
}

interface FakeGateway extends MobileAccessGateway {
  close: ReturnType<typeof vi.fn<() => Promise<void>>>
}

function gateway(origin: string, port: number, close: () => Promise<void> = async () => undefined): FakeGateway {
  return {
    address: () => ({ host: '127.0.0.1', port, origin }),
    close: vi.fn(close),
  } as unknown as FakeGateway
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolvePromise: (() => void) | undefined
  const promise = new Promise<void>(resolve => { resolvePromise = resolve })
  const resolve = (): void => { resolvePromise?.() }
  releaseBarriers.push(resolve)
  return { promise, resolve }
}

async function fixture(
  createGateway: (origin: string, port: number) => Promise<MobileAccessGateway>,
  options: {
    readonly region?: string
    readonly subdomain?: string
    readonly onDiagnostic?: (message: string) => void
    readonly onSpawn?: (child: FakeChild, port: number) => void
    /** When set, the injected `spawnProcess` throws it synchronously, as Windows does for a non-program. */
    readonly spawnThrows?: Error
  } = {},
): Promise<{
  readonly child: FakeChild
  readonly controller: CpolarController
  readonly journal: StatusJournal
  readonly args: () => readonly string[]
  readonly diagnostics: () => readonly string[]
}> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-cpolar-'))
  temporaryDirectories.push(directory)
  const executable = join(directory, 'component', 'cpolar.exe')
  const configFile = join(directory, 'config', 'cpolar.yml')
  await Promise.all([mkdir(dirname(executable), { recursive: true }), mkdir(dirname(configFile), { recursive: true })])
  await Promise.all([writeFile(executable, 'fake-cpolar'), writeFile(configFile, 'fake-config')])
  let child = new FakeChild()
  let startedArgs: readonly string[] = []
  const journal = new StatusJournal()
  const diagnostics: string[] = []
  const controller = new CpolarController({
    store: new MemoryControlStore(),
    executable,
    configFile,
    createGateway,
    onDiagnostic: options.onDiagnostic ?? (message => { diagnostics.push(message) }),
    ...(options.region === undefined ? {} : { region: options.region }),
    ...(options.subdomain === undefined ? {} : { subdomain: options.subdomain }),
    onStatus: journal.publish,
    spawnProcess: (_executable, args) => {
      if (options.spawnThrows !== undefined) throw options.spawnThrows
      if (startedArgs.length > 0) child = new FakeChild()
      startedArgs = [...args]
      options.onSpawn?.(child, Number(args.at(-1)))
      return child as unknown as ChildProcessWithoutNullStreams
    },
  })
  controllers.push(controller)
  await controller.initialize()
  return { child, controller, journal, args: () => startedArgs, diagnostics: () => diagnostics }
}

describe('cpolar log protocol', () => {
  it('accepts only provider HTTPS origins', () => {
    expect(parseCpolarOrigin('time="now" level=info msg="Tunnel established at http://example.r8.cpolar.cn"')).toBeUndefined()
    expect(parseCpolarOrigin('time="now" level=info msg="Tunnel established at https://example.r8.cpolar.cn"'))
      .toBe('https://example.r8.cpolar.cn')
    expect(parseCpolarOrigin('Tunnel established at https://example.cpolar.io')).toBe('https://example.cpolar.io')
    expect(parseCpolarOrigin('Tunnel established at https://reserved.vip.cpolar.cn')).toBe('https://reserved.vip.cpolar.cn')
  })

  it('rejects lookalike, credentialed, and non-root origins', () => {
    expect(() => parseCpolarOrigin('Tunnel established at https://example.cpolar.cn.evil.test')).toThrow('invalid_cpolar_origin')
    expect(() => parseCpolarOrigin('Tunnel established at https://user@example.cpolar.cn')).toThrow('invalid_cpolar_origin')
    expect(() => parseCpolarOrigin('Tunnel established at https://example.cpolar.cn/path')).toThrow('invalid_cpolar_origin')
  })
})

describe('cpolar provider lifecycle', () => {
  it('hands the actual reserved port to one loopback listener across origin rotation (#493)', async () => {
    const bound: number[] = []
    const closed: number[] = []
    const { child, controller, journal, args, diagnostics } = await fixture(async (origin, port) => {
      const listener = createServer(socket => socket.destroy())
      await new Promise<void>((resolve, reject) => {
        listener.once('error', reject)
        listener.listen(port, '127.0.0.1', resolve)
      })
      bound.push(port)
      return gateway(origin, port, () => new Promise<void>((resolve, reject) => {
        listener.close(error => {
          if (error) { reject(error); return }
          closed.push(port)
          resolve()
        })
      }))
    })
    const port = Number(args().at(-1))
    expect(port).toBeGreaterThan(0)
    for (const origin of ['https://first.r8.cpolar.cn', 'https://second.r8.cpolar.cn']) {
      const transition = journal.waitFor(status => status.state === 'error'
        || (status.state === 'ready' && status.origin === origin))
      child.writeOrigin(origin)
      await transition
      // A rotation rebinds the number cpolar already forwards to, so a released port taken by an
      // unrelated loopback socket is reported, not hidden. Keep the fixed, non-sensitive evidence
      // beside the assertion: the controller's own diagnostic codes and the ports actually bound.
      expect(controller.status(), `rotation to ${origin}: diagnostics=${JSON.stringify(diagnostics())} bound=${JSON.stringify(bound)} closed=${JSON.stringify(closed)}`)
        .toMatchObject({ state: 'ready', origin })
    }
    expect(bound).toEqual([port, port])
    expect(closed).toEqual([port])
    expect(diagnostics()).toEqual([])
    await controller.close()
    expect(closed).toEqual([port, port])
  })


  it('reports a synchronous spawn failure instead of throwing out of the start', async () => {
    // Windows throws synchronously with `UNKNOWN` when the binary exists but cannot execute -- the shape of a
    // corrupted or intercepted download. The `error` listener is attached after `spawn`, so without the guard
    // this escaped as an uncaught exception and the panel never learned why the channel did not start.
    const thrown = Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' })
    const { controller } = await fixture(
      async () => { throw new Error('the gateway must not be created') },
      { spawnThrows: thrown },
    )
    await expect(controller.setEnabled(true)).resolves.toBeDefined()
    await vi.waitFor(() => {
      expect(controller.status().errorCode).toBe('cpolar_launch_failed')
    })
  })
  it('lets cpolar choose its default region unless one is explicitly configured', async () => {
    const automatic = await fixture(async () => gateway('https://automatic.r8.cpolar.cn', 1))
    expect(automatic.args()).not.toContain('-region=cn')

    const explicit = await fixture(async () => gateway('https://explicit.r8.cpolar.cn', 1), { region: 'cn_vip' })
    // An explicit region reaches the provider; leaving it unset leaves the route to cpolar.
    expect(explicit.args()).toContain('-region=cn_vip')
  })

  it('requests a reserved subdomain only when one is configured', async () => {
    // Without a reservation cpolar answers with a random hostname, which stays the
    // default for accounts that have not reserved a name.
    const automatic = await fixture(async () => gateway('https://automatic.r8.cpolar.cn', 1))
    expect(automatic.args().some(argument => argument.startsWith('-subdomain='))).toBe(false)

    const explicit = await fixture(
      async () => gateway('https://reserved.r8.cpolar.cn', 1),
      { subdomain: 'reserved', region: 'cn_vip' },
    )
    expect(explicit.args()).toContain('-subdomain=reserved')
    // Both flags reach cpolar, in the documented order. The name stays a request
    // to the provider: cpolar still reports the established origin, so a rejected
    // reservation cannot redirect the tunnel to a host this controller never validated.
    expect(explicit.args().indexOf('-subdomain=reserved'))
      .toBeLessThan(explicit.args().indexOf('-region=cn_vip'))
  })

  it('rejects malformed or oversized reserved-name requests before spawning', () => {
    const executable = join(tmpdir(), 'dsh-mobile-cpolar-validation', 'cpolar.exe')
    const configFile = join(tmpdir(), 'dsh-mobile-cpolar-validation', 'cpolar.yml')
    const build = (subdomain: string): CpolarController => new CpolarController({
      store: new MemoryControlStore(),
      executable,
      configFile,
      subdomain,
      createGateway: async () => gateway('https://unused.r8.cpolar.cn', 1),
    })

    for (const invalid of ['-leading', 'with space', 'sla/sh', 'a'.repeat(64)]) {
      expect(() => build(invalid)).toThrow('cpolar subdomain is invalid')
    }
    // Local request validation does not guarantee the provider accepts a reservation.
    expect(() => build('reserved-name')).not.toThrow()
    expect(() => build('a.b_c-d')).not.toThrow()
    expect(() => build('a'.repeat(63))).not.toThrow()
  })

  it('publishes the failure even when the diagnostic callback throws', async () => {
    const busy = Object.assign(new Error('listen EADDRINUSE: address already in use 127.0.0.1'), { code: 'EADDRINUSE' })
    // `publish` already wraps its observer so an observer cannot own runtime state.
    // Without the same guard a throwing logger skips the publish, and the panel stays
    // on `connecting` until a misleading startup timeout replaces it.
    const { child, journal } = await fixture(
      async () => { throw busy },
      { onDiagnostic: () => { throw new Error('logger exploded') } },
    )
    child.writeOrigin('https://fixture.cpolar.top')
    const failed = await journal.waitFor(status => status.state === 'error')
    expect(failed.errorCode).toBe('gateway_start_failed')
  })

  it('does not report a gateway diagnostic when the provider itself exits', async () => {
    const { child, journal, diagnostics } = await fixture(async (origin, port) => gateway(origin, port))
    const ready = journal.waitFor(status => status.state === 'ready')
    child.writeOrigin('https://fixture.cpolar.top')
    await ready

    const failed = journal.waitFor(status => status.state === 'error')
    child.exitCode = 1
    child.emit('close', 1)
    const reported = await failed
    // The provider exiting is not a gateway start failure, so it must not be described
    // as one.
    expect(reported.errorCode).toBe('cpolar_exited')
    expect(diagnostics()).toHaveLength(0)
  })

  it('keeps the diagnostic when the cleanup itself fails', async () => {
    // A provider that ignores SIGTERM makes `settleRemoteResources` reject after the
    // 1.5 s graceful plus 1.5 s forced timeout. The cause is already known before that,
    // so the diagnostic must be written first — otherwise a start failure combined with
    // a failed cleanup logs nothing at all.
    const stubborn = new FakeChild()
    let killCalls = 0
    stubborn.kill = (): boolean => {
      killCalls += 1
      // Ignore SIGTERM and SIGKILL for the first cleanup so it times out, then allow
      // the retained child to be terminated when the test harness closes the controller.
      return killCalls <= 2 ? true : FakeChild.prototype.kill.call(stubborn)
    }
    const diagnostics: string[] = []
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-cpolar-'))
    temporaryDirectories.push(directory)
    const executable = join(directory, 'component', 'cpolar.exe')
    const configFile = join(directory, 'config', 'cpolar.yml')
    await Promise.all([mkdir(dirname(executable), { recursive: true }), mkdir(dirname(configFile), { recursive: true })])
    await Promise.all([writeFile(executable, 'fake-cpolar'), writeFile(configFile, 'fake-config')])
    const busy = Object.assign(new Error('listen EADDRINUSE: address already in use 127.0.0.1'), { code: 'EADDRINUSE' })
    const controller = new CpolarController({
      store: new MemoryControlStore(),
      executable,
      configFile,
      createGateway: async () => { throw busy },
      onDiagnostic: message => { diagnostics.push(message) },
      spawnProcess: () => stubborn as unknown as ChildProcessWithoutNullStreams,
    })
    controllers.push(controller)
    await controller.initialize()
    // The provider reports its origin, the gateway cannot bind, and the process then
    // refuses to exit — so the generation fails in both the start and the cleanup.
    stubborn.writeOrigin('https://fixture.cpolar.top')
    await vi.waitFor(() => expect(diagnostics).toHaveLength(1), { timeout: 5_000 })
    expect(diagnostics[0]).toContain('could not start')
  })

  it('retains a process whose termination times out and terminates it on a later close', async () => {
    const { child, controller } = await fixture(startLoopbackGateway)
    let kills = 0
    const originalKill = child.kill.bind(child)
    child.kill = (): boolean => {
      kills += 1
      // Ignore SIGTERM and SIGKILL so the first cleanup times out with the process still alive.
      return kills <= 2 ? true : originalKill()
    }
    await expect(controller.setEnabled(false)).rejects.toThrow('remote_process_stop_timeout')
    expect(kills).toBe(2)
    expect(child.exitCode).toBeNull()
    // The failed cleanup must have retained the child so close() can retry termination.
    await controller.close()
    expect(kills).toBe(3)
    expect(child.exitCode).toBe(0)
  })

  it('retries a failed Disable on a repeated request and reports the disabled state', async () => {
    const { child, controller } = await fixture(startLoopbackGateway)
    let kills = 0
    const originalKill = child.kill.bind(child)
    child.kill = (): boolean => {
      kills += 1
      return kills <= 2 ? true : originalKill()
    }
    await expect(controller.setEnabled(false)).rejects.toThrow('remote_process_stop_timeout')
    expect(child.exitCode).toBeNull()
    await expect(controller.setEnabled(false)).resolves.toEqual({ enabled: false, state: 'off' })
    expect(kills).toBe(3)
    expect(child.exitCode).toBe(0)
  })

  it('terminates a retained child before spawning a replacement when enabled again', async () => {
    const spawned: FakeChild[] = []
    const { child, controller } = await fixture(startLoopbackGateway, { onSpawn: current => { spawned.push(current) } })
    let kills = 0
    const originalKill = child.kill.bind(child)
    child.kill = (): boolean => {
      kills += 1
      return kills <= 2 ? true : originalKill()
    }
    await expect(controller.setEnabled(false)).rejects.toThrow('remote_process_stop_timeout')
    expect(child.exitCode).toBeNull()
    await expect(controller.setEnabled(true)).resolves.toBeDefined()
    expect(kills).toBe(3)
    expect(child.exitCode).toBe(0)
    expect(spawned).toHaveLength(2)
    expect(spawned[1]).not.toBe(child)
  })

  it('names what stopped the gateway instead of dropping the cause', async () => {
    // The failure used to be caught and discarded, so the panel said only
    // `gateway_start_failed` and a busy port looked like a bad certificate. One
    // report could only find the real error by instrumenting the build by hand.
    const busy = Object.assign(new Error('listen EADDRINUSE: address already in use 127.0.0.1'), { code: 'EADDRINUSE' })
    const { child, journal, diagnostics } = await fixture(async () => { throw busy })
    child.writeOrigin('https://fixture.cpolar.top')
    const failed = await journal.waitFor(status => status.state === 'error')
    expect(failed.errorCode).toBe('gateway_start_failed')
    // The status keeps its machine code; the reason reaches the log the connection
    // diagnostics read.
    expect(diagnostics()).toHaveLength(1)
    expect(diagnostics()[0]).toContain('EADDRINUSE')
    expect(diagnostics()[0]).toContain('port ')
    expect(diagnostics()[0]).toContain('another process holds that port')
  })

  it('does not call a port conflict when the gateway failed for another reason', async () => {
    const { child, journal, diagnostics } = await fixture(async () => {
      throw new Error('mobile_frontend_unavailable')
    })
    child.writeOrigin('https://fixture.cpolar.top')
    await journal.waitFor(status => status.state === 'error')
    // Guessing "the port" for a certificate or configuration failure would send the
    // reader the wrong way.
    expect(diagnostics()[0]).not.toContain('EADDRINUSE')
    expect(diagnostics()[0]).not.toContain('another process holds that port')
    expect(diagnostics()[0]).toContain('check the gateway configuration')
  })

  it.each([1, 2])('restarts at most once when the actual loopback handoff collides %i time(s) (#493)', async collisions => {
    const held: ReturnType<typeof createServer>[] = []
    const children: FakeChild[] = []
    const ports: number[] = []
    try {
      const { controller, journal, diagnostics } = await fixture(async (origin, port) => {
        if (held.length < collisions) {
          // Occupy the selected port after reservation release but before the real gateway binds.
          const other = createServer(socket => socket.destroy())
          await new Promise<void>((resolve, reject) => {
            other.once('error', reject)
            other.listen(port, '127.0.0.1', resolve)
          })
          held.push(other)
        }
        return startLoopbackGateway(origin, port)
      }, {
        onSpawn(child, port) {
          children.push(child)
          ports.push(port)
          setImmediate(() => child.writeOrigin(`https://attempt${children.length}.cpolar.cn`))
        },
      })
      const state = await journal.waitFor(status => status.state === 'ready' || status.state === 'error')
      expect(children).toHaveLength(2)
      expect(children[0]!.exitCode).not.toBeNull()
      expect(ports[1]).not.toBe(ports[0])
      expect(diagnostics()).toHaveLength(collisions)
      expect(held.every(server => server.listening)).toBe(true)
      if (collisions === 1) {
        expect(state).toMatchObject({ state: 'ready', origin: 'https://attempt2.cpolar.cn' })
        expect(controller.gateway()?.address().port).toBe(ports[1])
      } else {
        expect(state).toMatchObject({ state: 'error', errorCode: 'cpolar_port_unavailable' })
        expect(children[1]!.exitCode).not.toBeNull()
        expect(controller.gateway()).toBeUndefined()
      }
    } finally {
      await Promise.all(held.map(server => new Promise<void>(resolve => server.close(() => resolve()))))
    }
  })

  it.each(['exit', 'disable', 'dispose'] as const)(
    'releases a live loopback gateway on provider %s (#493)', async action => {
      let activeChild: FakeChild | undefined
      const { controller, journal, diagnostics } = await fixture(startLoopbackGateway, {
        onSpawn(child) {
          // A port collision replaces the provider. Each child must announce its own origin.
          activeChild = child
          queueMicrotask(() => child.writeOrigin('https://owned-fixture.r8.cpolar.cn'))
        },
      })
      const ready = await journal.waitFor(status => status.state === 'ready' || status.state === 'error' || status.state === 'unavailable')
      expect(ready, diagnostics().join('\n')).toMatchObject({ state: 'ready' })
      const child = activeChild
      if (child === undefined) throw new Error('Expected an active cpolar provider')
      expect(child.exitCode).toBeNull()
      const instance = controller.gateway()!
      const listener = captureGatewayListener(instance)
      expect(listener.port).toBe(instance.address().port)
      if (action === 'exit') {
        const failed = journal.waitFor(status => status.state === 'error')
        child.exitCode = 1
        child.emit('close', 1)
        expect((await failed).errorCode).toBe('cpolar_exited')
      } else if (action === 'disable') {
        await controller.setEnabled(false)
      } else {
        await controller.close()
      }
      expect(child.exitCode).not.toBeNull()
      expect(controller.gateway()).toBeUndefined()
      await assertListenerStopped(listener)
      await controller.close()
    },
  )

  it('rotates different origins in order on the same loopback port', async () => {
    const firstClose = deferred()
    const gateways: FakeGateway[] = []
    const createGateway = vi.fn(async (origin: string, port: number): Promise<MobileAccessGateway> => {
      const created = gateway(origin, port, gateways.length === 0 ? () => firstClose.promise : undefined)
      gateways.push(created)
      return created
    })
    const { child, controller, journal } = await fixture(createGateway)
    const firstOrigin = 'https://first.r8.cpolar.cn'
    const secondOrigin = 'https://second.r8.cpolar.cn'
    const thirdOrigin = 'https://third.r8.cpolar.cn'

    const firstReady = journal.waitFor(status => status.state === 'ready' && status.origin === firstOrigin)
    child.writeOrigin(firstOrigin)
    await firstReady
    expect(controller.gateway()).toBe(gateways[0])
    const listenerPort = createGateway.mock.calls[0]![1]
    expect(listenerPort).toBeGreaterThan(0)

    // A duplicate establishment line is informational, not a rotation.
    child.writeOrigin(firstOrigin)
    await controller.setEnabled(true)
    expect(createGateway).toHaveBeenCalledTimes(1)

    const secondConnecting = journal.waitFor(status => status.state === 'connecting' && status.origin === secondOrigin)
    child.writeOrigin(secondOrigin)
    await secondConnecting
    expect(controller.gateway()).toBeUndefined()
    expect(gateways[0]!.close).toHaveBeenCalledOnce()
    expect(createGateway).toHaveBeenCalledTimes(1)

    // A later provider update queues behind the in-progress close instead of
    // racing a second listener onto the same loopback port.
    const secondReady = journal.waitFor(status => status.state === 'ready' && status.origin === secondOrigin)
    const thirdReady = journal.waitFor(status => status.state === 'ready' && status.origin === thirdOrigin)
    child.writeOrigin(thirdOrigin)
    firstClose.resolve()
    await secondReady
    await thirdReady

    expect(createGateway.mock.calls).toEqual([
      [firstOrigin, listenerPort],
      [secondOrigin, listenerPort],
      [thirdOrigin, listenerPort],
    ])
    expect(gateways[1]!.close).toHaveBeenCalledOnce()
    expect(controller.gateway()).toBe(gateways[2])
    expect(controller.status()).toEqual({ enabled: true, state: 'ready', origin: thirdOrigin })
    expect(journal.values.filter(status => status.state === 'connecting').map(status => status.origin)).toEqual([
      firstOrigin,
      secondOrigin,
      thirdOrigin,
    ])
  })

  it('reports a stolen port on origin rotation and leaves the other listener alone (#493)', async () => {
    const other = createServer(socket => socket.destroy())
    try {
      const { child, controller, journal } = await fixture(async (origin, port) => {
        if (origin === 'https://second.r8.cpolar.cn') {
          await new Promise<void>((resolve, reject) => {
            other.once('error', reject)
            other.listen(port, '127.0.0.1', resolve)
          })
        }
        return startLoopbackGateway(origin, port)
      })
      child.writeOrigin('https://first.r8.cpolar.cn')
      await journal.waitFor(status => status.state === 'ready')
      child.writeOrigin('https://second.r8.cpolar.cn')
      const failed = await journal.waitFor(status => status.state === 'error')
      expect(failed.errorCode).toBe('cpolar_port_unavailable')
      expect(child.exitCode).not.toBeNull()
      expect(controller.gateway()).toBeUndefined()
      expect(other.listening).toBe(true)
    } finally {
      if (other.listening) await new Promise<void>(resolve => other.close(() => resolve()))
    }
  })

  it('stops the owned process when a rotated gateway cannot start', async () => {
    let created: FakeGateway | undefined
    const createGateway = vi.fn(async (origin: string, port: number): Promise<MobileAccessGateway> => {
      if (created !== undefined) throw new Error('replacement failed')
      created = gateway(origin, port)
      return created
    })
    const { child, controller, journal, diagnostics } = await fixture(createGateway)
    const ready = journal.waitFor(status => status.state === 'ready')
    child.writeOrigin('https://first.r8.cpolar.cn')
    await ready

    const failed = journal.waitFor(status => status.state === 'error')
    child.writeOrigin('https://second.r8.cpolar.cn')
    await failed
    // A rotation binds the same port the tunnel already forwards to, so the reason it
    // could not is as worth reporting as the first start.
    expect(diagnostics()).toHaveLength(1)
    expect(diagnostics()[0]).toContain('could not start')

    expect(created?.close).toHaveBeenCalledOnce()
    expect(child.exitCode).toBe(0)
    expect(controller.gateway()).toBeUndefined()
    expect(controller.status()).toEqual({ enabled: true, state: 'error', errorCode: 'gateway_start_failed' })
  })

  it('does not start a replacement after close begins during rotation', async () => {
    const firstClose = deferred()
    const gateways: FakeGateway[] = []
    const createGateway = vi.fn(async (origin: string, port: number): Promise<MobileAccessGateway> => {
      const created = gateway(origin, port, () => firstClose.promise)
      gateways.push(created)
      return created
    })
    const { child, controller, journal } = await fixture(createGateway)
    const ready = journal.waitFor(status => status.state === 'ready')
    child.writeOrigin('https://first.r8.cpolar.cn')
    await ready

    const connecting = journal.waitFor(status => status.state === 'connecting' && status.origin === 'https://second.r8.cpolar.cn')
    child.writeOrigin('https://second.r8.cpolar.cn')
    await connecting
    const closing = controller.close()
    firstClose.resolve()
    await closing

    expect(createGateway).toHaveBeenCalledOnce()
    expect(gateways[0]!.close).toHaveBeenCalledOnce()
    expect(child.exitCode).toBe(0)
    expect(controller.gateway()).toBeUndefined()
  })

  it('keeps enabled false on failed reconnect, retries close, and preserves the original failGeneration errorCode', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-cpolar-retry-'))
    temporaryDirectories.push(directory)
    const executable = join(directory, 'component', 'cpolar.exe')
    const configFile = join(directory, 'config', 'cpolar.yml')
    await Promise.all([mkdir(dirname(executable), { recursive: true }), mkdir(dirname(configFile), { recursive: true })])
    await Promise.all([writeFile(executable, 'fake-cpolar'), writeFile(configFile, 'fake-config')])
    const store = new MemoryControlStore()
    let kills = 0
    let child!: FakeChild
    const statuses: CpolarStatus[] = []
    let releaseClose!: () => void
    const closeGate = new Promise<void>(resolve => { releaseClose = resolve })
    const controller = new CpolarController({
      store,
      executable,
      configFile,
      createGateway: async (origin, port) => gateway(origin, port, () => closeGate),
      onStatus: status => { statuses.push(status) },
      spawnProcess: () => {
        child = new FakeChild()
        const originalKill = child.kill.bind(child)
        child.kill = (): boolean => {
          kills += 1
          return kills <= 4 ? true : originalKill()
        }
        return child as unknown as ChildProcessWithoutNullStreams
      },
    })
    await controller.initialize()
    try {
      await controller.setEnabled(true)
      await expect(controller.setEnabled(false)).rejects.toThrow('remote_process_stop_timeout')
      expect((await store.load()).enabled).toBe(false)

      // Failed reconnect must not persist enabled = true before stop() succeeds.
      await expect(controller.reconnect()).rejects.toThrow('remote_process_stop_timeout')
      expect((await store.load()).enabled).toBe(false)
      expect(child.exitCode).toBeNull()

      // First close() rejects while kill is still refused; retrying finishes cleanup.
      kills = 0
      releaseClose()
      await expect(controller.close()).rejects.toThrow('remote_process_stop_timeout')
      expect(child.exitCode).toBeNull()
      kills = Number.POSITIVE_INFINITY
      await expect(controller.close()).resolves.toBeUndefined()
      expect(child.exitCode).toBe(0)
    } finally {
      releaseClose()
      kills = Number.POSITIVE_INFINITY
      await controller.close()
    }

    // failGeneration must bump generation immediately so a second call cannot overwrite errorCode.
    const secondDirectory = await mkdtemp(join(tmpdir(), 'dsh-mobile-cpolar-fail-'))
    temporaryDirectories.push(secondDirectory)
    const secondExecutable = join(secondDirectory, 'component', 'cpolar.exe')
    const secondConfig = join(secondDirectory, 'config', 'cpolar.yml')
    await Promise.all([mkdir(dirname(secondExecutable), { recursive: true }), mkdir(dirname(secondConfig), { recursive: true })])
    await Promise.all([writeFile(secondExecutable, 'fake-cpolar'), writeFile(secondConfig, 'fake-config')])
    const secondStatuses: CpolarStatus[] = []
    let releaseSecondClose!: () => void
    const secondCloseGate = new Promise<void>(resolve => { releaseSecondClose = resolve })
    let secondChild!: FakeChild
    const secondController = new CpolarController({
      store: new MemoryControlStore(),
      executable: secondExecutable,
      configFile: secondConfig,
      createGateway: async (origin, port) => gateway(origin, port, () => secondCloseGate),
      onStatus: status => { secondStatuses.push(status) },
      spawnProcess: () => {
        secondChild = new FakeChild()
        return secondChild as unknown as ChildProcessWithoutNullStreams
      },
    })
    controllers.push(secondController)
    await secondController.initialize()
    secondChild.writeOrigin('https://fail-race.r8.cpolar.cn')
    await vi.waitFor(() => { expect(secondController.gateway()).toBeDefined() })
    const internals = secondController as unknown as {
      readonly generation: number
      failGeneration(generation: number, code: string): Promise<void>
    }
    const generation = internals.generation
    const firstFail = internals.failGeneration(generation, 'cpolar_invalid_origin')
    await internals.failGeneration(generation, 'cpolar_start_timeout')
    releaseSecondClose()
    await firstFail
    expect(secondStatuses.at(-1)).toEqual({ enabled: true, state: 'error', errorCode: 'cpolar_invalid_origin' })
  })
})
