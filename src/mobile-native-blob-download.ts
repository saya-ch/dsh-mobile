/**
 * Page-side capture for same-origin `blob:` downloads inside the Android App WebView.
 *
 * Java's URL stack cannot read `blob:` object URLs, so when the native bridge advertises
 * `files.save` the trusted top-level document intercepts `<a download href="blob:...">`
 * clicks (both connected links and detached programmatic `a.click()` elements), fetches the
 * bytes synchronously before any tick where the page might revoke the URL, and hands the
 * file to the existing `files.save.*` channel. When `files.save` is unavailable (desktop,
 * Safari, Chrome, Windows client, older Android App), every listener stays a no-op.
 */

import { VIEWER_NATIVE_SAVE_MAX_BYTES, type ViewerNativeSaveResult } from './mobile-viewer-native-save.js'

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/gu
const WHITESPACE_OR_CONTROL = /[\s\u0000-\u001f\u007f-\u009f]/u
const MIME_TYPE = /^[!-~]{1,96}\/[!-~]{1,96}$/u
const MAX_FILENAME_LENGTH = 200
const MAX_EXTENSION_LENGTH = 32
const RESERVED_NAMES = new Set(['.', '..', '.handed-off', 'save-pending'])

/** Return true only for a same-origin `blob:<http(s)-origin>/<non-empty-id>` URL. */
export function isSameOriginBlobUrl(href: string, origin: string): boolean {
  if (typeof href !== 'string' || typeof origin !== 'string' || origin === '' || origin === 'null') return false
  let expectedOrigin: string
  try {
    const parsedOrigin = new URL(origin)
    if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') return false
    expectedOrigin = parsedOrigin.origin
    if (expectedOrigin !== origin) return false
  } catch {
    return false
  }
  const prefix = `blob:${expectedOrigin}/`
  if (!href.startsWith(prefix)) return false
  const id = href.slice(prefix.length)
  if (id === '' || WHITESPACE_OR_CONTROL.test(id)) return false
  try {
    return new URL(href).origin === expectedOrigin
  } catch {
    return false
  }
}

/** Normalize a `download` attribute into a safe single-segment filename. */
export function sanitizeNativeDownloadFilename(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return 'download'
  const segments = raw
    .split(/[/\\]+/u)
    .map(part => part.replace(CONTROL_CHARS, '').trim())
    .filter(part => part !== '')
  const candidate = segments.at(-1) ?? ''
  if (candidate === '' || RESERVED_NAMES.has(candidate)) return 'download'
  if (candidate.length <= MAX_FILENAME_LENGTH) return candidate
  const dot = candidate.lastIndexOf('.')
  if (dot > 0) {
    const ext = candidate.slice(dot)
    if (ext.length <= MAX_EXTENSION_LENGTH && ext.length < MAX_FILENAME_LENGTH) {
      return `${candidate.slice(0, MAX_FILENAME_LENGTH - ext.length)}${ext}`
    }
  }
  return candidate.slice(0, MAX_FILENAME_LENGTH)
}

/** Strip MIME parameters and validate token syntax, falling back to octet-stream. */
export function normalizeNativeDownloadMime(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return 'application/octet-stream'
  const base = (raw.split(';', 1)[0] ?? '').trim().toLowerCase()
  return MIME_TYPE.test(base) ? base : 'application/octet-stream'
}

interface AnchorLike {
  readonly tagName?: string
  hasAttribute?(name: string): boolean
  closest?(selector: string): Element | null
}

function isDownloadAnchor(node: unknown): node is HTMLAnchorElement {
  if (typeof node !== 'object' || node === null) return false
  const candidate = node as AnchorLike
  return typeof candidate.tagName === 'string'
    && candidate.tagName.toLowerCase() === 'a'
    && typeof candidate.hasAttribute === 'function'
    && candidate.hasAttribute('download')
}

/** Find the owning `<a download>` element through Shadow DOM `composedPath` or `closest()`. */
export function resolveBlobDownloadAnchor(
  target: EventTarget | null,
  composedPath?: readonly EventTarget[],
): HTMLAnchorElement | null {
  if (Array.isArray(composedPath) && composedPath.length > 0) {
    for (const node of composedPath) {
      if (isDownloadAnchor(node)) return node
    }
    return null
  }
  if (typeof target === 'object' && target !== null && typeof (target as AnchorLike).closest === 'function') {
    const anchor = (target as AnchorLike).closest!('a[download]')
    return anchor as HTMLAnchorElement | null
  }
  return null
}

export interface NativeBlobDownloadLabels {
  readonly saved: string
  readonly tooLarge: string
  readonly busy: string
  readonly failed: string
}

export interface NativeBlobDownloadSaveAdapter {
  enabled(): boolean
  save(file: File, current: () => boolean, signal: AbortSignal): Promise<ViewerNativeSaveResult>
}

export interface NativeBlobDownloadDeps {
  readonly document: Document
  readonly window: Window & { readonly HTMLAnchorElement?: typeof HTMLAnchorElement }
  readonly nativeSave: NativeBlobDownloadSaveAdapter
  readonly fetch?: (input: string, init?: RequestInit) => Promise<Response>
  readonly labels: NativeBlobDownloadLabels
  readonly showToast: (message: string) => void
}

function anchorHref(anchor: HTMLAnchorElement): string {
  if (typeof anchor.href === 'string' && anchor.href !== '') return anchor.href
  const attr = anchor.getAttribute('href')
  return typeof attr === 'string' ? attr : ''
}

/**
 * Intercept same-origin `blob:` `<a download>` gestures and forward bytes through `nativeSave`.
 * Connected anchors are owned by the capture-phase `click` listener; detached programmatic
 * anchors (`!this.isConnected`) are owned by the scoped `HTMLAnchorElement.prototype.click`
 * wrapper, so no anchor is ever handled twice.
 */
export function installNativeBlobDownload(deps: NativeBlobDownloadDeps): () => void {
  const { document, window, nativeSave, labels, showToast } = deps
  const fetchFn: (input: string, init?: RequestInit) => Promise<Response> =
    deps.fetch ?? window.fetch.bind(window)
  const activeControllers = new Set<AbortController>()
  let disposed = false

  const startDownload = (anchor: HTMLAnchorElement, href: string): void => {
    const rawName = anchor.getAttribute('download')
    const controller = new AbortController()
    activeControllers.add(controller)
    // Start fetch synchronously before any await so a same-tick URL.revokeObjectURL cannot race it.
    let responsePromise: Promise<Response>
    try {
      responsePromise = Promise.resolve(fetchFn(href, { signal: controller.signal }))
    } catch {
      activeControllers.delete(controller)
      if (!disposed && !controller.signal.aborted) showToast(labels.failed)
      return
    }
    void (async () => {
      try {
        const response = await responsePromise
        if (disposed || controller.signal.aborted) return
        if (!response.ok) {
          showToast(labels.failed)
          return
        }
        const blob = await response.blob()
        if (disposed || controller.signal.aborted) return
        if (blob.size > VIEWER_NATIVE_SAVE_MAX_BYTES) {
          showToast(labels.tooLarge)
          return
        }
        const blobType = normalizeNativeDownloadMime(blob.type)
        const headerType = normalizeNativeDownloadMime(response.headers?.get?.('content-type'))
        const type = blobType !== 'application/octet-stream' ? blobType : headerType
        const file = new File(
          [blob],
          sanitizeNativeDownloadFilename(rawName),
          { type },
        )
        const result = await nativeSave.save(
          file,
          () => !disposed && !controller.signal.aborted,
          controller.signal,
        )
        if (disposed || controller.signal.aborted) return
        if (result === 'saved') showToast(labels.saved)
        else if (result === 'too-large') showToast(labels.tooLarge)
        else if (result === 'busy') showToast(labels.busy)
        else if (result === 'failed') showToast(labels.failed)
      } catch {
        if (!disposed && !controller.signal.aborted) showToast(labels.failed)
      } finally {
        activeControllers.delete(controller)
      }
    })()
  }

  const onDocumentClick = (event: MouseEvent): void => {
    if (
      disposed
      || !nativeSave.enabled()
      || event.defaultPrevented
      || event.button !== 0
      || event.metaKey
      || event.ctrlKey
      || event.shiftKey
      || event.altKey
    ) return
    const composedPath = typeof event.composedPath === 'function' ? event.composedPath() : undefined
    const anchor = resolveBlobDownloadAnchor(event.target, composedPath)
    if (anchor === null || !anchor.isConnected || anchor.ownerDocument !== document) return
    const href = anchorHref(anchor)
    if (!isSameOriginBlobUrl(href, window.location.origin)) return
    event.preventDefault()
    startDownload(anchor, href)
  }

  const anchorCtor = window.HTMLAnchorElement ?? (typeof HTMLAnchorElement === 'undefined' ? undefined : HTMLAnchorElement)
  const proto = anchorCtor?.prototype
  const hadOwnClick = proto !== undefined && Object.prototype.hasOwnProperty.call(proto, 'click')
  const ownDescriptor = hadOwnClick && proto !== undefined ? Object.getOwnPropertyDescriptor(proto, 'click') : undefined
  const originalClick = proto !== undefined && typeof proto.click === 'function' ? proto.click : undefined
  let wrappedClick: (() => void) | undefined

  if (proto !== undefined && originalClick !== undefined) {
    wrappedClick = function (this: HTMLAnchorElement): void {
      if (
        !disposed
        && !this.isConnected
        && this.ownerDocument === document
        && nativeSave.enabled()
        && this.hasAttribute('download')
      ) {
        const href = anchorHref(this)
        if (isSameOriginBlobUrl(href, window.location.origin)) {
          startDownload(this, href)
          return
        }
      }
      originalClick.call(this)
    }
    Object.defineProperty(proto, 'click', {
      configurable: true,
      writable: true,
      enumerable: ownDescriptor?.enumerable ?? false,
      value: wrappedClick,
    })
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    for (const controller of activeControllers) controller.abort()
    activeControllers.clear()
    document.removeEventListener('click', onDocumentClick, true)
    window.removeEventListener('pagehide', dispose)
    if (proto !== undefined && wrappedClick !== undefined) {
      const currentDescriptor = Object.getOwnPropertyDescriptor(proto, 'click')
      if (currentDescriptor?.value === wrappedClick) {
        if (hadOwnClick && ownDescriptor !== undefined) Object.defineProperty(proto, 'click', ownDescriptor)
        else delete (proto as { click?: unknown }).click
      }
    }
  }

  document.addEventListener('click', onDocumentClick, true)
  window.addEventListener('pagehide', dispose)
  return dispose
}
