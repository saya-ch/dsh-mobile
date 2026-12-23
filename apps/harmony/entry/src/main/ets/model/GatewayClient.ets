import { http } from '@kit.NetworkKit'
import { fs } from '@kit.CoreFileKit'
import { BusinessError } from '@kit.BasicServicesKit'
import { common } from '@kit.AbilityKit'
import {
  authFailureKind,
  GatewayOrigin,
  NativeSession,
  PairingTarget,
  parseNativeSession,
  normalizedDisplayName,
  requiresPrivateCa,
} from '../security/GatewayPolicy'
import { CertificateTrust } from '../security/CertificateTrust'
import { PairedDevice } from './PairingModels'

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

/** Owns native request cancellation; an old callback can never save a credential. */
export class GatewayClient {
  private requests: Set<http.HttpRequest> = new Set<http.HttpRequest>()

  cancelAll(): void {
    for (const request of this.requests) request.destroy()
    this.requests.clear()
  }

  private async request(origin: GatewayOrigin, path: string, body: string | null, caPath: string, bootstrap: boolean): Promise<http.HttpResponse> {
    if (path !== '/mobile-access/ca.cer' && path !== '/mobile-access/auth/native-pair' &&
      path !== '/mobile-access/auth/native-renew' && path !== '/mobile-access/auth/native-probe') {
      throw new GatewayError('INVALID_RESPONSE')
    }
    if (bootstrap && path !== '/mobile-access/ca.cer') throw new GatewayError('INVALID_RESPONSE')
    const request: http.HttpRequest = http.createHttp()
    this.requests.add(request)
    try {
      const options: http.HttpRequestOptions = {
        method: body === null ? http.RequestMethod.GET : http.RequestMethod.POST,
        expectDataType: path === '/mobile-access/ca.cer' ? http.HttpDataType.ARRAY_BUFFER : http.HttpDataType.STRING,
        usingCache: false,
        usingProxy: false,
        connectTimeout: origin.host.includes(':') || origin.host.includes('.') ? 10000 : 5000,
        readTimeout: 30000,
        maxLimit: path === '/mobile-access/ca.cer' ? 16385 : 40960,
        header: {
          'Accept': path === '/mobile-access/ca.cer' ? 'application/pkix-cert, application/octet-stream' : 'application/json',
          'Content-Type': 'application/json',
          'Origin': origin.serialized,
          'Sec-Fetch-Site': 'same-origin',
          'X-DSH-Mobile-Capabilities': 'installation-id',
        },
      }
      if (body !== null) options.extraData = body
      if (caPath.length > 0 && !bootstrap) options.caPath = caPath
      // API 18+: only the fixed public CA endpoint may bootstrap without trust.
      // No device or pairing credential is sent on this request.
      if (bootstrap) options.remoteValidation = 'skip'
      const response: http.HttpResponse = await request.request(origin.serialized + path, options)
      if (response.responseCode >= 300 && response.responseCode < 400) throw new GatewayError('INVALID_RESPONSE')
      return response
    } catch (error) {
      const failure: BusinessError = error as BusinessError
      if (failure.code === 2300028) throw new GatewayError('TIMEOUT')
      if (failure.code === 2300058 || failure.code === 2300060 || failure.code === 2300077) throw new GatewayError('TLS')
      if (error instanceof GatewayError) throw error
      throw new GatewayError('NETWORK')
    } finally {
      this.requests.delete(request)
      request.destroy()
    }
  }

  private async responseError(response: http.HttpResponse): Promise<never> {
    let code: string = ''
    try {
      if (typeof response.result === 'string' && response.result.length <= 8192) {
        const parsed: Record<string, Object> = JSON.parse(response.result) as Record<string, Object>
        if (typeof parsed.error === 'string') code = parsed.error
      }
    } catch (_) {
      // An invalid error body never downgrades TLS or turns a network failure into revocation.
    }
    throw new GatewayError(authFailureKind(response.responseCode, code))
  }

  private async caFile(context: common.UIAbilityContext, caPem: string): Promise<string> {
    if (caPem.length === 0) return ''
    const path: string = context.filesDir + '/paired-gateway-ca.pem'
    const file: fs.File = fs.openSync(path, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.READ_WRITE)
    try {
      fs.writeSync(file.fd, caPem)
    } finally {
      fs.closeSync(file)
    }
    return path
  }

  private async fetchCa(origin: GatewayOrigin): Promise<Uint8Array | null> {
    const response: http.HttpResponse = await this.request(origin, '/mobile-access/ca.cer', null, '', true)
    if (response.responseCode === 404) return null
    if (response.responseCode !== 200 || !(response.result instanceof ArrayBuffer)) throw new GatewayError('INVALID_RESPONSE')
    const bytes: Uint8Array = new Uint8Array(response.result)
    if (bytes.length > 16384) throw new GatewayError('INVALID_RESPONSE')
    return bytes
  }

  async pair(context: common.UIAbilityContext, target: PairingTarget, requestedName: string, savedCaPem: string): Promise<PairResult> {
    const der: Uint8Array | null = await this.fetchCa(target.origin)
    let caPem: string = ''
    if (der !== null) {
      const validated: string | null = await CertificateTrust.validatePairingCa(der, target.instanceId)
      if (validated === null) throw new GatewayError('IDENTITY_MISMATCH')
      caPem = validated
    } else if (requiresPrivateCa(target) || savedCaPem.length > 0) {
      // A missing CA never silently removes an existing pin or a dsh2 requirement.
      throw new GatewayError('IDENTITY_MISMATCH')
    }
    const caPath: string = await this.caFile(context, caPem)
    const body: string = JSON.stringify({ token: target.token, label: 'DeepSeek Harness HarmonyOS' })
    const response: http.HttpResponse = await this.request(target.origin, '/mobile-access/auth/native-pair', body, caPath, false)
    if (response.responseCode !== 201) await this.responseError(response)
    this.requireJson(response)
    const session: NativeSession = this.parseSession(response, target.instanceId, true)
    if (session.deviceToken === null || session.deviceExpiresAt === null) throw new GatewayError('INVALID_RESPONSE')
    const displayName: string = normalizedDisplayName(requestedName) ?? target.origin.host
    return {
      device: {
        instanceId: target.instanceId,
        installationId: session.installationId,
        deviceId: session.deviceId,
        displayName,
        origin: target.origin,
        deviceToken: session.deviceToken,
        expiresAt: session.deviceExpiresAt,
        caPem,
        lastDocumentPath: '/',
        status: 'REACHABLE',
      },
      session,
    }
  }

  async renew(context: common.UIAbilityContext, device: PairedDevice): Promise<NativeSession> {
    if (device.caPem.length > 0 && !await CertificateTrust.validateStoredCa(device.caPem, device.instanceId, new Date())) {
      throw new GatewayError('TLS')
    }
    const caPath: string = await this.caFile(context, device.caPem)
    const response: http.HttpResponse = await this.request(device.origin, '/mobile-access/auth/native-renew', JSON.stringify({ deviceToken: device.deviceToken }), caPath, false)
    if (response.responseCode !== 200) await this.responseError(response)
    this.requireJson(response)
    return this.parseSession(response, device.instanceId, false)
  }

  async probe(context: common.UIAbilityContext, device: PairedDevice): Promise<ProbeResult> {
    const caPath: string = await this.caFile(context, device.caPem)
    const response: http.HttpResponse = await this.request(device.origin, '/mobile-access/auth/native-probe', JSON.stringify({ deviceToken: device.deviceToken }), caPath, false)
    if (response.responseCode !== 200) await this.responseError(response)
    this.requireJson(response)
    if (typeof response.result !== 'string' || response.result.length > 32768) throw new GatewayError('INVALID_RESPONSE')
    try {
      const value: Record<string, Object> = JSON.parse(response.result) as Record<string, Object>
      const keys: string[] = Object.keys(value).filter((key) => key !== 'installationId').sort()
      if (keys.join(',') !== 'deviceExpiresAt,deviceId,instanceId') throw new Error('invalid_response')
      if (value.instanceId !== device.instanceId || value.deviceId !== device.deviceId || typeof value.deviceExpiresAt !== 'number' ||
        !Number.isSafeInteger(value.deviceExpiresAt) || value.deviceExpiresAt <= Date.now()) throw new Error('invalid_response')
      if (value.installationId !== undefined && (typeof value.installationId !== 'string' || !/^[a-f0-9]{64}$/.test(value.installationId))) throw new Error('invalid_response')
      return { deviceId: device.deviceId, expiresAt: value.deviceExpiresAt, installationId: value.installationId === undefined ? null : value.installationId }
    } catch (_) {
      throw new GatewayError('INVALID_RESPONSE')
    }
  }

  private requireJson(response: http.HttpResponse): void {
    const headers: Record<string, Object> = response.header as Record<string, Object>
    const contentType: Object = headers['content-type']
    if (typeof contentType !== 'string' || contentType.split(';')[0].trim().toLowerCase() !== 'application/json') {
      throw new GatewayError('INVALID_RESPONSE')
    }
  }

  private parseSession(response: http.HttpResponse, expectedId: string, requireCredential: boolean): NativeSession {
    if (typeof response.result !== 'string') throw new GatewayError('INVALID_RESPONSE')
    try {
      return parseNativeSession(response.result, expectedId, requireCredential, Date.now())
    } catch (_) {
      throw new GatewayError('INVALID_RESPONSE')
    }
  }
}
