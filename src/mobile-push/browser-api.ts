import type { MobilePushApiAdapter } from './client.js'
import type { PushEnrollment, PushEnrollmentResult, PushMutationGuard, PushPreferences, PushTarget } from './contracts.js'
import type { ApnsConfigView, ApnsEnrollment, ApnsEnrollmentResult, ApnsRegistrationView, ApnsTokenInput } from './apns-contracts.js'

export interface MobilePushBrowserApi extends MobilePushApiAdapter {
  resolve(reference: string): Promise<PushTarget | undefined>
}
export type MobilePushRequest = (path: string, init?: RequestInit) => Promise<Response>

export interface MobileApnsBrowserApi {
  getConfig(installationId: string): Promise<ApnsConfigView>
  enroll(value: ApnsEnrollment): Promise<ApnsEnrollmentResult>
  refreshToken(value: ApnsTokenInput): Promise<{ readonly registration: ApnsRegistrationView }>
  updatePreferences(value: { readonly installationId: string; readonly preferences: PushPreferences; readonly guard: PushMutationGuard }): Promise<ApnsRegistrationView>
  disable(value: { readonly installationId: string; readonly ifGeneration?: number; readonly ifOwnerGeneration?: number }): Promise<{ readonly disabled: true }>
  sendTest(value: { readonly installationId: string }): Promise<{ readonly accepted: true }>
}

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

function apnsRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw apiError('request_failed')
  return value as Record<string, unknown>
}
function apnsGeneration(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw apiError('request_failed')
  return value
}
function apnsPreferences(value: unknown): PushPreferences {
  const { question, plan, approval, response, goal, failure } = apnsRecord(value)
  if (typeof question !== 'boolean' || typeof plan !== 'boolean' || typeof approval !== 'boolean'
    || typeof response !== 'boolean' || typeof goal !== 'boolean' || typeof failure !== 'boolean') throw apiError('request_failed')
  return { question, plan, approval, response, goal, failure }
}
function apnsRegistration(value: unknown): ApnsRegistrationView {
  const { generation, enabled, health, tokenDigest, environment, error, preferences } = apnsRecord(value)
  if (typeof enabled !== 'boolean' || (health !== 'ready' && health !== 'repair-required')
    || typeof tokenDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(tokenDigest)
    || (environment !== 'sandbox' && environment !== 'production')
    || (error !== undefined && error !== 'apns_configuration_changed' && error !== 'apns_environment_mismatch'
      && error !== 'apns_bad_device_token' && error !== 'apns_token_not_for_topic' && error !== 'apns_provider_token_invalid')) throw apiError('request_failed')
  return { generation: apnsGeneration(generation), enabled, health, tokenDigest, environment,
    preferences: apnsPreferences(preferences), ...(error === undefined ? {} : { error }) }
}
const apnsTokenFields = ({ installationId, deviceToken, bundleId, environment }: ApnsTokenInput): ApnsTokenInput => ({ installationId, deviceToken, bundleId, environment })

/** Phone-only API. Rebuild responses from public fields rather than carrying provider or Host internals. */
export function createMobileApnsBrowserApi(request: MobilePushRequest): MobileApnsBrowserApi {
  const prefix = '/mobile-access/push/apns/'
  const post = <T>(route: 'enroll' | 'token' | 'preferences' | 'disable' | 'test', input: unknown, parse: (body: unknown) => T): Promise<T> =>
    postJson(request, prefix + route, input, async response => {
      if (route === 'test' && response.status === 429) throw apiError('rate_limited')
      if (route === 'token' && [400, 404, 409].includes(response.status)) throw apiError('apns_token_stale')
      if (route === 'disable' && response.status === 409) {
        const body = await json<{ readonly error?: unknown } | null>(response)
        throw apiError(body?.error === 'push_conflict' ? 'push_conflict' : 'request_failed')
      }
      if (route === 'enroll' && response.status === 400) {
        const body = await json<{ readonly error?: unknown } | null>(response)
        if (body?.error === 'apns_bundle_mismatch' || body?.error === 'apns_environment_mismatch') throw apiError(body.error)
      }
      await check(response)
      return parse(await json(response))
    }, route === 'test' ? PUSH_TEST_TIMEOUT_MS : PUSH_REQUEST_TIMEOUT_MS)
  return {
    getConfig: installationId => requestOnce(request, `${prefix}config?installationId=${encodeURIComponent(installationId)}`, { method: 'GET' }, PUSH_REQUEST_TIMEOUT_MS,
      async response => {
        await check(response)
        const { available, configured, ownerGeneration, registration } = apnsRecord(await json(response))
        if (typeof available !== 'boolean' || typeof configured !== 'boolean') throw apiError('request_failed')
        return { available, configured, ownerGeneration: apnsGeneration(ownerGeneration),
          ...(registration === undefined ? {} : { registration: apnsRegistration(registration) }) }
      }),
    enroll: value => post('enroll', { ...apnsTokenFields(value), locale: value.locale, preferences: apnsPreferences(value.preferences) }, body => {
      const { ownerGeneration, registration } = apnsRecord(body)
      return { ownerGeneration: apnsGeneration(ownerGeneration), registration: apnsRegistration(registration) }
    }),
    refreshToken: value => post('token', apnsTokenFields(value), body => ({ registration: apnsRegistration(apnsRecord(body).registration) })),
    updatePreferences: ({ installationId, preferences, guard: { ownerGeneration, registrationGeneration } }) =>
      post('preferences', { installationId, preferences: apnsPreferences(preferences), guard: { ownerGeneration, registrationGeneration } }, apnsRegistration),
    disable: ({ installationId, ifGeneration, ifOwnerGeneration }) => post('disable', { installationId, ifGeneration, ifOwnerGeneration }, body => {
      if (apnsRecord(body).disabled !== true) throw apiError('request_failed')
      return { disabled: true }
    }),
    sendTest: ({ installationId }) => post('test', { installationId }, body => {
      if (apnsRecord(body).accepted !== true) throw apiError('request_failed')
      return { accepted: true }
    }),
  }
}
