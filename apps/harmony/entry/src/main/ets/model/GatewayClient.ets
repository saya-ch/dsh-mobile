import { rcp } from '@kit.RemoteCommunicationKit'
import { util } from '@kit.ArkTS'
import { USER_AGENT } from '../security/AppVersion'
import {
  authFailureKind,
  DiscoveredGateway,
  GatewayOrigin,
  isIpOrLocal,
  NativeSession,
  normalizedDisplayName,
  PairingTarget,
  parseDiscoveryAnnouncement,
  parseNativeSession,
  requiresPrivateCa,
} from '../security/GatewayPolicy'
import { CertificateTrust } from '../security/CertificateTrust'
import { BoundedBodyCollector } from '../security/BoundedBodyCollector'
import { PairedDevice } from './PairingModels'
import { RequestOwner } from '../security/RequestOwner'

export class GatewayError extends Error {
  readonly kind: string

  constructor(kind: string) {
    super(kind)
    this.kind = kind
  }
}

export interface PairResult {
  device: PairedDevice
  session: NativeSession
}

export interface ProbeResult {
  deviceId: string
  expiresAt: number
  installationId: string | null
}

interface CaTrust {
  pem: string
}

interface NativeResponse {
  statusCode: number
  contentType: string
  text: string
  bytes: Uint8Array
}

/** One bounded, non-redirecting native request owns one RCP session. */
export class GatewayClient {
  private sessions: Set<rcp.Session> = new Set<rcp.Session>()
  private owner: RequestOwner = new RequestOwner()

  begin(generation: number): void {
    this.owner.begin(generation)
  }

  cancelAll(): void {
    this.owner.cancel()
    for (const session of this.sessions) {
      try {
        session.cancel()
        session.close()
      } catch (_) {
        // Logical cancellation is fenced by OperationGate even if transport cleanup races.
      }
    }
    this.sessions.clear()
  }

  private requireOwner(generation: number): void {
    this.owner.assert(generation)
  }

  private async request(origin: GatewayOrigin, path: string, body: string | null, trust: CaTrust | null, bootstrap: boolean, generation: number): Promise<NativeResponse> {
    this.requireOwner(generation)
    if (path !== '/mobile-access/ca.cer' && path !== '/mobile-access/auth/native-pair' &&
      path !== '/mobile-access/auth/native-renew' && path !== '/mobile-access/auth/native-probe' &&
      path !== '/mobile-access/discovery') {
      throw new GatewayError('INVALID_RESPONSE')
    }
    if (bootstrap && path !== '/mobile-access/ca.cer') throw new GatewayError('INVALID_RESPONSE')
    if (path === '/mobile-access/discovery' && body !== null) throw new GatewayError('INVALID_RESPONSE')
    const maxBytes: number = bootstrap ? 16384 : 40960
    const collector: BoundedBodyCollector = new BoundedBodyCollector(maxBytes)
    let activeSession: rcp.Session | null = null
    const configuration: rcp.Configuration = {
      transfer: {
        autoRedirect: false,
        timeout: { connectMs: isIpOrLocal(origin.host) ? 5000 : 10000, transferMs: 30000 },
      },
      security: bootstrap ? { remoteValidation: 'skip' } : trust === null ? { remoteValidation: 'system' } : {
        remoteValidation: (context: rcp.ValidationContext): Promise<boolean> =>
          CertificateTrust.verifyRcpChain(context.pemCerts, context.x509Certs, origin.host, trust.pem),
      },
      tracing: {
        httpEventsHandler: {
          onHeaderReceive: (receivedHeaders: rcp.ResponseHeaders): void => {
            const rawLength: string | string[] | undefined = receivedHeaders['content-length']
            if (!collector.checkContentLength(rawLength)) {
              try {
                activeSession?.cancel(request)
              } catch (_) {
                // Overflow is checked again after session.fetch settles.
              }
            }
          },
          onDataReceive: (incomingData: ArrayBuffer): number => {
            if (!collector.append(incomingData)) {
              try {
                activeSession?.cancel(request)
              } catch (_) {
                // Overflow is checked again after session.fetch settles.
              }
            }
            return incomingData.byteLength
          },
        },
      },
    }
    const headers: rcp.RequestHeaders = {
      'accept': path === '/mobile-access/ca.cer' ? 'application/pkix-cert, application/octet-stream' : 'application/json',
      'Origin': origin.serialized,
      'Sec-Fetch-Site': 'same-origin',
      'X-DSH-Mobile-Capabilities': 'installation-id',
      'user-agent': USER_AGENT,
    }
    if (body !== null) {
      headers['content-type'] = 'application/json'
    }
    const request: rcp.Request = new rcp.Request(origin.serialized + path, body === null ? 'GET' : 'POST', headers, body ?? undefined)
    request.configuration = configuration
    this.requireOwner(generation)
    const session: rcp.Session = this.owner.admit(generation, () => rcp.createSession())
    activeSession = session
    this.sessions.add(session)
    try {
      // Bootstrap is limited to this fixed, credential-free CA GET. Authenticated
      // requests validate the server chain, hostname and validity period against
      // the saved CA anchor, never the bootstrap skip decision.
      this.requireOwner(generation)
      const response: rcp.Response = await session.fetch(request)
      this.requireOwner(generation)
      if (collector.isOverflowed()) throw new GatewayError('INVALID_RESPONSE')
      if (response.statusCode >= 300 && response.statusCode < 400) throw new GatewayError('INVALID_RESPONSE')
      let bytes: Uint8Array
      if (collector.byteLength() > 0) {
        bytes = collector.toUint8Array()
      } else if (response.body !== undefined) {
        if (response.body.byteLength > maxBytes) throw new GatewayError('INVALID_RESPONSE')
        bytes = new Uint8Array(response.body)
      } else {
        // When onDataReceive is registered, RCP leaves response.body undefined for
        // empty responses (such as 404 on /mobile-access/ca.cer or empty 4xx/5xx).
        bytes = new Uint8Array(0)
      }
      const contentType: Object = response.headers['content-type'] as Object
      return {
        statusCode: response.statusCode,
        contentType: typeof contentType === 'string' ? contentType : '',
        text: util.TextDecoder.create('utf-8').decodeToString(bytes),
        bytes,
      }
    } catch (error) {
      if (collector.isOverflowed()) throw new GatewayError('INVALID_RESPONSE')
      if (error instanceof GatewayError) throw error
      // RCP errors are never guessed to be revocation or device expiry.
      throw new GatewayError('NETWORK')
    } finally {
      activeSession = null
      this.sessions.delete(session)
      try {
        session.close()
      } catch (_) {
        // A response is not repeated just because native cleanup failed.
      }
    }
  }

  private responseError(response: NativeResponse): never {
    let code: string = ''
    try {
      if (response.text.length <= 8192) {
        const parsed: Record<string, Object> = JSON.parse(response.text) as Record<string, Object>
        if (typeof parsed.error === 'string') code = parsed.error
      }
    } catch (_) {
      // An invalid error body never downgrades TLS or turns a failure into revocation.
    }
    throw new GatewayError(authFailureKind(response.statusCode, code))
  }

  private async trustAnchor(caPem: string): Promise<CaTrust | null> {
    if (caPem.length === 0) return null
    return { pem: caPem }
  }

  private async fetchCa(origin: GatewayOrigin, generation: number): Promise<Uint8Array | null> {
    const response: NativeResponse = await this.request(origin, '/mobile-access/ca.cer', null, null, true, generation)
    if (response.statusCode === 404) return null
    if (response.statusCode !== 200 || response.bytes.length === 0 || response.bytes.length > 16384) throw new GatewayError('INVALID_RESPONSE')
    return response.bytes
  }

  /** Probes system-trusted HTTPS discovery metadata without relaxing bootstrap CA rules. */
  async probeDiscovery(origin: GatewayOrigin, generation: number): Promise<DiscoveredGateway | null> {
    this.requireOwner(generation)
    const response: NativeResponse = await this.request(origin, '/mobile-access/discovery', null, null, false, generation)
    this.requireOwner(generation)
    if (response.statusCode !== 200) return null
    return parseDiscoveryAnnouncement(response.text, origin.host)
  }

  async pair(target: PairingTarget, requestedName: string, savedCaPem: string, generation: number): Promise<PairResult> {
    this.requireOwner(generation)
    const der: Uint8Array | null = await this.fetchCa(target.origin, generation)
    this.requireOwner(generation)
    let caPem: string = ''
    if (der !== null) {
      const validated: string | null = await CertificateTrust.validatePairingCa(der, target.instanceId)
      if (validated === null) throw new GatewayError('IDENTITY_MISMATCH')
      caPem = validated
    } else if (requiresPrivateCa(target) || savedCaPem.length > 0) {
      // A missing CA never silently removes an existing pin or a dsh2 requirement.
      throw new GatewayError('IDENTITY_MISMATCH')
    }
    const trust: CaTrust | null = await this.trustAnchor(caPem)
    this.requireOwner(generation)
    const body: string = JSON.stringify({ token: target.token, label: 'DeepSeek Harness HarmonyOS' })
    const response: NativeResponse = await this.request(target.origin, '/mobile-access/auth/native-pair', body, trust, false, generation)
    this.requireOwner(generation)
    if (response.statusCode !== 201) this.responseError(response)
    this.requireJson(response)
    const session: NativeSession = this.parseSession(response, target.instanceId, true)
    if (session.deviceToken === null || session.deviceExpiresAt === null) throw new GatewayError('INVALID_RESPONSE')
    const displayName: string = normalizedDisplayName(requestedName) ?? target.origin.host.substring(0, 32)
    return {
      device: new PairedDevice(target.instanceId, session.installationId, session.deviceId, displayName,
        target.origin, session.deviceToken, session.deviceExpiresAt, caPem, '/', 'REACHABLE',
        target.mode, requiresPrivateCa(target), Date.now()),
      session,
    }
  }

  async renew(device: PairedDevice, generation: number): Promise<NativeSession> {
    this.requireOwner(generation)
    if (device.requiresCa && device.caPem.length === 0) {
      throw new GatewayError('TLS')
    }
    if (device.caPem.length > 0 && !await CertificateTrust.validateStoredCa(device.caPem, device.instanceId, new Date())) {
      throw new GatewayError('TLS')
    }
    const trust: CaTrust | null = await this.trustAnchor(device.caPem)
    this.requireOwner(generation)
    const response: NativeResponse = await this.request(device.origin, '/mobile-access/auth/native-renew', JSON.stringify({ deviceToken: device.deviceToken }), trust, false, generation)
    this.requireOwner(generation)
    if (response.statusCode !== 200) this.responseError(response)
    this.requireJson(response)
    return this.parseSession(response, device.instanceId, false)
  }

  async probe(device: PairedDevice, generation: number): Promise<ProbeResult> {
    this.requireOwner(generation)
    if (device.requiresCa && device.caPem.length === 0) {
      throw new GatewayError('TLS')
    }
    if (device.caPem.length > 0 && !await CertificateTrust.validateStoredCa(device.caPem, device.instanceId, new Date())) {
      throw new GatewayError('TLS')
    }
    const trust: CaTrust | null = await this.trustAnchor(device.caPem)
    this.requireOwner(generation)
    const response: NativeResponse = await this.request(device.origin, '/mobile-access/auth/native-probe', JSON.stringify({ deviceToken: device.deviceToken }), trust, false, generation)
    this.requireOwner(generation)
    if (response.statusCode !== 200) this.responseError(response)
    this.requireJson(response)
    try {
      const value: Record<string, Object> = JSON.parse(response.text) as Record<string, Object>
      const keys: string[] = Object.keys(value).filter((key) => key !== 'installationId').sort()
      if (keys.join(',') !== 'deviceExpiresAt,deviceId,instanceId') throw new Error('invalid_response')
      if (value.instanceId !== device.instanceId || value.deviceId !== device.deviceId || typeof value.deviceExpiresAt !== 'number' ||
        !Number.isSafeInteger(value.deviceExpiresAt) || value.deviceExpiresAt <= Date.now()) throw new Error('invalid_response')
      let installationId: string | null = null
      if (value.installationId !== undefined) {
        if (typeof value.installationId !== 'string' || !/^[a-f0-9]{64}$/.test(value.installationId)) throw new Error('invalid_response')
        installationId = value.installationId
      }
      return { deviceId: device.deviceId, expiresAt: value.deviceExpiresAt, installationId }
    } catch (_) {
      throw new GatewayError('INVALID_RESPONSE')
    }
  }

  private requireJson(response: NativeResponse): void {
    if (response.contentType.split(';')[0].trim().toLowerCase() !== 'application/json') {
      throw new GatewayError('INVALID_RESPONSE')
    }
  }

  private parseSession(response: NativeResponse, expectedId: string, requireCredential: boolean): NativeSession {
    try {
      return parseNativeSession(response.text, expectedId, requireCredential, Date.now())
    } catch (_) {
      throw new GatewayError('INVALID_RESPONSE')
    }
  }
}
