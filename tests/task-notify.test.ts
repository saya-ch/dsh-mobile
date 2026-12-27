import { createHash } from 'node:crypto'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  backgroundNotificationsWillPost,
  decodeTaskNotificationNavigate,
  fireTaskNotifyEvent,
  hasPendingInputQuestion,
  installTaskCompletionWatcher,
  isDeviceRevokedPayload,
  observeTaskActivity,
  parseTaskNotifyPayload,
  pendingInputQuestionKey,
  readComposerBusyState,
  readSessionLabel,
  sessionIdFromNotificationRoute,
  TASK_NOTIFY_LIMITS,
  TASK_NOTIFY_QUIET_MS,
  taskCompletionTag,
  taskNotificationNavigate,
  TaskNotifyTracker,
} from '../src/task-notify.js'

function format(kind: 'done' | 'question', sessionLabel: string): { title: string; body: string } {
  return kind === 'done'
    ? { title: 'Task finished', body: sessionLabel === '' ? 'DSH task finished' : `DSH task finished: ${sessionLabel}` }
    : { title: 'Input needed', body: 'DSH waits for your choice' }
}

function trackerAt(startMs = 1_000_000) {
  let now = startMs
  const tracker = new TaskNotifyTracker({ quietMs: 90_000, now: () => now, format })
  return { tracker, advance: (ms: number) => { now += ms } }
}

function hiddenSnapshot(overrides: Partial<Parameters<TaskNotifyTracker['evaluate']>[0]> = {}) {
  return {
    pageHidden: true, pendingQuestion: false, questionKey: undefined, sessionLabel: 'demo', composerBusy: false,
    ...overrides,
  }
}

describe('task completion tracker', () => {
  it('notifies once after the quiet period, then stays silent until new activity', () => {
    const { tracker, advance } = trackerAt()
    tracker.markActivity()
    expect(tracker.evaluate(hiddenSnapshot())).toBeUndefined()
    advance(TASK_NOTIFY_QUIET_MS - 1)
    expect(tracker.evaluate(hiddenSnapshot())).toBeUndefined()
    advance(1)
    const event = tracker.evaluate(hiddenSnapshot())
    expect(event?.kind).toBe('done')
    expect(event?.tag).toBe('dsh-task-done')
    expect(tracker.evaluate(hiddenSnapshot())).toBeUndefined()
    tracker.markActivity()
    advance(TASK_NOTIFY_QUIET_MS)
    expect(tracker.evaluate(hiddenSnapshot())?.kind).toBe('done')
  })

  it('stays silent while the page is visible and without any activity', () => {
    const { tracker, advance } = trackerAt()
    expect(tracker.evaluate({ ...hiddenSnapshot(), pageHidden: false })).toBeUndefined()
    tracker.markActivity()
    advance(TASK_NOTIFY_QUIET_MS * 2)
    expect(tracker.evaluate({ ...hiddenSnapshot(), pageHidden: false })).toBeUndefined()
  })

  it('never announces a stale run', () => {
    const { tracker, advance } = trackerAt()
    tracker.markActivity()
    advance(31 * 60_000)
    expect(tracker.evaluate(hiddenSnapshot())).toBeUndefined()
    // The stale activity is dropped, so later silence alone cannot notify.
    advance(TASK_NOTIFY_QUIET_MS)
    expect(tracker.evaluate(hiddenSnapshot())).toBeUndefined()
  })

  it('notifies a waiting question immediately and deduplicates its key', () => {
    const { tracker } = trackerAt()
    const first = tracker.evaluate(hiddenSnapshot({ pendingQuestion: true, questionKey: 'q-1' }))
    expect(first?.kind).toBe('question')
    expect(first?.tag).toMatch(/^dsh-task-question-[a-f0-9]{32}$/u)
    expect(tracker.evaluate(hiddenSnapshot({ pendingQuestion: true, questionKey: 'q-1' }))).toBeUndefined()
    expect(tracker.evaluate(hiddenSnapshot({ pendingQuestion: true, questionKey: 'q-2' }))?.kind).toBe('question')
  })

  it('suppresses completion while input is pending and remembers seen questions', () => {
    const { tracker, advance } = trackerAt()
    tracker.markActivity()
    advance(TASK_NOTIFY_QUIET_MS * 2)
    // Visible question: no notify, but the key is remembered.
    expect(tracker.evaluate({ ...hiddenSnapshot({ pendingQuestion: true, questionKey: 'q-9' }), pageHidden: false })).toBeUndefined()
    expect(tracker.evaluate(hiddenSnapshot({ pendingQuestion: true, questionKey: 'q-9' }))).toBeUndefined()
    // Resolved elsewhere with the run long quiet: completion fires.
    expect(tracker.evaluate(hiddenSnapshot())?.kind).toBe('done')
  })

  it('anchors the quiet clock on the busy-to-idle transition', () => {
    const { tracker, advance } = trackerAt()
    expect(tracker.evaluate(hiddenSnapshot({ composerBusy: true }))).toBeUndefined()
    advance(TASK_NOTIFY_QUIET_MS * 2)
    // Still busy: no completion while the run holds the composer.
    expect(tracker.evaluate(hiddenSnapshot({ composerBusy: true }))).toBeUndefined()
    tracker.markActivity()
    // Busy since the first observation: long enough to announce at once.
    expect(tracker.evaluate(hiddenSnapshot({ composerBusy: false }))?.kind).toBe('done')
  })

  it('exposes the pending anchor delay for exact timer scheduling', () => {
    const { tracker, advance } = trackerAt()
    expect(tracker.pendingAnchorDelayMs()).toBeUndefined()
    tracker.evaluate(hiddenSnapshot({ composerBusy: true }))
    expect(tracker.pendingAnchorDelayMs()).toBeUndefined()
    tracker.evaluate(hiddenSnapshot({ composerBusy: false }))
    expect(tracker.pendingAnchorDelayMs()).toBe(10_000)
    advance(4_000)
    expect(tracker.pendingAnchorDelayMs()).toBe(6_000)
    advance(6_000)
    expect(tracker.evaluate(hiddenSnapshot({ composerBusy: false }))?.kind).toBe('done')
    expect(tracker.pendingAnchorDelayMs()).toBeUndefined()
  })

  it('announces a long run the moment it ends', () => {
    const { tracker, advance } = trackerAt()
    tracker.evaluate(hiddenSnapshot({ composerBusy: true }))
    advance(25_000)
    expect(tracker.evaluate(hiddenSnapshot({ composerBusy: false }))?.kind).toBe('done')
    // Already announced: stays silent without new activity.
    expect(tracker.evaluate(hiddenSnapshot({ composerBusy: false }))).toBeUndefined()
  })

  it('holds a short run for the grace period instead of announcing at once', () => {
    const { tracker, advance } = trackerAt()
    tracker.evaluate(hiddenSnapshot({ composerBusy: true }))
    advance(5_000)
    expect(tracker.evaluate(hiddenSnapshot({ composerBusy: false }))).toBeUndefined()
    advance(9_999)
    expect(tracker.evaluate(hiddenSnapshot({ composerBusy: false }))).toBeUndefined()
    advance(1)
    expect(tracker.evaluate(hiddenSnapshot({ composerBusy: false }))?.kind).toBe('done')
  })

  it('prefers the waiting question over an ending run', () => {
    const { tracker, advance } = trackerAt()
    tracker.evaluate(hiddenSnapshot({ composerBusy: true }))
    advance(25_000)
    const event = tracker.evaluate(hiddenSnapshot({ composerBusy: false, pendingQuestion: true, questionKey: 'q-x' }))
    expect(event?.kind).toBe('question')
  })

  it('announces completion right after the grace period without waiting out quiet', () => {    const { tracker, advance } = trackerAt()
    tracker.evaluate(hiddenSnapshot({ composerBusy: true }))
    expect(tracker.evaluate(hiddenSnapshot({ composerBusy: false }))).toBeUndefined()
    advance(9_999)
    expect(tracker.evaluate(hiddenSnapshot({ composerBusy: false }))).toBeUndefined()
    advance(1)
    expect(tracker.evaluate(hiddenSnapshot({ composerBusy: false }))?.kind).toBe('done')
    // Already announced: stays silent without new activity.
    expect(tracker.evaluate(hiddenSnapshot({ composerBusy: false }))).toBeUndefined()
  })

  it('absorbs composer flicker inside the grace period', () => {
    const { tracker, advance } = trackerAt()
    tracker.evaluate(hiddenSnapshot({ composerBusy: true }))
    tracker.evaluate(hiddenSnapshot({ composerBusy: false }))
    advance(5_000)
    // Busy again before grace elapsed: the pending announcement is dropped.
    expect(tracker.evaluate(hiddenSnapshot({ composerBusy: true }))).toBeUndefined()
    advance(60_000)
    expect(tracker.evaluate(hiddenSnapshot({ composerBusy: true }))).toBeUndefined()
  })

  it('treats an ending watched on screen as seen', () => {
    const { tracker, advance } = trackerAt()
    tracker.evaluate(hiddenSnapshot({ composerBusy: true, pageHidden: false }))
    tracker.evaluate(hiddenSnapshot({ composerBusy: false, pageHidden: false }))
    // Backgrounding later with no new activity stays silent.
    advance(TASK_NOTIFY_QUIET_MS * 2)
    expect(tracker.evaluate(hiddenSnapshot({ composerBusy: false }))).toBeUndefined()
    // A new run re-arms normally.
    tracker.markActivity()
    advance(TASK_NOTIFY_QUIET_MS)
    expect(tracker.evaluate(hiddenSnapshot({ composerBusy: false }))?.kind).toBe('done')
  })

  it('reads the composer busy signal like the media actions do', () => {
    const idle = {
      querySelector: (selectors: string) => selectors.includes('[data-composer-card]')
        ? {
            getAttribute: () => null,
            querySelector: () => ({ disabled: false, readOnly: false, getAttribute: () => null }),
          }
        : null,
    } as unknown as ParentNode
    expect(readComposerBusyState(idle)).toBe(false)
    const busyAria = {
      querySelector: () => ({ getAttribute: (name: string) => name === 'aria-busy' ? 'true' : null, querySelector: () => null }),
    } as unknown as ParentNode
    expect(readComposerBusyState(busyAria)).toBe(true)
    const busyDisabled = {
      querySelector: () => ({
        getAttribute: () => null,
        querySelector: () => ({ disabled: true, readOnly: false, getAttribute: () => null }),
      }),
    } as unknown as ParentNode
    expect(readComposerBusyState(busyDisabled)).toBe(true)
    expect(readComposerBusyState({ querySelector: () => null } as unknown as ParentNode)).toBe(false)
    expect(readComposerBusyState({} as ParentNode)).toBe(false)
  })

  it('bounds session labels for the wire', () => {
    expect(readSessionLabel(undefined)).toBe('')
    expect(readSessionLabel('  demo session  ')).toBe('demo session')
    expect(readSessionLabel('x'.repeat(200)).length).toBe(80)
    expect(readSessionLabel('a\u0000b')).toBe('a b')
  })

  it('parses host-pushed payloads and rejects malformed frames', () => {
    expect(parseTaskNotifyPayload('{"sessionId":"s-1","turn":2}')).toEqual({ sessionId: 's-1', turn: 2 })
    expect(parseTaskNotifyPayload('{"sessionId":"s-1"}')).toEqual({ sessionId: 's-1', turn: 0 })
    expect(parseTaskNotifyPayload('not-json')).toBeUndefined()
    expect(parseTaskNotifyPayload('{"sessionId":""}')).toBeUndefined()
    expect(parseTaskNotifyPayload('{"sessionId":42}')).toBeUndefined()
    expect(parseTaskNotifyPayload(null)).toBeUndefined()
    expect(parseTaskNotifyPayload(['s-1'])).toBeUndefined()
  })

  it('accepts only the authenticated device-revoked event marker', () => {
    expect(isDeviceRevokedPayload('{"reason":"device_revoked"}')).toBe(true)
    expect(isDeviceRevokedPayload({ reason: 'device_expired' })).toBe(false)
    expect(isDeviceRevokedPayload('not-json')).toBe(false)
  })

  it('stays silent without a native bridge', () => {
    expect(fireTaskNotifyEvent({ kind: 'done', title: 't', body: 'b', tag: 'dsh-task-done' })).toBe(false)
  })

  it('requires enabled, connected and canPost before yielding', () => {
    expect(backgroundNotificationsWillPost({ enabled: true, connected: true, canPost: true })).toBe(true)
    expect(backgroundNotificationsWillPost({ enabled: true, connected: true })).toBe(false)
    expect(backgroundNotificationsWillPost({ enabled: true, connected: true, canPost: false })).toBe(false)
    expect(backgroundNotificationsWillPost({ enabled: true, connected: false, canPost: true })).toBe(false)
    expect(backgroundNotificationsWillPost({ enabled: false, connected: true, canPost: true })).toBe(false)
    expect(backgroundNotificationsWillPost({ enabled: true, canPost: true })).toBe(false)
    expect(backgroundNotificationsWillPost({ enabled: 'true', connected: true, canPost: true })).toBe(false)
    expect(backgroundNotificationsWillPost({ enabled: true, connected: true, canPost: 'true' })).toBe(false)
    expect(backgroundNotificationsWillPost(null)).toBe(false)
    expect(backgroundNotificationsWillPost([])).toBe(false)
  })

  it('yields a completed-turn notification when the App will post it', async () => {
    const invoke = vi.fn(async (action: string) => action === 'notification.background.get'
      ? { enabled: true, connected: true, canPost: true }
      : undefined)
    const previous = (globalThis as { window?: unknown }).window
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        __DSH_MOBILE_NATIVE__: {
          capabilities: async () => ['notification.notify', 'notification.background.get'],
          invoke,
        },
      },
    })
    try {
      expect(fireTaskNotifyEvent({ kind: 'done', title: 't', body: 'b', tag: 'dsh-task-done' })).toBe(true)
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('notification.background.get', {}))
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(invoke.mock.calls.some(([action]) => action === 'notification.notify')).toBe(false)
    } finally {
      if (previous === undefined) delete (globalThis as { window?: unknown }).window
      else Object.defineProperty(globalThis, 'window', { configurable: true, value: previous })
    }
  })

  it('still posts when canPost is false/missing, the App is reconnecting, or the probe fails', async () => {
    const cases: Array<{ report?: unknown; reject?: boolean }> = [
      // Android blocked the task channel: the App records notify:blocked and
      // does not post, so the page must NOT yield.
      { report: { enabled: true, connected: true, canPost: false } },
      // Older App report lacks canPost entirely: same conservative fallback.
      { report: { enabled: true, connected: true } },
      { report: { enabled: true, connected: false, canPost: true } },
      { report: { enabled: true } },
      { reject: true },
    ]
    for (const item of cases) {
      const invoke = vi.fn(async (action: string) => {
        if (action === 'notification.background.get') {
          if (item.reject === true) throw new Error('background unavailable')
          return item.report
        }
        return undefined
      })
      const previous = (globalThis as { window?: unknown }).window
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
          __DSH_MOBILE_NATIVE__: {
            capabilities: async () => ['notification.notify', 'notification.background.get'],
            invoke,
          },
        },
      })
      try {
        fireTaskNotifyEvent({ kind: 'done', title: 't', body: 'b', tag: 'dsh-task-done' })
        await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('notification.notify', expect.anything()))
      } finally {
        if (previous === undefined) delete (globalThis as { window?: unknown }).window
        else Object.defineProperty(globalThis, 'window', { configurable: true, value: previous })
      }
    }
  })

  it('never probes the background service for a question notification', async () => {
    const invoke = vi.fn(async (_action?: string) => undefined)
    const previous = (globalThis as { window?: unknown }).window
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        __DSH_MOBILE_NATIVE__: {
          capabilities: async () => ['notification.notify', 'notification.background.get'],
          invoke,
        },
      },
    })
    try {
      fireTaskNotifyEvent({ kind: 'question', title: 't', body: 'b', tag: 'dsh-task-question-x' })
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('notification.notify', expect.anything()))
      expect(invoke.mock.calls.some(call => call[0] === 'notification.background.get')).toBe(false)
    } finally {
      if (previous === undefined) delete (globalThis as { window?: unknown }).window
      else Object.defineProperty(globalThis, 'window', { configurable: true, value: previous })
    }
  })

  it('passes the optional same-origin target through the native bridge', async () => {
    const invoke = vi.fn(async () => undefined)
    const previous = (globalThis as { window?: unknown }).window
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { __DSH_MOBILE_NATIVE__: { capabilities: async () => ['notification.notify'], invoke } },
    })
    try {
      expect(fireTaskNotifyEvent({
        kind: 'done', title: 't', body: 'b', tag: 'dsh-task-done',
        navigate: '/?dsh-session=YWJj',
      })).toBe(true)
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('notification.notify', {
        title: 't', body: 'b', tag: 'dsh-task-done', navigate: '/?dsh-session=YWJj',
      }))
    } finally {
      if (previous === undefined) delete (globalThis as { window?: unknown }).window
      else Object.defineProperty(globalThis, 'window', { configurable: true, value: previous })
    }
  })

  it('uses safe bounded tags for arbitrary question keys', () => {
    const { tracker } = trackerAt()
    const event = tracker.evaluate(hiddenSnapshot({ pendingQuestion: true, questionKey: 'Q 1/2: pick!' }))
    expect(event?.tag).toMatch(/^dsh-task-question-[a-f0-9]{32}$/u)
    expect(event?.tag.length).toBeLessThanOrEqual(TASK_NOTIFY_LIMITS.tag)
    const different = tracker.evaluate(hiddenSnapshot({ pendingQuestion: true, questionKey: 'Q-1-2-pick' }))
    expect(different?.tag).not.toBe(event?.tag)
  })

  it('keeps completed turns separate with bounded native tags', () => {
    // Fixed cross-language vector shared with BackgroundTaskNotificationTest.kt:
    // sha256(JSON.stringify('session-a'))[0..16) in hex.
    expect(taskCompletionTag('session-a', 1)).toBe('dsh-task-done-87a30b60acd1d5bacecf99e4e88a639e-1')
    expect(taskCompletionTag('a/b', 1)).toBe('dsh-task-done-f5effa31772a3689cb116700c569f4b7-1')
    expect(taskCompletionTag('session-a', 2)).not.toBe(taskCompletionTag('session-a', 1))
    const sharedPrefix = 'x'.repeat(200)
    const first = parseTaskNotifyPayload({ sessionId: `${sharedPrefix}-one`, turn: Number.MAX_SAFE_INTEGER })!
    const second = parseTaskNotifyPayload({ sessionId: `${sharedPrefix}-two`, turn: Number.MAX_SAFE_INTEGER })!
    expect(first.sessionId).toBe(`${sharedPrefix}-one`)
    const firstTag = taskCompletionTag(first.sessionId, first.turn)
    expect(firstTag.length).toBeLessThanOrEqual(TASK_NOTIFY_LIMITS.tag)
    expect(firstTag.endsWith(`-${String(Number.MAX_SAFE_INTEGER)}`)).toBe(true)
    expect(taskCompletionTag(second.sessionId, second.turn)).not.toBe(firstTag)
    expect(taskCompletionTag(first.sessionId, 1)).not.toBe(taskCompletionTag(first.sessionId, 2))
    expect(taskCompletionTag('任务甲', 1)).not.toBe(taskCompletionTag('任务乙', 1))
    expect(taskCompletionTag('Session-A', 1)).not.toBe(taskCompletionTag('session-a', 1))
    expect(taskCompletionTag('\ud800', 1)).not.toBe(taskCompletionTag('\ud801', 1))
    expect(taskCompletionTag(first.sessionId, first.turn)).toBe(firstTag)
  })

  it('round-trips bounded Unicode notification routes', () => {
    const route = taskNotificationNavigate('会话-a')
    expect(route).toMatch(/^\/\?dsh-session=[A-Za-z0-9_-]+$/u)
    const encoded = route?.slice(route.indexOf('dsh-session=') + 'dsh-session='.length)
    expect(decodeTaskNotificationNavigate(encoded)).toBe('会话-a')
    expect(decodeTaskNotificationNavigate('not base64')).toBeUndefined()
    expect(decodeTaskNotificationNavigate('A'.repeat(257))).toBeUndefined()
    expect(taskNotificationNavigate('x'.repeat(300))).toBeUndefined()
  })

  it('resolves only the App notification route into a Session id', () => {
    const route = taskNotificationNavigate('会话-a')
    expect(sessionIdFromNotificationRoute(route)).toBe('会话-a')
    expect(sessionIdFromNotificationRoute(route, 'http://127.0.0.1:3443/')).toBe('会话-a')
    expect(sessionIdFromNotificationRoute('/?other=1')).toBeUndefined()
    expect(sessionIdFromNotificationRoute('/?dsh-session=not*base64')).toBeUndefined()
    expect(sessionIdFromNotificationRoute(null)).toBeUndefined()
    expect(sessionIdFromNotificationRoute(undefined)).toBeUndefined()
    expect(sessionIdFromNotificationRoute('')).toBeUndefined()
  })

  it('keeps the longest session id that still fits the 270-character native route', () => {
    // '/?dsh-session=' is 14 characters and base64url turns 3 bytes into 4, so a
    // 192-byte id encodes to 256 characters and the whole route lands exactly on
    // the cap NativeBridgePolicy.NOTIFICATION_NAVIGATE_CHARS publishes (270).
    const sessionId = 'a'.repeat(192)
    const route = taskNotificationNavigate(sessionId)
    expect(route).toMatch(/^\/\?dsh-session=[A-Za-z0-9_-]{1,256}$/u)
    expect(route).toHaveLength(270)
    const encoded = route!.slice(route!.indexOf('dsh-session=') + 'dsh-session='.length)
    expect(encoded).toHaveLength(256)
    expect(decodeTaskNotificationNavigate(encoded)).toBe(sessionId)
  })

  it('omits an over-long target instead of truncating it and still notifies at the app root', async () => {
    expect(taskNotificationNavigate('a'.repeat(191))).toHaveLength(269)
    expect(taskNotificationNavigate('a'.repeat(193))).toBeUndefined()
    const invoke = vi.fn(async () => undefined)
    const previous = (globalThis as { window?: unknown }).window
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { __DSH_MOBILE_NATIVE__: { capabilities: async () => ['notification.notify'], invoke } },
    })
    try {
      // Known degradation: no target is invented or cut short, so the shell opens
      // its own root page while the completion alert itself still fires.
      const navigate = taskNotificationNavigate('a'.repeat(193))
      expect(fireTaskNotifyEvent({ kind: 'done', title: 't', body: 'b', tag: 'dsh-task-done', navigate })).toBe(true)
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('notification.notify', {
        title: 't', body: 'b', tag: 'dsh-task-done',
      }))
    } finally {
      if (previous === undefined) delete (globalThis as { window?: unknown }).window
      else Object.defineProperty(globalThis, 'window', { configurable: true, value: previous })
    }
  })

  it('leaves target validation to the native shell instead of rewriting the page value', async () => {
    // A live-WebView tap is the Android shell's decision: NativeBridgePolicy
    // .sanitizeNotificationNavigate accepts only /?dsh-session= with 1-256
    // url-safe characters and rejects everything else. This module is not a
    // second validator and must forward what the page produced unchanged.
    const invoke = vi.fn(async () => undefined)
    const previous = (globalThis as { window?: unknown }).window
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { __DSH_MOBILE_NATIVE__: { capabilities: async () => ['notification.notify'], invoke } },
    })
    try {
      const targets = ['/?dsh-notify=abc123', 'https://evil.example/x', '/?dsh-session=YWJj&extra=1']
      for (const [index, navigate] of targets.entries()) {
        const tag = `dsh-task-done-${String(index)}`
        expect(fireTaskNotifyEvent({ kind: 'done', title: 't', body: 'b', tag, navigate })).toBe(true)
        await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('notification.notify', { title: 't', body: 'b', tag, navigate }))
      }
    } finally {
      if (previous === undefined) delete (globalThis as { window?: unknown }).window
      else Object.defineProperty(globalThis, 'window', { configurable: true, value: previous })
    }
  })

  it('rejects navigation values that are not a bounded base64url session reference', () => {
    for (const value of ['/?dsh-session=YWJj', 'https://evil.example/', 'YWJj&extra=1', 'YWJj extras', 'dsh-notify=abc', 'A'.repeat(257), '']) {
      expect(decodeTaskNotificationNavigate(value)).toBeUndefined()
    }
    expect(decodeTaskNotificationNavigate('YWJj')).toBe('abc')
  })

  it.each(['session-a', '会话／🐋', '\ud800'])('retains the original SHA-256 tag for %j', sessionId => {
    const digest = createHash('sha256').update(JSON.stringify(sessionId), 'utf8').digest('hex').slice(0, 32)
    expect(taskCompletionTag(sessionId, 42)).toBe(`dsh-task-done-${digest}-42`)
  })
})

describe('task completion watcher', () => {
  function watch(querySelector: (selector: string) => unknown, completionFallback = false) {
    vi.useFakeTimers()
    onTestFinished(() => { vi.unstubAllGlobals(); vi.useRealTimers() })
    vi.stubGlobal('window', globalThis)
    vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: true, title: 'Demo', querySelector }))
    let change: (() => void) | undefined
    vi.stubGlobal('MutationObserver', class {
      constructor(private callback: (records: Pick<MutationRecord, 'type'>[]) => void) {}
      observe() { change = () => this.callback([{ type: 'characterData' }]) }
      disconnect() { change = undefined }
    })
    const label = vi.fn(format)
    const dispose = installTaskCompletionWatcher({ label, completionFallback })
    onTestFinished(dispose)
    return { change: () => change?.(), label, dispose }
  }

  it('uses one first-card lookup per watcher evaluation', () => {
    let cardQueries = 0
    const { change } = watch(selector => {
      if (selector.includes('[data-question-key]')) cardQueries++
      return null
    })
    cardQueries = 0 // Exclude the initial evaluation.
    for (let i = 0; i < 10; i++) change()
    expect(cardQueries).toBe(10)
  })

  it('stops mutation, visibility and backstop lookups on disposal', () => {
    const query = vi.fn(() => null)
    const { change, dispose } = watch(query)
    query.mockClear()
    document.dispatchEvent(new Event('visibilitychange'))
    expect(query).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(15_000)
    expect(query).toHaveBeenCalledTimes(2)
    dispose()
    change()
    document.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(15_000)
    expect(query).toHaveBeenCalledTimes(2)
  })

  it('announces hidden legacy completion at the grace deadline without another mutation', () => {
    let busy = true
    const composer = { getAttribute: () => String(busy), querySelector: () => null }
    const { change, label } = watch(selector => selector === '[data-composer-card]' ? composer : null, true)
    busy = false
    change()
    vi.advanceTimersByTime(9_999)
    expect(label).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(label).toHaveBeenCalledExactlyOnceWith('done', 'Demo')
  })

  it('suppresses legacy completion through the grace deadline while a keyless card waits', () => {
    let busy = true
    let pending = true
    const composer = { getAttribute: () => String(busy), querySelector: () => null }
    const { change, label } = watch(selector => selector === '[data-composer-card]'
      ? composer : pending ? { getAttribute: () => '' } : null, true)
    busy = false
    change()
    vi.advanceTimersByTime(10_000)
    expect(label).not.toHaveBeenCalled()
    pending = false
    change()
    expect(label).toHaveBeenCalledExactlyOnceWith('done', 'Demo')
  })
})

describe('task activity DOM adapters', () => {
  it('detects pending input cards through stable markers', () => {
    const none = { querySelector: () => null } as unknown as ParentNode
    expect(hasPendingInputQuestion(none)).toBe(false)
    expect(pendingInputQuestionKey(none)).toBeUndefined()
    const card = {
      querySelector: (selectors: string) => selectors.includes('[data-question-key]')
        ? { getAttribute: (name: string) => name === 'data-question-key' ? 'abc' : null }
        : null,
    } as unknown as ParentNode
    expect(hasPendingInputQuestion(card)).toBe(true)
    expect(pendingInputQuestionKey(card)).toBe('abc')
  })

  it('observes mutations and disposes cleanly', () => {
    let observed: MutationCallback | undefined
    let disconnected = false
    let calls = 0
    class FakeObserver {
      constructor(callback: MutationCallback) { observed = callback }
      observe(): void { calls += 1 }
      disconnect(): void { disconnected = true }
    }
    const dispose = observeTaskActivity({} as Node, () => undefined, FakeObserver as unknown as typeof MutationObserver)
    expect(calls).toBe(1)
    dispose()
    expect(disconnected).toBe(true)
    expect(typeof observed).toBe('function')
  })

  it('is inert without a MutationObserver implementation', () => {
    expect(observeTaskActivity({} as Node, () => undefined, undefined)()).toBeUndefined()
  })
})
