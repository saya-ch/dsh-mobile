import { webview } from '@kit.ArkWeb'
import { common } from '@kit.AbilityKit'
import { pasteboard } from '@kit.BasicServicesKit'
import { cryptoFramework } from '@kit.CryptoArchitectureKit'
import { fileIo } from '@kit.CoreFileKit'
import { util } from '@kit.ArkTS'
import {
  BridgeDisplayScalePayload,
  BridgeOkPayload,
  BridgeRenewPayload,
  BridgeSaveAppendPayload,
  BridgeSaveBeginPayload,
  BridgeSaveCancelPayload,
  buildPageAdapterScript,
  formatBridgeError,
  formatBridgeSuccess,
  formatKeyboardStateEvent,
  HARMONY_CAPABILITIES,
  isAllowedBridgeAction,
  isAllowedBridgeEvent,
  isValidRgbChannel,
  MAX_BRIDGE_MESSAGE_BYTES,
  MAX_CLIPBOARD_BYTES,
  MAX_PENDING_REQUESTS,
  MAX_SAVE_BYTES,
  parseBridgeMessage,
  ParsedBridgeMessage,
  utf8ByteLength,
} from '../security/BridgePolicy'
import {
  GatewayOrigin,
  isSameOrigin,
  resolveDownloadMimeType,
  sanitizeDownloadFilename,
} from '../security/GatewayPolicy'
import { isValidDisplayScale, MAX_DISPLAY_SCALE, MIN_DISPLAY_SCALE } from '../model/SettingsModels'
import { ClientLog } from '../model/ClientLog'
import { DownloadEventKind, DownloadManager } from '../model/DownloadManager'

const BASE64: util.Base64Helper = new util.Base64Helper()
const SAVE_STAGING_PREFIX: string = 'dsh-save-'
const SAVE_STAGING_SUFFIX: string = '.tmp'
const MAX_ACTIVE_SAVES: number = 1

export interface BridgeCallbacks {
  getDisplayScale: () => number
  onSetDisplayScale: (percent: number) => void
  onSwitchComputer: () => void
  onDeviceRevoked: () => void
  onPageBackgroundColor: (hex: string) => void
  onRenewSession: (
    requestId: string,
    isCurrent: () => boolean,
    done: (ok: boolean, errorCode: string, errorMessage: string) => void,
  ) => void
  onCancelRenewSession: (requestId: string) => void
  onClipboardFeedback: (copied: boolean) => void
}

interface StagedSave {
  id: string
  filename: string
  mimeType: string
  expectedBytes: number
  receivedBytes: number
  stagedPath: string
}

function bytesToHex(bytes: Uint8Array): string {
  const alphabet: string = '0123456789abcdef'
  let out: string = ''
  for (let index: number = 0; index < bytes.length; index++) {
    const value: number = bytes[index]
    out += alphabet[value >>> 4] + alphabet[value & 15]
  }
  return out
}

function channelToHex(channel: number): string {
  const clamped: number = Math.max(0, Math.min(255, Math.round(channel)))
  const hex: string = clamped.toString(16).toUpperCase()
  return hex.length === 1 ? '0' + hex : hex
}

function isValidHexOrId(value: Object | undefined): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 64
}

/**
 * Exact-origin WebMessagePort bridge between the Gateway page and native capabilities.
 * Zero javaScriptProxy / registerJavaScriptProxy and zero wildcard postMessage targets.
 */
export class WebBridgeController {
  private readonly context: common.UIAbilityContext
  private readonly controller: webview.WebviewController
  private readonly origin: GatewayOrigin
  private readonly callbacks: BridgeCallbacks
  private activePort: webview.WebMessagePort | null = null
  private portGeneration: number = 0
  private pendingRequests: number = 0
  private keyboardSubscribed: boolean = false
  private imeVisible: boolean = false
  private disposed: boolean = false
  private savePickerInFlight: boolean = false
  private readonly inFlightSavePaths: Set<string> = new Set<string>()
  private readonly stagedSaves: Map<string, StagedSave> = new Map<string, StagedSave>()
  private readonly activeRenewals: Set<string> = new Set<string>()
  private readonly cancelledRenewals: Set<string> = new Set<string>()

  constructor(
    context: common.UIAbilityContext,
    controller: webview.WebviewController,
    origin: GatewayOrigin,
    callbacks: BridgeCallbacks,
  ) {
    this.context = context
    this.controller = controller
    this.origin = origin
    this.callbacks = callbacks
  }

  /** Rotate and detach the current WebMessagePort before a new navigation begins. */
  reset(): void {
    this.portGeneration += 1
    this.keyboardSubscribed = false
    this.pendingRequests = 0
    this.cancelAllRenewals()
    this.closeActivePort()
    this.clearStagedSaves()
  }

  /** Install the page adapter and transfer a fresh WebMessagePort to the exact origin. */
  installForPage(pageUrl: string): void {
    if (this.disposed) return
    if (!isSameOrigin(this.origin, pageUrl)) {
      this.reset()
      return
    }
    this.reset()
    const generation: number = this.portGeneration
    let initToken: string = ''
    try {
      const randomBytes: Uint8Array = cryptoFramework.createRandom().generateRandomSync(16).data
      initToken = bytesToHex(randomBytes)
    } catch (_) {
      ClientLog.error('bridge', 'Failed to generate WebMessagePort init token')
      return
    }
    const script: string = buildPageAdapterScript(
      this.origin.serialized,
      HARMONY_CAPABILITIES,
      MAX_BRIDGE_MESSAGE_BYTES,
      initToken,
    )
    let ports: webview.WebMessagePort[]
    try {
      ports = this.controller.createWebMessagePorts(false)
    } catch (_) {
      ClientLog.warn('bridge', 'Failed to create WebMessagePorts')
      return
    }
    if (ports.length < 2) {
      ClientLog.warn('bridge', 'ArkWeb returned fewer than two message ports')
      return
    }
    const pagePort: webview.WebMessagePort = ports[0]
    const nativePort: webview.WebMessagePort = ports[1]
    this.activePort = nativePort
    try {
      nativePort.onMessageEvent((message: webview.WebMessage) => {
        if (this.disposed || generation !== this.portGeneration) return
        const raw: string = typeof message === 'string' ? message : ''
        this.handleRawMessage(raw, generation)
      })
    } catch (_) {
      ClientLog.warn('bridge', 'Failed to attach WebMessagePort message listener')
      this.closeActivePort()
      return
    }
    this.controller.runJavaScript(script)
      .then(() => {
        if (this.disposed || generation !== this.portGeneration) {
          this.closePortQuietly(pagePort)
          return
        }
        try {
          this.controller.postMessage(initToken, [pagePort], this.origin.serialized)
        } catch (_) {
          this.closePortQuietly(pagePort)
          this.closeActivePort()
          ClientLog.warn('bridge', 'Failed to post WebMessagePort to gateway origin')
        }
      })
      .catch(() => {
        this.closePortQuietly(pagePort)
        if (generation === this.portGeneration) {
          this.closeActivePort()
          ClientLog.warn('bridge', 'Failed to inject bridge adapter script')
        }
      })
  }

  updateKeyboardState(imeVisible: boolean): void {
    this.imeVisible = imeVisible
    if (this.disposed || !this.keyboardSubscribed) return
    this.sendRaw(formatKeyboardStateEvent(imeVisible, true))
  }

  dispose(): void {
    this.disposed = true
    this.reset()
  }

  private handleRawMessage(raw: string, generation: number): void {
    const parsed: ParsedBridgeMessage = parseBridgeMessage(raw)
    if (parsed.kind === 'invalid') {
      if (parsed.requestId.length > 0) {
        this.sendRaw(formatBridgeError(parsed.requestId, 'bad_message', parsed.message))
      }
      return
    }
    if (parsed.kind === 'event') {
      if (!isAllowedBridgeEvent(parsed.event.event)) return
      this.handleEvent(parsed.event.event, parsed.event.payload)
      return
    }
    const requestId: string = parsed.request.requestId
    const action: string = parsed.request.action
    const input: Record<string, Object> = parsed.request.input
    if (!isAllowedBridgeAction(action)) {
      this.sendRaw(formatBridgeError(requestId, 'unsupported', 'capability is not available'))
      return
    }
    if (this.pendingRequests >= MAX_PENDING_REQUESTS) {
      this.sendRaw(formatBridgeError(requestId, 'busy', 'too many pending native requests'))
      return
    }
    this.pendingRequests += 1
    this.dispatchRequest(requestId, action, input, generation)
  }

  private handleEvent(eventName: string, payload: Record<string, Object>): void {
    if (eventName === 'auth.renew.cancel') {
      const requestId: Object | undefined = payload.requestId
      if (typeof requestId === 'string' && requestId.length > 0) {
        if (this.activeRenewals.has(requestId)) {
          this.cancelledRenewals.add(requestId)
          this.callbacks.onCancelRenewSession(requestId)
        }
      }
      return
    }
    if (eventName === 'keyboard.subscribe') {
      this.keyboardSubscribed = true
      this.sendRaw(formatKeyboardStateEvent(this.imeVisible, true))
      return
    }
    if (eventName === 'page.background') {
      const red: Object | undefined = payload.red
      const green: Object | undefined = payload.green
      const blue: Object | undefined = payload.blue
      if (isValidRgbChannel(red) && isValidRgbChannel(green) && isValidRgbChannel(blue)) {
        const hex: string = '#' + channelToHex(red as number) + channelToHex(green as number) + channelToHex(blue as number)
        this.callbacks.onPageBackgroundColor(hex)
      }
      return
    }
    // page.scroll requires no native chrome hiding in this shell.
  }

  private finishRequest(generation: number, message: string): void {
    if (generation !== this.portGeneration || this.disposed) return
    if (this.pendingRequests > 0) this.pendingRequests -= 1
    this.sendRaw(message)
  }

  private dispatchRequest(
    requestId: string,
    action: string,
    input: Record<string, Object>,
    generation: number,
  ): void {
    if (action === 'clipboard.write') {
      this.handleClipboardWrite(requestId, input, generation)
      return
    }
    if (action === 'auth.renew') {
      this.handleAuthRenew(requestId, generation)
      return
    }
    if (action === 'mobile.switch-computer') {
      const okValue: BridgeOkPayload = { ok: true }
      this.finishRequest(generation, formatBridgeSuccess(requestId, okValue))
      this.callbacks.onSwitchComputer()
      return
    }
    if (action === 'mobile.display-scale.get') {
      const reply: BridgeDisplayScalePayload = {
        percent: this.callbacks.getDisplayScale(),
        minPercent: MIN_DISPLAY_SCALE,
        maxPercent: MAX_DISPLAY_SCALE,
      }
      this.finishRequest(generation, formatBridgeSuccess(requestId, reply))
      return
    }
    if (action === 'mobile.display-scale.set') {
      const requested: Object | undefined = input.percent
      if (typeof requested !== 'number' || !isValidDisplayScale(requested)) {
        this.finishRequest(generation, formatBridgeError(requestId, 'bad_message', 'display scale must be an integer from 80 to 125'))
        return
      }
      this.callbacks.onSetDisplayScale(requested)
      const reply: BridgeDisplayScalePayload = {
        percent: this.callbacks.getDisplayScale(),
        minPercent: MIN_DISPLAY_SCALE,
        maxPercent: MAX_DISPLAY_SCALE,
      }
      this.finishRequest(generation, formatBridgeSuccess(requestId, reply))
      return
    }
    if (action === 'files.save.begin') {
      this.handleSaveBegin(requestId, input, generation)
      return
    }
    if (action === 'files.save.append') {
      this.handleSaveAppend(requestId, input, generation)
      return
    }
    if (action === 'files.save.finish') {
      this.handleSaveFinish(requestId, input, generation)
      return
    }
    if (action === 'files.save.cancel') {
      this.handleSaveCancel(requestId, input, generation)
      return
    }
    if (action === 'device.revoked') {
      const okValue: BridgeOkPayload = { ok: true }
      this.finishRequest(generation, formatBridgeSuccess(requestId, okValue))
      this.callbacks.onDeviceRevoked()
      return
    }
    this.finishRequest(generation, formatBridgeError(requestId, 'unsupported', 'capability is not available'))
  }

  private handleClipboardWrite(requestId: string, input: Record<string, Object>, generation: number): void {
    const text: Object | undefined = input.text
    if (typeof text !== 'string' || utf8ByteLength(text) > MAX_CLIPBOARD_BYTES) {
      this.finishRequest(generation, formatBridgeError(requestId, 'bad_message', 'clipboard text is invalid or too large'))
      return
    }
    try {
      const data: pasteboard.PasteData = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text)
      pasteboard.getSystemPasteboard().setData(data)
        .then(() => {
          if (generation === this.portGeneration && !this.disposed) {
            this.callbacks.onClipboardFeedback(true)
          }
          const okValue: BridgeOkPayload = { ok: true }
          this.finishRequest(generation, formatBridgeSuccess(requestId, okValue))
        })
        .catch(() => {
          if (generation === this.portGeneration && !this.disposed) {
            this.callbacks.onClipboardFeedback(false)
          }
          this.finishRequest(generation, formatBridgeError(requestId, 'failed', 'clipboard write failed'))
        })
    } catch (_) {
      this.callbacks.onClipboardFeedback(false)
      this.finishRequest(generation, formatBridgeError(requestId, 'failed', 'clipboard write failed'))
    }
  }

  private handleAuthRenew(requestId: string, generation: number): void {
    if (this.activeRenewals.has(requestId)) {
      this.finishRequest(generation, formatBridgeError(requestId, 'busy', 'session renewal already in progress'))
      return
    }
    this.activeRenewals.add(requestId)
    const isCurrent = (): boolean => {
      return !this.disposed && generation === this.portGeneration && !this.cancelledRenewals.has(requestId)
    }
    this.callbacks.onRenewSession(requestId, isCurrent, (ok: boolean, errorCode: string, errorMessage: string) => {
      const wasCancelled: boolean = this.cancelledRenewals.has(requestId)
      this.activeRenewals.delete(requestId)
      this.cancelledRenewals.delete(requestId)
      if (wasCancelled) {
        this.finishRequest(generation, formatBridgeError(requestId, 'cancelled', 'session renewal cancelled'))
        return
      }
      if (ok) {
        const renewValue: BridgeRenewPayload = { renewed: true }
        this.finishRequest(generation, formatBridgeSuccess(requestId, renewValue))
      } else {
        this.finishRequest(generation, formatBridgeError(requestId, errorCode, errorMessage))
      }
    })
  }

  private handleSaveBegin(requestId: string, input: Record<string, Object>, generation: number): void {
    if (this.savePickerInFlight || this.stagedSaves.size >= MAX_ACTIVE_SAVES) {
      this.finishRequest(generation, formatBridgeError(requestId, 'busy', 'another file save is in progress'))
      return
    }
    const rawName: Object | undefined = input.name
    const rawMime: Object | undefined = input.mime
    const rawBytes: Object | undefined = input.bytes
    if (typeof rawBytes !== 'number' || !Number.isSafeInteger(rawBytes) || rawBytes < 0 || rawBytes > MAX_SAVE_BYTES) {
      this.finishRequest(generation, formatBridgeError(requestId, 'bad_message', 'file size exceeds limit'))
      return
    }
    const filename: string = sanitizeDownloadFilename(typeof rawName === 'string' ? rawName : 'download')
    const mimeType: string = resolveDownloadMimeType(filename, typeof rawMime === 'string' ? rawMime : null)
    const stagingDir: string = DownloadManager.ensureStagingDir(this.context.cacheDir)
    const id: string = DownloadManager.createStagingId()
    const stagedPath: string = stagingDir + '/' + SAVE_STAGING_PREFIX + id + SAVE_STAGING_SUFFIX
    let file: fileIo.File | null = null
    try {
      file = fileIo.openSync(stagedPath, fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC)
    } catch (_) {
      DownloadManager.unlinkQuietly(stagedPath)
      this.finishRequest(generation, formatBridgeError(requestId, 'failed', 'could not open temporary save file'))
      return
    } finally {
      if (file !== null) {
        try {
          fileIo.closeSync(file)
        } catch (_) {
          // Ignore close error.
        }
      }
    }
    const record: StagedSave = {
      id,
      filename,
      mimeType,
      expectedBytes: rawBytes,
      receivedBytes: 0,
      stagedPath,
    }
    this.stagedSaves.set(id, record)
    const reply: BridgeSaveBeginPayload = { ok: true, id }
    this.finishRequest(generation, formatBridgeSuccess(requestId, reply))
  }

  private handleSaveAppend(requestId: string, input: Record<string, Object>, generation: number): void {
    const idVal: Object | undefined = input.id
    const offsetVal: Object | undefined = input.offset
    const dataVal: Object | undefined = input.data
    if (!isValidHexOrId(idVal) || typeof offsetVal !== 'number' || typeof dataVal !== 'string') {
      this.finishRequest(generation, formatBridgeError(requestId, 'bad_message', 'invalid save chunk'))
      return
    }
    const id: string = idVal as string
    const record: StagedSave | undefined = this.stagedSaves.get(id)
    if (record === undefined) {
      this.finishRequest(generation, formatBridgeError(requestId, 'bad_message', 'unknown save transfer'))
      return
    }
    if (offsetVal !== record.receivedBytes) {
      this.finishRequest(generation, formatBridgeError(requestId, 'bad_message', 'out-of-order save chunk'))
      return
    }
    let chunk: Uint8Array
    try {
      chunk = BASE64.decodeSync(dataVal)
    } catch (_) {
      this.finishRequest(generation, formatBridgeError(requestId, 'bad_message', 'invalid base64 chunk'))
      return
    }
    if (record.receivedBytes + chunk.byteLength > record.expectedBytes || record.receivedBytes + chunk.byteLength > MAX_SAVE_BYTES) {
      this.dropStagedSave(id)
      this.finishRequest(generation, formatBridgeError(requestId, 'bad_message', 'save transfer exceeds declared size'))
      return
    }
    let file: fileIo.File | null = null
    try {
      file = fileIo.openSync(record.stagedPath, fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.APPEND)
      const sliceBuffer: ArrayBuffer = chunk.slice().buffer as ArrayBuffer
      fileIo.writeSync(file.fd, sliceBuffer)
      record.receivedBytes += chunk.byteLength
      const reply: BridgeSaveAppendPayload = { ok: true, nextOffset: record.receivedBytes }
      this.finishRequest(generation, formatBridgeSuccess(requestId, reply))
    } catch (_) {
      this.dropStagedSave(id)
      this.finishRequest(generation, formatBridgeError(requestId, 'failed', 'failed to append save data'))
    } finally {
      if (file !== null) {
        try {
          fileIo.closeSync(file)
        } catch (_) {
          // Ignore close error.
        }
      }
    }
  }

  private handleSaveFinish(requestId: string, input: Record<string, Object>, generation: number): void {
    const idVal: Object | undefined = input.id
    if (!isValidHexOrId(idVal)) {
      this.finishRequest(generation, formatBridgeError(requestId, 'bad_message', 'invalid save id'))
      return
    }
    const id: string = idVal as string
    const record: StagedSave | undefined = this.stagedSaves.get(id)
    if (record === undefined) {
      this.finishRequest(generation, formatBridgeError(requestId, 'bad_message', 'unknown save transfer'))
      return
    }
    if (record.receivedBytes !== record.expectedBytes) {
      this.dropStagedSave(id)
      this.finishRequest(generation, formatBridgeError(requestId, 'bad_message', 'incomplete save transfer'))
      return
    }
    this.stagedSaves.delete(id)
    this.runSaveFinish(requestId, record, generation)
  }

  private async runSaveFinish(requestId: string, record: StagedSave, generation: number): Promise<void> {
    this.savePickerInFlight = true
    this.inFlightSavePaths.add(record.stagedPath)
    try {
      const outcome: DownloadEventKind = await DownloadManager.saveStagedTransfer(
        this.context,
        record.stagedPath,
        record.filename,
        record.mimeType,
        MAX_SAVE_BYTES,
      )
      if (outcome === 'SAVED') {
        const reply: BridgeOkPayload = { ok: true }
        this.finishRequest(generation, formatBridgeSuccess(requestId, reply))
      } else if (outcome === 'CANCELLED') {
        this.finishRequest(generation, formatBridgeError(requestId, 'cancelled', 'save cancelled by user'))
      } else if (outcome === 'TOO_LARGE') {
        this.finishRequest(generation, formatBridgeError(requestId, 'bad_message', 'file exceeds size limit'))
      } else {
        this.finishRequest(generation, formatBridgeError(requestId, 'failed', 'could not save file'))
      }
    } catch (_) {
      this.finishRequest(generation, formatBridgeError(requestId, 'failed', 'could not save file'))
    } finally {
      this.savePickerInFlight = false
      this.inFlightSavePaths.delete(record.stagedPath)
    }
  }

  private handleSaveCancel(requestId: string, input: Record<string, Object>, generation: number): void {
    const idVal: Object | undefined = input.id
    const withdrawn: boolean = isValidHexOrId(idVal) ? this.dropStagedSave(idVal as string) : false
    const reply: BridgeSaveCancelPayload = { ok: true, withdrawn }
    this.finishRequest(generation, formatBridgeSuccess(requestId, reply))
  }

  private dropStagedSave(id: string): boolean {
    const record: StagedSave | undefined = this.stagedSaves.get(id)
    if (record === undefined) return false
    this.stagedSaves.delete(id)
    DownloadManager.unlinkQuietly(record.stagedPath)
    return true
  }

  private clearStagedSaves(): void {
    this.stagedSaves.forEach((record: StagedSave) => {
      DownloadManager.unlinkQuietly(record.stagedPath)
    })
    this.stagedSaves.clear()
    // Do not unlink inFlightSavePaths here: an open DocumentViewPicker still
    // owns those staged bytes, and saveStagedTransfer's finally removes them.
  }

  private cancelAllRenewals(): void {
    this.activeRenewals.forEach((requestId: string) => {
      this.cancelledRenewals.add(requestId)
      this.callbacks.onCancelRenewSession(requestId)
    })
    this.activeRenewals.clear()
    this.cancelledRenewals.clear()
  }

  private sendRaw(payload: string): void {
    const port: webview.WebMessagePort | null = this.activePort
    if (port === null) return
    try {
      port.postMessageEvent(payload)
    } catch (_) {
      ClientLog.warn('bridge', 'Failed to send reply over WebMessagePort')
    }
  }

  private closeActivePort(): void {
    const port: webview.WebMessagePort | null = this.activePort
    this.activePort = null
    if (port !== null) {
      this.closePortQuietly(port)
    }
  }

  private closePortQuietly(port: webview.WebMessagePort): void {
    try {
      port.close()
    } catch (_) {
      // Port may already be closed when navigating away.
    }
  }
}
