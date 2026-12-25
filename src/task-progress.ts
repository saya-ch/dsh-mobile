/**
 * Host-side live task progress for the mobile API.
 *
 * The phone page can only infer progress from rendered UI state; the Host
 * knows the authoritative per-Session lifecycle from the public
 * `session/event` bus. This module keeps a bounded, structural view of that
 * lifecycle (turn, step, activity, tool name) plus the bounded Session title.
 *
 * Privacy: it never records prompts, tool arguments or tool output. Only
 * opaque ids, counters, a closed activity enum, a validated tool name and a
 * bounded display title leave the Host, so one snapshot is safe to hand to a
 * paired phone or a home-screen widget.
 */

import { boundedSensitiveText } from './sensitive-text.js'

/** Coarse lifecycle of one root or child Session. */
export type TaskProgressState = 'running' | 'waiting' | 'idle' | 'completed' | 'failed' | 'cancelled'

/** What the Session is doing right now, when the last event says. */
export type TaskProgressActivity = 'thinking' | 'tool' | 'waiting'

/** One Session's current progress. Optional fields are omitted, never null. */
export interface TaskProgress {
  readonly sessionId: string
  /** Present only for a subagent Session. */
  readonly parentSessionId?: string
  /** Bounded display title from the Session title projection. */
  readonly title?: string
  readonly state: TaskProgressState
  readonly turn: number
  readonly step: number
  readonly activity?: TaskProgressActivity
  /** Validated tool name of the last `tool/call`, cleared when the result arrives. */
  readonly tool?: string
  /** Epoch milliseconds the current turn started. */
  readonly startedAt: number
  /** Epoch milliseconds of the last observed event. */
  readonly updatedAt: number
}

/** The complete API payload: deterministic order, bounded size. */
export interface TaskProgressSnapshot {
  readonly version: 1
  readonly generatedAt: number
  readonly tasks: readonly TaskProgress[]
}

/** Minimal Session shape read off the `session/event` bus. */
export interface TaskProgressSession {
  readonly id: unknown
  readonly header?: { readonly parentSession?: unknown } | null | undefined
}

/** Minimal event shape read off the `session/event` bus. */
export interface TaskProgressEvent {
  readonly type: string
  readonly data?: unknown
}

export interface TaskProgressOptions {
  /** Trailing coalescing window for listener fan-out. `0` emits synchronously. */
  readonly coalesceMs?: number
  /** Maximum retained Sessions; older settled ones are evicted first. */
  readonly maxTasks?: number
  /** How long a settled Session stays visible to clients. */
  readonly retentionMs?: number
  readonly now?: () => number
  /** Read the Session's display title (normally `sessionProjections.stateOf(session, 'title')`). */
  readonly readSessionTitle?: ((session: TaskProgressSession) => unknown) | undefined
  /** Tool names that mean "waiting for the user" rather than ordinary work. */
  readonly waitingToolNames?: readonly string[]
  readonly log?: (event: string, fields: Readonly<Record<string, string | number | boolean>>) => void
}

export const TASK_PROGRESS_COALESCE_MS = 500
export const TASK_PROGRESS_MAX_TASKS = 32
export const TASK_PROGRESS_RETENTION_MS = 30 * 60_000
export const TASK_PROGRESS_TITLE_LIMIT = 80
export const TASK_PROGRESS_TOOL_LIMIT = 64

const DEFAULT_WAITING_TOOLS: readonly string[] = Object.freeze([
  'ask_user_question', 'askuserquestion', 'ask_user', 'ask_question', 'question', 'exit_plan_mode',
])

const STATE_ORDER: Readonly<Record<TaskProgressState, number>> = Object.freeze({
  waiting: 0, running: 1, failed: 2, cancelled: 3, completed: 4, idle: 5,
})

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function stringId(value: unknown): string | undefined {
  if (typeof value === 'string' && value !== '') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/**
 * Whole-value normalization: control characters are folded, never partially
 * rewritten. The same screening as the completion notification applies, because
 * this title reaches a lock screen and a home-screen widget.
 */
function boundedTitle(value: unknown): string | undefined {
  return boundedSensitiveText(value, TASK_PROGRESS_TITLE_LIMIT)
}

/** Tool names are structural identifiers; anything else is dropped rather than truncated. */
function boundedTool(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length <= TASK_PROGRESS_TOOL_LIMIT && /^[A-Za-z0-9_.:-]+$/u.test(trimmed) ? trimmed : undefined
}

function reasonKind(reason: unknown): string | undefined {
  if (typeof reason === 'string') return reason
  const kind = record(reason)?.kind
  return typeof kind === 'string' ? kind : undefined
}

function stateForTurnEnd(reason: unknown): TaskProgressState {
  switch (reasonKind(reason)) {
    case 'completed': return 'completed'
    case 'error':
    case 'failed':
    // DSH emits `max-tokens`; the older `max_turns` aliases stay accepted.
    case 'max-tokens':
    case 'max_tokens':
    case 'max_turns':
    case 'quota_exceeded':
    case 'context_overflow':
    // The push outcome classifier already treats a blocked turn as a failure;
    // leaving it idle here hid the failed count and its terminal notice.
    case 'blocked':
      return 'failed'
    case 'aborted':
    case 'cancelled':
    case 'interrupted':
    // A fork seed closes a turn that was still open at the fork boundary.
    case 'forked':
    case 'rejected':
      return 'cancelled'
    default:
      return 'idle'
  }
}

function isTerminal(state: TaskProgressState): boolean {
  return state === 'completed' || state === 'failed' || state === 'cancelled'
}

function isSettled(state: TaskProgressState): boolean {
  return state !== 'running' && state !== 'waiting'
}

/** Empty payload for a gateway that has not observed a Session yet. */
export function emptyTaskProgress(now = Date.now()): TaskProgressSnapshot {
  return Object.freeze({ version: 1 as const, generatedAt: now, tasks: Object.freeze([]) })
}

/**
 * Fold `session/event` into one bounded progress record per Session.
 *
 * The tracker is deliberately tolerant: unknown event types still advance
 * `updatedAt` (so a client can tell a live Session from a frozen one) but never
 * change the state it cannot interpret. A stale turn never regresses a newer
 * one, and the map is capped both by count and by a retention window.
 */
export class TaskProgressTracker {
  private readonly tasks = new Map<string, TaskProgress>()
  private readonly listeners = new Set<(snapshot: TaskProgressSnapshot) => void>()
  private readonly coalesceMs: number
  private readonly maxTasks: number
  private readonly retentionMs: number
  private readonly now: () => number
  private readonly readSessionTitle: ((session: TaskProgressSession) => unknown) | undefined
  private readonly waitingTools: ReadonlySet<string>
  private readonly log: TaskProgressOptions['log']
  private timer: ReturnType<typeof setTimeout> | undefined
  private disposed = false

  constructor(options: TaskProgressOptions = {}) {
    this.coalesceMs = options.coalesceMs ?? TASK_PROGRESS_COALESCE_MS
    this.maxTasks = options.maxTasks ?? TASK_PROGRESS_MAX_TASKS
    this.retentionMs = options.retentionMs ?? TASK_PROGRESS_RETENTION_MS
    this.now = options.now ?? Date.now
    this.readSessionTitle = options.readSessionTitle
    this.waitingTools = new Set(
      (options.waitingToolNames ?? DEFAULT_WAITING_TOOLS).map(name => name.toLowerCase()),
    )
    this.log = options.log
  }

  /** Record one Session event. Never throws for a malformed payload. */
  observe(session: TaskProgressSession, event: TaskProgressEvent, deferSuccess = false): void {
    if (this.disposed) return
    const sessionId = stringId(session?.id)
    if (sessionId === undefined || typeof event?.type !== 'string') return
    const data = record(event.data)
    const existing = this.tasks.get(sessionId)
    const incomingTurn = nonNegativeInt(data?.turn)
    if (existing !== undefined && incomingTurn !== undefined && incomingTurn < existing.turn) return
    const turn = incomingTurn ?? existing?.turn ?? 0
    const sameTurn = existing !== undefined && existing.turn === turn
    const step = nonNegativeInt(data?.step) ?? (sameTurn ? (existing?.step ?? 0) : 0)
    const parent = session.header?.parentSession
    const parentSessionId = parent === undefined || parent === null ? undefined : stringId(parent)
    const now = this.now()

    let state: TaskProgressState = existing?.state ?? (turn > 0 ? 'running' : 'idle')
    let activity: TaskProgressActivity | undefined = existing?.activity
    let tool: string | undefined = existing?.tool
    let startedAt = sameTurn ? (existing?.startedAt ?? now) : now

    switch (event.type) {
      case 'turn/start':
        state = 'running'
        activity = 'thinking'
        tool = undefined
        startedAt = now
        break
      case 'step/start':
        state = 'running'
        activity = activity ?? 'thinking'
        break
      case 'assistant/message':
        // Text while a question waits must not clear the waiting state.
        if (!isTerminal(state) && state !== 'waiting') {
          state = 'running'
          activity = 'thinking'
        }
        break
      case 'tool/call': {
        const name = boundedTool(data?.name)
        tool = name
        if (name !== undefined && this.waitingTools.has(name.toLowerCase())) {
          state = 'waiting'
          activity = 'waiting'
        } else {
          state = 'running'
          activity = 'tool'
        }
        break
      }
      case 'tool/result':
        if (state === 'waiting') state = 'running'
        activity = 'thinking'
        tool = undefined
        break
      case 'turn/end':
        state = stateForTurnEnd(data?.reason)
        // Android can post a completion from the first terminal snapshot alone.
        if (deferSuccess && state === 'completed') state = 'running'
        activity = undefined
        tool = undefined
        break
      default:
        break
    }
    // A closed turn stays closed: late events of the same turn may only bump
    // updatedAt, never revive activity or rewrite the accepted outcome.
    if (existing !== undefined && isTerminal(existing.state) && event.type !== 'turn/start' && turn === existing.turn) {
      state = existing.state
      activity = existing.activity
      tool = existing.tool
      startedAt = existing.startedAt
    }

    // Refresh the display title only when a turn starts and the record has none:
    // the projection is cheap but the value cannot change within one turn.
    let title = sameTurn ? existing?.title : undefined
    if (title === undefined && this.readSessionTitle !== undefined) {
      try {
        title = boundedTitle(this.readSessionTitle(session))
      } catch {
        // A broken optional projection must not escape the Host event bus.
        title = undefined
      }
    }
    const next: TaskProgress = {
      sessionId,
      ...(parentSessionId === undefined ? {} : { parentSessionId }),
      ...(title === undefined ? {} : { title }),
      state, turn, step,
      ...(activity === undefined ? {} : { activity }),
      ...(tool === undefined ? {} : { tool }),
      startedAt,
      updatedAt: now,
    }
    this.tasks.set(sessionId, next)
    this.prune(now)
    this.schedule()
  }

  /** Finish only the held lead turn. Superseded or expired successes must not alert. */
  settleTeamTurn(sessionId: string, turn: number, state: 'completed' | 'idle'): void {
    if (this.disposed) return
    const task = this.tasks.get(sessionId)
    if (!task || task.turn !== turn || task.state !== 'running') return
    const now = this.now()
    this.tasks.set(sessionId, { ...task, state, updatedAt: now })
    this.prune(now)
    this.schedule()
  }

  /** Deterministic, bounded current view: attention first, then recency. */
  snapshot(): TaskProgressSnapshot {
    // A client may poll after the last event, so expiry is enforced on read
    // instead of only on the next observation.
    this.prune(this.now())
    const tasks = [...this.tasks.values()]
      .sort((a, b) => (STATE_ORDER[a.state] - STATE_ORDER[b.state]) || (b.updatedAt - a.updatedAt)
        || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0))
      .map(task => Object.freeze(task))
    return Object.freeze({ version: 1 as const, generatedAt: this.now(), tasks: Object.freeze(tasks) })
  }

  /** Listen for coalesced snapshots; returns the disposer. */
  subscribe(listener: (snapshot: TaskProgressSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Stop timers and drop listeners; later observations are ignored. */
  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    this.listeners.clear()
    this.tasks.clear()
  }

  private prune(now: number): void {
    for (const [sessionId, task] of this.tasks) {
      if (isSettled(task.state) && now - task.updatedAt > this.retentionMs) this.tasks.delete(sessionId)
    }
    if (this.tasks.size <= this.maxTasks) return
    const evictable = [...this.tasks.entries()].sort((a, b) => {
      const settled = Number(isSettled(b[1].state)) - Number(isSettled(a[1].state))
      return settled || a[1].updatedAt - b[1].updatedAt
    })
    for (const [sessionId] of evictable.slice(0, this.tasks.size - this.maxTasks)) this.tasks.delete(sessionId)
  }

  private schedule(): void {
    if (this.coalesceMs <= 0) {
      this.emit()
      return
    }
    if (this.timer !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.emit()
    }, this.coalesceMs)
    this.timer.unref?.()
  }

  private emit(): void {
    if (this.disposed) return
    const snapshot = this.snapshot()
    this.log?.('task-progress-emitted', { tasks: snapshot.tasks.length })
    for (const listener of [...this.listeners]) {
      try { listener(snapshot) } catch { /* One failing sink must not stop the others. */ }
    }
  }
}
