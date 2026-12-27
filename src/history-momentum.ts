// WebKit can briefly correct for a prepend, emit scrollend and then restore
// its old momentum offset. Do not use scrollend as a release signal.
export function affectedWebKit(ua: string, touches: number, anchoring: boolean): boolean {
  return anchoring && /AppleWebKit/.test(ua) && (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && touches > 1))
}

/** The history endpoints that carry a Session page. DSH 0.3.0-rc.3 deprecated
 * `session/page` and added `session/events`; DSH 0.4.0-alpha.1 removed `session/page`
 * and kept only `session/events`. Both are recognized so the mitigation works on
 * either host, and an unknown path is never treated as a page. */
const HISTORY_PAGE_PATHS = ['/api/session/page', '/api/session/events'] as const

/** Only ordinary backward pages on the current DSH RPC wire shape. Fail open
 * for gap repairs, navigation (200 messages), other origins and unknown versions. */
export function isChatPage(input: RequestInfo | URL, init: RequestInit | undefined, base: string): string | null {
  if (init?.method !== 'POST' || typeof input !== 'string' || typeof init.body !== 'string') return null
  try {
    const url = new URL(input, base)
    if (url.origin !== new URL(base).origin) return null
    if (!(HISTORY_PAGE_PATHS as readonly string[]).includes(url.pathname)) return null
    const request = JSON.parse(init.body)?.payload?.args?.request
    const id = request?.address?.sessionId
    return typeof id === 'string' && Number.isSafeInteger(request.beforeSeq) && request.beforeSeq >= 0
      && request.turnWindow?.minMessages === 50 ? id : null
  } catch { return null }
}

export function createMomentumGate(session: () => string | null, top: () => number) {
  const pending = new Set<() => void>()
  let contactUntil = -Infinity
  let last = -Infinity
  function moved() { last = performance.now() }
  function contact(down: boolean) {
    moved()
    // A row removed during a gesture can take its touchend with it.
    contactUntil = down ? last + 3000 : -Infinity
  }
  function quiet(now: number) { return now >= contactUntil && now - last >= 200 }
  function reset() {
    contactUntil = -Infinity
    last = -Infinity
    for (const finish of pending) finish()
  }
  async function hold(response: Response, id: string, signal?: AbortSignal | null): Promise<Response> {
    signal?.throwIfAborted()
    const start = performance.now()
    if (!response.ok || id !== session() || quiet(start)) return response
    await new Promise<void>((resolve, reject) => {
      let previous = top()
      let timer: ReturnType<typeof setTimeout>
      function finish() {
        clearTimeout(timer)
        pending.delete(finish)
        signal?.removeEventListener('abort', finish)
        if (signal?.aborted) reject(signal.reason)
        else resolve()
      }
      function check() {
        const now = performance.now()
        if (session() !== id || now - start >= 3000) return finish()
        const current = top()
        if (current !== previous) moved()
        previous = current
        if (quiet(now)) return finish()
        timer = setTimeout(check, 50)
      }
      pending.add(finish)
      signal?.addEventListener('abort', finish, { once: true })
      timer = setTimeout(check, 50)
    })
    return response
  }
  return { contact, moved, hold, reset }
}

type HistoryFilter = (input: RequestInfo | URL, init: RequestInit | undefined, response: Response) => Promise<Response> | Response
type Carrier = { bindMobileHistory?: (filter: HistoryFilter) => () => void }

export function bindMomentum(scroller: HTMLElement): () => void {
  const carrier = (window as Window & { __DSH_TRANSPORT__?: Carrier }).__DSH_TRANSPORT__
  if (typeof carrier?.bindMobileHistory !== 'function' || !affectedWebKit(navigator.userAgent, navigator.maxTouchPoints, window.CSS?.supports('overflow-anchor', 'auto') === true)) return () => {}
  const session = () => document.hidden || !scroller.isConnected ? null
    : scroller.closest('[data-conversation-session]')?.getAttribute('data-conversation-session') ?? null
  const gate = createMomentumGate(session, () => scroller.scrollTop)
  const unregister = carrier.bindMobileHistory((input, init, response) => {
    const id = isChatPage(input, init, document.baseURI)
    return id === null ? response : gate.hold(response, id, init?.signal)
  })
  const controller = new AbortController()
  const options = { passive: true, capture: true, signal: controller.signal }
  let active = false
  function reset() { active = false; gate.reset() }
  scroller.addEventListener('touchstart', () => { active = true; gate.contact(true) }, options)
  const release = (event: TouchEvent) => {
    if (!active || event.touches.length !== 0) return
    active = false
    gate.contact(false)
  }
  document.addEventListener('touchend', release, options)
  document.addEventListener('touchcancel', release, options)
  scroller.addEventListener('scroll', event => { if (event.target === scroller) gate.moved() }, options)
  scroller.addEventListener('wheel', gate.moved, options)
  document.addEventListener('visibilitychange', reset, options)
  window.addEventListener('pagehide', reset, options)
  return () => {
    controller.abort()
    reset()
    unregister()
  }
}
