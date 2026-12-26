import {
  canMoveToTop,
  canMoveUp,
  classifyRelativeTime,
  deviceKey,
  DeviceStatus,
  deviceUsable,
  PairedDevice,
  RelativeTime,
} from '../model/PairingModels'

@Component
export struct HomeView {
  @Link devices: PairedDevice[]
  @Prop busy: boolean = false
  @Prop refreshing: boolean = false
  @Prop connectingName: string = ''
  @Prop autoConnecting: boolean = false
  @Prop errorKind: string = ''
  @Prop lastDeviceKey: string = ''
  @Prop pendingCookieCount: number = 0
  @Prop undoDeviceName: string = ''
  onOpenSettings: () => void = () => {}
  onRefresh: () => void = () => {}
  onAddComputer: () => void = () => {}
  onConnect: (device: PairedDevice) => void = (_device: PairedDevice) => {}
  onRename: (device: PairedDevice) => void = (_device: PairedDevice) => {}
  onMoveUp: (device: PairedDevice) => void = (_device: PairedDevice) => {}
  onMoveToTop: (device: PairedDevice) => void = (_device: PairedDevice) => {}
  onRemove: (device: PairedDevice) => void = (_device: PairedDevice) => {}
  onRetryCookieCleanup: () => void = () => {}
  onUndoRemove: () => void = () => {}
  errorText: (kind: string) => Resource = (_kind: string) => $r('app.string.error_network')

  private statusLabel(status: DeviceStatus): Resource {
    if (status === 'REACHABLE') return $r('app.string.status_reachable')
    if (status === 'REVOKED') return $r('app.string.error_revoked')
    if (status === 'EXPIRED') return $r('app.string.error_expired')
    if (status === 'UNREACHABLE') return $r('app.string.status_unreachable')
    return $r('app.string.status_unknown')
  }

  private statusColor(status: DeviceStatus): Resource {
    if (status === 'REACHABLE') return $r('app.color.success')
    if (status === 'UNREACHABLE') return $r('app.color.warning')
    if (status === 'REVOKED' || status === 'EXPIRED') return $r('app.color.danger')
    return $r('app.color.secondary')
  }

  private relativeTimeText(timestamp: number): Resource {
    const info: RelativeTime = classifyRelativeTime(timestamp, Date.now())
    if (info.unit === 'now') return $r('app.string.time_just_now')
    if (info.unit === 'minutes') return $r('app.string.time_minutes_ago', info.value)
    if (info.unit === 'hours') return $r('app.string.time_hours_ago', info.value)
    if (info.unit === 'days') return $r('app.string.time_days_ago', info.value)
    return $r('app.string.time_never')
  }

  @Builder
  badge(label: Resource, textColor: Resource, bgColor: Resource) {
    Text(label)
      .fontSize(11)
      .fontWeight(FontWeight.Medium)
      .fontColor(textColor)
      .padding({ left: 8, right: 8, top: 3, bottom: 3 })
      .borderRadius(999)
      .backgroundColor(bgColor)
  }

  @Builder
  deviceCard(device: PairedDevice) {
    Column({ space: 12 }) {
      Row({ space: 8 }) {
        Text(device.displayName)
          .fontSize(18)
          .fontWeight(FontWeight.Medium)
          .fontColor($r('app.color.text_primary'))
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)
        this.badge(this.statusLabel(device.status), this.statusColor(device.status), $r('app.color.surface_elevated'))
      }
      .width('100%')

      Flex({ wrap: FlexWrap.Wrap, justifyContent: FlexAlign.Start, alignItems: ItemAlign.Center }) {
        Text(device.mode === 'REMOTE' ? $r('app.string.mode_remote') : $r('app.string.mode_lan'))
          .fontSize(11)
          .fontWeight(FontWeight.Medium)
          .fontColor($r('app.color.primary'))
          .padding({ left: 8, right: 8, top: 3, bottom: 3 })
          .borderRadius(999)
          .backgroundColor($r('app.color.badge_bg'))
          .margin({ right: 6, bottom: 4 })
        Text(device.caPem.length > 0 ? $r('app.string.badge_ca_pinned') : $r('app.string.badge_public_tls'))
          .fontSize(11)
          .fontColor($r('app.color.secondary'))
          .padding({ left: 8, right: 8, top: 3, bottom: 3 })
          .borderRadius(999)
          .backgroundColor($r('app.color.surface_elevated'))
          .margin({ right: 6, bottom: 4 })
        if (this.lastDeviceKey.length > 0 && deviceKey(device) === this.lastDeviceKey) {
          Text($r('app.string.badge_recent'))
            .fontSize(11)
            .fontWeight(FontWeight.Medium)
            .fontColor($r('app.color.success'))
            .padding({ left: 8, right: 8, top: 3, bottom: 3 })
            .borderRadius(999)
            .backgroundColor($r('app.color.surface_elevated'))
            .margin({ right: 6, bottom: 4 })
        }
        Text(this.relativeTimeText(device.lastConnectedAt))
          .fontSize(11)
          .fontColor($r('app.color.secondary'))
          .margin({ bottom: 4 })
      }
      .width('100%')

      Text(device.origin.serialized)
        .fontSize(13)
        .fontColor($r('app.color.secondary'))
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .width('100%')

      Button($r('app.string.connect'))
        .width('100%')
        .height(44)
        .borderRadius(12)
        .backgroundColor($r('app.color.primary'))
        .fontColor($r('app.color.on_primary'))
        .enabled(!this.busy && deviceUsable(device, Date.now()))
        .onClick(() => this.onConnect(device))

      Flex({ wrap: FlexWrap.Wrap, justifyContent: FlexAlign.Start, alignItems: ItemAlign.Center }) {
        Button($r('app.string.rename'))
          .height(34)
          .fontSize(12)
          .borderRadius(10)
          .backgroundColor($r('app.color.surface_elevated'))
          .fontColor($r('app.color.text_primary'))
          .margin({ right: 8, top: 2 })
          .enabled(!this.busy)
          .onClick(() => this.onRename(device))
        if (canMoveUp(this.devices, deviceKey(device))) {
          Button($r('app.string.move_up'))
            .height(34)
            .fontSize(12)
            .borderRadius(10)
            .backgroundColor($r('app.color.surface_elevated'))
            .fontColor($r('app.color.text_primary'))
            .margin({ right: 8, top: 2 })
            .enabled(!this.busy)
            .onClick(() => this.onMoveUp(device))
        }
        if (canMoveToTop(this.devices, deviceKey(device))) {
          Button($r('app.string.move_to_top'))
            .height(34)
            .fontSize(12)
            .borderRadius(10)
            .backgroundColor($r('app.color.surface_elevated'))
            .fontColor($r('app.color.text_primary'))
            .margin({ right: 8, top: 2 })
            .enabled(!this.busy)
            .onClick(() => this.onMoveToTop(device))
        }
        Button($r('app.string.remove'))
          .height(34)
          .fontSize(12)
          .borderRadius(10)
          .backgroundColor($r('app.color.surface_elevated'))
          .fontColor($r('app.color.danger'))
          .margin({ top: 2 })
          .enabled(!this.busy)
          .onClick(() => this.onRemove(device))
      }
      .width('100%')
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding(16)
    .borderRadius(16)
    .backgroundColor($r('app.color.surface'))
    .border({ width: 1, color: $r('app.color.border') })
  }

  build() {
    Column({ space: 16 }) {
      Column({ space: 10 }) {
        Column({ space: 4 }) {
          Text($r('app.string.app_name'))
            .fontSize(28)
            .fontWeight(FontWeight.Bold)
            .fontColor($r('app.color.text_primary'))
          Text($r('app.string.home_subtitle'))
            .fontSize(14)
            .fontColor($r('app.color.secondary'))
        }
        .alignItems(HorizontalAlign.Start)
        .width('100%')

        Row({ space: 10 }) {
          Button($r('app.string.refresh'))
            .height(38)
            .fontSize(13)
            .borderRadius(10)
            .backgroundColor($r('app.color.surface'))
            .fontColor($r('app.color.primary'))
            .border({ width: 1, color: $r('app.color.border') })
            .enabled(!this.busy && this.devices.length > 0)
            .onClick(() => this.onRefresh())
          Button($r('app.string.settings'))
            .height(38)
            .fontSize(13)
            .borderRadius(10)
            .backgroundColor($r('app.color.surface'))
            .fontColor($r('app.color.text_primary'))
            .border({ width: 1, color: $r('app.color.border') })
            .enabled(!this.busy)
            .onClick(() => this.onOpenSettings())
        }
        .width('100%')
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)

      if (this.refreshing) {
        Row({ space: 8 }) {
          LoadingProgress().width(18).height(18).color($r('app.color.primary'))
          Text($r('app.string.checking_devices'))
            .fontSize(13)
            .fontColor($r('app.color.secondary'))
        }
        .width('100%')
        .padding({ left: 12, right: 12, top: 8, bottom: 8 })
        .borderRadius(12)
        .backgroundColor($r('app.color.surface'))
      }

      if (this.connectingName.length > 0) {
        Row({ space: 8 }) {
          LoadingProgress().width(18).height(18).color($r('app.color.primary'))
          Text(this.autoConnecting
            ? $r('app.string.auto_connect_banner', this.connectingName)
            : $r('app.string.connecting_to', this.connectingName))
            .fontSize(13)
            .fontColor($r('app.color.text_primary'))
            .layoutWeight(1)
        }
        .width('100%')
        .padding(12)
        .borderRadius(12)
        .backgroundColor($r('app.color.badge_bg'))
      }

      if (this.errorKind.length > 0) {
        Column({ space: 10 }) {
          Text(this.errorText(this.errorKind))
            .fontSize(13)
            .fontColor($r('app.color.danger'))
            .width('100%')
          if (this.pendingCookieCount > 0) {
            Button($r('app.string.retry_cookie_cleanup'))
              .height(38)
              .fontSize(13)
              .borderRadius(10)
              .backgroundColor($r('app.color.danger'))
              .fontColor($r('app.color.on_primary'))
              .enabled(!this.busy)
              .onClick(() => this.onRetryCookieCleanup())
          }
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
        .padding(14)
        .borderRadius(14)
        .backgroundColor($r('app.color.surface'))
        .border({ width: 1, color: $r('app.color.danger') })
      } else if (this.pendingCookieCount > 0) {
        Button($r('app.string.retry_cookie_cleanup'))
          .height(40)
          .width('100%')
          .borderRadius(12)
          .backgroundColor($r('app.color.surface'))
          .fontColor($r('app.color.danger'))
          .border({ width: 1, color: $r('app.color.danger') })
          .enabled(!this.busy)
          .onClick(() => this.onRetryCookieCleanup())
      }

      if (this.undoDeviceName.length > 0) {
        Row({ space: 10 }) {
          Text($r('app.string.device_removed_undo', this.undoDeviceName))
            .fontSize(13)
            .fontColor($r('app.color.text_primary'))
            .layoutWeight(1)
          Button($r('app.string.undo'))
            .height(32)
            .fontSize(12)
            .borderRadius(8)
            .backgroundColor($r('app.color.primary'))
            .fontColor($r('app.color.on_primary'))
            .onClick(() => this.onUndoRemove())
        }
        .width('100%')
        .padding({ left: 14, right: 10, top: 10, bottom: 10 })
        .borderRadius(12)
        .backgroundColor($r('app.color.surface'))
        .border({ width: 1, color: $r('app.color.border') })
      }

      if (this.devices.length === 0) {
        Column({ space: 10 }) {
          Text($r('app.string.empty_devices'))
            .fontSize(15)
            .fontWeight(FontWeight.Medium)
            .fontColor($r('app.color.text_primary'))
          Text($r('app.string.home_empty_hint'))
            .fontSize(13)
            .fontColor($r('app.color.secondary'))
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
        .padding(20)
        .borderRadius(16)
        .backgroundColor($r('app.color.surface'))
        .border({ width: 1, color: $r('app.color.border') })
      }

      ForEach(this.devices, (device: PairedDevice) => {
        this.deviceCard(device)
      }, (device: PairedDevice) => deviceKey(device) + '|' + device.displayName + '|' + device.status + '|' + String(device.lastConnectedAt) + '|' + String(device.expiresAt))

      Button($r('app.string.add_computer'))
        .height(50)
        .width('100%')
        .borderRadius(14)
        .backgroundColor($r('app.color.primary'))
        .fontColor($r('app.color.on_primary'))
        .enabled(!this.busy)
        .onClick(() => this.onAddComputer())

      Text($r('app.string.remove_notice'))
        .fontSize(12)
        .fontColor($r('app.color.secondary'))
        .width('100%')
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
  }
}
