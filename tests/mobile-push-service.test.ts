import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { MobilePushService } from '../src/mobile-push/service.js'

describe('MobilePushService', () => {
  it('exposes the trusted Host-plugin notify method without owning recipient state', async () => {
    const context = new Context()
    const send = vi.fn(async () => ({ queued: 2, expiresAt: 123 }))
    try {
      new MobilePushService(context).useSink(send)
      await expect(context.mobilePush.notify({ sessionId: 'session-a', title: 'A', body: 'B' }))
        .resolves.toEqual({ queued: 2, expiresAt: 123 })
      expect(send).toHaveBeenCalledWith({ sessionId: 'session-a', title: 'A', body: 'B' })
    } finally {
      await context.fiber.dispose()
    }
  })

  it('follows the newest sink after the plugin body runs again', async () => {
    // A Cordis `_reload` re-runs the plugin body on the same fiber without disposing what it provided, so a
    // body that registered a new service each time threw `service "mobilePush" has been registered` and an
    // in-place update needed a DSH restart. The registration is reused and only its sink is replaced; this
    // asserts the replacement actually takes effect, which is the half a "skip if present" guard misses.
    const context = new Context()
    const first = vi.fn(async () => ({ queued: 1, expiresAt: 1 }))
    const second = vi.fn(async () => ({ queued: 9, expiresAt: 9 }))
    try {
      new MobilePushService(context).useSink(first)
      await expect(context.mobilePush.notify({ sessionId: 's', title: 'T', body: 'B' }))
        .resolves.toEqual({ queued: 1, expiresAt: 1 })

      // The second run finds the existing registration and retargets it instead of registering again.
      const existing = context.reflect.get('mobilePush') as MobilePushService | undefined
      expect(existing).toBeDefined()
      existing!.useSink(second)

      await expect(context.mobilePush.notify({ sessionId: 's', title: 'T', body: 'B' }))
        .resolves.toEqual({ queued: 9, expiresAt: 9 })
      expect(first).toHaveBeenCalledTimes(1)
      expect(second).toHaveBeenCalledTimes(1)
    } finally {
      await context.fiber.dispose()
    }
  })

  it('reports unavailable rather than throwing a bare TypeError before a sink is set', async () => {
    const context = new Context()
    try {
      new MobilePushService(context)
      await expect(context.mobilePush.notify({ sessionId: 's', title: 'T', body: 'B' }))
        .rejects.toThrow('push_unavailable')
    } finally {
      await context.fiber.dispose()
    }
  })
})
