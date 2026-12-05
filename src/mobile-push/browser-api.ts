import type { MobilePushApiAdapter } from './client.js'
import type { PushEnrollment, PushEnrollmentResult, PushTarget } from './contracts.js'

export interface MobilePushBrowserApi extends MobilePushApiAdapter {
  resolve(reference: string): Promise<PushTarget | undefined>
}
export type MobilePushRequest = (path: string, init?: RequestInit) => Promise<Response>

/** Marks the errors this module builds, so only they may reach the page with their own code and message. */
const safeApiErrors = new WeakSet<object>()
function apiError(code: string): Error & { readonly code: string } {
  const error = Object.assign(new Error(code === 'stale_generation' ? 'Push settings changed elsewhere.' : 'Push request failed.'), { code })
  safeApiErrors.add(error)
  return error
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
    } catch (error) {
      // The deadline aborting this read is the timeout, not a malformed body: it must reach requestOnce
      // as an AbortError so the caller is told to re-read. Any other parse failure stays generic and is
      // never echoed.
      if ((error as { readonly name?: unknown } | null)?.name === 'AbortError') throw error
    }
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
 * Decode for a read that is deliberately outside the deadline. `json`'s AbortError pass-through exists
 * only so a deadline-bound read can report `request_timeout`; here no timer is running, so an AbortError
 * is the transport's own object and every failure — abort, stream rejection or malformed body — is
 * normalised to the local generic error, as before the body deadline was widened.
 */
async function unboundedJson<T>(response: Response): Promise<T> {
  try { return await response.json() as T }
  catch { throw apiError('request_failed') }
}
/**
 * Matches `CONTROL_REQUEST_TIMEOUT_MS` in `src/client.ts`: the Host answers config, enroll, preferences
 * and disable from disk and authorisation only, so a stalled socket is a failure, not slowness. The
 * deadline covers the request and, for the reads that authorise an action, the body too: headers that
 * arrive over a body that never ends are the same stall, and a Repair authorised from such a read must
 * be abandoned like any other. `enroll`'s success body is the exception — see its own comment.
 */
const PUSH_REQUEST_TIMEOUT_MS = 15_000
/**
 * The Host answers a Test only after it has made one real delivery attempt against the push service
 * (`ATTEMPT_TIMEOUT_MS` = 10s), plus whatever queueing precedes it. So the real answer arrives inside
 * roughly 20 seconds, and this much larger bound exists only to release a wedged `busy` lock — never to
 * time the delivery out. Tightening it toward 15s would report a notification that actually arrived as a
 * failure.
 */
const PUSH_TEST_TIMEOUT_MS = 120_000

/**
 * One request under one deadline. `read` decides how much of the exchange that bound covers: a reader
 * that consumes the body keeps it inside the deadline, so a body stalling after its headers is abandoned
 * exactly like a socket that never answered; a reader that returns the `Response` releases the timer at
 * the headers and leaves the body unbounded. The timer is cleared once `read` has settled.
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
    // Only a safe error built here — by `check`, `json` or the Test rate-limit branch — passes with its
    // own code. Any other rejection is the caller's transport object, whose code and message are not ours.
    if (error !== null && typeof error === 'object' && safeApiErrors.has(error)) throw error
    // A timeout leaves the Host's state unknown and the page must re-read; a transport failure leaves it
    // unknown too, since a connection can fail after the server received or committed the write. Only the
    // code differs, and neither a response body nor a transport message is ever echoed.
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
      // The Host sends this 200 only after it has saved consent, so an unreadable success body is an
      // ambiguous outcome, not a failed enrollment. The non-worker Enable removes a subscription it
      // created when enroll fails, and must not be driven by a stalled acknowledgement into deleting
      // consent the Host already committed. Bounding this read safely needs an ambiguity-aware recovery
      // in that controller, which is outside this change; until then the body is read unbounded, as
      // before. A non-2xx answer is still checked and parsed inside the deadline, so a stalled refusal
      // stays bounded; only the committed-success acknowledgement is left unbounded.
      const response = await postJson(request, '/mobile-access/push/subscription', value, async response => {
        // Handing back the `Response` releases the timer at its headers; a refusal is decided by `check`
        // inside the deadline and never returns here.
        if (response.ok) return response
        await check(response, true)
        throw apiError('request_failed')
      })
      return unboundedJson<PushEnrollmentResult>(response)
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
