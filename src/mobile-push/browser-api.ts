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
  catch { throw apiError('request_failed') }
}
/**
 * Matches `CONTROL_REQUEST_TIMEOUT_MS` in `src/client.ts`: the Host answers config, enroll, preferences
 * and disable from disk and authorisation only, so a stalled socket is a failure, not slowness.
 */
const PUSH_REQUEST_TIMEOUT_MS = 15_000
/**
 * The Host waits for a real delivery attempt before answering (10s x 3 attempts plus backoff), so this
 * bound exists to release a wedged `busy` lock, not to time the delivery out.
 */
const PUSH_TEST_TIMEOUT_MS = 120_000

async function requestOnce(
  request: MobilePushRequest, path: string, init: RequestInit, deadlineMs: number,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), deadlineMs)
  try {
    // A caller signal is combined, never replaced: this adapter adds a deadline, it does not take
    // ownership of cancellation.
    const signal = init.signal === undefined || init.signal === null
      ? controller.signal
      : AbortSignal.any([controller.signal, init.signal])
    return await request(path, { ...init, signal })
  } catch (error) {
    // A timeout leaves the Host's state unknown and the page must re-read; a transport failure never
    // reached it. Only the code differs, and no response body is ever echoed.
    throw apiError((error as { readonly name?: unknown } | null)?.name === 'AbortError'
      ? 'request_timeout' : 'request_failed')
  } finally {
    clearTimeout(timer)
  }
}
function postJson(request: MobilePushRequest, path: string, value: unknown, deadlineMs = PUSH_REQUEST_TIMEOUT_MS): Promise<Response> {
  return requestOnce(request, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) }, deadlineMs)
}

/** Build the direct authenticated browser API over mobileRequest (single-shot, same-origin, CSRF-aware). */
export function createMobilePushBrowserApi(request: MobilePushRequest): MobilePushBrowserApi {
  return {
    async getConfig(installationId) {
      const response = await requestOnce(request, `/mobile-access/push/config?installationId=${encodeURIComponent(installationId)}`, { method: 'GET' }, PUSH_REQUEST_TIMEOUT_MS)
      await check(response)
      return json(response)
    },
    async enroll(value: PushEnrollment) {
      const response = await postJson(request, '/mobile-access/push/subscription', value)
      await check(response, true)
      return json<PushEnrollmentResult>(response)
    },
    async updatePreferences(value) {
      const response = await postJson(request, '/mobile-access/push/preferences', value)
      await check(response)
    },
    async disable(value) {
      const response = await postJson(request, '/mobile-access/push/disable', value)
      await check(response)
    },
    async sendTest(value) {
      const response = await postJson(request, '/mobile-access/push/test', { installationId: value.installationId }, PUSH_TEST_TIMEOUT_MS)
      // Only the Test adapter surfaces the whitelisted rate-limit code; every other error stays generic.
      if (response.status === 429) throw apiError('rate_limited')
      await check(response)
    },
    async resolve(reference) {
      const response = await postJson(request, '/mobile-access/push/resolve', { reference })
      await check(response)
      const value = await json<unknown>(response)
      if (typeof value !== 'object' || value === null || !('sessionId' in value)
        || typeof value.sessionId !== 'string' || value.sessionId === ''
        || !('interaction' in value) || (value.interaction !== 'current' && value.interaction !== 'resolved')) return undefined
      return value as PushTarget
    },
  }
}
