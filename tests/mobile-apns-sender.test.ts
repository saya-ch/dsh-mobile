import { generateKeyPairSync, verify } from 'node:crypto'
import { once } from 'node:events'
import { connect, constants, createServer, type ClientHttp2Session, type ClientHttp2Stream, type IncomingHttpHeaders, type ServerHttp2Session, type ServerHttp2Stream } from 'node:http2'
import { afterEach, describe, expect, it } from 'vitest'
import type { ApnsConfig } from '../src/mobile-push/apns-config.js'
import { ApnsSender, type ApnsSendResult, type ApnsSenderDependencies } from '../src/mobile-push/apns-sender.js'
import { MAX_PAYLOAD_BYTES } from '../src/mobile-push/contracts.js'

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const config: ApnsConfig = {
  version: 1, teamId: 'TEAMABC123', keyId: 'KEYABCD123', bundleId: 'io.example.app', environment: 'auto',
  p8PrivateKey: String(privateKey.export({ type: 'pkcs8', format: 'pem' })),
}
const deviceToken = 'a1'.repeat(32)
const input = {
  config, environment: 'sandbox', deviceToken, category: 'response', locale: 'en', navigate: '/?mobile-push=opaque-123',
  sourceId: 'answer:😺/' + 'x'.repeat(100), expiresAt: 1_800_000_060_321, beforeRequest: async () => true,
} as const
const closeFixture: Array<() => Promise<void>> = []

afterEach(async () => { await Promise.all(closeFixture.splice(0).map(close => close())) })

async function fixture(deps: Omit<ApnsSenderDependencies, 'connect'> = {}) {
  const server = createServer()
  const connections: Array<{ authority: string; session: ClientHttp2Session }> = []
  const sessions = new Set<ServerHttp2Session>()
  const requests: Array<{ headers: IncomingHttpHeaders; body: string; stream: ServerHttp2Stream }> = []
  const state = { respond: (_stream: ServerHttp2Stream, _index: number) => {} }
  state.respond = stream => reply(stream, 200)
  server.on('session', session => {
    sessions.add(session)
    session.on('error', () => {})
    session.once('close', () => sessions.delete(session))
  })
  server.on('stream', (http2Stream, headers) => {
    // Node types the shared stream event as Http2Stream even on a server.
    const stream = http2Stream as ServerHttp2Stream
    stream.on('error', () => {})
    stream.setEncoding('utf8')
    let body = ''
    stream.on('data', chunk => { body += chunk })
    stream.on('end', () => {
      requests.push({ headers, body, stream })
      state.respond(stream, requests.length - 1)
    })
  })
  let sender: ApnsSender | undefined
  closeFixture.push(async () => {
    await sender?.close()
    for (const session of sessions) session.destroy()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('fixture did not allocate a TCP port')
  sender = new ApnsSender({ ...deps, connect: authority => {
    const session = connect(`http://127.0.0.1:${address.port}`)
    connections.push({ authority, session })
    return session
  } })
  return { requests, connections, state, sender }
}

function reply(stream: ServerHttp2Stream, status: number, body?: string) {
  stream.respond({ ':status': status })
  stream.end(body)
}

function latch() {
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  return { ready, release }
}

describe('APNs HTTP/2 sender over an owned loopback transport', () => {
  it('pins Apple authorities and sends the exact alert, custom alert, and root-only test JSON', async () => {
    const { sender, requests, connections } = await fixture()
    expect(await sender.send(input)).toEqual({ kind: 'accepted' })
    expect(await sender.send({ ...input, environment: 'production', custom: { title: 'Custom title', body: 'Custom body' } })).toEqual({ kind: 'accepted' })
    expect(await sender.send({ ...input, category: 'test', navigate: '/' })).toEqual({ kind: 'accepted' })
    expect(connections.map(row => row.authority)).toEqual(['https://api.sandbox.push.apple.com', 'https://api.push.apple.com'])
    expect(requests[0]!.headers).toMatchObject({
      ':method': 'POST', ':authority': 'api.sandbox.push.apple.com', ':scheme': 'https', ':path': `/3/device/${deviceToken}`,
      'apns-topic': 'io.example.app', 'apns-push-type': 'alert', 'apns-priority': '10', 'apns-expiration': '1800000060',
    })
    expect(requests[1]!.headers[':authority']).toBe('api.push.apple.com')
    expect(requests.map(request => JSON.parse(request.body))).toEqual([
      { aps: { alert: { title: 'Response ready', body: 'A response is ready to view.' }, sound: 'default', 'thread-id': 'response' }, navigate: '/?mobile-push=opaque-123' },
      { aps: { alert: { title: 'Custom title', body: 'Custom body' }, sound: 'default', 'thread-id': 'response' }, navigate: '/?mobile-push=opaque-123' },
      { aps: { alert: { title: 'Test notification', body: 'Your notification settings are working.' }, sound: 'default', 'thread-id': 'test' }, navigate: '/' },
    ])
    for (const invalid of [
      { ...input, navigate: 'https://example.invalid/' }, { ...input, deviceToken: '../device' },
      { ...input, category: 'test' as const }, { ...input, custom: { title: 'x', body: 'x'.repeat(201) } },
    ]) await expect(sender.send(invalid)).resolves.toEqual({ kind: 'permanent', reason: 'apns_delivery_rejected' })
    expect(requests).toHaveLength(3)
  })

  it('derives stable collapse IDs from the full, unsanitized source ID', async () => {
    const { sender, requests } = await fixture()
    const sharedPrefix = `source:${'x'.repeat(43)}`
    const sourceIds = [`${sharedPrefix}😺`, `${sharedPrefix}😺`, `${sharedPrefix}😸`, input.sourceId, `${input.sourceId}y`]
    for (const [index, sourceId] of sourceIds.entries()) {
      expect(await sender.send({ ...input, sourceId, environment: index === 1 ? 'production' : 'sandbox' })).toEqual({ kind: 'accepted' })
    }
    const collapseIds = requests.map(({ headers }) => headers['apns-collapse-id'])
    expect(collapseIds[0]).toBe(collapseIds[1])
    expect(new Set(collapseIds).size).toBe(4)
    for (const collapseId of collapseIds) {
      expect(collapseId).toMatch(/^[A-Za-z0-9._:-]+$/u)
      expect(Buffer.byteLength(String(collapseId), 'utf8')).toBeLessThanOrEqual(64)
    }
  })

  it.each([
    { kind: 'session', sourceId: 'request:session-private:question:source-key', rawIdentifier: 'session-private' },
    { kind: 'agent', sourceId: `response:agent-private:${'x'.repeat(80)}`, rawIdentifier: 'agent-private' },
  ])('omits the raw source key and $kind ID from the collapse ID', async ({ sourceId, rawIdentifier }) => {
    const { sender, requests } = await fixture()
    expect(await sender.send({ ...input, sourceId })).toEqual({ kind: 'accepted' })
    const collapseId = requests[0]!.headers['apns-collapse-id']
    expect(collapseId).not.toContain(rawIdentifier)
    expect(collapseId).not.toContain(sourceId)
  })

  it('emits normalized lowercase UUID recipient outside aps.alert for normal, custom, and root-only test payloads', async () => {
    const { sender, requests } = await fixture()
    const upperAlertId = 'A1B2C3D4-E5F6-4789-ABCD-EF0123456789'
    const lowerCustomId = '11111111-2222-4333-8444-555555555555'
    const upperTestId = 'F0E1D2C3-B4A5-4678-9ABC-DEF012345678'

    expect(await sender.send({ ...input, recipient: upperAlertId })).toEqual({ kind: 'accepted' })
    expect(await sender.send({
      ...input,
      category: 'question',
      custom: { title: 'Custom title', body: 'Custom body' },
      recipient: lowerCustomId,
    })).toEqual({ kind: 'accepted' })
    expect(await sender.send({ ...input, category: 'test', navigate: '/', recipient: upperTestId })).toEqual({ kind: 'accepted' })
    // Explicit optional path (non-HTTP non-UUID sidecar/fixture or legacy caller): omitting recipient emits no recipient field.
    expect(await sender.send(input)).toEqual({ kind: 'accepted' })
    // Worst-case valid multibyte alert + 256-char opaque reference + recipient remains within MAX_PAYLOAD_BYTES.
    expect(await sender.send({
      ...input,
      navigate: `/?mobile-push=${'a'.repeat(256)}`,
      custom: { title: '中'.repeat(80), body: '中'.repeat(200) },
      recipient: upperAlertId,
    })).toEqual({ kind: 'accepted' })

    expect(requests).toHaveLength(5)
    const parsed = requests.map(request => JSON.parse(request.body) as Record<string, unknown>)
    expect(parsed.slice(0, 4)).toEqual([
      {
        aps: { alert: { title: 'Response ready', body: 'A response is ready to view.' }, sound: 'default', 'thread-id': 'response' },
        navigate: '/?mobile-push=opaque-123',
        recipient: upperAlertId.toLowerCase(),
      },
      {
        aps: { alert: { title: 'Custom title', body: 'Custom body' }, sound: 'default', 'thread-id': 'question' },
        navigate: '/?mobile-push=opaque-123',
        recipient: lowerCustomId,
      },
      {
        aps: { alert: { title: 'Test notification', body: 'Your notification settings are working.' }, sound: 'default', 'thread-id': 'test' },
        navigate: '/',
        recipient: upperTestId.toLowerCase(),
      },
      {
        aps: { alert: { title: 'Response ready', body: 'A response is ready to view.' }, sound: 'default', 'thread-id': 'response' },
        navigate: '/?mobile-push=opaque-123',
      },
    ])
    for (const [index, body] of parsed.slice(0, 3).entries()) {
      expect(Object.keys(body).sort()).toEqual(['aps', 'navigate', 'recipient'])
      const aps = body.aps as Record<string, unknown>
      expect(Object.keys(aps).sort()).toEqual(['alert', 'sound', 'thread-id'])
      expect(Object.keys(aps.alert as Record<string, unknown>).sort()).toEqual(['body', 'title'])
      for (const secret of [deviceToken, config.teamId, config.keyId, config.bundleId, input.sourceId]) {
        expect(requests[index]!.body).not.toContain(secret)
      }
    }
    expect(Object.keys(parsed[3]!).sort()).toEqual(['aps', 'navigate'])
    expect(Buffer.byteLength(requests[4]!.body, 'utf8')).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES)
    expect(parsed[4]!.recipient).toBe(upperAlertId.toLowerCase())
  })

  it('rejects malformed or non-UUID recipient before beforeRequest without loosening payload validation', async () => {
    const { sender, requests, connections } = await fixture()
    let beforeRequestCalls = 0
    const trackedBeforeRequest = async () => { beforeRequestCalls += 1; return true }
    const validRecipient = '11111111-1111-4111-8111-111111111111'

    for (const badRecipient of [
      '', 'apns-install-1', '00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff',
      '11111111-1111-0111-8111-111111111111', '11111111-1111-9111-8111-111111111111',
      '11111111-1111-4111-0111-111111111111', '11111111-1111-4111-c111-111111111111',
      ` ${validRecipient} `, `${validRecipient}\n`, 'https://mobile.example.test/',
      null as unknown as string, 12345 as unknown as string,
    ]) {
      await expect(sender.send({ ...input, recipient: badRecipient, beforeRequest: trackedBeforeRequest }), `recipient ${String(badRecipient)}`)
        .resolves.toEqual({ kind: 'permanent', reason: 'apns_delivery_rejected' })
    }
    for (const invalidWithValidRecipient of [
      { ...input, category: 'test' as const, navigate: '/?mobile-push=opaque-123', recipient: validRecipient, beforeRequest: trackedBeforeRequest },
      { ...input, navigate: `/?mobile-push=${'a'.repeat(257)}`, recipient: validRecipient, beforeRequest: trackedBeforeRequest },
      { ...input, custom: { title: 'x'.repeat(81), body: 'ok' }, recipient: validRecipient, beforeRequest: trackedBeforeRequest },
      { ...input, custom: { title: 'ok', body: 'x'.repeat(201) }, recipient: validRecipient, beforeRequest: trackedBeforeRequest },
    ]) {
      await expect(sender.send(invalidWithValidRecipient)).resolves.toEqual({ kind: 'permanent', reason: 'apns_delivery_rejected' })
    }
    expect(beforeRequestCalls).toBe(0)
    expect(requests).toHaveLength(0)
    expect(connections).toHaveLength(0)
  })

  it('signs ES256 in IEEE-P1363 and expires JWTs at fifty minutes or on invalidation', async () => {
    const initial = 1_800_000_000_500
    let now = initial
    const { sender, requests, connections } = await fixture({ now: () => now })
    const token = (i: number) => String(requests[i]!.headers.authorization).replace(/^bearer /iu, '')
    await sender.send(input)
    const [header, claims, signature] = token(0).split('.') as [string, string, string]
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ alg: 'ES256', kid: 'KEYABCD123' })
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toEqual({ iss: 'TEAMABC123', iat: 1_800_000_000 })
    expect(Buffer.from(signature, 'base64url')).toHaveLength(64)
    expect(verify('sha256', Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'))).toBe(true)
    now = initial + 49 * 60_000
    await sender.send(input)
    expect(token(1)).toBe(token(0))
    now = initial + 50 * 60_000
    await sender.send(input)
    expect(token(2)).not.toBe(token(0))
    expect(connections).toHaveLength(1)
    sender.invalidateJwt()
    await sender.send(input)
    expect(token(3)).not.toBe(token(2))
    const rotated = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    await sender.send({ ...input, config: { ...config, p8PrivateKey: String(rotated.privateKey.export({ type: 'pkcs8', format: 'pem' })) } })
    const [rotatedHeader, rotatedClaims, rotatedSignature] = token(4).split('.') as [string, string, string]
    expect(verify('sha256', Buffer.from(`${rotatedHeader}.${rotatedClaims}`), { key: rotated.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(rotatedSignature, 'base64url'))).toBe(true)
  })

  it.each([
    ['a team change', { teamId: 'TEAMXYZ123' }],
    ['a key change', { keyId: 'KEYXYZ1234' }],
    ['a topic-only change', { bundleId: 'io.example.other' }],
    ['explicit invalidation', undefined],
  ] as const)('opens a fresh connection after %s', async (_name, patch) => {
    const { sender, connections } = await fixture()
    expect(await sender.send(input)).toEqual({ kind: 'accepted' })
    const old = connections[0]!.session
    if (!patch) sender.invalidateJwt()
    const next = { ...input, config: { ...config, ...patch } }
    expect(await sender.send(next)).toEqual({ kind: 'accepted' })
    expect(connections).toHaveLength(2)
    expect(old.closed).toBe(true)
    expect(connections[1]!.session === old).toBe(false)
    expect(await sender.send(next)).toEqual({ kind: 'accepted' })
    expect(connections).toHaveLength(2)
  })

  it('maps provider statuses to safe results without reflecting provider content', async () => {
    const { sender, state, requests } = await fixture()
    const reject = { kind: 'permanent', reason: 'apns_delivery_rejected' } as const
    const cases: Array<[number, string, ApnsSendResult]> = [
      [200, '', { kind: 'accepted' }], [410, '{"reason":"Unregistered"}', { kind: 'gone' }],
      [400, '{"reason":"BadDeviceToken"}', { kind: 'permanent', reason: 'apns_bad_device_token' }],
      [400, '{"reason":"DeviceTokenNotForTopic"}', { kind: 'permanent', reason: 'apns_token_not_for_topic' }],
      [400, '{"reason":"private-provider-detail"}', reject], [400, 'malformed', reject],
      [403, '{"reason":"InvalidProviderToken"}', { kind: 'permanent', reason: 'apns_provider_token_invalid' }],
      [403, '{"reason":"TopicDisallowed"}', reject], [404, 'not found', reject], [413, '{"reason":"PayloadTooLarge"}', reject],
      [429, '{"reason":"TooManyRequests"}', { kind: 'retry' }],
      [400, 'x'.repeat(80_000), reject],
    ]
    for (const [status, body, outcome] of cases) {
      const prior = requests.length
      state.respond = stream => reply(stream, status, body)
      expect(await sender.send(input), `status ${status}`).toEqual(outcome)
      expect(requests).toHaveLength(prior + 1)
    }
  })

  it.each([
    [500, '{"reason":"InternalServerError"}'],
    [503, '{"reason":"ServiceUnavailable"}'],
    [502, 'Bad Gateway'],
  ] as const)('returns a 15-minute retry floor for HTTP %i without retrying in the sender', async (status, body) => {
    const { sender, state, requests } = await fixture()
    state.respond = stream => reply(stream, status, body)

    expect(await sender.send(input)).toEqual({ kind: 'retry', retryAfterMs: 900_000 })
    expect(requests).toHaveLength(1)
  })

  it.each([
    [503, 'stream reset', { kind: 'retry', retryAfterMs: 900_000 }],
    [503, 'stream error', { kind: 'retry', retryAfterMs: 900_000 }],
    [500, 'session error', { kind: 'retry', retryAfterMs: 900_000 }],
    [503, 'deadline', { kind: 'retry', retryAfterMs: 900_000 }],
    [502, 'oversize', { kind: 'retry', retryAfterMs: 900_000 }],
    [503, 'caller cancellation', { kind: 'cancelled', retryAfterMs: 900_000 }],
    [429, 'caller cancellation', { kind: 'cancelled' }],
    [200, 'stream error', { kind: 'retry' }],
    [410, 'stream error', { kind: 'retry' }],
  ] as const)('handles partial HTTP %i after %s without inventing a completed response', async (status, interruption, expected) => {
    const { sender, state, requests, connections } = await fixture(interruption === 'deadline' ? { attemptTimeoutMs: 250 } : {})
    expect(await sender.send(input)).toEqual({ kind: 'accepted' })

    // Use the real request and wait for evidence that the client actually received the headers.
    const { session } = connections[0]!
    const request = session.request
    let clientStream: ClientHttp2Stream | undefined
    let observeHeaders!: (status: number | undefined) => void
    const headersReceived = new Promise<number | undefined>(resolve => { observeHeaders = resolve })
    session.request = (...args) => {
      const stream = clientStream = request.apply(session, args)
      stream.once('response', headers => observeHeaders(headers[':status']))
      return stream
    }
    const stop = new AbortController()
    state.respond = stream => {
      stream.respond({ ':status': status })
      stream.write('{"reason":')
    }
    const pending = sender.send({ ...input, signal: stop.signal })
    try {
      expect(await Promise.race([headersReceived, pending])).toBe(status)
      const { stream } = requests[1]!
      if (interruption === 'stream reset') stream.close(constants.NGHTTP2_INTERNAL_ERROR)
      else if (interruption === 'stream error') clientStream!.destroy(new Error('fixture HTTP/2 stream failure'))
      else if (interruption === 'session error') stream.session!.destroy(new Error('fixture HTTP/2 session failure'), constants.NGHTTP2_INTERNAL_ERROR)
      else if (interruption === 'oversize') stream.write('x'.repeat(80_000))
      else if (interruption === 'caller cancellation') stop.abort()

      expect(await pending).toEqual(expected)
      expect(requests).toHaveLength(2)
    } finally {
      session.request = request
      stop.abort()
      await pending
    }
  })

  it('checks admission before one provider-expiry retry and respects denial', async () => {
    const { sender, state, requests, connections } = await fixture()
    state.respond = (stream, index) => index === 1 ? reply(stream, 200) : reply(stream, 403, '{"reason":"ExpiredProviderToken"}')
    let checked = 0
    const startedAtCheck: number[] = []
    const tracked = { ...input, onRequestStarted: () => { startedAtCheck.push(checked) } }
    expect(await sender.send({ ...tracked, beforeRequest: async () => { checked++; return true } })).toEqual({ kind: 'accepted' })
    expect(checked).toBe(2)
    expect(startedAtCheck).toEqual([1, 2])
    expect(requests[1]!.headers.authorization).not.toBe(requests[0]!.headers.authorization)
    expect(connections).toHaveLength(1)
    checked = 0
    expect(await sender.send({ ...tracked, beforeRequest: async () => ++checked === 1 })).toEqual({ kind: 'cancelled' })
    expect(checked).toBe(2)
    expect(requests).toHaveLength(3)
    expect(await sender.send({ ...tracked, beforeRequest: async () => { throw new Error('internal guard detail') } })).toEqual({ kind: 'cancelled' })
    expect(requests).toHaveLength(3)
    expect(startedAtCheck).toEqual([1, 2, 1])
    expect(await sender.send(input)).toEqual({ kind: 'permanent', reason: 'apns_provider_token_invalid' })
    expect(requests).toHaveLength(5)
  })

  it('marks the transport attempt even if the HTTP/2 request call throws', async () => {
    const { sender, requests, connections } = await fixture()
    expect(await sender.send(input)).toEqual({ kind: 'accepted' })
    const { session } = connections[0]!
    const request = session.request
    const events: string[] = []
    session.request = () => {
      events.push('request')
      throw new Error('fixture request error')
    }
    try {
      expect(await sender.send({ ...input, onRequestStarted: () => { events.push('attempt') } })).toEqual({ kind: 'retry' })
      expect(events).toEqual(['attempt', 'request'])
      expect(requests).toHaveLength(1)
    } finally { session.request = request }
  })

  it('fences retries during invalidation and keeps a newer JWT when an old response arrives', async () => {
    const { sender, state, requests, connections } = await fixture()
    const held = latch()
    state.respond = (stream, index) => { if (index === 0) held.release(); else reply(stream, 200) }
    const old = sender.send(input)
    await held.ready
    const rotated = { ...input, config: { ...config, keyId: 'KEYXYZ1234' } }
    expect(await sender.send(rotated)).toEqual({ kind: 'accepted' })
    expect(connections).toHaveLength(2)
    const oldSession = connections[0]!.session
    expect(oldSession.closed).toBe(true)
    expect(oldSession.destroyed).toBe(false)
    const oldClosed = once(oldSession, 'close')
    reply(requests[0]!.stream, 403, '{"reason":"InvalidProviderToken"}')
    expect(await old).toEqual({ kind: 'permanent', reason: 'apns_provider_token_invalid' })
    await oldClosed
    expect(await sender.send(rotated)).toEqual({ kind: 'accepted' })
    expect(connections).toHaveLength(2)
    expect(requests[2]!.headers.authorization).toBe(requests[1]!.headers.authorization)

    const checkingRetry = latch()
    const completeCheck = latch()
    let checks = 0
    state.respond = stream => reply(stream, 403, '{"reason":"ExpiredProviderToken"}')
    const inRetry = sender.send({ ...rotated, beforeRequest: async () => {
      if (++checks === 2) { checkingRetry.release(); await completeCheck.ready }
      return true
    } })
    await checkingRetry.ready
    sender.invalidateJwt()
    completeCheck.release()
    expect(await inRetry).toEqual({ kind: 'cancelled' })
    expect(requests).toHaveLength(4)
  })

  it.each(['GOAWAY', 'REFUSED_STREAM'] as const)('drains on %s without killing a healthy sibling; the next send reconnects', async disruption => {
    const { sender, state, requests, connections } = await fixture()
    const held = latch()
    const goaway = latch()
    state.respond = (stream, index) => {
      if (index === 0) { held.release(); return }
      if (index === 1) {
        if (disruption === 'GOAWAY') stream.session!.goaway(constants.NGHTTP2_NO_ERROR, requests[0]!.stream.id)
        else stream.close(constants.NGHTTP2_REFUSED_STREAM)
        return
      }
      reply(stream, 200)
    }
    const sibling = sender.send(input)
    await held.ready
    connections[0]!.session.once('goaway', goaway.release)
    const disrupted = sender.send(input)
    if (disruption === 'GOAWAY') await goaway.ready
    expect(await disrupted).toEqual({ kind: 'retry' })
    expect(await sender.send(input)).toEqual({ kind: 'accepted' })
    expect(connections).toHaveLength(2)
    const oldClosed = once(connections[0]!.session, 'close')
    reply(requests[0]!.stream, 200)
    expect(await sibling).toEqual({ kind: 'accepted' })
    await oldClosed
    expect(await sender.send(input)).toEqual({ kind: 'accepted' })
    expect(connections).toHaveLength(2)
    await sender.close()
    expect(connections.every(row => row.session.destroyed)).toBe(true)
  })

  it('distinguishes expired budget from external cancellation and destroys reset or still-open sessions', async () => {
    const { sender, state, connections, requests } = await fixture({ attemptTimeoutMs: 250 })
    const stalled = latch()
    let deadlineSignal: AbortSignal | undefined
    state.respond = (stream, index) => {
      if (index === 0) stalled.release()
      if (index === 1) reply(stream, 403, '{"reason":"ExpiredProviderToken"}')
      if (index === 2) stream.session!.destroy()
    }
    const stop = new AbortController()
    const pending = sender.send({ ...input, signal: stop.signal })
    await stalled.ready
    stop.abort()
    expect(await pending).toEqual({ kind: 'cancelled' })
    expect(connections[0]!.session.closed).toBe(true)
    let checks = 0
    expect(await sender.send({ ...input, beforeRequest: async signal => {
      if (++checks === 1) return true
      deadlineSignal = signal
      return new Promise<boolean>(() => {})
    } })).toEqual({ kind: 'retry' })
    expect(deadlineSignal?.aborted).toBe(true)
    expect(requests).toHaveLength(2)
    expect(connections).toHaveLength(2)
    expect(await sender.send(input)).toEqual({ kind: 'retry' })
    const active = latch()
    state.respond = () => active.release()
    const activeSend = sender.send(input)
    await active.ready
    expect(connections).toHaveLength(3)
    await sender.close()
    expect(await activeSend).toEqual({ kind: 'cancelled' })
    expect(connections.every(row => row.session.destroyed)).toBe(true)
    expect(await sender.send(input)).toEqual({ kind: 'cancelled' })
  })
})
