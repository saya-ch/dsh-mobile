import { OUTCOME_COALESCE_MS, OUTCOME_TTL_MS } from './contracts.js'
import type { ContextLike, PublicAgentLike, PublicSubagentsLike, PushReconcileResult, PushSource } from './contracts.js'
import { isPushRuntimeChild, isRuntimeTreeChild, pushRootAgent } from './ownership.js'

type Candidate = {
  source: PushSource
  timer?: ReturnType<typeof setTimeout> | undefined
  active: boolean
  /** The exact wait this response joined; cleared once that wait settles. */
  awaiting?: Promise<void> | undefined
}
type Emit = (source: PushSource) => void
const isCompletedGoalPhase = (phase: string | undefined): boolean => phase === 'complete'

export class OutcomeLifetimes {
  readonly #ctx: ContextLike
  readonly #emit: Emit
  readonly #pending = new Map<string, Candidate>()
  readonly #goals = new Map<string, { id: string; revision: number; phase: string }>()
  readonly #blockedTurns = new Map<string, { id: string; revision: number; turn: number }>()
  readonly #sent = new Map<string, number>()
  /**
   * One in-flight tree wait per exact live root object. The same Session id can be re-registered
   * as a different live root, so a replacement never joins the replaced root's wait. Each entry
   * removes itself on settlement and a late result only ever reaches `#pending`.
   */
  readonly #treeWaits = new WeakMap<PublicAgentLike, Promise<void>>()
  #closed = false

  constructor(ctx: ContextLike, emit: Emit) { this.#ctx = ctx; this.#emit = emit }

  onGoal(payload: any): void {
    const agent: PublicAgentLike | undefined = payload?.agent
    const change = payload?.change
    const goal = change?.goal
    const op = change?.operation
    if (!agent?.id || !change) return
    this.#cancel(agent.id)
    if (op === 'clear' || !goal) {
      this.#goals.delete(agent.id)
      return
    }
    const id = String(goal.id ?? change?.ref?.id ?? '')
    const revision = Number(goal.revision ?? change?.ref?.revision)
    if (!id || !Number.isFinite(revision)) return
    const record = { id, revision, phase: String(goal.phase ?? op ?? '') }
    this.#goals.set(agent.id, record)
    // `goal/changed` follows its durable goal/change append. Active continuation
    // rounds suppress ordinary responses; completed goals wait for turn/end.
    if (op === 'block') {
      const boundary = this.#ctx.sessionProjections?.stateOf?.(agent.session ?? agent, 'turnBoundary') as any
      const turn = boundary?.openTurnStartSeq != null && Number.isSafeInteger(boundary?.lastTurn) ? boundary.lastTurn as number : undefined
      if (turn !== undefined) this.#blockedTurns.set(agent.id, { id, revision, turn })
      this.#schedule(agent, 'goal', turn, { id, revision })
    }
  }

  onSessionEvent(session: PublicAgentLike, event: any): void {
    const type = event?.type
    const data = event?.data ?? event
    if (!session?.id || !data) return
    const id = session.id
    if (type === 'agent/inbox/inserted' || type === 'agent/inbox/spliced' || type === 'turn/start') {
      this.#cancel(id)
      return
    }
    if (type !== 'turn/end') return
    const reason = data.reason?.kind
    const blockedTurn = this.#blockedTurns.get(id)
    const closesBlockedTurn = blockedTurn?.turn === data.turn
    if (closesBlockedTurn) this.#blockedTurns.delete(id)
    if (closesBlockedTurn && ['completed', 'blocked', 'error'].includes(reason)) return
    if (reason === 'completed') {
      const observedGoal = this.#goals.get(id)
      const activeGoal = observedGoal?.phase === 'active' ? observedGoal : this.#projectedActiveGoal(session)
      if (observedGoal && isCompletedGoalPhase(observedGoal.phase)) {
        this.#schedule(session, 'goal', data.turn, { id: observedGoal.id, revision: observedGoal.revision })
        this.#goals.delete(id)
      } else if (!activeGoal) this.#schedule(session, 'response', data.turn)
    } else if (reason === 'blocked' || reason === 'error') {
      this.#schedule(session, 'failure', data.turn)
    }
    // aborted/user, max-tokens, interrupted, forked are intentionally silent.
  }

  #projectedActiveGoal(session: PublicAgentLike): { id: string; revision: number; phase: 'active' } | undefined {
    const state = this.#ctx.sessionProjections?.stateOf?.(session.session ?? session, 'goal') as any
    const goal = state?.current?.goal
    if (!goal || typeof goal.id !== 'string' || !Number.isSafeInteger(goal.revision) || goal.phase !== 'active') return undefined
    return { id: goal.id, revision: goal.revision, phase: 'active' }
  }

  onAgentError(_payload: unknown): void {
    // Agent errors are diagnostics. Only a live committed turn/end error is actionable.
  }

  reconcileLive(source: PushSource): PushReconcileResult {
    if (source.expiresAt <= Date.now()) return 'stale'
    if (this.#closed) return 'stale'
    const candidate = this.#pending.get(source.sourceId)
    if (!candidate) return 'unverifiable'
    return candidate.active ? 'eligible' : 'stale'
  }

  eligible(source: PushSource): boolean { return this.reconcileLive(source) === 'eligible' }

  /** Retires expired candidates and sent-dedupe records at their original TTL; returns how many were removed. */
  sweep(now: number = Date.now()): number {
    let removed = 0
    for (const [id, candidate] of this.#pending) {
      if (candidate.source.expiresAt > now) continue
      if (candidate.timer) { clearTimeout(candidate.timer); candidate.timer = undefined }
      this.#pending.delete(id)
      removed += 1
    }
    for (const [id, expiresAt] of this.#sent) {
      if (expiresAt > now) continue
      this.#sent.delete(id)
      removed += 1
    }
    return removed
  }

  close(): void {
    this.#closed = true
    for (const item of this.#pending.values()) if (item.timer) clearTimeout(item.timer)
    this.#pending.clear()
    // Tree waits are keyed weakly and remove themselves on settlement; `#closed` voids their callback.
    this.#blockedTurns.clear()
    this.#goals.clear()
    this.#sent.clear()
  }

  #schedule(agent: PublicAgentLike, category: PushSource['category'], turn?: number, goal?: { id: string; revision: number }): void {
    if (this.#closed || this.#isRuntimeChild(agent, category)) return
    const createdAt = Date.now()
    const goalKey = goal ? `${goal.id}:${goal.revision}` : ''
    const sourceId = `${category}:${agent.id}:${turn ?? 'goal'}:${goalKey}`
    if (this.#sent.has(sourceId) || this.#pending.has(sourceId)) return
    const source: PushSource = {
      sourceId, sessionId: agent.id, targetSessionId: this.#root(agent).id, category,
      createdAt, expiresAt: createdAt + OUTCOME_TTL_MS, lifetime: 'committed',
      ...(turn === undefined ? {} : { turn }), ...(goal === undefined ? {} : { goal }),
    }
    const candidate: Candidate = { source, active: true }
    candidate.timer = setTimeout(() => {
      candidate.timer = undefined
      if (this.#closed || !candidate.active) return
      // Only an ordinary response waits for the live tree to settle; a request or failure never does.
      const held = category === 'response' ? this.#holdForTreeWork(agent) : undefined
      if (held === undefined) this.#commit(candidate)
      else candidate.awaiting = held
    }, OUTCOME_COALESCE_MS)
    this.#pending.set(sourceId, candidate)
  }

  #commit(candidate: Candidate): void {
    // Sent records keep their original expiry; the maintenance sweep reclaims them, not a per-record timer.
    this.#sent.set(candidate.source.sourceId, candidate.source.expiresAt)
    this.#emit(candidate.source)
  }

  /**
   * Join the optional tree wait for an ordinary response's live root and return the exact wait it
   * joined, or undefined to keep the legacy coalesce: the service may be absent, the Agent may not
   * be live, or the call may throw. One wait and one callback per live root object, so a stuck
   * wait never collects a callback per candidate.
   */
  #holdForTreeWork(agent: PublicAgentLike): Promise<void> | undefined {
    try {
      const service = this.#ctx.get?.('subagents') as PublicSubagentsLike | undefined
      if (typeof service?.waitForTreeWork !== 'function') return undefined
      // The runtime demands the exact live Agent; a `session/event` subject is Session-shaped.
      const live = this.#ctx.agents?.get?.(agent.id)
      if (live === undefined) return undefined
      let wait = this.#treeWaits.get(live)
      if (wait === undefined) {
        // Keep the receiver: the runtime reads its manager through `this`. A rejection releases
        // the held responses along the legacy path instead of propagating.
        wait = Promise.resolve(service.waitForTreeWork(live)).then(() => undefined, () => undefined)
        this.#treeWaits.set(live, wait)
        const settled = wait
        void wait.then(() => this.#treeSettled(live, settled))
      }
      return wait
    } catch { return undefined }
  }

  /** Release only the responses that joined this exact wait once it settles, each rechecked first. */
  #treeSettled(live: PublicAgentLike, settled: Promise<void>): void {
    if (this.#treeWaits.get(live) === settled) this.#treeWaits.delete(live)
    if (this.#closed) return
    // Only a candidate still pending that joined this exact wait is released: a superseded one was
    // cancelled, a swept one is gone, and a replacement root's candidate waits on its own token.
    // One that outlived its TTL must not notify late.
    for (const [id, candidate] of this.#pending) {
      if (candidate.awaiting !== settled) continue
      candidate.awaiting = undefined
      if (candidate.source.expiresAt <= Date.now()) { this.#pending.delete(id); continue }
      this.#commit(candidate)
    }
  }

  #cancel(sessionId: string): void {
    this.#blockedTurns.delete(sessionId)
    for (const [id, candidate] of this.#pending) {
      if (candidate.source.sessionId !== sessionId) continue
      clearTimeout(candidate.timer)
      candidate.active = false
      this.#pending.delete(id)
    }
  }
  #isRuntimeChild(agent: PublicAgentLike, category: PushSource['category']): boolean {
    if (isPushRuntimeChild(this.#ctx.agents, agent)) return true
    // Only an ordinary response consults the runtime tree root: an intermediate team turn is
    // not a lead answer even when its creator is offline. Other categories keep their rules.
    return category === 'response' && isRuntimeTreeChild(this.#ctx, agent)
  }
  #root(agent: PublicAgentLike): PublicAgentLike {
    return pushRootAgent(this.#ctx.agents, agent)
  }
}
