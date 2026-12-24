/** iroh remote transport as a first-class remote provider.
 *
 * The sidecar is distributed by this plugin itself: an explicit install
 * downloads a pinned release into the plugin private directory (an installed
 * companion copy is reused without downloading during the transition). The
 * controller owns exactly one sidecar child process plus one dedicated
 * loopback gateway, and status flows through the same coordinator, control
 * routes and task-event fan-out as every other remote provider. Enabling the
 * channel never downloads anything; only the install button may fetch bytes.
 * `ready` therefore means the sidecar is connected and the gateway serves
 * its loopback socket.
 */
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdir, readFile } from 'node:fs/promises'
import { restrictPrivateDirectory } from './private-file.js'
import type { MobileAccessControlState, MobileAccessControlStore } from './control.js'
import type { MobileAccessGateway } from './gateway.js'
import type { IrohComponentManager } from './iroh-component.js'
import { decodeIrohEvent, encodeIrohCommand, validateIrohProxyTarget, type IrohSidecarEvent } from './iroh-sidecar.js'
import { DEFAULT_IROH_LOCAL_PORT, irohOrigin } from './iroh-origin.js'
import { encodePairingDescriptor, MAX_PAIRING_LIFETIME_MS, type IrohPairingDescriptor } from './iroh-pairing.js'
import { irohSidecarReportsRelayRecovery, irohSidecarSupportsRelay, parseIrohRelaySettings, type IrohRelayMode, type IrohRelaySettings } from './iroh-relay-config.js'
import { settleRemoteResources, terminateRemoteProcess, type RemoteProviderController, type RemoteProviderStatus } from './remote.js'

const READY_TIMEOUT_MS = 45_000
const IDENTITY_TIMEOUT_MS = 15_000
const IDENTITY_METADATA_MAX_BYTES = 8192
const IDENTITY_DIAGNOSTIC_MAX_BYTES = 4096
const PAIRING_TIMEOUT_MS = 15_000
const MAX_LINE_BYTES = 16 * 1024
/** Gateway pairing windows default to five minutes; the descriptor caps at ten. */
const MAX_PAIRING_WINDOW_MS = 300_000
const MIN_PAIRING_WINDOW_MS = 10_000

/** Safe classified failure from the short-lived endpoint identity probe. */
export class IrohIdentityProbeError extends Error {
  constructor(readonly code: string, readonly diagnostic?: string) {
    super(code)
    this.name = 'IrohIdentityProbeError'
  }
}

/** Product-facing states for the iroh transport. */
export type IrohState = 'off' | 'unavailable' | 'starting' | 'connecting' | 'ready' | 'error'

export interface IrohPathStatus {
  readonly kind: 'direct' | 'relay'
  readonly remote: string
}

/** Safe iroh state returned only through the loopback DSH control route. */
export interface IrohStatus extends RemoteProviderStatus {
  readonly state: IrohState
  /** Relay mode/URLs the current sidecar was launched with. */
  readonly relay?: { readonly mode: IrohRelayMode; readonly urls: readonly string[] }
  /** Last path reported by the sidecar for a connected peer. */
  readonly path?: IrohPathStatus
  /** Why the configured relays were reported unreachable; the channel still works. */
  readonly relayDiagnostic?: string
}

/** Inputs for one iroh sidecar process and dedicated DSH gateway. */
export interface IrohControllerOptions {
  readonly store: MobileAccessControlStore
  readonly component: IrohComponentManager
  /** Private directory owning the sidecar `--data-dir`. */
  readonly dataDirectory: string
  readonly createGateway: (endpointId: string) => Promise<MobileAccessGateway>
  /** Read the pairing CA DER plus the fingerprint the gateway advertises. */
  readonly resolvePairingCa?: () => Promise<{ der: Buffer; fingerprint: string }>
  readonly onStatus?: (status: IrohStatus) => void
  readonly launchSidecar?: (executable: string, args: readonly string[]) => ChildProcessWithoutNullStreams
  readonly resolveIdentity?: (executable: string, dataDir: string) => Promise<string>
  readonly onFailure?: (failure: { readonly errorCode: string; readonly diagnostic?: string }) => void
  readonly readyTimeoutMs?: number
  readonly pairingTimeoutMs?: number
  /** Current relay choice; re-read on every start/reconnect. */
  readonly relaySettings?: () => IrohRelaySettings
}

/** Short-lived pairing material minted for one QR code. */
export interface IrohPairingResult {
  readonly descriptor: IrohPairingDescriptor
  /** Canonical JSON payload rendered into the QR code. */
  readonly encoded: string
  /** Six-digit sidecar code for manual confirmation. */
  readonly code: string
  readonly expiresAt: number
}

function publicStatus(status: IrohStatus): IrohStatus {
  return Object.freeze({ ...status })
}

function diagnosticText(value: Buffer, dataDir: string): string | undefined {
  const text = value.toString('utf8').replaceAll(dataDir, '<data-dir>').trim().replace(/\s+/gu, ' ')
  return text === '' ? undefined : text.slice(0, IDENTITY_DIAGNOSTIC_MAX_BYTES)
}

/** The wrapper `tls-prepare` prints when it discards the underlying native cause. */
const HOST_TLS_PREPARATION_FAILURE = 'Error: host TLS preparation failed'

/**
 * Whether the wrapper is the only explanation stderr carries.
 *
 * Compare lines, never the whole buffer: the probe collapses whitespace for
 * reporting, and a preceding warning or a CRLF terminator must not hide the
 * fact that no cause chain was printed. A `Caused by:` section means the
 * native explanation already reached us, so the extra host run cannot add
 * anything the caller does not already have.
 */
function isBareHostTlsPreparationFailure(value: Buffer, dataDir: string): boolean {
  const lines = value.toString('utf8').replaceAll(dataDir, '<data-dir>')
    .split(/\r?\n/gu)
    .map(line => line.trim())
    .filter(line => line !== '')
  return lines.includes(HOST_TLS_PREPARATION_FAILURE)
    && !lines.some(line => /^Caused by:/u.test(line))
}

/**
 * Ask the host entry point for the cause chain when `tls-prepare` reports only
 * its top-level wrapper. The command is local-only and bounded; it never
 * downloads a component or enables relay/discovery.
 */
async function hostIdentityDiagnostic(
  executable: string,
  dataDir: string,
  launch: ((executable: string, args: readonly string[]) => ChildProcessWithoutNullStreams) | undefined,
  onSpawn: ((child: ChildProcess) => void) | undefined,
): Promise<string | undefined> {
  const args = ['--lang', 'en', 'host', '--data-dir', dataDir, '--local-only']
  const child = launch === undefined
    ? spawn(executable, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    : launch(executable, args)
  onSpawn?.(child)
  let stderrOutput = Buffer.alloc(0)
  let settled = false
  let deadline: ReturnType<typeof setTimeout> | undefined
  return await new Promise<string | undefined>((resolve) => {
    const finish = (value: string | undefined): void => {
      if (settled) return
      settled = true
      if (deadline !== undefined) clearTimeout(deadline)
      resolve(value)
    }
    deadline = setTimeout(() => {
      void terminateRemoteProcess(child).then(
        () => { finish(diagnosticText(stderrOutput, dataDir)) },
        () => { finish(diagnosticText(stderrOutput, dataDir)) },
      )
    }, 5_000)
    deadline.unref?.()
    child.stderr?.on('data', (chunk: Buffer) => {
      const remaining = IDENTITY_DIAGNOSTIC_MAX_BYTES - stderrOutput.length
      if (remaining > 0) stderrOutput = Buffer.concat([stderrOutput, chunk.subarray(0, remaining)])
    })
    child.once('error', () => { finish(diagnosticText(stderrOutput, dataDir)) })
    child.once('close', () => { finish(diagnosticText(stderrOutput, dataDir)) })
    // The host waits on stdin after a successful startup. Closing it makes a
    // successful diagnostic finite instead of leaving an idle local endpoint.
    child.stdin?.end()
  })
}

/**
 * Prepare the sidecar's private identity/TLS state and resolve its endpoint.
 *
 * Failed termination is reported separately; the controller retains the child
 * until close so shutdown/reconnect can retry cleanup before starting a successor.
 * @param executable - verified sidecar path.
 * @param dataDir - private directory owning the endpoint identity.
 * @param options - child ownership callback and optional launcher/deadline overrides.
 * @returns the validated endpoint identity after the probe closes.
 */
export async function defaultResolveIdentity(executable: string, dataDir: string, options: {
  readonly launch?: (executable: string, args: readonly string[]) => ChildProcessWithoutNullStreams
  readonly timeoutMs?: number
  readonly onSpawn?: (child: ChildProcess) => void
} = {}): Promise<string> {
  const args = ['--lang', 'en', 'tls-prepare', '--data-dir', dataDir]
  const child = options.launch === undefined
    ? spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    : options.launch(executable, args)
  options.onSpawn?.(child)
  let output = Buffer.alloc(0)
  let stderrOutput = Buffer.alloc(0)
  let settled = false
  const diagnostic = (): string | undefined => {
    const text = stderrOutput.toString('utf8').replaceAll(dataDir, '<data-dir>').trim().replace(/\s+/gu, ' ')
    return text === '' ? undefined : text.slice(0, IDENTITY_DIAGNOSTIC_MAX_BYTES)
  }
  const result = await new Promise<string>((resolve, reject) => {
    const fail = (code: string): void => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      void terminateRemoteProcess(child).then(
        () => { reject(new IrohIdentityProbeError(code, diagnostic())) },
        () => {
          reject(new AggregateError([
            new IrohIdentityProbeError(code, diagnostic()),
            new Error('iroh_probe_stop_failed'),
          ], 'iroh_identity_cleanup_failed'))
        },
      )
    }
    const deadline = setTimeout(() => { fail('iroh_identity_timeout') }, options.timeoutMs ?? IDENTITY_TIMEOUT_MS)
    deadline.unref?.()
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return
      if (output.length + chunk.length > IDENTITY_METADATA_MAX_BYTES) { fail('iroh_identity_output_too_large'); return }
      output = Buffer.concat([output, chunk])
    })
    // The successful probe writes metadata to stdout. On failure, stderr is
    // the only source of the underlying native error, so retain a bounded copy
    // while continuing to drain the pipe.
    child.stderr?.on('data', (chunk: Buffer) => {
      const remaining = IDENTITY_DIAGNOSTIC_MAX_BYTES - stderrOutput.length
      if (remaining > 0) stderrOutput = Buffer.concat([stderrOutput, chunk.subarray(0, remaining)])
    })
    child.once('error', () => {
      fail('iroh_identity_failed')
    })
    child.once('close', code => {
      clearTimeout(deadline)
      if (settled) return
      settled = true
      const probeDiagnostic = diagnostic()
      if (code !== 0 && probeDiagnostic !== undefined
        && isBareHostTlsPreparationFailure(stderrOutput, dataDir)) {
        void hostIdentityDiagnostic(executable, dataDir, options.launch, options.onSpawn).then(
          detail => {
            const resolvedDiagnostic = detail ?? probeDiagnostic
            const insecure = /private (?:Windows )?data directory is not secure|private path ACL grants/iu.test(resolvedDiagnostic)
            reject(new IrohIdentityProbeError(
              insecure ? 'iroh_data_directory_insecure' : 'iroh_identity_invalid',
              resolvedDiagnostic,
            ))
          },
          () => { reject(new IrohIdentityProbeError('iroh_identity_invalid', probeDiagnostic)) },
        )
        return
      }
      if (code !== 0 && probeDiagnostic !== undefined
        && /private (?:Windows )?data directory is not secure|private path ACL grants/iu.test(probeDiagnostic)) {
        reject(new IrohIdentityProbeError('iroh_data_directory_insecure', probeDiagnostic))
        return
      }
      let metadata: unknown
      try { metadata = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(output)) } catch {
        reject(new IrohIdentityProbeError('iroh_identity_invalid', probeDiagnostic))
        return
      }
      if (code !== 0 || typeof metadata !== 'object' || metadata === null
        || !('version' in metadata) || metadata.version !== 1
        || !('endpointId' in metadata) || typeof metadata.endpointId !== 'string'
        || !/^[0-9a-f]{64}$/u.test(metadata.endpointId)) reject(new IrohIdentityProbeError('iroh_identity_invalid', probeDiagnostic))
      else resolve(metadata.endpointId)
    })
  })
  return result
}

export class IrohController implements RemoteProviderController {
  private enabled = false
  private initialized = false
  private disposed = false
  private generation = 0
  private queue: Promise<void> = Promise.resolve()
  private latest: IrohStatus = publicStatus({ enabled: false, state: 'off' })
  private gatewayValue: MobileAccessGateway | undefined
  private child: ChildProcessWithoutNullStreams | undefined
  private identityChild: ChildProcess | undefined
  private closeTask: Promise<void> | undefined
  private endpointId: string | undefined
  private activeRelay: IrohRelaySettings = Object.freeze({ mode: 'default', urls: Object.freeze([]) })
  /** One entry per connected peer; the panel shows the most recent path. */
  private readonly pathByPeer = new Map<string, IrohPathStatus>()

  constructor(private readonly options: IrohControllerOptions) {
    if (typeof options.dataDirectory !== 'string' || options.dataDirectory === '') throw new Error('iroh data directory invalid')
    if (typeof options.createGateway !== 'function') throw new Error('iroh gateway factory invalid')
  }

  async initialize(initialState?: MobileAccessControlState): Promise<void> {
    await this.enqueue(async () => {
      const state = initialState ?? await this.options.store.load()
      if (this.disposed) return
      this.enabled = state.enabled
      this.initialized = true
      if (this.enabled) await this.start()
      else this.publish({ enabled: false, state: 'off' })
    })
  }

  /** Return the active iroh-backed DSH gateway. */
  gateway(): MobileAccessGateway | undefined {
    return this.gatewayValue
  }

  /** Return state safe for the desktop control UI. */
  status(): IrohStatus {
    return this.latest
  }

  async setEnabled(enabled: boolean): Promise<IrohStatus> {
    if (!this.initialized || this.disposed) throw new Error('iroh controller is unavailable')
    await this.enqueue(async () => {
      if (this.enabled === enabled && (enabled
        ? this.latest.state === 'ready'
        : this.child === undefined && this.identityChild === undefined && this.gatewayValue === undefined)) return
      await this.options.store.save({ version: 1, enabled })
      this.enabled = enabled
      if (!enabled) await this.stop()
      if (enabled) await this.start()
      else this.publish({ enabled: false, state: 'off' })
    })
    return this.status()
  }

  /** Restart iroh while retaining its sidecar identity and devices. */
  async reconnect(): Promise<IrohStatus> {
    if (!this.initialized || this.disposed) throw new Error('iroh controller is unavailable')
    await this.enqueue(async () => {
      if (!this.enabled) {
        await this.options.store.save({ version: 1, enabled: true })
        this.enabled = true
      }
      await this.stop()
      await this.start()
    })
    return this.status()
  }

  /** Disable iroh without deleting its sidecar identity or companion files. */
  async reset(): Promise<IrohStatus> {
    if (!this.initialized || this.disposed) throw new Error('iroh controller is unavailable')
    await this.enqueue(async () => {
      await this.options.store.save({ version: 1, enabled: false })
      this.enabled = false
      await this.stop()
      this.publish({ enabled: false, state: 'off' })
    })
    return this.status()
  }

  /**
   * Mint one short-lived pairing descriptor for a QR code.
   *
   * Requires a live channel: the sidecar issues its six-digit code while the
   * gateway opens a one-time pairing window, and the descriptor binds both to
   * the pinned CA. Opening again replaces both windows without returning the
   * replaced secrets. The Phase 2 phone redeems the gateway token through the
   * ordinary pair endpoint over the iroh transport.
   */
  async beginPairing(): Promise<IrohPairingResult> {
    if (!this.initialized || this.disposed) throw new Error('iroh controller is unavailable')
    return this.enqueue(async () => {
      const generation = this.generation
      const child = this.child
      const gateway = this.gatewayValue
      const endpointId = this.endpointId
      if (!this.enabled || child === undefined || gateway === undefined || endpointId === undefined) {
        throw new Error('iroh_not_ready')
      }
      // The sidecar emits one pairing window on its own at startup when no
      // devices are paired yet, and every completed pairing leaves its own
      // terminal events behind. Drain anything already buffered so the code
      // below always redeems a window this call minted; otherwise the panel
      // would render a stale code the sidecar has already replaced.
      let buffered: unknown
      do { buffered = child.stdout.read() } while (buffered !== null)
      try {
        child.stdin.write(encodeIrohCommand({ version: 1, type: 'pairing-begin' }))
      } catch {
        throw new Error('iroh_not_ready')
      }
      const pairing = await this.waitForPairingCode(child, this.options.pairingTimeoutMs ?? PAIRING_TIMEOUT_MS)
      if (pairing === 'exited') {
        // Every exit and stream listener attached by waitForPairingCode is
        // already wired to onFailure in start(), so leaving this.generation
        // unchanged lets the queued lifetime handler clean up asynchronously
        // without holding the shared provider coordinator queue during teardown.
        throw new Error('iroh_not_ready')
      }
      if (generation !== this.generation || !this.enabled || this.child !== child || this.gatewayValue !== gateway) {
        throw new Error('iroh_not_ready')
      }
      if (pairing === undefined) throw new Error('iroh_pairing_failed')
      const ttlMs = Math.min(Math.max(pairing.expiresInSec * 1000, MIN_PAIRING_WINDOW_MS), MAX_PAIRING_WINDOW_MS)
      const opened = await gateway.access.openPairing(ttlMs).catch((error: unknown) => {
        throw new Error('iroh_pairing_failed', { cause: error })
      })
      const expiresAt = Math.min(Date.now() + pairing.expiresInSec * 1000, opened.expiresAt)
      if (expiresAt - Date.now() > MAX_PAIRING_LIFETIME_MS) throw new Error('iroh_pairing_failed')
      const resolvePairingCa = this.options.resolvePairingCa
      if (resolvePairingCa === undefined) throw new Error('iroh_pairing_failed')
      const ca = await resolvePairingCa().catch((error: unknown) => {
        throw new Error('iroh_pairing_failed', { cause: error })
      })
      const descriptor = {
        version: 1 as const,
        type: 'dsh-mobile-iroh-pairing' as const,
        endpointId,
        origin: irohOrigin(endpointId, DEFAULT_IROH_LOCAL_PORT),
        localPort: DEFAULT_IROH_LOCAL_PORT,
        irohCode: pairing.code,
        gatewayToken: opened.token,
        caCertificate: ca.der.toString('base64'),
        instanceId: ca.fingerprint,
        expiresAt,
        ...(this.activeRelay.urls.length === 0 ? {} : { relay: [...this.activeRelay.urls] }),
      }
      const encoded = encodePairingDescriptor(descriptor)
      return { descriptor: JSON.parse(encoded) as IrohPairingDescriptor, encoded, code: pairing.code, expiresAt }
    })
  }

  /** Stop all iroh resources without changing the remembered switch. */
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

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = (): Promise<T> => this.disposed
      ? Promise.reject(new Error('iroh controller is unavailable'))
      : operation()
    const task = this.queue.then(run, run)
    this.queue = task.then(() => undefined, () => undefined)
    return task
  }

  private publish(status: IrohStatus): void {
    const base: Record<string, unknown> = { ...status }
    delete base.path
    if (status.state !== 'off') base.relay = Object.freeze({ mode: this.activeRelay.mode, urls: this.activeRelay.urls })
    const latestPath = this.latestPath()
    if (latestPath !== undefined) base.path = latestPath
    this.latest = publicStatus(base as unknown as IrohStatus)
    try { this.options.onStatus?.(this.status()) } catch { /* UI observation cannot own runtime state. */ }
  }

  /** The installed sidecar version, or an empty string when it is unknown. */
  private sidecarVersion(): string {
    try {
      return this.options.component.status().version
    } catch {
      return ''
    }
  }

  /** The path of the peer that reported most recently, if any. */
  private latestPath(): IrohPathStatus | undefined {
    let latest: IrohPathStatus | undefined
    for (const path of this.pathByPeer.values()) latest = path
    return latest
  }

  /**
   * Report a cleanup failure that the failure path already handled.
   *
   * The failure path advances the generation before it cleans up, so a
   * queued lifetime handler sees a stale generation and skips its own
   * report. A caller that owns the cleanup must surface the cleanup
   * failure itself, or the state keeps claiming a plain exit while the
   * child and gateway stay alive.
   */
  private reportCleanupFailure(generation: number, origin?: string): void {
    if (this.disposed || this.generation !== generation + 1) return
    this.publish({ enabled: this.enabled, state: 'error', ...(origin === undefined ? {} : { origin }), errorCode: 'iroh_cleanup_failed' })
  }

  private async failGeneration(generation: number, errorCode: string, origin?: string, diagnostic?: string): Promise<void> {
    if (generation !== this.generation) return
    this.generation += 1
    try {
      this.options.onFailure?.({ errorCode, ...(diagnostic === undefined ? {} : { diagnostic }) })
    } catch { /* Logging cannot own runtime state. */ }
    this.publish({ enabled: this.enabled, state: 'error', ...(origin === undefined ? {} : { origin }), errorCode })
    await this.stopResources()
  }

  private async stop(): Promise<void> {
    this.generation += 1
    await this.stopResources()
  }

  private async stopResources(): Promise<void> {
    const child = this.child
    const identityChild = this.identityChild
    const gateway = this.gatewayValue
    this.endpointId = undefined
    this.pathByPeer.clear()
    await settleRemoteResources([
      async () => {
        if (child === undefined) return
        try { child.stdin.write(encodeIrohCommand({ version: 1, type: 'shutdown' })) } catch { /* fall through to terminate */ }
        await terminateRemoteProcess(child)
        if (this.child === child) this.child = undefined
      },
      async () => {
        if (identityChild === undefined) return
        await terminateRemoteProcess(identityChild)
        if (this.identityChild === identityChild) this.identityChild = undefined
      },
      async () => {
        await gateway?.close()
        if (this.gatewayValue === gateway) this.gatewayValue = undefined
      },
    ], 'iroh resource cleanup failed')
  }

  private async start(): Promise<void> {
    await this.stopResources()
    if (this.disposed || !this.enabled) return
    const generation = ++this.generation
    let executable: string | undefined
    try {
      // Starting must never download: only the explicit install button may
      // fetch the pinned sidecar.
      const available = await this.options.component.ensureAvailable()
      executable = this.options.component.executable ?? available.storagePath
    } catch {
      this.publish({ enabled: true, state: 'unavailable', errorCode: 'iroh_companion_missing' })
      return
    }
    if (generation !== this.generation || !this.enabled) return
    if (executable === undefined) {
      this.publish({ enabled: true, state: 'unavailable', errorCode: 'iroh_companion_missing' })
      return
    }
    await mkdir(this.options.dataDirectory, { recursive: true, mode: 0o700 }).catch(() => { throw new Error('iroh_data_directory_invalid') })
    // The sidecar verifies the data directory and every ancestor before it
    // trusts any identity material: lock our own leaf up front so an
    // inherited group grant cannot fail the launch opaquely later.
    // Ancestors outside the plugin state stay untouched.
    await restrictPrivateDirectory(this.options.dataDirectory).catch(() => { throw new Error('iroh_data_directory_invalid') })
    if (generation !== this.generation || !this.enabled) return
    let endpointId: string
    try {
      endpointId = this.options.resolveIdentity === undefined
        ? await defaultResolveIdentity(executable, this.options.dataDirectory, { onSpawn: child => {
          this.identityChild = child
          child.once('close', () => { if (this.identityChild === child) this.identityChild = undefined })
        } })
        : await this.options.resolveIdentity(executable, this.options.dataDirectory)
    } catch (error) {
      const code = error instanceof AggregateError ? 'iroh_identity_cleanup_failed'
        : error instanceof IrohIdentityProbeError ? error.code
        : 'iroh_identity_failed'
      const diagnostic = error instanceof IrohIdentityProbeError ? error.diagnostic
        : error instanceof AggregateError && error.errors[0] instanceof IrohIdentityProbeError ? error.errors[0].diagnostic
        : undefined
      await this.failGeneration(generation, code, undefined, diagnostic)
      return
    }
    if (generation !== this.generation || !this.enabled) return
    let relaySettings: IrohRelaySettings
    try {
      relaySettings = parseIrohRelaySettings(this.options.relaySettings?.() ?? undefined)
    } catch {
      await this.failGeneration(generation, 'iroh_relay_invalid')
      return
    }
    this.activeRelay = relaySettings
    this.pathByPeer.clear()
    // A relay choice needs a sidecar that understands --relay-url; the pinned
    // release cannot be asked for a relay it does not know.
    if (relaySettings.urls.length > 0 && !irohSidecarSupportsRelay(this.sidecarVersion())) {
      await this.failGeneration(generation, 'iroh_relay_sidecar_required')
      return
    }
    // The recovery event is opt-in: a plugin that predates it rejects an
    // unknown event type while it waits for the pairing code, so only a
    // sidecar that can report it is asked for it.
    const relayRecovery = relaySettings.urls.length > 0
      && irohSidecarReportsRelayRecovery(this.sidecarVersion())
    const origin = irohOrigin(endpointId)
    this.publish({ enabled: true, state: 'starting', origin })
    let gateway: MobileAccessGateway
    try {
      gateway = await this.options.createGateway(endpointId)
    } catch {
      await this.failGeneration(generation, 'gateway_start_failed', origin)
      return
    }
    if (generation !== this.generation || !this.enabled) {
      await gateway.close()
      return
    }
    this.gatewayValue = gateway
    let proxyTarget: string
    try {
      proxyTarget = validateIrohProxyTarget(`http://127.0.0.1:${gateway.address().port}/`)
    } catch {
      await this.failGeneration(generation, 'gateway_start_failed', origin)
      return
    }
    if (generation !== this.generation || !this.enabled) return
    let child: ChildProcessWithoutNullStreams
    try {
      const launcher = this.options.launchSidecar
        ?? ((file, args) => {
          // The relay list is configuration, not ambient state: an inherited
          // DSH_IROH_RELAY_URL must not silently choose a relay for the user.
          const environment = { ...process.env }
          delete environment.DSH_IROH_RELAY_URL
          return spawn(file, [...args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: environment })
        })
      child = launcher(executable, [
        '--lang', 'en', 'host', '--data-dir', this.options.dataDirectory,
        '--proxy-target', `127.0.0.1:${gateway.address().port}`,
        ...relaySettings.urls.flatMap(url => ['--relay-url', url]),
        ...(relayRecovery ? ['--relay-recovery'] : []),
      ])
    } catch {
      await this.failGeneration(generation, 'iroh_launch_failed', origin)
      return
    }
    this.child = child
    this.observeChildEvents(child, generation)
    // An unexpected exit must surface instead of stranding a stale ready
    // state: every path below re-checks the generation, so orderly stops
    // (which advance it first) stay silent.
    const onFailure = (): void => {
      if (this.disposed || generation !== this.generation) return
      void this.enqueue(() => this.failGeneration(generation, 'iroh_exited', origin)).catch(() => {
        this.reportCleanupFailure(generation, origin)
      })
    }
    child.once('error', onFailure)
    child.once('close', onFailure)
    child.stdin.on('error', onFailure)
    // The sidecar keeps writing protocol events and diagnostics for hours after
    // the startup and pairing waits detach their parsers. Keep both pipes
    // drained for the child's lifetime so a full pipe cannot stall it, and
    // route stream failures through the same lifetime failure path.
    child.stdout.resume()
    child.stderr.resume()
    child.stdout.on('error', onFailure)
    child.stderr.on('error', onFailure)
    this.publish({ enabled: true, state: 'connecting', origin })
    try {
      const ready = await this.waitForReady(child, endpointId, this.options.readyTimeoutMs ?? READY_TIMEOUT_MS)
      if (generation !== this.generation || !this.enabled) return
      if (ready === 'exited') {
        // The failure path advances the generation before it cleans up, so the
        // queued lifetime handler skips this cleanup failure. The caller that
        // owns the cleanup reports it instead of losing the state.
        await this.failGeneration(generation, 'iroh_exited', origin).catch(() => {
          this.reportCleanupFailure(generation, origin)
        })
        return
      }
      if (ready !== 'ready') {
        await this.failGeneration(
          generation,
          ready === 'relay_unreachable' ? 'iroh_relay_unreachable'
            : ready === 'relay_invalid' ? 'iroh_relay_invalid'
            : 'iroh_start_timeout',
          origin,
        )
        return
      }
      this.endpointId = endpointId
      this.publish({ enabled: true, state: 'ready', origin })
    } catch {
      await this.failGeneration(generation, 'iroh_start_failed', origin)
    }
  }

  /** Track peer-path events for the whole sidecar lifetime without consuming the stream. */
  private observeChildEvents(child: ChildProcessWithoutNullStreams, generation: number): void {
    let pending = Buffer.alloc(0)
    const onData = (chunk: Buffer | string): void => {
      if (generation !== this.generation) return
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (pending.length + buffer.length > 64 * MAX_LINE_BYTES) {
        pending = Buffer.alloc(0)
        return
      }
      pending = Buffer.concat([pending, buffer])
      let index = pending.indexOf(0x0a)
      while (index !== -1) {
        const line = pending.subarray(0, index).toString('utf8')
        pending = pending.subarray(index + 1)
        let event: IrohSidecarEvent
        try { event = decodeIrohEvent(line) } catch { index = pending.indexOf(0x0a); continue }
        if (event.type === 'peer-path') {
          this.pathByPeer.set(event.peer, Object.freeze({ kind: event.kind, remote: event.remote }))
          if (this.latest.state === 'ready') this.publish({ ...this.latest })
        } else if (event.type === 'peer-disconnected') {
          this.pathByPeer.delete(event.peer)
          if (this.latest.state === 'ready') this.publish({ ...this.latest })
        } else if (event.type === 'relay-recovered') {
          // The configured relays answer again: the degradation hint no longer
          // describes the channel, so clear it. A real channel failure and
          // every other error code stay untouched.
          if (this.latest.state === 'ready' && this.latest.errorCode === 'iroh_relay_unreachable') {
            const cleared = { ...this.latest } as Record<string, unknown>
            delete cleared.errorCode
            delete cleared.relayDiagnostic
            this.publish(cleared as unknown as IrohStatus)
          }
        } else if (event.type === 'error') {
          // A relay-specific failure after startup is a channel failure, not a
          // timeout: report it with its own code so the panel can explain it.
          const code = event.code === 'relay_unreachable' ? 'iroh_relay_unreachable'
            : event.code === 'relay_invalid' ? 'iroh_relay_invalid'
            : undefined
          if (code === undefined) { index = pending.indexOf(0x0a); continue }
          // The sidecar may report an unreachable relay as a degradation: the
          // configured relays are out of reach while the channel itself still
          // works through the relays that won the race. The sidecar keeps
          // running and the channel is not reported as failed.
          if (event.code === 'relay_unreachable' && event.fatal === false && this.latest.state === 'ready') {
            this.publish({ ...this.latest, errorCode: code, relayDiagnostic: event.message })
            index = pending.indexOf(0x0a)
            continue
          }
          void this.enqueue(() => this.failGeneration(generation, code, this.latest.origin)).catch(() => {
            /* Cleanup failures cannot own runtime state. */
          })
        }
        index = pending.indexOf(0x0a)
      }
    }
    child.stdout.on('data', onData)
  }

  private waitForReady(
    child: ChildProcessWithoutNullStreams,
    endpointId: string,
    timeoutMs: number,
  ): Promise<'ready' | 'relay_unreachable' | 'relay_invalid' | 'timeout' | 'exited'> {
    return new Promise<'ready' | 'relay_unreachable' | 'relay_invalid' | 'timeout' | 'exited'>(resolve => {
      let pending = Buffer.alloc(0)
      let settled = false
      const finish = (outcome: 'ready' | 'relay_unreachable' | 'relay_invalid' | 'timeout' | 'exited'): void => {
        if (settled) return
        settled = true
        clearTimeout(deadline)
        child.stdout.off('data', onData)
        child.stdout.off('error', onChildFailure)
        child.stderr.off('error', onChildFailure)
        child.off('error', onChildFailure)
        child.off('close', onChildFailure)
        resolve(outcome)
      }
      const onChildFailure = (): void => finish('exited')
      const deadline = setTimeout(() => finish('timeout'), timeoutMs)
      deadline.unref?.()
      const onData = (chunk: Buffer | string): void => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        if (pending.length + buffer.length > 64 * MAX_LINE_BYTES) {
          finish('timeout')
          return
        }
        pending = Buffer.concat([pending, buffer])
        let index = pending.indexOf(0x0a)
        while (index !== -1) {
          const line = pending.subarray(0, index).toString('utf8')
          pending = pending.subarray(index + 1)
          let event: IrohSidecarEvent
          try { event = decodeIrohEvent(line) } catch { finish('timeout'); return }
          if (event.type === 'ready') {
            finish(event.endpoint_id === endpointId ? 'ready' : 'timeout')
            return
          }
          if (event.type === 'error') {
            finish(event.code === 'relay_unreachable' ? 'relay_unreachable'
              : event.code === 'relay_invalid' ? 'relay_invalid'
              : 'timeout')
            return
          }
          index = pending.indexOf(0x0a)
        }
      }
      child.stdout.on('data', onData)
      child.stdout.on('error', onChildFailure)
      child.stderr.on('error', onChildFailure)
      child.once('error', onChildFailure)
      child.once('close', onChildFailure)
    })
  }

  private waitForPairingCode(
    child: ChildProcessWithoutNullStreams,
    timeoutMs: number,
  ): Promise<{ code: string; expiresInSec: number } | 'exited' | undefined> {
    return new Promise<{ code: string; expiresInSec: number } | 'exited' | undefined>(resolve => {
      let pending = Buffer.alloc(0)
      let settled = false
      const finish = (pairing: { code: string; expiresInSec: number } | 'exited' | undefined): void => {
        if (settled) return
        settled = true
        clearTimeout(deadline)
        child.stdout.off('data', onData)
        child.stdout.off('error', onChildFailure)
        child.stderr.off('error', onChildFailure)
        child.off('error', onChildFailure)
        child.off('close', onChildFailure)
        resolve(pairing)
      }
      const onChildFailure = (): void => finish('exited')
      const deadline = setTimeout(() => finish(undefined), timeoutMs)
      deadline.unref?.()
      const onData = (chunk: Buffer | string): void => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        if (pending.length + buffer.length > 64 * MAX_LINE_BYTES) {
          finish(undefined)
          return
        }
        pending = Buffer.concat([pending, buffer])
        let index = pending.indexOf(0x0a)
        while (index !== -1) {
          const line = pending.subarray(0, index).toString('utf8')
          pending = pending.subarray(index + 1)
          let event: IrohSidecarEvent
          try { event = decodeIrohEvent(line) } catch { finish(undefined); return }
          if (event.type === 'pairing') {
            finish({ code: event.code, expiresInSec: event.expires_in_sec })
            return
          }
          if (event.type === 'error') {
            // A non-fatal error is a degradation hint (an unreachable relay),
            // not a pairing failure: the sidecar keeps running and the pairing
            // window is still coming, so the wait must survive the event.
            if (event.fatal === false) {
              index = pending.indexOf(0x0a)
              continue
            }
            finish(undefined)
            return
          }
          index = pending.indexOf(0x0a)
        }
      }
      child.stdout.on('data', onData)
      child.stdout.on('error', onChildFailure)
      child.stderr.on('error', onChildFailure)
      child.once('error', onChildFailure)
      child.once('close', onChildFailure)
    })
  }
}
