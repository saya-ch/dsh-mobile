import { common } from '@kit.AbilityKit'
import { pasteboard } from '@kit.BasicServicesKit'
import { util } from '@kit.ArkTS'
import { APP_VERSION } from '../security/AppVersion'
import {
  AppLanguage,
  DEFAULT_DISPLAY_SCALE,
  MAX_DISPLAY_SCALE,
  MIN_DISPLAY_SCALE,
  SUPPORTED_LANGUAGES,
  SUPPORTED_THEMES,
  ThemeMode,
} from '../model/SettingsModels'
import { ClientLog } from '../model/ClientLog'

@Component
export struct SettingsView {
  @Prop themeMode: ThemeMode = 'system'
  @Prop appLanguage: AppLanguage = 'system'
  @Prop @Watch('onDisplayScalePropChange') displayScale: number = DEFAULT_DISPLAY_SCALE
  @Prop autoConnectLast: boolean = true
  onThemeChange: (mode: ThemeMode) => void = (_mode: ThemeMode) => {}
  onLanguageChange: (language: AppLanguage) => void = (_language: AppLanguage) => {}
  onDisplayScaleChange: (scale: number) => void = (_scale: number) => {}
  onAutoConnectChange: (enabled: boolean) => void = (_enabled: boolean) => {}
  onBack: () => void = () => {}

  @State logText: string = ''
  @State showNotices: boolean = false
  @State noticesText: string = ''
  @State noticesLoaded: boolean = false
  @State private previewScale: number = DEFAULT_DISPLAY_SCALE

  aboutToAppear(): void {
    this.previewScale = this.displayScale
    this.reloadLog()
  }

  private onDisplayScalePropChange(): void {
    this.previewScale = this.displayScale
  }

  private reloadLog(): void {
    this.logText = ClientLog.exportText()
  }

  private themeLabel(mode: ThemeMode): Resource {
    if (mode === 'light') return $r('app.string.theme_light')
    if (mode === 'dark') return $r('app.string.theme_dark')
    return $r('app.string.theme_system')
  }

  private languageLabel(language: AppLanguage): Resource {
    switch (language) {
      case 'en': return $r('app.string.lang_en')
      case 'zh_CN': return $r('app.string.lang_zh_cn')
      case 'ja': return $r('app.string.lang_ja')
      case 'ko': return $r('app.string.lang_ko')
      case 'es': return $r('app.string.lang_es')
      case 'fr': return $r('app.string.lang_fr')
      case 'de': return $r('app.string.lang_de')
      case 'it': return $r('app.string.lang_it')
      default: return $r('app.string.lang_system')
    }
  }

  private copyLog(): void {
    const content: string = ClientLog.exportText()
    if (content.length === 0) return
    try {
      const data: pasteboard.PasteData = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, content)
      pasteboard.getSystemPasteboard().setData(data)
        .then(() => {
          try {
            this.getUIContext().getPromptAction().showToast({
              message: $r('app.string.client_log_copied'),
              duration: 2000,
            })
          } catch (_) {
            // Toast is best-effort feedback.
          }
        })
        .catch(() => {
          ClientLog.warn('settings', 'Failed to copy client log to clipboard')
        })
    } catch (_) {
      ClientLog.warn('settings', 'Clipboard unavailable while copying client log')
    }
  }

  private async toggleNotices(): Promise<void> {
    this.showNotices = !this.showNotices
    if (this.showNotices && !this.noticesLoaded) {
      try {
        const context: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext
        const raw: Uint8Array = await context.resourceManager.getRawFileContent('THIRD_PARTY_NOTICES.txt')
        this.noticesText = util.TextDecoder.create('utf-8').decodeToString(raw)
        this.noticesLoaded = true
      } catch (_) {
        this.noticesText = 'Third-party notices are unavailable in this build.'
        this.noticesLoaded = true
      }
    }
  }

  build() {
    Column({ space: 16 }) {
      Row({ space: 12 }) {
        Text($r('app.string.settings_title'))
          .fontSize(28)
          .fontWeight(FontWeight.Bold)
          .fontColor($r('app.color.text_primary'))
          .layoutWeight(1)
        Button($r('app.string.back'))
          .height(38)
          .fontSize(13)
          .borderRadius(10)
          .backgroundColor($r('app.color.surface'))
          .fontColor($r('app.color.primary'))
          .border({ width: 1, color: $r('app.color.border') })
          .onClick(() => this.onBack())
      }
      .width('100%')

      // Appearance
      Column({ space: 14 }) {
        Text($r('app.string.settings_appearance'))
          .fontSize(16)
          .fontWeight(FontWeight.Medium)
          .fontColor($r('app.color.text_primary'))

        Row({ space: 8 }) {
          ForEach(SUPPORTED_THEMES, (mode: ThemeMode) => {
            Button(this.themeLabel(mode))
              .layoutWeight(1)
              .height(38)
              .fontSize(13)
              .borderRadius(10)
              .backgroundColor(this.themeMode === mode ? $r('app.color.primary') : $r('app.color.surface_elevated'))
              .fontColor(this.themeMode === mode ? $r('app.color.on_primary') : $r('app.color.text_primary'))
              .onClick(() => this.onThemeChange(mode))
          }, (mode: ThemeMode) => mode)
        }
        .width('100%')

        Column({ space: 8 }) {
          Row() {
            Text($r('app.string.settings_display_scale'))
              .fontSize(14)
              .fontColor($r('app.color.text_primary'))
              .layoutWeight(1)
            Text($r('app.string.display_scale_value', this.previewScale))
              .fontSize(14)
              .fontWeight(FontWeight.Medium)
              .fontColor($r('app.color.primary'))
          }
          .width('100%')

          Slider({
            value: this.previewScale,
            min: MIN_DISPLAY_SCALE,
            max: MAX_DISPLAY_SCALE,
            step: 5,
            style: SliderStyle.OutSet,
          })
            .width('100%')
            .selectedColor($r('app.color.primary'))
            .onChange((value: number, mode: SliderChangeMode) => {
              const rounded: number = Math.round(value)
              this.previewScale = rounded
              if (mode === SliderChangeMode.End || mode === SliderChangeMode.Click) {
                this.onDisplayScaleChange(rounded)
              }
            })

          if (this.displayScale !== DEFAULT_DISPLAY_SCALE) {
            Button($r('app.string.display_scale_reset'))
              .height(34)
              .fontSize(12)
              .borderRadius(8)
              .backgroundColor($r('app.color.surface_elevated'))
              .fontColor($r('app.color.text_primary'))
              .onClick(() => {
                this.previewScale = DEFAULT_DISPLAY_SCALE
                this.onDisplayScaleChange(DEFAULT_DISPLAY_SCALE)
              })
          }
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
      .padding(16)
      .borderRadius(16)
      .backgroundColor($r('app.color.surface'))
      .border({ width: 1, color: $r('app.color.border') })

      // Language
      Column({ space: 12 }) {
        Text($r('app.string.settings_language'))
          .fontSize(16)
          .fontWeight(FontWeight.Medium)
          .fontColor($r('app.color.text_primary'))

        Flex({ wrap: FlexWrap.Wrap, justifyContent: FlexAlign.Start }) {
          ForEach(SUPPORTED_LANGUAGES, (language: AppLanguage) => {
            Button(this.languageLabel(language))
              .height(36)
              .fontSize(12)
              .borderRadius(10)
              .margin({ right: 8, bottom: 8 })
              .backgroundColor(this.appLanguage === language ? $r('app.color.primary') : $r('app.color.surface_elevated'))
              .fontColor(this.appLanguage === language ? $r('app.color.on_primary') : $r('app.color.text_primary'))
              .onClick(() => this.onLanguageChange(language))
          }, (language: AppLanguage) => language)
        }
        .width('100%')

        Text($r('app.string.lang_restart_hint'))
          .fontSize(12)
          .fontColor($r('app.color.secondary'))
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
      .padding(16)
      .borderRadius(16)
      .backgroundColor($r('app.color.surface'))
      .border({ width: 1, color: $r('app.color.border') })

      // Connection
      Column({ space: 10 }) {
        Text($r('app.string.settings_connection'))
          .fontSize(16)
          .fontWeight(FontWeight.Medium)
          .fontColor($r('app.color.text_primary'))

        Row({ space: 12 }) {
          Column({ space: 4 }) {
            Text($r('app.string.auto_connect_label'))
              .fontSize(14)
              .fontColor($r('app.color.text_primary'))
            Text($r('app.string.auto_connect_desc'))
              .fontSize(12)
              .fontColor($r('app.color.secondary'))
          }
          .alignItems(HorizontalAlign.Start)
          .layoutWeight(1)

          Toggle({ type: ToggleType.Switch, isOn: this.autoConnectLast })
            .selectedColor($r('app.color.primary'))
            .onChange((isOn: boolean) => {
              this.onAutoConnectChange(isOn)
            })
        }
        .width('100%')
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
      .padding(16)
      .borderRadius(16)
      .backgroundColor($r('app.color.surface'))
      .border({ width: 1, color: $r('app.color.border') })

      // Diagnostics
      Column({ space: 10 }) {
        Row({ space: 8 }) {
          Text($r('app.string.settings_diagnostics'))
            .fontSize(16)
            .fontWeight(FontWeight.Medium)
            .fontColor($r('app.color.text_primary'))
            .layoutWeight(1)
          Button($r('app.string.client_log_copy'))
            .height(32)
            .fontSize(12)
            .borderRadius(8)
            .backgroundColor($r('app.color.surface_elevated'))
            .fontColor($r('app.color.primary'))
            .enabled(this.logText.length > 0)
            .onClick(() => this.copyLog())
          Button($r('app.string.client_log_clear'))
            .height(32)
            .fontSize(12)
            .borderRadius(8)
            .backgroundColor($r('app.color.surface_elevated'))
            .fontColor($r('app.color.danger'))
            .enabled(this.logText.length > 0)
            .onClick(() => {
              ClientLog.clear()
              this.reloadLog()
            })
        }
        .width('100%')

        Text($r('app.string.client_log_title'))
          .fontSize(12)
          .fontColor($r('app.color.secondary'))

        if (this.logText.length === 0) {
          Text($r('app.string.client_log_empty'))
            .fontSize(12)
            .fontColor($r('app.color.secondary'))
            .width('100%')
            .padding(12)
            .borderRadius(10)
            .backgroundColor($r('app.color.surface_elevated'))
        } else {
          Scroll() {
            Text(this.logText)
              .fontSize(11)
              .fontColor($r('app.color.text_primary'))
              .copyOption(CopyOptions.InApp)
              .width('100%')
          }
          .width('100%')
          .constraintSize({ maxHeight: 200 })
          .padding(12)
          .borderRadius(10)
          .backgroundColor($r('app.color.surface_elevated'))
        }
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
      .padding(16)
      .borderRadius(16)
      .backgroundColor($r('app.color.surface'))
      .border({ width: 1, color: $r('app.color.border') })

      // About
      Column({ space: 10 }) {
        Text($r('app.string.settings_about'))
          .fontSize(16)
          .fontWeight(FontWeight.Medium)
          .fontColor($r('app.color.text_primary'))

        Row() {
          Text($r('app.string.about_version'))
            .fontSize(14)
            .fontColor($r('app.color.secondary'))
            .layoutWeight(1)
          Text(APP_VERSION)
            .fontSize(14)
            .fontColor($r('app.color.text_primary'))
        }
        .width('100%')

        Row() {
          Text($r('app.string.about_platform'))
            .fontSize(14)
            .fontColor($r('app.color.secondary'))
            .layoutWeight(1)
          Text($r('app.string.about_platform_value'))
            .fontSize(14)
            .fontColor($r('app.color.text_primary'))
        }
        .width('100%')

        Text($r('app.string.about_unreleased'))
          .fontSize(12)
          .fontColor($r('app.color.warning'))
          .width('100%')

        Button(this.showNotices ? $r('app.string.about_notices_close') : $r('app.string.about_notices'))
          .height(38)
          .fontSize(13)
          .borderRadius(10)
          .backgroundColor($r('app.color.surface_elevated'))
          .fontColor($r('app.color.primary'))
          .onClick(() => {
            this.toggleNotices()
          })

        if (this.showNotices) {
          Scroll() {
            Text(this.noticesText)
              .fontSize(11)
              .fontColor($r('app.color.secondary'))
              .width('100%')
          }
          .width('100%')
          .constraintSize({ maxHeight: 220 })
          .padding(12)
          .borderRadius(10)
          .backgroundColor($r('app.color.surface_elevated'))
        }
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
      .padding(16)
      .borderRadius(16)
      .backgroundColor($r('app.color.surface'))
      .border({ width: 1, color: $r('app.color.border') })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
  }
}
