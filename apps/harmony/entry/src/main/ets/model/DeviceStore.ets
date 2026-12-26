import { preferences } from '@kit.ArkData'
import { huks } from '@kit.UniversalKeystoreKit'
import { cryptoFramework } from '@kit.CryptoArchitectureKit'
import { util } from '@kit.ArkTS'
import { common } from '@kit.AbilityKit'
import { CertificateTrust } from '../security/CertificateTrust'
import {
  addPendingCookieOriginList,
  clearPendingCookieHostList,
  normalizePendingCookieOrigins,
  removePendingCookieOriginList,
} from '../security/GatewayPolicy'
import { SerialQueue } from '../security/SerialQueue'
import {
  copyDevice,
  decodeDevice,
  deviceKey,
  DeviceStatus,
  encodeDevices,
  moveDeviceToTop,
  moveDeviceUp,
  PairedDevice,
  renameDevice,
  safeDocumentPath,
  sameCredential,
} from './PairingModels'

const KEY_ALIAS: string = 'dsh_mobile_harmony_devices_v1'
const STORE_KEY: string = 'encrypted_devices_v1'
const PENDING_COOKIE_ORIGINS_KEY: string = 'pending_cookie_origins_v1'
const MAX_DEVICES: number = 64
const MAX_PENDING_COOKIE_ORIGINS: number = 64
const MAX_ENVELOPE_LENGTH: number = 512 * 1024
const BASE64: util.Base64Helper = new util.Base64Helper()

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

  private async runSession(options: huks.HuksOptions): Promise<Uint8Array> {
    const initOptions: huks.HuksOptions = { properties: options.properties }
    const session: huks.HuksSessionHandle = await huks.initSession(KEY_ALIAS, initOptions)
    let finished: boolean = false
    try {
      const result: huks.HuksReturnResult = await huks.finishSession(session.handle, options)
      finished = true
      if (result.outData === undefined) throw new DeviceStorageUnavailable()
      return result.outData
    } finally {
      if (!finished) {
        try {
          await huks.abortSession(session.handle, initOptions)
        } catch (_) {
          // Preserve the primary crypto/storage error if session abort also fails.
        }
      }
    }
  }

  private async encrypt(plainText: string): Promise<string> {
    if (plainText.length > MAX_ENVELOPE_LENGTH) throw new DeviceStorageUnavailable()
    await this.ensureKey()
    const nonce: Uint8Array = cryptoFramework.createRandom().generateRandomSync(12).data
    const plainBytes: Uint8Array = new util.TextEncoder().encodeInto(plainText)
    if (plainBytes.byteLength > MAX_ENVELOPE_LENGTH) throw new DeviceStorageUnavailable()
    const options: huks.HuksOptions = {
      properties: this.parameters(huks.HuksKeyPurpose.HUKS_KEY_PURPOSE_ENCRYPT, nonce),
      inData: plainBytes,
    }
    const encrypted: Uint8Array = await this.runSession(options)
    const envelope: string = 'v1.' + BASE64.encodeToStringSync(nonce) + '.' + BASE64.encodeToStringSync(encrypted)
    if (envelope.length > MAX_ENVELOPE_LENGTH) throw new DeviceStorageUnavailable()
    return envelope
  }

  private async decrypt(envelope: string): Promise<string> {
    if (envelope.length > MAX_ENVELOPE_LENGTH) throw new DeviceStorageUnavailable()
    const parts: string[] = envelope.split('.')
    if (parts.length !== 3 || parts[0] !== 'v1') throw new DeviceStorageUnavailable()
    const nonce: Uint8Array = BASE64.decodeSync(parts[1])
    const encrypted: Uint8Array = BASE64.decodeSync(parts[2])
    if (nonce.length !== 12 || encrypted.length < 17) throw new DeviceStorageUnavailable()
    const options: huks.HuksOptions = {
      properties: this.parameters(huks.HuksKeyPurpose.HUKS_KEY_PURPOSE_DECRYPT, nonce, encrypted.slice(encrypted.length - 16)),
      inData: encrypted.slice(0, encrypted.length - 16),
    }
    const plain: Uint8Array = await this.runSession(options)
    return util.TextDecoder.create('utf-8').decodeToString(plain)
  }

  async load(): Promise<PairedDevice[]> {
    return this.queue.run(() => this.loadUnlocked())
  }

  private async loadUnlocked(): Promise<PairedDevice[]> {
    try {
      const encrypted: preferences.ValueType = await this.store.get(STORE_KEY, '')
      if (typeof encrypted !== 'string') throw new DeviceStorageUnavailable()
      if (encrypted.length === 0) return []
      const payload: Object[] = JSON.parse(await this.decrypt(encrypted)) as Object[]
      if (!Array.isArray(payload) || payload.length > MAX_DEVICES) throw new DeviceStorageUnavailable()
      const devices: PairedDevice[] = []
      const seenKeys: Set<string> = new Set<string>()
      for (const row of payload) {
        const device: PairedDevice | null = decodeDevice(row)
        // Expired pins stay readable for removal. Renewal checks validity and fingerprint
        // before using one; loading the list only checks the persisted encoding.
        if (device === null || (device.caPem.length > 0 && CertificateTrust.derFromPem(device.caPem) === null)) {
          throw new DeviceStorageUnavailable()
        }
        const key: string = deviceKey(device)
        if (seenKeys.has(key)) throw new DeviceStorageUnavailable()
        seenKeys.add(key)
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
    const seenKeys: Set<string> = new Set<string>()
    for (const device of devices) {
      const key: string = deviceKey(device)
      if (seenKeys.has(key)) throw new DeviceStorageUnavailable()
      seenKeys.add(key)
      if (device.caPem.length > 0 && CertificateTrust.derFromPem(device.caPem) === null) {
        throw new DeviceStorageUnavailable()
      }
    }
    const serialized: string = encodeDevices(devices)
    const encrypted: string = await this.encrypt(serialized)
    if (encrypted.length > MAX_ENVELOPE_LENGTH) throw new DeviceStorageUnavailable()
    await this.store.put(STORE_KEY, encrypted)
    await this.store.flush()
  }

  private async loadPendingCookieOriginsUnlocked(): Promise<string[]> {
    try {
      const encrypted: preferences.ValueType = await this.store.get(PENDING_COOKIE_ORIGINS_KEY, '')
      if (typeof encrypted !== 'string') throw new DeviceStorageUnavailable()
      if (encrypted.length === 0) return []
      const payload: Object = JSON.parse(await this.decrypt(encrypted)) as Object
      return normalizePendingCookieOrigins(payload, MAX_PENDING_COOKIE_ORIGINS)
    } catch (error) {
      if (error instanceof DeviceStorageUnavailable) throw error
      throw new DeviceStorageUnavailable()
    }
  }

  private async savePendingCookieOriginsUnlocked(origins: string[]): Promise<void> {
    const normalized: string[] = normalizePendingCookieOrigins(origins as Object, MAX_PENDING_COOKIE_ORIGINS)
    if (normalized.length === 0) {
      await this.store.put(PENDING_COOKIE_ORIGINS_KEY, '')
      await this.store.flush()
      return
    }
    const serialized: string = JSON.stringify(normalized)
    const encrypted: string = await this.encrypt(serialized)
    if (encrypted.length > MAX_ENVELOPE_LENGTH) throw new DeviceStorageUnavailable()
    await this.store.put(PENDING_COOKIE_ORIGINS_KEY, encrypted)
    await this.store.flush()
  }

  async loadPendingCookieOrigins(): Promise<string[]> {
    return this.queue.run(() => this.loadPendingCookieOriginsUnlocked())
  }

  async addPendingCookieOrigin(originSerialized: string): Promise<string[]> {
    return this.queue.run(async () => {
      const current: string[] = await this.loadPendingCookieOriginsUnlocked()
      const next: string[] = addPendingCookieOriginList(current, originSerialized, MAX_PENDING_COOKIE_ORIGINS)
      if (next.length !== current.length || next.some((item: string, index: number) => item !== current[index])) {
        await this.savePendingCookieOriginsUnlocked(next)
      }
      return next
    })
  }

  async removePendingCookieOrigins(origins: string[]): Promise<string[]> {
    return this.queue.run(async () => {
      const current: string[] = await this.loadPendingCookieOriginsUnlocked()
      const next: string[] = removePendingCookieOriginList(current, origins)
      if (next.length !== current.length) {
        await this.savePendingCookieOriginsUnlocked(next)
      }
      return next
    })
  }

  async clearPendingCookieOriginsForHost(host: string): Promise<string[]> {
    return this.queue.run(async () => {
      const current: string[] = await this.loadPendingCookieOriginsUnlocked()
      const next: string[] = clearPendingCookieHostList(current, host)
      if (next.length !== current.length) {
        await this.savePendingCookieOriginsUnlocked(next)
      }
      return next
    })
  }

  async saveOrdered(devices: PairedDevice[]): Promise<void> {
    return this.queue.run(async () => {
      await this.saveAllUnlocked(devices)
    })
  }

  async renameByKey(key: string, rawName: string): Promise<PairedDevice[] | null> {
    return this.queue.run(async () => {
      const current: PairedDevice[] = await this.loadUnlocked()
      if (!current.some((row) => deviceKey(row) === key)) return null
      const next: PairedDevice[] | null = renameDevice(current, key, rawName)
      if (next === null) return null
      await this.saveAllUnlocked(next)
      return next
    })
  }

  async moveUpByKey(key: string): Promise<PairedDevice[]> {
    return this.queue.run(async () => {
      const current: PairedDevice[] = await this.loadUnlocked()
      const next: PairedDevice[] = moveDeviceUp(current, key)
      if (next.some((row, index) => deviceKey(row) !== deviceKey(current[index]))) {
        await this.saveAllUnlocked(next)
      }
      return next
    })
  }

  async moveToTopByKey(key: string): Promise<PairedDevice[]> {
    return this.queue.run(async () => {
      const current: PairedDevice[] = await this.loadUnlocked()
      const next: PairedDevice[] = moveDeviceToTop(current, key)
      if (next.some((row, index) => deviceKey(row) !== deviceKey(current[index]))) {
        await this.saveAllUnlocked(next)
      }
      return next
    })
  }

  async insertIfAbsent(device: PairedDevice): Promise<boolean> {
    return this.queue.run(async () => {
      const current: PairedDevice[] = await this.loadUnlocked()
      const targetKey: string = deviceKey(device)
      if (current.some((row) => deviceKey(row) === targetKey)) return false
      current.push(device)
      await this.saveAllUnlocked(current)
      return true
    })
  }

  async updateStatusIfSameCredential(
    device: PairedDevice,
    status: DeviceStatus,
    expiresAt: number | null,
    installationId: string | null,
  ): Promise<boolean> {
    return this.queue.run(async () => {
      const current: PairedDevice[] = await this.loadUnlocked()
      const targetKey: string = deviceKey(device)
      const index: number = current.findIndex((row) => deviceKey(row) === targetKey)
      if (index < 0 || !sameCredential(current[index], device)) return false
      const updated: PairedDevice = copyDevice(current[index])
      updated.status = status
      if (expiresAt !== null) updated.expiresAt = expiresAt
      if (installationId !== null) updated.installationId = installationId
      current[index] = updated
      await this.saveAllUnlocked(current)
      return true
    })
  }

  async updateLastDocumentPath(device: PairedDevice, docPath: string): Promise<boolean> {
    return this.queue.run(async () => {
      const current: PairedDevice[] = await this.loadUnlocked()
      const targetKey: string = deviceKey(device)
      const index: number = current.findIndex((row) => deviceKey(row) === targetKey)
      if (index < 0 || !sameCredential(current[index], device)) return false
      const cleaned: string = safeDocumentPath(docPath)
      if (current[index].lastDocumentPath === cleaned) return false
      const updated: PairedDevice = copyDevice(current[index])
      updated.lastDocumentPath = cleaned
      current[index] = updated
      await this.saveAllUnlocked(current)
      return true
    })
  }

  async updateAfterBridgeRenew(
    device: PairedDevice,
    installationId: string | null,
    lastConnectedAt: number,
  ): Promise<PairedDevice | null> {
    return this.queue.run(async () => {
      const current: PairedDevice[] = await this.loadUnlocked()
      const targetKey: string = deviceKey(device)
      const index: number = current.findIndex((row) => deviceKey(row) === targetKey)
      if (index < 0 || !sameCredential(current[index], device)) return null
      const updated: PairedDevice = copyDevice(current[index])
      updated.installationId = installationId
      updated.status = 'REACHABLE'
      updated.lastConnectedAt = lastConnectedAt
      current[index] = updated
      await this.saveAllUnlocked(current)
      return updated
    })
  }

  async upsert(device: PairedDevice): Promise<void> {
    return this.queue.run(async () => {
      const current: PairedDevice[] = await this.loadUnlocked()
      const targetKey: string = deviceKey(device)
      const index: number = current.findIndex((row) => deviceKey(row) === targetKey)
      if (index >= 0) current[index] = device
      else current.push(device)
      await this.saveAllUnlocked(current)
    })
  }

  async remove(key: string): Promise<void> {
    return this.queue.run(async () => {
      const current: PairedDevice[] = await this.loadUnlocked()
      await this.saveAllUnlocked(current.filter((row) => deviceKey(row) !== key))
    })
  }
}
