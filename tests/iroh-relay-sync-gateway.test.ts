import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseGatewayConfig, type ResolvedGatewayConfig } from '../src/config.js'
import { MobileAccessGateway } from '../src/gateway.js'
import { withInstallationIdentity } from '../src/gateway-identity.js'
import { loadOrCreateInstallationId } from '../src/installation-id.js'
import { OFFICIAL_IROH_RELAY_URL } from '../src/iroh-relay-config.js'
import { JsonDeviceStore } from '../src/storage.js'

const roots: string[] = []
const gateways: MobileAccessGateway[] = []
const instanceId = 'a'.repeat(64)

afterEach(async () => {
  for (const gateway of gateways.splice(0).reverse()) await gateway.close()
  for (const root of roots.splice(0)) {
    const target = resolve(root)
    if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('dsh-mobile-iroh-relay-sync-')) {
      throw new Error('unsafe iroh relay sync fixture cleanup target')
    }
    await rm(target, { recursive: true, force: true })
  }
})

async function createConfig(): Promise<ResolvedGatewayConfig> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-mobile-iroh-relay-sync-'))
  roots.push(root)
  const stateFile = join(root, 'devices.json')
  const template = {
    ...parseGatewayConfig({
      stateFile,
      listenHost: '127.0.0.1',
      listenPort: 0,
      tls: { mode: 'disabled' },
      discovery: false,
    }),
    instanceId,
    publicTls: true,
  }
  return withInstallationIdentity(template, await loadOrCreateInstallationId(join(root, 'installation-id')), false)
}

async function startGateway(
  config: ResolvedGatewayConfig,
  resolveIrohRelayUrls?: () => readonly string[],
  resolveIrohRelayPolicy?: () => string,
): Promise<MobileAccessGateway> {
  const gateway = new MobileAccessGateway(
    config,
    new JsonDeviceStore(config.stateFile),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    resolveIrohRelayUrls,
    resolveIrohRelayPolicy,
  )
  gateways.push(gateway)
  await gateway.start()
  return gateway
}

async function postNative(
  gateway: MobileAccessGateway,
  path: string,
  data: Record<string, string>,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const origin = new URL(gateway.address().origin)
  const response = await fetch(`http://127.0.0.1:${gateway.address().port}${path}`, {
    method: 'POST',
    headers: {
      host: origin.host,
      origin: origin.origin,
      'content-type': 'application/json',
      ...extraHeaders,
    },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(5000),
  })
  const body: unknown = await response.json()
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Error('Expected an object response')
  return { status: response.status, body: body as Record<string, unknown> }
}

function stringField(body: Record<string, unknown>, field: string): string {
  const value = body[field]
  if (typeof value !== 'string') throw new Error(`Expected string field ${field}`)
  return value
}

describe('iroh relay sync on native auth endpoints', () => {
  it('sends the policy for version-two and v1+policy-header requests while keeping plain version-one unchanged', async () => {
    const gateway = await startGateway(await createConfig(), () => ['https://relay.example.com/'], () => 'relay-only')
    const opened = await gateway.access.openPairing()
    const paired = await postNative(gateway, '/mobile-access/auth/native-pair', { token: opened.token }, { 'x-dsh-mobile-iroh-relay': '2' })
    expect(paired.status).toBe(201)
    expect(paired.body).toMatchObject({ irohRelay: ['https://relay.example.com/'], irohRelayPolicy: 'relay-only' })
    const token = stringField(paired.body, 'deviceToken')
    const v1 = await postNative(gateway, '/mobile-access/auth/native-probe', { deviceToken: token }, { 'x-dsh-mobile-iroh-relay': '1' })
    expect(v1.body.irohRelay).toEqual(['https://relay.example.com/'])
    expect(v1.body).not.toHaveProperty('irohRelayPolicy')
    const v1WithPolicy = await postNative(gateway, '/mobile-access/auth/native-probe', { deviceToken: token }, {
      'x-dsh-mobile-iroh-relay': '1',
      'x-dsh-mobile-iroh-relay-policy': '1',
    })
    expect(v1WithPolicy.body.irohRelay).toEqual(['https://relay.example.com/'])
    expect(v1WithPolicy.body.irohRelayPolicy).toBe('relay-only')
    const v2 = await postNative(gateway, '/mobile-access/auth/native-probe', { deviceToken: token }, { 'x-dsh-mobile-iroh-relay': '2' })
    expect(v2.body.irohRelay).toEqual(['https://relay.example.com/'])
    expect(v2.body.irohRelayPolicy).toBe('relay-only')
    const failed = await postNative(gateway, '/mobile-access/auth/native-probe', { deviceToken: 'invalid' }, { 'x-dsh-mobile-iroh-relay': '2' })
    expect(failed.status).not.toBe(200)
    expect(failed.body).not.toHaveProperty('irohRelay')
    expect(failed.body).not.toHaveProperty('irohRelayPolicy')
  })

  it('omits irohRelay without the opt-in header even when resolveIrohRelayUrls is set', async () => {
    const gateway = await startGateway(await createConfig(), () => [OFFICIAL_IROH_RELAY_URL])
    const opened = await gateway.access.openPairing()
    const paired = await postNative(gateway, '/mobile-access/auth/native-pair', { token: opened.token })
    expect(paired.status).toBe(201)
    expect(paired.body).not.toHaveProperty('irohRelay')
    const deviceToken = stringField(paired.body, 'deviceToken')
    const renewed = await postNative(gateway, '/mobile-access/auth/native-renew', { deviceToken })
    expect(renewed.status).toBe(200)
    expect(renewed.body).not.toHaveProperty('irohRelay')
    const probed = await postNative(gateway, '/mobile-access/auth/native-probe', { deviceToken })
    expect(probed.status).toBe(200)
    expect(probed.body).not.toHaveProperty('irohRelay')
  })

  it('returns the live irohRelay array when X-DSH-Mobile-Iroh-Relay: 1 and installation-id capability are sent', async () => {
    let relayUrls: readonly string[] = []
    const config = await createConfig()
    const gateway = await startGateway(config, () => relayUrls)
    const headers = {
      'X-DSH-Mobile-Capabilities': 'installation-id',
      'X-DSH-Mobile-Iroh-Relay': '1',
    }
    const opened = await gateway.access.openPairing()
    const paired = await postNative(gateway, '/mobile-access/auth/native-pair', { token: opened.token }, headers)
    expect(paired.status).toBe(201)
    expect(paired.body.installationId).toBe(config.installationId)
    expect(paired.body.irohRelay).toEqual([])
    const deviceToken = stringField(paired.body, 'deviceToken')

    // Official relay
    relayUrls = [OFFICIAL_IROH_RELAY_URL]
    const renewedOfficial = await postNative(gateway, '/mobile-access/auth/native-renew', { deviceToken }, headers)
    expect(renewedOfficial.status).toBe(200)
    expect(renewedOfficial.body.installationId).toBe(config.installationId)
    expect(renewedOfficial.body.irohRelay).toEqual([OFFICIAL_IROH_RELAY_URL])

    // Custom relay list (live update)
    relayUrls = ['https://relay-a.example.com/', 'https://relay-b.example.com/']
    const probedCustom = await postNative(gateway, '/mobile-access/auth/native-probe', { deviceToken }, headers)
    expect(probedCustom.status).toBe(200)
    expect(probedCustom.body.installationId).toBe(config.installationId)
    expect(probedCustom.body.irohRelay).toEqual(['https://relay-a.example.com/', 'https://relay-b.example.com/'])

    // Live update reflected immediately on renew as well
    const renewedCustom = await postNative(gateway, '/mobile-access/auth/native-renew', { deviceToken }, headers)
    expect(renewedCustom.status).toBe(200)
    expect(renewedCustom.body.irohRelay).toEqual(['https://relay-a.example.com/', 'https://relay-b.example.com/'])
  })

  it('omits irohRelay on non-iroh gateways even when the opt-in header is sent', async () => {
    const gateway = await startGateway(await createConfig())
    const headers = { 'X-DSH-Mobile-Iroh-Relay': '1' }
    const opened = await gateway.access.openPairing()
    const paired = await postNative(gateway, '/mobile-access/auth/native-pair', { token: opened.token }, headers)
    expect(paired.status).toBe(201)
    expect(paired.body).not.toHaveProperty('irohRelay')
    const deviceToken = stringField(paired.body, 'deviceToken')
    const renewed = await postNative(gateway, '/mobile-access/auth/native-renew', { deviceToken }, headers)
    expect(renewed.status).toBe(200)
    expect(renewed.body).not.toHaveProperty('irohRelay')
    const probed = await postNative(gateway, '/mobile-access/auth/native-probe', { deviceToken }, headers)
    expect(probed.status).toBe(200)
    expect(probed.body).not.toHaveProperty('irohRelay')
  })

  it('never leaks irohRelay on invalid or revoked credentials', async () => {
    const gateway = await startGateway(await createConfig(), () => [OFFICIAL_IROH_RELAY_URL])
    const headers = { 'X-DSH-Mobile-Iroh-Relay': '1' }
    const badPair = await postNative(gateway, '/mobile-access/auth/native-pair', { token: 'X'.repeat(43) }, headers)
    expect(badPair.status).toBe(401)
    expect(badPair.body).toEqual({ error: 'authentication_failed' })

    const opened = await gateway.access.openPairing()
    const paired = await postNative(gateway, '/mobile-access/auth/native-pair', { token: opened.token }, headers)
    expect(paired.status).toBe(201)
    const deviceId = stringField(paired.body, 'deviceId')
    const deviceToken = stringField(paired.body, 'deviceToken')
    await gateway.access.revokeDevice(deviceId)

    for (const path of ['/mobile-access/auth/native-renew', '/mobile-access/auth/native-probe']) {
      const revoked = await postNative(gateway, path, { deviceToken }, headers)
      expect(revoked.status).toBe(401)
      expect(revoked.body).toEqual({ error: 'authentication_failed' })
    }
  })
})
