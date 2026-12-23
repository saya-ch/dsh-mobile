import { randomBytes } from 'node:crypto'
import { lstat, mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { restrictPrivateFile } from './private-file.js'
import { parseJsonText } from './json-file.js'
import { writePrivateStateDurably } from './durable-state.js'
import { PRIVATE_STATE_WRITE_HOOKS, type StoreReporter } from './storage.js'

/** Versioned durable preference for the resident mobile-access runtime. */
export interface MobileAccessControlState {
  readonly version: 1
  readonly enabled: boolean
}

/** Persistence seam for the runtime preference. */
export interface MobileAccessControlStore {
  load(): Promise<MobileAccessControlState>
  save(state: MobileAccessControlState): Promise<void>
}

/** One started gateway runtime owned by the controller. */
export interface MobileAccessRuntime {
  close(): Promise<void>
}

/** One address-specific runtime selected from the current LAN state. */
export interface MobileAccessRuntimeSelection {
  readonly key: string
  start(): Promise<MobileAccessRuntime>
}

/** A configuration change failed; recovered distinguishes a restored runtime from an unknown configuration. */
export class MobileAccessReconfigurationError extends Error {
  constructor(readonly recovered: boolean, cause: unknown) {
    super(recovered ? 'mobile access configuration restored' : 'mobile access configuration requires recovery', { cause })
    this.name = 'MobileAccessReconfigurationError'
  }
}

/** Keeps one runtime aligned with a changing network selection. */
export class FollowingMobileAccessRuntime implements MobileAccessRuntime {
  private runtime: MobileAccessRuntime | undefined
  private key: string | undefined
  private queue: Promise<void> = Promise.resolve()
  private closed = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private polling = false
  private pollIntervalMs = 0
  private pollDelayMs = 0

  constructor(
    private readonly select: () => Promise<MobileAccessRuntimeSelection>,
    private readonly onRefreshError: (error: unknown) => void,
    private readonly onRefreshSuccess?: () => void,
  ) {}

  /** Start the current selection and optionally poll for later changes. */
  async initialize(refreshIntervalMs?: number): Promise<void> {
    await this.refresh()
    if (refreshIntervalMs === undefined) return
    this.beginPolling(refreshIntervalMs)
  }

  /**
   * Arm the refresh poller without requiring an initial selection.
   * Boot-degraded path: the first selection already failed (e.g. the saved
   * LAN is down), but later refreshes must still get their chance so a
   * returning network recovers without a restart. Failures keep flowing to
   * onRefreshError; close() stays the single teardown.
   */
  beginPolling(refreshIntervalMs: number): void {
    if (this.polling || this.closed) return
    this.polling = true
    this.pollIntervalMs = refreshIntervalMs
    this.pollDelayMs = refreshIntervalMs
    this.schedulePoll(refreshIntervalMs)
  }

  private schedulePoll(delayMs: number): void {
    if (this.closed || !this.polling) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.refresh().then(
        () => {
          this.pollDelayMs = this.pollIntervalMs
          this.schedulePoll(this.pollDelayMs)
        },
        (error: unknown) => {
          // Back off consecutive failures instead of repeating an expensive
          // setup/network probe every interval, then return to the base rate on success.
          this.pollDelayMs = Math.min(this.pollDelayMs * 2, this.pollIntervalMs * 4)
          this.schedulePoll(this.pollDelayMs)
          this.onRefreshError(error)
        },
      )
    }, delayMs)
    this.timer.unref()
  }

  /** Reconcile the active runtime with the latest selection. */
  refresh(): Promise<void> {
    return this.enqueue(async () => {
      if (this.closed) return
      const selection = await this.select()
      if (this.closed) return
      if (this.runtime !== undefined && this.key === selection.key) {
        this.onRefreshSuccess?.()
        return
      }
      const previous = this.runtime
      this.runtime = undefined
      this.key = undefined
      if (previous !== undefined) await previous.close()
      this.runtime = await selection.start()
      this.key = selection.key
      this.onRefreshSuccess?.()
    })
  }

  /** Stop polling and close the most recently selected runtime. */
  close(): Promise<void> {
    if (this.closed) return this.queue
    this.closed = true
    this.polling = false
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined }
    return this.enqueue(async () => {
      const runtime = this.runtime
      this.runtime = undefined
      this.key = undefined
      if (runtime !== undefined) await runtime.close()
    })
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation, operation)
    this.queue = run.then(() => {}, () => {})
    return run
  }
}

/** Validate control state loaded across the filesystem boundary. */
export function parseMobileAccessControlState(value: unknown): MobileAccessControlState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('mobile-access control state must be an object')
  }
  const record = value as Record<string, unknown>
  if (record.version !== 1) throw new Error('mobile-access control state has an unsupported format (version)')
  if (typeof record.enabled !== 'boolean') throw new Error('mobile-access control state has an unsupported format (enabled)')
  if (Reflect.ownKeys(record).some(key => key !== 'version' && key !== 'enabled')) {
    throw new Error('mobile-access control state has an unsupported format (unexpected fields)')
  }
  return Object.freeze({ version: 1, enabled: record.enabled })
}

/** Atomic JSON store whose absent-file state comes from the installation-time default. */
export class JsonMobileAccessControlStore implements MobileAccessControlStore {
  constructor(
    private readonly file: string,
    private readonly initiallyEnabled: boolean,
    private readonly reporter?: StoreReporter,
  ) {}

  /** Disable an existing preference, returning the state only after private-file preparation completes. */
  async disableIfPresent(): Promise<MobileAccessControlState> {
    const disabled: MobileAccessControlState = Object.freeze({ version: 1, enabled: false })
    try {
      await lstat(this.file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (this.initiallyEnabled) await this.save(disabled)
        return disabled
      }
      throw error
    }
    await this.save(disabled)
    return disabled
  }

  async load(): Promise<MobileAccessControlState> {
    let stat
    try {
      stat = await lstat(this.file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return Object.freeze({ version: 1, enabled: this.initiallyEnabled })
      }
      throw error
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) {
      throw new Error('mobile-access control state must be a regular file no larger than 4 KiB')
    }
    await restrictPrivateFile(this.file)
    // Reading is separated from parsing on purpose, for the same reason as the device store: a read error
    // may be an antivirus scan or a backup agent holding the file for a moment, and quarantining on that
    // would move a healthy file aside and overturn a decision the person had already made.
    let raw: Buffer
    try {
      raw = await readFile(this.file)
    } catch (error) {
      throw new Error('mobile-access control state could not be read', { cause: error })
    }
    let parsed: unknown
    try {
      // A BOM is not valid JSON, but a Windows editor adds one when a person
      // saves this file by hand. Strip it before parsing rather than refusing to
      // start over a character the user cannot see.
      parsed = parseJsonText(raw.toString('utf8')) as unknown
    } catch (error) {
      // Same reasoning as the device store: this file gates whether the mobile runtime starts at all, so
      // refusing here would leave the plugin unable to activate with no in-app recovery. Fall back and keep
      // the damaged file for inspection.
      //
      // The fallback is the strict direction, not the configured default. "Never configured" and
      // "configured once and then damaged" are different situations, and the second one means the person
      // had made a decision that a corrupt file must not overturn — falling back to `initiallyEnabled`
      // would let a damaged file turn mobile access on, or off, against the user's own choice.
      // Keep the original in place until the disabled preference replaces it atomically.
      // Otherwise a failed save or a concurrent load can see ENOENT and enable the gateway
      // via initiallyEnabled. Preserve the bytes even when they are not valid UTF-8.
      const quarantined = `${this.file}.corrupt-${randomBytes(6).toString('hex')}`
      try {
        await writePrivateStateDurably(quarantined, raw, restrictPrivateFile, PRIVATE_STATE_WRITE_HOOKS)
      } catch (quarantineError) {
        throw new Error('mobile-access control state is not valid JSON and could not be quarantined', {
          cause: new AggregateError([error, quarantineError], 'control state quarantine failed'),
        })
      }
      const detail = 'mobile-access control state was not valid JSON and has been copied to %s; mobile access stays off until it is turned on again'
      process.emitWarning(detail.replace('%s', quarantined), { code: 'DSH_MOBILE_CONTROL_STATE_CORRUPT' })
      // The Node warning goes to stderr, which the plugin's own log never sees; the reporter is what
      // actually reaches the person reading dsh-mobile.log.
      this.reporter?.warn(detail, quarantined)
      // Write back the disabled preference so later loads don't quarantine the same damage again.
      const fallback: MobileAccessControlState = Object.freeze({ version: 1, enabled: false })
      try {
        await this.save(fallback)
      } catch (writeError) {
        this.reporter?.warn('%s', `the quarantined control state could not be rewritten: ${String(writeError)}`)
      }
      return fallback
    }
    return parseMobileAccessControlState(parsed)
  }

  async save(state: MobileAccessControlState): Promise<void> {
    const validated = parseMobileAccessControlState(state)
    const directory = dirname(this.file)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    try {
      const current = await lstat(this.file)
      if (!current.isFile() || current.isSymbolicLink()) {
        throw new Error('mobile-access control state target must remain a regular file')
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    // Durable write: the temporary file is restricted and flushed before the rename publishes it, so an
    // unclean shutdown cannot leave a zero-filled state file behind. See `writePrivateStateDurably`.
    await writePrivateStateDurably(this.file, `${JSON.stringify(validated)}\n`, restrictPrivateFile, PRIVATE_STATE_WRITE_HOOKS)
  }
}

/** Serialized persistent lifecycle for the gateway behind the always-loaded Cordis entry. */
export class MobileAccessGatewayController {
  private runtime: MobileAccessRuntime | undefined
  private initialized = false
  private closing = false
  private queue: Promise<void> = Promise.resolve()
  private closeTask: Promise<void> | undefined

  constructor(
    private readonly store: MobileAccessControlStore,
    private readonly startRuntime: () => Promise<MobileAccessRuntime>,
  ) {}

  /** Load the durable preference and start the first runtime when enabled. */
  initialize(): Promise<void> {
    return this.enqueue(async () => {
      if (this.initialized) throw new Error('mobile-access control is already initialized')
      if (this.closing) throw new Error('mobile-access control is closing')
      const state = await this.store.load()
      if (state.enabled) this.runtime = await this.startRuntime()
      this.initialized = true
    })
  }

  /** Return the committed in-process runtime state. */
  isRunning(): boolean {
    return this.runtime !== undefined
  }

  /** Start or stop the runtime and persist only a successfully committed transition. */
  setRunning(running: boolean): Promise<void> {
    if (this.closing) return Promise.reject(new Error('mobile-access control is closing'))
    return this.enqueue(async () => {
      if (!this.initialized) throw new Error('mobile-access control is not initialized')
      if (this.isRunning() === running) return
      if (running) {
        await this.enable()
      } else {
        await this.disable()
      }
    })
  }

  /** Change configuration with the runtime stopped, without changing its durable enabled preference. */
  reconfigure<T>(change: () => Promise<T>, restore: () => Promise<void>): Promise<{ value: T; running: boolean }> {
    if (this.closing) return Promise.reject(new Error('mobile-access control is closing'))
    return this.enqueue(async () => {
      if (!this.initialized) throw new Error('mobile-access control is not initialized')
      const previous = this.runtime
      if (previous !== undefined) {
        try { await previous.close() }
        catch (error) { throw new MobileAccessReconfigurationError(false, error) }
      }
      this.runtime = undefined
      try {
        const value = await change()
        if (previous !== undefined) this.runtime = await this.startRuntime()
        return { value, running: previous !== undefined }
      } catch (error) {
        try {
          await restore()
          if (previous !== undefined) this.runtime = await this.startRuntime()
        } catch (restoreError) {
          throw new MobileAccessReconfigurationError(false, new AggregateError([error, restoreError]))
        }
        throw new MobileAccessReconfigurationError(true, error)
      }
    })
  }

  /** Stop the runtime after earlier transitions without changing the restart preference. */
  close(): Promise<void> {
    if (this.closeTask !== undefined) return this.closeTask
    this.closing = true
    this.closeTask = this.enqueue(async () => {
      const runtime = this.runtime
      if (runtime === undefined) return
      await runtime.close()
      this.runtime = undefined
    })
    return this.closeTask
  }

  private async enable(): Promise<void> {
    const candidate = await this.startRuntime()
    try {
      await this.store.save({ version: 1, enabled: true })
    } catch (error) {
      try {
        await candidate.close()
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'enabling mobile access failed and runtime rollback also failed')
      }
      throw error
    }
    this.runtime = candidate
  }

  private async disable(): Promise<void> {
    const previous = this.runtime
    if (previous === undefined) return
    await previous.close()
    try {
      await this.store.save({ version: 1, enabled: false })
    } catch (error) {
      try {
        this.runtime = await this.startRuntime()
      } catch (rollbackError) {
        this.runtime = undefined
        throw new AggregateError([error, rollbackError], 'disabling mobile access failed and runtime rollback also failed')
      }
      throw error
    }
    this.runtime = undefined
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation, operation)
    this.queue = run.then(() => {}, () => {})
    return run
  }
}
