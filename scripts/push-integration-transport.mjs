/**
 * Owned-child preload for the packed push smoke only.
 * It serves one nonce-owned Apple or FCM endpoint and rejects all other push-provider
 * targets. Unrelated targets remain subject to the outer tripwire. Child use only.
 */
import { writeFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import dns from 'node:dns'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'

const nonce = process.env.DSH_PUSH_TRANSPORT_NONCE
const evidencePath = process.env.DSH_PUSH_TRANSPORT_EVIDENCE
if (typeof nonce !== 'string' || !/^[a-f0-9]{48}$/u.test(nonce)
  || typeof evidencePath !== 'string' || !isAbsolute(evidencePath)) {
  throw new Error('push_transport_fixture_not_configured')
}

const provider = process.env.DSH_PUSH_TRANSPORT_PROVIDER ?? 'apple'
if (!['apple', 'fcm'].includes(provider)) throw new Error('push_transport_fixture_unknown_provider')
const fcmHost = 'fcm.googleapis.com'
const expectedHost = provider === 'fcm' ? fcmHost : `n-${nonce}.push.apple.com`
const expectedPath = provider === 'fcm' ? `/wp/${nonce}` : `/${nonce}`
const isAppleHost = host => host === 'push.apple.com' || host?.endsWith('.push.apple.com')
const state = { processId: process.pid, dnsOwned: 0, requestsAccepted: 0, appleRequestsBlocked: 0, fcmRequestsBlocked: 0, bodyBytes: 0, bodySha256: undefined, bodyBase64: undefined }
const save = () => writeFileSync(evidencePath, JSON.stringify(state), { mode: 0o600 })
const deny = (host, protocol) => {
  const blockedProvider = host === fcmHost ? 'fcm' : 'apple'
  state[`${blockedProvider}RequestsBlocked`]++
  save()
  throw new Error(`push_fixture_external_${blockedProvider}_${protocol}_blocked`)
}
const originalLookup = dns.promises.lookup
const fakeLookup = async (hostname, options) => {
  const host = String(hostname).toLowerCase()
  if (host === expectedHost) {
    state.dnsOwned++
    save()
    const addresses = [{ address: '17.0.0.1', family: 4 }]
    return options?.all === true ? addresses : addresses[0]
  }
  if (isAppleHost(host) || host === fcmHost) deny(host, 'dns')
  return originalLookup(hostname, options)
}
dns.promises.lookup = fakeLookup

class FixtureResponse extends Readable {
  statusCode = 201
  headers = Object.freeze({ 'content-length': '0' })
  _read() { this.push(null) }
}

class FixtureRequest extends EventEmitter {
  destroyed = false
  constructor(callback) { super(); this.callback = callback }
  end(body) {
    if (this.destroyed) return this
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body ?? '')
    state.requestsAccepted++
    state.bodyBytes = bytes.length
    state.bodySha256 = createHash('sha256').update(bytes).digest('hex')
    state.bodyBase64 = bytes.toString('base64')
    save()
    queueMicrotask(() => {
      if (this.destroyed) return
      const response = new FixtureResponse()
      this.emit('response', response)
      this.callback?.(response)
    })
    return this
  }
  destroy(error) {
    this.destroyed = true
    if (error) this.emit('error', error)
    return this
  }
}

const originalRequest = https.request
function hasPinnedLookup(lookup, hostname) {
  if (typeof lookup !== 'function') return false
  let answer, mismatch
  // Exercise the supplied production callback without calling a real resolver.
  lookup(hostname, { all: true }, (error, addresses) => { if (!error) answer = addresses })
  lookup('different.smoke.test', {}, error => { mismatch = error instanceof Error })
  return mismatch === true && answer?.length === 1 && answer[0]?.address === '17.0.0.1' && answer[0]?.family === 4
}
const fixtureRequest = function (...args) {
  let url
  const [input, second] = args
  if (input instanceof URL) url = input
  else if (typeof input === 'string') {
    try { url = new URL(input) } catch { url = undefined }
  } else if (input && typeof input === 'object') {
    try {
      const protocol = input.protocol ?? 'https:'
      const host = input.hostname ?? input.host
      if (typeof host === 'string') url = new URL(`${protocol}//${host}${input.path ?? '/'}`)
    } catch { url = undefined }
  }
  const hostname = url?.hostname.toLowerCase()
  if (isAppleHost(hostname) || hostname === fcmHost) {
    const options = input instanceof URL || typeof input === 'string' ? second : input
    const correct = hostname === expectedHost && url.protocol === 'https:' && url.pathname === expectedPath
      && url.search === '' && url.hash === '' && url.port === '' && url.username === '' && url.password === ''
      && options?.servername === expectedHost && options?.method === 'POST'
      && options?.rejectUnauthorized === true && options?.agent === false
      && (provider !== 'fcm' || (input instanceof URL && options.host === undefined && options.hostname === undefined
        && options.port === undefined && options.path === undefined && options.createConnection === undefined
        && options.socketPath === undefined && options.timeout === 10_000 && hasPinnedLookup(options.lookup, hostname)))
    if (!correct) deny(hostname, 'https')
    if (provider === 'fcm') state.acceptedRequest = { host: hostname, path: url.pathname, method: options.method,
      servername: options.servername, rejectUnauthorized: options.rejectUnauthorized, agent: options.agent, pinnedLookup: true }
    return new FixtureRequest(args[2])
  }
  return Reflect.apply(originalRequest, this, args)
}
https.request = fixtureRequest
syncBuiltinESMExports()
if (dns.promises.lookup !== fakeLookup || https.request !== fixtureRequest) {
  throw new Error('push_transport_fixture_patch_not_active')
}

globalThis[Symbol.for('dsh.mobile.push.integration.transport')] = Object.freeze({ version: 1 })
save()
