/**
 * What a component install is doing right now, so the page can say something.
 *
 * Installing a component is one control request that can run for minutes: the
 * artifact is tens of megabytes, the transfer has a five-minute budget, and the
 * page used to show a single unchanging "Downloading…" for all of it. People
 * read that as a hang and closed the panel, which aborted the install — three
 * such aborts were reported from one afternoon.
 *
 * The download loop already knows exactly how far it has got. This keeps that
 * number somewhere a separate request can read, and owns the abort controller so
 * the same request can be stopped deliberately instead of by closing the page.
 */

/** The stage of an install, in the order they occur. */
export type ComponentInstallPhase = 'downloading' | 'verifying' | 'extracting' | 'committing'

/** A point-in-time view of one component's install. */
export interface ComponentInstallSnapshot {
  /** Whether an install is running; false once it finished, failed or was cancelled. */
  readonly active: boolean
  readonly phase: ComponentInstallPhase
  /** Bytes received so far. Stays 0 while no transfer is in flight. */
  readonly received: number
  /**
   * Which attempt the byte count belongs to.
   *
   * The transfer is retried once, and the retry counts from zero, so
   * {@link received} can legitimately go backwards. This says which attempt the
   * count belongs to, so a consumer can tell a restarted transfer from a
   * rewound one.
   */
  readonly attempt: number
  /** Total bytes expected. A positive number whenever {@link received} is meaningful. */
  readonly total: number
}

const IDLE: ComponentInstallSnapshot = Object.freeze({
  active: false,
  phase: 'downloading',
  received: 0,
  total: 0,
  attempt: 1,
})

/**
 * One component's install state.
 *
 * Deliberately not a queue: the component managers already serialise their work
 * (`enqueue`), and this only has to describe the one install that can be running.
 */
export class ComponentInstallTracker {
  private snapshotValue: ComponentInstallSnapshot = IDLE
  private controller: AbortController | undefined

  /**
   * Mark an install as running and hand back the signal it must honour.
   *
   * Cancelling through {@link cancel} aborts that signal, so an install started
   * this way is stoppable in a way closing the page never was.
   */
  begin(): AbortSignal {
    this.controller = new AbortController()
    this.snapshotValue = { active: true, phase: 'downloading', received: 0, total: 0, attempt: 1 }
    return this.controller.signal
  }

  /** Record how much of the artifact has arrived. */
  reportProgress(received: number, total: number, attempt = 1): void {
    if (!this.snapshotValue.active) return
    this.snapshotValue = { ...this.snapshotValue, received, total, attempt }
  }

  /** Record the stage, keeping the transfer numbers for context. */
  reportPhase(phase: ComponentInstallPhase): void {
    if (!this.snapshotValue.active) return
    this.snapshotValue = { ...this.snapshotValue, phase }
  }

  /** Mark the install as finished, whatever the outcome. */
  finish(): void {
    this.controller = undefined
    this.snapshotValue = IDLE
  }

  /**
   * Stop the running install.
   *
   * @returns whether anything was running, so the caller can report a no-op
   * rather than pretend it stopped something.
   */
  cancel(): boolean {
    if (this.controller === undefined) return false
    this.controller.abort()
    this.controller = undefined
    this.snapshotValue = IDLE
    return true
  }

  /** The current state, safe to serialise into a response. */
  snapshot(): ComponentInstallSnapshot {
    return this.snapshotValue
  }
}
