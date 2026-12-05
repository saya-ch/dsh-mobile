import { describe, expect, it, vi } from 'vitest'
import { createMobilePushBrowserApi, type MobilePushRequest } from '../src/mobile-push/browser-api.js'
import type { MobilePushApiAdapter } from '../src/mobile-push/client.js'
import type { PushEnrollment, PushEnrollmentResult, PushPreferences, PushTarget } from '../src/mobile-push/contracts.js'

const preferences: PushPreferences = { question: true, plan: true, approval: false, response: true, goal: true, failure: true }
const enrollment: PushEnrollment = {
  installationId: 'install-id', ownerGeneration: 4, registrationGeneration: 8, keyFingerprint: 'fingerprint',
  locale: 'en', preferences,
  subscription: { endpoint: 'https://push.example/sub', keys: { p256dh: 'p256dh', auth: 'auth' } },
}
const result: PushEnrollmentResult = {
  registration: {
    scopeId: 'scope', deviceId: 'device', origin: 'https://example.test', installationId: 'install-id',
    subscription: enrollment.subscription, locale: 'en', preferences, generation: 9,
    keyFingerprint: 'fingerprint', enabled: true, health: 'ready',
  }, mutationGeneration: 9,
}

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}
function adapter(request: MobilePushRequest = vi.fn<MobilePushRequest>(async () => response({}))): { api: MobilePushApiAdapter & { resolve(reference: string): Promise<PushTarget | undefined> }; request: MobilePushRequest } {
  return { api: createMobilePushBrowserApi(request), request }
}
/** Drains the microtask queue under fake timers, so a settled promise is observed without awaiting one that may never settle. */
async function flushMicrotasks() { for (let i = 0; i < 20; i++) await Promise.resolve() }

describe('authenticated mobile push browser HTTP adapter', () => {
  it('reads direct config JSON at the URL-encoded installation query', async () => {
    const config = { available: true, installationId: 'install /?', ownerGeneration: 0, registrationGeneration: 0, status: 'disabled', preferences }
    const { api, request } = adapter(vi.fn(async () => response(config)))
    await expect(api.getConfig('install /?')).resolves.toEqual(config)
    expect(request).toHaveBeenCalledExactlyOnceWith('/mobile-access/push/config?installationId=install%20%2F%3F',
      expect.objectContaining({ method: 'GET', signal: expect.any(AbortSignal) }))
  })

  it('times out a request that never settles, so the caller can leave its pending state', async () => {
    vi.useFakeTimers()
    try {
      // A transport that honours the signal and one that ignores it both have to end; the timer aborts
      // the signal, and the request is expected to reject on it.
      const request = vi.fn((_path: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
      }))
      const { api } = adapter(request)
      const pending = api.getConfig(enrollment.installationId)
      const settled = expect(pending).rejects.toMatchObject({ code: 'request_timeout' })
      await vi.advanceTimersByTimeAsync(15_000)
      await settled
      // The timer must not outlive the request.
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('times out a response whose headers arrive but whose body never ends', async () => {
    vi.useFakeTimers()
    try {
      // Headers answer at once; the body is a stream that only ever ends when the deadline aborts it.
      const request = vi.fn(async (_path: string, init?: RequestInit) => new Response(new ReadableStream({
        start(controller) { init?.signal?.addEventListener('abort', () => controller.error(new DOMException('The operation was aborted.', 'AbortError'))) },
      }), { status: 200, headers: { 'content-type': 'application/json' } }))
      const { api } = adapter(request)
      let settled: { code?: string } | undefined
      const pending = api.getConfig(enrollment.installationId).then(
        () => { settled = { code: 'resolved' } }, (error: { code?: string }) => { settled = error })
      await vi.advanceTimersByTimeAsync(14_999)
      expect(settled).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      // Assert the deadline's outcome without awaiting a promise that may never settle.
      await flushMicrotasks()
      // The same deadline covers reading the body, and reports the same timeout code.
      expect(settled).toMatchObject({ code: 'request_timeout' })
      expect(vi.getTimerCount()).toBe(0)
      await pending
    } finally {
      vi.useRealTimers()
    }
  })

  it("does not put enroll's success body under the request deadline", async () => {
    vi.useFakeTimers()
    try {
      // The Host sends this 200 only after it has saved consent, so an unreadable acknowledgement is an
      // ambiguous outcome, not a failed enrollment. Headers answer at once; the body is held open.
      let held!: ReadableStreamDefaultController<Uint8Array>
      const request = vi.fn(async (_path: string, init?: RequestInit) => new Response(new ReadableStream<Uint8Array>({
        start(controller) { held = controller; init?.signal?.addEventListener('abort', () => controller.error(new DOMException('The operation was aborted.', 'AbortError'))) },
      }), { status: 200, headers: { 'content-type': 'application/json' } }))
      const { api } = adapter(request)
      let settled: { code?: string } | undefined
      const pending = api.enroll(enrollment).then(
        value => { settled = { code: 'resolved' }; return value }, (error: { code?: string }) => { settled = error; throw error })
      void pending.catch(() => undefined)
      await vi.advanceTimersByTimeAsync(15_000)
      await flushMicrotasks()
      expect(settled).toBeUndefined()
      expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
      // Deliberate: the deadline was released at the headers, so no timer is left to abort this read.
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(15_000)
      await flushMicrotasks()
      expect(settled).toBeUndefined()
      expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
      held.enqueue(new TextEncoder().encode(JSON.stringify(result)))
      held.close()
      await expect(pending).resolves.toEqual(result)
    } finally {
      vi.useRealTimers()
    }
  })

  it('normalises every failure of the unbounded enrollment acknowledgement body', async () => {
    // This read has no deadline, so an AbortError here is the transport's own, never the adapter's
    // timer: its name, code and message are private and must not reach the page.
    // `DOMException.code` is a getter-only prototype accessor, so the private string code is defined as
    // an own property rather than assigned.
    const bodyError = new DOMException('private detail', 'AbortError')
    Object.defineProperty(bodyError, 'code', { value: 'private_code' })
    const request = vi.fn(async () => new Response(new ReadableStream({
      start(controller) { controller.error(bodyError) },
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const { api } = adapter(request)
    const failure = await api.enroll(enrollment).then(() => undefined, (error: { code?: string; message?: string; name?: string }) => error)
    expect(failure).toMatchObject({ code: 'request_failed', message: 'Push request failed.' })
    expect(failure?.code).not.toBe('private_code')
    expect(failure?.message).not.toBe('private detail')
    expect(failure?.name).not.toBe('AbortError')
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('times out a 409 whose headers arrive but whose body never ends, and keeps a malformed 409 generic', async () => {
    vi.useFakeTimers()
    try {
      // The error body is read under the same deadline as a success body: the stream ends only when the
      // deadline aborts it.
      const stalled = vi.fn(async (_path: string, init?: RequestInit) => new Response(new ReadableStream({
        start(controller) { init?.signal?.addEventListener('abort', () => controller.error(new DOMException('The operation was aborted.', 'AbortError'))) },
      }), { status: 409, headers: { 'content-type': 'application/json' } }))
      let settled: { code?: string } | undefined
      const pending = adapter(stalled).api.enroll(enrollment).then(
        () => { settled = { code: 'resolved' } }, (error: { code?: string }) => { settled = error })
      await vi.advanceTimersByTimeAsync(14_999)
      expect(settled).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      await flushMicrotasks()
      // Which 409 it was never arrived, so the Host's state is unknown: the caller is told to re-read,
      // exactly as for a stalled 200 body, not given the generic failure.
      expect(settled).toMatchObject({ code: 'request_timeout' })
      expect(vi.getTimerCount()).toBe(0)
      await pending
      // Only the deadline's AbortError passes through; a body that is merely unparseable stays generic.
      const malformed = adapter(vi.fn(async () => new Response('<html>gateway</html>', { status: 409, headers: { 'content-type': 'text/html' } })))
      await expect(malformed.api.enroll(enrollment)).rejects.toMatchObject({ code: 'request_failed' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not shorten the delivery a Test request actually waits for', async () => {
    vi.useFakeTimers()
    try {
      const request = vi.fn((_path: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
      }))
      const { api } = adapter(request)
      let settled: { code?: string } | undefined
      const pending = api.sendTest({ installationId: enrollment.installationId,
        ownerGeneration: enrollment.ownerGeneration, registrationGeneration: enrollment.registrationGeneration }).then(
        () => { settled = { code: 'resolved' } }, (error: { code?: string }) => { settled = error })
      // The Host answers a Test only after a real attempt (10s x 3 plus backoff), so a 15s bound there
      // would report a notification that arrived as a failure.
      await vi.advanceTimersByTimeAsync(20_000)
      expect(request).toHaveBeenCalledTimes(1)
      expect(settled).toBeUndefined()
      // The lower bound, not just the eventual timeout: one millisecond short of the budget the request
      // is still in flight and its signal is untouched.
      await vi.advanceTimersByTimeAsync(99_999)
      await flushMicrotasks()
      expect(settled).toBeUndefined()
      expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await flushMicrotasks()
      expect(settled).toMatchObject({ code: 'request_timeout' })
      expect(vi.getTimerCount()).toBe(0)
      await pending
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends each mutation once with its frozen route and payload', async () => {
    const request = vi.fn(async () => response({}))
    const { api } = adapter(request)
    await api.enroll(enrollment)
    await api.updatePreferences({ installationId: enrollment.installationId, preferences, ownerGeneration: 4, registrationGeneration: 8 })
    await api.disable({ installationId: enrollment.installationId })
    await api.disable({ installationId: enrollment.installationId, ifGeneration: 9 })
    await api.sendTest({ installationId: enrollment.installationId, ownerGeneration: 4, registrationGeneration: 8 })
    await expect(api.resolve('opaque/ref')).resolves.toBeUndefined()
    const calls = request.mock.calls as unknown as Array<[string, RequestInit | undefined]>
    expect(calls.map(([path, init]) => [path, init?.method, init?.body && JSON.parse(String(init.body))])).toEqual([
      ['/mobile-access/push/subscription', 'POST', enrollment],
      ['/mobile-access/push/preferences', 'POST', { installationId: 'install-id', preferences, ownerGeneration: 4, registrationGeneration: 8 }],
      ['/mobile-access/push/disable', 'POST', { installationId: 'install-id' }],
      ['/mobile-access/push/disable', 'POST', { installationId: 'install-id', ifGeneration: 9 }],
      ['/mobile-access/push/test', 'POST', { installationId: 'install-id' }],
      ['/mobile-access/push/resolve', 'POST', { reference: 'opaque/ref' }],
    ])
    expect(request).toHaveBeenCalledTimes(6)
  })

  it.each(['enroll', 'preferences', 'disable', 'test', 'resolve'] as const)('does not retry %s after a 401 or 409 response', async operation => {
    const request = vi.fn(async () => response({ error: 'stale_generation', detail: 'private provider response' }, 409))
    const { api } = adapter(request)
    const invoke = async (): Promise<unknown> => {
      switch (operation) {
        case 'enroll': return api.enroll(enrollment)
        case 'preferences': return api.updatePreferences({ installationId: 'install-id', preferences, ownerGeneration: 1, registrationGeneration: 2 })
        case 'disable': return api.disable({ installationId: 'install-id', ifGeneration: 9 })
        case 'test': return api.sendTest({ installationId: 'install-id', ownerGeneration: 1, registrationGeneration: 2 })
        case 'resolve': return api.resolve('opaque')
      }
    }
    await expect(invoke()).rejects.toMatchObject({ code: 'stale_generation' })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('does not read an enrollment 401 body at all', async () => {
    // No safe code exists on a 401, so the body must never be pulled: the refusal is generic either way.
    // The stream fills its own queue once, on a later turn, before anyone reads it; that call is not a
    // read. Only a pull after the adapter settled would mean the body was consumed.
    const pull = vi.fn((_controller: ReadableStreamDefaultController<Uint8Array>) => undefined)
    const unread = new Response(new ReadableStream({ pull }), { status: 401, headers: { 'content-type': 'application/json' } })
    await new Promise(resolve => setTimeout(resolve, 0))
    const constructionCalls = pull.mock.calls.length
    expect(constructionCalls).toBe(1)
    const request = vi.fn(async () => unread)
    const { api } = adapter(request)
    await expect(api.enroll(enrollment)).rejects.toMatchObject({ code: 'request_failed' })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(pull).toHaveBeenCalledTimes(constructionCalls)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('converts non-stale HTTP and network errors to generic safe errors', async () => {
    const http = adapter(vi.fn(async () => response({ error: 'some_private_code', detail: 'provider secret' }, 401)))
    await expect(http.api.sendTest({ installationId: 'install-id', ownerGeneration: 1, registrationGeneration: 2 })).rejects.toMatchObject({ code: 'request_failed' })
    const network = adapter(vi.fn(async () => { throw new Error('secret transport detail') }))
    await expect(network.api.disable({ installationId: 'install-id' })).rejects.toMatchObject({ code: 'request_failed' })
    expect(http.request).toHaveBeenCalledTimes(1)
    expect(network.request).toHaveBeenCalledTimes(1)
  })

  it('normalises a transport rejection that carries its own string code', async () => {
    // A caller-owned request may reject with anything. Only an error this module built is safe to show;
    // a transport object's code and message are the provider's, never the page's.
    const coded = adapter(vi.fn(async () => { throw Object.assign(new Error('private provider detail'), { code: 'private_code' }) }))
    const failure = await coded.api.getConfig('install-id').then(() => undefined, (error: { code?: string; message?: string }) => error)
    expect(failure).toMatchObject({ code: 'request_failed', message: 'Push request failed.' })
    expect(failure?.code).not.toBe('private_code')
    expect(failure?.message).not.toBe('private provider detail')
    expect(coded.request).toHaveBeenCalledTimes(1)
  })

  it('surfaces the safe unsupported-provider code only for enrollment', async () => {
    const { api, request } = adapter(vi.fn(async () => response({ error: 'push_provider_unsupported', detail: 'provider detail' }, 400)))
    await expect(api.enroll(enrollment)).rejects.toMatchObject({ code: 'push_provider_unsupported', message: 'Push request failed.' })
    await expect(api.disable({ installationId: 'install-id' })).rejects.toMatchObject({ code: 'request_failed' })
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('maps a 429 Test response to the whitelisted rate_limited code only', async () => {
    const throttled = adapter(vi.fn(async () => response({ detail: 'provider secret' }, 429)))
    await expect(throttled.api.sendTest({ installationId: 'install-id', ownerGeneration: 1, registrationGeneration: 2 })).rejects.toMatchObject({ code: 'rate_limited' })
    expect(throttled.request).toHaveBeenCalledTimes(1)
    const otherMutation = adapter(vi.fn(async () => response({}, 429)))
    await expect(otherMutation.api.disable({ installationId: 'install-id' })).rejects.toMatchObject({ code: 'request_failed' })
  })

  it('names push_subscription_retired from a 409 enrollment body and keeps other 409 bodies generic', async () => {
    const retired = adapter(vi.fn(async () => response({ error: 'push_subscription_retired', detail: 'private provider response' }, 409)))
    await expect(retired.api.enroll(enrollment)).rejects.toMatchObject({ code: 'push_subscription_retired', message: 'Push request failed.' })
    // An unknown 409 body stays generic, and the existing stale code is unchanged.
    const unknown = adapter(vi.fn(async () => response({ error: 'some_private_code' }, 409)))
    await expect(unknown.api.enroll(enrollment)).rejects.toMatchObject({ code: 'request_failed' })
    const stale = adapter(vi.fn(async () => response({ error: 'stale_generation' }, 409)))
    await expect(stale.api.enroll(enrollment)).rejects.toMatchObject({ code: 'stale_generation', message: 'Push settings changed elsewhere.' })
    // The code exists on the enrollment route alone: no other route surfaces that body.
    const other = adapter(vi.fn(async () => response({ error: 'push_subscription_retired' }, 409)))
    await expect(other.api.getConfig('install-id')).rejects.toMatchObject({ code: 'request_failed' })
    await expect(other.api.updatePreferences({ installationId: 'install-id', preferences, ownerGeneration: 1, registrationGeneration: 2 })).rejects.toMatchObject({ code: 'request_failed' })
    await expect(other.api.disable({ installationId: 'install-id' })).rejects.toMatchObject({ code: 'request_failed' })
    await expect(other.api.sendTest({ installationId: 'install-id', ownerGeneration: 1, registrationGeneration: 2 })).rejects.toMatchObject({ code: 'request_failed' })
    await expect(other.api.resolve('opaque')).rejects.toMatchObject({ code: 'request_failed' })
    expect(other.request).toHaveBeenCalledTimes(5)
    // Nor under another status: the refusal is a 409, so a 400 with that body is generic too.
    const misstated = adapter(vi.fn(async () => response({ error: 'push_subscription_retired' }, 400)))
    await expect(misstated.api.enroll(enrollment)).rejects.toMatchObject({ code: 'request_failed' })
  })
})
