import { pasteboard } from '@kit.BasicServicesKit'
import {
  DiscoveredGateway,
  GatewayOrigin,
  isCpolarHost,
  needsTailscaleVpnNotice,
  parseManualOriginInput,
} from '../security/GatewayPolicy'
import { ClientLog } from '../model/ClientLog'

@Component
export struct PairView {
  @Link pairUrl: string
  @Link pairingName: string
  @Prop busy: boolean = false
  @Prop errorKind: string = ''
  @Prop discovering: boolean = false
  @Prop hasScanned: boolean = false
  @Link discovered: DiscoveredGateway[]
  onPair: () => void = () => {}
  onScanQr: () => void = () => {}
  onDiscoverLan: () => void = () => {}
  onUseManualOrigin: (origin: GatewayOrigin) => void = (_origin: GatewayOrigin) => {}
  onBack: () => void = () => {}
  errorText: (kind: string) => Resource = (_kind: string) => $r('app.string.error_network')

  @State activeTab: string = 'LINK'
  @State manualAddress: string = ''
  @State manualError: boolean = false
  @State showDiscoveredHint: boolean = false

  private manualHost(): string {
    const parsed: GatewayOrigin | null = parseManualOriginInput(this.manualAddress)
    return parsed !== null ? parsed.host : ''
  }

  private async readPasteboardFromButton(): Promise<void> {
    if (this.busy) return
    try {
      const systemPasteboard: pasteboard.SystemPasteboard = pasteboard.getSystemPasteboard()
      const data: pasteboard.PasteData = await systemPasteboard.getData()
      const text: string = data.getPrimaryText()
      if (text.trim().length > 0) {
        this.pairUrl = text.trim()
      }
    } catch (_) {
      ClientLog.warn('pair', 'PasteButton failed to read clipboard text')
    }
  }

  private submitManualAddress(): void {
    const origin: GatewayOrigin | null = parseManualOriginInput(this.manualAddress)
    if (origin === null) {
      this.manualError = true
      return
    }
    this.manualError = false
    this.onUseManualOrigin(origin)
    this.activeTab = 'LINK'
  }

  build() {
    Column({ space: 16 }) {
      Text($r('app.string.pair_title'))
        .fontSize(28)
        .fontWeight(FontWeight.Bold)
        .fontColor($r('app.color.text_primary'))

      Row({ space: 8 }) {
        Button($r('app.string.pair_tab_link'))
          .layoutWeight(1)
          .height(40)
          .fontSize(14)
          .borderRadius(10)
          .backgroundColor(this.activeTab === 'LINK' ? $r('app.color.primary') : $r('app.color.surface_elevated'))
          .fontColor(this.activeTab === 'LINK' ? $r('app.color.on_primary') : $r('app.color.text_primary'))
          .onClick(() => {
            this.activeTab = 'LINK'
          })
        Button($r('app.string.pair_tab_manual'))
          .layoutWeight(1)
          .height(40)
          .fontSize(14)
          .borderRadius(10)
          .backgroundColor(this.activeTab === 'MANUAL' ? $r('app.color.primary') : $r('app.color.surface_elevated'))
          .fontColor(this.activeTab === 'MANUAL' ? $r('app.color.on_primary') : $r('app.color.text_primary'))
          .onClick(() => {
            this.activeTab = 'MANUAL'
          })
      }
      .width('100%')
      .padding(4)
      .borderRadius(14)
      .backgroundColor($r('app.color.surface'))
      .border({ width: 1, color: $r('app.color.border') })

      if (this.activeTab === 'LINK') {
        Column({ space: 14 }) {
          Text($r('app.string.pair_help'))
            .fontSize(13)
            .fontColor($r('app.color.secondary'))
            .width('100%')

          TextArea({ text: this.pairUrl, placeholder: $r('app.string.pair_placeholder') })
            .height(110)
            .fontSize(13)
            .fontColor($r('app.color.text_primary'))
            .backgroundColor($r('app.color.surface_elevated'))
            .borderRadius(12)
            .onChange((value: string) => {
              this.pairUrl = value
            })

          Row({ space: 10 }) {
            PasteButton({ text: PasteDescription.PASTE, buttonType: ButtonType.Normal })
              .height(40)
              .fontSize(13)
              .borderRadius(10)
              .backgroundColor($r('app.color.surface_elevated'))
              .fontColor($r('app.color.primary'))
              .onClick((_event: ClickEvent, result: PasteButtonOnClickResult) => {
                if (result === PasteButtonOnClickResult.SUCCESS) {
                  this.readPasteboardFromButton()
                }
              })
            Text($r('app.string.paste_link'))
              .fontSize(12)
              .fontColor($r('app.color.secondary'))
          }
          .width('100%')
          .alignItems(VerticalAlign.Center)

          TextInput({ text: this.pairingName, placeholder: $r('app.string.name_placeholder') })
            .height(46)
            .maxLength(32)
            .fontSize(14)
            .fontColor($r('app.color.text_primary'))
            .backgroundColor($r('app.color.surface_elevated'))
            .borderRadius(12)
            .onChange((value: string) => {
              this.pairingName = value
            })

          if (this.errorKind.length > 0) {
            Text(this.errorKind === 'DEVICE_LIMIT'
              ? $r('app.string.device_limit_notice')
              : this.errorText(this.errorKind))
              .fontColor($r('app.color.danger'))
              .fontSize(13)
              .width('100%')
          }

          Button($r('app.string.pair_action'))
            .height(48)
            .width('100%')
            .borderRadius(12)
            .backgroundColor($r('app.color.primary'))
            .fontColor($r('app.color.on_primary'))
            .enabled(!this.busy)
            .onClick(() => this.onPair())

          Button($r('app.string.scan_qr'))
            .height(46)
            .width('100%')
            .borderRadius(12)
            .backgroundColor($r('app.color.surface_elevated'))
            .fontColor($r('app.color.text_primary'))
            .enabled(!this.busy)
            .onClick(() => this.onScanQr())

          Text($r('app.string.pair_security_note'))
            .fontSize(12)
            .fontColor($r('app.color.secondary'))
            .width('100%')
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
        .padding(16)
        .borderRadius(16)
        .backgroundColor($r('app.color.surface'))
        .border({ width: 1, color: $r('app.color.border') })
      } else {
        Column({ space: 14 }) {
          Text($r('app.string.pair_manual_title'))
            .fontSize(16)
            .fontWeight(FontWeight.Medium)
            .fontColor($r('app.color.text_primary'))
          Text($r('app.string.pair_manual_help'))
            .fontSize(13)
            .fontColor($r('app.color.secondary'))

          TextInput({ text: this.manualAddress, placeholder: $r('app.string.pair_manual_placeholder') })
            .height(46)
            .fontSize(14)
            .fontColor($r('app.color.text_primary'))
            .backgroundColor($r('app.color.surface_elevated'))
            .borderRadius(12)
            .onChange((value: string) => {
              this.manualAddress = value
              this.manualError = false
            })

          if (this.manualHost().length > 0 && needsTailscaleVpnNotice(this.manualHost())) {
            Text($r('app.string.notice_tailscale_vpn'))
              .fontSize(12)
              .fontColor($r('app.color.warning'))
              .width('100%')
              .padding(10)
              .borderRadius(10)
              .backgroundColor($r('app.color.surface_elevated'))
          } else if (this.manualHost().length > 0 && isCpolarHost(this.manualHost())) {
            Text($r('app.string.notice_cpolar'))
              .fontSize(12)
              .fontColor($r('app.color.warning'))
              .width('100%')
              .padding(10)
              .borderRadius(10)
              .backgroundColor($r('app.color.surface_elevated'))
          }

          if (this.manualError) {
            Text($r('app.string.error_invalid_pair'))
              .fontSize(13)
              .fontColor($r('app.color.danger'))
              .width('100%')
          }

          if (this.showDiscoveredHint) {
            Text($r('app.string.discovered_hint'))
              .fontSize(12)
              .fontColor($r('app.color.primary'))
              .width('100%')
              .padding(10)
              .borderRadius(10)
              .backgroundColor($r('app.color.badge_bg'))
          }

          Button($r('app.string.discovered_use'))
            .height(46)
            .width('100%')
            .borderRadius(12)
            .backgroundColor($r('app.color.primary'))
            .fontColor($r('app.color.on_primary'))
            .enabled(!this.busy)
            .onClick(() => this.submitManualAddress())
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
        .padding(16)
        .borderRadius(16)
        .backgroundColor($r('app.color.surface'))
        .border({ width: 1, color: $r('app.color.border') })
      }

      Column({ space: 12 }) {
        Row({ space: 10 }) {
          Text($r('app.string.discovered_title'))
            .fontSize(16)
            .fontWeight(FontWeight.Medium)
            .fontColor($r('app.color.text_primary'))
            .layoutWeight(1)
          Button(this.discovering ? $r('app.string.discovering_lan') : $r('app.string.discover_lan'))
            .height(36)
            .fontSize(12)
            .borderRadius(10)
            .backgroundColor($r('app.color.surface_elevated'))
            .fontColor($r('app.color.primary'))
            .enabled(!this.busy && !this.discovering)
            .onClick(() => this.onDiscoverLan())
        }
        .width('100%')

        if (this.discovering) {
          Row({ space: 8 }) {
            LoadingProgress().width(18).height(18).color($r('app.color.primary'))
            Text($r('app.string.discovering_lan'))
              .fontSize(13)
              .fontColor($r('app.color.secondary'))
          }
          .width('100%')
        } else if (this.discovered.length === 0 && this.hasScanned) {
          Text($r('app.string.discovered_empty'))
            .fontSize(13)
            .fontColor($r('app.color.secondary'))
            .width('100%')
        }

        ForEach(this.discovered, (gateway: DiscoveredGateway) => {
          Row({ space: 10 }) {
            Column({ space: 2 }) {
              Text(gateway.deviceName)
                .fontSize(14)
                .fontWeight(FontWeight.Medium)
                .fontColor($r('app.color.text_primary'))
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
              Text(gateway.origin.serialized)
                .fontSize(12)
                .fontColor($r('app.color.secondary'))
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
            }
            .alignItems(HorizontalAlign.Start)
            .layoutWeight(1)
            Button($r('app.string.discovered_use'))
              .height(34)
              .fontSize(12)
              .borderRadius(10)
              .backgroundColor($r('app.color.primary'))
              .fontColor($r('app.color.on_primary'))
              .onClick(() => {
                this.manualAddress = gateway.origin.serialized
                this.manualError = false
                this.showDiscoveredHint = true
                this.activeTab = 'MANUAL'
              })
          }
          .width('100%')
          .padding(12)
          .borderRadius(12)
          .backgroundColor($r('app.color.surface_elevated'))
        }, (gateway: DiscoveredGateway) => gateway.instanceId + '|' + gateway.origin.serialized)
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
      .padding(16)
      .borderRadius(16)
      .backgroundColor($r('app.color.surface'))
      .border({ width: 1, color: $r('app.color.border') })

      Button($r('app.string.back'))
        .height(46)
        .width('100%')
        .borderRadius(12)
        .backgroundColor($r('app.color.surface'))
        .fontColor($r('app.color.primary'))
        .border({ width: 1, color: $r('app.color.border') })
        .enabled(!this.busy)
        .onClick(() => this.onBack())
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
  }
}
