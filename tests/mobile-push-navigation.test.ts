import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PushTarget } from '../src/mobile-push/contracts.js'
import { installPushNavigation } from '../src/mobile-push/navigation.js'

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

  it('uses the session-list fallback for a URL without a ref', () => {
    const f = fixture('')
    const stop = installPushNavigation(f.ctx as never, { resolve: vi.fn(), notify: key => f.notices.push(key), browser: { location: f.location as never, history: f.history as never } })
    expect(f.notices).toEqual(['session-unavailable']); expect(f.opened).toEqual([]); stop()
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
})
