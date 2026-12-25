/**
 * Host-side task-completion fan-out for phone notifications.
 *
 * A completed root turn can be an intermediate team handoff. Consult the
 * optional subagent runtime before publishing success to either Android path:
 * both the task event and the progress snapshot can trigger a notification.
 *
 * Phones still render the final notification locally, but the event carries an
 * optional, already-bounded title/body derived from the Session title and the
 * turn's first non-empty assistant line. The Android background service uses
 * that text when present and falls back to its localized strings when the
 * fields are absent, so older Apps that ignore the new fields keep working.
 */

import type { TaskProgressSnapshot, TaskProgressTracker } from './task-progress.js'
import { OUTCOME_TTL_MS } from './mobile-push/contracts.js'
import { createTeamWaiter, queuesNewTurn } from './team-work.js'
import { boundedSensitiveText } from './sensitive-text.js'

/** A completed root turn worth announcing on paired phones. */
export interface TaskCompletionEvent {
  readonly sessionId: string
  readonly turn: number
  /** Bounded Session title; present only with a bounded body. */
  readonly title?: string
  /** Bounded first non-empty assistant line of the turn; present only with a title. */
  readonly body?: string
}

/** Minimal session shape read off the `session/event` bus. */
export interface TaskEventSession {
  readonly id: unknown
  readonly header?: { readonly parentSession?: unknown } | null | undefined
}

/**
 * Minimal turn event shape read off the `session/event` bus. Fields stay
 * unknown here and are validated at runtime below so this module never
 * depends on the harness session packages.
 */
export interface TaskTurnEvent {
  readonly type: string
  readonly data?: unknown
}

/** Structural slice of the Host context this module needs (keeps tests cordis-free). */
export interface TaskEventContext {
  get?: (name: string) => unknown
  on(event: 'session/event', handler: (session: TaskEventSession, event: TaskTurnEvent) => void): () => void
}

export interface TaskEventWatcherOptions {
  /** Feed the same completion decision to Android's independent progress renderer. */
  readonly progress?: Pick<TaskProgressTracker, 'observe' | 'settleTeamTurn'>
  /** Trailing debounce per session that merges turn-boundary bursts. */
  readonly debounceMs?: number
  readonly onTaskCompleted: (event: TaskCompletionEvent) => void
  /** Read the Session's display title (normally `sessionProjections.stateOf(session, 'title')`). */
  readonly readSessionTitle?: ((session: TaskEventSession) => unknown) | undefined
  readonly log?: (event: string, fields: Readonly<Record<string, string | number | boolean>>) => void
}

export const TASK_EVENT_DEBOUNCE_MS = 1_000

/**
 * Wire bounds for the optional title/body. They mirror the Android bridge
 * policy constants (`NativeBridgePolicy.TASK_NOTIFICATION_TITLE_CHARS` = 80,
 * `TASK_NOTIFICATION_BODY_CHARS` = 200) so the App never truncates a plugin
 * value again with a different unit.
 */
export const TASK_ANNOUNCEMENT_LIMITS = Object.freeze({
  title: 80,
  body: 200,
} as const)

/** Bound the notification watcher's per-session history, independent of active timers. */
const MAX_TRACKED_SESSIONS = 128

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function turnNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function remember<T>(entries: Map<string, T>, id: string, value: T): void {
  entries.delete(id)
  entries.set(id, value)
  if (entries.size > MAX_TRACKED_SESSIONS) {
    const oldest = entries.keys().next()
    if (!oldest.done) entries.delete(oldest.value)
  }
}

/**
 * The completion text and the live progress title share one rule set, because
 * both reach a lock screen: see {@link boundedSensitiveText}.
 */
const boundedText = boundedSensitiveText

/**
 * Build the optional wire text. Both fields are present or both are absent:
 * a title without a body (or vice versa) would make the App mix plugin text
 * with its fixed fallback strings.
 */
export function taskAnnouncementText(
  title: unknown,
  body: unknown,
): { readonly title: string; readonly body: string } | undefined {
  const boundedTitle = boundedText(title, TASK_ANNOUNCEMENT_LIMITS.title)
  const boundedBody = boundedText(body, TASK_ANNOUNCEMENT_LIMITS.body)
  if (boundedTitle === undefined || boundedBody === undefined) return undefined
  return Object.freeze({ title: boundedTitle, body: boundedBody })
}

/** Extract the concatenated text parts of an assistant message event. */
export function assistantMessageText(event: TaskTurnEvent): string | undefined {
  const data = record(event.data)
  const message = record(data?.message)
  const content = message?.content
  if (typeof content === 'string') return content === '' ? undefined : content
  if (!Array.isArray(content)) return undefined
  let text = ''
  for (const part of content) {
    const block = record(part)
    if (block?.type === 'text' && typeof block.text === 'string') text += block.text
  }
  return text === '' ? undefined : text
}

function firstNonEmptyLine(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  for (const line of value.split(/\r\n|\r|\n/gu)) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return undefined
}

function sessionTitle(
  reader: ((session: TaskEventSession) => unknown) | undefined,
  session: TaskEventSession,
): string | undefined {
  if (reader === undefined) return undefined
  try {
    const value = reader(session)
    return typeof value === 'string' && value.trim() !== '' ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Subscribe to completed root turns. Subagent turns are skipped so one task
 * announces once, and rapid turn boundaries collapse into a single event.
 * Returns a disposer that also drops pending debounces.
 */
export function watchTaskCompletions(ctx: TaskEventContext, options: TaskEventWatcherOptions): () => void {
  const debounceMs = options.debounceMs ?? TASK_EVENT_DEBOUNCE_MS
  type Pending = {
    event: TaskCompletionEvent
    expiresAt: number
    timer: ReturnType<typeof setTimeout>
    awaiting: Promise<void> | undefined
    debounced: boolean
  }
  const pending = new Map<string, Pending>()
  const settleProgress = ({ sessionId, turn }: TaskCompletionEvent, state: 'completed' | 'idle'): void => {
    // A failed widget update must not drop the independent completion stream.
    try { options.progress?.settleTeamTurn(sessionId, turn, state) } catch { /* best effort */ }
  }
  const observeProgress = (session: TaskEventSession, event: TaskTurnEvent, deferSuccess?: boolean): void => {
    // A failed widget update must not drop the independent completion stream or escape onto the Host bus.
    try { options.progress?.observe(session, event, deferSuccess) } catch { /* best effort */ }
  }
  const cancelPending = (sessionId: string, settle = true): void => {
    const item = pending.get(sessionId)
    if (!item) return
    clearTimeout(item.timer)
    pending.delete(sessionId)
    if (settle && item.awaiting) settleProgress(item.event, 'idle')
  }
  const announce = (item: Pending): void => {
    const { sessionId, turn } = item.event
    // Progress subscribers can start another turn synchronously. Timers may
    // also fire long after a wait settled if the host went to sleep.
    if (pending.get(sessionId) !== item) return
    clearTimeout(item.timer)
    pending.delete(sessionId)
    if (Date.now() >= item.expiresAt) return
    try { options.onTaskCompleted(item.event) } catch { return }
    try { options.log?.('task-completed-announced', { sessionId, turn }) } catch { /* diagnostics only */ }
  }
  const waitForTeam = createTeamWaiter(ctx, (id, token) => {
    const item = pending.get(id)
    if (item?.awaiting !== token) return
    if (Date.now() >= item.expiresAt) return cancelPending(id)
    item.awaiting = undefined
    settleProgress(item.event, 'completed')
    if (item.debounced) announce(item)
  })
  // Remember the first assistant line only until the turn closes. Keep a bounded
  // turn marker afterwards so a delayed or duplicate end cannot alert again.
  type TurnMark = { turn: number | undefined; ended: boolean; line?: string }
  const turnMarks = new Map<string, TurnMark>()
  const disposeListener = ctx.on('session/event', (session, event) => {
    if (session.header?.parentSession != null) {
      observeProgress(session, event)
      return
    }
    const sessionId = String(session.id)
    // A delayed event of an older turn can neither clobber nor re-announce the latest one.
    const data = record(event.data)
    const numbered = turnNumber(data?.turn)
    const seen = turnMarks.get(sessionId)
    const previous = seen?.turn ?? pending.get(sessionId)?.event.turn
    if (numbered !== undefined && previous !== undefined && numbered < previous) return
    const known = numbered ?? previous
    const turn = known ?? 0
    if (event.type === 'turn/start') {
      // A retry supersedes the old attempt without publishing a transient idle state.
      cancelPending(sessionId, false)
    } else if (queuesNewTurn(event)) cancelPending(sessionId)
    // This turn is already closed even though Android still shows its team as
    // running. Late tool or text events cannot reopen it or supply a new preview.
    const held = pending.get(sessionId)
    if (held && event.type !== 'turn/end') {
      if (turn <= held.event.turn) return
      const activatesWork = event.type === 'step/start' || event.type === 'assistant/message'
        || event.type === 'tool/call' || event.type === 'tool/result'
      cancelPending(sessionId, !activatesWork) // A later turn is already visible even if its start was missed.
    }
    if (event.type !== 'turn/end') {
      const mark = event.type === 'turn/start' || !seen || seen.turn !== known ? { turn: known, ended: false } : seen
      if (event.type === 'assistant/message' && !mark.ended && mark.line === undefined) {
        const line = firstNonEmptyLine(assistantMessageText(event))
        if (line !== undefined) mark.line = line
      }
      if (mark !== seen) remember(turnMarks, sessionId, mark)
      observeProgress(session, event)
      return
    }
    const completed = data?.reason === 'completed' || record(data?.reason)?.kind === 'completed'
    // Don't deduplicate two unknown legacy turns as if they were both turn zero.
    if (completed && (held?.event.turn === turn || (seen?.ended && seen.turn === turn))) return
    remember(turnMarks, sessionId, { turn: known, ended: true })
    cancelPending(sessionId, false)
    // Without any known turn there is nothing to hold: announce like an ordinary completion.
    const awaiting = completed && known !== undefined ? waitForTeam(sessionId) : undefined
    observeProgress(session, event, awaiting !== undefined)
    if (!completed) return
    const announcement = taskAnnouncementText(
      sessionTitle(options.readSessionTitle, session),
      seen?.turn === known ? seen?.line : undefined,
    )
    const item: Pending = {
      event: Object.freeze({ sessionId, turn, ...announcement }),
      expiresAt: Date.now() + OUTCOME_TTL_MS,
      awaiting,
      debounced: false,
      timer: setTimeout(() => {
        item.debounced = true
        if (!item.awaiting) return announce(item)
        // Do not retain bounded lock-screen text indefinitely if the team never settles.
        item.timer = setTimeout(() => cancelPending(sessionId), Math.max(0, item.expiresAt - Date.now()))
        item.timer.unref?.()
      }, debounceMs),
    }
    pending.set(sessionId, item)
  })
  return () => {
    disposeListener()
    for (const item of pending.values()) clearTimeout(item.timer)
    pending.clear()
    turnMarks.clear()
  }
}

/** Receives fanned-out completion events (normally a mobile gateway). */
export interface TaskEventSink {
  broadcastTaskEvent(event: TaskCompletionEvent): void
}

/** Optional second channel for live progress; sinks that do not implement it are skipped. */
export interface TaskProgressSink {
  broadcastTaskProgress(snapshot: TaskProgressSnapshot): void
}

/** One subscription feeding every live gateway; gateways register on start. */
export class TaskEventHub {
  private readonly sinks = new Set<TaskEventSink>()
  private latestProgress: TaskProgressSnapshot | undefined

  /**
   * Register a sink; returns its disposer.
   *
   * A gateway created after the last progress change still needs the current
   * view, so the cached snapshot is replayed into a progress-capable sink on
   * registration instead of waiting for the next event.
   */
  add(sink: TaskEventSink): () => void {
    this.sinks.add(sink)
    const progress = this.latestProgress
    if (progress !== undefined) {
      try { (sink as TaskEventSink & Partial<TaskProgressSink>).broadcastTaskProgress?.(progress) } catch {
        /* A failing gateway must not break its siblings. */
      }
    }
    return () => { this.sinks.delete(sink) }
  }

  /** Fan out to a snapshot so a failing sink cannot break its siblings. */
  broadcast(event: TaskCompletionEvent): void {
    for (const sink of [...this.sinks]) {
      try { sink.broadcastTaskEvent(event) } catch { /* A failing gateway must not break its siblings. */ }
    }
  }

  /** Cache and fan out live progress; sinks without the channel ignore it. */
  broadcastProgress(snapshot: TaskProgressSnapshot): void {
    this.latestProgress = snapshot
    for (const sink of [...this.sinks]) {
      try { (sink as TaskEventSink & Partial<TaskProgressSink>).broadcastTaskProgress?.(snapshot) } catch {
        /* A failing gateway must not break its siblings. */
      }
    }
  }

  /** Visible for tests. */
  get size(): number {
    return this.sinks.size
  }
}
