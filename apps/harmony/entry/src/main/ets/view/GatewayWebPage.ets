import { webview } from '@kit.ArkWeb'
import { common } from '@kit.AbilityKit'
import { USER_AGENT } from '../security/AppVersion'
import {
  GatewayOrigin,
  isExternalHttps,
  isGatewayLoginPath,
  isPinnedAuthority,
  isSameOrigin,
  NavigationAction,
  navigationDecision,
  normalizeOrigin,
} from '../security/GatewayPolicy'
import { CertificateTrust } from '../security/CertificateTrust'
import { SslRequestTracker } from '../security/SslRequestTracker'
import { safeDocumentPath } from '../model/PairingModels'
import { ThemeMode } from '../model/SettingsModels'
import { DownloadEventKind, DownloadManager } from '../model/DownloadManager'
import { BridgeCallbacks, WebBridgeController } from './WebBridgeController'
import { ClientLog } from '../model/ClientLog'

/** API 20+ HTTPS-only ArkWeb shell using an exact-origin WebMessagePort bridge. */
@Component
export struct GatewayWebPage {
  origin: string = ''
  caPem: string = ''
  initialUrl: string = ''
  @Prop @Watch('onDisplayScaleChange') displayScale: number = 100
  @Prop themeMode: ThemeMode = 'system'
  @StorageProp('safeTopVp') safeTopVp: number = 0
  @StorageProp('safeBottomVp') safeBottomVp: number = 0
  @StorageProp('imeVisible') @Watch('onImeVisibleChange') imeVisible: boolean = false
  onClose: () => void = () => {}
  onError: (kind: string) => void = (_kind: string) => {}
  onDocumentPathChange: (path: string) => void = (_path: string) => {}
  onSetDisplayScale: (percent: number) => void = (_percent: number) => {}
  onRenewSession: (
    requestId: string,
    isCurrent: () => boolean,
    done: (ok: boolean, errorCode: string, errorMessage: string) => void,
  ) => void = (_requestId: string, _isCurrent: () => boolean, done: (ok: boolean, errorCode: string, errorMessage: string) => void) => {
    done(false, 'unavailable', 'session renewal is unavailable')
  }
  onCancelRenewSession: (requestId: string) => void = (_requestId: string) => {}
  onDeviceRevoked: () => void = () => {}
  onRegisterBackHandler: (handler: (() => boolean) | null) => void = (_handler: (() => boolean) | null) => {}

  private controller: webview.WebviewController = new webview.WebviewController()
  private gatewayOrigin: GatewayOrigin | null = null
  private generation: number = 0
  private active: boolean = false
  private controllerAttached: boolean = false
  private authExpiredNotified: boolean = false
  private currentPageUrl: string = ''
  private lastSavedDocPath: string = ''
  private bridgeInstalledUrl: string = ''
  private readonly sslTracker: SslRequestTracker = new SslRequestTracker(32)
  private downloadDelegate: webview.WebDownloadDelegate = new webview.WebDownloadDelegate()
  private downloadManager: DownloadManager | null = null
  private bridge: WebBridgeController | null = null
  @State progress: number = 0
  @State failed: boolean = false
  @State errorDetail: string = ''
  @State pageBgColor: ResourceColor = $r('app.color.background')
  @State notice: ResourceStr = ''
  @State showNotice: boolean = false

  private hostContext(): common.UIAbilityContext {
    return this.getUIContext().getHostContext() as common.UIAbilityContext
  }

  aboutToAppear(): void {
    this.active = true
    this.gatewayOrigin = normalizeOrigin(this.origin)
    this.onRegisterBackHandler(() => this.handleHardwareBack())
    if (this.gatewayOrigin === null || !isSameOrigin(this.gatewayOrigin, this.initialUrl)) {
      this.active = false
      this.failed = true
      this.progress = 100
      this.onError('NETWORK')
      return
    }
    const origin: GatewayOrigin = this.gatewayOrigin
    const context: common.UIAbilityContext = this.hostContext()
    this.downloadManager = new DownloadManager(context, origin, (kind: DownloadEventKind, filename: string) => {
      this.handleDownloadEvent(kind, filename)
    })
    this.downloadManager.attach(this.downloadDelegate)

    const callbacks: BridgeCallbacks = {
      getDisplayScale: (): number => this.displayScale,
      onSetDisplayScale: (percent: number): void => {
        this.onSetDisplayScale(percent)
      },
      onSwitchComputer: (): void => {
        this.closeToHome()
      },
      onDeviceRevoked: (): void => {
        this.onDeviceRevoked()
      },
      onPageBackgroundColor: (hex: string): void => {
        if (this.active) this.pageBgColor = hex
      },
      onRenewSession: (
        requestId: string,
        isCurrent: () => boolean,
        done: (ok: boolean, errorCode: string, errorMessage: string) => void,
      ): void => {
        this.onRenewSession(requestId, isCurrent, done)
      },
      onCancelRenewSession: (requestId: string): void => {
        this.onCancelRenewSession(requestId)
      },
      onClipboardFeedback: (copied: boolean): void => {
        this.showToastMessage(copied ? $r('app.string.web_clipboard_copied') : $r('app.string.web_clipboard_failed'))
      },
    }
    this.bridge = new WebBridgeController(context, this.controller, origin, callbacks)
    this.bridge.updateKeyboardState(this.imeVisible)
  }

  aboutToDisappear(): void {
    const wasActive: boolean = this.active
    this.active = false
    this.generation += 1
    this.sslTracker.cancelAll()
    this.onRegisterBackHandler(null)
    if (this.bridge !== null) {
      this.bridge.dispose()
      this.bridge = null
    }
    if (this.downloadManager !== null) {
      this.downloadManager.dispose()
      this.downloadManager = null
    }
    if (this.controllerAttached) {
      try {
        this.controller.clearSslCache()
      } catch (_) {
        this.failed = true
        this.progress = 100
        if (wasActive) this.onError('TLS')
      }
    }
  }

  private onImeVisibleChange(): void {
    if (this.bridge !== null) {
      this.bridge.updateKeyboardState(this.imeVisible)
    }
  }

  private onDisplayScaleChange(): void {
    // Bound directly to .textZoomRatio(this.displayScale) in build().
  }

  private handleHardwareBack(): boolean {
    if (!this.active || !this.controllerAttached || this.failed) return false
    try {
      if (this.controller.accessStep(-1)) {
        this.controller.backward()
        return true
      }
    } catch (_) {
      return false
    }
    return false
  }

  private handleDownloadEvent(kind: DownloadEventKind, filename: string): void {
    if (!this.active) return
    if (kind === 'STARTED') {
      this.showToastMessage($r('app.string.web_download_started', filename))
    } else if (kind === 'SAVED') {
      this.showToastMessage($r('app.string.web_download_saved', filename))
    } else if (kind === 'CANCELLED') {
      this.showToastMessage($r('app.string.web_download_cancelled'))
    } else if (kind === 'TOO_LARGE') {
      this.showMessage($r('app.string.web_download_too_large'))
    } else if (kind === 'BLOCKED') {
      this.showMessage($r('app.string.web_download_blocked'))
    } else {
      this.showMessage($r('app.string.web_download_failed'))
    }
  }

  private showToastMessage(message: ResourceStr): void {
    try {
      this.getUIContext().getPromptAction().showToast({ message, duration: 2200 })
    } catch (_) {
      this.showMessage(message)
    }
  }

  private clearSslDecisions(): boolean {
    if (!this.controllerAttached) return true
    try {
      this.controller.clearSslCache()
      return true
    } catch (_) {
      // A failed clear is not proof that an older allow decision disappeared.
      const wasActive: boolean = this.active
      this.active = false
      this.generation += 1
      this.sslTracker.cancelAll()
      this.failed = true
      this.progress = 100
      if (wasActive) this.onError('TLS')
      return false
    }
  }

  private notifyAuthExpired(): void {
    if (this.authExpiredNotified || !this.active) return
    this.authExpiredNotified = true
    this.active = false
    this.generation += 1
    this.sslTracker.cancelAll()
    if (this.bridge !== null) this.bridge.reset()
    this.failed = true
    this.progress = 100
    Promise.resolve().then(() => {
      this.onError('AUTH')
    })
  }

  private showMessage(message: ResourceStr): void {
    this.notice = message
    this.showNotice = true
  }

  private persistDocumentPath(url: string): void {
    const origin: GatewayOrigin | null = this.gatewayOrigin
    if (origin === null || !isSameOrigin(origin, url) || isGatewayLoginPath(origin, url)) return
    const schemeEnd: number = url.toLowerCase().indexOf('://')
    const pathAt: number = schemeEnd >= 0 ? url.indexOf('/', schemeEnd + 3) : -1
    const rawPath: string = pathAt >= 0 ? url.substring(pathAt) : '/'
    const sanitized: string = safeDocumentPath(rawPath)
    if (sanitized !== this.lastSavedDocPath) {
      this.lastSavedDocPath = sanitized
      this.onDocumentPathChange(sanitized)
    }
  }

  private ensureBridgeInstalled(url: string): void {
    const origin: GatewayOrigin | null = this.gatewayOrigin
    if (!this.active || origin === null || this.bridge === null) return
    if (!isSameOrigin(origin, url) || isGatewayLoginPath(origin, url)) return
    if (this.bridgeInstalledUrl === url) return
    this.bridgeInstalledUrl = url
    this.bridge.installForPage(url)
  }

  private loadInitialPage(): void {
    const origin: GatewayOrigin | null = this.gatewayOrigin
    if (!this.active || origin === null || !isSameOrigin(origin, this.initialUrl)) return
    try {
      // The controller is attached: set UA before the first real navigation.
      this.currentPageUrl = this.initialUrl
      this.controller.setCustomUserAgent(this.controller.getUserAgent() + ' ' + USER_AGENT)
      this.controller.loadUrl(this.initialUrl)
    } catch (_) {
      this.failed = true
      this.progress = 100
      this.errorDetail = 'load_failed'
      this.onError('NETWORK')
    }
  }

  private retryCurrent(): void {
    if (!this.controllerAttached || this.gatewayOrigin === null) {
      this.closeToHome()
      return
    }
    const target: string = isSameOrigin(this.gatewayOrigin, this.currentPageUrl)
      ? this.currentPageUrl
      : this.initialUrl
    if (!isSameOrigin(this.gatewayOrigin, target)) {
      this.closeToHome()
      return
    }
    this.failed = false
    this.errorDetail = ''
    this.progress = 0
    this.bridgeInstalledUrl = ''
    try {
      this.controller.loadUrl(target)
    } catch (_) {
      this.failed = true
      this.progress = 100
      this.errorDetail = 'retry_failed'
    }
  }

  private closeToHome(): void {
    if (!this.clearSslDecisions()) return
    this.active = false
    this.generation += 1
    this.sslTracker.cancelAll()
    if (this.bridge !== null) this.bridge.reset()
    this.onClose()
  }

  private openExternal(url: string): void {
    try {
      this.hostContext().openLink(url).catch(() => {
        this.showMessage($r('app.string.web_external_error'))
      })
    } catch (_) {
      this.showMessage($r('app.string.web_external_error'))
    }
  }

  /** Return true to cancel the navigation. Subframes never open external links. */
  private shouldBlockNavigation(request: WebResourceRequest): boolean {
    if (!this.active) return true
    const origin: GatewayOrigin | null = this.gatewayOrigin
    if (origin === null) return true
    const candidate: string = request.getRequestUrl()
    if (candidate === 'about:blank') return false
    if (request.isMainFrame() && isGatewayLoginPath(origin, candidate)) {
      try {
        this.controller.stop()
      } catch (_) {
        // Returning true also cancels the navigation.
      }
      this.notifyAuthExpired()
      return true
    }
    if (!request.isMainFrame()) return !isSameOrigin(origin, candidate)

    const decision: NavigationAction = navigationDecision(
      origin,
      candidate,
      true,
      request.isRequestGesture(),
    )
    if (decision === 'ALLOW') return false
    if (decision === 'EXTERNAL' && request.isRequestGesture() && isExternalHttps(candidate)) {
      this.openExternal(candidate)
    }
    return true
  }

  private handleSslError(event: SslErrorEvent): void {
    const origin: GatewayOrigin | null = this.gatewayOrigin
    const chain: Array<Uint8Array> | undefined = event.certChainData
    const pageUrl: string = this.currentPageUrl || this.initialUrl
    const requestUrl: string = event.url
    if (!this.active || origin === null || event.error !== SslError.Untrusted ||
      this.caPem.length === 0 || chain === undefined || chain.length === 0 ||
      !isPinnedAuthority(origin, requestUrl) || !isPinnedAuthority(origin, pageUrl)) {
      event.handler.handleCancel()
      return
    }

    const generation: number = this.generation
    const requestId: number | null = this.sslTracker.admit(generation, () => {
      try {
        event.handler.handleCancel()
      } catch (_) {
        // The callback may already have been settled by ArkWeb.
      }
    })
    if (requestId === null) {
      event.handler.handleCancel()
      return
    }

    let verification: Promise<boolean>
    try {
      verification = CertificateTrust.verifyWebChain(chain, origin.host, this.caPem)
    } catch (_) {
      if (this.sslTracker.take(requestId)) {
        event.handler.handleCancel()
      }
      return
    }

    verification.then((verified: boolean) => {
      if (!this.sslTracker.take(requestId)) return
      const currentOrigin: GatewayOrigin | null = this.gatewayOrigin
      const stillValid: boolean = verified && this.active && generation === this.generation &&
        currentOrigin !== null && isPinnedAuthority(currentOrigin, requestUrl) &&
        isPinnedAuthority(currentOrigin, pageUrl) &&
        isPinnedAuthority(currentOrigin, this.currentPageUrl || this.initialUrl)
      if (stillValid) {
        event.handler.handleConfirm()
      } else {
        event.handler.handleCancel()
      }
    }).catch(() => {
      if (this.sslTracker.take(requestId)) {
        event.handler.handleCancel()
      }
    })
  }

  private webDarkMode(): WebDarkMode {
    if (this.themeMode === 'dark') return WebDarkMode.On
    if (this.themeMode === 'light') return WebDarkMode.Off
    return WebDarkMode.Auto
  }

  build() {
    Column() {
      Stack({ alignContent: Alignment.Top }) {
        Web({ src: 'about:blank', controller: this.controller })
          .width('100%')
          .height('100%')
          .javaScriptAccess(true)
          .domStorageAccess(true)
          .fileAccess(false)
          .geolocationAccess(false)
          .mixedMode(MixedMode.None)
          .multiWindowAccess(false)
          .darkMode(this.webDarkMode())
          .textZoomRatio(this.displayScale)
          .backgroundColor(this.pageBgColor)
          .onControllerAttached(() => {
            if (!this.active) return
            this.controllerAttached = true
            // The controller must be attached before clearing SSL decisions.
            // This happens before any authenticated navigation, not at mount time.
            if (!this.clearSslDecisions()) return
            this.controller.setDownloadDelegate(this.downloadDelegate)
            this.loadInitialPage()
          })
          .onPageBegin((event: OnPageBeginEvent) => {
            if (!this.active) return
            const origin: GatewayOrigin | null = this.gatewayOrigin
            if (origin !== null && isGatewayLoginPath(origin, event.url)) {
              try {
                this.controller.stop()
              } catch (_) {
                // Active flag and deferred AUTH notification still exit the shell.
              }
              this.notifyAuthExpired()
              return
            }
            this.generation += 1
            this.sslTracker.cancelAll()
            this.bridgeInstalledUrl = ''
            if (this.bridge !== null) this.bridge.reset()
            if (!this.clearSslDecisions()) return
            this.currentPageUrl = event.url
            this.progress = 0
            this.failed = false
            this.errorDetail = ''
            this.notice = ''
            this.showNotice = false
          })
          .onPageVisible((event: OnPageVisibleEvent) => {
            if (!this.active) return
            this.currentPageUrl = event.url
            this.ensureBridgeInstalled(event.url)
            this.persistDocumentPath(event.url)
          })
          .onPageEnd((event: OnPageEndEvent) => {
            if (!this.active) return
            this.currentPageUrl = event.url
            this.progress = 100
            this.ensureBridgeInstalled(event.url)
            this.persistDocumentPath(event.url)
          })
          .onProgressChange((event: OnProgressChangeEvent) => {
            if (!this.active) return
            this.progress = event.newProgress
          })
          .onLoadIntercept((event: OnLoadInterceptEvent) => {
            return this.shouldBlockNavigation(event.data)
          })
          .onOverrideUrlLoading((request: WebResourceRequest) => {
            return this.shouldBlockNavigation(request)
          })
          .onSslErrorEvent((event: SslErrorEvent) => {
            this.handleSslError(event)
          })
          .onErrorReceive((event: OnErrorReceiveEvent) => {
            if (!this.active) return
            if (event.request.isMainFrame()) {
              let detail: string = ''
              try {
                detail = event.error.getErrorInfo()
              } catch (_) {
                detail = ''
              }
              ClientLog.warn('web', 'Main frame load error: ' + detail)
              this.failed = true
              this.progress = 100
              this.errorDetail = detail
            }
          })
          .onHttpErrorReceive((event: OnHttpErrorReceiveEvent) => {
            if (!this.active) return
            const status: number = event.response.getResponseCode()
            if (event.request.isMainFrame() && (status === 401 || status === 403)) {
              this.notifyAuthExpired()
            }
          })
          .onDownloadStart((_event: OnDownloadStartEvent) => {
            // DownloadManager attached via WebDownloadDelegate owns staging and saving.
          })
          .onShowFileSelector((_event: OnShowFileSelectorEvent) => {
            // ArkWeb owns the system picker; this shell grants no extra permission.
            return false
          })
          .onPermissionRequest((event: OnPermissionRequestEvent) => {
            event.request.deny()
          })

        if (this.progress > 0 && this.progress < 100 && !this.failed) {
          Progress({ value: this.progress, total: 100, type: ProgressType.Linear })
            .width('100%')
            .height(2)
            .color($r('app.color.primary'))
            .backgroundColor(Color.Transparent)
        }

        if (this.failed) {
          Column({ space: 14 }) {
            Text($r('app.string.web_load_failed'))
              .fontSize(18)
              .fontWeight(FontWeight.Medium)
              .fontColor($r('app.color.text_primary'))
              .textAlign(TextAlign.Center)
            if (this.errorDetail.length > 0) {
              Text($r('app.string.web_error_detail', this.errorDetail))
                .fontSize(13)
                .fontColor($r('app.color.secondary'))
                .textAlign(TextAlign.Center)
            }
            Row({ space: 12 }) {
              Button($r('app.string.retry'))
                .height(44)
                .backgroundColor($r('app.color.primary'))
                .fontColor($r('app.color.on_primary'))
                .borderRadius(12)
                .onClick(() => {
                  this.retryCurrent()
                })
              Button($r('app.string.switch_computer'))
                .height(44)
                .backgroundColor($r('app.color.surface_elevated'))
                .fontColor($r('app.color.text_primary'))
                .borderRadius(12)
                .onClick(() => {
                  this.closeToHome()
                })
            }
            .margin({ top: 6 })
          }
          .justifyContent(FlexAlign.Center)
          .padding(24)
          .width('100%')
          .height('100%')
          .backgroundColor($r('app.color.background'))
        }
      }
      .layoutWeight(1)
      .width('100%')

      if (this.showNotice) {
        Row({ space: 8 }) {
          Text(this.notice)
            .fontSize(13)
            .fontColor($r('app.color.text_primary'))
            .layoutWeight(1)
          Button($r('app.string.close'))
            .height(30)
            .fontSize(12)
            .backgroundColor($r('app.color.surface_elevated'))
            .fontColor($r('app.color.text_primary'))
            .onClick(() => {
              this.showNotice = false
            })
        }
        .width('100%')
        .padding({ left: 14, right: 10, top: 8, bottom: 8 })
        .backgroundColor($r('app.color.surface'))
        .border({ width: { top: 1 }, color: $r('app.color.border') })
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.pageBgColor)
    .padding({ top: this.safeTopVp, bottom: this.imeVisible ? 0 : this.safeBottomVp })
  }
}
