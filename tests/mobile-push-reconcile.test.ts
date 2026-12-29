import { describe, expect, it } from 'vitest'
import type { ContextLike, PublicInboxLike, PublicProjectionSnapshot, PushSource } from '../src/mobile-push/contracts.js'
import type { PushReconcileResult } from '../src/mobile-push/reconcile.js'
import {
  MOBILE_PUSH_LIFECYCLE_KEY,
  PushReconciler,
  mobilePushLifecycleProjectionDefinition,
} from '../src/mobile-push/reconcile.js'

function lifecycleState(latestTurn = 1) {
  let state = mobilePushLifecycleProjectionDefinition.init({}, 0)
  for (let turn = 1; turn <= latestTurn; turn++) {
    state = mobilePushLifecycleProjectionDefinition.apply(state, { type: 'turn/start', data: { turn } })
    state = mobilePushLifecycleProjectionDefinition.apply(state, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
  }
  return state
}

interface AdmissionCase {
  label: string
  overrides: Record<string, unknown>
  category?: 'question' | 'response'
  meta?: PublicProjectionSnapshot['meta']
  expected: PushReconcileResult
}

describe('public push reconciliation', () => {
  describe('live inbox evidence', () => {
    const callId = 'call-1'
    const sessionId = 'session-1'
    const queuedReply = {
      id: 'reply-1',
      role: 'user',
      source: { kind: 'user-question-reply', callId, outcome: 'answered' },
      content: [{ type: 'text', text: 'answer' }],
    }
    const emptyInbox = { nextTurn: [], nextStep: [] }
    const failedFold = { seq: 6, stateVersion: 1, registered: true, error: true }
    function stopped(): never { throw new Error('inbox fold stopped') }
    const stoppedInbox = { get nextTurn() { return stopped() }, get nextStep() { return stopped() } }
    const cases: { label: string; inbox: PublicInboxLike; replyAdmitting?: boolean; projectionFailed?: boolean; expected: PushReconcileResult }[] = [
      { label: 'retires an answer in the live inbox when the projected queues are empty', inbox: { ...emptyInbox, nextTurn: [queuedReply] }, expected: 'stale' },
      { label: 'retires an exact live next-turn answer despite a failed inbox prefix', inbox: { ...emptyInbox, nextTurn: [queuedReply] }, projectionFailed: true, expected: 'stale' },
      { label: 'retires an exact live next-step answer even if the other lane throws', inbox: { get nextTurn() { return stopped() }, nextStep: [queuedReply] }, projectionFailed: true, expected: 'stale' },
      { label: 'does not prove freshness from empty live lanes after an inbox fold failure', inbox: emptyInbox, projectionFailed: true, expected: 'unverifiable' },
      { label: 'retains an admitting answer when both live queue getters throw', inbox: stoppedInbox, projectionFailed: true, replyAdmitting: true, expected: 'stale' },
      { label: 'defers without positive evidence when both live queue getters throw', inbox: stoppedInbox, projectionFailed: true, expected: 'unverifiable' },
      { label: 'uses healthy projected queues even if the live queue getters throw', inbox: stoppedInbox, expected: 'eligible' },
      { label: 'uses an admitting answer when the live getters fail without a queue projection error', inbox: stoppedInbox, replyAdmitting: true, expected: 'stale' },
    ]

    it.each(cases)('$label', async ({ inbox, replyAdmitting, projectionFailed, expected }) => {
      const agent = { id: sessionId, session: { id: sessionId }, inbox }
      const ctx: ContextLike = {
        on: () => undefined,
        agents: { get: id => id === sessionId ? agent : undefined },
        sessionProjections: {
          snapshot: () => ({ asOfSeq: 8, values: {
            userQuestions: { active: [{ callId, state: 'continued' }], settled: [] },
            inbox: { 'next-turn': [], 'next-step': [] },
            admitting: { admitting: replyAdmitting ? [queuedReply] : [], settled: [] },
            [MOBILE_PUSH_LIFECYCLE_KEY]: lifecycleState(),
          }, ...(projectionFailed ? { meta: { inbox: failedFold }, error: new Error('inbox fold stopped') } : {}) }),
        },
      }
      const source: PushSource = {
        sourceId: `request:${sessionId}:question:${callId}`,
        sessionId,
        targetSessionId: sessionId,
        category: 'question',
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        lifetime: 'live',
        turn: 1,
        callId,
      }

      await expect(new PushReconciler(ctx).reconcile(source, 'unverifiable')).resolves.toBe(expected)
    })
  })

  it('keeps a current continued question eligible after later turns but rejects a future source turn', async () => {
    const callId = 'call-continued'
    const sessionId = 'session-cold'
    let disposals = 0
    const observation = {
      source: 'prepared' as const,
      projections: { asOfSeq: 8, values: {
        userQuestions: { active: [{ callId, state: 'continued' }], settled: [] },
        inbox: { 'next-turn': [], 'next-step': [] },
        [MOBILE_PUSH_LIFECYCLE_KEY]: lifecycleState(2),
      } },
      [Symbol.dispose]: () => { disposals++ },
    }
    const ctx: ContextLike = {
      on: () => undefined,
      agents: { get: () => undefined },
      sessionQuery: { observeSession: async () => observation },
    }
    const source: PushSource = {
      sourceId: `request:${sessionId}:question:${callId}`,
      sessionId,
      targetSessionId: sessionId,
      category: 'question',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      lifetime: 'live',
      turn: 1,
      callId,
    }
    const reconciler = new PushReconciler(ctx)

    await expect(reconciler.reconcile(source, 'unverifiable')).resolves.toBe('eligible')
    await expect(reconciler.reconcile({ ...source, turn: 3 }, 'unverifiable')).resolves.toBe('unverifiable')
    expect(disposals).toBe(2)
  })

  describe.each(['live snapshot', 'cold observation'] as const)('%s question admission', path => {
    const callId = 'call-1'
    const sessionId = 'session-1'
    const reply = {
      id: 'reply-1',
      role: 'user',
      source: { kind: 'user-question-reply', callId, outcome: 'answered' },
      content: [{ type: 'text', text: 'answer' }],
    }
    const inbox = { 'next-turn': [], 'next-step': [] }
    const queued = { ...inbox, 'next-step': [reply] }
    const admitting = { admitting: [reply], settled: [] }
    const emptyAdmission = { admitting: [], settled: [] }
    const settledQuestion = { active: [], settled: [{ callId, answers: [] }] }
    const admittingWithSource = (source: Record<string, unknown>) => ({ admitting: [{ ...reply, source }], settled: [] })
    const failed = { seq: 6, stateVersion: 1, registered: true, error: true }
    // A live snapshot serves the last accepted prefix for the failed key. The cold API rejects it instead.
    const failedLiveCases: AdmissionCase[] = [
      { label: 'does not retire a question from a failed admission prefix containing its reply', overrides: { admitting }, meta: { admitting: failed }, expected: 'unverifiable' },
      { label: 'does not deliver a question from an empty failed admission prefix', overrides: { admitting: emptyAdmission }, meta: { admitting: failed }, expected: 'unverifiable' },
      { label: 'preserves a confirmed queued reply when admission failed', overrides: { inbox: queued, admitting: emptyAdmission }, meta: { admitting: failed }, expected: 'stale' },
      { label: 'does not retire a question from a failed inbox prefix containing its reply', overrides: { inbox: queued }, meta: { inbox: failed }, expected: 'unverifiable' },
      { label: 'uses a verified admitting reply when inbox failed', overrides: { admitting }, meta: { inbox: failed }, expected: 'stale' },
      { label: 'does not trust a failed question fold to settle the question', overrides: { userQuestions: settledQuestion }, meta: { userQuestions: failed }, expected: 'unverifiable' },
      { label: 'does not trust a failed lifecycle fold to prove freshness', overrides: {}, meta: { [MOBILE_PUSH_LIFECYCLE_KEY]: failed }, expected: 'unverifiable' },
      { label: 'ignores an unrelated failed fold for question eligibility', overrides: { admitting: emptyAdmission }, meta: { unrelated: failed }, expected: 'eligible' },
      { label: 'leaves response eligibility unchanged by a failed admission fold', overrides: { admitting }, meta: { admitting: failed }, category: 'response', expected: 'eligible' },
    ]

    const cases: AdmissionCase[] = [
      { label: 'suppresses an exact answer after it leaves the queue', overrides: { admitting }, expected: 'stale' },
      { label: 'ignores an unrelated answer', overrides: { admitting: admittingWithSource({ ...reply.source, callId: 'other' }) }, expected: 'eligible' },
      { label: 'does not match a call ID prefix', overrides: { admitting: admittingWithSource({ ...reply.source, callId: `${callId}-more` }) }, expected: 'eligible' },
      { label: 'ignores ordinary input with the same call ID', overrides: { admitting: admittingWithSource({ ...reply.source, kind: 'user' }) }, expected: 'eligible' },
      { label: 'ignores a reply without an answered outcome', overrides: { admitting: admittingWithSource({ kind: 'user-question-reply', callId }) }, expected: 'eligible' },
      {
        label: 'leaves a question eligible when admission was canceled',
        overrides: { admitting: { admitting: [], settled: [{ id: reply.id, outcome: 'canceled', seq: 7 }] } },
        expected: 'eligible',
      },
      {
        label: 'still suppresses a question settled by a committed answer',
        overrides: {
          admitting: { admitting: [], settled: [{ id: reply.id, outcome: 'committed', seq: 7 }] },
          userQuestions: settledQuestion,
        },
        expected: 'stale',
      },
      { label: 'retains old Host behavior without an admission projection', overrides: {}, expected: 'eligible' },
      { label: 'defers on a malformed admission envelope', overrides: { admitting: [reply] }, expected: 'unverifiable' },
      { label: 'defers on a non-array admitting field', overrides: { admitting: { admitting: reply, settled: [] } }, expected: 'unverifiable' },
      { label: 'defers on a non-array settled field', overrides: { admitting: { admitting: [reply], settled: {} } }, expected: 'unverifiable' },
      { label: 'defers on a null admitting entry', overrides: { admitting: { admitting: [null], settled: [] } }, expected: 'unverifiable' },
      { label: 'defers on an id-only admitting entry', overrides: { admitting: { admitting: [{ id: reply.id }], settled: [] } }, expected: 'unverifiable' },
      { label: 'defers when an admitting source has no kind', overrides: { admitting: admittingWithSource({}) }, expected: 'unverifiable' },
      { label: 'ignores a valid new producer kind', overrides: { admitting: admittingWithSource({ kind: 'future-producer' }) }, expected: 'eligible' },
      { label: 'defers on an admitted answer with an array call ID', overrides: { admitting: admittingWithSource({ ...reply.source, callId: [callId] }) }, expected: 'unverifiable' },
      { label: 'defers on an admitted answer with an empty call ID', overrides: { admitting: admittingWithSource({ ...reply.source, callId: '' }) }, expected: 'unverifiable' },
      {
        label: 'defers on an admitted answer with no call ID',
        overrides: { admitting: admittingWithSource({ kind: 'user-question-reply', outcome: 'answered' }) },
        expected: 'unverifiable',
      },
      { label: 'defers on an admitted answer with a numeric call ID', overrides: { admitting: admittingWithSource({ ...reply.source, callId: 1 }) }, expected: 'unverifiable' },
      { label: 'ignores a non-answered reply without a call ID', overrides: { admitting: admittingWithSource({ kind: 'user-question-reply', outcome: 'canceled' }) }, expected: 'eligible' },
      { label: 'does not recognize an exact reply with no message id', overrides: { admitting: { admitting: [{ source: reply.source }], settled: [] } }, expected: 'unverifiable' },
      { label: 'does not recognize a reply in an incomplete envelope', overrides: { admitting: { admitting: [reply] } }, expected: 'unverifiable' },
      {
        label: 'never reads settlements as pending messages',
        overrides: { admitting: { admitting: [], settled: [reply] } },
        expected: 'eligible',
      },
      {
        label: 'still suppresses an admitted answer with an unknown settlement outcome',
        overrides: { admitting: { admitting: [reply], settled: [{ id: 'other', outcome: 'future-outcome', seq: 7 }] } },
        expected: 'stale',
      },
      { label: 'still suppresses a queued answer with malformed admission', overrides: { inbox: queued, admitting: { admitting: reply, settled: [] } }, expected: 'stale' },
      { label: 'still suppresses a verified settled question with malformed admission', overrides: { userQuestions: settledQuestion, admitting: [reply] }, expected: 'stale' },
      { label: 'remains unverifiable without queue evidence on an old Host', overrides: { inbox: undefined }, expected: 'unverifiable' },
      { label: 'does not substitute empty admission for queue evidence', overrides: { inbox: undefined, admitting: emptyAdmission }, expected: 'unverifiable' },
      { label: 'does not substitute a nonmatching admission for queue evidence', overrides: { inbox: undefined, admitting: admittingWithSource({ ...reply.source, callId: 'other' }) }, expected: 'unverifiable' },
      { label: 'does not substitute malformed admission for queue evidence', overrides: { inbox: undefined, admitting: { admitting: reply, settled: [] } }, expected: 'unverifiable' },
      { label: 'suppresses an exact admitted answer without queue evidence', overrides: { inbox: undefined, admitting }, expected: 'stale' },
      { label: 'does not treat admission as newer work for a response', overrides: { admitting }, category: 'response', expected: 'eligible' },
      ...(path === 'live snapshot' ? failedLiveCases : []),
    ]

    it.each(cases)('$label', async ({ overrides, category = 'question', expected, meta }) => {
      const projections = {
        asOfSeq: 8,
        values: {
          userQuestions: { active: [{ callId, state: 'continued', questions: [{ id: 'q1', question: 'Continue?' }] }], settled: [] },
          inbox,
          [MOBILE_PUSH_LIFECYCLE_KEY]: lifecycleState(),
          ...overrides,
        },
        ...(meta ? { meta, error: new Error('projection fold stopped') } : {}),
      }
      let disposals = 0
      const ctx: ContextLike = path === 'live snapshot' ? {
        on: () => undefined,
        agents: { get: id => id === sessionId ? { id, session: { id } } : undefined },
        sessionProjections: { snapshot: () => projections },
      } : {
        on: () => undefined,
        sessionQuery: { observeSession: async () => ({
          source: 'prepared',
          projections,
          [Symbol.dispose]: () => { disposals++ },
        }) },
      }
      const source: PushSource = {
        sourceId: category === 'question' ? `request:${sessionId}:question:${callId}` : `response:${sessionId}:1:`,
        sessionId,
        targetSessionId: sessionId,
        category,
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        lifetime: category === 'question' ? 'live' : 'committed',
        turn: 1,
        ...(category === 'question' ? { callId } : {}),
      }
      const reconciler = new PushReconciler(ctx)

      expect(await reconciler.reconcile(source, 'unverifiable')).toBe(expected)
      if (path === 'cold observation') expect(disposals).toBe(1)
    })
  })

  describe('failed projection metadata for goals and outcomes', () => {
    const sessionId = 'session-1'
    const goal = { id: 'goal-1', revision: 2, objective: 'Finish work', phase: 'complete', maxGoalRounds: 2 }
    const goalView = { goal, roundsStarted: 1, createdAt: 1, updatedAt: 2 }
    const complete = mobilePushLifecycleProjectionDefinition.apply(lifecycleState(), { type: 'goal/change', data: { operation: 'complete', goal } })
    const activeGoal = { ...goal, phase: 'active' }
    const active = mobilePushLifecycleProjectionDefinition.apply(lifecycleState(), { type: 'goal/change', data: { operation: 'edit', goal: activeGoal } })
    const failure = mobilePushLifecycleProjectionDefinition.apply(lifecycleState(), { type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } })
    const queued = { id: 'new-input', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'new input' }] }
    const cases: [string, 'goal' | 'response' | 'failure', string, Record<string, unknown>, PushReconcileResult][] = [
      ['defers delivery from a failed goal that looks complete', 'goal', 'goal', {}, 'unverifiable'],
      ['does not retire a goal from a failed goal view that looks clear', 'goal', 'goal', { goal: null }, 'unverifiable'],
      ['defers delivery from a failed goal lifecycle', 'goal', MOBILE_PUSH_LIFECYCLE_KEY, {}, 'unverifiable'],
      ['retains a clear goal retirement despite a failed lifecycle', 'goal', MOBILE_PUSH_LIFECYCLE_KEY, { goal: null }, 'stale'],
      ['ignores the inbox failure for a completed goal', 'goal', 'inbox', {}, 'eligible'],
      ['does not prove response freshness from a failed empty inbox', 'response', 'inbox', {}, 'unverifiable'],
      ['does not retire a response from a failed inbox with newer input', 'response', 'inbox', { inbox: { 'next-turn': [queued], 'next-step': [] } }, 'unverifiable'],
      ['does not prove a response from a failed completed lifecycle', 'response', MOBILE_PUSH_LIFECYCLE_KEY, {}, 'unverifiable'],
      ['does not retire an older response from a failed lifecycle', 'response', MOBILE_PUSH_LIFECYCLE_KEY, { [MOBILE_PUSH_LIFECYCLE_KEY]: lifecycleState(2) }, 'unverifiable'],
      ['retires a response from healthy queued input despite a failed lifecycle', 'response', MOBILE_PUSH_LIFECYCLE_KEY, { inbox: { 'next-turn': [queued], 'next-step': [] } }, 'stale'],
      ['does not prove a response from a failed goal view that looks clear', 'response', 'goal', { goal: null, [MOBILE_PUSH_LIFECYCLE_KEY]: active }, 'unverifiable'],
      ['does not retire a response from a failed goal view that looks active', 'response', 'goal', { goal: { ...goalView, goal: activeGoal }, [MOBILE_PUSH_LIFECYCLE_KEY]: active }, 'unverifiable'],
      ['retires a response from a verified same-turn completion despite a failed goal view', 'response', 'goal', { [MOBILE_PUSH_LIFECYCLE_KEY]: complete }, 'stale'],
      ['ignores a failed goal when the response has no same-turn goal change', 'response', 'goal', {}, 'eligible'],
      ['ignores a failed goal when verifying a failure', 'failure', 'goal', { [MOBILE_PUSH_LIFECYCLE_KEY]: failure }, 'eligible'],
    ]

    it.each(cases)('%s', async (_label, category, failedKey, overrides, expected) => {
      const ctx: ContextLike = {
        on: () => undefined,
        agents: { get: id => id === sessionId ? { id, session: { id } } : undefined },
        sessionProjections: { snapshot: () => ({
          asOfSeq: 8,
          values: {
            inbox: { 'next-turn': [], 'next-step': [] },
            goal: goalView,
            [MOBILE_PUSH_LIFECYCLE_KEY]: category === 'goal' ? complete : lifecycleState(),
            ...overrides,
          },
          meta: { [failedKey]: { seq: 6, stateVersion: 1, registered: true, error: true } },
          error: new Error('projection fold stopped'),
        }) },
      }
      const source: PushSource = {
        sourceId: `${category}:${sessionId}:1`,
        sessionId,
        targetSessionId: sessionId,
        category,
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        lifetime: 'committed',
        turn: 1,
        ...(category === 'goal' ? { goal: { id: goal.id, revision: goal.revision } } : {}),
      }

      await expect(new PushReconciler(ctx).reconcile(source, 'unverifiable')).resolves.toBe(expected)
    })
  })
})
