import { rolldown } from 'rolldown'
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'
import { describe, expect, it, beforeAll } from 'vitest'

const source = fileURLToPath(new URL('../apps/harmony/entry/src/main/ets/security/GatewayPolicy.ets', import.meta.url))

interface TestOrigin { host: string; port: number; serialized: string }
interface TestPair { origin: TestOrigin; instanceId: string; token: string; requiresCa: boolean; mode: string }
interface TestConnectionInput { origin: TestOrigin; initialUrl: string; pairTarget: TestPair | null }
interface TestSession { deviceToken: string | null; sessionExpiresAt: number; sessionToken: string; csrfToken: string }
interface PolicyModule {
  normalizeOrigin(value: string): TestOrigin | null
  parseConnectionInput(value: string): TestConnectionInput | null
  isAllowedForMode(mode: 'LAN' | 'REMOTE', host: string): boolean
  isSameOrigin(origin: TestOrigin, value: string): boolean
  isPinnedAuthority(origin: TestOrigin, value: string): boolean
  navigationDecision(origin: TestOrigin, value: string, mainFrame: boolean, userGesture: boolean): string
  isAllowedDownload(origin: TestOrigin, value: string): boolean
  isPublicDocumentPath(value: string): boolean
  urlPathname(value: string): string
  isGatewayLoginPath(origin: TestOrigin, value: string): boolean
  extractPemCertificateBase64(pem: string): string | null
  AUTO_RENEW_COOLDOWN_MS: number
  canAutoRenewSession(lastAttemptAt: number, now: number): boolean
  normalizePendingCookieOrigins(raw: unknown, maxEntries?: number): string[]
  addPendingCookieOriginList(current: string[], originSerialized: string, maxEntries?: number): string[]
  removePendingCookieOriginList(current: string[], removed: string[]): string[]
  clearPendingCookieHostList(current: string[], host: string): string[]
  parsePairingTarget(value: string): TestPair | null
  requiresPrivateCa(target: TestPair): boolean
  parseNativeSession(value: string, instanceId: string, requireCredential: boolean, now: number): TestSession
  sessionCookies(session: TestSession): string[]
  authFailureKind(status: number, code: string): string
}
let policy: PolicyModule

beforeAll(async () => {
  // Transpile the actual portable ArkTS source; tests must not test a JS copy.
  const build = await rolldown({
    input: source,
    plugins: [{
      name: 'portable-arkts-loader',
      async load(id) {
        if (id === source) return { code: await readFile(source, 'utf8'), moduleType: 'ts' }
      },
    }],
  })
  const generated = await build.generate({ format: 'esm' })
  const code = generated.output[0].code
  policy = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
  await build.close()
})

const id = 'ab'.repeat(32)
const deviceId = 'cd'.repeat(16)
const token = 'a'.repeat(43)
const origin = { host: '192.168.1.8', port: 3443, serialized: 'https://192.168.1.8:3443' }

describe('Harmony gateway origin policy', () => {
  it.each([
    'https://192.168.1.8:3443',
    'HTTPS://LOCALHOST:3443/',
    'https://[2001:db8:0:0:0:0:0:1]:3443',
    'https://dsh.example.com',
  ])('normalises a supported HTTPS origin %s', value => {
    expect(policy.normalizeOrigin(value)?.serialized).toBeTruthy()
  })

  it.each([
    'http://192.168.1.8:3443', 'https://user@192.168.1.8:3443', 'https://192.168.1.8:3443/path',
    'https://192.168.1.8:3443?x=1', 'https://192.168.1.8:3443/#x', 'https://127.1:3443',
    'https://2130706433:3443', 'https://[fe80::1%25wlan0]:3443', 'https://example.com.:3443',
    'https://192.168.1.8:3443\\@evil.example', 'https://[::1', 'https://example.com:0',
  ])('rejects an ambiguous or unsafe origin %s', value => {
    expect(policy.normalizeOrigin(value)).toBeNull()
  })

  it('canonicalises IPv6 instead of treating equivalent spellings as another authority', () => {
    expect(policy.normalizeOrigin('https://[2001:db8:0:0:0:0:0:1]:3443')?.host).toBe('2001:db8::1')
    expect(policy.normalizeOrigin('https://[2001:0db8:0000:0000::0001]:3443')?.host).toBe('2001:db8::1')
    expect(policy.normalizeOrigin('https://[0000:0000:0000:0000:0000:0000:0000:0001]:3443')?.host).toBe('::1')
    expect(policy.normalizeOrigin('https://[0000:0000:0000:0000:0000:0000:0000:0000]:3443')?.host).toBe('::')
    expect(policy.normalizeOrigin('https://[::1]:3443')?.host).toBe('::1')
    expect(policy.normalizeOrigin('https://[::ffff:192.0.2.1]:3443')).toBeNull()
  })

  it('recognises same-origin gateway login paths including percent-encoded spellings', () => {
    expect(policy.urlPathname('https://192.168.1.8:3443')).toBe('/')
    expect(policy.urlPathname('https://192.168.1.8:3443/mobile-access/login?next=%2F#top')).toBe('/mobile-access/login')
    expect(policy.urlPathname('https://192.168.1.8:3443?x=/mobile-access/login')).toBe('/')
    expect(policy.isGatewayLoginPath(origin, 'https://192.168.1.8:3443/mobile-access/login')).toBe(true)
    expect(policy.isGatewayLoginPath(origin, 'https://192.168.1.8:3443/mobile-access/login/?from=session')).toBe(true)
    expect(policy.isGatewayLoginPath(origin, 'https://192.168.1.8:3443/%6dobile-access/login')).toBe(true)
    expect(policy.isGatewayLoginPath(origin, 'https://192.168.1.8:3443/mobile-access%2flogin')).toBe(true)
    expect(policy.isGatewayLoginPath(origin, 'https://192.168.1.8:3443/mobile-access/login-other')).toBe(false)
    expect(policy.isGatewayLoginPath(origin, 'https://192.168.1.8:3443/mobile-access/%ZZ/login')).toBe(false)
    expect(policy.isGatewayLoginPath(origin, 'https://other.example:3443/mobile-access/login')).toBe(false)
  })

  it('strictly validates single-certificate PEM framing and base64 length', () => {
    const validBody = 'AQIDBA=='
    const validPem = `-----BEGIN CERTIFICATE-----\r\n${validBody}\r\n-----END CERTIFICATE-----\n`
    expect(policy.extractPemCertificateBase64(validPem)).toBe(validBody)
    expect(policy.extractPemCertificateBase64(`prefix ${validPem}`)).toBeNull()
    expect(policy.extractPemCertificateBase64(`${validPem} suffix`)).toBeNull()
    expect(policy.extractPemCertificateBase64(`${validPem}${validPem}`)).toBeNull()
    expect(policy.extractPemCertificateBase64('-----BEGIN CERTIFICATE-----\nAQID\n')).toBeNull()
    expect(policy.extractPemCertificateBase64('-----BEGIN CERTIFICATE-----\nAQI\n-----END CERTIFICATE-----')).toBeNull()
    expect(policy.extractPemCertificateBase64('-----BEGIN CERTIFICATE-----\n   \n-----END CERTIFICATE-----')).toBeNull()
    expect(policy.extractPemCertificateBase64(`-----BEGIN CERTIFICATE-----\n${'A'.repeat(32768)}\n-----END CERTIFICATE-----`)).toBeNull()
  })

  it('enforces the auto-renewal cooldown and pending cookie origin list helpers', () => {
    expect(policy.AUTO_RENEW_COOLDOWN_MS).toBe(15000)
    expect(policy.canAutoRenewSession(0, 1000)).toBe(true)
    expect(policy.canAutoRenewSession(1000, 15999)).toBe(false)
    expect(policy.canAutoRenewSession(1000, 16000)).toBe(true)
    expect(policy.canAutoRenewSession(1000, 999)).toBe(false)

    expect(policy.normalizePendingCookieOrigins('not-an-array')).toEqual([])
    const normalized = policy.normalizePendingCookieOrigins([
      'https://192.168.1.8:3443/',
      'HTTPS://192.168.1.8:3443',
      'http://insecure.example',
      'https://[2001:0db8::0001]:3443',
      42,
    ])
    expect(normalized).toEqual(['https://192.168.1.8:3443', 'https://[2001:db8::1]:3443'])
    const added = policy.addPendingCookieOriginList(normalized, 'https://192.168.1.8:8443')
    expect(added).toEqual(['https://192.168.1.8:3443', 'https://[2001:db8::1]:3443', 'https://192.168.1.8:8443'])
    expect(policy.addPendingCookieOriginList(['https://a.example', 'https://b.example'], 'https://c.example', 2))
      .toEqual(['https://a.example', 'https://b.example'])
    expect(policy.removePendingCookieOriginList(added, ['https://192.168.1.8:3443/']))
      .toEqual(['https://[2001:db8::1]:3443', 'https://192.168.1.8:8443'])
    expect(policy.clearPendingCookieHostList(added, '192.168.1.8'))
      .toEqual(['https://[2001:db8::1]:3443'])
    expect(policy.clearPendingCookieHostList(added, '2001:0db8::0001'))
      .toEqual(['https://192.168.1.8:3443', 'https://192.168.1.8:8443'])
  })

  it('keeps normal URL encoding and query text outside the authority intact', () => {
    expect(policy.isSameOrigin(origin, 'https://192.168.1.8:3443/dsh/file?name=a%20b&email=a@b.example')).toBe(true)
    expect(policy.normalizeOrigin('https://127.1:3443')).toBeNull()
    expect(policy.normalizeOrigin('https://2130706433:3443')).toBeNull()
    expect(policy.normalizeOrigin('https://0x7f000001:3443')).toBeNull()
  })

  it('accepts a legacy or fingerprint-bound pairing URL, not a bare token', () => {
    const modern = policy.parsePairingTarget(`https://192.168.1.8:3443/mobile-access/pair#key=dsh2.${id}.${token}`)
    expect(modern).toMatchObject({ instanceId: id, token, mode: 'LAN', requiresCa: true })
    expect(modern && policy.requiresPrivateCa(modern)).toBe(true)
    expect(policy.parsePairingTarget(`https://dsh.example.com/mobile-access/pair#instance=${id}&token=${token}`)?.requiresCa).toBe(false)
    expect(policy.parsePairingTarget(token)).toBeNull()
    expect(policy.parsePairingTarget(`https://192.168.1.8:3443/#key=dsh2.${id}.${token}`)).toBeNull()
    expect(policy.parsePairingTarget(`https://192.168.1.8:3443/mobile-access/pair?token=${token}#key=dsh2.${id}.${token}`)).toBeNull()
    expect(policy.parsePairingTarget(`https://evil.example@192.168.1.8:3443/mobile-access/pair#key=dsh2.${id}.${token}`)).toBeNull()
  })

  it('allows only same-origin navigation and user-initiated external HTTPS', () => {
    expect(policy.isSameOrigin(origin, 'https://192.168.1.8:3443/dsh/session/1')).toBe(true)
    expect(policy.isSameOrigin(origin, 'https://192.168.1.8:443/dsh/session/1')).toBe(false)
    expect(policy.isPinnedAuthority(origin, 'wss://192.168.1.8:3443/ws')).toBe(true)
    expect(policy.isPinnedAuthority(origin, 'ws://192.168.1.8:3443/ws')).toBe(false)
    expect(policy.navigationDecision(origin, 'https://other.example/page', true, false)).toBe('BLOCK')
    expect(policy.navigationDecision(origin, 'https://other.example/page', true, true)).toBe('EXTERNAL')
    expect(policy.navigationDecision(origin, 'javascript:alert(1)', true, true)).toBe('BLOCK')
    expect(policy.isAllowedDownload(origin, 'https://192.168.1.8:3443/api/file?path=a')).toBe(true)
    expect(policy.isAllowedDownload(origin, 'https://192.168.1.8:3443/mobile-access/auth/native-pair')).toBe(false)
    expect(policy.isAllowedDownload(origin, 'https://192.168.1.8:3443/api/../secret')).toBe(false)
    expect(policy.isAllowedDownload(origin, 'https://192.168.1.8:3443/%6dobile-access/login')).toBe(false)
    expect(policy.isAllowedDownload(origin, 'https://192.168.1.8:3443/mobile-access%2flogin')).toBe(false)
    expect(policy.isAllowedDownload(origin, 'https://192.168.1.8:3443/safe/%2e%2e/mobile-access/login')).toBe(false)
    expect(policy.isAllowedDownload(origin, 'https://192.168.1.8:3443/api/%ZZ/file')).toBe(false)
    expect(policy.isPublicDocumentPath('/dsh/file?name=a%20b')).toBe(true)
  })
})

describe('Harmony native session validation', () => {
  function session(extra: Record<string, unknown> = {}) {
    return JSON.stringify({ instanceId: id, deviceId, deviceToken: token, deviceExpiresAt: 20_000,
      sessionToken: token, csrfToken: token, sessionExpiresAt: 10_000, ...extra })
  }

  it('parses a bounded native response and writes host-only secure cookie aliases', () => {
    const parsed = policy.parseNativeSession(session({ installationId: id }), id, true, 500)
    expect(parsed.deviceToken).toBe(token)
    const cookies = policy.sessionCookies(parsed)
    expect(cookies).toHaveLength(4)
    for (const cookie of cookies) {
      expect(cookie).toContain('Path=/')
      expect(cookie).toContain('Secure')
      expect(cookie).toContain('SameSite=Strict')
      expect(cookie).not.toContain('Domain=')
    }
    expect(cookies[0]).toContain('HttpOnly')
    expect(cookies[0]).toContain('Expires=Thu, 01 Jan 1970 00:00:10 GMT')
  })

  it.each([
    { instanceId: 'ef'.repeat(32) },
    { deviceToken: token + 'x' },
    { sessionToken: 'short' },
    { sessionExpiresAt: 500 },
    { deviceExpiresAt: 499 },
    { unexpected: true },
  ])('rejects a response that is not bound to the expected session: %j', extra => {
    expect(() => policy.parseNativeSession(session(extra), id, true, 500)).toThrow('invalid_response')
  })

  it('requires the original device credential on pair, but not on renew', () => {
    expect(() => policy.parseNativeSession(JSON.stringify({ instanceId: id, deviceId, sessionToken: token, csrfToken: token, sessionExpiresAt: 10_000 }), id, true, 500)).toThrow()
    expect(policy.parseNativeSession(JSON.stringify({ instanceId: id, deviceId, sessionToken: token, csrfToken: token, sessionExpiresAt: 10_000 }), id, false, 500).deviceToken).toBeNull()
  })

  it('maps revocation separately from an expired pairing link', () => {
    expect(policy.authFailureKind(403, 'device_revoked')).toBe('DEVICE_REVOKED')
    expect(policy.authFailureKind(403, '')).toBe('PAIRING_EXPIRED')
    expect(policy.authFailureKind(429, '')).toBe('RATE_LIMITED')
  })
})

interface UrlPolicyContract {
  normalization: Array<{ name: string; input: string; expected: string | null }>
  connections: Array<{ name: string; input: string; expected: { origin: string; initialURL: string } | null }>
  sameOrigin: Array<{ name: string; base: string; candidate: string; expected: boolean }>
  downloads: Array<{ name: string; base: string; candidate: string; expected: boolean }>
  remoteHost: Array<{ name: string; host: string; allowedRemote: boolean; allowedLan: boolean }>
}

describe('Harmony shared URL policy contract', () => {
  it('matches all normalization, connection, same-origin, download, and remoteHost cases', async () => {
    const contractPath = fileURLToPath(new URL('../apps/mobile/contract/url-policy-cases.json', import.meta.url))
    const contract = JSON.parse(await readFile(contractPath, 'utf8')) as UrlPolicyContract

    for (const c of contract.normalization) {
      expect(policy.normalizeOrigin(c.input)?.serialized ?? null, `normalization: ${c.name}`).toBe(c.expected)
    }
    for (const c of contract.connections) {
      const actual = policy.parseConnectionInput(c.input)
      if (c.expected === null) {
        expect(actual, `connections: ${c.name}`).toBeNull()
      } else {
        expect(actual, `connections: ${c.name}`).not.toBeNull()
        expect(
          { origin: actual!.origin.serialized, initialUrl: actual!.initialUrl },
          `connections: ${c.name}`,
        ).toEqual({ origin: c.expected.origin, initialUrl: c.expected.initialURL })
      }
    }
    for (const c of contract.sameOrigin) {
      const base = policy.normalizeOrigin(c.base)
      expect(base, `sameOrigin base: ${c.name}`).not.toBeNull()
      expect(policy.isSameOrigin(base!, c.candidate), `sameOrigin: ${c.name}`).toBe(c.expected)
    }
    for (const c of contract.downloads) {
      const base = policy.normalizeOrigin(c.base)
      expect(base, `downloads base: ${c.name}`).not.toBeNull()
      expect(policy.isAllowedDownload(base!, c.candidate), `downloads: ${c.name}`).toBe(c.expected)
    }
    for (const c of contract.remoteHost) {
      expect(policy.isAllowedForMode('REMOTE', c.host), `remoteHost REMOTE: ${c.name}`).toBe(c.allowedRemote)
      expect(policy.isAllowedForMode('LAN', c.host), `remoteHost LAN: ${c.name}`).toBe(c.allowedLan)
    }
  })

  it('classifies parsePairingTarget mode as REMOTE for public IPv4 and LAN for mDNS', () => {
    const remote = policy.parsePairingTarget(`https://8.8.8.8:33080/mobile-access/pair#key=dsh1.${id}.${token}`)
    expect(remote).not.toBeNull()
    expect(remote!.mode).toBe('REMOTE')
    expect(remote!.requiresCa).toBe(false)

    const lan = policy.parsePairingTarget(`https://computer.local:3443/mobile-access/pair#key=dsh2.${id}.${token}`)
    expect(lan).not.toBeNull()
    expect(lan!.mode).toBe('LAN')
    expect(lan!.requiresCa).toBe(true)
  })
})
