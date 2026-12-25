import { describe, expect, it, vi } from 'vitest'
import {
  TaskProgressTracker,
  emptyTaskProgress,
  type TaskProgressEvent,
  type TaskProgressOptions,
  type TaskProgressSession,
  type TaskProgressSnapshot,
} from '../src/task-progress.js'
import {
  TaskEventHub,
  watchTaskCompletions,
  type TaskCompletionEvent,
  type TaskEventContext,
} from '../src/task-events.js'

const root: TaskProgressSession = { id: 'session-1', header: {} }
const child: TaskProgressSession = { id: 'session-2', header: { parentSession: 'session-1' } }

function make(overrides: Partial<TaskProgressOptions> = {}) {
  let now = 1_000
  const instance = new TaskProgressTracker({ coalesceMs: 0, now: () => now, ...overrides })
  return { instance, advance: (ms: number) => { now += ms }, now: () => now }
}

function event(type: string, data?: Record<string, unknown>): TaskProgressEvent {
  return data === undefined ? { type } : { type, data }
}

describe('task progress tracker', () => {
  it('maps one turn through tool activity to completion', () => {
    const { instance } = make()
    instance.observe(root, event('turn/start', { turn: 2 }))
    expect(instance.snapshot().tasks[0]).toMatchObject({ sessionId: 'session-1', state: 'running', turn: 2, step: 0, activity: 'thinking' })

    instance.observe(root, event('tool/call', { turn: 2, step: 1, name: 'bash', arguments: '{"cmd":"secret"}' }))
    expect(instance.snapshot().tasks[0]).toMatchObject({ state: 'running', activity: 'tool', tool: 'bash', step: 1 })

    instance.observe(root, event('tool/result', { turn: 2, step: 1 }))
    expect(instance.snapshot().tasks[0]).toMatchObject({ state: 'running', activity: 'thinking' })
    expect(instance.snapshot().tasks[0]?.tool).toBeUndefined()

    instance.observe(root, event('turn/end', { turn: 2, reason: { kind: 'completed' } }))
    expect(instance.snapshot().tasks[0]?.state).toBe('completed')
    expect(instance.snapshot().tasks[0]?.activity).toBeUndefined()
  })

  it('marks a user-question tool as waiting until its result arrives', () => {
    const { instance } = make()
    instance.observe(root, event('turn/start', { turn: 1 }))
    instance.observe(root, event('tool/call', { turn: 1, step: 1, name: 'ask_user_question' }))
    expect(instance.snapshot().tasks[0]).toMatchObject({ state: 'waiting', activity: 'waiting', tool: 'ask_user_question' })
    instance.observe(root, event('tool/result', { turn: 1, step: 1 }))
    expect(instance.snapshot().tasks[0]?.state).toBe('running')
  })

  it('classifies terminal reasons without inventing a state', () => {
    const cases: Array<[unknown, string]> = [
      [{ kind: 'completed' }, 'completed'],
      [{ kind: 'error' }, 'failed'],
      [{ kind: 'blocked' }, 'failed'],
      [{ kind: 'max-tokens' }, 'failed'],
      [{ kind: 'max_turns' }, 'failed'],
      [{ kind: 'aborted' }, 'cancelled'],
      [{ kind: 'forked' }, 'cancelled'],
      [{ kind: 'rejected' }, 'cancelled'],
      [{ kind: 'something-new' }, 'idle'],
    ]
    for (const [reason, expected] of cases) {
      const { instance } = make()
      instance.observe(root, event('turn/start', { turn: 1 }))
      instance.observe(root, event('turn/end', { turn: 1, reason }))
      expect(instance.snapshot().tasks[0]?.state, JSON.stringify(reason)).toBe(expected)
    }
  })

  it('attributes a subagent session to its parent', () => {
    const { instance } = make()
    instance.observe(child, event('turn/start', { turn: 1 }))
    expect(instance.snapshot().tasks[0]).toMatchObject({ sessionId: 'session-2', parentSessionId: 'session-1' })
  })

  it('never regresses a newer turn with a stale event', () => {
    const { instance } = make()
    instance.observe(root, event('turn/start', { turn: 5 }))
    instance.observe(root, event('turn/end', { turn: 4, reason: { kind: 'error' } }))
    expect(instance.snapshot().tasks[0]).toMatchObject({ turn: 5, state: 'running' })
  })

  it('keeps only structural metadata, never prompts or tool arguments', () => {
    const { instance } = make({ readSessionTitle: () => 'Fix login' })
    instance.observe(root, event('turn/start', { turn: 1 }))
    instance.observe(root, event('tool/call', {
      turn: 1, step: 1, name: 'bash', arguments: '{"command":"cat /etc/shadow"}',
    }))
    const wire = JSON.stringify(instance.snapshot())
    expect(wire).toContain('Fix login')
    expect(wire).toContain('bash')
    expect(wire).not.toContain('/etc/shadow')
    expect(wire).not.toContain('command')
  })

  it('drops a Session title with a path, URL or credential shape like the completion announcement', () => {
    const titles = [
      'Fix the crash in C:\\Users\\alice\\secret-project\\app.ts',
      'Review https://internal.example.com/token?x=1',
      'Deploy with token sk-live-abcdefghijkl',
    ]
    for (const title of titles) {
      const { instance } = make({ readSessionTitle: () => title })
      instance.observe(root, event('turn/start', { turn: 1 }))
      expect(instance.snapshot().tasks[0]?.title).toBeUndefined()
    }
  })

  it('survives a throwing title reader without aborting event handling', () => {
    const { instance } = make({ readSessionTitle: () => { throw new Error('fixture title projection unavailable') } })
    expect(() => instance.observe(root, event('turn/start', { turn: 1 }))).not.toThrow()
    expect(instance.snapshot().tasks[0]).toMatchObject({ sessionId: 'session-1', state: 'running' })
    expect(instance.snapshot().tasks[0]?.title).toBeUndefined()
  })

  it('drops a tool name that is not a structural identifier', () => {
    const { instance } = make()
    instance.observe(root, event('turn/start', { turn: 1 }))
    instance.observe(root, event('tool/call', { turn: 1, step: 1, name: 'bash --token=abc' }))
    expect(instance.snapshot().tasks[0]?.tool).toBeUndefined()
  })

  it('bounds the retained sessions', () => {
    const { instance } = make({ maxTasks: 2 })
    instance.observe({ id: 'a', header: {} }, event('turn/start', { turn: 1 }))
    instance.observe({ id: 'b', header: {} }, event('turn/start', { turn: 1 }))
    instance.observe({ id: 'c', header: {} }, event('turn/start', { turn: 1 }))
    expect(instance.snapshot().tasks.map(task => task.sessionId)).toHaveLength(2)
  })

  it('expires a settled session after the retention window', () => {
    const { instance, advance } = make({ retentionMs: 100 })
    instance.observe(root, event('turn/start', { turn: 1 }))
    instance.observe(root, event('turn/end', { turn: 1, reason: { kind: 'completed' } }))
    advance(101)
    instance.observe({ id: 'other', header: {} }, event('turn/start', { turn: 1 }))
    expect(instance.snapshot().tasks.map(task => task.sessionId)).toEqual(['other'])
  })

  it('orders waiting before running before history', () => {
    const { instance } = make()
    instance.observe({ id: 'done', header: {} }, event('turn/start', { turn: 1 }))
    instance.observe({ id: 'done', header: {} }, event('turn/end', { turn: 1, reason: { kind: 'completed' } }))
    instance.observe({ id: 'run', header: {} }, event('turn/start', { turn: 1 }))
    instance.observe({ id: 'ask', header: {} }, event('turn/start', { turn: 1 }))
    instance.observe({ id: 'ask', header: {} }, event('tool/call', { turn: 1, step: 1, name: 'ask_user_question' }))
    expect(instance.snapshot().tasks.map(task => task.sessionId)).toEqual(['ask', 'run', 'done'])
  })

  it('coalesces listener fan-out and stops after dispose', async () => {
    vi.useFakeTimers()
    try {
      const { instance } = make({ coalesceMs: 10 })
      const seen: number[] = []
      instance.subscribe(snapshot => { seen.push(snapshot.tasks.length) })
      instance.observe(root, event('turn/start', { turn: 1 }))
      instance.observe(root, event('tool/call', { turn: 1, step: 1, name: 'bash' }))
      expect(seen).toEqual([])
      vi.advanceTimersByTime(10)
      expect(seen).toEqual([1])
      instance.dispose()
      instance.observe(root, event('turn/end', { turn: 1, reason: { kind: 'completed' } }))
      vi.advanceTimersByTime(10)
      expect(seen).toEqual([1])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Android team completion and progress', () => {
  function team(options: { readSessionTitle?: (session: TaskProgressSession) => unknown } = {}) {
    const { instance } = make()
    const wait = Promise.withResolvers<boolean>()
    const live = { id: root.id }
    let send!: (session: TaskProgressSession, event: TaskProgressEvent) => void
    const ctx: TaskEventContext = {
      on: (_, handler) => { send = handler; return () => undefined },
      get: name => name === 'agents' ? { get: () => live } : { waitForTreeWork: () => wait.promise },
    }
    const announced: number[] = []
    const events: TaskCompletionEvent[] = []
    const dispose = watchTaskCompletions(ctx, {
      progress: instance,
      readSessionTitle: options.readSessionTitle,
      onTaskCompleted: e => { announced.push(e.turn); events.push(e) },
    })
    const state = (id = root.id) => instance.snapshot().tasks.find(task => task.sessionId === id)?.state
    const states: Array<string | undefined> = []
    const stop = instance.subscribe(snapshot => { states.push(state()) })
    return { send, wait, state, states, announced, events, dispose: () => { stop(); dispose(); instance.dispose() } }
  }

  it('does not let the Android progress snapshot announce an intermediate lead success', async () => {
    vi.useFakeTimers()
    const { send, wait, state, announced, dispose } = team()
    try {
      send(root, event('turn/start', { turn: 1 }))
      send(child, event('turn/start', { turn: 1 }))
      send(root, event('turn/end', { turn: 1, reason: 'completed' }))
      await vi.advanceTimersByTimeAsync(1500)
      expect(state()).toBe('running')
      send(child, event('turn/end', { turn: 1, reason: 'completed' }))
      expect(state(child.id)).toBe('completed')
      send(root, event('turn/start', { turn: 2 }))
      wait.resolve(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(state()).toBe('running')
      expect(announced).toEqual([])
      send(root, event('turn/end', { turn: 2, reason: 'completed' }))
      await vi.advanceTimersByTimeAsync(1500)
      expect(state()).toBe('completed')
      expect(announced).toEqual([2])
    } finally { dispose(); vi.useRealTimers() }
  })

  it('does not reopen a held turn on a late tool event', async () => {
    vi.useFakeTimers()
    const { send, wait, state, announced, dispose } = team()
    try {
      send(root, event('turn/start', { turn: 1 }))
      send(root, event('turn/end', { turn: 1, reason: 'completed' }))
      send(root, event('tool/call', { turn: 1, name: 'ask_user_question' }))
      expect(state()).toBe('running')
      wait.resolve(true)
      await vi.advanceTimersByTimeAsync(1500)
      expect(state()).toBe('completed')
      expect(announced).toEqual([1])
    } finally { dispose(); vi.useRealTimers() }
  })

  it('keeps a same-number retry running when the preceding attempt was held', async () => {
    vi.useFakeTimers()
    const { send, wait, state, states, announced, dispose } = team()
    try {
      send(root, event('turn/start', { turn: 1 }))
      send(root, event('turn/end', { turn: 1, reason: 'completed' }))
      send(root, event('turn/start', { turn: 1 }))
      // A real turn/start reopens the task at once; the phone never sees it idle in between.
      expect(states).not.toContain('idle')
      wait.resolve(true)
      await vi.advanceTimersByTimeAsync(1500)
      expect(state()).toBe('running')
      expect(announced).toEqual([])
    } finally { dispose(); vi.useRealTimers() }
  })

  it('ignores a delayed older turn end while a newer lead turn is held', async () => {
    vi.useFakeTimers()
    const { send, wait, state, announced, dispose } = team()
    try {
      send(root, event('turn/start', { turn: 1 }))
      send(root, event('turn/end', { turn: 1, reason: 'completed' }))
      send(root, event('turn/start', { turn: 2 }))
      send(root, event('turn/end', { turn: 2, reason: 'completed' }))
      send(root, event('turn/end', { turn: 1, reason: 'completed' }))
      expect(state()).toBe('running')
      wait.resolve(true)
      await vi.advanceTimersByTimeAsync(1500)
      expect(state()).toBe('completed')
      expect(announced).toEqual([2])
    } finally { dispose(); vi.useRealTimers() }
  })

  it('does not re-announce an older turn after a newer one was announced', async () => {
    vi.useFakeTimers()
    const { send, wait, state, announced, dispose } = team()
    try {
      send(root, event('turn/start', { turn: 1 }))
      send(root, event('turn/end', { turn: 1, reason: 'completed' }))
      wait.resolve(true)
      await vi.advanceTimersByTimeAsync(1500)
      send(root, event('turn/start', { turn: 2 }))
      send(root, event('turn/end', { turn: 2, reason: 'completed' }))
      await vi.advanceTimersByTimeAsync(1500)
      send(root, event('turn/end', { turn: 1, reason: 'completed' }))
      await vi.advanceTimersByTimeAsync(1500)
      expect(announced).toEqual([1, 2])
      expect(state()).toBe('completed')
    } finally { dispose(); vi.useRealTimers() }
  })

  it('keeps the held announcement text and debounce across a repeated turn end', async () => {
    vi.useFakeTimers()
    const { send, wait, state, events, dispose } = team({ readSessionTitle: () => 'Fix login' })
    try {
      send(root, event('turn/start', { turn: 1 }))
      send(root, event('assistant/message', { turn: 1, message: { content: [{ type: 'text', text: '  \nLogin fixed.' }] } }))
      send(root, event('turn/end', { turn: 1, reason: 'completed' }))
      wait.resolve(true)
      await vi.advanceTimersByTimeAsync(600)
      send(root, event('turn/end', { turn: 1, reason: 'completed' }))
      await vi.advanceTimersByTimeAsync(400)
      expect(events).toEqual([{ sessionId: 'session-1', turn: 1, title: 'Fix login', body: 'Login fixed.' }])
      expect(state()).toBe('completed')
    } finally { dispose(); vi.useRealTimers() }
  })

  it('lets a same-turn failure supersede a held success', async () => {
    vi.useFakeTimers()
    const { send, wait, state, states, announced, dispose } = team()
    try {
      send(root, event('turn/start', { turn: 1 }))
      send(root, event('turn/end', { turn: 1, reason: 'completed' }))
      send(root, event('turn/end', { turn: 1, reason: 'error' }))
      expect(state()).toBe('failed')
      expect(states).not.toContain('idle')
      wait.resolve(true)
      await vi.advanceTimersByTimeAsync(1500)
      expect(state()).toBe('failed')
      expect(announced).toEqual([])
    } finally { dispose(); vi.useRealTimers() }
  })

  it('refreshes updatedAt when settling so a completion near 30 minutes is not pruned before coalescing emits', async () => {
    vi.useFakeTimers()
    const startMs = Date.now()
    const tracker = new TaskProgressTracker({ coalesceMs: 500, now: Date.now })
    const wait = Promise.withResolvers<boolean>()
    const live = { id: root.id }
    let send!: (session: TaskProgressSession, event: TaskProgressEvent) => void
    const ctx: TaskEventContext = {
      on: (_, handler) => { send = handler; return () => undefined },
      get: name => name === 'agents' ? { get: () => live } : { waitForTreeWork: () => wait.promise },
    }
    const snapshots: TaskProgressSnapshot[] = []
    const announced: number[] = []
    const stop = tracker.subscribe(snapshot => { snapshots.push(snapshot) })
    const dispose = watchTaskCompletions(ctx, {
      progress: tracker,
      onTaskCompleted: e => { announced.push(e.turn) },
    })
    try {
      send(root, event('turn/start', { turn: 1 }))
      send(root, event('turn/end', { turn: 1, reason: 'completed' }))
      await vi.advanceTimersByTimeAsync(30 * 60_000 - 100)
      wait.resolve(true)
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(500)
      const latest = snapshots.at(-1)?.tasks.find(task => task.sessionId === root.id)
      expect(latest?.state).toBe('completed')
      expect(latest?.updatedAt).toBeGreaterThanOrEqual(startMs + 30 * 60_000 - 100)
      expect(announced).toEqual([1])
    } finally { stop(); dispose(); tracker.dispose(); vi.useRealTimers() }
  })

  it('settles a held task to idle instead of sticking running when an unknown higher-turn event arrives', async () => {
    vi.useFakeTimers()
    const { send, wait, state, announced, dispose } = team()
    try {
      send(root, event('turn/start', { turn: 1 }))
      send(root, event('turn/end', { turn: 1, reason: 'completed' }))
      expect(state()).toBe('running')
      send(root, event('session/metadata', { turn: 2 }))
      expect(state()).toBe('idle')
      wait.resolve(true)
      await vi.advanceTimersByTimeAsync(1500)
      expect(state()).toBe('idle')
      expect(announced).toEqual([])
    } finally { dispose(); vi.useRealTimers() }
  })

  it('holds a legacy turn end without a number on the turn the tracker shows', async () => {
    vi.useFakeTimers()
    const held = team()
    try {
      held.send(root, event('turn/start', { turn: 3 }))
      held.send(root, event('turn/end', { reason: 'completed' }))
      expect(held.state()).toBe('running')
      held.wait.resolve(true)
      await vi.advanceTimersByTimeAsync(1500)
      expect(held.state()).toBe('completed')
      expect(held.announced).toEqual([3])
    } finally { held.dispose() }
    // Without any known turn there is nothing to hold; the legacy completion still announces.
    const bare = team()
    try {
      bare.send(root, event('turn/end', { reason: 'completed' }))
      bare.wait.resolve(true)
      await vi.advanceTimersByTimeAsync(1500)
      expect(bare.state()).toBe('completed')
      expect(bare.announced).toEqual([0])
    } finally { bare.dispose(); vi.useRealTimers() }
  })

  it('retires an expired success without leaving a running task or a completed snapshot', async () => {
    vi.useFakeTimers()
    const { send, wait, state, announced, dispose } = team()
    try {
      send(root, event('turn/start', { turn: 1 }))
      send(root, event('turn/end', { turn: 1, reason: 'completed' }))
      await vi.advanceTimersByTimeAsync(30 * 60_000)
      expect(state()).toBe('idle')
      wait.resolve(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(state()).toBe('idle')
      expect(announced).toEqual([])
    } finally { dispose(); vi.useRealTimers() }
  })

  it('keeps requests and failures visible and ignores late team success', async () => {
    vi.useFakeTimers()
    const { send, wait, state, announced, dispose } = team()
    try {
      send(root, event('turn/start', { turn: 1 }))
      send(root, event('turn/end', { turn: 1, reason: 'completed' }))
      send(root, event('turn/start', { turn: 2 }))
      send(root, event('tool/call', { turn: 2, name: 'ask_user_question' }))
      expect(state()).toBe('waiting')
      send(root, event('turn/end', { turn: 2, reason: 'error' }))
      expect(state()).toBe('failed')
      wait.resolve(true)
      await vi.advanceTimersByTimeAsync(1500)
      expect(state()).toBe('failed')
      expect(announced).toEqual([])
    } finally { dispose(); vi.useRealTimers() }
  })
})

describe('task progress hub channel', () => {
  it('fans out and replays the latest snapshot to a late sink', () => {
    const hub = new TaskEventHub()
    const first: string[] = []
    const late: string[] = []
    const firstSink = {
      broadcastTaskEvent: () => undefined,
      broadcastTaskProgress: (snapshot: TaskProgressSnapshot) => { first.push(snapshot.tasks.length.toString()) },
    }
    hub.add(firstSink)
    hub.broadcastProgress(emptyTaskProgress(5))
    hub.broadcastProgress({ version: 1, generatedAt: 6, tasks: [{
      sessionId: 'session-1', state: 'running', turn: 1, step: 0, startedAt: 1, updatedAt: 2,
    }] })
    const lateSink = {
      broadcastTaskEvent: () => undefined,
      broadcastTaskProgress: (snapshot: TaskProgressSnapshot) => { late.push(snapshot.tasks.length.toString()) },
    }
    hub.add(lateSink)
    expect(first).toEqual(['0', '1'])
    expect(late).toEqual(['1'])
  })

  it('skips sinks without the progress channel', () => {
    const hub = new TaskEventHub()
    const received: string[] = []
    hub.add({ broadcastTaskEvent: () => undefined })
    const progressSink = {
      broadcastTaskEvent: () => undefined,
      broadcastTaskProgress: (snapshot: TaskProgressSnapshot) => { received.push(String(snapshot.tasks.length)) },
    }
    hub.add(progressSink)
    hub.broadcastProgress(emptyTaskProgress())
    // The sink without the channel is skipped and the next sink still receives it.
    expect(received).toEqual(['0'])
  })
})
