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
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { restrictPrivateDirectory } from './private-file.js'
import type { MobileAccessControlState, MobileAccessControlStore } from './control.js'
import type { MobileAccessGateway } from './gateway.js'
import type { IrohComponentManager } from './iroh-component.js'
import { decodeIrohEvent, encodeIrohCommand, validateIrohProxyTarget, type IrohSidecarDevice, type IrohSidecarEvent, type IrohRelayProbe } from './iroh-sidecar.js'
import { DEFAULT_IROH_LOCAL_PORT, irohOrigin } from './iroh-origin.js'
import { encodePairingDescriptor, MAX_PAIRING_LIFETIME_MS, type IrohPairingDescriptor } from './iroh-pairing.js'
import { irohSidecarReportsRelayRecovery, irohSidecarSupportsPolicy, irohSidecarSupportsNetworkChange, irohSidecarSupportsRelay, irohSidecarSupportsRelayFallbackN0, parseIrohRelaySettings, type IrohRelaySettings } from './iroh-relay-config.js'
import { settleRemoteResources, terminateRemoteProcess, type RemoteProviderController, type RemoteProviderStatus } from './remote.js'

const READY_TIMEOUT_MS = 45_000
const IDENTITY_TIMEOUT_MS = 15_000
const IDENTITY_METADATA_MAX_BYTES = 8192
const IDENTITY_DIAGNOSTIC_MAX_BYTES = 4096
const PAIRING_TIMEOUT_MS = 15_000
const DEVICES_TIMEOUT_MS = 15_000
const TLS_CHECK_INTERVAL_MS = 12 * 60 * 60_000
const DEFAULT_RESTART_BACKOFF_MS: readonly number[] = Object.freeze([5_000, 15_000, 30_000, 60_000, 60_000])
const DEFAULT_HEALTHY_RESET_MS = 60_000
const DEFAULT_WAKE_CHECK_INTERVAL_MS = 10_000
const DEFAULT_WAKE_JUMP_THRESHOLD_MS = 15_000
const DEFAULT_NETWORK_RESCUE_COOLDOWN_MS = 30_000
const MAX_CONSECUTIVE_NETWORK_RESCUES = 3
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
  readonly relay?: IrohRelaySettings
  readonly paths?: readonly (IrohPathStatus & { readonly peer: string })[]
  readonly relayProbes?: readonly IrohRelayProbe[]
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
  readonly devicesTimeoutMs?: number
  /** Current relay choice; re-read on every start/reconnect. */
  readonly relaySettings?: () => IrohRelaySettings
  /** Renew the gateway's loopback TLS leaf certificate while the channel runs. */
  readonly maintainTls?: (endpointId: string, gateway: MobileAccessGateway) => Promise<void>
  /** How often to check the TLS leaf certificate for renewal. */
  readonly tlsCheckIntervalMs?: number
  /** Backoff delays before restarting after an unexpected exit of a ready sidecar. */
  readonly restartBackoffMs?: readonly number[]
  /** Duration a sidecar must stay ready before resetting restart backoff attempts. */
  readonly healthyResetMs?: number
  /** Polling interval for detecting OS sleep/wake wall-clock jumps (`0` disables). */
  readonly wakeCheckIntervalMs?: number
  /** Extra wall-clock jump beyond `wakeCheckIntervalMs` treated as OS wake. */
  readonly wakeJumpThresholdMs?: number
  /** Clock function for OS sleep/wake detection (defaults to `Date.now`). */
  readonly now?: () => number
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
    child.stdout?.resume()
    child.stdin?.on('error', () => {})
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
  private detachStdout: (() => void) | undefined
  private readyWaiter: {
    readonly generation: number
    readonly endpointId: string
    readonly finish: (outcome: 'ready' | 'relay_unreachable' | 'relay_invalid' | 'timeout' | 'exited') => void
  } | undefined
  private pairingWaiter: {
    readonly generation: number
    readonly finish: (pairing: { code: string; expiresInSec: number } | 'exited' | undefined) => void
  } | undefined
  private devicesWaiter: {
    readonly generation: number
    readonly finish: (devices: readonly IrohSidecarDevice[] | 'exited' | undefined) => void
  } | undefined
  private tlsCheckTimer: ReturnType<typeof setTimeout> | undefined
  private wakeCheckTimer: ReturnType<typeof setTimeout> | undefined
  private wasReady = false
  private autoRecovering = false
  private restartAttempts = 0
  private restartTimer: ReturnType<typeof setTimeout> | undefined
  private healthyTimer: ReturnType<typeof setTimeout> | undefined
  private lastNetworkRescueAt: number | undefined
  private networkRescues = 0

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
      this.restartAttempts = 0
      this.autoRecovering = false
      this.networkRescues = 0
      this.lastNetworkRescueAt = undefined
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
      this.restartAttempts = 0
      this.autoRecovering = false
      this.networkRescues = 0
      this.lastNetworkRescueAt = undefined
      await this.stop()
      await this.start()
    })
    return this.status()
  }

  /** Notify the live iroh transport of a network change or OS wake event. */
  async notifyNetworkChange(): Promise<void> {
    if (!this.initialized || this.disposed) return
    await this.recoverFromNetworkOrWake(undefined, false)
  }

  /** Disable iroh without deleting its sidecar identity or companion files. */
  async reset(): Promise<IrohStatus> {
    if (!this.initialized || this.disposed) throw new Error('iroh controller is unavailable')
    await this.enqueue(async () => {
      await this.options.store.save({ version: 1, enabled: false })
      this.enabled = false
      this.restartAttempts = 0
      this.autoRecovering = false
      this.networkRescues = 0
      this.lastNetworkRescueAt = undefined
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
      // The pairing waiter is armed right before writing `pairing-begin`, so
      // any earlier startup pairing event already dispatched through the single
      // stdout listener is ignored instead of replacing this window.
      // Follow-up (sidecar protocol): an automatic startup `pairing` event that
      // arrives after `pairing-begin` is written can still race ahead of the
      // requested response until the sidecar CLI/wire protocol adds request
      // correlation or suppresses unsolicited startup pairing events.
      const waiter = this.armPairingWaiter(child, generation, this.options.pairingTimeoutMs ?? PAIRING_TIMEOUT_MS)
      try {
        child.stdin.write(encodeIrohCommand({ version: 1, type: 'pairing-begin' }))
      } catch {
        waiter.cancel()
        throw new Error('iroh_not_ready')
      }
      const pairing = await waiter.promise
      if (pairing === 'exited') {
        // Every exit and stream listener attached by armPairingWaiter is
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
        ...(this.activeRelay.policy && this.activeRelay.policy !== 'mixed' ? { relayPolicy: this.activeRelay.policy } : {}),
      }
      const encoded = encodePairingDescriptor(descriptor)
      return { descriptor: JSON.parse(encoded) as IrohPairingDescriptor, encoded, code: pairing.code, expiresAt }
    })
  }

  /** Ask the live sidecar for its paired transport peer list. */
  async listDevices(): Promise<readonly IrohSidecarDevice[]> {
    if (!this.initialized || this.disposed) throw new Error('iroh controller is unavailable')
    return this.requestDevices({ version: 1, type: 'device-list' })
  }

  /** Forget one paired transport peer on the live sidecar and return the updated list. */
  async forgetDevice(id: string): Promise<readonly IrohSidecarDevice[]> {
    if (!this.initialized || this.disposed) throw new Error('iroh controller is unavailable')
    if (typeof id !== 'string' || !/^[0-9a-f]{64}$/u.test(id)) throw new Error('iroh_device_id_invalid')
    return this.requestDevices({ version: 1, type: 'device-forget', id })
  }

  /** Stop active iroh resources and delete the sidecar's paired device list while keeping its identity. */
  async clearTransportDevices(): Promise<void> {
    if (!this.initialized || this.disposed) throw new Error('iroh controller is unavailable')
    await this.enqueue(async () => {
      this.restartAttempts = 0
      this.autoRecovering = false
      this.clearRestartTimers()
      if (this.child !== undefined || this.identityChild !== undefined || this.gatewayValue !== undefined) {
        await this.stop()
      }
      await rm(join(this.options.dataDirectory, 'paired.json'), { force: true })
    })
  }

  /** Stop all iroh resources without changing the remembered switch. */
  async close(): Promise<void> {
    if (this.closeTask !== undefined) return this.closeTask
    this.disposed = true
    this.restartAttempts = 0
    this.autoRecovering = false
    this.clearRestartTimers()
    if (this.wakeCheckTimer !== undefined) {
      clearTimeout(this.wakeCheckTimer)
      this.wakeCheckTimer = undefined
    }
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
    delete base.paths
    if (status.state !== 'off' && status.errorCode !== 'iroh_relay_invalid') base.relay = this.activeRelay
    else delete base.relay
    if (status.state === 'off' || status.state === 'error') delete base.relayProbes
    if (this.pathByPeer.size > 0) {
      base.paths = Object.freeze(Array.from(this.pathByPeer, ([peer, path]) => Object.freeze({ peer, ...path })))
    }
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

  private clearRestartTimers(): void {
    if (this.restartTimer !== undefined) {
      clearTimeout(this.restartTimer)
      this.restartTimer = undefined
    }
    if (this.healthyTimer !== undefined) {
      clearTimeout(this.healthyTimer)
      this.healthyTimer = undefined
    }
  }

  private scheduleRestart(generation: number): void {
    if (this.disposed || !this.enabled || this.generation !== generation + 1) return
    const backoff = this.options.restartBackoffMs ?? DEFAULT_RESTART_BACKOFF_MS
    if (this.restartAttempts >= backoff.length) {
      this.autoRecovering = false
      return
    }
    const delay = backoff[this.restartAttempts]
    if (delay === undefined) {
      this.autoRecovering = false
      return
    }
    this.restartAttempts += 1
    if (this.restartTimer !== undefined) clearTimeout(this.restartTimer)
    const timer = setTimeout(() => {
      if (this.restartTimer !== timer) return
      this.restartTimer = undefined
      void this.enqueue(async () => {
        if (this.disposed || !this.enabled) return
        if (this.latest.state !== 'error'
          || (this.latest.errorCode !== 'iroh_exited' && this.latest.errorCode !== 'iroh_start_timeout')) return
        await this.start()
      }).catch(() => { /* Restart errors are surfaced via controller state. */ })
    }, delay)
    timer.unref?.()
    this.restartTimer = timer
  }

  private scheduleWakeCheck(generation: number): void {
    const intervalMs = this.options.wakeCheckIntervalMs ?? DEFAULT_WAKE_CHECK_INTERVAL_MS
    if (intervalMs <= 0) return
    const now = this.options.now ?? Date.now
    const lastWall = now()
    const thresholdMs = this.options.wakeJumpThresholdMs ?? DEFAULT_WAKE_JUMP_THRESHOLD_MS
    if (this.wakeCheckTimer !== undefined) clearTimeout(this.wakeCheckTimer)
    const timer = setTimeout(() => {
      if (this.wakeCheckTimer !== timer) return
      this.wakeCheckTimer = undefined
      if (generation !== this.generation || this.disposed || !this.enabled || this.latest.state !== 'ready') return
      const elapsed = now() - lastWall
      if (elapsed >= intervalMs + thresholdMs) {
        void this.recoverFromNetworkOrWake(generation, true).catch(() => {
          /* Recovery errors are surfaced via controller state. */
        })
      } else {
        this.scheduleWakeCheck(generation)
      }
    }, intervalMs)
    timer.unref?.()
    this.wakeCheckTimer = timer
  }

  private async recoverFromNetworkOrWake(expectedGeneration?: number, rearmWake = false): Promise<void> {
    await this.enqueue(async () => {
      if (expectedGeneration !== undefined && expectedGeneration !== this.generation) return
      if (this.disposed || !this.enabled) return
      const ready = this.latest.state === 'ready' && this.child !== undefined
      if (ready && irohSidecarSupportsNetworkChange(this.sidecarVersion())) {
        try {
          this.child!.stdin.write(encodeIrohCommand({ version: 1, type: 'network-change' }))
        } catch {
          /* Stream error handler owns child exit. */
        }
        if (rearmWake) this.scheduleWakeCheck(this.generation)
        return
      }
      if (!ready) {
        const code = this.latest.errorCode
        if (this.latest.state !== 'error' || (code !== 'iroh_exited' && code !== 'iroh_start_timeout'
          && code !== 'iroh_relay_unreachable')) return
      }
      const now = (this.options.now ?? Date.now)()
      const withinCooldown = this.lastNetworkRescueAt !== undefined
        && now - this.lastNetworkRescueAt < DEFAULT_NETWORK_RESCUE_COOLDOWN_MS
      if (withinCooldown || this.networkRescues >= MAX_CONSECUTIVE_NETWORK_RESCUES) {
        if (rearmWake && ready) this.scheduleWakeCheck(this.generation)
        return
      }
      this.lastNetworkRescueAt = now
      this.networkRescues += 1
      if (ready) await this.stop()
      else this.clearRestartTimers()
      if (this.disposed || !this.enabled) return
      this.restartAttempts = 0
      this.autoRecovering = true
      await this.start()
    })
  }

  private scheduleTlsCheck(generation: number, endpointId: string, gateway: MobileAccessGateway, origin: string): void {
    const maintain = this.options.maintainTls
    if (maintain === undefined) return
    if (this.tlsCheckTimer !== undefined) clearTimeout(this.tlsCheckTimer)
    const timer = setTimeout(() => {
      if (this.tlsCheckTimer !== timer) return
      this.tlsCheckTimer = undefined
      void this.enqueue(async () => {
        if (generation !== this.generation || !this.enabled || this.disposed || this.gatewayValue !== gateway) return
        try {
          await maintain(endpointId, gateway)
        } catch (error) {
          await this.failGeneration(generation, 'iroh_tls_renewal_failed', origin, error instanceof Error ? error.message : undefined)
          return
        }
        if (generation === this.generation && this.enabled && !this.disposed && this.gatewayValue === gateway) {
          this.scheduleTlsCheck(generation, endpointId, gateway, origin)
        }
      }).catch(() => { /* Cleanup failures cannot own runtime state. */ })
    }, this.options.tlsCheckIntervalMs ?? TLS_CHECK_INTERVAL_MS)
    timer.unref?.()
    this.tlsCheckTimer = timer
  }

  private async failGeneration(generation: number, errorCode: string, origin?: string, diagnostic?: string): Promise<void> {
    if (generation !== this.generation) return
    const transient = errorCode === 'iroh_exited' || (this.autoRecovering && errorCode === 'iroh_start_timeout')
    const shouldScheduleRestart = (this.wasReady || this.autoRecovering) && transient && this.enabled && !this.disposed
    this.wasReady = false
    this.autoRecovering = shouldScheduleRestart
    this.generation += 1
    try {
      this.options.onFailure?.({ errorCode, ...(diagnostic === undefined ? {} : { diagnostic }) })
    } catch { /* Logging cannot own runtime state. */ }
    this.publish({ enabled: this.enabled, state: 'error', ...(origin === undefined ? {} : { origin }), errorCode })
    try {
      await this.stopResources()
    } catch (error) {
      this.autoRecovering = false
      throw error
    }
    if (shouldScheduleRestart) this.scheduleRestart(generation)
  }

  private async stop(): Promise<void> {
    this.wasReady = false
    this.clearRestartTimers()
    this.generation += 1
    await this.stopResources()
  }

  private async stopResources(): Promise<void> {
    if (this.tlsCheckTimer !== undefined) {
      clearTimeout(this.tlsCheckTimer)
      this.tlsCheckTimer = undefined
    }
    if (this.wakeCheckTimer !== undefined) {
      clearTimeout(this.wakeCheckTimer)
      this.wakeCheckTimer = undefined
    }
    if (this.healthyTimer !== undefined) {
      clearTimeout(this.healthyTimer)
      this.healthyTimer = undefined
    }
    const detachStdout = this.detachStdout
    this.detachStdout = undefined
    detachStdout?.()
    const readyWaiter = this.readyWaiter
    this.readyWaiter = undefined
    readyWaiter?.finish('exited')
    const pairingWaiter = this.pairingWaiter
    this.pairingWaiter = undefined
    pairingWaiter?.finish('exited')
    const devicesWaiter = this.devicesWaiter
    this.devicesWaiter = undefined
    devicesWaiter?.finish(undefined)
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
    this.clearRestartTimers()
    await this.stopResources()
    this.wasReady = false
    if (this.disposed || !this.enabled) return
    const generation = ++this.generation
    let executable: string | undefined
    try {
      // Starting must never download: only the explicit install button may
      // fetch the pinned sidecar.
      const available = await this.options.component.ensureAvailable()
      executable = this.options.component.executable ?? available.storagePath
    } catch (error) {
      const errorCode = error instanceof Error && error.message.startsWith('iroh_') ? error.message : 'iroh_companion_missing'
      this.publish({ enabled: true, state: 'unavailable', errorCode })
      return
    }
    if (generation !== this.generation || !this.enabled) return
    if (executable === undefined) {
      this.publish({ enabled: true, state: 'unavailable', errorCode: 'iroh_companion_missing' })
      return
    }
    let relaySettings: IrohRelaySettings
    try {
      relaySettings = parseIrohRelaySettings(this.options.relaySettings?.() ?? undefined)
    } catch {
      await this.failGeneration(generation, 'iroh_relay_invalid')
      return
    }
    try {
      await mkdir(this.options.dataDirectory, { recursive: true, mode: 0o700 })
      // The sidecar verifies the data directory and every ancestor before it
      // trusts any identity material: lock our own leaf up front so an
      // inherited group grant cannot fail the launch opaquely later.
      // Ancestors outside the plugin state stay untouched.
      await restrictPrivateDirectory(this.options.dataDirectory)
    } catch {
      await this.failGeneration(generation, 'iroh_data_directory_invalid')
      return
    }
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
    this.activeRelay = relaySettings
    this.pathByPeer.clear()
    // A relay choice needs a sidecar that understands --relay-url; the pinned
    // release cannot be asked for a relay it does not know.
    const strict = relaySettings.policy !== undefined && relaySettings.policy !== 'mixed'
    if ((strict && !irohSidecarSupportsPolicy(this.sidecarVersion()))
      || (relaySettings.urls.length > 0 && !irohSidecarSupportsRelay(this.sidecarVersion()))) {
      await this.failGeneration(generation, 'iroh_relay_sidecar_required')
      return
    }
    // The recovery event is opt-in: a plugin that predates it rejects an
    // unknown event type while it waits for the pairing code, so only a
    // sidecar that can report it is asked for it.
    const relayRecovery = relaySettings.urls.length > 0
      && irohSidecarReportsRelayRecovery(this.sidecarVersion())
    const relayProbes = relaySettings.urls.length > 0
      && irohSidecarSupportsPolicy(this.sidecarVersion())
    const relayFallbackN0 = relaySettings.mode === 'official'
      && irohSidecarSupportsRelayFallbackN0(this.sidecarVersion())
    const origin = irohOrigin(endpointId)
    this.publish({ enabled: true, state: 'starting', origin })
    let gateway: MobileAccessGateway
    try {
      gateway = await this.options.createGateway(endpointId)
    } catch (error) {
      await this.failGeneration(generation, 'gateway_start_failed', origin, error instanceof Error ? error.message : undefined)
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
        ...(strict ? ['--relay-policy', relaySettings.policy!] : []),
        ...(relayRecovery ? ['--relay-recovery'] : []),
        ...(relayProbes ? ['--relay-probes'] : []),
        ...(relayFallbackN0 ? ['--relay-fallback-n0'] : []),
      ])
    } catch {
      await this.failGeneration(generation, 'iroh_launch_failed', origin)
      return
    }
    this.child = child
    this.attachSidecarOutput(child, generation)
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
      const ready = await this.waitForReady(child, generation, endpointId, this.options.readyTimeoutMs ?? READY_TIMEOUT_MS)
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
      this.wasReady = true
      this.publish({ enabled: true, state: 'ready', origin })
      this.scheduleTlsCheck(generation, endpointId, gateway, origin)
      const healthyTimer = setTimeout(() => {
        if (this.healthyTimer !== healthyTimer) return
        this.healthyTimer = undefined
        if (generation === this.generation && !this.disposed && this.enabled) {
          this.restartAttempts = 0
          this.autoRecovering = false
          this.networkRescues = 0
          this.lastNetworkRescueAt = undefined
        }
      }, this.options.healthyResetMs ?? DEFAULT_HEALTHY_RESET_MS)
      healthyTimer.unref?.()
      this.healthyTimer = healthyTimer
      this.scheduleWakeCheck(generation)
    } catch {
      await this.failGeneration(generation, 'iroh_start_failed', origin)
    }
  }

  /**
   * Single per-generation line-buffered stdout dispatcher.
   *
   * Routes parsed sidecar events to the active ready/pairing/devices waiter
   * first and then applies steady-state path, recovery and fatal relay
   * handling. Detached automatically in {@link stopResources}.
   */
  private attachSidecarOutput(child: ChildProcessWithoutNullStreams, generation: number): void {
    let pending: Buffer = Buffer.alloc(0)
    let discardingLine = false
    const onData = (chunk: Buffer | string): void => {
      if (generation !== this.generation) return
      let buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (discardingLine) {
        const newline = buffer.indexOf(0x0a)
        if (newline === -1) return
        discardingLine = false
        buffer = buffer.subarray(newline + 1)
      }
      if (pending.length + buffer.length > 64 * MAX_LINE_BYTES) {
        pending = Buffer.alloc(0)
        if (this.readyWaiter?.generation === generation) this.readyWaiter.finish('timeout')
        if (this.pairingWaiter?.generation === generation) this.pairingWaiter.finish(undefined)
        if (this.devicesWaiter?.generation === generation) this.devicesWaiter.finish(undefined)
        const newline = buffer.indexOf(0x0a)
        if (newline === -1) {
          discardingLine = true
          return
        }
        const remainder = buffer.subarray(newline + 1)
        if (remainder.length > 64 * MAX_LINE_BYTES) {
          discardingLine = true
          return
        }
        pending = remainder
      } else {
        pending = Buffer.concat([pending, buffer])
      }
      let index = pending.indexOf(0x0a)
      while (index !== -1) {
        const line = pending.subarray(0, index).toString('utf8')
        pending = pending.subarray(index + 1)
        let event: IrohSidecarEvent
        try {
          event = decodeIrohEvent(line)
        } catch {
          if (this.readyWaiter?.generation === generation) this.readyWaiter.finish('timeout')
          if (this.pairingWaiter?.generation === generation) this.pairingWaiter.finish(undefined)
          if (this.devicesWaiter?.generation === generation) this.devicesWaiter.finish(undefined)
          index = pending.indexOf(0x0a)
          continue
        }
        const nonFatalDegradation = (event.type === 'error' && event.fatal === false) || event.type === 'relay-recovered' || event.type === 'relay-probes'
        const readyWaiter = this.readyWaiter?.generation === generation ? this.readyWaiter : undefined
        if (readyWaiter !== undefined && !nonFatalDegradation) {
          if (event.type === 'ready') {
            readyWaiter.finish(event.endpoint_id === readyWaiter.endpointId ? 'ready' : 'timeout')
            index = pending.indexOf(0x0a)
            continue
          }
          if (event.type === 'error') {
            readyWaiter.finish(event.code === 'relay_unreachable' ? 'relay_unreachable'
              : event.code === 'relay_invalid' ? 'relay_invalid'
              : 'timeout')
            index = pending.indexOf(0x0a)
            continue
          }
        }
        const pairingWaiter = this.pairingWaiter?.generation === generation ? this.pairingWaiter : undefined
        if (pairingWaiter !== undefined && !nonFatalDegradation) {
          if (event.type === 'pairing') {
            pairingWaiter.finish({ code: event.code, expiresInSec: event.expires_in_sec })
            index = pending.indexOf(0x0a)
            continue
          }
          if (event.type === 'error') {
            pairingWaiter.finish(undefined)
            index = pending.indexOf(0x0a)
            continue
          }
        }
        const devicesWaiter = this.devicesWaiter?.generation === generation ? this.devicesWaiter : undefined
        if (devicesWaiter !== undefined && !nonFatalDegradation) {
          if (event.type === 'devices') {
            devicesWaiter.finish(event.devices)
            index = pending.indexOf(0x0a)
            continue
          }
          if (event.type === 'error') {
            devicesWaiter.finish(undefined)
            index = pending.indexOf(0x0a)
            continue
          }
        }
        if (event.type === 'relay-probes') {
          if (event.probes.every(probe => this.activeRelay.urls.includes(probe.url))) {
            this.publish({ ...this.latest, relayProbes: event.probes })
          }
        } else if (event.type === 'peer-path') {
          this.pathByPeer.delete(event.peer)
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
    this.detachStdout = () => { child.stdout.off('data', onData) }
  }

  private waitForReady(
    child: ChildProcessWithoutNullStreams,
    generation: number,
    endpointId: string,
    timeoutMs: number,
  ): Promise<'ready' | 'relay_unreachable' | 'relay_invalid' | 'timeout' | 'exited'> {
    return new Promise<'ready' | 'relay_unreachable' | 'relay_invalid' | 'timeout' | 'exited'>(resolve => {
      let settled = false
      const waiter = {
        generation,
        endpointId,
        finish: (outcome: 'ready' | 'relay_unreachable' | 'relay_invalid' | 'timeout' | 'exited'): void => {
          if (settled) return
          settled = true
          clearTimeout(deadline)
          if (this.readyWaiter === waiter) this.readyWaiter = undefined
          child.stdout.off('error', onChildFailure)
          child.stderr.off('error', onChildFailure)
          child.off('error', onChildFailure)
          child.off('close', onChildFailure)
          resolve(outcome)
        },
      }
      const onChildFailure = (): void => { waiter.finish('exited') }
      const deadline = setTimeout(() => { waiter.finish('timeout') }, timeoutMs)
      deadline.unref?.()
      this.readyWaiter = waiter
      child.stdout.on('error', onChildFailure)
      child.stderr.on('error', onChildFailure)
      child.once('error', onChildFailure)
      child.once('close', onChildFailure)
    })
  }

  private armPairingWaiter(
    child: ChildProcessWithoutNullStreams,
    generation: number,
    timeoutMs: number,
  ): { promise: Promise<{ code: string; expiresInSec: number } | 'exited' | undefined>; cancel: () => void } {
    let cancel!: () => void
    const promise = new Promise<{ code: string; expiresInSec: number } | 'exited' | undefined>(resolve => {
      let settled = false
      const waiter = {
        generation,
        finish: (pairing: { code: string; expiresInSec: number } | 'exited' | undefined): void => {
          if (settled) return
          settled = true
          clearTimeout(deadline)
          if (this.pairingWaiter === waiter) this.pairingWaiter = undefined
          child.stdout.off('error', onChildFailure)
          child.stderr.off('error', onChildFailure)
          child.off('error', onChildFailure)
          child.off('close', onChildFailure)
          resolve(pairing)
        },
      }
      cancel = () => { waiter.finish(undefined) }
      const onChildFailure = (): void => { waiter.finish('exited') }
      const deadline = setTimeout(() => { waiter.finish(undefined) }, timeoutMs)
      deadline.unref?.()
      this.pairingWaiter = waiter
      child.stdout.on('error', onChildFailure)
      child.stderr.on('error', onChildFailure)
      child.once('error', onChildFailure)
      child.once('close', onChildFailure)
    })
    return { promise, cancel }
  }

  private armDevicesWaiter(
    child: ChildProcessWithoutNullStreams,
    generation: number,
    timeoutMs: number,
  ): { promise: Promise<readonly IrohSidecarDevice[] | 'exited' | undefined>; cancel: () => void } {
    let cancel!: () => void
    const promise = new Promise<readonly IrohSidecarDevice[] | 'exited' | undefined>(resolve => {
      let settled = false
      const waiter = {
        generation,
        finish: (devices: readonly IrohSidecarDevice[] | 'exited' | undefined): void => {
          if (settled) return
          settled = true
          clearTimeout(deadline)
          if (this.devicesWaiter === waiter) this.devicesWaiter = undefined
          child.stdout.off('error', onChildFailure)
          child.stderr.off('error', onChildFailure)
          child.off('error', onChildFailure)
          child.off('close', onChildFailure)
          resolve(devices)
        },
      }
      cancel = () => { waiter.finish(undefined) }
      const onChildFailure = (): void => { waiter.finish('exited') }
      const deadline = setTimeout(() => { waiter.finish(undefined) }, timeoutMs)
      deadline.unref?.()
      this.devicesWaiter = waiter
      child.stdout.on('error', onChildFailure)
      child.stderr.on('error', onChildFailure)
      child.once('error', onChildFailure)
      child.once('close', onChildFailure)
    })
    return { promise, cancel }
  }

  private requestDevices(command: { readonly version: 1; readonly type: 'device-list' } | { readonly version: 1; readonly type: 'device-forget'; readonly id: string }): Promise<readonly IrohSidecarDevice[]> {
    return this.enqueue(async () => {
      const generation = this.generation
      const child = this.child
      const gateway = this.gatewayValue
      const endpointId = this.endpointId
      if (!this.enabled || this.latest.state !== 'ready' || child === undefined || gateway === undefined || endpointId === undefined) {
        throw new Error('iroh_not_ready')
      }
      const waiter = this.armDevicesWaiter(child, generation, this.options.devicesTimeoutMs ?? DEVICES_TIMEOUT_MS)
      try {
        child.stdin.write(encodeIrohCommand(command))
      } catch {
        waiter.cancel()
        throw new Error('iroh_not_ready')
      }
      const devices = await waiter.promise
      if (devices === 'exited' || generation !== this.generation || !this.enabled || this.child !== child || this.gatewayValue !== gateway) {
        throw new Error('iroh_not_ready')
      }
      if (devices === undefined) throw new Error('iroh_devices_failed')
      return devices
    })
  }
}
