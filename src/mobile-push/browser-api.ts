import type { MobilePushApiAdapter } from './client.js'
import type { PushEnrollment, PushEnrollmentResult, PushTarget } from './contracts.js'

export interface MobilePushBrowserApi extends MobilePushApiAdapter {
  resolve(reference: string): Promise<PushTarget | undefined>
}
export type MobilePushRequest = (path: string, init?: RequestInit) => Promise<Response>

function apiError(code: string): Error & { readonly code: string } {
  return Object.assign(new Error(code === 'stale_generation' ? 'Push settings changed elsewhere.' : 'Push request failed.'), { code })
}
async function check(response: Response, enrollment = false): Promise<void> {
  if (response.ok) return
  let code = 'request_failed'
  // Only a whitelisted code is surfaced, and each one only on its own route and status: the
  // retired refusal exists on the enrollment route alone.
  const safeCodes = response.status === 409
    ? (enrollment ? ['stale_generation', 'push_subscription_retired'] : ['stale_generation'])
    : enrollment && response.status === 400 ? ['push_provider_unsupported'] : []
  if (safeCodes.length > 0) {
    try {
      const body = await response.json() as { readonly error?: unknown }
      if (typeof body?.error === 'string' && safeCodes.includes(body.error)) code = body.error
    } catch { /* A malformed error response is generic and never echoed. */ }
  }
  throw apiError(code)
}
async function json<T>(response: Response): Promise<T> {
  try { return await response.json() as T }
  // An abort is the deadline, not a malformed body: it must reach requestOnce as an AbortError so the
  // caller is told to re-read. Every other parse failure stays generic and never echoes the body.
  catch (error) { throw (error as { readonly name?: unknown } | null)?.name === 'AbortError' ? error : apiError('request_failed') }
}
/**
 * Matches `CONTROL_REQUEST_TIMEOUT_MS` in `src/client.ts`: the Host answers config, enroll, preferences
 * and disable from disk and authorisation only, so a stalled socket is a failure, not slowness. The
 * deadline covers the whole exchange, body included: headers that arrive over a body that never ends
 * are the same stall, and a Repair authorised from such a read must be abandoned like any other.
 */
const PUSH_REQUEST_TIMEOUT_MS = 15_000
/**
 * The Host waits for a real delivery attempt before answering (10s x 3 attempts plus backoff), so this
 * bound exists to release a wedged `busy` lock, not to time the delivery out.
 */
const PUSH_TEST_TIMEOUT_MS = 120_000

/**
 * One request under one deadline, from the first byte to the last: `read` consumes the response inside
 * the same bound, so a body that stalls after its headers is abandoned exactly like a socket that never
 * answered. The timer is cleared only once `read` has settled.
 */
async function requestOnce<T>(
  request: MobilePushRequest, path: string, init: RequestInit, deadlineMs: number,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), deadlineMs)
  try {
    // A caller signal is combined, never replaced: this adapter adds a deadline, it does not take
    // ownership of cancellation.
    const signal = init.signal === undefined || init.signal === null
      ? controller.signal
      : AbortSignal.any([controller.signal, init.signal])
    const response = await request(path, { ...init, signal })
    return await read(response)
  } catch (error) {
    // A code already decided by `check` or `json` is the answer, never re-mapped by the transport below.
    if (typeof (error as { readonly code?: unknown } | null)?.code === 'string') throw error
    // A timeout leaves the Host's state unknown and the page must re-read; a transport failure never
    // reached it. Only the code differs, and no response body is ever echoed.
    throw apiError((error as { readonly name?: unknown } | null)?.name === 'AbortError'
      ? 'request_timeout' : 'request_failed')
  } finally {
    clearTimeout(timer)
  }
}
function postJson<T>(request: MobilePushRequest, path: string, value: unknown, read: (response: Response) => Promise<T>, deadlineMs = PUSH_REQUEST_TIMEOUT_MS): Promise<T> {
  return requestOnce(request, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) }, deadlineMs, read)
}

/** Build the direct authenticated browser API over mobileRequest (single-shot, same-origin, CSRF-aware). */
export function createMobilePushBrowserApi(request: MobilePushRequest): MobilePushBrowserApi {
  return {
    async getConfig(installationId) {
      return requestOnce(request, `/mobile-access/push/config?installationId=${encodeURIComponent(installationId)}`, { method: 'GET' }, PUSH_REQUEST_TIMEOUT_MS,
        async response => { await check(response); return json(response) })
    },
    async enroll(value: PushEnrollment) {
      return postJson(request, '/mobile-access/push/subscription', value,
        async response => { await check(response, true); return json<PushEnrollmentResult>(response) })
    },
    async updatePreferences(value) {
      await postJson(request, '/mobile-access/push/preferences', value, response => check(response))
    },
    async disable(value) {
      await postJson(request, '/mobile-access/push/disable', value, response => check(response))
    },
    async sendTest(value) {
      await postJson(request, '/mobile-access/push/test', { installationId: value.installationId }, async response => {
        // Only the Test adapter surfaces the whitelisted rate-limit code; every other error stays generic.
        if (response.status === 429) throw apiError('rate_limited')
        await check(response)
      }, PUSH_TEST_TIMEOUT_MS)
    },
    async resolve(reference) {
      return postJson(request, '/mobile-access/push/resolve', { reference }, async response => {
        await check(response)
        const value = await json<unknown>(response)
        if (typeof value !== 'object' || value === null || !('sessionId' in value)
          || typeof value.sessionId !== 'string' || value.sessionId === ''
          || !('interaction' in value) || (value.interaction !== 'current' && value.interaction !== 'resolved')) return undefined
        return value as PushTarget
      })
    },
  }
}
