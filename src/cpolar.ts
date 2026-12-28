import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { isAbsolute, resolve } from 'node:path'
import type { MobileAccessControlState, MobileAccessControlStore } from './control.js'
import type { MobileAccessGateway } from './gateway.js'
import { settleRemoteResources, terminateRemoteProcess, type RemoteProviderController } from './remote.js'

const MAX_LOG_BUFFER_BYTES = 64 * 1024
const START_TIMEOUT_MS = 45_000
const CPOLAR_HOST_SUFFIXES = Object.freeze(['.cpolar.cn', '.cpolar.io', '.cpolar.top', '.cpolar.com'])
// Bound the requested name, not the provider's reservation rules or HTTPS origin.
const CPOLAR_SUBDOMAIN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/u

/** Product-facing states for the optional cpolar remote transport. */
export type CpolarState = 'off' | 'unavailable' | 'starting' | 'connecting' | 'ready' | 'error'

/** Safe cpolar state returned only through the loopback DSH control route. */
export interface CpolarStatus {
  readonly enabled: boolean
  readonly state: CpolarState
  readonly origin?: string
  readonly errorCode?: string
}

/** Inputs for one cpolar process and its authenticated DSH gateway. */
export interface CpolarControllerOptions {
  readonly store: MobileAccessControlStore
  readonly executable: string
  readonly configFile: string
  /**
   * Reserved subdomain requested from the cpolar server (`-subdomain`).
   *
   * Omitted or blank values leave name allocation to cpolar. A reservation requires
   * a compatible account and region; only the provider-reported HTTPS origin is used.
   */
  readonly subdomain?: string
  /** Optional provider region; blank values leave routing to cpolar. */
  readonly region?: string
  readonly createGateway: (origin: string, listenPort: number) => Promise<MobileAccessGateway>
  /**
   * Receives a one-line operator diagnostic when a channel cannot start.
   *
   * The status keeps its short machine code; this carries the reason the panel
   * cannot show into `dsh-mobile.log`, which the diagnostic for that code points at.
   */
  readonly onDiagnostic?: (message: string) => void
  readonly onStatus?: (status: CpolarStatus) => void
  readonly spawnProcess?: (
    executable: string,
    args: readonly string[],
    environment: NodeJS.ProcessEnv,
  ) => ChildProcessWithoutNullStreams
}

interface PortReservation {
  readonly port: number
  readonly release: () => Promise<void>
}

function publicStatus(status: CpolarStatus): CpolarStatus {
  return Object.freeze({
    enabled: status.enabled,
    state: status.state,
    ...(status.origin === undefined ? {} : { origin: status.origin }),
    ...(status.errorCode === undefined ? {} : { errorCode: status.errorCode }),
  })
}

function isCpolarHost(hostname: string): boolean {
  return CPOLAR_HOST_SUFFIXES.some(suffix => hostname.endsWith(suffix))
}

/** Extract a validated public HTTPS origin from one cpolar log line. */
export function parseCpolarOrigin(line: string): string | undefined {
  if (!line.includes('Tunnel established at ')) return undefined
  const match = /Tunnel established at (https:\/\/[^"\s]+)/u.exec(line)
  if (match === null) return undefined
  let url: URL
  try { url = new URL(match[1]!) } catch { throw new Error('invalid_cpolar_origin') }
  if (url.protocol !== 'https:' || url.port !== '' || !isCpolarHost(url.hostname)
    || url.pathname !== '/' || url.search !== '' || url.hash !== ''
    || url.username !== '' || url.password !== '') throw new Error('invalid_cpolar_origin')
  return url.origin
}

function isLoopbackCollision(error: unknown, port: number): boolean {
  const bind = error as (NodeJS.ErrnoException & { address?: string; port?: number }) | null
  return bind?.code === 'EADDRINUSE' && bind.syscall === 'listen'
    && bind.address === '127.0.0.1' && bind.port === port
}

async function reserveLoopbackPort(): Promise<PortReservation> {
  const server: Server = createServer(socket => { socket.destroy() })
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolveListen()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('cpolar_port_reservation_failed')
  }
  let released = false
  return {
    port: address.port,
    release: async () => {
      if (released) return
      released = true
      await new Promise<void>(resolveClose => { server.close(() => resolveClose()) })
    },
  }
}

function spawnCpolarProcess(
  executable: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
): ChildProcessWithoutNullStreams {
  return spawn(executable, [...args], {
    env: environment,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
}

function withoutProxyEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const blocked = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'])
  return Object.fromEntries(Object.entries(environment).filter(([name]) => !blocked.has(name.toUpperCase())))
}

/** Owns an installed cpolar client and a provider-specific DSH remote gateway. */
export class CpolarController implements RemoteProviderController {
  private enabled = false
  private initialized = false
  private disposed = false
  private child: ChildProcessWithoutNullStreams | undefined
  private gatewayValue: MobileAccessGateway | undefined
  private reservation: PortReservation | undefined
  private canRetryHandoff = false
  private generation = 0
  private buffer = ''
  private latest: CpolarStatus = publicStatus({ enabled: false, state: 'off' })
  private queue: Promise<void> = Promise.resolve()
  private closeTask: Promise<void> | undefined
  private startupTimer: NodeJS.Timeout | undefined

  constructor(private readonly options: CpolarControllerOptions) {
    if (!isAbsolute(options.executable) || !isAbsolute(options.configFile)) {
      throw new Error('cpolar paths must be absolute')
    }
    const { subdomain: rawSubdomain, region: rawRegion, ...resources } = options
    const subdomain = rawSubdomain?.trim() || undefined
    const region = rawRegion?.trim() || undefined
    if (region !== undefined && !/^[a-z][a-z0-9_]{0,31}$/u.test(region)) {
      throw new Error('cpolar region is invalid')
    }
    if (subdomain !== undefined && !CPOLAR_SUBDOMAIN_PATTERN.test(subdomain)) {
      throw new Error('cpolar subdomain is invalid')
    }
    this.options = {
      ...resources,
      ...(subdomain === undefined ? {} : { subdomain }),
      ...(region === undefined ? {} : { region }),
    }
  }

  /** Restore the remembered cpolar switch independently from LAN and Funnel state. */
  async initialize(initialState?: MobileAccessControlState): Promise<void> {
    await this.enqueue(async () => {
      if (this.disposed) return
      const state = initialState ?? await this.options.store.load()
      if (this.disposed) return
      this.enabled = state.enabled
      this.initialized = true
      if (this.enabled) await this.start()
      else this.publish({ enabled: false, state: 'off' })
    })
  }

  /** Return the active cpolar-backed DSH gateway. */
  gateway(): MobileAccessGateway | undefined {
    return this.gatewayValue
  }

  /** Return state safe for the desktop control UI. */
  status(): CpolarStatus {
    return publicStatus(this.latest)
  }

  /** Enable or disable cpolar without changing LAN or Tailscale state. */
  async setEnabled(enabled: boolean): Promise<CpolarStatus> {
    if (!this.initialized || this.disposed) throw new Error('cpolar controller is unavailable')
    await this.enqueue(async () => {
      if (enabled) {
        if (this.enabled && this.child !== undefined) return
        // A previous stop may have timed out and retained the old process; never
        // overwrite that handle with a new spawn before it has terminated, and do
        // not persist the enabled switch until that cleanup has succeeded so a
        // failed retry stays retryable instead of short-circuiting on the next call.
        if (this.child !== undefined || this.gatewayValue !== undefined) await this.stop()
        await this.options.store.save({ version: 1, enabled: true })
        this.enabled = true
        await this.start()
        return
      }
      // A failed stop leaves `enabled` false with the child still retained, so a
      // repeated Disable must retry cleanup rather than short-circuit on the switch.
      if (!this.enabled && this.child === undefined && this.gatewayValue === undefined) return
      await this.options.store.save({ version: 1, enabled: false })
      this.enabled = false
      await this.stop()
      this.publish({ enabled: false, state: 'off' })
    })
    return this.status()
  }

  /** Restart cpolar while retaining its account configuration and DSH device store. */
  async reconnect(): Promise<CpolarStatus> {
    if (!this.initialized || this.disposed) throw new Error('cpolar controller is unavailable')
    await this.enqueue(async () => {
      await this.stop()
      if (!this.enabled) {
        await this.options.store.save({ version: 1, enabled: true })
        this.enabled = true
      }
      await this.start()
    })
    return this.status()
  }

  /** Disable cpolar without modifying the user's cpolar account or global tunnels. */
  async reset(): Promise<CpolarStatus> {
    if (!this.initialized || this.disposed) throw new Error('cpolar controller is unavailable')
    await this.enqueue(async () => {
      await this.options.store.save({ version: 1, enabled: false })
      this.enabled = false
      await this.stop()
      this.publish({ enabled: false, state: 'off' })
    })
    return this.status()
  }

  /** Stop owned resources without changing the remembered switch. */
  async close(): Promise<void> {
    if (this.closeTask !== undefined) return this.closeTask
    this.disposed = true
    this.generation += 1
    const close = this.queue.then(() => this.stop(), () => this.stop())
    this.closeTask = close
    try { await close } catch (error) {
      this.closeTask = undefined
      throw error
    }
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const task = this.queue.then(operation, operation)
    this.queue = task.then(() => undefined, () => undefined)
    return task
  }

  private publish(status: CpolarStatus): void {
    this.latest = publicStatus(status)
    try { this.options.onStatus?.(this.status()) } catch { /* UI observation cannot own runtime state. */ }
  }

  private async start(canRetryHandoff = true): Promise<void> {
    if (this.disposed) return
    if (this.child !== undefined || this.gatewayValue !== undefined) await this.stop()
    if (this.disposed) return
    const generation = ++this.generation
    this.canRetryHandoff = canRetryHandoff
    let executableEntry
    try { executableEntry = await lstat(this.options.executable) } catch {
      if (this.disposed || generation !== this.generation) return
      this.publish({ enabled: true, state: 'unavailable', errorCode: 'cpolar_component_missing' })
      return
    }
    if (this.disposed || generation !== this.generation) return
    if (!executableEntry.isFile() || executableEntry.isSymbolicLink()) {
      this.publish({ enabled: true, state: 'unavailable', errorCode: 'cpolar_component_invalid' })
      return
    }
    let configEntry
    try { configEntry = await lstat(this.options.configFile) } catch {
      if (this.disposed || generation !== this.generation) return
      this.publish({ enabled: true, state: 'unavailable', errorCode: 'cpolar_config_missing' })
      return
    }
    if (this.disposed || generation !== this.generation) return
    if (!configEntry.isFile() || configEntry.isSymbolicLink()) {
      this.publish({ enabled: true, state: 'unavailable', errorCode: 'cpolar_config_invalid' })
      return
    }

    let reservation: PortReservation
    try { reservation = await reserveLoopbackPort() } catch {
      if (this.disposed || generation !== this.generation) return
      this.publish({ enabled: true, state: 'error', errorCode: 'cpolar_port_unavailable' })
      return
    }
    if (this.disposed || generation !== this.generation) {
      await reservation.release()
      return
    }
    this.reservation = reservation
    this.buffer = ''
    this.publish({ enabled: true, state: 'starting' })
    const args = [
      'http',
      `-config=${resolve(this.options.configFile)}`,
      ...(this.options.subdomain === undefined ? [] : [`-subdomain=${this.options.subdomain}`]),
      ...(this.options.region === undefined ? [] : [`-region=${this.options.region}`]),
      // `false` is documented as "close" but this build parses it with SplitHostPort, fails,
      // swallows the error and falls through to a zero address — which listens on 0.0.0.0 and
      // [::]. An explicit loopback address is honoured and keeps the inspector off the LAN.
      '-inspect-addr=127.0.0.1:0',
      '-redirect-https=true',
      '-log=stdout',
      '-log-level=INFO',
      String(reservation.port),
    ]
    let child: ChildProcessWithoutNullStreams
    try {
      child = (this.options.spawnProcess ?? spawnCpolarProcess)(
        this.options.executable,
        args,
        withoutProxyEnvironment(process.env),
      )
    } catch {
      // `spawn` throws synchronously when the file exists but cannot be executed (on Windows that is
      // `UNKNOWN`, which is what a corrupted or intercepted binary produces). That happens before the `error`
      // listener below exists, so without this it escapes as an uncaught exception rather than a failed state.
      void this.enqueue(() => this.failGeneration(generation, 'cpolar_launch_failed'))
      return
    }
    this.child = child
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { this.consume(generation, String(chunk)) })
    child.stderr.on('data', chunk => { this.consume(generation, String(chunk)) })
    child.once('error', () => { void this.enqueue(() => this.failGeneration(generation, 'cpolar_launch_failed')) })
    child.once('close', code => {
      if (generation !== this.generation || this.child !== child) return
      this.child = undefined
      if (this.enabled) void this.enqueue(() => this.failGeneration(generation, code === 0 ? 'cpolar_stopped' : 'cpolar_exited'))
    })
    this.startupTimer = setTimeout(() => {
      void this.enqueue(() => this.failGeneration(generation, 'cpolar_start_timeout'))
    }, START_TIMEOUT_MS)
    this.startupTimer.unref()
  }

  private consume(generation: number, chunk: string): void {
    if (generation !== this.generation) return
    this.buffer += chunk
    if (Buffer.byteLength(this.buffer, 'utf8') > MAX_LOG_BUFFER_BYTES && !this.buffer.includes('\n')) {
      void this.enqueue(() => this.failGeneration(generation, 'cpolar_invalid_output'))
      return
    }
    while (true) {
      const newline = this.buffer.indexOf('\n')
      if (newline < 0) return
      const line = this.buffer.slice(0, newline).replace(/\r$/u, '')
      this.buffer = this.buffer.slice(newline + 1)
      let origin: string | undefined
      try { origin = parseCpolarOrigin(line) } catch {
        void this.enqueue(() => this.failGeneration(generation, 'cpolar_invalid_origin'))
        return
      }
      if (origin !== undefined) void this.enqueue(() => this.attachGateway(generation, origin))
    }
  }

  private async attachGateway(generation: number, origin: string): Promise<void> {
    if (generation !== this.generation || !this.enabled || this.disposed) return
    const current = this.gatewayValue
    if (current !== undefined) {
      if (current.address().origin === origin) return
      await this.rotateGateway(generation, origin, current)
      return
    }
    const reservation = this.reservation
    if (reservation === undefined) return
    this.publish({ enabled: true, state: 'connecting', origin })
    await reservation.release()
    if (this.reservation === reservation) this.reservation = undefined
    let gateway: MobileAccessGateway
    try {
      gateway = await this.options.createGateway(origin, reservation.port)
    } catch (error) {
      // cpolar already forwards to this port. If another listener won the
      // handoff, a new port requires a new child and a fresh announced origin.
      // Do this once, only for the exact initial bind, never on origin rotation.
      if (isLoopbackCollision(error, reservation.port)) {
        if (!this.canRetryHandoff || this.child === undefined || this.disposed) {
          await this.failGeneration(generation, 'cpolar_port_unavailable', error, reservation.port)
          return
        }
        this.reportStartFailure(error, reservation.port)
        try { await this.stop() } catch {
          this.publish({ enabled: true, state: 'error', errorCode: 'gateway_start_failed' })
          return
        }
        if (this.enabled && !this.disposed) await this.start(false)
        return
      }
      // An empty catch here reported only `gateway_start_failed`; a busy port was
      // invisible without instrumenting the build by hand.
      await this.failGeneration(generation, 'gateway_start_failed', error, reservation.port)
      return
    }
    if (generation !== this.generation || !this.enabled || this.disposed || this.child === undefined) {
      await gateway.close()
      return
    }
    this.gatewayValue = gateway
    if (this.startupTimer !== undefined) clearTimeout(this.startupTimer)
    this.startupTimer = undefined
    this.publish({ enabled: true, state: 'ready', origin })
  }

  /** Replace the gateway authority when cpolar rotates a temporary public origin. */
  private async rotateGateway(
    generation: number,
    origin: string,
    current: MobileAccessGateway,
  ): Promise<void> {
    const listenPort = current.address().port
    // A replacement must bind the same port cpolar already forwards to. Stop
    // exposing the closing instance before releasing that port.
    if (this.gatewayValue === current) this.gatewayValue = undefined
    this.publish({ enabled: true, state: 'connecting', origin })
    try {
      await current.close()
    } catch {
      await this.failGeneration(generation, 'gateway_start_failed')
      return
    }
    if (generation !== this.generation || !this.enabled || this.disposed || this.child === undefined) return

    let replacement: MobileAccessGateway
    try {
      replacement = await this.options.createGateway(origin, listenPort)
    } catch (error) {
      const code = isLoopbackCollision(error, listenPort) ? 'cpolar_port_unavailable' : 'gateway_start_failed'
      await this.failGeneration(generation, code, error, listenPort)
      return
    }
    if (generation !== this.generation || !this.enabled || this.disposed || this.child === undefined) {
      await replacement.close()
      return
    }
    this.gatewayValue = replacement
    this.publish({ enabled: true, state: 'ready', origin })
  }

  private async failGeneration(
    generation: number,
    code: string,
    cause?: unknown,
    listenPort?: number,
  ): Promise<void> {
    if (generation !== this.generation) return
    this.generation += 1
    // Report before cleanup: the cause is already known, and cleanup can reject — a
    // provider that ignores SIGTERM, a gateway that will not close — which would take
    // the diagnostic down with the state, exactly when the log matters most.
    if (cause !== undefined) this.reportStartFailure(cause, listenPort)
    try {
      await this.stopProcessAndGateway()
    } finally {
      if (this.enabled && !this.disposed) this.publish({ enabled: true, state: 'error', errorCode: code })
    }
  }

  /**
   * Name what stopped the gateway, without naming this computer's address.
   *
   * Keep the detailed bind error in the log even if a second handoff succeeds.
   */
  private reportStartFailure(cause: unknown, listenPort?: number): void {
    const code = (cause as NodeJS.ErrnoException | null)?.code
    const parts = [
      code === undefined || code === null ? undefined : String(code),
      listenPort === undefined ? undefined : `port ${String(listenPort)}`,
    ].filter((part): part is string => part !== undefined)
    try {
      this.options.onDiagnostic?.(
        `the cpolar gateway could not start${parts.length === 0 ? '' : ` (${parts.join(', ')})`}`
        + (code === 'EADDRINUSE' ? '; another process holds that port' : '; check the gateway configuration'),
      )
    } catch { /* A diagnostic cannot own the state it describes. */ }
  }

  private async stop(): Promise<void> {
    ++this.generation
    await this.stopProcessAndGateway()
  }

  private async stopProcessAndGateway(): Promise<void> {
    if (this.startupTimer !== undefined) clearTimeout(this.startupTimer)
    this.startupTimer = undefined
    const reservation = this.reservation
    this.reservation = undefined
    const child = this.child
    const gateway = this.gatewayValue
    this.gatewayValue = undefined
    await settleRemoteResources([
      () => reservation?.release(),
      async () => {
        if (child !== undefined && child.exitCode === null) await terminateRemoteProcess(child)
        if (this.child === child) this.child = undefined
      },
      () => gateway?.close(),
    ], 'cpolar resource cleanup failed')
  }
}
