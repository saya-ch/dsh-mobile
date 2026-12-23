import { cert } from '@kit.DeviceCertificateKit'
import { cryptoFramework } from '@kit.CryptoArchitectureKit'
import { util } from '@kit.ArkTS'

const BASE64: util.Base64Helper = new util.Base64Helper()

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false
  let difference: number = 0
  for (let index: number = 0; index < left.length; index++) difference |= left[index] ^ right[index]
  return difference === 0
}

function asn1Date(now: Date): string {
  const part = (value: number): string => value.toString().padStart(2, '0')
  return now.getUTCFullYear().toString() + part(now.getUTCMonth() + 1) + part(now.getUTCDate()) +
    part(now.getUTCHours()) + part(now.getUTCMinutes()) + part(now.getUTCSeconds()) + 'Z'
}

export class CertificateTrust {
  static derFromPem(pem: string): Uint8Array | null {
    if (pem.length > 32768) return null
    const body: string = pem.replace('-----BEGIN CERTIFICATE-----', '').replace('-----END CERTIFICATE-----', '').replace(/\s/g, '')
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return null
    try {
      const der: Uint8Array = BASE64.decodeSync(body)
      return der.length > 0 && der.length <= 16384 ? der : null
    } catch (_) {
      return null
    }
  }

  static pemFromDer(der: Uint8Array): string {
    const encoded: string = BASE64.encodeToStringSync(der)
    const lines: string[] = []
    for (let offset: number = 0; offset < encoded.length; offset += 64) lines.push(encoded.substring(offset, offset + 64))
    return '-----BEGIN CERTIFICATE-----\n' + lines.join('\n') + '\n-----END CERTIFICATE-----\n'
  }

  private static async fingerprint(der: Uint8Array): Promise<string> {
    const digest: cryptoFramework.Md = cryptoFramework.createMd('SHA256')
    await digest.update({ data: der })
    const bytes: Uint8Array = (await digest.digest()).data
    const alphabet: string = '0123456789abcdef'
    let result: string = ''
    for (const byte of bytes) result += alphabet[byte >>> 4] + alphabet[byte & 15]
    return result
  }

  /** A pairing key authenticates this CA, never the bootstrap transport. */
  static async validatePairingCa(der: Uint8Array, instanceId: string): Promise<string | null> {
    try {
      if (der.length === 0 || der.length > 16384 || !/^[a-f0-9]{64}$/.test(instanceId)) return null
      const anchor: cert.X509Cert = await cert.createX509Cert({ data: der, encodingFormat: cert.EncodingFormat.FORMAT_DER })
      if (anchor.getBasicConstraints() < 0 || !sameBytes(anchor.getSubjectName().data, anchor.getIssuerName().data)) return null
      anchor.checkValidityWithDate(asn1Date(new Date()))
      await anchor.verify(anchor.getPublicKey())
      if (await CertificateTrust.fingerprint(der) !== instanceId) return null
      return CertificateTrust.pemFromDer(der)
    } catch (_) {
      return null
    }
  }

  /** An expired record stays readable for repair/removal, but cannot open a session. */
  static async validateStoredCa(pem: string, instanceId: string, now: Date): Promise<boolean> {
    const der: Uint8Array | null = CertificateTrust.derFromPem(pem)
    if (der === null) return false
    try {
      const anchor: cert.X509Cert = await cert.createX509Cert({ data: der, encodingFormat: cert.EncodingFormat.FORMAT_DER })
      if (anchor.getBasicConstraints() < 0 || !sameBytes(anchor.getSubjectName().data, anchor.getIssuerName().data)) return false
      anchor.checkValidityWithDate(asn1Date(now))
      await anchor.verify(anchor.getPublicKey())
      return await CertificateTrust.fingerprint(der) === instanceId
    } catch (_) {
      return false
    }
  }

  /** RCP ValidationCallback receives PEM and/or parsed certificates; accept either shape. */
  static async verifyRcpChain(pemCerts: string[] | undefined, x509Certs: cert.X509Cert[] | undefined,
    originHost: string, caPem: string): Promise<boolean> {
    if (pemCerts !== undefined && pemCerts.length > 6 || x509Certs !== undefined && x509Certs.length > 6) return false
    const chain: Uint8Array[] = []
    if (pemCerts !== undefined) {
      for (const pem of pemCerts) {
        const der: Uint8Array | null = CertificateTrust.derFromPem(pem)
        if (der === null) return false
        chain.push(der)
      }
    } else if (x509Certs !== undefined) {
      try {
        for (const item of x509Certs) chain.push((await item.getEncoded()).data)
      } catch (_) {
        return false
      }
    }
    return CertificateTrust.verifyWebChain(chain, originHost, caPem)
  }

  /**
   * Verify an Untrusted-only ArkWeb exception against the saved trust anchor.
   * Other SSL errors never reach this function; it never grants a generic bypass.
   */
  static async verifyWebChain(chainData: Array<Uint8Array> | undefined, originHost: string, caPem: string): Promise<boolean> {
    if (chainData === undefined || chainData.length < 1 || chainData.length > 6 || caPem.length === 0) return false
    const der: Uint8Array | null = CertificateTrust.derFromPem(caPem)
    if (der === null) return false
    try {
      const certificates: cert.X509Cert[] = []
      for (const bytes of chainData) {
        if (bytes.length === 0 || bytes.length > 16384) return false
        certificates.push(await cert.createX509Cert({ data: bytes, encodingFormat: cert.EncodingFormat.FORMAT_DER }))
      }
      const anchor: cert.X509Cert = await cert.createX509Cert({ data: der, encodingFormat: cert.EncodingFormat.FORMAT_DER })
      if (certificates[0].getBasicConstraints() >= 0) return false
      // The callback may omit the root or an intermediate. Building the chain
      // with only this explicit trust anchor validates either representation.
      const chain: cert.X509CertChain = cert.createX509CertChain(certificates)
      await chain.validate({
        date: asn1Date(new Date()),
        trustAnchors: [{ CACert: anchor }],
        policy: cert.ValidationPolicyType.VALIDATION_POLICY_TYPE_SSL,
        sslHostname: originHost,
      })
      return true
    } catch (_) {
      return false
    }
  }
}
