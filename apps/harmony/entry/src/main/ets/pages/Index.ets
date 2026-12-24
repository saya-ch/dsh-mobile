import { common } from '@kit.AbilityKit'
import { scanBarcode, scanCore } from '@kit.ScanKit'
import { GatewayClient, GatewayError } from '../model/GatewayClient'
import { DeviceStorageUnavailable, DeviceStore } from '../model/DeviceStore'
import { DeviceStatus, PairedDevice, copyDevice, deviceUsable, sameCredential } from '../model/PairingModels'
import { SessionCookies } from '../model/SessionCookies'
import { GatewayWebPage } from '../view/GatewayWebPage'
import { canAutoRenewSession, parsePairingTarget, PairingTarget, normalizeOrigin } from '../security/GatewayPolicy'
import { OperationGate } from '../security/OperationGate'

@Entry
@Component
struct Index {
  @State devices: PairedDevice[] = []
  @State currentView: string = 'HOME'
  @State busy: boolean = false
  @State pairUrl: string = ''
  @State pairingName: string = ''
  @State errorKind: string = ''
  @State activeOrigin: string = ''
  @State activeCaPem: string = ''
  @State activeInitialUrl: string = ''
  @State pendingCookieOrigins: string[] = []
  private activeDevice: PairedDevice | null = null
  private store: DeviceStore | null = null
  private readonly client: GatewayClient = new GatewayClient()
  private readonly gate: OperationGate = new OperationGate()
  private deviceListVersion: number = 0
  private lastAutoRenewAt: number = 0

  private context(): common.UIAbilityContext {
    return this.getUIContext().getHostContext() as common.UIAbilityContext
  }

  aboutToAppear(): void {
    try {
      this.store = new DeviceStore(this.context())
      this.loadDevices()
    } catch (_) {
      this.store = null
      this.errorKind = 'STORAGE'
    }
  }

  aboutToDisappear(): void {
    this.gate.next()
    this.client.cancelAll()
  }

  private async loadDevices(): Promise<void> {
    if (this.store === null) return
    const version: number = ++this.deviceListVersion
    try {
      const devices: PairedDevice[] = await this.store.load()
      const pendingOrigins: string[] = await this.store.loadPendingCookieOrigins()
      if (version === this.deviceListVersion) {
        this.devices = devices
        this.pendingCookieOrigins = pendingOrigins
      }
    } catch (_) {
      if (version === this.deviceListVersion) this.errorKind = 'STORAGE'
    }
  }

  private startWork(): number {
    const generation: number = this.gate.next()
    this.client.cancelAll()
    this.client.begin(generation)
    this.busy = true
    this.errorKind = ''
    return generation
  }

  private cancelWork(): void {
    this.gate.next()
    this.client.cancelAll()
    this.busy = false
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
      const savedCa: string = latestRows.find((row) => row.instanceId === target.instanceId)?.caPem ?? ''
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
      await this.loadDevices()
      if (!this.gate.current(generation)) return
      this.openWeb(result.device)
      this.pairUrl = ''
      this.pairingName = ''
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

  private async connect(device: PairedDevice): Promise<void> {
    if (!deviceUsable(device, Date.now())) {
      this.errorKind = 'DEVICE_EXPIRED'
      return
    }
    const generation: number = this.startWork()
    try {
      if (this.store === null) throw new GatewayError('STORAGE')
      const latestRows: PairedDevice[] = await this.store.load()
      const latest: PairedDevice | undefined = latestRows.find((row) => row.instanceId === device.instanceId)
      if (latest === undefined || !sameCredential(latest, device)) throw new GatewayError('INVALID_RESPONSE')
      if (!this.gate.current(generation)) return
      const session = await this.client.renew(device, generation)
      if (!this.gate.current(generation) || this.store === null) return
      if (session.deviceId !== device.deviceId) throw new GatewayError('INVALID_RESPONSE')
      const connected: PairedDevice = copyDevice(device)
      connected.installationId = session.installationId
      connected.status = 'REACHABLE'
      await this.store.upsert(connected)
      if (!this.gate.current(generation)) return
      await SessionCookies.install(device.origin, session)
      if (!this.gate.current(generation)) return
      try {
        this.pendingCookieOrigins = await this.store.clearPendingCookieOriginsForHost(device.origin.host)
      } catch (_) {
        // Fresh aliases for this host are already installed; loadDevices reports storage faults.
      }
      await this.loadDevices()
      if (!this.gate.current(generation)) return
      this.openWeb(connected)
    } catch (error) {
      await this.showConnectionFailure(device, error, generation)
    } finally {
      if (this.gate.current(generation)) this.busy = false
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
    let status: DeviceStatus | null = null
    if (kind === 'NETWORK' || kind === 'TIMEOUT' || kind === 'SERVER_UNAVAILABLE') status = 'UNREACHABLE'
    if (kind === 'DEVICE_REVOKED') status = 'REVOKED'
    if (kind === 'DEVICE_EXPIRED' || kind === 'PAIRING_EXPIRED') status = 'EXPIRED'
    if (status !== null && this.store !== null) {
      const latest: PairedDevice | undefined = this.devices.find((row) => row.instanceId === device.instanceId)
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
    this.errorKind = error instanceof GatewayError ? error.kind : 'STORAGE'
  }

  private openWeb(device: PairedDevice): void {
    this.activeDevice = device
    this.activeOrigin = device.origin.serialized
    this.activeCaPem = device.caPem
    this.activeInitialUrl = device.origin.serialized + device.lastDocumentPath
    this.currentView = 'WEB'
  }

  private showDevices(): void {
    this.cancelWork()
    this.lastAutoRenewAt = 0
    this.currentView = 'HOME'
    this.activeDevice = null
    this.activeCaPem = ''
    this.loadDevices()
  }

  private webError(kind: string): void {
    if (kind === 'AUTH' && this.currentView !== 'WEB') return
    const expiringDevice: PairedDevice | null = this.activeDevice
    this.cancelWork()
    this.currentView = 'HOME'
    this.activeDevice = null
    this.activeCaPem = ''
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

  private async refresh(): Promise<void> {
    const generation: number = this.startWork()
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
      if (this.gate.current(generation)) this.busy = false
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
    if (this.store === null) return
    let storageError: boolean = false
    try {
      await this.store.remove(device.instanceId)
    } catch (_) {
      storageError = true
      try {
        const remainingDevices: PairedDevice[] = await this.store.load()
        if (remainingDevices.some((row) => row.instanceId === device.instanceId)) {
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
    if (this.activeDevice?.instanceId === device.instanceId) {
      this.activeDevice = null
      this.activeCaPem = ''
      this.currentView = 'HOME'
    }
    await this.loadDevices()
    if (cookieFailed && this.pendingCookieOrigins.indexOf(device.origin.serialized) < 0) {
      this.pendingCookieOrigins = this.pendingCookieOrigins.concat([device.origin.serialized])
    }
    if (cookieFailed) this.errorKind = 'COOKIE_CLEANUP'
    else if (storageError) this.errorKind = 'STORAGE'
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

  onBackPress(): boolean {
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

  private statusText(status: DeviceStatus): Resource {
    if (status === 'REACHABLE') return $r('app.string.status_reachable')
    if (status === 'REVOKED') return $r('app.string.error_revoked')
    if (status === 'EXPIRED') return $r('app.string.error_expired')
    if (status === 'UNREACHABLE') return $r('app.string.status_unreachable')
    return $r('app.string.status_unknown')
  }

  @Builder
  deviceCard(device: PairedDevice) {
    Column({ space: 10 }) {
      Row() {
        Text(device.displayName)
          .fontSize(19)
          .fontWeight(FontWeight.Medium)
          .layoutWeight(1)
        Text(this.statusText(device.status))
          .fontSize(12)
          .fontColor($r('app.color.secondary'))
      }
      Text(device.origin.serialized)
        .fontSize(13)
        .fontColor($r('app.color.secondary'))
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
      Row({ space: 12 }) {
        Button($r('app.string.connect'))
          .layoutWeight(1)
          .height(46)
          .enabled(!this.busy && deviceUsable(device, Date.now()))
          .onClick(() => this.connect(device))
        Button($r('app.string.remove'))
          .layoutWeight(1)
          .height(46)
          .fontColor($r('app.color.danger'))
          .backgroundColor($r('app.color.surface'))
          .enabled(!this.busy)
          .onClick(() => this.confirmRemove(device))
      }
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding(18)
    .borderRadius(16)
    .backgroundColor($r('app.color.surface'))
  }

  @Builder
  homePage() {
    Column({ space: 20 }) {
      Row() {
        Column({ space: 5 }) {
          Text($r('app.string.app_name')).fontSize(28).fontWeight(FontWeight.Bold)
          Text($r('app.string.home_subtitle')).fontSize(14).fontColor($r('app.color.secondary'))
        }.alignItems(HorizontalAlign.Start).layoutWeight(1)
        Button($r('app.string.refresh'))
          .enabled(!this.busy && this.devices.length > 0)
          .onClick(() => this.refresh())
      }
      if (this.errorKind.length > 0) {
        Text(this.errorText(this.errorKind))
          .fontSize(14)
          .fontColor($r('app.color.danger'))
          .width('100%')
      }
      if (this.pendingCookieOrigins.length > 0) {
        Button($r('app.string.retry_cookie_cleanup'))
          .enabled(!this.busy)
          .onClick(() => this.retryCookieCleanup())
      }
      if (this.devices.length === 0) {
        Text($r('app.string.empty_devices')).fontSize(15).fontColor($r('app.color.secondary')).margin({ top: 48 })
      }
      ForEach(this.devices, (device: PairedDevice) => {
        this.deviceCard(device)
      }, (device: PairedDevice) => device.instanceId)
      Button($r('app.string.add_computer'))
        .height(50)
        .width('100%')
        .enabled(!this.busy)
        .onClick(() => {
          this.errorKind = ''
          this.currentView = 'PAIR'
        })
      Text($r('app.string.remove_notice')).fontSize(12).fontColor($r('app.color.secondary'))
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
  }

  @Builder
  pairPage() {
    Column({ space: 18 }) {
      Text($r('app.string.pair_title')).fontSize(28).fontWeight(FontWeight.Bold)
      Text($r('app.string.pair_help')).fontSize(14).fontColor($r('app.color.secondary'))
      TextArea({ text: this.pairUrl, placeholder: $r('app.string.pair_placeholder') })
        .height(110)
        .fontSize(13)
        .onChange((value: string) => this.pairUrl = value)
      TextInput({ text: this.pairingName, placeholder: $r('app.string.name_placeholder') })
        .height(48)
        .maxLength(32)
        .onChange((value: string) => this.pairingName = value)
      if (this.errorKind.length > 0) Text(this.errorText(this.errorKind)).fontColor($r('app.color.danger')).fontSize(14)
      Button($r('app.string.pair_action')).height(50).width('100%').enabled(!this.busy).onClick(() => this.pair())
      Button($r('app.string.scan_qr')).height(48).width('100%').enabled(!this.busy).onClick(() => this.scan())
      Button($r('app.string.back')).height(46).width('100%').backgroundColor($r('app.color.surface')).fontColor($r('app.color.primary'))
        .enabled(!this.busy)
        .onClick(() => this.showDevices())
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
  }

  build() {
    Stack() {
      if (this.currentView === 'WEB') {
        GatewayWebPage({
          origin: this.activeOrigin,
          caPem: this.activeCaPem,
          initialUrl: this.activeInitialUrl,
          onClose: () => this.showDevices(),
          onError: (kind: string) => this.webError(kind),
        })
      } else {
        Scroll() {
          Column() {
            if (this.currentView === 'PAIR') this.pairPage()
            else this.homePage()
          }
          .padding({ left: 20, right: 20, top: 24, bottom: 24 })
          .width('100%')
        }
        .width('100%')
        .height('100%')
        .align(Alignment.TopStart)
        .scrollBar(BarState.Off)
        .edgeEffect(EdgeEffect.Spring)
        if (this.busy) {
          Column({ space: 16 }) {
            LoadingProgress().width(48).height(48).color($r('app.color.primary'))
            Text($r('app.string.working')).fontSize(16)
            Button($r('app.string.cancel')).onClick(() => this.cancelWork())
          }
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
