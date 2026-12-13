import type { Context } from '@deepseek-ai/cordis'
import type { PushTarget } from './contracts.js'

const PUSH_REFERENCE = /^[A-Za-z0-9_-]{1,256}$/

/** Public frontend services used by this adapter (no private Workspace/UI hooks). */
export type PushNavigationContext = Omit<Context, 'sessions' | 'workspaces' | 'uiWorkspace'> & {
  readonly sessions: { readonly list: { getSnapshot(): { readonly phase: string; readonly byId: Readonly<Record<string, unknown>>; readonly ids: readonly string[] }; subscribe(listener: () => void): () => void } }
  readonly workspaces: { readonly list: { getSnapshot(): { readonly phase: string; readonly items: readonly unknown[] }; subscribe(listener: () => void): () => void } }
  readonly uiWorkspace: { openSession(sessionId: string): void }
}

export interface PushNavigationOptions {
  /** Authenticated Task 5 resolver; opaque reference is never treated as a credential. */
  readonly resolve: (reference: string) => Promise<PushTarget | undefined>
  /** Stable neutral UI notice keys: session-unavailable or session-resolved. */
  readonly notify: (key: string) => void
  /** Query parameter owned by this consumer. */
  readonly parameter?: string
  /** Maximum wait for pending Workspace or Session baselines (default: 15 seconds). */
  readonly pendingTimeoutMs?: number
  /** Invoked once when the reference is consumed. */
  readonly onConsumed?: () => void
  /** Invoked once per attempt when it settles; never after a cancel or a disposal without an outcome. */
  readonly onSettled?: (outcome: 'opened' | 'unavailable') => void
  /** Connection fence, read before the first resolve and again at settlement; absent means no fence. */
  readonly isConnected?: () => boolean
  /** Invoked once when a fence answers false: the attempt has stopped and left the reference to its owner. */
  readonly onDeferred?: () => void
  /** Browser adapters are injectable for tests/embedded hosts; defaults to public Window APIs. */
  readonly browser?: {
    readonly location: Pick<Location, 'search' | 'pathname' | 'hash'>
    readonly history: Pick<History, 'replaceState'>
  }
}

export function parsePushReference(value: unknown): string | undefined {
  return typeof value === 'string' && PUSH_REFERENCE.test(value) ? value : undefined
}

/**
 * Consume one explicit authenticated tap reference after the public Workspace
 * and Session list baselines are ready. Return a cancel function for the attempt.
 */
export function startPushNavigation(ctx: Context, options: PushNavigationOptions, reference: string): () => void {
  const context = ctx as unknown as PushNavigationContext
  let disposed = false
  let consumed = false
  let resolving = false
  let opened = false
  let settled = false
  let pendingTimeout: ReturnType<typeof setTimeout> | undefined
  // A store may call its listener as it is subscribed, before these are assigned.
  let unsubscribeSessions = (): void => {}
  let unsubscribeWorkspaces = (): void => {}

  const clearPendingTimeout = (): void => {
    if (pendingTimeout === undefined) return
    clearTimeout(pendingTimeout)
    pendingTimeout = undefined
  }
  const consume = (): boolean => {
    if (disposed || consumed) return false
    consumed = true
    clearPendingTimeout()
    options.onConsumed?.()
    return true
  }
  const settle = (outcome: 'opened' | 'unavailable'): void => {
    if (settled) return
    settled = true
    options.onSettled?.(outcome)
  }
  /**
   * Connection fence. An attempt acts only while connected: when a check answers
   * false the attempt stops as a cancel would, hands the reference back through
   * `onDeferred` once, and never opens, notifies or settles.
   */
  const connected = (): boolean => {
    if (options.isConnected?.() !== false) return true
    disposed = true
    clearPendingTimeout()
    unsubscribeSessions()
    unsubscribeWorkspaces()
    options.onDeferred?.()
    return false
  }
  const unavailable = (): void => {
    if (!connected()) return
    options.notify('session-unavailable')
    settle('unavailable')
  }
  const neutral = (): void => {
    if (consume()) unavailable()
  }

  const check = (): void => {
    if (disposed || consumed || resolving) return
    if (!reference) { neutral(); return }
    const sessions = context.sessions.list.getSnapshot()
    const workspaces = context.workspaces.list.getSnapshot()
    if (sessions.phase !== 'pending' && sessions.phase !== 'ready' || workspaces.phase !== 'pending' && workspaces.phase !== 'ready') {
      neutral()
      return
    }
    if (sessions.phase !== 'ready' || workspaces.phase !== 'ready') {
      pendingTimeout ??= setTimeout(() => {
        if (!disposed && !consumed && !resolving) neutral()
      }, options.pendingTimeoutMs ?? 15_000)
      return
    }
    if (!connected()) return
    resolving = true
    clearPendingTimeout()
    // A replacement listener can retry the same reference if this one is disposed mid-request.
    void options.resolve(reference).then(target => {
      if (!consume()) return
      if (!target || (target.interaction !== 'current' && target.interaction !== 'resolved') ||
          !sessionsAvailable(context, target.sessionId)) {
        unavailable()
        return
      }
      if (opened) return
      if (!connected()) return
      opened = true
      context.uiWorkspace.openSession(target.sessionId)
      settle('opened')
      if (target.interaction === 'resolved') options.notify('session-resolved')
    }).catch(() => {
      if (disposed) return
      consume()
      unavailable()
    })
  }

  // A store may report inside `subscribe`, before the call returns its unsubscriber: an
  // attempt that deferred there ran the placeholders above, so the subscription just
  // taken is released here, and no other is taken.
  unsubscribeSessions = context.sessions.list.subscribe(check)
  if (disposed) unsubscribeSessions()
  else {
    unsubscribeWorkspaces = context.workspaces.list.subscribe(check)
    if (disposed) unsubscribeWorkspaces()
  }
  check()
  return () => {
    if (disposed) return
    disposed = true
    clearPendingTimeout()
    unsubscribeSessions()
    unsubscribeWorkspaces()
  }
}

/**
 * Consume one authenticated tap reference after the public Workspace and Session
 * list baselines are ready. Return the disposal function for list subscriptions.
 */
export function installPushNavigation(ctx: Context, options: PushNavigationOptions): () => void {
  const browser = options.browser ?? { location: window.location, history: window.history }
  const refParameter = options.parameter ?? 'mobile-push'
  const params = new URLSearchParams(browser.location.search)
  const reference = params.get(refParameter)

  const clearReference = (): void => {
    if (!params.has(refParameter)) return
    params.delete(refParameter)
    const query = params.toString()
    const url = `${browser.location.pathname}${query ? `?${query}` : ''}${browser.location.hash}`
    browser.history.replaceState(null, '', url)
  }
  const neutral = (): void => {
    clearReference()
    options.notify('session-unavailable')
  }

  if (!reference) {
    neutral()
    return () => {}
  }
  return startPushNavigation(ctx, { ...options, onConsumed: clearReference }, reference)
}

function sessionsAvailable(ctx: PushNavigationContext, sessionId: string): boolean {
  const snapshot = ctx.sessions.list.getSnapshot()
  return snapshot.phase === 'ready' && snapshot.ids.includes(sessionId) && snapshot.byId[sessionId] !== undefined
}
