import type { PublicAgentLike, PublicEventContext, PublicSubagentsLike } from './mobile-push/contracts.js'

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
        onSettled(sessionId, token)
      })
      return token
    } catch { return undefined }
  }
}
