import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PushTarget } from '../src/mobile-push/contracts.js'
import { installPushNavigation, parsePushReference, startPushNavigation } from '../src/mobile-push/navigation.js'

function fixture(search: string) {
  let sessionListener = () => {}
  let workspaceListener = () => {}
  const sessionState = { phase: 'pending' as 'pending' | 'ready', byId: {} as Record<string, unknown>, ids: [] as string[] }
  const workspaceState = { phase: 'pending' as 'pending' | 'ready', items: [] as unknown[] }
  const opened: string[] = []
  const notices: string[] = []
  const location = { href: `https://mobile.example.test/${search}`, search, pathname: '/', hash: '' }
  const history = {
    replaceState: vi.fn((_state: unknown, _title: string, url?: string | URL | null) => {
      const next = new URL(String(url), location.href)
      location.href = next.href
      location.search = next.search
    }),
  }
  const ctx = {
    sessions: { list: { getSnapshot: () => sessionState, subscribe: (fn: () => void) => { sessionListener = fn; return () => { sessionListener = () => {} } } } },
    workspaces: { list: { getSnapshot: () => workspaceState, subscribe: (fn: () => void) => { workspaceListener = fn; return () => { workspaceListener = () => {} } } } },
    uiWorkspace: { openSession: (id: string) => opened.push(id) },
  }
  return { ctx, location, history, opened, notices, ready: (list: 'sessions' | 'workspaces' | 'both' = 'both') => {
    if (list !== 'workspaces') sessionState.phase = 'ready'
    if (list !== 'sessions') workspaceState.phase = 'ready'
    sessionListener(); workspaceListener()
  },
    addSession: (id: string) => { sessionState.byId[id] = { id }; sessionState.ids.push(id) } }
}

/**
 * Stores that report to their listener inside `subscribe`, as some do, and count the
 * subscriptions they hand out and take back. Both lists are ready at once unless
 * `workspacesLast` is set: then the Workspace list turns ready as it is subscribed,
 * so the first complete check runs inside that call and not the Session one.
 */
function synchronousFixture(workspacesLast = false) {
  const f = fixture('')
  const taken = { sessions: 0, workspaces: 0 }
  const released = { sessions: 0, workspaces: 0 }
  const listeners: Record<'sessions' | 'workspaces', () => void> = { sessions: () => {}, workspaces: () => {} }
  f.ready(workspacesLast ? 'sessions' : 'both')
  f.addSession('s1')
  for (const name of ['sessions', 'workspaces'] as const) {
    (name === 'sessions' ? f.ctx.sessions : f.ctx.workspaces).list.subscribe = (listener: () => void) => {
      taken[name] += 1
      listeners[name] = listener
      if (name === 'workspaces' && workspacesLast) f.ready('workspaces')
      listener()
      return () => { released[name] += 1; listeners[name] = () => {} }
    }
  }
  return { ...f, taken, released, report: () => { listeners.sessions(); listeners.workspaces() } }
}

describe('authenticated mobile push navigation', () => {
  afterEach(() => vi.useRealTimers())

  it('waits for actual public Workspace and Session readiness, strips the ref, and opens an existing target once', async () => {
    const f = fixture('?mobile-push=opaque-ref')
    const resolve = vi.fn(async (): Promise<PushTarget | undefined> => ({ sessionId: 'session-1', interaction: 'current' }))
    const stop = installPushNavigation(f.ctx as never, { resolve, notify: key => f.notices.push(key), browser: { location: f.location as never, history: f.history as never } })
    expect(resolve).not.toHaveBeenCalled()
    f.addSession('session-1'); f.ready(); await vi.waitFor(() => expect(f.opened).toEqual(['session-1']))
    expect(f.history.replaceState).toHaveBeenCalledOnce()
    expect(f.location.search).toBe('')
    expect(resolve).toHaveBeenCalledWith('opaque-ref')
    f.ready(); expect(f.opened).toEqual(['session-1'])
    stop()
  })

  it.each(['resolves', 'rejects', 'times out'] as const)('leaves a disconnected browser reference for its next owner when it %s', async outcome => {
    vi.useFakeTimers()
    const f = fixture('?mobile-push=opaque-ref&keep=1')
    f.location.hash = '#fragment'
    f.addSession('s1')
    let connected = true
    let finish!: () => void
    const resolve = vi.fn(() => new Promise<PushTarget>((accept, reject) => {
      finish = () => outcome === 'rejects' ? reject(new Error('request failed')) : accept({ sessionId: 's1', interaction: 'current' })
    }))
    const notify = vi.fn()
    const onDeferred = vi.fn()
    const onSettled = vi.fn()
    const onConsumed = vi.fn(() => f.location.search)
    const options = { resolve, notify, onConsumed, onDeferred, onSettled, isConnected: () => connected, browser: f, pendingTimeoutMs: 100 }
    const stop = installPushNavigation(f.ctx as never, options)
    try {
      if (outcome !== 'times out') {
        f.ready()
        expect(resolve).toHaveBeenCalledExactlyOnceWith('opaque-ref')
      }
      connected = false
      if (outcome !== 'times out') finish()
      await vi.advanceTimersByTimeAsync(100)
      expect(onDeferred).toHaveBeenCalledOnce()
      expect(onConsumed).not.toHaveBeenCalled()
      expect(f.history.replaceState).not.toHaveBeenCalled()
      expect(f.location.search).toBe('?mobile-push=opaque-ref&keep=1')
      expect(f.opened).toEqual([])
      expect(onSettled).not.toHaveBeenCalled()
      expect(notify).not.toHaveBeenCalled()

      connected = true
      f.ready()
      const retry = vi.fn(async (): Promise<PushTarget> => ({ sessionId: 's1', interaction: 'current' }))
      const stopRetry = installPushNavigation(f.ctx as never, { ...options, resolve: retry })
      try {
        await vi.advanceTimersByTimeAsync(100)
        expect(retry).toHaveBeenCalledExactlyOnceWith('opaque-ref')
        expect(f.history.replaceState).toHaveBeenCalledExactlyOnceWith(null, '', '/?keep=1#fragment')
        // The callback observes the already-cleaned URL and only the successful consumption.
        expect(onConsumed.mock.results).toEqual([{ type: 'return', value: '?keep=1' }])
        expect(onDeferred).toHaveBeenCalledOnce()
        expect(onSettled).toHaveBeenCalledExactlyOnceWith('opened')
        expect(f.opened).toEqual(['s1'])
      } finally { stopRetry() }
    } finally { stop() }
  })

  it.each(['disconnect', 'throw', 'cancel'] as const)('runs the browser consume callback once even if it reenters and may %s', async action => {
    const f = fixture('?mobile-push=opaque-ref&keep=1'); f.addSession('s1'); f.ready()
    let connected = true
    const onDeferred = vi.fn()
    const onSettled = vi.fn()
    const resolve = vi.fn(async (): Promise<PushTarget> => ({ sessionId: 's1', interaction: 'current' }))
    const observed: string[] = []
    const onConsumed = vi.fn(() => {
      observed.push(f.location.search)
      connected = false
      f.ready()
      if (action === 'throw') throw new Error('consumer failed')
      if (action === 'cancel') stop()
    })
    const stop = installPushNavigation(f.ctx as never, { resolve, isConnected: () => connected, onConsumed, onDeferred, onSettled, notify: key => f.notices.push(key), browser: f })
    try {
      // Cross the promise continuations, including the reject fallback if used.
      await new Promise(done => setTimeout(done, 0))
      expect(resolve).toHaveBeenCalledExactlyOnceWith('opaque-ref')
      expect(observed).toEqual(['?keep=1'])
      expect(f.history.replaceState).toHaveBeenCalledOnce()
      expect(onDeferred).not.toHaveBeenCalled()
      expect(onSettled.mock.calls).toEqual(action === 'cancel' ? [] : [[action === 'throw' ? 'unavailable' : 'opened']])
      expect(f.opened).toEqual(action === 'disconnect' ? ['s1'] : [])
      expect(f.notices).toEqual(action === 'throw' ? ['session-unavailable'] : [])
    } finally { stop() }
  })

  it('reports one neutral outcome when the admitted workspace open throws', async () => {
    const f = fixture('?mobile-push=opaque-ref'); f.addSession('s1'); f.ready()
    let connected = true
    const open = vi.spyOn(f.ctx.uiWorkspace, 'openSession').mockImplementation(() => {
      connected = false
      throw new Error('workspace refused open')
    })
    const onDeferred = vi.fn()
    const onSettled = vi.fn()
    const stop = installPushNavigation(f.ctx as never, {
      resolve: async () => ({ sessionId: 's1', interaction: 'current' }), isConnected: () => connected, onDeferred, onSettled,
      notify: key => f.notices.push(key), browser: f,
    })
    try {
      await vi.waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith('s1'))
      expect(f.history.replaceState).toHaveBeenCalledOnce()
      expect(onDeferred).not.toHaveBeenCalled()
      expect(onSettled).toHaveBeenCalledExactlyOnceWith('unavailable')
      expect(f.notices).toEqual(['session-unavailable'])
    } finally { stop() }
  })

  it('preserves the ref when disposed during resolution so a replacement listener can open it', async () => {
    const f = fixture('?mobile-push=opaque-ref')
    f.addSession('session-1')
    let complete!: (target: PushTarget) => void
    const inFlight = new Promise<PushTarget>(resolve => { complete = resolve })
    const resolve = vi.fn(() => inFlight)
    const adapters = { notify: (key: string) => f.notices.push(key), browser: { location: f.location, history: f.history } }
    const stop = installPushNavigation(f.ctx as never, { ...adapters, resolve })
    f.ready()
    expect(resolve).toHaveBeenCalledExactlyOnceWith('opaque-ref')
    stop()
    complete({ sessionId: 'session-1', interaction: 'resolved' })
    await inFlight
    expect(f.location.search).toBe('?mobile-push=opaque-ref')
    expect(f.history.replaceState).not.toHaveBeenCalled()
    expect(f.opened).toEqual([])
    expect(f.notices).toEqual([])

    const retry = vi.fn(async (): Promise<PushTarget> => ({ sessionId: 'session-1', interaction: 'current' }))
    const stopRetry = installPushNavigation(f.ctx as never, { ...adapters, resolve: retry })
    await vi.waitFor(() => expect(f.opened).toEqual(['session-1']))
    expect(retry).toHaveBeenCalledExactlyOnceWith('opaque-ref')
    expect(f.location.search).toBe('')
    expect(f.history.replaceState).toHaveBeenCalledOnce()
    stopRetry()
  })

  it.each(['sessions', 'workspaces'] as const)('times out once when only %s is ready', readyList => {
    vi.useFakeTimers()
    const f = fixture('?mobile-push=opaque-ref&keep=1')
    const resolve = vi.fn()
    const stop = installPushNavigation(f.ctx as never, {
      resolve, pendingTimeoutMs: 100, notify: key => f.notices.push(key), browser: f,
    })
    f.ready(readyList)
    vi.advanceTimersByTime(99)
    f.ready(readyList)
    expect(f.notices).toEqual([])
    expect(f.location.search).toBe('?mobile-push=opaque-ref&keep=1')
    vi.advanceTimersByTime(1)
    expect(f.location.search).toBe('?keep=1')
    expect(f.notices).toEqual(['session-unavailable'])
    f.ready()
    vi.advanceTimersByTime(100)
    expect(resolve).not.toHaveBeenCalled()
    expect(f.history.replaceState).toHaveBeenCalledOnce()
    expect(f.notices).toEqual(['session-unavailable'])
    stop()
  })

  it('cancels the pending timeout on disposal without consuming the ref', () => {
    vi.useFakeTimers()
    const f = fixture('?mobile-push=opaque-ref')
    const stop = installPushNavigation(f.ctx as never, {
      resolve: vi.fn(), pendingTimeoutMs: 100, notify: key => f.notices.push(key), browser: f,
    })
    expect(vi.getTimerCount()).toBe(1)
    stop()
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(100)
    expect(f.location.search).toBe('?mobile-push=opaque-ref')
    expect(f.history.replaceState).not.toHaveBeenCalled()
    expect(f.notices).toEqual([])
  })

  it('cancels the pending timeout when resolution starts and consumes the ref only after rejection', async () => {
    vi.useFakeTimers()
    const f = fixture('?mobile-push=opaque-ref')
    let rejectResolve!: (reason: Error) => void
    const inFlight = new Promise<PushTarget>((_resolve, reject) => { rejectResolve = reject })
    const resolve = vi.fn(() => inFlight)
    const stop = installPushNavigation(f.ctx as never, {
      resolve, pendingTimeoutMs: 100, notify: key => f.notices.push(key), browser: f,
    })
    f.ready()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(100)
    expect(f.location.search).toBe('?mobile-push=opaque-ref')
    expect(f.notices).toEqual([])
    expect(resolve).toHaveBeenCalledExactlyOnceWith('opaque-ref')
    rejectResolve(new Error('request failed'))
    await vi.advanceTimersByTimeAsync(0)
    expect(f.location.search).toBe('')
    expect(f.notices).toEqual(['session-unavailable'])
    expect(f.opened).toEqual([])
    stop()
  })

  it.each([
    ['expired ref', async () => undefined],
    ['foreign ref', async () => undefined],
    ['missing session', async () => ({ sessionId: 'gone', interaction: 'current' } as const)],
    ['unknown interaction state', async () => ({ sessionId: 's1', interaction: 'future' } as unknown as PushTarget)],
  ])('%s shows neutral fallback without opening', async (_label, resolve) => {
    const f = fixture('?mobile-push=opaque-ref'); f.addSession('s1')
    const stop = installPushNavigation(f.ctx as never, { resolve, notify: key => f.notices.push(key), browser: { location: f.location as never, history: f.history as never } })
    f.ready(); await vi.waitFor(() => expect(f.history.replaceState).toHaveBeenCalledOnce())
    expect(f.opened).toEqual([]); expect(f.notices).toEqual(['session-unavailable']); expect(f.location.search).toBe('')
    stop()
  })

  it('opens a resolved target only as a session and does not answer or reopen an interaction', async () => {
    const f = fixture('?mobile-push=resolved-ref'); f.addSession('s1')
    const stop = installPushNavigation(f.ctx as never, { resolve: async () => ({ sessionId: 's1', interaction: 'resolved' }), notify: key => f.notices.push(key), browser: { location: f.location as never, history: f.history as never } })
    f.ready(); await vi.waitFor(() => expect(f.opened).toEqual(['s1']))
    expect(f.notices).toEqual(['session-resolved']); expect(f.opened).toHaveLength(1)
    stop()
  })

  it.each(['', '?mobile-push='])('uses the session-list fallback without a consume callback for %j', search => {
    const f = fixture(search)
    const onConsumed = vi.fn()
    const stop = installPushNavigation(f.ctx as never, { resolve: vi.fn(), onConsumed, notify: key => f.notices.push(key), browser: f })
    try {
      expect(f.notices).toEqual(['session-unavailable'])
      expect(f.opened).toEqual([])
      expect(f.location.search).toBe('')
      expect(onConsumed).not.toHaveBeenCalled()
    } finally { stop() }
  })

  it('supports the native task-session parameter without removing unrelated query state', async () => {
    const f = fixture('?dsh-session=YWJj&keep=1'); f.addSession('session-native')
    const stop = installPushNavigation(f.ctx as never, {
      parameter: 'dsh-session',
      resolve: async () => ({ sessionId: 'session-native', interaction: 'current' }),
      notify: key => f.notices.push(key),
      browser: { location: f.location as never, history: f.history as never },
    })
    f.ready(); await vi.waitFor(() => expect(f.opened).toEqual(['session-native']))
    expect(f.location.search).toBe('?keep=1')
    expect(f.history.replaceState).toHaveBeenCalledOnce()
    stop()
  })

  it('starts on demand for an explicit reference, opens the target and leaves the address alone', async () => {
    const f = fixture('?other=1')
    f.addSession('session-1'); f.ready()
    const resolve = vi.fn(async (): Promise<PushTarget | undefined> => ({ sessionId: 'session-1', interaction: 'current' }))
    const cancel = startPushNavigation(f.ctx as never, { resolve, notify: key => f.notices.push(key) }, 'opaque-ref')
    await vi.waitFor(() => expect(f.opened).toEqual(['session-1']))
    expect(resolve).toHaveBeenCalledExactlyOnceWith('opaque-ref')
    expect(f.notices).toEqual([])
    expect(f.history.replaceState).not.toHaveBeenCalled()
    expect(f.location.search).toBe('?other=1')
    cancel()
  })

  it('lets a newer attempt supersede an older one that is still resolving', async () => {
    const f = fixture('')
    f.addSession('session-1'); f.addSession('session-2'); f.ready()
    let completeFirst!: (target: PushTarget) => void
    const first = new Promise<PushTarget>(resolve => { completeFirst = resolve })
    const resolve = vi.fn((reference: string): Promise<PushTarget> => reference === 'older' ? first : Promise.resolve({ sessionId: 'session-2', interaction: 'current' }))
    const cancelOlder = startPushNavigation(f.ctx as never, { resolve, notify: key => f.notices.push(key) }, 'older')
    expect(resolve).toHaveBeenCalledExactlyOnceWith('older')
    cancelOlder()
    const cancelNewer = startPushNavigation(f.ctx as never, { resolve, notify: key => f.notices.push(key) }, 'newer')
    await vi.waitFor(() => expect(f.opened).toEqual(['session-2']))
    completeFirst({ sessionId: 'session-1', interaction: 'resolved' })
    await first
    expect(f.opened).toEqual(['session-2'])
    expect(f.notices).toEqual([])
    cancelNewer()
  })

  it('cancelling a pending attempt opens nothing and shows no notice', async () => {
    const f = fixture('')
    f.addSession('session-1')
    const resolve = vi.fn(async (): Promise<PushTarget | undefined> => ({ sessionId: 'session-1', interaction: 'current' }))
    const cancel = startPushNavigation(f.ctx as never, { resolve, notify: key => f.notices.push(key) }, 'opaque-ref')
    expect(resolve).not.toHaveBeenCalled()
    cancel()
    f.ready()
    await new Promise(done => setTimeout(done, 0))
    expect(resolve).not.toHaveBeenCalled()
    expect(f.opened).toEqual([])
    expect(f.notices).toEqual([])
  })

  it('accepts only a well-formed opaque reference', () => {
    expect(parsePushReference('aZ09_-')).toBe('aZ09_-')
    expect(parsePushReference('a'.repeat(256))).toBe('a'.repeat(256))
    for (const bad of ['a'.repeat(257), '', 'has space', 'x/y', 'x?y', '"', 'é', 7, null, undefined]) {
      expect(parsePushReference(bad)).toBeUndefined()
    }
  })

  it('shows the neutral notice and opens nothing when a reference cannot be opened', async () => {
    const f = fixture('')
    f.addSession('session-1'); f.ready()
    const resolve = vi.fn(async (): Promise<PushTarget | undefined> => undefined)
    const cancel = startPushNavigation(f.ctx as never, { resolve, notify: key => f.notices.push(key) }, 'gone-ref')
    await vi.waitFor(() => expect(f.notices).toEqual(['session-unavailable']))
    expect(resolve).toHaveBeenCalledExactlyOnceWith('gone-ref')
    expect(f.opened).toEqual([])
    cancel()
  })

  it('settles opened exactly once when the target opens', async () => {
    const f = fixture('')
    f.addSession('session-1'); f.ready()
    const settled: Array<[string, string[]]> = []
    const cancel = startPushNavigation(f.ctx as never, {
      resolve: async () => ({ sessionId: 'session-1', interaction: 'resolved' }),
      notify: key => f.notices.push(key),
      onSettled: outcome => { settled.push([outcome, [...f.opened]]) },
    }, 'opaque-ref')
    // The signal follows the open: the Session is already open when it arrives.
    await vi.waitFor(() => expect(settled).toEqual([['opened', ['session-1']]]))
    expect(f.notices).toEqual(['session-resolved'])
    f.ready(); await new Promise(done => setTimeout(done, 0))
    expect(settled).toEqual([['opened', ['session-1']]])
    expect(f.opened).toEqual(['session-1'])
    cancel()
  })

  it.each([
    ['cannot be resolved', async (): Promise<PushTarget | undefined> => undefined],
    ['rejects', async (): Promise<PushTarget> => { throw new Error('request failed') }],
  ])('settles unavailable exactly once when the resolver %s', async (_label, resolve) => {
    const f = fixture('')
    f.addSession('session-1'); f.ready()
    const onSettled = vi.fn()
    const cancel = startPushNavigation(f.ctx as never, { resolve, notify: key => f.notices.push(key), onSettled }, 'gone-ref')
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledExactlyOnceWith('unavailable'))
    expect(f.notices).toEqual(['session-unavailable'])
    expect(f.opened).toEqual([])
    cancel()
    expect(onSettled).toHaveBeenCalledOnce()
  })

  it.each(['resolves', 'rejects'] as const)('never settles after the attempt is cancelled, nor after disposal mid-resolution when it later %s', async late => {
    const f = fixture('')
    f.addSession('session-1')
    const onSettled = vi.fn()
    const notify = (key: string): void => { f.notices.push(key) }
    // Cancelled before resolution: readiness arrives for an attempt that no longer listens.
    const pending = startPushNavigation(f.ctx as never, { resolve: vi.fn(async (): Promise<PushTarget | undefined> => ({ sessionId: 'session-1', interaction: 'current' })), notify, onSettled }, 'pending-ref')
    pending()
    f.ready()
    // Cancelled mid-resolution: a late answer, either way, must not settle it.
    let settle!: () => void
    const inFlight = new Promise<PushTarget>((resolve, reject) => {
      settle = () => { if (late === 'resolves') resolve({ sessionId: 'session-1', interaction: 'resolved' }); else reject(new Error('request failed')) }
    })
    const resolve = vi.fn(() => inFlight)
    const held = startPushNavigation(f.ctx as never, { resolve, notify, onSettled }, 'held-ref')
    expect(resolve).toHaveBeenCalledExactlyOnceWith('held-ref')
    held()
    settle()
    await inFlight.catch(() => undefined)
    await new Promise(done => setTimeout(done, 0))
    expect(onSettled).not.toHaveBeenCalled()
    expect(f.opened).toEqual([])
    expect(f.notices).toEqual([])
  })

  it('defers before it first resolves while its connection fence answers false: no resolve, no settlement, onDeferred once', async () => {
    const f = fixture('')
    f.addSession('session-1'); f.ready()
    let connected = false
    const resolve = vi.fn(async (): Promise<PushTarget> => ({ sessionId: 'session-1', interaction: 'current' }))
    const onSettled = vi.fn()
    const onDeferred = vi.fn()
    const cancel = startPushNavigation(f.ctx as never, { resolve, notify: key => f.notices.push(key), onSettled, isConnected: () => connected, onDeferred }, 'held-ref')
    expect(resolve).not.toHaveBeenCalled()
    expect(onDeferred).toHaveBeenCalledOnce()
    expect(onSettled).not.toHaveBeenCalled()
    expect(f.notices).toEqual([])
    // The attempt has stopped for good: a connection that returns and a readiness that repeats revive nothing.
    connected = true
    f.ready()
    await new Promise(done => setTimeout(done, 0))
    expect(resolve).not.toHaveBeenCalled()
    expect(onDeferred).toHaveBeenCalledOnce()
    expect(f.opened).toEqual([])
    cancel()
  })

  it('defers at the boundary after resolve while its connection fence answers false: nothing opens, nothing settles, onDeferred once', async () => {
    const f = fixture('')
    f.addSession('session-1'); f.ready()
    let connected = true
    const isConnected = vi.fn(() => connected)
    const resolve = vi.fn(async (): Promise<PushTarget> => ({ sessionId: 'session-1', interaction: 'resolved' }))
    const onSettled = vi.fn()
    const onDeferred = vi.fn()
    const cancel = startPushNavigation(f.ctx as never, { resolve, notify: key => f.notices.push(key), onSettled, isConnected, onDeferred }, 'held-ref')
    expect(resolve).toHaveBeenCalledExactlyOnceWith('held-ref')
    connected = false
    await vi.waitFor(() => expect(onDeferred).toHaveBeenCalledOnce())
    // Fenced once before the resolve and once more at the settlement boundary.
    expect(isConnected).toHaveBeenCalledTimes(2)
    expect(f.opened).toEqual([])
    expect(f.notices).toEqual([])
    expect(onSettled).not.toHaveBeenCalled()
    cancel()
  })

  it.each([
    ['an unresolvable target', async (): Promise<PushTarget | undefined> => undefined, true],
    ['a Session missing from the list', async (): Promise<PushTarget> => ({ sessionId: 'gone', interaction: 'current' }), true],
    ['a rejected resolve', async (): Promise<PushTarget> => { throw new Error('request failed') }, true],
    ['the readiness wait timing out', vi.fn<() => Promise<PushTarget>>(), false],
  ])('defers instead of reporting unavailable for %s while its connection fence answers false', async (_label, resolve, ready) => {
    vi.useFakeTimers()
    const f = fixture('')
    f.addSession('session-1')
    const isConnected = vi.fn(() => true)
    const onSettled = vi.fn()
    const onDeferred = vi.fn()
    const cancel = startPushNavigation(f.ctx as never, { resolve, notify: key => f.notices.push(key), onSettled, isConnected, onDeferred, pendingTimeoutMs: 100 }, 'gone-ref')
    if (ready) f.ready()
    // The connection drops after the start fence and before the outcome.
    isConnected.mockReturnValue(false)
    await vi.advanceTimersByTimeAsync(100)
    expect(onDeferred).toHaveBeenCalledOnce()
    expect(onSettled).not.toHaveBeenCalled()
    expect(f.notices).toEqual([])
    expect(f.opened).toEqual([])
    if (!ready) expect(resolve).not.toHaveBeenCalled()
    cancel()
  })

  it('opens and settles opened while its connection fence answers true: read before the resolve and immediately before the open', async () => {
    const f = fixture('')
    f.addSession('session-1'); f.ready()
    const order: string[] = []
    const resolve = vi.fn(async (): Promise<PushTarget> => { order.push('resolve'); return { sessionId: 'session-1', interaction: 'current' } })
    const isConnected = vi.fn((): boolean => { order.push('fence'); return true })
    const openSession = f.ctx.uiWorkspace.openSession
    f.ctx.uiWorkspace.openSession = (id: string): number => { order.push('open'); return openSession(id) }
    const onSettled = vi.fn()
    const onDeferred = vi.fn()
    const cancel = startPushNavigation(f.ctx as never, { resolve, notify: key => f.notices.push(key), onSettled, isConnected, onDeferred }, 'opaque-ref')
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledExactlyOnceWith('opened'))
    expect(order).toEqual(['fence', 'resolve', 'fence', 'open'])
    expect(f.notices).toEqual([])
    expect(onDeferred).not.toHaveBeenCalled()
    cancel()
  })

  it('reports unavailable exactly as before when no connection fence is given', async () => {
    const f = fixture('')
    f.addSession('session-1'); f.ready()
    const onSettled = vi.fn()
    const onDeferred = vi.fn()
    const cancel = startPushNavigation(f.ctx as never, { resolve: async () => undefined, notify: key => f.notices.push(key), onSettled, onDeferred }, 'gone-ref')
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledExactlyOnceWith('unavailable'))
    expect(f.notices).toEqual(['session-unavailable'])
    expect(f.opened).toEqual([])
    expect(onDeferred).not.toHaveBeenCalled()
    cancel()
  })

  it.each(['sessions', 'workspaces'] as const)('releases every readiness subscription exactly once when the attempt defers inside the %s subscribe, and never resolves', async last => {
    const f = synchronousFixture(last === 'workspaces')
    const isConnected = vi.fn(() => false)
    const resolve = vi.fn(async (): Promise<PushTarget> => ({ sessionId: 's1', interaction: 'current' }))
    const onDeferred = vi.fn()
    const onSettled = vi.fn()
    const cancel = startPushNavigation(f.ctx as never, { resolve, notify: key => f.notices.push(key), isConnected, onDeferred, onSettled }, 'held-ref')
    expect(onDeferred).toHaveBeenCalledOnce()
    expect(onSettled).not.toHaveBeenCalled()
    expect(resolve).not.toHaveBeenCalled()
    // The fence answered inside a subscribe call, before that call could return its unsubscriber.
    expect(isConnected).toHaveBeenCalledOnce()
    // Nothing taken outlives the attempt, and nothing more is taken.
    expect(f.released).toEqual(f.taken)
    expect(f.taken).toEqual({ sessions: 1, workspaces: last === 'workspaces' ? 1 : 0 })
    // Stopped for good: a later report and a later cancel revive nothing and release nothing twice.
    f.report()
    cancel()
    await new Promise(done => setTimeout(done, 0))
    expect(resolve).not.toHaveBeenCalled()
    expect(f.released).toEqual(f.taken)
    expect(f.opened).toEqual([])
    expect(f.notices).toEqual([])
  })

  it('opens once and still releases every readiness subscription exactly once when both stores report synchronously and the fence answers true', async () => {
    const f = synchronousFixture()
    const resolve = vi.fn(async (): Promise<PushTarget> => ({ sessionId: 's1', interaction: 'current' }))
    const onSettled = vi.fn()
    const onDeferred = vi.fn()
    const cancel = startPushNavigation(f.ctx as never, { resolve, notify: key => f.notices.push(key), isConnected: () => true, onSettled, onDeferred }, 'opaque-ref')
    expect(f.taken).toEqual({ sessions: 1, workspaces: 1 })
    expect(resolve).toHaveBeenCalledExactlyOnceWith('opaque-ref')
    await vi.waitFor(() => expect(f.opened).toEqual(['s1']))
    expect(onSettled).toHaveBeenCalledExactlyOnceWith('opened')
    expect(onDeferred).not.toHaveBeenCalled()
    expect(f.notices).toEqual([])
    // A live attempt keeps its subscriptions: each goes once, when the attempt is cancelled.
    expect(f.released).toEqual({ sessions: 0, workspaces: 0 })
    cancel()
    expect(f.released).toEqual({ sessions: 1, workspaces: 1 })
    f.report()
    await new Promise(done => setTimeout(done, 0))
    expect(f.opened).toEqual(['s1'])
    expect(resolve).toHaveBeenCalledOnce()
    expect(f.released).toEqual({ sessions: 1, workspaces: 1 })
  })
})
