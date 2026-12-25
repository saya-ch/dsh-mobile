import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { downloadPinnedArtifact } from '../src/component-download.js'

const BODY = 'abcd'
const BYTES = new TextEncoder().encode(BODY)
const URL_PINNED = 'https://github.com/owner/repo/releases/download/v1/tool.exe'
const URL_ASSET = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/2?token=x'
const cleanups: Array<() => Promise<void>> = []

interface Call {
  readonly url: string
  readonly redirect: string | undefined
}

/** Replace global fetch with a scripted queue and record how each call was configured. */
function stubFetch(responses: readonly Response[]): Call[] {
  const calls: Call[] = []
  let index = 0
  vi.stubGlobal('fetch', (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), redirect: init?.redirect })
    const response = responses[index]
    index += 1
    if (response === undefined) throw new Error(`unexpected fetch #${String(index)} for ${String(url)}`)
    return Promise.resolve(response)
  })
  return calls
}

function response(status: number, headers: Record<string, string>, body: string = BODY): Response {
  return new Response(body, { status, headers })
}

afterEach(async () => {
  vi.unstubAllGlobals()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

describe('pinned component download', () => {
  it('does not start a request when the install is already cancelled', async () => {
    const reason = new Error('tool_component_closed')
    const fetch = vi.fn(async () => response(200, {}))
    vi.stubGlobal('fetch', fetch)
    await expect(downloadPinnedArtifact({
      url: URL_PINNED, expectedBytes: BYTES.byteLength, errorPrefix: 'tool', signal: AbortSignal.abort(reason),
    })).rejects.toBe(reason)
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(['iroh', 'cpolar', 'cloudflared'])('does not retry %s after cancellation during backoff', async errorPrefix => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const reason = new Error(`${errorPrefix}_component_closed`)
      const fetch = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockResolvedValueOnce(response(200, {}))
      vi.stubGlobal('fetch', fetch)
      const pending = downloadPinnedArtifact({
        url: URL_PINNED, expectedBytes: BYTES.byteLength, errorPrefix, signal: controller.signal,
      })
      const outcome = pending.then(value => ({ value }), error => ({ error }))
      await vi.advanceTimersByTimeAsync(1)
      controller.abort(reason)
      // Flush the cancellation without advancing the 750ms retry timer.
      const marker = Promise.resolve().then(() => Promise.resolve()).then(() => 'pending')
      await vi.advanceTimersByTimeAsync(1)
      const settled = await Promise.race([outcome, marker])
      await vi.runAllTimersAsync()
      expect(settled).toEqual({ error: reason })
      expect(fetch).toHaveBeenCalledOnce()
    } finally { vi.useRealTimers() }
  })

  it('reports a caller cancellation under the name the caller gave it', async () => {
    // A real server that accepts the connection and never answers, driven by a real abort with a
    // reason. Stubbing fetch here would hide exactly the hop this test is about.
    const holding = createServer(() => { /* deliberately never respond */ })
    await new Promise<void>(resolve => { holding.listen(0, '127.0.0.1', resolve) })
    try {
      const address = holding.address()
      if (address === null || typeof address === 'string') throw new Error('no port')
      const controller = new AbortController()
      const pending = downloadPinnedArtifact({
        url: `http://127.0.0.1:${String(address.port)}/component`,
        expectedBytes: 4,
        errorPrefix: 'caddy',
        signal: controller.signal,
        idleTimeoutMs: 10_000,
      })
      setTimeout(() => { controller.abort(new Error('caddy_component_closed')) }, 40)
      // The component's own code, not a generic AbortError: the catch around this has to be able
      // to tell a shutdown from a deadline.
      await expect(pending).rejects.toThrow('caddy_component_closed')
    } finally {
      await new Promise<void>(resolve => { holding.close(() => { resolve() }) })
    }
  })

  it('abandons a request that never answers, instead of waiting for the total budget', async () => {
    // A host that connects and then stays silent: without a deadline on the wait itself, the
    // only ending was the install budget, which is minutes away and reported as a timeout
    // long after the user gave up.
    let aborted = false
    vi.stubGlobal('fetch', (_url: string | URL, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => { aborted = true }, { once: true })
      return new Promise<Response>(() => {})
    })
    await expect(downloadPinnedArtifact({
      url: 'https://example.test/artifact',
      expectedBytes: 4,
      errorPrefix: 'tool',
      signal: new AbortController().signal,
      idleTimeoutMs: 25,
    })).rejects.toThrow('tool_download_timeout')
    expect(aborted).toBe(true)
  })

  it('puts the same deadline on the redirect hop', async () => {
    // The second request is a separate connection to the asset host and has the same
    // exposure: it can hang just as long as the first.
    let calls = 0
    let aborted = false
    vi.stubGlobal('fetch', (_url: string | URL, init?: RequestInit) => {
      calls += 1
      if (calls === 1) {
        return Promise.resolve(new Response(null, {
          status: 302,
          headers: { location: 'https://release-assets.githubusercontent.com/x?sig=1' },
        }))
      }
      init?.signal?.addEventListener('abort', () => { aborted = true }, { once: true })
      return new Promise<Response>(() => {})
    })
    await expect(downloadPinnedArtifact({
      url: 'https://example.test/artifact',
      expectedBytes: 4,
      errorPrefix: 'tool',
      signal: new AbortController().signal,
      idleTimeoutMs: 25,
    })).rejects.toThrow('tool_download_timeout')
    expect(calls).toBe(2)
    expect(aborted).toBe(true)
  })

  it('reports the transfer as it arrives, so the page can show it', async () => {
    // Without this the install is one opaque request that can run for minutes,
    // which is what made people close the panel and abort it.
    stubFetch([response(200, { 'content-length': String(BYTES.byteLength) })])
    const seen: Array<[number, number]> = []
    const bytes = await downloadPinnedArtifact({
      url: URL_PINNED,
      expectedBytes: BYTES.byteLength,
      errorPrefix: 'tool',
      signal: new AbortController().signal,
      onProgress: (received, total) => { seen.push([received, total]) },
    })

    expect(bytes).toEqual(BYTES)
    expect(seen.length).toBeGreaterThan(0)
    // Monotonic, and it ends precisely at the declared size.
    let previous = 0
    for (const [received] of seen) {
      expect(received).toBeGreaterThanOrEqual(previous)
      previous = received
    }
    expect(previous).toBe(BYTES.byteLength)
  })

  it.each([
    { status: 404, headers: {}, code: 'tool_download_http_404' },
    { status: 200, headers: { 'content-length': '99' }, code: 'tool_download_size_mismatch' },
    { status: 302, headers: { location: 'https://evil.example/tool.exe' }, code: 'tool_download_redirect_rejected' },
    { status: 302, headers: {}, code: 'tool_download_redirect_missing' },
    { status: 302, headers: { location: 'https://[' }, code: 'tool_download_redirect_invalid' },
  ])('cancels the rejected response body for $code', async ({ status, headers, code }) => {
    const cancel = vi.fn(async () => {})
    const body = new ReadableStream<Uint8Array>({ cancel })
    stubFetch([new Response(body, { status, headers })])
    try {
      await expect(downloadPinnedArtifact({
        url: URL_PINNED, expectedBytes: BYTES.byteLength, errorPrefix: 'tool', signal: new AbortController().signal,
      })).rejects.toThrow(code)
      expect(cancel).toHaveBeenCalledOnce()
    } finally { await body.cancel() }
  })

  it('waits for response cancellation before returning a metadata verdict', async () => {
    let finishCancel: (() => void) | undefined
    const cancellation = new Promise<void>(resolve => { finishCancel = resolve })
    const cancel = vi.fn(() => cancellation)
    const body = new ReadableStream<Uint8Array>({ cancel })
    stubFetch([new Response(body, { status: 200, headers: { 'content-length': '99' } })])
    let completed = false
    const download = downloadPinnedArtifact({
      url: URL_PINNED, expectedBytes: BYTES.byteLength, errorPrefix: 'tool', signal: new AbortController().signal,
    }).catch((error: unknown) => { completed = true; return error })
    try {
      await new Promise<void>(resolve => { setImmediate(resolve) })
      expect(cancel).toHaveBeenCalledOnce()
      expect(completed).toBe(false)
    } finally { finishCancel?.(); await body.cancel() }
    expect(await download).toMatchObject({ message: 'tool_download_size_mismatch' })
  })

  it('finishes cancelling a redirect body before following its validated target', async () => {
    let finishCancel: (() => void) | undefined
    const cancellation = new Promise<void>(resolve => { finishCancel = resolve })
    const cancel = vi.fn(() => cancellation)
    const body = new ReadableStream<Uint8Array>({ cancel })
    const calls = stubFetch([
      new Response(body, { status: 302, headers: { location: URL_ASSET } }),
      response(200, { 'content-length': String(BYTES.byteLength) }),
    ])
    const download = downloadPinnedArtifact({
      url: URL_PINNED, expectedBytes: BYTES.byteLength, errorPrefix: 'tool', signal: new AbortController().signal,
    })
    try {
      await new Promise<void>(resolve => { setImmediate(resolve) })
      expect(cancel).toHaveBeenCalledOnce()
      expect(calls).toHaveLength(1)
    } finally { finishCancel?.(); await body.cancel() }
    expect([...(await download)]).toEqual([...BYTES])
    expect(calls).toHaveLength(2)
  })

  it('releases its reader when the body read fails and retains the transport error', async () => {
    const failure = new Error('fixture body read failed')
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(failure) } })
    stubFetch([new Response(body, { status: 200 })])
    await expect(downloadPinnedArtifact({
      url: URL_PINNED, expectedBytes: BYTES.byteLength, errorPrefix: 'tool', signal: new AbortController().signal,
    })).rejects.toBe(failure)
    expect(body.locked).toBe(false)
  })

  it('retains an overflow verdict when body cancellation fails instead of retrying the cleanup error', async () => {
    const cancel = vi.fn(async () => { throw new TypeError('fixture cancellation failure') })
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(`${BODY}extra`)) }, cancel,
    }, { highWaterMark: 0 })
    const calls = stubFetch([new Response(body, { status: 200 })])
    await expect(downloadPinnedArtifact({
      url: URL_PINNED, expectedBytes: BYTES.byteLength, errorPrefix: 'tool', signal: new AbortController().signal,
    })).rejects.toThrow('tool_download_size_mismatch')
    expect(cancel).toHaveBeenCalledOnce()
    expect(calls).toHaveLength(1)
    expect(body.locked).toBe(false)
  })

  it('retains a metadata verdict when cancelling the discarded body fails', async () => {
    const cancel = vi.fn(async () => { throw new TypeError('fixture cancellation failure') })
    const body = new ReadableStream<Uint8Array>({ cancel })
    const calls = stubFetch([new Response(body, { status: 200, headers: { 'content-length': '99' } })])
    await expect(downloadPinnedArtifact({
      url: URL_PINNED, expectedBytes: BYTES.byteLength, errorPrefix: 'tool', signal: new AbortController().signal,
    })).rejects.toThrow('tool_download_size_mismatch')
    expect(cancel).toHaveBeenCalledOnce()
    expect(calls).toHaveLength(1)
  })

  it.each([
    { status: 404, headers: {}, code: 'tool_download_http_404' },
    { status: 200, headers: { 'content-length': '99' }, code: 'tool_download_size_mismatch' },
    { status: 302, headers: { location: 'https://rejected.example/fixture' }, code: 'tool_download_redirect_rejected' },
  ])('closes the actual HTTP response after rejecting $code without aborting its caller', async ({ status, headers, code }) => {
    let closed = false
    const controller = new AbortController()
    const server = createServer((_request, response) => {
      response.once('close', () => { closed = true })
      response.writeHead(status, headers)
      response.write('unread fixture body')
    })
    cleanups.push(async () => {
      controller.abort()
      server.closeAllConnections()
      if (server.listening) await new Promise<void>(resolve => { server.close(() => resolve()) })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('fixture listener has no TCP address')
    await expect(downloadPinnedArtifact({
      url: `http://127.0.0.1:${String(address.port)}/fixture`, expectedBytes: BYTES.byteLength,
      errorPrefix: 'tool', signal: controller.signal,
    })).rejects.toThrow(code)
    await vi.waitFor(() => { expect(closed).toBe(true) }, { timeout: 5_000 })
    expect(controller.signal.aborted).toBe(false)
  })

  it('accepts a direct response whose length matches the pin', async () => {
    const calls = stubFetch([response(200, { 'content-length': String(BYTES.byteLength) })])
    const bytes = await downloadPinnedArtifact({
      url: URL_PINNED, expectedBytes: BYTES.byteLength, errorPrefix: 'tool', signal: new AbortController().signal,
    })
    expect([...bytes]).toEqual([...BYTES])
    // A direct response is requested with manual redirects so a hop can be validated explicitly.
    expect(calls).toEqual([{ url: URL_PINNED, redirect: 'manual' }])
  })

  it('accepts an exact response when the server omits Content-Length', async () => {
    stubFetch([response(200, {})])
    const bytes = await downloadPinnedArtifact({
      url: URL_PINNED, expectedBytes: BYTES.byteLength, errorPrefix: 'tool', signal: new AbortController().signal,
    })
    expect([...bytes]).toEqual([...BYTES])
  })

  it('cancels an unbounded response before reading past the pinned size', async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(`${BODY}extra`)) },
      pull() { throw new Error('read after the size cap') },
      cancel() { cancelled = true },
    }, { highWaterMark: 0 })
    stubFetch([new Response(body, { status: 200 })])
    await expect(downloadPinnedArtifact({
      url: URL_PINNED, expectedBytes: BYTES.byteLength, errorPrefix: 'tool', signal: new AbortController().signal,
    })).rejects.toThrow('tool_download_size_mismatch')
    expect(cancelled).toBe(true)
  })

  it('follows exactly one redirect to a release asset host', async () => {
    // This is the shape every GitHub release download uses, and the one `redirect: 'error'` broke.
    const calls = stubFetch([
      response(302, { location: URL_ASSET }),
      response(200, { 'content-length': String(BYTES.byteLength) }),
    ])
    const bytes = await downloadPinnedArtifact({
      url: URL_PINNED, expectedBytes: BYTES.byteLength, errorPrefix: 'tool', signal: new AbortController().signal,
    })
    expect([...bytes]).toEqual([...BYTES])
    expect(calls).toHaveLength(2)
    expect(calls[0]).toEqual({ url: URL_PINNED, redirect: 'manual' })
    expect(calls[1]?.url).toBe(URL_ASSET)
    // The hop target must serve the bytes itself: a second redirect is refused.
    expect(calls[1]?.redirect).toBe('error')
  })

  it('refuses a redirect to a host that is not a release asset host', async () => {
    stubFetch([response(302, { location: 'https://evil.example/tool.exe' })])
    await expect(downloadPinnedArtifact({
      url: URL_PINNED, expectedBytes: BYTES.byteLength, errorPrefix: 'tool', signal: new AbortController().signal,
    })).rejects.toThrow('tool_download_redirect_rejected')
  })

  it('refuses a cleartext redirect and a redirect without a location', async () => {
    stubFetch([response(302, { location: 'http://release-assets.githubusercontent.com/tool.exe' })])
    await expect(downloadPinnedArtifact({
      url: URL_PINNED, expectedBytes: BYTES.byteLength, errorPrefix: 'tool', signal: new AbortController().signal,
    })).rejects.toThrow('tool_download_redirect_rejected')

    vi.unstubAllGlobals()
    stubFetch([response(302, {})])
    await expect(downloadPinnedArtifact({
      url: URL_PINNED, expectedBytes: BYTES.byteLength, errorPrefix: 'tool', signal: new AbortController().signal,
    })).rejects.toThrow('tool_download_redirect_missing')
  })

  it('refuses a body whose length differs from the pin', async () => {
    stubFetch([response(200, { 'content-length': '99' })])
    await expect(downloadPinnedArtifact({
      url: URL_PINNED, expectedBytes: BYTES.byteLength, errorPrefix: 'tool', signal: new AbortController().signal,
    })).rejects.toThrow('tool_download_size_mismatch')
  })

  it('reports the http status when the artifact is not served', async () => {
    // A 5xx is retried once, so both attempts must answer before the verdict surfaces.
    stubFetch([response(503, {}), response(503, {})])
    await expect(downloadPinnedArtifact({
      url: URL_PINNED, expectedBytes: BYTES.byteLength, errorPrefix: 'tool', signal: new AbortController().signal,
    })).rejects.toThrow('tool_download_http_503')
  })

  it('retries a transport failure once, because a long transfer can reset mid-stream', async () => {
    let call = 0
    vi.stubGlobal('fetch', () => {
      call += 1
      if (call === 1) return Promise.reject(new TypeError('fetch failed'))
      return Promise.resolve(response(200, { 'content-length': String(BYTES.byteLength) }))
    })
    const bytes = await downloadPinnedArtifact({
      url: URL_PINNED, expectedBytes: BYTES.byteLength, errorPrefix: 'tool', signal: new AbortController().signal,
    })
    expect([...bytes]).toEqual([...BYTES])
    expect(call).toBe(2)
  })

  it('does not fail a transfer that is slow but still delivering', async () => {
    // A total-duration budget asks for a minimum speed; a link below it failed even
    // though data was arriving. The idle window re-arms on every chunk, so a slow
    // stream that keeps delivering finishes.
    const chunks = 6
    let sent = 0
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-length': String(chunks) })
      const timer = setInterval(() => {
        if (sent === chunks) { clearInterval(timer); response.end(); return }
        response.write(Buffer.from([sent]))
        sent += 1
      }, 60)
      response.on('close', () => { clearInterval(timer) })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('fixture listener has no TCP address')
    try {
      // Six chunks at 60 ms is 360 ms in total, well past the 150 ms idle window,
      // but no single gap ever reaches it.
      const bytes = await downloadPinnedArtifact({
        url: `http://127.0.0.1:${String(address.port)}/artifact`,
        expectedBytes: chunks,
        errorPrefix: 'test',
        signal: new AbortController().signal,
        idleTimeoutMs: 150,
      })
      expect(bytes.byteLength).toBe(chunks)
    } finally {
      server.closeAllConnections()
      if (server.listening) await new Promise<void>(resolve => { server.close(() => resolve()) })
    }
  })

  it('fails a transfer that stops delivering, with its own timeout code', async () => {
    // The stream opens, delivers nothing and never closes: exactly the case the
    // idle window exists to catch, and it must not read as a bare AbortError.
    // A fetch stub is used because a real server that writes no body leaves
    // fetch() itself pending, before the transfer logic is reached.
    const stalled = new ReadableStream<Uint8Array>({
      start() { /* deliberately never enqueue or close */ },
      cancel() { /* let the reader be discarded */ },
    })
    stubFetch([new Response(stalled, { status: 200, headers: { 'content-length': '4' } })])
    await expect(downloadPinnedArtifact({
      url: URL_PINNED,
      expectedBytes: 4,
      errorPrefix: 'test',
      signal: new AbortController().signal,
      idleTimeoutMs: 120,
    })).rejects.toThrow('test_download_timeout')
  })

  it('does not retry a verdict', async () => {
    let call = 0
    vi.stubGlobal('fetch', () => {
      call += 1
      return Promise.resolve(response(200, { 'content-length': '99' }))
    })
    await expect(downloadPinnedArtifact({
      url: URL_PINNED, expectedBytes: BYTES.byteLength, errorPrefix: 'tool', signal: new AbortController().signal,
    })).rejects.toThrow('tool_download_size_mismatch')
    expect(call).toBe(1)
  })

  it('retries a body cut short of the pinned length once, because the transfer was interrupted', async () => {
    let call = 0
    vi.stubGlobal('fetch', () => {
      call += 1
      return Promise.resolve(response(200, {}, call === 1 ? BODY.slice(0, 2) : BODY))
    })
    const bytes = await downloadPinnedArtifact({
      url: URL_PINNED, expectedBytes: BYTES.byteLength, errorPrefix: 'tool', signal: new AbortController().signal,
    })
    expect([...bytes]).toEqual([...BYTES])
    expect(call).toBe(2)
  })

  it('names the received and pinned lengths when the body stays short', async () => {
    let call = 0
    vi.stubGlobal('fetch', () => {
      call += 1
      return Promise.resolve(response(200, {}, BODY.slice(0, 2)))
    })
    const error = await downloadPinnedArtifact({
      url: URL_PINNED, expectedBytes: BYTES.byteLength, errorPrefix: 'tool', signal: new AbortController().signal,
    }).catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('tool_download_size_mismatch')
    expect(((error as Error).cause as Error).message).toBe('received 2 of 4 bytes')
    expect(call).toBe(2)
  })

  it('names the response length in a metadata verdict without retrying it', async () => {
    let call = 0
    vi.stubGlobal('fetch', () => {
      call += 1
      return Promise.resolve(response(200, { 'content-length': '99' }))
    })
    const error = await downloadPinnedArtifact({
      url: URL_PINNED, expectedBytes: BYTES.byteLength, errorPrefix: 'tool', signal: new AbortController().signal,
    }).catch((failure: unknown) => failure)
    expect((error as Error).message).toBe('tool_download_size_mismatch')
    expect(((error as Error).cause as Error).message).toBe('content-length 99 does not match pinned 4')
    expect(call).toBe(1)
  })
})
