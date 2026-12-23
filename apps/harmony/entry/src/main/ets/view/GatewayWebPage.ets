import { webview } from '@kit.ArkWeb'
import { common } from '@kit.AbilityKit'
import {
  GatewayOrigin,
  NavigationAction,
  isExternalHttps,
  isPinnedAuthority,
  isSameOrigin,
  navigationDecision,
  normalizeOrigin,
} from '../security/GatewayPolicy.ets'
import { CertificateTrust } from '../security/CertificateTrust.ets'

const USER_AGENT: string = 'DSHMobileHarmonyOS/0.1.0'

/** API 20+ HTTPS-only ArkWeb shell. No object or method is exposed to page JavaScript. */
@Component
export struct GatewayWebPage {
  origin: string = ''
  caPem: string = ''
  initialUrl: string = ''
  onClose: () => void = () => {}
  onError: (kind: string) => void = (kind: string) => {}

  private controller: webview.WebviewController = new webview.WebviewController()
  private gatewayOrigin: GatewayOrigin | null = null
  private generation: number = 0
  private active: boolean = false
  private currentPageUrl: string = ''
  private sslGeneration: number = -1
  private downloadDelegate: webview.WebDownloadDelegate = new webview.WebDownloadDelegate()
  @State progress: number = 0
  @State failed: boolean = false
  @State notice: ResourceStr = ''
  @State showNotice: boolean = false

  aboutToAppear(): void {
    this.active = true
    this.gatewayOrigin = normalizeOrigin(this.origin)
    this.downloadDelegate.onBeforeDownload((download: webview.WebDownloadItem) => {
      try {
        download.cancel()
        this.showMessage($r('app.string.web_download_unsupported'))
      } catch (_) {
        this.failed = true
        this.progress = 100
        this.onError('NETWORK')
      }
    })
    if (this.gatewayOrigin === null || !isSameOrigin(this.gatewayOrigin, this.initialUrl)) {
      this.failed = true
      this.progress = 100
      this.onError('NETWORK')
    }
  }

  aboutToDisappear(): void {
    this.active = false
    this.generation += 1
    this.clearSslDecisions()
  }

  private clearSslDecisions(): boolean {
    try {
      this.controller.clearSslCache()
      return true
    } catch (error) {
      // A failed clear is not proof that an older allow decision disappeared.
      this.active = false
      this.generation += 1
      this.sslGeneration = -1
      this.failed = true
      this.progress = 100
      this.onError('TLS')
      return false
    }
  }

  private showMessage(message: ResourceStr): void {
    this.notice = message
    this.showNotice = true
  }

  private loadInitialPage(): void {
    const origin: GatewayOrigin | null = this.gatewayOrigin
    if (!this.active || origin === null || !isSameOrigin(origin, this.initialUrl)) return
    try {
      // The controller is attached: set UA before the first real navigation.
      this.currentPageUrl = this.initialUrl
      this.controller.setCustomUserAgent(this.controller.getUserAgent() + ' ' + USER_AGENT)
      this.controller.loadUrl(this.initialUrl)
    } catch (error) {
      this.failed = true
      this.progress = 100
      this.onError('NETWORK')
    }
  }

  private goBack(): void {
    let wentBack: boolean = false
    if (this.active) {
      try {
        if (this.controller.accessStep(-1)) {
          this.controller.backward()
          wentBack = true
        }
      } catch (error) {
        wentBack = false
      }
    }
    if (!wentBack) {
      this.clearSslDecisions()
      this.onClose()
    }
  }

  private openExternal(url: string): void {
    try {
      const context: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext
      context.openLink(url).catch((error: Object) => {
        this.showMessage($r('app.string.web_external_error'))
      })
    } catch (error) {
      this.showMessage($r('app.string.web_external_error'))
    }
  }

  /** Return true to cancel the navigation. Subframes never open external links. */
  private shouldBlockNavigation(request: WebResourceRequest): boolean {
    const origin: GatewayOrigin | null = this.gatewayOrigin
    if (origin === null) return true
    const candidate: string = request.getRequestUrl()
    if (candidate === 'about:blank') return false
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
      this.sslGeneration === this.generation || !isPinnedAuthority(origin, requestUrl) ||
      !isPinnedAuthority(origin, pageUrl)) {
      event.handler.handleCancel()
      return
    }

    const generation: number = this.generation
    this.sslGeneration = generation
    let verification: Promise<boolean>
    try {
      verification = CertificateTrust.verifyWebChain(chain, origin.host, this.caPem)
    } catch (error) {
      event.handler.handleCancel()
      this.sslGeneration = -1
      return
    }

    verification.then((verified: boolean) => {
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
      if (this.sslGeneration === generation) this.sslGeneration = -1
    }).catch((error: Object) => {
      event.handler.handleCancel()
      if (this.sslGeneration === generation) this.sslGeneration = -1
    })
  }

  build() {
    Column() {
      Row({ space: 12 }) {
        Button($r('app.string.back'))
          .onClick(() => {
            this.goBack()
          })
        if (this.progress < 100 && !this.failed) {
          Progress({ value: this.progress, total: 100, type: ProgressType.Linear })
            .layoutWeight(1)
        }
      }
      .width('100%')
      .padding(8)

      Stack({ alignContent: Alignment.Center }) {
        Web({ src: 'about:blank', controller: this.controller })
          .width('100%')
          .height('100%')
          .javaScriptAccess(true)
          .domStorageAccess(true)
          .fileAccess(false)
          .geolocationAccess(false)
          .mixedMode(MixedMode.None)
          .multiWindowAccess(false)
          .onControllerAttached(() => {
            // The controller must be attached before clearing SSL decisions.
            // This happens before any authenticated navigation, not at mount time.
            if (!this.clearSslDecisions()) return
            this.controller.setDownloadDelegate(this.downloadDelegate)
            this.loadInitialPage()
          })
          .onPageBegin((event: OnPageBeginEvent) => {
            this.generation += 1
            this.sslGeneration = -1
            if (!this.clearSslDecisions()) return
            this.currentPageUrl = event.url
            this.progress = 0
            this.failed = false
            this.notice = ''
            this.showNotice = false
          })
          .onPageEnd((event: OnPageEndEvent) => {
            this.currentPageUrl = event.url
            this.progress = 100
          })
          .onProgressChange((event: OnProgressChangeEvent) => {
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
            if (event.request.isMainFrame()) {
              this.failed = true
              this.progress = 100
              this.onError('NETWORK')
            }
          })
          .onHttpErrorReceive((event: OnHttpErrorReceiveEvent) => {
            const status: number = event.response.getResponseCode()
            if (event.request.isMainFrame() && (status === 401 || status === 403)) {
              this.failed = true
              this.progress = 100
              this.onError('AUTH')
            }
          })
          .onDownloadStart((event: OnDownloadStartEvent) => {
            // WebDownloadDelegate.cancel() removes the temporary payload. This
            // first version intentionally has no native download/save surface.
            this.showMessage($r('app.string.web_download_unsupported'))
          })
          .onShowFileSelector((event: OnShowFileSelectorEvent) => {
            // ArkWeb owns the system picker; this shell grants no extra permission.
            return false
          })
          .onPermissionRequest((event: OnPermissionRequestEvent) => {
            event.request.deny()
          })

        if (this.failed) {
          Column({ space: 16 }) {
            Text($r('app.string.web_load_failed'))
            Button($r('app.string.back'))
              .onClick(() => {
                this.goBack()
              })
          }
          .justifyContent(FlexAlign.Center)
          .width('100%')
          .height('100%')
          .backgroundColor(Color.White)
        }
      }
      .layoutWeight(1)
      .width('100%')

      if (this.showNotice) {
        Text(this.notice)
          .width('100%')
          .padding(8)
      }
    }
    .width('100%')
    .height('100%')
  }
}
