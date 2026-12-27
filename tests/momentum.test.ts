import { it, expect, vi, afterEach } from 'vitest'
import { createMomentumGate, isChatPage, affectedWebKit, bindMomentum } from '../src/history-momentum.js'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
it('never writes to or subscribes on an unrelated page carrier', () => {
  vi.stubGlobal('window', { __DSH_TRANSPORT__: Object.freeze({ ownsHost: true }), CSS: { supports: () => true } })
  vi.stubGlobal('navigator', { userAgent: 'iPhone AppleWebKit', maxTouchPoints: 5 })
  bindMomentum({} as HTMLElement)()
})
it.each(['pagehide', 'visibilitychange', 'dispose', 'quiet'])(
  'tracks remaining fingers, ignores transient scrollend, releases on %s',
  async (mode) => {
    vi.useFakeTimers()
    type Filter = (path: string, init: RequestInit, response: Response) => Promise<Response> | Response
    let filter: Filter | undefined
    const carrier = {
      bindMobileHistory(fn: Filter) {
        filter = fn
        return () => {
          if (fn === filter) filter = undefined
        }
      },
    }
    const view = Object.assign(new EventTarget(), { __DSH_TRANSPORT__: carrier, CSS: { supports: () => true } })
    const doc = Object.assign(new EventTarget(), { baseURI: 'https://example.org/', hidden: false })
    vi.stubGlobal('window', view)
    vi.stubGlobal('document', doc)
    vi.stubGlobal('navigator', { userAgent: 'iPhone AppleWebKit', maxTouchPoints: 5 })
    const e = Object.assign(new EventTarget(), {
      scrollTop: 500,
      isConnected: true,
      closest: () => ({ getAttribute: () => 'A' }),
    })
    const stop = bindMomentum(e as unknown as HTMLElement)
    expect(filter).toBeTypeOf('function')
    e.dispatchEvent(new Event('touchstart'))
    const response = new Response('ok')
    const init = {
      method: 'POST',
      body: JSON.stringify({
        payload: {
          args: { request: { beforeSeq: 100, address: { sessionId: 'A' }, turnWindow: { minMessages: 50 } } },
        },
      }),
    }
    expect(filter!('api/session/prompt', init, response)).toBe(response)
    expect(filter!('api/session/page', { ...init, body: 'bad' }, response)).toBe(response)
    const done = vi.fn()
    const job = Promise.resolve(filter!('api/session/page', init, response)).then(done)
    doc.dispatchEvent(Object.assign(new Event('touchend'), { touches: [{}] }))
    e.dispatchEvent(new Event('scrollend'))
    await vi.advanceTimersByTimeAsync(350)
    expect(done).not.toHaveBeenCalled()
    if (mode === 'dispose') stop()
    if (mode === 'pagehide') view.dispatchEvent(new Event('pagehide'))
    if (mode === 'visibilitychange') {
      doc.hidden = true
      doc.dispatchEvent(new Event('visibilitychange'))
    }
    if (mode === 'quiet') {
      doc.dispatchEvent(Object.assign(new Event('touchend'), { touches: [] }))
      await vi.advanceTimersByTimeAsync(150)
      e.dispatchEvent(new Event('scroll'))
      await vi.advanceTimersByTimeAsync(150)
      expect(done).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(100)
    }
    await job
    expect(done.mock.calls[0]?.[0]).toBe(response)
    stop()
    expect(filter).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  },
)
function lab() {
  vi.useFakeTimers()
  let top = 400,
    session = 'A'
  const gate = createMomentumGate(
    () => session,
    () => top,
  )
  const done = vi.fn()
  const wait = async (n: number) => vi.advanceTimersByTimeAsync(n)
  const signal = new AbortController()
  const response = new Response('body')
  const run = () => gate.hold(response, 'A', signal.signal).then(done)
  return {
    gate,
    done,
    wait,
    signal,
    response,
    run,
    drift: () => top--,
    swap: () => {
      session = 'B'
    },
  }
}
it('requires sustained quiet even after false scrollend; retains the original response', async () => {
  const h = lab()
  h.gate.contact(true)
  const job = h.run()
  await h.wait(400)
  expect(h.done).not.toHaveBeenCalled()
  h.gate.contact(false)
  await h.wait(145)
  h.drift()
  await h.wait(160)
  expect(h.done).not.toHaveBeenCalled()
  h.gate.contact(true)
  await h.wait(200)
  h.gate.contact(false)
  await h.wait(199)
  expect(h.done).not.toHaveBeenCalled()
  await h.wait(51)
  await job
  expect(h.done.mock.calls[0]?.[0]).toBe(h.response)
  expect(vi.getTimerCount()).toBe(0)
})
it('aborts immediately with the original reason', async () => {
  const h = lab()
  h.gate.contact(true)
  const job = h.run()
  h.signal.abort('stop')
  await expect(job).rejects.toBe('stop')
  expect(vi.getTimerCount()).toBe(0)
})
it('caps the response hold independently of ongoing scroll activity', async () => {
  const h = lab()
  h.gate.moved()
  const job = h.run()
  for (let i = 0; i < 29; i++) {
    await h.wait(100)
    h.gate.moved()
  }
  await h.wait(99)
  expect(h.done).not.toHaveBeenCalled()
  await h.wait(1)
  expect(h.done).toHaveBeenCalledOnce()
  await job
  expect(vi.getTimerCount()).toBe(0)
})
it('expires a lost touch so the next settled request is immediate', async () => {
  const h = lab()
  h.gate.contact(true)
  const job = h.run()
  await h.wait(3000)
  await job
  expect(h.done).toHaveBeenCalledOnce()
  const next = h.run()
  await h.wait(1)
  expect(h.done).toHaveBeenCalledTimes(2)
  await next
})
it.each(['switch', 'hide', 'other'])('does not strand a response across %s', async (mode) => {
  const h = lab()
  h.gate.contact(true)
  if (mode === 'other') h.swap()
  const job = h.run()
  if (mode !== 'other') {
    await h.wait(1)
    expect(h.done).not.toHaveBeenCalled()
    if (mode === 'switch') {
      h.swap()
      await h.wait(50)
    } else h.gate.reset()
  }
  await job
  expect(h.done).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})
it('does not delay a settled page or failure', async () => {
  const h = lab()
  await h.run()
  h.gate.contact(true)
  const error = new Response('', { status: 500 })
  expect(await h.gate.hold(error, 'A')).toBe(error)
})
it('excludes jumps, repairs, malformed requests and other origins', () => {
  const request = (minMessages = 50, beforeSeq: number | null = 21) => ({
    method: 'POST',
    body: JSON.stringify({
      payload: { args: { request: { address: { sessionId: 'A' }, beforeSeq, turnWindow: { minMessages } } } },
    }),
  })
  const check = (init: RequestInit, path = 'api/session/page') => isChatPage(path, init, 'https://example.org/')
  expect(check(request())).toBe('A')
  expect(check(request(200))).toBeNull()
  expect(check(request(50, null))).toBeNull()
  expect(check(request(), 'https://other.org/api/session/page')).toBeNull()
  expect(check(request(), 'api/session/other')).toBeNull()
  expect(check({ method: 'POST', body: 'bad' })).toBeNull()
  expect(check({ ...request(), method: 'GET' })).toBeNull()
})
it('recognizes the history page on either the deprecated or the current endpoint', () => {
  // DSH 0.3.0-rc.3 deprecated session/page and added session/events; DSH
  // 0.4.0-alpha.1 removed session/page. The mitigation has to hold on both.
  const init: RequestInit = {
    method: 'POST',
    body: JSON.stringify({
      payload: { args: { request: { address: { sessionId: 'A' }, beforeSeq: 21, turnWindow: { minMessages: 50 } } } },
    }),
  }
  expect(isChatPage('api/session/page', init, 'https://example.org/')).toBe('A')
  expect(isChatPage('api/session/events', init, 'https://example.org/')).toBe('A')
  expect(isChatPage('https://example.org/api/session/events', init, 'https://example.org/')).toBe('A')
  // An unrelated endpoint never becomes a page, and a page on another origin does not.
  expect(isChatPage('api/session/prompt', init, 'https://example.org/')).toBeNull()
  expect(isChatPage('api/session/event', init, 'https://example.org/')).toBeNull()
  expect(isChatPage('https://other.org/api/session/events', init, 'https://example.org/')).toBeNull()
})
it('limits mitigation to iOS WebKit that advertises anchoring', () => {
  expect(affectedWebKit('iPhone AppleWebKit', 5, true)).toBe(true)
  expect(affectedWebKit('Macintosh AppleWebKit', 5, true)).toBe(true)
  expect(affectedWebKit('Android AppleWebKit', 5, true)).toBe(false)
  expect(affectedWebKit('iPhone AppleWebKit', 5, false)).toBe(false)
})
