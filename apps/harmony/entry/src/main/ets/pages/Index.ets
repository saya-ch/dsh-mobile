import { common } from '@kit.AbilityKit'
import { scanBarcode, scanCore } from '@kit.ScanKit'
import { i18n } from '@kit.LocalizationKit'
import { applyAppColorMode } from '../entryability/EntryAbility'
import { GatewayClient, GatewayError } from '../model/GatewayClient'
import { DeviceStorageUnavailable, DeviceStore } from '../model/DeviceStore'
import {
  copyDevice,
  deviceKey,
  DeviceStatus,
  deviceUsable,
  PairedDevice,
  safeDocumentPath,
  sameCredential,
  selectStartupDevice,
} from '../model/PairingModels'
import {
  AppLanguage,
  AppSettings,
  clampDisplayScale,
  DEFAULT_DISPLAY_SCALE,
  defaultSettings,
  languageToSystemTag,
  ThemeMode,
} from '../model/SettingsModels'
import { SettingsStore } from '../model/SettingsStore'
import { SessionCookies } from '../model/SessionCookies'
import { LanDiscovery } from '../model/LanDiscovery'
import { ClientLog } from '../model/ClientLog'
import { GatewayWebPage } from '../view/GatewayWebPage'
import { HomeView } from '../view/HomeView'
import { PairView } from '../view/PairView'
import { SettingsView } from '../view/SettingsView'
import {
  canAutoRenewSession,
  DiscoveredGateway,
  GatewayOrigin,
  normalizedDisplayName,
  normalizeOrigin,
  PairingTarget,
  parsePairingTarget,
} from '../security/GatewayPolicy'
import { OperationGate } from '../security/OperationGate'

const POLL_INTERVAL_MS: number = 15000
const UNDO_TIMEOUT_MS: number = 5000

@CustomDialog
struct RenameDeviceDialog {
  controller: CustomDialogController
  initialName: string = ''
  onConfirm: (name: string) => void = (_name: string) => {}
  @State draftName: string = ''
  @State invalid: boolean = false

  aboutToAppear(): void {
    this.draftName = this.initialName
  }

  build() {
    Column({ space: 14 }) {
      Text($r('app.string.rename_title'))
        .fontSize(18)
        .fontWeight(FontWeight.Medium)
        .fontColor($r('app.color.text_primary'))
        .width('100%')
      TextInput({ text: this.draftName, placeholder: $r('app.string.rename_placeholder') })
        .height(44)
        .maxLength(32)
        .fontSize(14)
        .fontColor($r('app.color.text_primary'))
        .backgroundColor($r('app.color.surface_elevated'))
        .borderRadius(10)
        .onChange((value: string) => {
          this.draftName = value
          this.invalid = false
        })
      if (this.invalid) {
        Text($r('app.string.rename_placeholder'))
          .fontSize(12)
          .fontColor($r('app.color.danger'))
          .width('100%')
      }
      Row({ space: 10 }) {
        Button($r('app.string.cancel'))
          .layoutWeight(1)
          .height(42)
          .borderRadius(10)
          .backgroundColor($r('app.color.surface_elevated'))
          .fontColor($r('app.color.text_primary'))
          .onClick(() => {
            this.controller.close()
          })
        Button($r('app.string.save'))
          .layoutWeight(1)
          .height(42)
          .borderRadius(10)
          .backgroundColor($r('app.color.primary'))
          .fontColor($r('app.color.on_primary'))
          .onClick(() => {
            const valid: string | null = normalizedDisplayName(this.draftName)
            if (valid === null) {
              this.invalid = true
              return
            }
            this.onConfirm(valid)
            this.controller.close()
          })
      }
      .width('100%')
    }
    .padding(20)
    .borderRadius(16)
    .backgroundColor($r('app.color.surface'))
  }
}

@Entry
@Component
struct Index {
  @State devices: PairedDevice[] = []
  @State currentView: string = 'HOME'
  @State busy: boolean = false
  @State refreshing: boolean = false
  @State connectingName: string = ''
  @State autoConnecting: boolean = false
  @State pairUrl: string = ''
  @State pairingName: string = ''
  @State errorKind: string = ''
  @State activeOrigin: string = ''
  @State activeCaPem: string = ''
  @State activeInitialUrl: string = ''
  @State pendingCookieOrigins: string[] = []
  @State discovered: DiscoveredGateway[] = []
  @State discovering: boolean = false
  @State hasScanned: boolean = false
  @State undoDeviceName: string = ''
  @State lastDeviceKey: string = ''
  @State themeMode: ThemeMode = 'system'
  @State appLanguage: AppLanguage = 'system'
  @State displayScale: number = DEFAULT_DISPLAY_SCALE
  @State autoConnectLast: boolean = true
  @StorageProp('safeTopVp') safeTopVp: number = 0
  @StorageProp('safeBottomVp') safeBottomVp: number = 0

  private activeDevice: PairedDevice | null = null
  private store: DeviceStore | null = null
  private settingsStore: SettingsStore | null = null
  private settings: AppSettings = defaultSettings()
  private readonly client: GatewayClient = new GatewayClient()
  private readonly pollClient: GatewayClient = new GatewayClient()
  private readonly renewClient: GatewayClient = new GatewayClient()
  private readonly discovery: LanDiscovery = new LanDiscovery()
  private readonly gate: OperationGate = new OperationGate()
  private readonly lifecycleGate: OperationGate = new OperationGate()
  private readonly pollGate: OperationGate = new OperationGate()
  private readonly renewGate: OperationGate = new OperationGate()
  private deviceListVersion: number = 0
  private lastAutoRenewAt: number = 0
  private autoConnectAttempted: boolean = false
  private pollTimer: number = -1
  private undoTimer: number = -1
  private undoSnapshot: PairedDevice | null = null
  private webBackHandler: (() => boolean) | null = null
  private activeRenewRequestId: string = ''
  private renameDialogController: CustomDialogController | null = null

  private context(): common.UIAbilityContext {
    return this.getUIContext().getHostContext() as common.UIAbilityContext
  }

  aboutToAppear(): void {
    this.lifecycleGate.next()
    try {
      const ctx: common.UIAbilityContext = this.context()
      this.settingsStore = new SettingsStore(ctx)
      this.settings = SettingsStore.readSync(ctx)
      this.applySettingsToState(this.settings)
      this.store = new DeviceStore(ctx)
      this.initializeDevices()
    } catch (_) {
      this.store = null
      this.errorKind = 'STORAGE'
    }
    this.startPollTimer()
  }

  aboutToDisappear(): void {
    this.lifecycleGate.next()
    this.deviceListVersion += 1
    this.stopPollTimer()
    this.clearUndoTimer()
    this.cancelWork()
    this.renewGate.next()
    this.renewClient.cancelAll()
    this.discovery.cancel()
  }

  private applySettingsToState(next: AppSettings): void {
    this.themeMode = next.theme
    this.appLanguage = next.language
    this.displayScale = next.displayScale
    this.autoConnectLast = next.autoConnectLast
    this.lastDeviceKey = next.lastDeviceKey
  }

  private async initializeDevices(): Promise<void> {
    const lifecycle: number = this.lifecycleGate.currentGeneration()
    const generation: number = this.gate.currentGeneration()
    const loaded: boolean = await this.loadDevices()
    if (!loaded || !this.lifecycleGate.current(lifecycle) || !this.gate.current(generation)) return
    if (!this.autoConnectAttempted && this.autoConnectLast && this.currentView === 'HOME' && !this.busy) {
      this.autoConnectAttempted = true
      const target: PairedDevice | null = selectStartupDevice(this.devices, this.lastDeviceKey, Date.now())
      if (target !== null) {
        this.connect(target, true)
      }
    }
  }

  private startPollTimer(): void {
    this.stopPollTimer()
    this.pollTimer = setInterval(() => {
      if (this.currentView === 'HOME' && !this.busy && !this.refreshing && this.devices.length > 0) {
        this.pollReachabilityQuietly()
      }
    }, POLL_INTERVAL_MS)
  }

  private stopPollTimer(): void {
    if (this.pollTimer >= 0) {
      clearInterval(this.pollTimer)
      this.pollTimer = -1
    }
  }

  private clearUndoTimer(): void {
    if (this.undoTimer >= 0) {
      clearTimeout(this.undoTimer)
      this.undoTimer = -1
    }
    this.undoSnapshot = null
    this.undoDeviceName = ''
  }

  private async loadDevices(): Promise<boolean> {
    const store: DeviceStore | null = this.store
    if (store === null) return false
    const version: number = ++this.deviceListVersion
    try {
      const devices: PairedDevice[] = await store.load()
      const pendingOrigins: string[] = await store.loadPendingCookieOrigins()
      if (version !== this.deviceListVersion || store !== this.store) return false
      this.devices = devices
      this.pendingCookieOrigins = pendingOrigins
      return true
    } catch (_) {
      if (version === this.deviceListVersion && store === this.store) this.errorKind = 'STORAGE'
      return false
    }
  }

  private startWork(): number {
    this.clearUndoTimer()
    this.pollGate.next()
    this.pollClient.cancelAll()
    const generation: number = this.gate.next()
    this.client.cancelAll()
    this.client.begin(generation)
    this.busy = true
    this.errorKind = ''
    return generation
  }

  private cancelWork(): void {
    this.pollGate.next()
    this.pollClient.cancelAll()
    this.gate.next()
    this.client.cancelAll()
    this.busy = false
    this.refreshing = false
    this.connectingName = ''
    this.autoConnecting = false
  }

  private async pair(): Promise<void> {
    const target: PairingTarget | null = parsePairingTarget(this.pairUrl)
    if (target === null) {
      this.errorKind = 'INVALID_PAIR'
      return
    }
    const generation: number = this.startWork()
    try {
      if (this.store === null) throw new GatewayError('STORAGE')
      // Fail before spending the one-time token if saved credentials are unreadable.
      const latestRows: PairedDevice[] = await this.store.load()
      if (!this.gate.current(generation)) return
      const targetKey: string = target.mode + ':' + target.instanceId
      const existing: PairedDevice | undefined = latestRows.find((row) => deviceKey(row) === targetKey)
      const savedCa: string = existing !== undefined ? existing.caPem : ''
      const result = await this.client.pair(target, this.pairingName, savedCa, generation)
      if (!this.gate.current(generation) || this.store === null) return
      await this.store.upsert(result.device)
      if (!this.gate.current(generation)) return
      await SessionCookies.install(result.device.origin, result.session)
      if (!this.gate.current(generation)) return
      try {
        this.pendingCookieOrigins = await this.store.clearPendingCookieOriginsForHost(result.device.origin.host)
      } catch (_) {
        // Fresh aliases for this host are already installed; loadDevices reports storage faults.
      }
      await this.recordLastConnectedKey(deviceKey(result.device))
      await this.loadDevices()
      if (!this.gate.current(generation)) return
      this.openWeb(result.device)
      this.pairUrl = ''
      this.pairingName = ''
      ClientLog.info('pair', 'Paired gateway successfully')
    } catch (error) {
      if (this.gate.current(generation)) this.showFailure(error)
    } finally {
      if (this.gate.current(generation)) this.busy = false
    }
  }

  private async scan(): Promise<void> {
    try {
      const options: scanBarcode.ScanOptions = {
        scanTypes: [scanCore.ScanType.QR_CODE],
        enableMultiMode: false,
        enableAlbum: true,
      }
      const result: scanBarcode.ScanResult = await scanBarcode.startScanForResult(this.context(), options)
      if (result.originalValue.length > 0) this.pairUrl = result.originalValue
    } catch (_) {
      this.errorKind = 'SCAN_CANCELLED'
    }
  }

  private async discoverLan(): Promise<void> {
    if (this.discovering) return
    this.discovering = true
    this.hasScanned = true
    try {
      const found: DiscoveredGateway[] = await this.discovery.scan(2500)
      this.discovered = found
    } catch (_) {
      this.discovered = []
    } finally {
      this.discovering = false
    }
  }

  private handleUseManualOrigin(origin: GatewayOrigin): void {
    this.pairUrl = origin.serialized + '/mobile-access/pair#'
    try {
      this.getUIContext().getPromptAction().showToast({
        message: $r('app.string.discovered_hint'),
        duration: 2800,
      })
    } catch (_) {
      // Toast is best-effort feedback.
    }
  }

  private async recordLastConnectedKey(key: string): Promise<void> {
    this.lastDeviceKey = key
    this.settings.lastDeviceKey = key
    if (this.settingsStore !== null) {
      await this.settingsStore.updateLastDeviceKey(key)
    }
  }

  private async connect(device: PairedDevice, isAutoConnect: boolean = false): Promise<void> {
    if (!deviceUsable(device, Date.now())) {
      this.errorKind = 'DEVICE_EXPIRED'
      return
    }
    const generation: number = this.startWork()
    this.connectingName = device.displayName
    this.autoConnecting = isAutoConnect
    try {
      if (this.store === null) throw new GatewayError('STORAGE')
      const targetKey: string = deviceKey(device)
      const latestRows: PairedDevice[] = await this.store.load()
      const latest: PairedDevice | undefined = latestRows.find((row) => deviceKey(row) === targetKey)
      if (latest === undefined || !sameCredential(latest, device)) throw new GatewayError('INVALID_RESPONSE')
      if (!this.gate.current(generation)) return
      const session = await this.client.renew(device, generation)
      if (!this.gate.current(generation) || this.store === null) return
      if (session.deviceId !== device.deviceId) throw new GatewayError('INVALID_RESPONSE')
      const connected: PairedDevice = copyDevice(device)
      connected.installationId = session.installationId
      connected.status = 'REACHABLE'
      connected.lastConnectedAt = Date.now()
      await this.store.upsert(connected)
      if (!this.gate.current(generation)) return
      await SessionCookies.install(device.origin, session)
      if (!this.gate.current(generation)) return
      try {
        this.pendingCookieOrigins = await this.store.clearPendingCookieOriginsForHost(device.origin.host)
      } catch (_) {
        // Fresh aliases for this host are already installed; loadDevices reports storage faults.
      }
      await this.recordLastConnectedKey(targetKey)
      await this.loadDevices()
      if (!this.gate.current(generation)) return
      this.openWeb(connected)
      ClientLog.info('connect', 'Connected to gateway')
    } catch (error) {
      await this.showConnectionFailure(device, error, generation)
    } finally {
      if (this.gate.current(generation)) {
        this.busy = false
        this.connectingName = ''
        this.autoConnecting = false
      }
    }
  }

  private async showConnectionFailure(device: PairedDevice, error: Object, generation: number): Promise<void> {
    if (!this.gate.current(generation)) return
    const kind: string = error instanceof GatewayError
      ? error.kind
      : error instanceof DeviceStorageUnavailable
        ? 'STORAGE'
        : 'NETWORK'
    this.errorKind = kind
    ClientLog.warn('connect', 'Connection failed: ' + kind)
    let status: DeviceStatus | null = null
    if (kind === 'NETWORK' || kind === 'TIMEOUT' || kind === 'SERVER_UNAVAILABLE') status = 'UNREACHABLE'
    if (kind === 'DEVICE_REVOKED') status = 'REVOKED'
    if (kind === 'DEVICE_EXPIRED' || kind === 'PAIRING_EXPIRED') status = 'EXPIRED'
    if (status !== null && this.store !== null) {
      const targetKey: string = deviceKey(device)
      const latest: PairedDevice | undefined = this.devices.find((row) => deviceKey(row) === targetKey)
      if (latest !== undefined && sameCredential(latest, device)) {
        try {
          const updated: PairedDevice = copyDevice(device)
          updated.status = status
          await this.store.upsert(updated)
          await this.loadDevices()
        } catch (_) {
          this.errorKind = 'STORAGE'
        }
      }
    }
  }

  private showFailure(error: Object): void {
    const kind: string = error instanceof GatewayError ? error.kind : 'STORAGE'
    this.errorKind = kind
    ClientLog.warn('pair', 'Operation failed: ' + kind)
  }

  private openWeb(device: PairedDevice): void {
    this.clearUndoTimer()
    this.pollGate.next()
    this.pollClient.cancelAll()
    this.activeDevice = device
    this.activeOrigin = device.origin.serialized
    this.activeCaPem = device.caPem
    this.activeInitialUrl = device.origin.serialized + device.lastDocumentPath
    this.currentView = 'WEB'
  }

  private showDevices(): void {
    this.clearUndoTimer()
    this.cancelWork()
    this.discovery.cancel()
    this.discovering = false
    this.renewGate.next()
    this.renewClient.cancelAll()
    this.lastAutoRenewAt = 0
    this.currentView = 'HOME'
    this.activeDevice = null
    this.activeCaPem = ''
    this.webBackHandler = null
    this.loadDevices()
  }

  private webError(kind: string): void {
    if (kind === 'AUTH' && this.currentView !== 'WEB') return
    const expiringDevice: PairedDevice | null = this.activeDevice
    this.cancelWork()
    this.renewGate.next()
    this.renewClient.cancelAll()
    this.currentView = 'HOME'
    this.activeDevice = null
    this.activeCaPem = ''
    this.webBackHandler = null
    const now: number = Date.now()
    if (kind === 'AUTH' && expiringDevice !== null && deviceUsable(expiringDevice, now) &&
      canAutoRenewSession(this.lastAutoRenewAt, now)) {
      this.lastAutoRenewAt = now
      this.connect(expiringDevice)
      return
    }
    this.errorKind = kind
    this.loadDevices()
  }

  private async handleBridgeRenewSession(
    requestId: string,
    isCurrent: () => boolean,
    done: (ok: boolean, errorCode: string, errorMessage: string) => void,
  ): Promise<void> {
    const device: PairedDevice | null = this.activeDevice
    if (device === null || this.store === null || !deviceUsable(device, Date.now())) {
      done(false, 'unavailable', 'no active device session')
      return
    }
    const generation: number = this.renewGate.next()
    this.activeRenewRequestId = requestId
    this.renewClient.cancelAll()
    this.renewClient.begin(generation)
    try {
      const targetKey: string = deviceKey(device)
      const latestRows: PairedDevice[] = await this.store.load()
      if (!this.renewGate.current(generation) || !isCurrent()) {
        done(false, 'cancelled', 'session renewal cancelled')
        return
      }
      const latest: PairedDevice | undefined = latestRows.find((row) => deviceKey(row) === targetKey)
      if (latest === undefined || !sameCredential(latest, device)) {
        done(false, 'revoked', 'device pairing changed')
        return
      }
      const session = await this.renewClient.renew(device, generation)
      if (!this.renewGate.current(generation) || !isCurrent()) {
        done(false, 'cancelled', 'session renewal cancelled')
        return
      }
      if (session.deviceId !== device.deviceId) {
        done(false, 'failed', 'unexpected device identity')
        return
      }
      await SessionCookies.install(device.origin, session)
      if (!this.renewGate.current(generation) || !isCurrent()) {
        done(false, 'cancelled', 'session renewal cancelled')
        return
      }
      const updated: PairedDevice | null = await this.store.updateAfterBridgeRenew(
        device,
        session.installationId,
        Date.now(),
      )
      if (updated === null) {
        done(false, 'revoked', 'device pairing changed')
        return
      }
      if (this.activeDevice !== null && sameCredential(this.activeDevice, updated)) {
        this.activeDevice = updated
      }
      done(true, '', '')
    } catch (error) {
      if (!this.renewGate.current(generation) || !isCurrent()) {
        done(false, 'cancelled', 'session renewal cancelled')
        return
      }
      const kind: string = error instanceof GatewayError ? error.kind : 'NETWORK'
      done(false, kind === 'DEVICE_REVOKED' ? 'revoked' : 'failed', 'session renewal failed')
      if (kind === 'DEVICE_REVOKED' || kind === 'DEVICE_EXPIRED' || kind === 'PAIRING_EXPIRED') {
        this.webError(kind)
      }
    } finally {
      if (this.activeRenewRequestId === requestId) {
        this.activeRenewRequestId = ''
      }
    }
  }

  private handleBridgeCancelRenew(requestId: string): void {
    if (this.activeRenewRequestId === requestId) {
      this.activeRenewRequestId = ''
      this.renewGate.next()
      this.renewClient.cancelAll()
    }
  }

  private async handleDocumentPathChange(path: string): Promise<void> {
    const device: PairedDevice | null = this.activeDevice
    if (device === null || this.store === null) return
    const cleaned: string = safeDocumentPath(path)
    if (device.lastDocumentPath === cleaned) return
    try {
      const updated: boolean = await this.store.updateLastDocumentPath(device, cleaned)
      if (updated && this.activeDevice !== null && sameCredential(this.activeDevice, device)) {
        const next: PairedDevice = copyDevice(this.activeDevice)
        next.lastDocumentPath = cleaned
        this.activeDevice = next
      }
    } catch (_) {
      // Document path persistence is best-effort.
    }
  }

  private async pollReachabilityQuietly(): Promise<void> {
    if (this.store === null) return
    const generation: number = this.pollGate.next()
    this.pollClient.cancelAll()
    this.pollClient.begin(generation)
    const snapshot: PairedDevice[] = this.devices.slice()
    let changed: boolean = false
    for (const device of snapshot) {
      if (!this.pollGate.current(generation) || this.currentView !== 'HOME' || this.busy) return
      if (!deviceUsable(device, Date.now())) continue
      try {
        const probe = await this.pollClient.probe(device, generation)
        if (!this.pollGate.current(generation)) return
        if (device.status !== 'REACHABLE' || device.expiresAt !== probe.expiresAt || device.installationId !== probe.installationId) {
          const updated: boolean = await this.store.updateStatusIfSameCredential(
            device,
            'REACHABLE',
            probe.expiresAt,
            probe.installationId,
          )
          if (updated) changed = true
        }
      } catch (error) {
        if (!this.pollGate.current(generation)) return
        const kind: string = error instanceof GatewayError ? error.kind : 'NETWORK'
        let nextStatus: DeviceStatus = 'UNREACHABLE'
        if (kind === 'DEVICE_REVOKED') nextStatus = 'REVOKED'
        else if (kind === 'DEVICE_EXPIRED' || kind === 'PAIRING_EXPIRED') nextStatus = 'EXPIRED'
        if (device.status !== nextStatus) {
          try {
            const updated: boolean = await this.store.updateStatusIfSameCredential(device, nextStatus, null, null)
            if (updated) changed = true
          } catch (_) {
            // Keep quiet poll silent on transient storage errors.
          }
        }
      }
    }
    if (changed && this.pollGate.current(generation) && this.currentView === 'HOME') {
      await this.loadDevices()
    }
  }

  private async refresh(): Promise<void> {
    const generation: number = this.startWork()
    this.refreshing = true
    const snapshot: PairedDevice[] = this.devices.slice()
    try {
      for (const device of snapshot) {
        if (!this.gate.current(generation) || this.store === null) return
        if (!deviceUsable(device, Date.now())) continue
        try {
          const probe = await this.client.probe(device, generation)
          if (!this.gate.current(generation)) return
          const updated: PairedDevice = copyDevice(device)
          updated.expiresAt = probe.expiresAt
          updated.installationId = probe.installationId
          updated.status = 'REACHABLE'
          await this.store.upsert(updated)
        } catch (error) {
          await this.showConnectionFailure(device, error, generation)
        }
      }
      await this.loadDevices()
    } finally {
      if (this.gate.current(generation)) {
        this.busy = false
        this.refreshing = false
      }
    }
  }

  private promptRename(device: PairedDevice): void {
    this.renameDialogController = new CustomDialogController({
      builder: RenameDeviceDialog({
        initialName: device.displayName,
        onConfirm: (newName: string) => {
          this.applyRename(device, newName)
        },
      }),
      autoCancel: true,
      alignment: DialogAlignment.Center,
    })
    this.renameDialogController.open()
  }

  private async applyRename(device: PairedDevice, newName: string): Promise<void> {
    if (this.store === null) return
    this.pollGate.next()
    this.pollClient.cancelAll()
    try {
      const next: PairedDevice[] | null = await this.store.renameByKey(deviceKey(device), newName)
      if (next !== null) {
        await this.loadDevices()
      }
    } catch (_) {
      this.errorKind = 'STORAGE'
    }
  }

  private async moveUp(device: PairedDevice): Promise<void> {
    if (this.store === null) return
    this.pollGate.next()
    this.pollClient.cancelAll()
    try {
      await this.store.moveUpByKey(deviceKey(device))
      await this.loadDevices()
    } catch (_) {
      this.errorKind = 'STORAGE'
    }
  }

  private async moveToTop(device: PairedDevice): Promise<void> {
    if (this.store === null) return
    this.pollGate.next()
    this.pollClient.cancelAll()
    try {
      await this.store.moveToTopByKey(deviceKey(device))
      await this.loadDevices()
    } catch (_) {
      this.errorKind = 'STORAGE'
    }
  }

  private confirmRemove(device: PairedDevice): void {
    this.getUIContext().showAlertDialog({
      title: $r('app.string.remove_title'),
      message: $r('app.string.remove_message'),
      primaryButton: {
        value: $r('app.string.remove'),
        action: () => {
          this.remove(device)
        },
      },
      secondaryButton: {
        value: $r('app.string.cancel'),
        action: () => {},
      },
    })
  }

  private async remove(device: PairedDevice): Promise<void> {
    this.cancelWork()
    this.renewGate.next()
    this.renewClient.cancelAll()
    if (this.store === null) return
    const targetKey: string = deviceKey(device)
    const snapshot: PairedDevice = copyDevice(device)
    let storageError: boolean = false
    try {
      await this.store.remove(targetKey)
    } catch (_) {
      storageError = true
      try {
        const remainingDevices: PairedDevice[] = await this.store.load()
        if (remainingDevices.some((row) => deviceKey(row) === targetKey)) {
          this.errorKind = 'STORAGE'
          return
        }
      } catch (_) {
        this.errorKind = 'STORAGE'
        return
      }
    }
    let cookieFailed: boolean = false
    try {
      // Returning from the page clears activeDevice; removal must still expire
      // the exact host's persisted aliases rather than leaving a live Session.
      await SessionCookies.expire(device.origin)
    } catch (_) {
      cookieFailed = true
    }
    if (cookieFailed) {
      try {
        this.pendingCookieOrigins = await this.store.addPendingCookieOrigin(device.origin.serialized)
      } catch (_) {
        if (this.pendingCookieOrigins.indexOf(device.origin.serialized) < 0) {
          this.pendingCookieOrigins = this.pendingCookieOrigins.concat([device.origin.serialized])
        }
      }
    }
    if (this.activeDevice?.instanceId === device.instanceId && this.activeDevice?.mode === device.mode) {
      this.activeDevice = null
      this.activeCaPem = ''
      this.currentView = 'HOME'
    }
    await this.loadDevices()
    if (cookieFailed && this.pendingCookieOrigins.indexOf(device.origin.serialized) < 0) {
      this.pendingCookieOrigins = this.pendingCookieOrigins.concat([device.origin.serialized])
    }
    if (cookieFailed) {
      this.errorKind = 'COOKIE_CLEANUP'
    } else if (storageError) {
      this.errorKind = 'STORAGE'
    } else {
      // Cookie cleanup already ran; undo restores only the encrypted record.
      this.clearUndoTimer()
      this.undoSnapshot = snapshot
      this.undoDeviceName = snapshot.displayName
      this.undoTimer = setTimeout(() => {
        this.clearUndoTimer()
      }, UNDO_TIMEOUT_MS)
    }
  }

  private async undoRemove(): Promise<void> {
    if (this.busy) return
    const snapshot: PairedDevice | null = this.undoSnapshot
    this.clearUndoTimer()
    if (snapshot === null || this.store === null) return
    try {
      const inserted: boolean = await this.store.insertIfAbsent(snapshot)
      if (inserted) {
        await this.loadDevices()
      }
    } catch (_) {
      this.errorKind = 'STORAGE'
    }
  }

  private async retryCookieCleanup(): Promise<void> {
    const generation: number = this.startWork()
    const snapshot: string[] = this.pendingCookieOrigins.slice()
    const succeeded: Set<string> = new Set<string>()
    try {
      for (const originString of snapshot) {
        if (!this.gate.current(generation)) break
        const origin = normalizeOrigin(originString)
        if (origin === null) {
          succeeded.add(originString)
          continue
        }
        try {
          await SessionCookies.expire(origin)
          succeeded.add(originString)
        } catch (_) {
          // Keep failed entries queued for the next retry.
        }
      }
      if (succeeded.size > 0) {
        const removed: string[] = []
        succeeded.forEach((entry: string) => {
          removed.push(entry)
        })
        if (this.store !== null) {
          try {
            this.pendingCookieOrigins = await this.store.removePendingCookieOrigins(removed)
          } catch (_) {
            this.pendingCookieOrigins = this.pendingCookieOrigins.filter((entry: string) => !succeeded.has(entry))
            if (this.gate.current(generation)) this.errorKind = 'STORAGE'
            return
          }
        } else {
          this.pendingCookieOrigins = this.pendingCookieOrigins.filter((entry: string) => !succeeded.has(entry))
        }
      }
      if (this.gate.current(generation)) {
        this.errorKind = this.pendingCookieOrigins.length > 0 ? 'COOKIE_CLEANUP' : ''
      }
    } finally {
      if (this.gate.current(generation)) this.busy = false
    }
  }

  private persistSettings(): void {
    if (this.settingsStore !== null) {
      this.settingsStore.save(this.settings)
    }
  }

  private handleThemeChange(mode: ThemeMode): void {
    this.themeMode = mode
    this.settings.theme = mode
    AppStorage.setOrCreate('themeMode', mode)
    applyAppColorMode(this.context(), mode)
    this.persistSettings()
  }

  private handleLanguageChange(language: AppLanguage): void {
    this.appLanguage = language
    this.settings.language = language
    AppStorage.setOrCreate('appLanguage', language)
    try {
      i18n.System.setAppPreferredLanguage(languageToSystemTag(language))
    } catch (_) {
      ClientLog.warn('settings', 'Failed to apply preferred language')
    }
    this.persistSettings()
  }

  private handleDisplayScaleChange(scale: number): void {
    const clamped: number = clampDisplayScale(scale)
    this.displayScale = clamped
    this.settings.displayScale = clamped
    AppStorage.setOrCreate('displayScale', clamped)
    this.persistSettings()
  }

  private handleAutoConnectChange(enabled: boolean): void {
    this.autoConnectLast = enabled
    this.settings.autoConnectLast = enabled
    AppStorage.setOrCreate('autoConnectLast', enabled)
    this.persistSettings()
  }

  onBackPress(): boolean {
    if (this.currentView === 'WEB' && this.webBackHandler !== null && this.webBackHandler()) {
      return true
    }
    if (this.currentView !== 'HOME') {
      this.showDevices()
      return true
    }
    return false
  }

  private errorText(kind: string): Resource {
    switch (kind) {
      case 'INVALID_PAIR': return $r('app.string.error_invalid_pair')
      case 'IDENTITY_MISMATCH': return $r('app.string.error_identity')
      case 'DEVICE_REVOKED': return $r('app.string.error_revoked')
      case 'DEVICE_EXPIRED': return $r('app.string.error_expired')
      case 'PAIRING_EXPIRED': return $r('app.string.error_pairing_expired')
      case 'RATE_LIMITED': return $r('app.string.error_rate_limit')
      case 'SOURCE_NETWORK_UNTRUSTED': return $r('app.string.error_network_untrusted')
      case 'TLS': return $r('app.string.error_tls')
      case 'STORAGE': return $r('app.string.error_storage')
      case 'SCAN_CANCELLED': return $r('app.string.error_scan_cancelled')
      case 'AUTH': return $r('app.string.error_auth')
      case 'COOKIE_CLEANUP': return $r('app.string.error_cookie_cleanup')
      case 'DEVICE_LIMIT': return $r('app.string.error_device_limit')
      case 'INVALID_RESPONSE': return $r('app.string.error_invalid_response')
      default: return $r('app.string.error_network')
    }
  }

  build() {
    Stack() {
      if (this.currentView === 'WEB') {
        GatewayWebPage({
          origin: this.activeOrigin,
          caPem: this.activeCaPem,
          initialUrl: this.activeInitialUrl,
          displayScale: this.displayScale,
          themeMode: this.themeMode,
          onClose: () => this.showDevices(),
          onError: (kind: string) => this.webError(kind),
          onDocumentPathChange: (path: string) => {
            this.handleDocumentPathChange(path)
          },
          onSetDisplayScale: (percent: number) => {
            this.handleDisplayScaleChange(percent)
          },
          onRenewSession: (
            requestId: string,
            isCurrent: () => boolean,
            done: (ok: boolean, errorCode: string, errorMessage: string) => void,
          ) => {
            this.handleBridgeRenewSession(requestId, isCurrent, done)
          },
          onCancelRenewSession: (requestId: string) => {
            this.handleBridgeCancelRenew(requestId)
          },
          onDeviceRevoked: () => {
            this.webError('DEVICE_REVOKED')
          },
          onRegisterBackHandler: (handler: (() => boolean) | null) => {
            this.webBackHandler = handler
          },
        })
      } else {
        Scroll() {
          Column() {
            if (this.currentView === 'PAIR') {
              PairView({
                pairUrl: $pairUrl,
                pairingName: $pairingName,
                busy: this.busy,
                errorKind: this.errorKind,
                discovering: this.discovering,
                hasScanned: this.hasScanned,
                discovered: $discovered,
                onPair: () => this.pair(),
                onScanQr: () => this.scan(),
                onDiscoverLan: () => this.discoverLan(),
                onUseManualOrigin: (origin: GatewayOrigin) => this.handleUseManualOrigin(origin),
                onBack: () => this.showDevices(),
                errorText: (kind: string): Resource => this.errorText(kind),
              })
            } else if (this.currentView === 'SETTINGS') {
              SettingsView({
                themeMode: this.themeMode,
                appLanguage: this.appLanguage,
                displayScale: this.displayScale,
                autoConnectLast: this.autoConnectLast,
                onThemeChange: (mode: ThemeMode) => this.handleThemeChange(mode),
                onLanguageChange: (language: AppLanguage) => this.handleLanguageChange(language),
                onDisplayScaleChange: (scale: number) => this.handleDisplayScaleChange(scale),
                onAutoConnectChange: (enabled: boolean) => this.handleAutoConnectChange(enabled),
                onBack: () => this.showDevices(),
              })
            } else {
              HomeView({
                devices: $devices,
                busy: this.busy,
                refreshing: this.refreshing,
                connectingName: this.connectingName,
                autoConnecting: this.autoConnecting,
                errorKind: this.errorKind,
                lastDeviceKey: this.lastDeviceKey,
                pendingCookieCount: this.pendingCookieOrigins.length,
                undoDeviceName: this.undoDeviceName,
                onOpenSettings: () => {
                  this.clearUndoTimer()
                  this.errorKind = ''
                  this.currentView = 'SETTINGS'
                },
                onRefresh: () => this.refresh(),
                onAddComputer: () => {
                  this.clearUndoTimer()
                  this.errorKind = ''
                  this.hasScanned = false
                  this.currentView = 'PAIR'
                },
                onConnect: (device: PairedDevice) => this.connect(device),
                onRename: (device: PairedDevice) => this.promptRename(device),
                onMoveUp: (device: PairedDevice) => this.moveUp(device),
                onMoveToTop: (device: PairedDevice) => this.moveToTop(device),
                onRemove: (device: PairedDevice) => this.confirmRemove(device),
                onRetryCookieCleanup: () => this.retryCookieCleanup(),
                onUndoRemove: () => this.undoRemove(),
                errorText: (kind: string): Resource => this.errorText(kind),
              })
            }
          }
          .padding({
            left: 20,
            right: 20,
            top: Math.max(20, this.safeTopVp + 10),
            bottom: Math.max(24, this.safeBottomVp + 14),
          })
          .width('100%')
        }
        .width('100%')
        .height('100%')
        .align(Alignment.TopStart)
        .scrollBar(BarState.Off)
        .edgeEffect(EdgeEffect.Spring)

        if (this.busy && !this.refreshing) {
          Column({ space: 16 }) {
            LoadingProgress().width(48).height(48).color($r('app.color.primary'))
            Text(this.connectingName.length > 0
              ? (this.autoConnecting
                ? $r('app.string.auto_connect_banner', this.connectingName)
                : $r('app.string.connecting_to', this.connectingName))
              : $r('app.string.working'))
              .fontSize(15)
              .fontColor($r('app.color.text_primary'))
              .textAlign(TextAlign.Center)
            Button($r('app.string.cancel'))
              .backgroundColor($r('app.color.surface'))
              .fontColor($r('app.color.primary'))
              .border({ width: 1, color: $r('app.color.border') })
              .borderRadius(10)
              .onClick(() => this.cancelWork())
          }
          .padding(24)
          .width('100%')
          .height('100%')
          .justifyContent(FlexAlign.Center)
          .backgroundColor($r('app.color.scrim'))
        }
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor($r('app.color.background'))
  }
}
