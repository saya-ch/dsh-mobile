import { generateKeyPairSync, verify } from 'node:crypto'
import { once } from 'node:events'
import { connect, constants, createServer, type ClientHttp2Session, type IncomingHttpHeaders, type ServerHttp2Session, type ServerHttp2Stream } from 'node:http2'
import { afterEach, describe, expect, it } from 'vitest'
import type { ApnsConfig } from '../src/mobile-push/apns-config.js'
import { ApnsSender, type ApnsSendResult, type ApnsSenderDependencies } from '../src/mobile-push/apns-sender.js'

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
    const collapse = String(requests[0]!.headers['apns-collapse-id'])
    expect(collapse).toMatch(/^[A-Za-z0-9._:-]{1,64}$/u)
    expect(requests[1]!.headers['apns-collapse-id']).toBe(collapse)
    await sender.send({ ...input, sourceId: `${input.sourceId}y` })
    expect(requests[3]!.headers['apns-collapse-id']).not.toBe(collapse)
    expect(requests.slice(0, 3).map(request => JSON.parse(request.body))).toEqual([
      { aps: { alert: { title: 'Response ready', body: 'A response is ready to view.' }, sound: 'default', 'thread-id': 'response' }, navigate: '/?mobile-push=opaque-123' },
      { aps: { alert: { title: 'Custom title', body: 'Custom body' }, sound: 'default', 'thread-id': 'response' }, navigate: '/?mobile-push=opaque-123' },
      { aps: { alert: { title: 'Test notification', body: 'Your notification settings are working.' }, sound: 'default', 'thread-id': 'test' }, navigate: '/' },
    ])
    for (const invalid of [
      { ...input, navigate: 'https://example.invalid/' }, { ...input, deviceToken: '../device' },
      { ...input, category: 'test' as const }, { ...input, custom: { title: 'x', body: 'x'.repeat(201) } },
    ]) await expect(sender.send(invalid)).resolves.toEqual({ kind: 'permanent', reason: 'apns_delivery_rejected' })
    expect(requests).toHaveLength(4)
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
      [429, '', { kind: 'retry' }], [500, '', { kind: 'retry' }], [503, '', { kind: 'retry' }],
      [400, 'x'.repeat(80_000), reject],
    ]
    for (const [status, body, outcome] of cases) {
      const prior = requests.length
      state.respond = stream => reply(stream, status, body)
      expect(await sender.send(input), `status ${status}`).toEqual(outcome)
      expect(requests).toHaveLength(prior + 1)
    }
  })

  it('checks admission before one provider-expiry retry and respects denial', async () => {
    const { sender, state, requests, connections } = await fixture()
    state.respond = (stream, index) => index === 1 ? reply(stream, 200) : reply(stream, 403, '{"reason":"ExpiredProviderToken"}')
    let checked = 0
    expect(await sender.send({ ...input, beforeRequest: async () => { checked++; return true } })).toEqual({ kind: 'accepted' })
    expect(checked).toBe(2)
    expect(requests[1]!.headers.authorization).not.toBe(requests[0]!.headers.authorization)
    expect(connections).toHaveLength(1)
    checked = 0
    expect(await sender.send({ ...input, beforeRequest: async () => ++checked === 1 })).toEqual({ kind: 'cancelled' })
    expect(checked).toBe(2)
    expect(requests).toHaveLength(3)
    expect(await sender.send({ ...input, beforeRequest: async () => { throw new Error('internal guard detail') } })).toEqual({ kind: 'cancelled' })
    expect(requests).toHaveLength(3)
    expect(await sender.send(input)).toEqual({ kind: 'permanent', reason: 'apns_provider_token_invalid' })
    expect(requests).toHaveLength(5)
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
