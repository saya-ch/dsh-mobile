/**
 * Opt-in Android Back-button handling: open the session drawer instead of
 * leaving the App when no panel or overlay is open, while keeping a short
 * double-back escape window after closing the drawer with Back.
 *
 * The settings row lives in `lib/client.js` and the dedicated layout lives in
 * `lib/mobile-layout.js` (two separate CJS bundles emitted by tsdown.config.ts),
 * so persistence plus same-page/storage events are the shared state, mirroring
 * `src/composer-collapse.ts` and `src/stats-toggle.ts`.
 */

export const BACK_OPENS_DRAWER_STORAGE_KEY = 'dsh-mobile.back-opens-drawer.enabled'
export const BACK_OPENS_DRAWER_EVENT = 'dsh-mobile:back-opens-drawer-change'
export const BACK_CONSUMED_EVENT = 'dsh-mobile:native-back-consumed'
export const BACK_DRAWER_EXIT_WINDOW_MS = 1500

/**
 * Page-shared fallback slot used when `localStorage` is unavailable or a write
 * fails. Kept on `globalThis` via `Symbol.for` so the settings bundle
 * (`lib/client.js`) and the layout bundle (`lib/mobile-layout.js`) agree even
 * though tsdown emits them as separate CJS modules.
 */
const UNPERSISTED_GLOBAL_KEY = Symbol.for('dsh-mobile.back-opens-drawer.unpersisted')

function readUnpersisted(): boolean | undefined {
  const value = (globalThis as Record<PropertyKey, unknown>)[UNPERSISTED_GLOBAL_KEY]
  return typeof value === 'boolean' ? value : undefined
}

function writeUnpersisted(value: boolean | undefined): void {
  const holder = globalThis as Record<PropertyKey, unknown>
  if (value === undefined) delete holder[UNPERSISTED_GLOBAL_KEY]
  else holder[UNPERSISTED_GLOBAL_KEY] = value
}

/** Read the persisted opt-in. Defaults to off; unreadable storage keeps it off. */
export function readBackOpensDrawerEnabled(storage?: Pick<Storage, 'getItem'> | null): boolean {
  if (storage === undefined) {
    const fallback = readUnpersisted()
    if (fallback !== undefined) return fallback
  }
  try {
    // Resolved inside try: a restricted WebView can throw from the getter itself.
    const resolved = storage === undefined ? globalThis.localStorage : storage
    const stored = resolved?.getItem(BACK_OPENS_DRAWER_STORAGE_KEY) ?? null
    if (stored !== null) return stored === 'true'
    return false
  } catch {
    return storage === undefined ? readUnpersisted() ?? false : false
  }
}

/** Persist the opt-in and notify every bundle in the same page. */
export function writeBackOpensDrawerEnabled(enabled: boolean, storage?: Pick<Storage, 'setItem'> | null): void {
  try {
    const resolved = storage === undefined ? globalThis.localStorage : storage
    if (resolved === null) throw new Error('storage unavailable')
    resolved.setItem(BACK_OPENS_DRAWER_STORAGE_KEY, String(enabled))
    if (storage === undefined) writeUnpersisted(undefined)
  } catch {
    // Keep the page-shared value aligned with the broadcast event when storage refuses writes.
    if (storage === undefined) writeUnpersisted(enabled)
  }
  try {
    globalThis.dispatchEvent?.(new CustomEvent(BACK_OPENS_DRAWER_EVENT, { detail: { enabled } }))
  } catch {
    /* CustomEvent may be absent in minimal test environments; storage events still apply. */
  }
}

/**
 * Subscribe to opt-in changes coming from either bundle or another tab.
 * The listener is not invoked with the initial value; read it once separately.
 */
export function subscribeBackOpensDrawerEnabled(listener: (enabled: boolean) => void): () => void {
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== null && event.key !== BACK_OPENS_DRAWER_STORAGE_KEY) return
    writeUnpersisted(undefined)
    listener(readBackOpensDrawerEnabled())
  }
  const onCustom = (event: Event): void => {
    const detail = (event as CustomEvent<{ enabled?: boolean }>).detail
    listener(detail?.enabled ?? readBackOpensDrawerEnabled())
  }
  globalThis.addEventListener?.('storage', onStorage)
  globalThis.addEventListener?.(BACK_OPENS_DRAWER_EVENT, onCustom)
  return () => {
    globalThis.removeEventListener?.('storage', onStorage)
    globalThis.removeEventListener?.(BACK_OPENS_DRAWER_EVENT, onCustom)
  }
}

/** Reset the in-memory blocked-storage fallback (test seam). */
export function resetBackOpensDrawerEnabled(): void {
  writeUnpersisted(undefined)
}

/**
 * Signal that a higher-priority capture-phase Back handler consumed the event
 * (and may have stopped propagation before the layout Back listener ran).
 */
export function notifyNativeBackConsumed(target?: Pick<EventTarget, 'dispatchEvent'> | null): void {
  try {
    const resolved = target === undefined ? globalThis : target
    resolved?.dispatchEvent?.(new Event(BACK_CONSUMED_EVENT))
  } catch {
    /* Event dispatch may be unavailable in minimal test environments. */
  }
}

export interface NativeBackGuard {
  /** Mark that this event reached the layout's bubble-phase Back handler. */
  enterBubble(event: Event): void
  dispose(): void
}

/**
 * Reset an armed drawer-close exit window whenever a higher-priority Back
 * handler consumes `dsh-mobile:native-back` (whether via `notifyNativeBackConsumed`
 * or via `preventDefault()` + `stopImmediatePropagation()` in capture phase).
 */
export function attachNativeBackResetGuard(
  view: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>,
  onHigherPriorityConsumed: () => void,
): NativeBackGuard {
  let pendingEvent: Event | null = null
  const flushPending = (): void => {
    const previous = pendingEvent
    pendingEvent = null
    if (previous !== null && previous.defaultPrevented) onHigherPriorityConsumed()
  }
  const onCapture = (event: Event): void => {
    flushPending()
    if (!event.cancelable) return
    if (event.defaultPrevented) {
      onHigherPriorityConsumed()
      return
    }
    pendingEvent = event
    queueMicrotask(flushPending)
  }
  const onConsumed = (): void => {
    pendingEvent = null
    onHigherPriorityConsumed()
  }
  view.addEventListener('dsh-mobile:native-back', onCapture, { capture: true })
  view.addEventListener(BACK_CONSUMED_EVENT, onConsumed)
  return {
    enterBubble(event: Event): void {
      if (pendingEvent === event) pendingEvent = null
      else flushPending()
      if (event.cancelable && event.defaultPrevented) onHigherPriorityConsumed()
    },
    dispose(): void {
      pendingEvent = null
      view.removeEventListener('dsh-mobile:native-back', onCapture, { capture: true })
      view.removeEventListener(BACK_CONSUMED_EVENT, onConsumed)
    },
  }
}

export interface AndroidNativeAppView {
  readonly __DSH_MOBILE_NATIVE__?: unknown
  readonly dshMobileNative?: unknown
  readonly navigator?: { readonly userAgent?: string }
}

/**
 * Whether this page is hosted inside the Android App WebView, which is the
 * only client that currently dispatches `dsh-mobile:native-back`.
 *
 * HarmonyOS also exposes `__DSH_MOBILE_NATIVE__` / `dshMobileNative`, so
 * requiring an Android user agent keeps a non-functional switch hidden there.
 */
export function isAndroidNativeApp(view: AndroidNativeAppView): boolean {
  const channel = view.dshMobileNative
  const hasNativeBridge = view.__DSH_MOBILE_NATIVE__ !== undefined
    || (typeof channel === 'object' && channel !== null && 'postMessage' in channel
      && typeof (channel as { postMessage?: unknown }).postMessage === 'function')
  return hasNativeBridge && /\bAndroid\b/i.test(view.navigator?.userAgent ?? '')
}

export interface BackOpensDrawerHostView extends AndroidNativeAppView {
  readonly __DSH_MOBILE_FRONTEND__?: string
}

// The settings and layout bundles can load in either order. Keep the stock
// adapter's ownership on the page, including when the settings row mounts late.
const STOCK_DRAWER_OWNER = Symbol.for('dsh-mobile.back-opens-drawer.stock-owner')
export const STOCK_DRAWER_OWNER_EVENT = 'dsh-mobile:stock-drawer-owner-change'
type StockDrawerHost = BackOpensDrawerHostView & { [STOCK_DRAWER_OWNER]?: object }

export function registerStockDrawerOwner(view: Window): { update(owned: boolean): void; dispose(): void } {
  const host: StockDrawerHost = view
  const owner = {}
  const update = (owned: boolean): void => {
    if (owned === (host[STOCK_DRAWER_OWNER] === owner)) return
    if (owned) host[STOCK_DRAWER_OWNER] = owner
    else delete host[STOCK_DRAWER_OWNER]
    view.dispatchEvent(new Event(STOCK_DRAWER_OWNER_EVENT))
  }
  return { update, dispose: () => { update(false) } }
}

export function isBackOpensDrawerSupported(view: BackOpensDrawerHostView): boolean {
  const host: StockDrawerHost = view
  return isAndroidNativeApp(view)
    && (view.__DSH_MOBILE_FRONTEND__ === 'dedicated' || host[STOCK_DRAWER_OWNER] !== undefined)
}

export type NativeBackAction =
  | 'close-details'
  | 'close-drawer'
  | 'close-main-panel'
  | 'open-drawer'
  | 'pass-through'

export interface NativeBackLayerState {
  readonly detailsOpen: boolean
  readonly drawerOpen: boolean
  readonly mainPanelOpen: boolean
  readonly canOpenDrawer: boolean
}

export interface BackDrawerControllerOptions {
  readonly exitWindowMs?: number
  readonly now?: () => number
}

/**
 * Pure Back-button decision machine with a double-back escape window after
 * closing the drawer via Back.
 */
export class BackDrawerController {
  private drawerClosedAt: number | null = null
  private readonly exitWindowMs: number
  private readonly now: () => number

  constructor(options: BackDrawerControllerOptions = {}) {
    this.exitWindowMs = options.exitWindowMs ?? BACK_DRAWER_EXIT_WINDOW_MS
    this.now = options.now ?? (() => Date.now())
  }

  /** Clear any armed double-back exit window. */
  reset(): void {
    this.drawerClosedAt = null
  }

  /** Decide how to handle one cancelable `dsh-mobile:native-back` event. */
  decide(layers: NativeBackLayerState, backOpensDrawerEnabled: boolean): NativeBackAction {
    if (layers.detailsOpen) {
      this.drawerClosedAt = null
      return 'close-details'
    }
    if (layers.drawerOpen) {
      this.drawerClosedAt = backOpensDrawerEnabled ? this.now() : null
      return 'close-drawer'
    }
    if (layers.mainPanelOpen) {
      this.drawerClosedAt = null
      return 'close-main-panel'
    }
    if (!backOpensDrawerEnabled || !layers.canOpenDrawer) {
      this.drawerClosedAt = null
      return 'pass-through'
    }
    if (this.drawerClosedAt !== null) {
      const elapsed = this.now() - this.drawerClosedAt
      if (elapsed >= 0 && elapsed < this.exitWindowMs) {
        this.drawerClosedAt = null
        return 'pass-through'
      }
    }
    this.drawerClosedAt = null
    return 'open-drawer'
  }
}
