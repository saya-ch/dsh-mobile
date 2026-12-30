import { z } from 'zod'
import type { ContextLike, PublicAgentLike, PublicProjectionDefinition, PublicProjectionSnapshot, PublicSessionObservation, PushSource } from './contracts.js'

export type PushReconcileResult = 'eligible' | 'stale' | 'unverifiable'

const TURN_REASONS = ['completed', 'error', 'blocked', 'aborted', 'max-tokens', 'interrupted', 'forked', 'other'] as const
const GOAL_OPERATIONS = ['create', 'edit', 'pause', 'resume', 'complete', 'block', 'clear'] as const
const GOAL_PHASES = ['active', 'paused', 'blocked', 'complete', 'cleared'] as const

const turnEndSchema = z.object({
  turn: z.number().int().nonnegative(),
  reason: z.enum(TURN_REASONS),
}).strict()
const goalChangeSchema = z.object({
  id: z.string().min(1),
  revision: z.number().int().nonnegative(),
  phase: z.enum(GOAL_PHASES),
  operation: z.enum(GOAL_OPERATIONS),
  turn: z.number().int().nonnegative(),
  openTurn: z.boolean(),
}).strict()
export const mobilePushLifecycleSchema = z.object({
  latestTurn: z.number().int().nonnegative(),
  openTurn: z.number().int().nonnegative().nullable(),
  lastTurnEnd: turnEndSchema.nullable(),
  latestGoalChange: goalChangeSchema.nullable(),
}).strict()

export interface MobilePushLifecycleState {
  readonly latestTurn: number
  readonly openTurn: number | null
  readonly lastTurnEnd: { readonly turn: number; readonly reason: typeof TURN_REASONS[number] } | null
  readonly latestGoalChange: {
    readonly id: string
    readonly revision: number
    readonly phase: typeof GOAL_PHASES[number]
    readonly operation: typeof GOAL_OPERATIONS[number]
    readonly turn: number
    readonly openTurn: boolean
  } | null
}

export const MOBILE_PUSH_LIFECYCLE_KEY = 'mobilePushLifecycle' as const

const INITIAL_STATE: MobilePushLifecycleState = {
  latestTurn: 0,
  openTurn: null,
  lastTurnEnd: null,
  latestGoalChange: null,
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const safeNumber = (value: unknown): number | undefined => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : undefined

/** Wire-visible verification metadata only; it stores no message text or diagnostics. */
export const mobilePushLifecycleProjectionDefinition = {
  key: MOBILE_PUSH_LIFECYCLE_KEY,
  stateSchema: mobilePushLifecycleSchema,
  init: (_header: unknown, _inheritedEventCount: unknown): MobilePushLifecycleState => INITIAL_STATE,
  apply(state: MobilePushLifecycleState, event: unknown): MobilePushLifecycleState {
    if (!isRecord(event)) return state
    const data = isRecord(event.data) ? event.data : undefined
    if (!data) return state
    if (event.type === 'turn/start') {
      const turn = safeNumber(data.turn)
      if (turn === undefined) return state
      return { ...state, latestTurn: turn, openTurn: turn, lastTurnEnd: null }
    }
    if (event.type === 'turn/end') {
      const turn = safeNumber(data.turn)
      const reasonData = isRecord(data.reason) ? data.reason : undefined
      const rawReason = reasonData?.kind
      if (turn === undefined || typeof rawReason !== 'string') return state
      const reason = (TURN_REASONS as readonly string[]).includes(rawReason) ? rawReason as typeof TURN_REASONS[number] : 'other'
      return { ...state, latestTurn: turn, openTurn: null, lastTurnEnd: { turn, reason } }
    }
    if (event.type !== 'goal/change') return state
    const rawOperation = data.operation
    if (typeof rawOperation !== 'string' || !(GOAL_OPERATIONS as readonly string[]).includes(rawOperation)) return state
    const operation = rawOperation as typeof GOAL_OPERATIONS[number]
    const goal = isRecord(data.goal) ? data.goal : undefined
    const cleared = isRecord(data.cleared) ? data.cleared : undefined
    const goalId = goal?.id
    const clearedId = cleared?.id
    const id = typeof goalId === 'string' ? goalId : typeof clearedId === 'string' ? clearedId : undefined
    const revision = safeNumber(goal?.revision ?? cleared?.revision)
    const phaseValue = operation === 'clear' ? 'cleared' : goal?.phase
    if (!id || revision === undefined || typeof phaseValue !== 'string' || !(GOAL_PHASES as readonly string[]).includes(phaseValue)) return state
    const phase = phaseValue as typeof GOAL_PHASES[number]
    return {
      ...state,
      latestGoalChange: {
        id,
        revision,
        phase,
        operation,
        turn: state.latestTurn,
        openTurn: state.openTurn !== null,
      },
    }
  },
  wire: {
    viewSchema: mobilePushLifecycleSchema,
    view: (state: MobilePushLifecycleState): MobilePushLifecycleState => state,
  },
  stateVersion: 1,
} satisfies PublicProjectionDefinition<MobilePushLifecycleState, MobilePushLifecycleState>

function projectionSnapshot(ctx: ContextLike, agent: PublicAgentLike): PublicProjectionSnapshot | undefined {
  try {
    return ctx.sessionProjections?.snapshot?.(agent.session ?? agent)
  } catch {
    return undefined
  }
}

function liveInboxLane(agent: PublicAgentLike | undefined, lane: 'nextTurn' | 'nextStep'): readonly unknown[] | undefined {
  try {
    const queue = agent?.inbox?.[lane]
    return Array.isArray(queue) ? queue : undefined
  } catch {
    // Host queue getters can throw when their underlying projection has stopped.
    return undefined
  }
}

function inboxContains({ values, meta }: PublicProjectionSnapshot, predicate: (message: unknown) => boolean, agent?: PublicAgentLike): boolean | undefined {
  const inboxFailed = meta?.inbox?.error
  // Failed projections can serve an old prefix. A readable live match still counts, but not an empty live read.
  const inbox = !inboxFailed && isRecord(values.inbox) ? values.inbox : undefined
  const projected = [inbox?.['next-turn'], inbox?.['next-step']]
  const completeProjection = projected.every(Array.isArray)
  if (completeProjection && projected.some(queue => queue.some(predicate))) return true
  const liveTurn = liveInboxLane(agent, 'nextTurn')
  if (liveTurn?.some(predicate)) return true
  const liveStep = liveInboxLane(agent, 'nextStep')
  if (liveStep?.some(predicate)) return true
  return !inboxFailed && (completeProjection || (liveTurn && liveStep)) ? false : undefined
}

function isAnsweredQuestionReply(source: unknown): source is { kind: 'user-question-reply'; outcome: 'answered'; callId?: unknown } {
  return isRecord(source) && source.kind === 'user-question-reply' && source.outcome === 'answered'
}

function admittingContains(value: unknown, predicate: (message: unknown) => boolean): boolean | undefined {
  // Require both arrays, but settlement records are not pending reply evidence.
  if (!isRecord(value) || !Array.isArray(value.admitting) || !Array.isArray(value.settled)) return undefined
  if (!value.admitting.every(message => {
    if (!isRecord(message) || typeof message.id !== 'string') return false
    const source = message.source
    if (!isRecord(source) || typeof source.kind !== 'string' || !source.kind) return false
    return !isAnsweredQuestionReply(source) || (typeof source.callId === 'string' && source.callId.length > 0)
  })) return undefined
  return value.admitting.some(predicate)
}

function lifecycle({ values, meta }: PublicProjectionSnapshot): MobilePushLifecycleState | undefined {
  if (meta?.[MOBILE_PUSH_LIFECYCLE_KEY]?.error) return undefined
  const parsed = mobilePushLifecycleSchema.safeParse(values[MOBILE_PUSH_LIFECYCLE_KEY])
  return parsed.success ? parsed.data : undefined
}

function verifyQuestion(source: PushSource, snapshot: PublicProjectionSnapshot, agent?: PublicAgentLike): PushReconcileResult {
  const { values, meta } = snapshot
  const callId = source.callId
  if (typeof callId !== 'string' || !callId) return 'unverifiable'
  const isAnswer = (message: unknown): boolean => isRecord(message)
    && isAnsweredQuestionReply(message.source) && message.source.callId === callId
  const replyQueued = inboxContains(snapshot, isAnswer, agent)
  if (replyQueued) return 'stale'
  // A reply may have left the queue but not yet reached the Session log as a user message.
  const replyAdmitting = meta?.admitting?.error ? undefined
    : 'admitting' in values ? admittingContains(values.admitting, isAnswer) : false
  if (replyAdmitting) return 'stale'
  if (replyQueued === undefined || meta?.userQuestions?.error) return 'unverifiable'
  const view = isRecord(values.userQuestions) ? values.userQuestions : undefined
  const activeItems = Array.isArray(view?.active) ? view.active as unknown[] : undefined
  const settledItems = Array.isArray(view?.settled) ? view.settled as unknown[] : undefined
  if (!activeItems || !settledItems) return 'unverifiable'
  const active = activeItems.find((item): item is Record<string, unknown> => isRecord(item) && item.callId === callId)
  if (active) {
    if (active.state !== 'open' && active.state !== 'continued') return 'stale'
    if (replyAdmitting === undefined) return 'unverifiable'
    const state = lifecycle(snapshot)
    const turn = safeNumber(source.turn)
    if (turn === undefined || !state) return 'unverifiable'
    if (state.latestTurn < turn) return 'unverifiable'
    return 'eligible'
  }
  return settledItems.some(item => isRecord(item) && item.callId === callId) ? 'stale' : 'unverifiable'
}

function verifyOutcome(source: PushSource, snapshot: PublicProjectionSnapshot, agent?: PublicAgentLike): PushReconcileResult {
  const turn = safeNumber(source.turn)
  if (turn === undefined) return 'unverifiable'
  const queuedInput = inboxContains(snapshot, message => message !== undefined && message !== null, agent)
  if (queuedInput === undefined) return 'unverifiable'
  if (queuedInput) return 'stale'
  const state = lifecycle(snapshot)
  if (!state) return 'unverifiable'
  if (state.latestTurn > turn) return 'stale'
  if (state.latestTurn < turn) return 'unverifiable'
  const ended = state.lastTurnEnd
  if (!ended || ended.turn !== turn) return 'unverifiable'
  const cause = state.latestGoalChange
  if (source.category === 'response') {
    if (ended.reason !== 'completed') return 'stale'
    if (cause?.turn === turn) {
      if (cause.operation === 'complete' || cause.operation === 'block') return 'stale'
      if (snapshot.meta?.goal?.error) return 'unverifiable'
      const goalEnvelope = isRecord(snapshot.values.goal) ? snapshot.values.goal : undefined
      const currentGoal = isRecord(goalEnvelope?.goal) ? goalEnvelope.goal : undefined
      if (currentGoal?.phase === 'active') return 'stale'
    }
    return 'eligible'
  }
  if (source.category === 'failure') {
    if (ended.reason !== 'error' && ended.reason !== 'blocked') return 'stale'
    if (cause?.turn === turn && cause.operation === 'block') return 'stale'
    return 'eligible'
  }
  return 'unverifiable'
}

function verifyGoal(source: PushSource, snapshot: PublicProjectionSnapshot): PushReconcileResult {
  const { values, meta } = snapshot
  const identity = source.goal
  if (!identity || meta?.goal?.error) return 'unverifiable'
  const goalEnvelope = isRecord(values.goal) ? values.goal : undefined
  const goalView = isRecord(goalEnvelope?.goal) ? goalEnvelope.goal : undefined
  if (!goalView) return values.goal === null ? 'stale' : 'unverifiable'
  if (goalView.id !== identity.id || goalView.revision !== identity.revision) return 'stale'
  const phase = goalView.phase
  if (phase !== 'complete' && phase !== 'blocked') return 'stale'
  const state = lifecycle(snapshot)
  if (!state) return 'unverifiable'
  const cause = state.latestGoalChange
  if (!cause) return 'unverifiable'
  if (cause.id !== identity.id || cause.revision !== identity.revision || cause.phase !== phase) return 'stale'
  const sourceTurn = safeNumber(source.turn)
  if (sourceTurn === undefined) {
    if (cause.operation !== 'block') return 'unverifiable'
    if (state.latestTurn !== cause.turn || state.openTurn !== null) return 'stale'
    return 'eligible'
  }
  if (state.latestTurn > sourceTurn) return 'stale'
  if (state.latestTurn < sourceTurn || cause.turn > sourceTurn) return 'unverifiable'
  if (phase === 'blocked') {
    if (cause.operation !== 'block' || cause.turn !== sourceTurn) return 'stale'
    if (state.openTurn === sourceTurn) return 'eligible'
    const ended = state.lastTurnEnd
    return ended?.turn === sourceTurn && (ended.reason === 'completed' || ended.reason === 'blocked' || ended.reason === 'error') ? 'eligible' : 'unverifiable'
  }
  if (cause.operation !== 'complete') return 'stale'
  const ended = state.lastTurnEnd
  return ended?.turn === sourceTurn && ended.reason === 'completed' ? 'eligible' : 'unverifiable'
}

export class PushReconciler {
  readonly #ctx: ContextLike

  constructor(ctx: ContextLike) { this.#ctx = ctx }

  registerProjection(): () => void {
    const dispose = this.#ctx.sessionProjections?.register?.(mobilePushLifecycleProjectionDefinition)
    if (typeof dispose !== 'function') throw new Error('public session projection registration unavailable')
    return dispose
  }

  async reconcile(source: PushSource, liveProof: PushReconcileResult): Promise<PushReconcileResult> {
    if (source.expiresAt <= Date.now()) return 'stale'
    if (liveProof !== 'unverifiable') return liveProof
    if (source.category === 'plan' || source.category === 'approval') return 'unverifiable'
    if (source.category === 'question' && !source.callId) return 'unverifiable'
    const agent = this.#ctx.agents?.get?.(source.sessionId)
    if (agent) {
      const snapshot = projectionSnapshot(this.#ctx, agent)
      return snapshot?.values ? this.#verify(source, snapshot, agent) : 'unverifiable'
    }
    let observation: PublicSessionObservation | undefined
    let result: PushReconcileResult = 'unverifiable'
    try {
      observation = await this.#ctx.sessionQuery?.observeSession?.(source.sessionId, { projectionMode: 'all' })
      const snapshot = observation?.projections
      if (snapshot?.values) result = this.#verify(source, snapshot, undefined)
    } catch (error: unknown) {
      result = isRecord(error) && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND' ? 'stale' : 'unverifiable'
    } finally {
      try { observation?.[Symbol.dispose]() } catch { result = 'unverifiable' }
    }
    return source.expiresAt <= Date.now() ? 'stale' : result
  }

  #verify(source: PushSource, snapshot: PublicProjectionSnapshot, agent?: PublicAgentLike): PushReconcileResult {
    if (source.expiresAt <= Date.now()) return 'stale'
    if (source.category === 'question') return verifyQuestion(source, snapshot, agent)
    if (source.category === 'goal') return verifyGoal(source, snapshot)
    return verifyOutcome(source, snapshot, agent)
  }
}
