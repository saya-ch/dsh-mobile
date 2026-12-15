import { createHash, sign } from 'node:crypto'
import {
  connect, constants, sensitiveHeaders,
  type ClientHttp2Session, type ClientHttp2Stream, type OutgoingHttpHeaders,
} from 'node:http2'
import type { ApnsConfig } from './apns-config.js'
import type { ApnsEnvironment } from './apns-contracts.js'
import { ATTEMPT_TIMEOUT_MS, MAX_PAYLOAD_BYTES, type PushCategory, type PushLocale } from './contracts.js'
import { isPushInstallationId } from './installation-id.js'
import { buildPushNotificationCopy, validatePushNavigate } from './payload.js'

const HOST = { sandbox: 'api.sandbox.push.apple.com', production: 'api.push.apple.com' } as const
const JWT_TTL_MS = 50 * 60_000
// Apple's APNs response guidance says to wait 15 minutes before retrying HTTP 5xx.
const APNS_SERVER_ERROR_RETRY_MS = 15 * 60_000
const MAX_RESPONSE_BYTES = 4_096
const DEADLINE = Symbol('APNs deadline')
const CANCELLED = { kind: 'cancelled' } as const
const RETRY = { kind: 'retry' } as const
const REJECTED = { kind: 'permanent', reason: 'apns_delivery_rejected' } as const
const INVALID_PROVIDER = { kind: 'permanent', reason: 'apns_provider_token_invalid' } as const

type RetryTiming = { readonly retryAfterMs?: number }

export type ApnsSendResult = { kind: 'accepted' } | { kind: 'gone' }
  | (typeof CANCELLED & RetryTiming) | (typeof RETRY & RetryTiming)
  | { kind: 'permanent'; reason: 'apns_bad_device_token' | 'apns_token_not_for_topic' | 'apns_provider_token_invalid' | 'apns_delivery_rejected' }

export interface ApnsSenderDependencies {
  readonly connect?: (authority: string) => ClientHttp2Session
  readonly now?: () => number
  readonly attemptTimeoutMs?: number
}

interface SendInput {
  readonly config: ApnsConfig
  readonly environment: ApnsEnvironment
  readonly deviceToken: string
  readonly category: PushCategory
  readonly locale: PushLocale
  readonly navigate: string
  /**
   * Effective recipient installationId (RFC 4122 UUID) emitted under top-level `recipient`
   * outside `aps.alert`. Gateway HTTP enrollments always supply a valid UUID; omitting
   * `recipient` is reachable only for explicit legacy callers or non-HTTP non-UUID rows
   * (direct internal fixtures or structurally-valid historical/imported sidecars). The wire
   * never emits a non-UUID `recipient`, and iOS drops unbound taps fail-closed.
   */
  readonly recipient?: string
  readonly sourceId: string
  readonly expiresAt: number
  readonly custom?: { readonly title: string; readonly body: string }
  readonly signal?: AbortSignal
  readonly beforeRequest: (signal: AbortSignal) => Promise<boolean>
  /** Marks an attempt at the transport boundary, not delivery or provider acceptance. */
  readonly onRequestStarted?: () => void
}

type Jwt = { readonly value: string; readonly createdAt: number }
type ProviderResponse = { readonly status: number; readonly reason?: string }
type RequestOutcome = ProviderResponse | typeof RETRY | typeof CANCELLED
type Session = {
  readonly host: string
  readonly client: ClientHttp2Session
  readonly streams: Map<ClientHttp2Stream, () => void>
  readonly closed: Promise<void>
}

function collapseId(sourceId: string): string {
  // The full hex digest fits APNs's 64-byte limit without exposing source ID text.
  return createHash('sha256').update(sourceId, 'utf8').digest('hex')
}

function encodeJson(value: object): string { return Buffer.from(JSON.stringify(value)).toString('base64url') }

function providerResponse(status: number, chunks: readonly Buffer[]): ProviderResponse {
  if (status === 400 || status === 403) {
    try {
      const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
      if (parsed && typeof parsed === 'object' && Object.hasOwn(parsed, 'reason') && typeof (parsed as { reason: unknown }).reason === 'string') {
        return { status, reason: (parsed as { reason: string }).reason }
      }
    } catch { /* Malformed bodies never drive repair or become visible to callers. */ }
  }
  return { status }
}

function isServerError(status: number | undefined): boolean {
  return status !== undefined && status >= 500 && status < 600
}

function mapResponse({ status, reason }: ProviderResponse): ApnsSendResult {
  if (status === 200) return { kind: 'accepted' }
  if (status === 410) return { kind: 'gone' }
  if (status === 429 || isServerError(status)) return RETRY
  if (status === 400 && reason === 'BadDeviceToken') return { kind: 'permanent', reason: 'apns_bad_device_token' }
  if (status === 400 && reason === 'DeviceTokenNotForTopic') return { kind: 'permanent', reason: 'apns_token_not_for_topic' }
  if (status === 403 && (reason === 'ExpiredProviderToken' || reason === 'InvalidProviderToken')) return INVALID_PROVIDER
  return REJECTED
}

function onAbort(signal: AbortSignal): typeof RETRY | typeof CANCELLED {
  return signal.reason === DEADLINE ? RETRY : CANCELLED
}

/** Owns multiplexed Apple provider sessions and a credential-bound, in-memory bearer token. */
export class ApnsSender {
  readonly #connect: NonNullable<ApnsSenderDependencies['connect']>
  readonly #now: () => number
  readonly #timeout: number
  readonly #sessions = new Map<string, Session>()
  readonly #owned = new Set<Session>()
  readonly #active = new Set<AbortController>()
  #configStamp: string | undefined
  #epoch = 0
  #jwt: Jwt | undefined
  #closing?: Promise<void>

  constructor(deps: ApnsSenderDependencies = {}) {
    this.#connect = deps.connect ?? (authority => connect(authority))
    this.#now = deps.now ?? Date.now
    this.#timeout = deps.attemptTimeoutMs ?? ATTEMPT_TIMEOUT_MS
  }

  invalidateJwt(): void {
    this.#epoch++
    this.#jwt = undefined
    // APNs binds an authenticated connection to its team/topic scope. Retire
    // both authorities for this config, but drain already-issued streams.
    for (const session of this.#sessions.values()) this.#discard(session, false)
  }

  async close(): Promise<void> {
    if (!this.#closing) {
      const owned = [...this.#owned]
      this.#closing = Promise.all(owned.map(session => session.closed)).then(() => undefined)
      this.invalidateJwt()
      this.#configStamp = undefined
      for (const controller of this.#active) controller.abort()
      for (const session of owned) this.#discard(session, true)
    }
    return this.#closing
  }

  async send(input: SendInput): Promise<ApnsSendResult> {
    if (this.#closing || input.signal?.aborted) return CANCELLED
    const controller = new AbortController()
    const { signal } = controller
    const expires = performance.now() + this.#timeout
    const timer = setTimeout(() => controller.abort(DEADLINE), this.#timeout)
    const checkDeadline = () => { if (performance.now() >= expires) controller.abort(DEADLINE) }
    const externalAbort = () => controller.abort()
    this.#active.add(controller)
    input.signal?.addEventListener('abort', externalAbort, { once: true })
    let finishAbort!: () => void
    const aborted = new Promise<ApnsSendResult>(resolve => {
      finishAbort = () => resolve(onAbort(signal))
      signal.addEventListener('abort', finishAbort, { once: true })
    })
    // A failed or cancelled stream with observed 5xx headers still has a retry floor.
    let observedServerError = false
    const onServerError = () => { observedServerError = true }
    try {
      const result = await Promise.race([aborted, this.#send(input, signal, checkDeadline, onServerError)])
        .catch(() => RETRY)
      return observedServerError && (result.kind === 'retry' || result.kind === 'cancelled')
        ? { ...result, retryAfterMs: APNS_SERVER_ERROR_RETRY_MS }
        : result
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', finishAbort)
      input.signal?.removeEventListener('abort', externalAbort)
      this.#active.delete(controller)
    }
  }

  async #send(input: SendInput, signal: AbortSignal, checkDeadline: () => void, onServerError: () => void): Promise<ApnsSendResult> {
    const { environment, deviceToken, category, navigate, recipient, sourceId, expiresAt, locale, custom } = input
    if ((environment !== 'sandbox' && environment !== 'production') || !/^[0-9a-f]{64,128}$/u.test(deviceToken)
      || !Number.isSafeInteger(expiresAt) || expiresAt <= 0 || (category === 'test' && navigate !== '/')
      || (recipient !== undefined && !isPushInstallationId(recipient))) return REJECTED
    const normalizedRecipient = recipient?.toLowerCase()
    const config = { ...input.config }
    const host = HOST[environment]
    let payload: string
    let headers: OutgoingHttpHeaders
    try {
      validatePushNavigate(navigate, category)
      const alert = buildPushNotificationCopy(category, locale, custom)
      payload = JSON.stringify({
        aps: { alert, sound: 'default', 'thread-id': category },
        navigate,
        ...(normalizedRecipient !== undefined ? { recipient: normalizedRecipient } : {}),
      })
      if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) return REJECTED
      headers = {
        ':method': 'POST', ':path': `/3/device/${deviceToken}`, ':authority': host, ':scheme': 'https',
        'apns-topic': config.bundleId, 'apns-push-type': 'alert', 'apns-priority': '10',
        'apns-expiration': String(Math.floor(expiresAt / 1000)), 'apns-collapse-id': collapseId(sourceId),
        [sensitiveHeaders]: ['authorization', ':path'],
      }
    } catch { return REJECTED }

    const configStamp = createHash('sha256').update(JSON.stringify([config.teamId, config.keyId, config.bundleId, config.p8PrivateKey])).digest('hex')
    if (this.#configStamp !== configStamp) {
      this.invalidateJwt()
      this.#configStamp = configStamp
    }
    const epoch = this.#epoch
    for (let attempt = 0; attempt < 2; attempt++) {
      checkDeadline()
      if (signal.aborted) return onAbort(signal)
      if (this.#epoch !== epoch) return CANCELLED
      try { if (await input.beforeRequest(signal) !== true) return CANCELLED } catch { return CANCELLED }
      checkDeadline()
      if (signal.aborted) return onAbort(signal)
      if (this.#epoch !== epoch) return CANCELLED
      let jwt: Jwt
      try { jwt = this.#token(config) } catch { return INVALID_PROVIDER }
      checkDeadline()
      if (signal.aborted) return onAbort(signal)
      const response = await this.#request(host, { ...headers, authorization: `bearer ${jwt.value}` }, payload, signal, onServerError, input.onRequestStarted)
      checkDeadline()
      if (signal.aborted) return onAbort(signal)
      if ('kind' in response) return response
      if (response.status === 403 && (response.reason === 'ExpiredProviderToken' || response.reason === 'InvalidProviderToken')) {
        if (this.#jwt === jwt) this.#jwt = undefined
        if (response.reason === 'ExpiredProviderToken' && attempt === 0) continue
      }
      return mapResponse(response)
    }
    return INVALID_PROVIDER
  }

  #token(config: ApnsConfig): Jwt {
    const now = this.#now()
    const cached = this.#jwt
    if (cached && now >= cached.createdAt && now - cached.createdAt < JWT_TTL_MS) return cached
    const data = `${encodeJson({ alg: 'ES256', kid: config.keyId })}.${encodeJson({ iss: config.teamId, iat: Math.floor(now / 1000) })}`
    const signature = sign('sha256', Buffer.from(data), { key: config.p8PrivateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')
    return this.#jwt = { value: `${data}.${signature}`, createdAt: now }
  }

  #session(host: string): Session {
    const cached = this.#sessions.get(host)
    if (cached && !cached.client.closed && !cached.client.destroyed) return cached
    const client = this.#connect(`https://${host}`)
    let markClosed!: () => void
    const closed = new Promise<void>(resolve => { markClosed = resolve })
    const session: Session = { host, client, closed, streams: new Map() }
    // Observe errors for the whole lifetime, including after an attempt abandons a stream.
    client.on('error', () => this.#discard(session, true))
    client.on('goaway', (_code, lastId) => {
      this.#discard(session, false)
      // GOAWAY permits earlier streams to finish but rejects IDs the server never processed.
      for (const [stream, retry] of session.streams) if (stream.id === undefined || stream.id > lastId) retry()
    })
    client.once('close', () => {
      this.#evict(session)
      this.#owned.delete(session)
      for (const retry of session.streams.values()) retry()
      markClosed()
    })
    this.#owned.add(session)
    this.#sessions.set(host, session)
    return session
  }

  #evict(session: Session): void {
    if (this.#sessions.get(session.host) === session) this.#sessions.delete(session.host)
  }

  #discard(session: Session, fatal: boolean): void {
    this.#evict(session)
    if (fatal) session.client.destroy()
    else session.client.close()
  }

  async #request(host: string, headers: OutgoingHttpHeaders, payload: string, signal: AbortSignal, onServerError: () => void, onRequestStarted?: () => void): Promise<RequestOutcome> {
    let session: Session | undefined
    let stream: ClientHttp2Stream
    try {
      session = this.#session(host)
      // A thrown request or later abort does not establish that no stream was issued.
      onRequestStarted?.()
      stream = session.client.request(headers)
    } catch {
      if (session) this.#discard(session, !session.client.closed)
      return RETRY
    }
    const owner = session
    return new Promise<RequestOutcome>(resolve => {
      let settled = false
      let status: number | undefined
      let bytes = 0
      const chunks: Buffer[] = []
      const finish = (result: RequestOutcome): boolean => {
        if (settled) return false
        settled = true
        owner.streams.delete(stream)
        signal.removeEventListener('abort', cancel)
        resolve(result)
        return true
      }
      const failed = () => {
        if (!finish(RETRY)) return
        this.#discard(owner, stream.rstCode !== constants.NGHTTP2_REFUSED_STREAM && !owner.client.closed)
      }
      const retry = () => { if (finish(RETRY)) stream.close(constants.NGHTTP2_CANCEL) }
      const cancel = () => {
        if (!finish(onAbort(signal))) return
        this.#discard(owner, false)
        stream.close(constants.NGHTTP2_CANCEL)
      }
      stream.on('error', failed)
      stream.once('close', failed)
      stream.once('aborted', failed)
      stream.once('response', response => {
        if (settled || signal.aborted) return
        status = response[':status']
        if (isServerError(status)) onServerError()
      })
      stream.on('data', (chunk: Buffer) => {
        if (settled) return
        bytes += chunk.length
        if (bytes > MAX_RESPONSE_BYTES) {
          if (finish(status === undefined ? RETRY : { status })) stream.close(constants.NGHTTP2_CANCEL)
        } else if (status === 400 || status === 403) chunks.push(chunk)
      })
      stream.once('end', () => {
        if (status === undefined || stream.rstCode !== constants.NGHTTP2_NO_ERROR) failed()
        else finish(providerResponse(status, chunks))
      })
      owner.streams.set(stream, retry)
      if (signal.aborted) cancel()
      else {
        signal.addEventListener('abort', cancel, { once: true })
        try { stream.end(payload) } catch { failed() }
      }
    })
  }
}
