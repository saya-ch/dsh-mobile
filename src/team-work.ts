import type { PublicAgentLike, PublicEventContext, PublicSubagentsLike } from './mobile-push/contracts.js'

/** A removal or context injected for the next step need not wake an idle lead.
 * A waking steer still supersedes pending success through turn/start. */
export function queuesNewTurn(event: { readonly type: string; readonly data?: unknown }): boolean {
  if (event.type !== 'agent/inbox/inserted' && event.type !== 'agent/inbox/spliced') return false
  const data = event.data as { target?: unknown; inserted?: unknown } | null | undefined
  if (data?.target === 'next-step') return false
  return event.type === 'agent/inbox/inserted' || (Array.isArray(data?.inserted) && data.inserted.length > 0)
}

/** One callback per live root, not one per turn. A reopened Session has a new root
 * object and must not be released by the old instance's late settlement. */
export function createTeamWaiter(
  ctx: Pick<PublicEventContext, 'get'>,
  onSettled: (sessionId: string, token: Promise<void>) => void,
  registry?: PublicEventContext['agents'],
): (sessionId: string) => Promise<void> | undefined {
  const waits = new WeakMap<PublicAgentLike, Promise<void>>()
  return sessionId => {
    try {
      const service = ctx.get?.('subagents') as PublicSubagentsLike | undefined
      if (typeof service?.waitForTreeWork !== 'function') return undefined
      // Push injects the registry. The Android stream can run without any push services.
      const agents = registry ?? (ctx.get?.('agents') as PublicEventContext['agents'])
      const live = agents?.get?.(sessionId)
      if (!live) return undefined
      const current = waits.get(live)
      if (current) return current
      // A rejected optional lookup keeps the ordinary notification behavior. The
      // boolean reports whether work was joined, not whether the lead should notify.
      const token = service.waitForTreeWork(live).then(() => undefined, () => undefined)
      waits.set(live, token)
      void token.then(() => {
        waits.delete(live)
        try { onSettled(sessionId, token) } catch { /* A failing observer must not produce an unhandled rejection. */ }
      })
      return token
    } catch { return undefined }
  }
}
