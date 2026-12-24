import { Context } from '@deepseek-ai/cordis'
import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import type { WebRoute, WebServer } from '@deepseek-ai/dsh-host-webserver'
import { X509Certificate } from 'node:crypto'
import { checkServerIdentity } from 'node:tls'
import { createServer as createHttpServer, request as requestHttp, type IncomingHttpHeaders } from 'node:http'
import { request as requestHttps } from 'node:https'
import { createServer as createNetServer, type AddressInfo } from 'node:net'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Config, parseGatewayConfig, type PluginConfig } from '../src/config.js'
import { MobileAccessGateway } from '../src/gateway.js'
import * as managedSetup from '../src/managed-setup.js'
import {
  ensureManagedCa,
  materializeManagedSetup,
  parseExtraAccessAddresses,
  parseManagedSetup,
  saveManagedAccessAddresses,
  type ManagedSetup,
} from '../src/managed-setup.js'
import { RequestTrustPolicy, isPrivateNetworkAddress, parseAuthority, parseCidr } from '../src/network.js'
import { apply, inject } from '../src/plugin.js'
import { MemoryDeviceStore } from '../src/storage.js'

const contexts: Context[] = []
const temporaryDirectories: string[] = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  await Promise.all(contexts.splice(0).map(context => context.fiber.dispose()))
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

async function managedFixture(overrides: Partial<ManagedSetup> = {}): Promise<ManagedSetup> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-routed-'))
  temporaryDirectories.push(directory)
  return {
    version: 2,
    networkInterface: 'Ethernet',
    listenPort: 3443,
    upstreamOrigin: 'http://127.0.0.1:3080',
    extraAccessAddresses: ['10.233.233.33'],
    tls: {
      mode: 'managed',
      caCertFile: join(directory, 'ca.pem'),
      caKeyFile: join(directory, 'ca-key.pem'),
      certFile: join(directory, 'server.pem'),
      keyFile: join(directory, 'server-key.pem'),
    },
    ...overrides,
  }
}

function interfaceTable(address: string) {
  return {
    Ethernet: [{
      address,
      netmask: '255.255.255.0',
      family: 'IPv4' as const,
      mac: '00:00:00:00:00:00',
      internal: false,
      cidr: `${address}/24`,
    }],
  }
}

async function unusedPort(): Promise<number> {
  const probe = createNetServer()
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise<void>(resolve => probe.close(() => resolve()))
  return port
}

interface PairingResponse {
  readonly token: string
  readonly pairUrl: string
  readonly loopbackPairUrl?: string
  readonly routedPairUrls?: string[]
}

interface AliasHttpResult {
  readonly status: number
  readonly body: string
  readonly headers: IncomingHttpHeaders
  readonly hostIdentityError?: Error
}

function requestAlias(options: {
  readonly port: number
  readonly alias: string
  readonly method: 'GET' | 'POST'
  readonly path: string
  readonly hostHeader: string
  readonly ca: Buffer
  readonly body?: string
  readonly headers?: Record<string, string>
}): Promise<AliasHttpResult> {
  return new Promise((resolve, reject) => {
    let hostIdentityError: Error | undefined
    const payload = options.body ?? ''
    const request = requestHttps({
      host: '127.0.0.1',
      port: options.port,
      path: options.path,
      method: options.method,
      ca: options.ca,
      agent: false,
      headers: {
        host: options.hostHeader,
        ...(options.body === undefined ? {} : {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(payload)),
        }),
        ...options.headers,
      },
      checkServerIdentity: (_hostname, certificate) => {
        const result = checkServerIdentity(options.alias, certificate)
        hostIdentityError = result
        return result
      },
    }, response => {
      const chunks: Buffer[] = []
      response.on('data', chunk => chunks.push(Buffer.from(chunk)))
      response.once('end', () => resolve({
        status: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8'),
        headers: response.headers,
        ...(hostIdentityError === undefined ? {} : { hostIdentityError }),
      }))
    })
    request.once('error', reject)
    if (options.body !== undefined) request.write(payload)
    request.end()
  })
}

async function invokeAdminRoute(
  route: WebRoute,
  method: 'GET' | 'POST',
  path: string,
  body = '',
): Promise<{ status: number; body: string }> {
  const server = createHttpServer((request, response) => { void route.handler(request, response) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  try {
    return await new Promise((resolve, reject) => {
      const outgoing = requestHttp({
        host: '127.0.0.1',
        port,
        method,
        path,
        agent: false,
        headers: {
          host: `127.0.0.1:${String(port)}`,
          origin: `http://127.0.0.1:${String(port)}`,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body)),
        },
      }, response => {
        const chunks: Buffer[] = []
        response.on('data', chunk => chunks.push(Buffer.from(chunk)))
        response.once('end', () => resolve({
          status: response.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
        }))
      })
      outgoing.once('error', reject)
      outgoing.end(body)
    })
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

function cookieHeader(setCookie: string[] | undefined): string {
  return (setCookie ?? []).map(entry => entry.split(';', 1)[0]!).join('; ')
}

function deferred<T = void>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

function createPluginHost(onRoute: (route: WebRoute) => void): Context {
  const context = new Context()
  contexts.push(context)
  context.provide('webServer', {
    port: 3080,
    collectIndexInjections: () => [],
    register(candidate: WebRoute) {
      onRoute(candidate)
      return () => undefined
    },
  } as unknown as WebServer)
  context.provide('commands', {
    register(_definition: CommandDefinition) {
      return () => undefined
    },
  } as never)
  context.provide('connection', {
    authenticatedUrl(baseUrl: string) { return `${baseUrl}/?token=test-launch-token` },
    requestRejection: () => 401,
  } as never)
  return context
}

async function openPairing(gateway: MobileAccessGateway): Promise<PairingResponse> {
  const route = gateway.localAdminRoute()
  const server = createHttpServer((request, response) => { void route.handler(request, response) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  try {
    return await new Promise<PairingResponse>((resolve, reject) => {
      const body = '{}'
      const outgoing = requestHttp({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/api/mobile-access/pairing/open',
        agent: false,
        headers: {
          host: `127.0.0.1:${String(port)}`,
          origin: `http://127.0.0.1:${String(port)}`,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body)),
        },
      }, response => {
        const chunks: Buffer[] = []
        response.on('data', chunk => chunks.push(Buffer.from(chunk)))
        response.once('end', () => {
          if (response.statusCode !== 201) {
            reject(new Error(`pairing status ${String(response.statusCode)}`))
            return
          }
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as PairingResponse)
        })
      })
      outgoing.once('error', reject)
      outgoing.end(body)
    })
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

async function startGateway(port: number, setup: ManagedSetup): Promise<MobileAccessGateway> {
  const materialized = await materializeManagedSetup(setup, interfaceTable('192.168.50.23'))
  const { publicOrigin: _origin, ...rest } = materialized
  const config = parseGatewayConfig({
    ...rest,
    listenHost: '127.0.0.1',
    listenPort: port,
    publicAuthorities: [`192.168.50.23:${String(port)}`],
    allowedCidrs: ['127.0.0.0/8'],
    upstreamOrigin: 'http://127.0.0.1:3080',
    stateFile: join(dirname(setup.tls.certFile), 'state.json'),
    tls: { mode: 'provided', certFile: setup.tls.certFile, keyFile: setup.tls.keyFile },
  } as unknown as PluginConfig)
  const gateway = new MobileAccessGateway(config, new MemoryDeviceStore())
  await gateway.start()
  cleanups.push(() => gateway.close())
  return gateway
}

interface ProbeResult {
  readonly status: number
  readonly hostIdentityError?: Error
}

/** Connect to 127.0.0.1 while validating the configured alias, like EasyTier's DNAT path. */
function probeAlias(port: number, alias: string, hostHeader: string, ca: Buffer): Promise<ProbeResult> {
  return new Promise((resolve, reject) => {
    let hostIdentityError: Error | undefined
    const request = requestHttps({
      host: '127.0.0.1',
      port,
      path: '/mobile-access/health',
      method: 'GET',
      ca,
      agent: false,
      headers: { host: hostHeader },
      checkServerIdentity: (_hostname, certificate) => {
        const result = checkServerIdentity(alias, certificate)
        hostIdentityError = result
        return result
      },
    }, response => {
      response.resume()
      response.once('end', () => resolve({
        status: response.statusCode ?? 0,
        ...(hostIdentityError === undefined ? {} : { hostIdentityError }),
      }))
    })
    request.once('error', reject)
    request.end()
  })
}

describe('private routed access addresses in the managed setup', () => {
  const setup = {
    version: 2 as const,
    networkInterface: 'Ethernet',
    listenPort: 3443,
    upstreamOrigin: 'http://127.0.0.1:3080',
    tls: { mode: 'managed' as const, caCertFile: '/tmp/ca.pem', caKeyFile: '/tmp/ca-key.pem', certFile: '/tmp/cert.pem', keyFile: '/tmp/key.pem' },
  }

  it('accepts only explicit private unicast literals and canonicalizes/deduplicates them', () => {
    for (const [input, expected] of [
      [['10.233.233.33'], ['10.233.233.33']],
      [[' 172.16.9.4 ', '172.16.9.4', '100.64.2.8', 'fd00::1', 'FD00::1'], ['172.16.9.4', '100.64.2.8', 'fd00::1']],
      [['fd12:3456:789a:0:0:0:0:10'], ['fd12:3456:789a::10']],
    ] as const) {
      expect(parseExtraAccessAddresses(input)).toEqual(expected)
    }
    for (const bad of [
      undefined, null, '10.233.233.33', {}, ['10.233.233.33/32'], ['https://10.233.233.33'], ['10.233.233.33:3443'],
      ['10.233.233.033'], ['10.233.233.256'], ['localhost'], ['10.233.233.33/path'], ['10.233.233.33%zone'],
      ['8.8.8.8'], ['127.0.0.1'], ['169.254.10.1'], ['224.0.0.1'], ['::1'], ['fe80::1'], ['ff02::1'], ['::ffff:10.0.0.1'], [1], [''],
    ]) {
      expect(() => parseExtraAccessAddresses(bad), JSON.stringify(bad)).toThrow()
    }
    expect(() => parseExtraAccessAddresses(Array.from({ length: 17 }, (_, i) => `10.0.0.${String(i + 1)}`))).toThrow()
    for (const [address, expected] of [
      ['10.0.0.1', true], ['172.16.0.1', true], ['172.31.255.254', true], ['192.168.3.33', true],
      ['100.64.0.1', true], ['100.127.255.254', true], ['fd00::1', true],
      ['172.15.255.255', false], ['172.32.0.1', false], ['192.169.0.1', false], ['100.63.255.255', false],
      ['100.128.0.0', false], ['fc00::1', true], ['fe00::1', false], ['127.0.0.1', false], ['::ffff:10.0.0.1', false],
    ] as const) {
      expect(isPrivateNetworkAddress(address), address).toBe(expected)
    }
  })

  it('adds only the exact alias to TLS and Host policy, leaving the bind address and source CIDRs alone', async () => {
    const fixture = await managedFixture({
      networkInterface: 'Ethernet',
      loopbackTunnel: true,
      extraAllowedCidrs: ['192.168.3.0/24'],
    })
    await ensureManagedCa(fixture.tls)
    const parsed = parseManagedSetup(JSON.parse(JSON.stringify(fixture)) as unknown)
    const caBefore = await readFile(fixture.tls.caCertFile, 'utf8')
    const materialized = await materializeManagedSetup(parsed, interfaceTable('192.168.50.23'))
    expect(materialized.publicOrigin).toBe('https://192.168.50.23:3443')
    expect(materialized.listenHost).toBe('192.168.50.23')
    expect(materialized.allowedCidrs).toEqual(['192.168.50.0/24', '192.168.3.0/24'])
    expect(materialized.additionalAuthorities).toEqual(['10.233.233.33:3443', '127.0.0.1:3443', '[::1]:3443'])
    expect(await readFile(fixture.tls.caCertFile, 'utf8')).toBe(caBefore)
    const leaf = new X509Certificate(await readFile(fixture.tls.certFile, 'utf8'))
    expect(leaf.checkIP('10.233.233.33')).toBe('10.233.233.33')
    expect(leaf.checkIP('192.168.50.23')).toBe('192.168.50.23')
    expect(leaf.subjectAltName?.startsWith('IP Address:192.168.50.23')).toBe(true)
    const resolved = parseGatewayConfig({
      upstreamOrigin: 'http://127.0.0.1:3080',
      stateFile: join(tmpdir(), 'routed-policy-state.json'),
      ...materialized,
    } as PluginConfig)
    const policy = new RequestTrustPolicy(resolved.authorities, resolved.listenPort, resolved.allowedCidrs, resolved.publicTls)
    expect(policy.origins.has('https://10.233.233.33:3443')).toBe(true)
    expect(policy.acceptsHost('10.233.233.33:3443')).toBe(true)
    expect(policy.acceptsOrigin('https://10.233.233.33:3443')).toBe(true)
    expect(policy.acceptsHost('10.233.233.34:3443')).toBe(false)
    expect(policy.acceptsOrigin('https://10.233.233.33:3444')).toBe(false)
  })

  it('includes canonical IPv6 ULA aliases as leaf SANs and exact bracketed Host/Origin entries', async () => {
    const fixture = await managedFixture({
      extraAccessAddresses: ['FD00::1'],
    })
    await ensureManagedCa(fixture.tls)
    const parsed = parseManagedSetup(JSON.parse(JSON.stringify(fixture)) as unknown)
    const materialized = await materializeManagedSetup(parsed, interfaceTable('192.168.50.23'))
    const leaf = new X509Certificate(await readFile(fixture.tls.certFile, 'utf8'))
    expect(leaf.checkIP('fd00::1')).toBe('fd00::1')
    expect(leaf.checkIP('fd00::2')).toBeUndefined()
    const resolved = parseGatewayConfig({
      upstreamOrigin: 'http://127.0.0.1:3080',
      stateFile: join(tmpdir(), 'routed-ipv6-policy-state.json'),
      ...materialized,
    } as PluginConfig)
    const policy = new RequestTrustPolicy(resolved.authorities, resolved.listenPort, resolved.allowedCidrs, resolved.publicTls)
    expect(policy.origins.has('https://[fd00::1]:3443')).toBe(true)
    expect(policy.acceptsHost('[fd00::1]:3443')).toBe(true)
    expect(policy.acceptsOrigin('https://[fd00::1]:3443')).toBe(true)
    expect(policy.acceptsHost('[fd00::2]:3443')).toBe(false)
    expect(policy.acceptsOrigin('https://[fd00::1]:3444')).toBe(false)
  })

  it('persists aliases without touching CA, LAN config or unrelated fields', async () => {
    const { extraAccessAddresses: _removed, ...fixture } = await managedFixture({ extraAllowedCidrs: ['192.168.3.0/24'] })
    await ensureManagedCa(fixture.tls)
    const caBefore = await readFile(fixture.tls.caCertFile, 'utf8')
    const setupFile = join(dirname(fixture.tls.caKeyFile), 'setup.json')
    await writeFile(setupFile, `${JSON.stringify(fixture, null, 2)}\n`)
    const saved = await saveManagedAccessAddresses(setupFile, ['10.233.233.33', '10.233.233.33', 'fd00::1'])
    expect(saved.extraAccessAddresses).toEqual(['10.233.233.33', 'fd00::1'])
    const reread = parseManagedSetup(JSON.parse(await readFile(setupFile, 'utf8')) as unknown)
    expect(reread.extraAccessAddresses).toEqual(['10.233.233.33', 'fd00::1'])
    expect(reread.extraAllowedCidrs).toEqual(['192.168.3.0/24'])
    expect(reread.networkInterface).toBe('Ethernet')
    expect(await readFile(fixture.tls.caCertFile, 'utf8')).toBe(caBefore)
    const before = await readFile(setupFile, 'utf8')
    await expect(saveManagedAccessAddresses(setupFile, ['8.8.8.8'])).rejects.toThrow()
    expect(await readFile(setupFile, 'utf8')).toBe(before)
  })

  it('keeps private-routed authorities on the listener port and rejects public or non-literal names', () => {
    const base = {
      listenHost: '127.0.0.1',
      listenPort: 3443,
      upstreamOrigin: 'http://127.0.0.1:3080',
      publicAuthorities: ['192.168.50.23:3443'],
      allowedCidrs: ['127.0.0.0/8'],
      stateFile: join(tmpdir(), 'routed-config-state.json'),
      tls: { mode: 'provided', certFile: '/tmp/c.pem', keyFile: '/tmp/k.pem' },
    } as const
    const routed = parseGatewayConfig({ ...base, additionalAuthorities: ['10.233.233.33', '[fd00::1]'] })
    expect(routed.authorities.map(a => a.hostname)).toEqual(['192.168.50.23', '10.233.233.33', '[fd00::1]'])
    expect(routed.additionalAuthorities.map(a => a.port)).toEqual([undefined, undefined])
    for (const disallowed of ['10.233.233.33:3444', '8.8.8.8:3443', '169.254.1.2:3443', 'example.com:3443', '10.233.233.33/path']) {
      expect(() => parseGatewayConfig({ ...base, additionalAuthorities: [disallowed] }), disallowed).toThrow()
    }
  })
})

describe('routed access through the real HTTPS gateway', () => {
  it('validates the alias certificate and accepts its exact Host; an unconfigured alias still fails both checks', async () => {
    const port = await unusedPort()
    const setup = await managedFixture({ listenPort: port })
    await ensureManagedCa(setup.tls)
    const gateway = await startGateway(port, setup)
    const ca = await readFile(setup.tls.caCertFile)
    const alias = '10.233.233.33'
    const origin = `https://${alias}:${String(port)}`
    expect(gateway.routedOrigins()).toEqual([origin])
    expect(gateway.address().origin).toBe(`https://192.168.50.23:${String(port)}`)

    const accepted = await probeAlias(port, alias, `${alias}:${String(port)}`, ca)
    expect(accepted.hostIdentityError).toBeUndefined()
    expect(accepted.status).toBe(200)
    const wrongHost = await probeAlias(port, alias, `10.233.233.34:${String(port)}`, ca)
    expect(wrongHost.hostIdentityError).toBeUndefined()
    expect(wrongHost.status).toBe(403)

    const pairing = await openPairing(gateway)
    const lanHash = new URL(pairing.pairUrl).hash
    expect(new URL(pairing.pairUrl).origin).toBe(`https://192.168.50.23:${String(port)}`)
    expect(pairing.routedPairUrls).toEqual([`${origin}/mobile-access/pair${lanHash}`])
    expect(new URL(pairing.routedPairUrls![0]!).hash).toBe(lanHash)

    const { extraAccessAddresses: _removedForControl, ...withoutAlias } = await managedFixture({ listenPort: port })
    await ensureManagedCa(withoutAlias.tls)
    const materialized = await materializeManagedSetup(withoutAlias, interfaceTable('192.168.50.23'))
    const originalLeaf = new X509Certificate(await readFile(withoutAlias.tls.certFile, 'utf8'))
    expect(originalLeaf.checkIP(alias)).toBeUndefined()
    expect(materialized.additionalAuthorities).toEqual([])
  })

  it('enforces exact Origin and CSRF across pair, authenticated tasks, and logout on the routed alias', async () => {
    const port = await unusedPort()
    const setup = await managedFixture({ listenPort: port })
    await ensureManagedCa(setup.tls)
    const gateway = await startGateway(port, setup)
    const ca = await readFile(setup.tls.caCertFile)
    const alias = '10.233.233.33'
    const hostHeader = `${alias}:${String(port)}`
    const origin = `https://${hostHeader}`
    const pairing = await openPairing(gateway)
    const pairBody = JSON.stringify({ token: pairing.token })

    const missingOrigin = await requestAlias({
      port, alias, method: 'POST', path: '/mobile-access/auth/pair', hostHeader, ca, body: pairBody,
    })
    expect(missingOrigin.status).toBe(403)

    const wrongOrigin = await requestAlias({
      port, alias, method: 'POST', path: '/mobile-access/auth/pair', hostHeader, ca, body: pairBody,
      headers: { origin: `https://10.233.233.34:${String(port)}` },
    })
    expect(wrongOrigin.status).toBe(403)

    const paired = await requestAlias({
      port, alias, method: 'POST', path: '/mobile-access/auth/pair', hostHeader, ca, body: pairBody,
      headers: { origin },
    })
    expect(paired.status).toBe(201)
    const { csrfToken } = JSON.parse(paired.body) as { csrfToken: string }
    const sessionCookies = cookieHeader(paired.headers['set-cookie'])
    expect(csrfToken).toMatch(/\S+/u)

    const unauthenticatedTasks = await requestAlias({
      port, alias, method: 'GET', path: '/mobile-access/tasks', hostHeader, ca,
    })
    expect(unauthenticatedTasks.status).toBe(401)

    const authenticatedTasks = await requestAlias({
      port, alias, method: 'GET', path: '/mobile-access/tasks', hostHeader, ca,
      headers: { cookie: sessionCookies },
    })
    expect(authenticatedTasks.status).toBe(200)

    const logoutNoCsrf = await requestAlias({
      port, alias, method: 'POST', path: '/mobile-access/auth/logout', hostHeader, ca, body: '{}',
      headers: { origin, cookie: sessionCookies },
    })
    expect(logoutNoCsrf.status).toBe(403)

    const logoutWrongOrigin = await requestAlias({
      port, alias, method: 'POST', path: '/mobile-access/auth/logout', hostHeader, ca, body: '{}',
      headers: {
        origin: `https://10.233.233.34:${String(port)}`,
        cookie: sessionCookies,
        'x-dsh-mobile-csrf': csrfToken,
      },
    })
    expect(logoutWrongOrigin.status).toBe(403)

    const logoutValid = await requestAlias({
      port, alias, method: 'POST', path: '/mobile-access/auth/logout', hostHeader, ca, body: '{}',
      headers: { origin, cookie: sessionCookies, 'x-dsh-mobile-csrf': csrfToken },
    })
    expect(logoutValid.status).toBe(200)

    const tasksAfterLogout = await requestAlias({
      port, alias, method: 'GET', path: '/mobile-access/tasks', hostHeader, ca,
      headers: { cookie: sessionCookies },
    })
    expect(tasksAfterLogout.status).toBe(401)
  })

  it('matches default port 443 origins in routedOrigins() and loopbackOrigin() without binding port 443', async () => {
    const setup = await managedFixture({ listenPort: 3443 })
    await ensureManagedCa(setup.tls)
    const config = parseGatewayConfig({
      listenHost: '127.0.0.1',
      listenPort: 443,
      publicAuthorities: ['192.168.50.23:443'],
      additionalAuthorities: ['10.233.233.33', '127.0.0.1'],
      allowedCidrs: ['127.0.0.0/8'],
      upstreamOrigin: 'http://127.0.0.1:3080',
      stateFile: join(dirname(setup.tls.certFile), 'state-443.json'),
      tls: { mode: 'provided', certFile: setup.tls.certFile, keyFile: setup.tls.keyFile },
    } as unknown as PluginConfig)
    const gateway = new MobileAccessGateway(config, new MemoryDeviceStore())
    Object.assign(gateway as unknown as Record<string, unknown>, {
      listenerPort: 443,
      policy: new RequestTrustPolicy(
        [...config.authorities],
        443,
        [parseCidr('127.0.0.0/8')],
        true,
      ),
    })
    expect(gateway.routedOrigins()).toEqual(['https://10.233.233.33'])
    expect(gateway.loopbackOrigin()).toBe('https://127.0.0.1')
    // Ensure parseAuthority stays untouched and explicit port 443 normalizes identically.
    expect(parseAuthority('10.233.233.33:443').port).toBe(443)
  })
})

describe('managed access-addresses restartRequired snapshot tracking', () => {
  it('tracks saved list against applied snapshot across A -> B -> B -> A', async () => {
    const setup = await managedFixture({ extraAccessAddresses: ['10.233.233.1'] })
    const directory = dirname(setup.tls.caKeyFile)
    const setupFile = join(directory, 'setup.json')
    await ensureManagedCa(setup.tls)
    await writeFile(setupFile, `${JSON.stringify(setup, null, 2)}\n`)
    vi.spyOn(managedSetup, 'selectLanNetwork').mockReturnValue({
      name: 'Ethernet', address: '127.0.0.1', cidr: '127.0.0.0/8',
    })
    vi.spyOn(managedSetup, 'materializeManagedSetup').mockImplementation(async (current) => ({
      publicOrigin: `https://127.0.0.1:${String(current.listenPort)}`,
      listenHost: '127.0.0.1',
      allowedCidrs: ['127.0.0.0/8'],
      additionalAuthorities: (current.extraAccessAddresses ?? []).map(address => `${address}:${String(current.listenPort)}`),
      tls: { mode: 'provided' as const, certFile: current.tls.certFile, keyFile: current.tls.keyFile },
    }))
    let route: WebRoute | undefined
    const context = createPluginHost(candidate => { route = candidate })
    await context.plugin({ Config, inject, apply }, {
      listenPort: 0,
      stateFile: join(directory, 'devices.json'),
      controlFile: join(directory, 'control.json'),
      customCssFile: join(directory, 'mobile.css'),
      customScriptFile: join(directory, 'mobile.js'),
      setupFile,
      initiallyEnabled: false,
      tls: { mode: 'disabled' },
    })
    const adminPath = '/api/mobile-access/lan/access-addresses'
    const read = async () => JSON.parse((await invokeAdminRoute(route!, 'GET', adminPath)).body) as Record<string, unknown>
    const save = async (values: string[]) => JSON.parse((await invokeAdminRoute(route!, 'POST', adminPath, JSON.stringify({ extraAccessAddresses: values }))).body) as Record<string, unknown>

    expect(await read()).toMatchObject({ extraAccessAddresses: ['10.233.233.1'], restartRequired: false })
    expect(await save(['10.233.233.2'])).toMatchObject({ extraAccessAddresses: ['10.233.233.2'], restartRequired: true })
    expect(await save(['10.233.233.2'])).toMatchObject({ extraAccessAddresses: ['10.233.233.2'], restartRequired: true })
    expect(await save(['10.233.233.1'])).toMatchObject({ extraAccessAddresses: ['10.233.233.1'], restartRequired: false })
  })

  it('keeps restartRequired true when B is saved while start(A) is paused in flight, and clears on off/on cycle', async () => {
    const setup = await managedFixture({ extraAccessAddresses: ['10.233.233.1'] })
    const directory = dirname(setup.tls.caKeyFile)
    const setupFile = join(directory, 'setup.json')
    await ensureManagedCa(setup.tls)
    await writeFile(setupFile, `${JSON.stringify(setup, null, 2)}\n`)
    vi.spyOn(managedSetup, 'selectLanNetwork').mockReturnValue({
      name: 'Ethernet', address: '127.0.0.1', cidr: '127.0.0.0/8',
    })
    vi.spyOn(managedSetup, 'materializeManagedSetup').mockImplementation(async (current) => ({
      publicOrigin: `https://127.0.0.1:${String(current.listenPort)}`,
      listenHost: '127.0.0.1',
      allowedCidrs: ['127.0.0.0/8'],
      additionalAuthorities: (current.extraAccessAddresses ?? []).map(address => `${address}:${String(current.listenPort)}`),
      tls: { mode: 'provided' as const, certFile: current.tls.certFile, keyFile: current.tls.keyFile },
    }))
    const startEntered = deferred()
    const releaseStart = deferred()
    let startCalls = 0
    vi.spyOn(MobileAccessGateway.prototype, 'start').mockImplementation(async function (this: MobileAccessGateway) {
      startCalls += 1
      Object.assign(this as unknown as Record<string, unknown>, {
        listenerPort: 3443,
        policy: new RequestTrustPolicy([{ hostname: '127.0.0.1', port: 3443 }], 3443, [parseCidr('127.0.0.0/8')], true),
      })
      if (startCalls === 1) {
        startEntered.resolve()
        await releaseStart.promise
      }
    })
    vi.spyOn(MobileAccessGateway.prototype, 'close').mockResolvedValue()

    let route: WebRoute | undefined
    const context = createPluginHost(candidate => { route = candidate })
    const pluginFiber = context.plugin({ Config, inject, apply }, {
      listenPort: 0,
      stateFile: join(directory, 'devices.json'),
      controlFile: join(directory, 'control.json'),
      customCssFile: join(directory, 'mobile.css'),
      customScriptFile: join(directory, 'mobile.js'),
      setupFile,
      initiallyEnabled: true,
      tls: { mode: 'disabled' },
    })

    await Promise.race([
      startEntered.promise,
      pluginFiber.then(() => { throw new Error('plugin initialized before start() was entered') }),
    ])
    const adminPath = '/api/mobile-access/lan/access-addresses'
    try {
      const saved = await invokeAdminRoute(route!, 'POST', adminPath, JSON.stringify({ extraAccessAddresses: ['10.233.233.2'] }))
      expect(saved.status).toBe(200)
      expect(JSON.parse(saved.body)).toMatchObject({ extraAccessAddresses: ['10.233.233.2'], restartRequired: true })
    } finally {
      releaseStart.resolve()
    }
    await pluginFiber

    const afterStart = await invokeAdminRoute(route!, 'GET', adminPath)
    expect(JSON.parse(afterStart.body)).toMatchObject({ extraAccessAddresses: ['10.233.233.2'], restartRequired: true })

    expect((await invokeAdminRoute(route!, 'POST', '/api/mobile-access/lan/control', '{"running":false}')).status).toBe(200)
    expect((await invokeAdminRoute(route!, 'POST', '/api/mobile-access/lan/control', '{"running":true}')).status).toBe(200)
    const afterCycle = await invokeAdminRoute(route!, 'GET', adminPath)
    expect(JSON.parse(afterCycle.body)).toMatchObject({ extraAccessAddresses: ['10.233.233.2'], restartRequired: false })
  })
})
