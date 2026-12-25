import { afterEach, describe, expect, it, vi } from 'vitest'
import { OUTCOME_TTL_MS } from '../src/mobile-push/contracts.js'
import type {
  TaskCompletionEvent,
  TaskEventSession,
  TaskTurnEvent,
} from '../src/task-events.js'
import {
  TASK_ANNOUNCEMENT_LIMITS,
  TaskEventHub,
  watchTaskCompletions,
} from '../src/task-events.js'

type Handler = (session: TaskEventSession, event: TaskTurnEvent) => void

/** `services` adds the optional public `subagents`/`agents` lookups the team hold relies on. */
function context(
  readSessionTitle?: (session: TaskEventSession) => unknown,
  services: { get?: (name: string) => unknown } = {},
) {
  const handlers: Handler[] = []
  const announced: TaskCompletionEvent[] = []
  const events: Array<[string, Readonly<Record<string, string | number | boolean>>]> = []
  const dispose = watchTaskCompletions(
    { ...services, on: (_event: 'session/event', handler: Handler) => { handlers.push(handler); return () => undefined } },
    {
      debounceMs: 5,
      readSessionTitle,
      onTaskCompleted: event => { announced.push(event) },
      log: (event, fields) => { events.push([event, fields]) },
    },
  )
  const emit = (session: TaskEventSession, event: TaskTurnEvent) => { handlers.forEach(handler => { handler(session, event) }) }
  return { handlers, announced, events, dispose, emit }
}

function turnEnd(reason: unknown, turn = 3): TaskTurnEvent {
  return { type: 'turn/end', data: { turn, reason: reason as { kind: string } } }
}

function assistantMessage(text: string, turn = 3): TaskTurnEvent {
  return {
    type: 'assistant/message',
    data: { turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] } },
  }
}

const root = { id: 'session-1', header: {} }
const child = { id: 'session-2', header: { parentSession: 'session-1' } }

describe('task completion watcher', () => {
  it.each(['error', 'aborted'])('cancels a queued success when the turn ends with %s', reason => {
    vi.useFakeTimers()
    const { handlers, announced, dispose } = context()
    try {
      handlers.forEach(handler => {
        handler(root, turnEnd({ kind: 'completed' }))
        handler(root, turnEnd({ kind: reason }))
      })
      vi.runAllTimers()
      expect(announced).toEqual([])
    } finally {
      dispose()
      vi.useRealTimers()
    }
  })

  it('cancels a queued success when another turn starts and announces only its outcome', () => {
    vi.useFakeTimers()
    const { handlers, announced, dispose } = context()
    try {
      handlers.forEach(handler => {
        handler(root, turnEnd({ kind: 'completed' }, 3))
        handler(root, { type: 'turn/start', data: { turn: 4 } })
      })
      vi.runAllTimers()
      expect(announced).toEqual([])
      handlers.forEach(handler => { handler(root, turnEnd({ kind: 'completed' }, 4)) })
      vi.runAllTimers()
      expect(announced).toEqual([{ sessionId: 'session-1', turn: 4 }])
    } finally {
      dispose()
      vi.useRealTimers()
    }
  })

  it('announces a completed root turn after debouncing', async () => {
    const { handlers, announced } = context()
    handlers.forEach(handler => { handler(root, turnEnd({ kind: 'completed' })) })
    expect(announced).toEqual([])
    await vi.waitFor(() => { expect(announced).toEqual([{ sessionId: 'session-1', turn: 3 }]) })
  })

  it('ignores non-completed reasons and unrelated events', async () => {
    const { handlers, announced } = context()
    handlers.forEach(handler => {
      handler(root, turnEnd({ kind: 'aborted' }))
      handler(root, turnEnd({ kind: 'error' }))
      handler(root, { type: 'turn/start', data: { turn: 3 } })
      handler(root, { type: 'assistant/message', data: { turn: 3 } })
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(announced).toEqual([])
  })

  it('skips subagent turns so one task announces once', async () => {
    const { handlers, announced } = context()
    handlers.forEach(handler => { handler(child, turnEnd({ kind: 'completed' })) })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(announced).toEqual([])
  })

  it('collapses rapid turn boundaries into a single announcement', async () => {
    const { handlers, announced } = context()
    handlers.forEach(handler => {
      handler(root, turnEnd({ kind: 'completed' }, 3))
      handler(root, turnEnd({ kind: 'completed' }, 4))
    })
    await vi.waitFor(() => { expect(announced).toHaveLength(1) })
    expect(announced).toEqual([{ sessionId: 'session-1', turn: 4 }])
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(announced).toHaveLength(1)
  })

  it('still announces consecutive legacy turns without turn numbers', async () => {
    vi.useFakeTimers()
    const t = context()
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        t.emit(root, { type: 'turn/start' })
        t.emit(root, { type: 'turn/end', data: { reason: 'completed' } })
        await vi.advanceTimersByTimeAsync(10)
      }
      expect(t.announced.map(event => event.turn)).toEqual([0, 0])
    } finally { t.dispose(); vi.useRealTimers() }
  })

  it('drops pending debounces on dispose', async () => {
    const { handlers, announced, dispose } = context()
    handlers.forEach(handler => { handler(root, turnEnd({ kind: 'completed' })) })
    dispose()
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(announced).toEqual([])
  })

  it('derives the Session title and the first assistant line for the wire', async () => {
    const { handlers, announced, events } = context(() => 'Fix login')
    handlers.forEach(handler => {
      handler(root, assistantMessage('\n\n  Login fixed.\nSecond line', 3))
      handler(root, turnEnd({ kind: 'completed' }, 3))
    })
    await vi.waitFor(() => {
      expect(announced).toEqual([{ sessionId: 'session-1', turn: 3, title: 'Fix login', body: 'Login fixed.' }])
    })
    // Content never goes to the log line, only opaque ids do.
    expect(events.at(-1)).toEqual(['task-completed-announced', { sessionId: 'session-1', turn: 3 }])
  })

  it('omits both text fields when either side is unavailable', async () => {
    const noBody = context(() => 'Fix login')
    noBody.handlers.forEach(handler => { handler(root, turnEnd({ kind: 'completed' }, 3)) })
    await vi.waitFor(() => { expect(noBody.announced).toEqual([{ sessionId: 'session-1', turn: 3 }]) })

    const noTitle = context()
    noTitle.handlers.forEach(handler => {
      handler(root, assistantMessage('Login fixed.', 3))
      handler(root, turnEnd({ kind: 'completed' }, 3))
    })
    await vi.waitFor(() => { expect(noTitle.announced).toEqual([{ sessionId: 'session-1', turn: 3 }]) })
  })

  it('bounds and normalizes a safe first line', async () => {
    const { handlers, announced } = context(() => `  ${'T'.repeat(200)}\u0000 title  `)
    handlers.forEach(handler => {
      handler(root, assistantMessage('B'.repeat(400), 3))
      handler(root, turnEnd({ kind: 'completed' }, 3))
    })
    await vi.waitFor(() => expect(announced).toHaveLength(1))
    const event = announced[0]!
    expect(event.title).toHaveLength(TASK_ANNOUNCEMENT_LIMITS.title)
    expect(event.title).not.toContain('\u0000')
    expect(event.body).toHaveLength(TASK_ANNOUNCEMENT_LIMITS.body)
  })

  it('truncates on code points without leaving a lone surrogate', async () => {
    const { handlers, announced } = context(() => 'Long answer')
    handlers.forEach(handler => {
      handler(root, assistantMessage('😀'.repeat(300), 3))
      handler(root, turnEnd({ kind: 'completed' }, 3))
    })
    await vi.waitFor(() => expect(announced).toHaveLength(1))
    const body = announced[0]!.body!
    expect(Array.from(body)).toHaveLength(TASK_ANNOUNCEMENT_LIMITS.body)
    expect(body).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u)
  })

  it('rejects the whole first line for real path, URL and credential shapes', async () => {
    const shapes: ReadonlyArray<{ text: string; forbidden: readonly string[] }> = [
      { text: 'Saved C:\\Users\\Jane Doe\\secret.txt', forbidden: ['Jane Doe', 'secret.txt'] },
      { text: '"C:\\Users\\Jane Doe\\a b\\key.pem"', forbidden: ['Jane Doe', 'key.pem'] },
      { text: '\\\\fileserver\\share\\payroll.xlsx', forbidden: ['fileserver', 'payroll.xlsx'] },
      {
        text: 'JWT eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
        forbidden: ['eyJhbGci', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV'],
      },
      { text: 'AWS AKIAIOSFODNN7EXAMPLE', forbidden: ['AKIAIOSFODNN7EXAMPLE'] },
      { text: '-----BEGIN RSA PRIVATE KEY-----', forbidden: ['PRIVATE KEY'] },
      { text: 'password is hunter2', forbidden: ['hunter2'] },
      { text: 'Open https://secret.example.invalid/x', forbidden: ['secret.example.invalid'] },
      { text: 'Open C:\\Users\\me\\key.txt with token=abcdefgh', forbidden: ['C:\\Users', 'abcdefgh'] },
    ]
    for (const shape of shapes) {
      const { handlers, announced } = context(() => 'Fix login')
      handlers.forEach(handler => {
        handler(root, assistantMessage(shape.text, 3))
        handler(root, turnEnd({ kind: 'completed' }, 3))
      })
      await vi.waitFor(() => expect(announced).toHaveLength(1))
      const event = announced[0]!
      // Whole-line rejection: both optional fields disappear; the App falls
      // back to its fixed strings instead of receiving a partial path/token.
      expect(event).toEqual({ sessionId: 'session-1', turn: 3 })
      const serialized = JSON.stringify(event)
      for (const forbidden of shape.forbidden) expect(serialized).not.toContain(forbidden)
    }
  })

  it('omits the pair when the body was only a path or credential', async () => {
    const { handlers, announced } = context(() => 'Fix login')
    handlers.forEach(handler => {
      handler(root, assistantMessage('C:\\Users\\me\\secret.txt', 3))
      handler(root, turnEnd({ kind: 'completed' }, 3))
    })
    await vi.waitFor(() => { expect(announced).toEqual([{ sessionId: 'session-1', turn: 3 }]) })
  })

  it('ignores assistant text from a different turn or a subagent session', async () => {
    const { handlers, announced } = context(() => 'Fix login')
    handlers.forEach(handler => {
      handler(root, assistantMessage('Stale turn text', 2))
      handler(root, turnEnd({ kind: 'completed' }, 3))
    })
    await vi.waitFor(() => { expect(announced).toEqual([{ sessionId: 'session-1', turn: 3 }]) })

    const subagent = context(() => 'Fix login')
    subagent.handlers.forEach(handler => {
      handler(child, assistantMessage('Child text', 3))
      handler(child, turnEnd({ kind: 'completed' }, 3))
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(subagent.announced).toEqual([])
  })
})

describe('task event hub', () => {
  it('fans out to every sink and isolates failures', () => {
    const hub = new TaskEventHub()
    const first: TaskCompletionEvent[] = []
    const failures: Error[] = []
    const disposeFirst = hub.add({ broadcastTaskEvent: event => { first.push(event) } })
    hub.add({
      broadcastTaskEvent: () => { throw new Error('gateway gone'); },
    })
    expect(hub.size).toBe(2)
    expect(() => { hub.broadcast({ sessionId: 's', turn: 1 }) }).not.toThrow()
    expect(first).toEqual([{ sessionId: 's', turn: 1 }])
    disposeFirst()
    expect(hub.size).toBe(1)
    expect(failures).toEqual([])
  })
})

describe('team response hold behind the subagent tree', () => {
  afterEach(() => { vi.useRealTimers() })

  type LiveRoot = { readonly id: string }
  type Held = ReturnType<typeof Promise.withResolvers<boolean>>
  type Services = { get?: (name: string) => unknown }
  /** `subagents.waitForTreeWork` takes only the exact live root `agents.get` returns, never the event subject. */
  const held = (live: LiveRoot[], waitForTreeWork: (root: LiveRoot) => Promise<boolean>): Services => ({
    get: (name: string) => name === 'subagents' ? { waitForTreeWork } : name === 'agents' ? { get: (id: string) => live.find(root => root.id === id) } : undefined,
  })
  /** Fake timers on, the watcher built with the optional services, and disposed in every case. */
  const withTeam = async (
    run: (t: ReturnType<typeof context>) => Promise<void>,
    services: Services = {},
    readSessionTitle?: (session: TaskEventSession) => unknown,
  ) => {
    vi.useFakeTimers()
    const t = context(readSessionTitle, services)
    try { await run(t) } finally { t.dispose() }
  }
  const lead: LiveRoot & TaskEventSession = { id: 'lead', header: {} }
  const completed = (turn: number) => turnEnd({ kind: 'completed' }, turn)
  const settle = async (wait: Held) => { wait.resolve(true); await vi.advanceTimersByTimeAsync(0) }
  /** End a lead turn and prove it stayed held past the debounce: nothing announced. */
  const heldTurn = async (t: ReturnType<typeof context>, turn = 1) => {
    t.emit(lead, completed(turn))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(t.announced).toEqual([])
  }

  it('holds lead responses behind progressing tree work and announces only the turn that settles the tree', async () => {
    const wait = Promise.withResolvers<boolean>()
    await withTeam(async t => {
      for (const turn of [1, 2]) {
        t.emit(lead, assistantMessage(turn === 1 ? 'Still working' : 'D'.repeat(300), turn))
        await heldTurn(t, turn)
      }
      await settle(wait)
      expect(t.announced).toEqual([{ sessionId: 'lead', turn: 2, title: 'Team task', body: 'D'.repeat(TASK_ANNOUNCEMENT_LIMITS.body) }])
      expect(t.events.filter(([name]) => name === 'task-completed-announced')).toEqual([['task-completed-announced', { sessionId: 'lead', turn: 2 }]])
    }, held([lead], () => wait.promise), () => 'Team task')
  })

  it('shares one underlying tree wait per live root across overlapping held turns', async () => {
    const wait = Promise.withResolvers<boolean>()
    const waitForTreeWork = vi.fn(() => wait.promise)
    await withTeam(async t => {
      for (const turn of [1, 2, 3]) await heldTurn(t, turn)
      expect(waitForTreeWork).toHaveBeenCalledTimes(1)
      expect(waitForTreeWork).toHaveBeenLastCalledWith(lead) // the exact live root from the registry
      await settle(wait)
      expect(t.announced).toEqual([{ sessionId: 'lead', turn: 3 }]) // one shared wait releases only the latest
    }, held([lead], waitForTreeWork))
  })

  // Each trigger cancels a held response on its own: no later turn/end precedes the wait settling.
  it.each([
    ['agent/inbox/inserted', { type: 'agent/inbox/inserted', data: { id: 'settlement' } }],
    ['agent/inbox/spliced', { type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted: [{ source: { kind: 'subagent-settled' } }] } }],
    ['turn/start', { type: 'turn/start', data: { turn: 2 } }],
  ] as const)('drops a held response when %s arrives, so the late tree settlement announces nothing', async (_type, event) => {
    const wait = Promise.withResolvers<boolean>()
    await withTeam(async t => {
      await heldTurn(t)
      t.emit(lead, event)
      await settle(wait)
      expect(t.announced).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    }, held([lead], () => wait.promise))
  })

  it.each([
    { target: 'next-turn', removedCount: 1, inserted: [], outcome: 'canceled' },
    { target: 'next-step', inserted: [{ source: { kind: 'plugin' } }] },
  ])('preserves the final response after a non-waking $target inbox edit', async data => {
    const wait = Promise.withResolvers<boolean>()
    await withTeam(async t => {
      await heldTurn(t)
      t.emit(lead, { type: 'agent/inbox/spliced', data })
      await settle(wait)
      expect(t.announced).toEqual([{ sessionId: 'lead', turn: 1 }])
    }, held([lead], () => wait.promise))
  })

  it('leaves a solo unrelated session unaffected while the lead is held', async () => {
    const solo: LiveRoot & TaskEventSession = { id: 'solo', header: {} }
    const wait = Promise.withResolvers<boolean>()
    const waitForTreeWork = vi.fn((root: LiveRoot) => (root.id === 'lead' ? wait.promise : Promise.resolve(false)))
    await withTeam(async t => {
      await heldTurn(t)
      t.emit(solo, completed(1))
      await vi.advanceTimersByTimeAsync(1_000)
      expect(t.announced).toEqual([{ sessionId: 'solo', turn: 1 }]) // the solo session never waits
      expect(waitForTreeWork).toHaveBeenCalledTimes(2)
      await settle(wait)
      expect(t.announced).toEqual([{ sessionId: 'solo', turn: 1 }, { sessionId: 'lead', turn: 1 }])
    }, held([lead, solo], waitForTreeWork))
  })

  it('never announces a held response after disposal, even when the tree settles late', async () => {
    const wait = Promise.withResolvers<boolean>()
    await withTeam(async t => {
      await heldTurn(t)
      t.dispose()
      await settle(wait)
      expect(t.announced).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    }, held([lead], () => wait.promise))
  })

  it('drops a held response that outlived the 30-minute outcome expiry before the tree settled', async () => {
    const wait = Promise.withResolvers<boolean>()
    await withTeam(async t => {
      await heldTurn(t)
      vi.setSystemTime(Date.now() + OUTCOME_TTL_MS + 1) // the clock moves without running a sweep
      await settle(wait)
      expect(t.announced).toEqual([])
    }, held([lead], () => wait.promise))
  })

  it('does not post a stale alert when the host sleeps between settlement and debounce', async () => {
    const wait = Promise.withResolvers<boolean>()
    await withTeam(async t => {
      t.emit(lead, completed(1))
      await settle(wait)
      vi.setSystemTime(Date.now() + OUTCOME_TTL_MS)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(t.announced).toEqual([])
    }, held([lead], () => wait.promise))
  })

  it.each(['starts the next turn', 'throws'] as const)('rechecks the pending alert after a progress callback %s', async action => {
    vi.useFakeTimers()
    const wait = Promise.withResolvers<boolean>()
    const announced: number[] = []
    let send!: Handler
    const dispose = watchTaskCompletions({
      ...held([lead], () => wait.promise),
      on: (_, handler) => { send = handler; return () => undefined },
    }, {
      progress: {
        observe() {},
        settleTeamTurn(_, turn) {
          if (action === 'throws') throw new Error('Progress observer offline')
          if (turn === 1) send(lead, { type: 'turn/start', data: { turn: 2 } })
        },
      },
      onTaskCompleted: event => announced.push(event.turn),
    })
    try {
      send(lead, completed(1))
      await vi.advanceTimersByTimeAsync(1_000)
      await settle(wait)
      send(lead, completed(2))
      await vi.advanceTimersByTimeAsync(1_000)
      expect(announced).toEqual(action === 'throws' ? [1, 2] : [2])
    } finally { dispose() }
  })

  // Truly absent: no `get` at all, so the lookup itself is impossible.
  it.each([
    ['rejected', async () => { throw Object.assign(new Error('agent has no active runtime owner'), { code: 'UNAUTHORIZED' }) }],
    ['throwing synchronously', () => { throw new Error('agent has no active runtime owner') }],
    ['absent', undefined],
  ])('keeps the ordinary debounce when the tree wait is %s', async (_label, waitForTreeWork) => {
    await withTeam(async t => {
      t.emit(lead, completed(1))
      await vi.advanceTimersByTimeAsync(1_000)
      expect(t.announced).toEqual([{ sessionId: 'lead', turn: 1 }])
    }, waitForTreeWork === undefined ? {} : held([lead], waitForTreeWork))
  })

  it('keeps a replacement live root behind its own wait, never the replaced root\'s late wait', async () => {
    const replaced: LiveRoot = { id: 'lead' }
    const replacement: LiveRoot = { id: 'lead' }
    const live = [replaced]
    const [replacedWait, replacementWait] = [Promise.withResolvers<boolean>(), Promise.withResolvers<boolean>()]
    const waitForTreeWork = vi.fn((root: LiveRoot) => (root === replaced ? replacedWait.promise : replacementWait.promise))
    await withTeam(async t => {
      await heldTurn(t)
      expect(waitForTreeWork).toHaveBeenCalledWith(replaced)
      // The same Session id is re-registered as a different live root; the new turn supersedes the held one.
      live.splice(0, live.length, replacement)
      t.emit(lead, { type: 'turn/start', data: { turn: 2 } })
      t.emit(lead, completed(2))
      await vi.advanceTimersByTimeAsync(1_000)
      await settle(replacedWait) // the replaced root's wait settles late
      expect(t.announced).toEqual([])
      expect(waitForTreeWork).toHaveBeenCalledTimes(2)
      expect(waitForTreeWork).toHaveBeenLastCalledWith(replacement)
      await settle(replacementWait)
      expect(t.announced).toEqual([{ sessionId: 'lead', turn: 2 }])
    }, held(live, waitForTreeWork))
  })

  it('still announces completion when progress.observe throws on turn/end', async () => {
    vi.useFakeTimers()
    const announced: number[] = []
    let send!: Handler
    const dispose = watchTaskCompletions({
      on: (_, handler) => { send = handler; return () => undefined },
    }, {
      debounceMs: 5,
      progress: {
        observe() { throw new Error('Progress observer offline') },
        settleTeamTurn() {},
      },
      onTaskCompleted: event => announced.push(event.turn),
    })
    try {
      expect(() => send(lead, completed(1))).not.toThrow()
      await vi.advanceTimersByTimeAsync(10)
      expect(announced).toEqual([1])
    } finally { dispose() }
  })
})
