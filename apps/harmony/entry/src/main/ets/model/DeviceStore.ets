import { preferences } from '@kit.ArkData'
import { huks } from '@kit.UniversalKeystoreKit'
import { cryptoFramework } from '@kit.CryptoArchitectureKit'
import { util } from '@kit.ArkTS'
import { common } from '@kit.AbilityKit'
import { normalizedDisplayName, normalizeOrigin } from '../security/GatewayPolicy'
import { CertificateTrust } from '../security/CertificateTrust'
import { SerialQueue } from '../security/SerialQueue'
import { DeviceStatus, PairedDevice, safeDocumentPath } from './PairingModels'

const KEY_ALIAS: string = 'dsh_mobile_harmony_devices_v1'
const STORE_KEY: string = 'encrypted_devices_v1'
const MAX_DEVICES: number = 64

export class DeviceStorageUnavailable extends Error {}

export class DeviceStore {
  private store: preferences.Preferences
  private queue: SerialQueue = new SerialQueue()

  constructor(context: common.UIAbilityContext) {
    this.store = preferences.getPreferencesSync(context, { name: 'paired_devices' })
  }

  private async ensureKey(): Promise<void> {
    const options: huks.HuksOptions = { properties: [] }
    if (await huks.isKeyItemExist(KEY_ALIAS, options)) return
    await huks.generateKeyItem(KEY_ALIAS, {
      properties: [
        { tag: huks.HuksTag.HUKS_TAG_ALGORITHM, value: huks.HuksKeyAlg.HUKS_ALG_AES },
        { tag: huks.HuksTag.HUKS_TAG_KEY_SIZE, value: huks.HuksKeySize.HUKS_AES_KEY_SIZE_256 },
        {
          tag: huks.HuksTag.HUKS_TAG_PURPOSE,
          value: huks.HuksKeyPurpose.HUKS_KEY_PURPOSE_ENCRYPT | huks.HuksKeyPurpose.HUKS_KEY_PURPOSE_DECRYPT,
        },
        { tag: huks.HuksTag.HUKS_TAG_BLOCK_MODE, value: huks.HuksCipherMode.HUKS_MODE_GCM },
        { tag: huks.HuksTag.HUKS_TAG_PADDING, value: huks.HuksKeyPadding.HUKS_PADDING_NONE },
      ],
    })
  }

  private parameters(purpose: number, nonce: Uint8Array, aead?: Uint8Array): huks.HuksParam[] {
    const result: huks.HuksParam[] = [
      { tag: huks.HuksTag.HUKS_TAG_ALGORITHM, value: huks.HuksKeyAlg.HUKS_ALG_AES },
      { tag: huks.HuksTag.HUKS_TAG_KEY_SIZE, value: huks.HuksKeySize.HUKS_AES_KEY_SIZE_256 },
      { tag: huks.HuksTag.HUKS_TAG_PURPOSE, value: purpose },
      { tag: huks.HuksTag.HUKS_TAG_BLOCK_MODE, value: huks.HuksCipherMode.HUKS_MODE_GCM },
      { tag: huks.HuksTag.HUKS_TAG_PADDING, value: huks.HuksKeyPadding.HUKS_PADDING_NONE },
      { tag: huks.HuksTag.HUKS_TAG_NONCE, value: nonce },
    ]
    if (aead !== undefined) result.push({ tag: huks.HuksTag.HUKS_TAG_AE_TAG, value: aead })
    return result
  }

  private async encrypt(plainText: string): Promise<string> {
    await this.ensureKey()
    const nonce: Uint8Array = cryptoFramework.createRandom().generateRandomSync(12).data
    const options: huks.HuksOptions = {
      properties: this.parameters(huks.HuksKeyPurpose.HUKS_KEY_PURPOSE_ENCRYPT, nonce),
      inData: new util.TextEncoder().encodeInto(plainText),
    }
    const handle: huks.HuksHandle = await huks.initSession(KEY_ALIAS, options)
    const encrypted: huks.HuksReturnResult = await huks.finishSession(handle.handle, options)
    if (encrypted.outData === undefined) throw new DeviceStorageUnavailable()
    return 'v1.' + util.Base64Helper.encodeToStringSync(nonce) + '.' + util.Base64Helper.encodeToStringSync(encrypted.outData)
  }

  private async decrypt(envelope: string): Promise<string> {
    if (envelope.length > 512 * 1024) throw new DeviceStorageUnavailable()
    const parts: string[] = envelope.split('.')
    if (parts.length !== 3 || parts[0] !== 'v1') throw new DeviceStorageUnavailable()
    const nonce: Uint8Array = util.Base64Helper.decodeSync(parts[1])
    const encrypted: Uint8Array = util.Base64Helper.decodeSync(parts[2])
    if (nonce.length !== 12 || encrypted.length < 17) throw new DeviceStorageUnavailable()
    const options: huks.HuksOptions = {
      properties: this.parameters(huks.HuksKeyPurpose.HUKS_KEY_PURPOSE_DECRYPT, nonce, encrypted.slice(encrypted.length - 16)),
      inData: encrypted.slice(0, encrypted.length - 16),
    }
    const handle: huks.HuksHandle = await huks.initSession(KEY_ALIAS, options)
    const plain: huks.HuksReturnResult = await huks.finishSession(handle.handle, options)
    if (plain.outData === undefined) throw new DeviceStorageUnavailable()
    return util.TextDecoder.create('utf-8').decodeWithStream(plain.outData)
  }

  private async parseDevice(value: Object): Promise<PairedDevice> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new DeviceStorageUnavailable()
    const row: Record<string, Object> = value as Record<string, Object>
    const required: string[] = ['instanceId', 'deviceId', 'displayName', 'origin', 'deviceToken', 'expiresAt', 'caPem', 'lastDocumentPath', 'status']
    for (const key of required) if (row[key] === undefined) throw new DeviceStorageUnavailable()
    if (typeof row.instanceId !== 'string' || !/^[a-f0-9]{64}$/.test(row.instanceId) ||
      typeof row.deviceId !== 'string' || !/^[a-f0-9]{32}$/.test(row.deviceId) ||
      typeof row.deviceToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(row.deviceToken) ||
      typeof row.displayName !== 'string' || normalizedDisplayName(row.displayName) !== row.displayName ||
      typeof row.origin !== 'string' || normalizeOrigin(row.origin)?.serialized !== row.origin ||
      typeof row.expiresAt !== 'number' || !Number.isSafeInteger(row.expiresAt) || row.expiresAt <= 0 ||
      typeof row.caPem !== 'string' || typeof row.lastDocumentPath !== 'string' ||
      typeof row.status !== 'string' || ['UNKNOWN', 'REACHABLE', 'UNREACHABLE', 'REVOKED', 'EXPIRED'].indexOf(row.status) < 0) {
      throw new DeviceStorageUnavailable()
    }
    const installationId: string | null = row.installationId === undefined ? null : row.installationId as string
    if (installationId !== null && !/^[a-f0-9]{64}$/.test(installationId)) throw new DeviceStorageUnavailable()
    if (row.caPem.length > 0 && await CertificateTrust.validatePairingCa(CertificateTrust.derFromPem(row.caPem) ?? new Uint8Array(), row.instanceId) === null) {
      // A malformed or expired CA never becomes a fresh credential. Retain the
      // record for explicit repair/removal, rather than overwriting the store.
      if (CertificateTrust.derFromPem(row.caPem) === null) throw new DeviceStorageUnavailable()
    }
    return {
      instanceId: row.instanceId,
      installationId,
      deviceId: row.deviceId,
      displayName: row.displayName,
      origin: normalizeOrigin(row.origin)!,
      deviceToken: row.deviceToken,
      expiresAt: row.expiresAt,
      caPem: row.caPem,
      lastDocumentPath: safeDocumentPath(row.lastDocumentPath),
      status: row.status as DeviceStatus,
    }
  }

  async load(): Promise<PairedDevice[]> {
    return this.queue.run(() => this.loadUnlocked())
  }

  private async loadUnlocked(): Promise<PairedDevice[]> {
    try {
      const encrypted: preferences.ValueType = await this.store.get(STORE_KEY, '')
      if (typeof encrypted !== 'string') throw new DeviceStorageUnavailable()
      if (encrypted.length === 0) return []
      const payload: Object = JSON.parse(await this.decrypt(encrypted)) as Object
      if (!Array.isArray(payload) || payload.length > MAX_DEVICES) throw new DeviceStorageUnavailable()
      const devices: PairedDevice[] = []
      for (const row of payload) {
        const device: PairedDevice = await this.parseDevice(row as Object)
        if (devices.some((existing) => existing.instanceId === device.instanceId)) throw new DeviceStorageUnavailable()
        devices.push(device)
      }
      return devices
    } catch (error) {
      if (error instanceof DeviceStorageUnavailable) throw error
      throw new DeviceStorageUnavailable()
    }
  }

  private async saveAllUnlocked(devices: PairedDevice[]): Promise<void> {
    if (devices.length > MAX_DEVICES) throw new DeviceStorageUnavailable()
    const serialized: string = JSON.stringify(devices)
    const encrypted: string = await this.encrypt(serialized)
    await this.store.put(STORE_KEY, encrypted)
    await this.store.flush()
  }

  async upsert(device: PairedDevice): Promise<void> {
    return this.queue.run(async () => {
      const current: PairedDevice[] = await this.loadUnlocked()
      const index: number = current.findIndex((row) => row.instanceId === device.instanceId)
      if (index >= 0) current[index] = device
      else current.push(device)
      await this.saveAllUnlocked(current)
    })
  }

  async remove(instanceId: string): Promise<void> {
    return this.queue.run(async () => {
      const current: PairedDevice[] = await this.loadUnlocked()
      await this.saveAllUnlocked(current.filter((row) => row.instanceId !== instanceId))
    })
  }
}
