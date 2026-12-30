import { parseJsonText } from './json-file.js'
import { randomBytes } from 'node:crypto'
import type { ChildProcess } from 'node:child_process'
import { lstat, mkdir, readFile, rename } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { MobileAccessGateway } from './gateway.js'
import type { MobileAccessControlState } from './control.js'
import { restrictPrivateFile } from './private-file.js'
import { writePrivateStateDurably } from './durable-state.js'
import { PRIVATE_STATE_WRITE_HOOKS, type StoreReporter } from './storage.js'

/** Remote transports supported by the desktop plugin and Android client. */
export type RemoteProvider = 'tailscale' | 'cpolar' | 'cloudflared' | 'frp' | 'origin' | 'iroh'

/** Common safe status returned by every remote provider controller. */
export interface RemoteProviderStatus {
  readonly enabled: boolean
  readonly state: string
  readonly origin?: string
  readonly backendOrigin?: string
  readonly loginUrl?: string
  readonly setupUrl?: string
  readonly errorCode?: string
}

/** Lifecycle shared by selectable remote providers. */
export interface RemoteProviderController {
  /**
   * Initialize from the current startup preparation, without retaining a permission-success cache.
   * @param initialState - Fresh state prepared by this controller's own store; omission reads that store.
   * @returns Completion of the normal provider initialization and optional startup.
   */
  initialize(initialState?: MobileAccessControlState): Promise<void>
  gateway(): MobileAccessGateway | undefined
  status(): RemoteProviderStatus
  setEnabled(enabled: boolean): Promise<RemoteProviderStatus>
  reconnect(): Promise<RemoteProviderStatus>
  reset(): Promise<RemoteProviderStatus>
  close(): Promise<void>
}

/** Durable selection for the single active remote transport. */
export interface RemoteProviderState {
  readonly version: 1
  readonly provider: RemoteProvider
}

export const REMOTE_PROVIDERS: readonly RemoteProvider[] = Object.freeze(['tailscale', 'cpolar', 'cloudflared', 'frp', 'origin', 'iroh'])

/** Persist only the selected remote provider. */
export interface RemoteProviderStore {
  save(state: RemoteProviderState): Promise<void>
}

/** Only a rejected selection check represents a conflict with the caller's provider. */
export class RemoteProviderChangedError extends Error {
  constructor() { super('remote_provider_changed') }
}

function aggregateErrors(errors: readonly unknown[], message: string): Error | undefined {
  if (errors.length === 0) return undefined
  if (errors.length === 1 && errors[0] instanceof Error) return errors[0]
  return new AggregateError(errors, message)
}

/**
 * Prepare each inactive provider's disabled state and settle every write before reporting a failure.
 * @param selected - Provider whose startup must still read its durable preference.
 * @param stores - The same stores supplied to the corresponding provider controllers.
 * @returns Fresh disabled states for this initialization only; no permission-success cache is retained.
 */
export async function prepareDisabledRemoteProviders(
  selected: RemoteProvider,
  stores: Readonly<Record<RemoteProvider, { disableIfPresent(): Promise<MobileAccessControlState> }>>,
): Promise<ReadonlyMap<RemoteProvider, MobileAccessControlState>> {
  const results = await Promise.allSettled(REMOTE_PROVIDERS
    .filter(provider => provider !== selected)
    .map(async provider => [provider, await stores[provider].disableIfPresent()] as const))
  const errors: unknown[] = results.filter(result => result.status === 'rejected').map(result => result.reason)
  const failure = aggregateErrors(errors, 'remote provider control preparation failed')
  if (failure !== undefined) throw failure
  return new Map(results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []))
}

/** Settle independent remote cleanup work before reporting any collected failure. */
export async function settleRemoteResources(
  steps: readonly (() => void | Promise<void>)[],
  message = 'remote resource cleanup failed',
): Promise<void> {
  const results = await Promise.allSettled(steps.map(async step => step()))
  const errors = results
    .filter(result => result.status === 'rejected')
    .map(result => result.reason as unknown)
  const failure = aggregateErrors(errors, message)
  if (failure !== undefined) throw failure
}

/**
 * Serialize all provider mutations and preserve the single-provider invariant.
 * Operations read the selected controller only after reaching the front of the queue.
 */
export class RemoteProviderCoordinator {
  private selectedValue: RemoteProvider
  private queue: Promise<void> = Promise.resolve()
  private closing = false
  private closeTask: Promise<void> | undefined

  constructor(
    selected: RemoteProvider,
    private readonly controllers: Readonly<Record<RemoteProvider, RemoteProviderController>>,
    private readonly store: RemoteProviderStore,
  ) {
    this.selectedValue = selected
  }

  /** Return the durable provider currently selected by the desktop UI. */
  get selected(): RemoteProvider {
    return this.selectedValue
  }

  /** Return the controller selected when this method is called. */
  controller(): RemoteProviderController {
    return this.controllers[this.selectedValue]
  }

  /** Run a provider-owned mutation after all earlier provider work settles. */
  mutate<T>(operation: (controller: RemoteProviderController) => Promise<T>): Promise<T> {
    return this.enqueue(() => operation(this.controller()))
  }

  /** Apply one operation only while its intended provider remains selected.
   * @param provider - Provider the caller explicitly chose.
   * @param operation - Configuration and activation performed in the same queue item.
   * @returns The operation result, or a rejection when another selection won the queue.
   */
  mutateSelected<T>(provider: RemoteProvider, operation: (controller: RemoteProviderController) => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      if (provider !== this.selectedValue) throw new RemoteProviderChangedError()
      return operation(this.controller())
    })
  }

  /** Settle inactive providers before an irreversible selected-provider operation.
   * No cleanup writes follow it: a failure must not hide a completed pairing window.
   */
  mutateSelectedAfterCleanup<T>(provider: RemoteProvider, operation: (controller: RemoteProviderController) => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      if (provider !== this.selectedValue) throw new RemoteProviderChangedError()
      const failure = aggregateErrors(await this.disableInactive(), 'remote provider cleanup failed')
      if (failure !== undefined) throw failure
      return operation(this.controller())
    }, false)
  }

  /** Disable the previous provider, persist the new selection, and retain rollback on write failure. */
  select(provider: RemoteProvider): Promise<void> {
    return this.enqueue(async () => {
      if (provider === this.selectedValue) return
      const previous = this.controllers[this.selectedValue]
      const restore = previous.status().enabled
      if (restore) await previous.setEnabled(false)
      try {
        await this.store.save({ version: 1, provider })
        this.selectedValue = provider
      } catch (error) {
        if (restore) {
          try { await previous.setEnabled(true) }
          catch (restoreError) { throw new AggregateError([error, restoreError], 'remote provider selection rollback failed') }
        }
        throw error
      }
    })
  }

  /** Stop admitting mutations and wait for accepted work before callers release provider resources. */
  close(): Promise<void> {
    this.closing = true
    this.closeTask ??= this.queue
    return this.closeTask
  }

  private enqueue<T>(operation: () => Promise<T>, enforce = true): Promise<T> {
    if (this.closing) return Promise.reject(new Error('remote_provider_closed'))
    const run = (): Promise<T> => this.closing
      ? Promise.reject(new Error('remote_provider_closed'))
      : enforce ? this.runAndEnforce(operation) : operation()
    const task = this.queue.then(
      run,
      run,
    )
    this.queue = task.then(() => undefined, () => undefined)
    return task
  }

  private async runAndEnforce<T>(operation: () => Promise<T>): Promise<T> {
    let value: T | undefined
    let operationError: unknown
    try { value = await operation() } catch (error) { operationError = error }
    const errors = await this.disableInactive()
    if (operationError instanceof RemoteProviderChangedError) {
      // Activation never ran. Keep the conflict primary and retain any cleanup failures for diagnosis.
      if (errors.length > 0) operationError.cause = new AggregateError(errors, 'remote provider cleanup failed')
      throw operationError
    }
    if (operationError !== undefined) errors.unshift(operationError)
    const failure = aggregateErrors(errors, 'remote provider operation failed')
    if (failure !== undefined) throw failure
    return value as T
  }

  private async disableInactive(): Promise<unknown[]> {
    const results = await Promise.allSettled(REMOTE_PROVIDERS
      .filter(provider => provider !== this.selectedValue)
      .map(async provider => this.controllers[provider].setEnabled(false)))
    return results.filter(result => result.status === 'rejected').map(result => result.reason as unknown)
  }
}

/** Stop an owned provider process and do not report completion before its close event. */
export async function terminateRemoteProcess(
  child: ChildProcess,
  gracefulTimeoutMs = 1_500,
  forcedTimeoutMs = 1_500,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>((resolveClose, rejectClose) => {
    let gracefulTimer: NodeJS.Timeout | undefined
    let forcedTimer: NodeJS.Timeout | undefined
    let settled = false
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      if (gracefulTimer !== undefined) clearTimeout(gracefulTimer)
      if (forcedTimer !== undefined) clearTimeout(forcedTimer)
      child.off('close', onClose)
      if (error === undefined) resolveClose()
      else rejectClose(error)
    }
    const onClose = (): void => { finish() }
    child.once('close', onClose)
    try { child.kill('SIGTERM') } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)))
      return
    }
    if (settled) return
    gracefulTimer = setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
        return
      }
      if (settled) return
      forcedTimer = setTimeout(() => {
        finish(new Error('remote_process_stop_timeout'))
      }, forcedTimeoutMs)
      forcedTimer.unref()
    }, gracefulTimeoutMs)
    gracefulTimer.unref()
  })
}

/** Validate the provider selection loaded across the filesystem boundary. */
export function parseRemoteProviderState(value: unknown): RemoteProviderState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('remote provider state must be an object')
  }
  const record = value as Record<string, unknown>
  if (record.version !== 1
    || (record.provider !== 'tailscale' && record.provider !== 'cpolar' && record.provider !== 'cloudflared'
      && record.provider !== 'frp' && record.provider !== 'origin' && record.provider !== 'iroh')
    || Reflect.ownKeys(record).some(key => key !== 'version' && key !== 'provider')) {
    throw new Error('remote provider state has an unsupported format')
  }
  return Object.freeze({ version: 1, provider: record.provider })
}

/** Atomic selection store whose absent-file state uses the configured default. */
export class JsonRemoteProviderStore {
  constructor(
    private readonly file: string,
    private readonly defaultProvider: RemoteProvider,
    private readonly reporter?: StoreReporter,
  ) {}

  async load(): Promise<RemoteProviderState> {
    let stat
    try {
      stat = await lstat(this.file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return Object.freeze({ version: 1, provider: this.defaultProvider })
      }
      throw error
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) {
      throw new Error('remote provider state must be a regular file no larger than 4 KiB')
    }
    await restrictPrivateFile(this.file)
    // Reading is separated from parsing for the same reason as the other stores: a read error can be an
    // antivirus scan or a backup agent holding the file, and quarantining on that would discard a healthy
    // preference.
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      throw new Error('remote provider state could not be read', { cause: error })
    }
    let parsed: unknown
    try {
      parsed = parseJsonText(raw) as unknown
    } catch (error) {
      // This file only records which remote channel was chosen, so falling back to the configured default
      // keeps the plugin running with the channel the installation expects, and grants nothing by itself.
      const quarantined = `${this.file}.corrupt-${randomBytes(6).toString('hex')}`
      try {
        // Restricted before it is moved; see the device store for why the order matters.
        await restrictPrivateFile(this.file)
        await rename(this.file, quarantined)
      } catch (quarantineError) {
        throw new Error('remote provider state is not valid JSON and could not be quarantined', {
          cause: new AggregateError([error, quarantineError], 'remote provider state quarantine failed'),
        })
      }
      const detail = `remote provider state was not valid JSON and has been moved to ${quarantined}; using the configured default`
      process.emitWarning(detail, { code: 'DSH_MOBILE_REMOTE_PROVIDER_STATE_CORRUPT' })
      this.reporter?.warn('%s', detail)
      // Written back for the same reason as the other stores: a second load must not answer differently.
      const fallback: RemoteProviderState = Object.freeze({ version: 1, provider: this.defaultProvider })
      try {
        await this.save(fallback)
      } catch (writeError) {
        this.reporter?.warn('%s', `the quarantined provider state could not be rewritten: ${String(writeError)}`)
      }
      return fallback
    }
    return parseRemoteProviderState(parsed)
  }

  async save(state: RemoteProviderState): Promise<void> {
    const validated = parseRemoteProviderState(state)
    const directory = dirname(this.file)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    try {
      const current = await lstat(this.file)
      if (!current.isFile() || current.isSymbolicLink()) {
        throw new Error('remote provider state target must remain a regular file')
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    // Flushed before the rename publishes it, so an unclean shutdown cannot leave a zero-filled file.
    await writePrivateStateDurably(this.file, `${JSON.stringify(validated)}\n`, restrictPrivateFile, PRIVATE_STATE_WRITE_HOOKS)
  }
}

/** Resolve the first-run provider without letting environment values bypass validation. */
export function configuredRemoteProvider(environment: NodeJS.ProcessEnv): RemoteProvider {
  const value = environment.DSH_MOBILE_REMOTE_PROVIDER ?? 'tailscale'
  if (value !== 'tailscale' && value !== 'cpolar' && value !== 'cloudflared' && value !== 'frp' && value !== 'origin' && value !== 'iroh') {
    throw new Error('DSH_MOBILE_REMOTE_PROVIDER must be tailscale, cpolar, cloudflared, frp, origin, or iroh')
  }
  return value
}
