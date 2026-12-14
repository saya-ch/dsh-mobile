import { createElement, useSyncExternalStore } from 'react'
import type { MobileControlLocale } from './client-messages.js'

export const MOBILE_STATS_STORAGE_KEY = 'dsh-mobile.stats-collapsed'
export const MOBILE_STATS_CHANGE_EVENT = 'dsh-mobile:stats-disclosure-change'
export const MOBILE_STATS_VISIBILITY_EVENT = 'dsh-mobile:stats-visibility-change'
export const MOBILE_STATS_COLLAPSED_ATTRIBUTE = 'data-dsh-mobile-stats-collapsed'
// Mirrors the same union in native-mobile.ts: 0.2.1-alpha.2 and later mark each pill with the
// singular attribute, earlier supported versions mark the container with the plural.
const STATISTICS_DOCK_SELECTOR = ':is([data-composer-dock],[class*="_dock"]:has(:is([data-composer-stat],[data-composer-stats])))'
const STATISTICS_SUPPLIER = '@deepseek-ai/dsh-client-ui-chat'
const CONTEXT_SUPPLIER = '@deepseek-ai/dsh-client-ui-conversation'
// These selectors identify candidates, not their supplier. Only the renderer's
// nearest public data-plugin boundary authorizes repeating a native trigger.
const STATISTICS_DIALOG_TRIGGER_SELECTOR = '[data-composer-stat] button[aria-haspopup="dialog"][aria-expanded="true"],'
  + ' [data-composer-stats] button[aria-haspopup="dialog"][aria-expanded="true"]'
const CONTEXT_METER_TRIGGER_SELECTOR = ':scope > [class*="_root"] > [class*="_trigger"][aria-haspopup="dialog"][aria-expanded="true"]'
const MOBILE_STATS_QUERY = '(max-width:768px)'
/**
 * How long a hide keeps watching for the panels it closed to unmount, before releasing that watch.
 *
 * Generous on purpose. The panels are local DOM, so a commit plus an unmount is fast — but this bound
 * must not fire while a caller is still observing the pending state. The browser smoke drives several
 * round-trips after the click and then asserts the hide has not completed yet.
 */
const CLOSE_SETTLE_TIMEOUT_MS = 10_000

export const MOBILE_STATS_COPY = {
  it: { hide: 'Nascondi statistiche', show: 'Mostra statistiche' },
  en: { hide: 'Hide statistics', show: 'Show statistics' },
  'zh-TW': { hide: '收起統計', show: '展開統計' },
  zh: { hide: '收起统计', show: '展开统计' },
  ja: { hide: '統計を折りたたむ', show: '統計を表示' },
  ko: { hide: '통계 접기', show: '통계 펼치기' },
  es: { hide: 'Ocultar estadísticas', show: 'Mostrar estadísticas' },
  fr: { hide: 'Masquer les statistiques', show: 'Afficher les statistiques' },
  de: { hide: 'Statistiken ausblenden', show: 'Statistiken anzeigen' },
} as const satisfies Record<MobileControlLocale, { hide: string; show: string }>

// A denied WebView storage write must not undo the choice on the current page.
let unpersistedCollapsed: boolean | undefined

export function readMobileStatsCollapsed(storage?: Pick<Storage, 'getItem'> | null): boolean {
  if (storage === undefined && unpersistedCollapsed !== undefined) return unpersistedCollapsed
  try {
    const resolved = storage === undefined ? globalThis.localStorage : storage
    return resolved?.getItem(MOBILE_STATS_STORAGE_KEY) === 'true'
  } catch {
    return false
  }
}

export function writeMobileStatsCollapsed(collapsed: boolean, storage?: Pick<Storage, 'getItem' | 'setItem'> | null): void {
  try {
    const resolved = storage === undefined ? globalThis.localStorage : storage
    if (resolved == null) throw new Error('storage unavailable')
    resolved.setItem(MOBILE_STATS_STORAGE_KEY, String(collapsed))
    if (storage === undefined) {
      unpersistedCollapsed = resolved.getItem(MOBILE_STATS_STORAGE_KEY) === String(collapsed) ? undefined : collapsed
    }
  } catch {
    if (storage === undefined) unpersistedCollapsed = collapsed
  }
  globalThis.dispatchEvent?.(new CustomEvent(MOBILE_STATS_CHANGE_EVENT))
}

export function subscribeMobileStatsCollapsed(listener: () => void): () => void {
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== null && event.key !== MOBILE_STATS_STORAGE_KEY) return
    unpersistedCollapsed = undefined
    listener()
  }
  globalThis.addEventListener?.('storage', onStorage)
  globalThis.addEventListener?.(MOBILE_STATS_CHANGE_EVENT, listener)
  return () => {
    globalThis.removeEventListener?.('storage', onStorage)
    globalThis.removeEventListener?.(MOBILE_STATS_CHANGE_EVENT, listener)
  }
}

interface OpenDockPopup {
  readonly anchor: HTMLElement
  readonly isOpen: () => boolean
  readonly dismiss?: () => void
}

function openDockPopups(page: Document): OpenDockPopup[] {
  const popups: OpenDockPopup[] = []
  const dialogs = Array.from(page.querySelectorAll<HTMLElement>('[role="dialog"]'))
  const addDialog = (trigger: HTMLButtonElement, supplier: string, requireAnchor: boolean): void => {
    const owner = trigger.closest('[data-plugin]')?.getAttribute('data-plugin') || undefined
    if (owner !== undefined && owner !== supplier) return
    const anchorName = trigger.closest<HTMLElement>('[style*="anchor-name"]')?.style.getPropertyValue('anchor-name').trim()
    const panels = anchorName
      ? dialogs.filter(panel => panel.style.getPropertyValue('position-anchor').trim() === anchorName)
      : dialogs
    // The trigger came from this dock's own statistics button or context ring, so its open panel is
    // this control's to close. DSH tags only its <style> elements with `data-plugin`, never the DOM a
    // dialog hangs from, so requiring that boundary would make the close action unreachable and leave
    // the hide pending until the user dismisses the panel by hand.
    // Only for the loose lookup: `[data-composer-stat] button[...]` matches any button inside a
    // statistics anchor, and the page carries buttons there whose `aria-expanded` describes something
    // else entirely — waiting on one never ends. Upstream's DialogPill sets `anchor-name` on the trigger
    // and `position-anchor` on its portalled panel, which is what distinguishes it. The context ring is
    // found by position instead, so it needs no such proof and 0.2.1-rc.3 sets none.
    if (requireAnchor && (anchorName === undefined || anchorName === '')) return
    popups.push({
      anchor: trigger,
      isOpen: () => trigger.isConnected
        && (trigger.getAttribute('aria-expanded') === 'true' || panels.some(panel => panel.isConnected)),
      dismiss: () => {
        if (trigger.isConnected && trigger.getAttribute('aria-expanded') === 'true') trigger.click()
      },
    })
  }
  for (const dock of page.querySelectorAll<HTMLElement>(`[data-dsh-mobile-center] ${STATISTICS_DOCK_SELECTOR}`)) {
    for (const trigger of dock.querySelectorAll<HTMLButtonElement>(STATISTICS_DIALOG_TRIGGER_SELECTOR)) addDialog(trigger, STATISTICS_SUPPLIER, true)
    const contextTrigger = dock.querySelector<HTMLButtonElement>(CONTEXT_METER_TRIGGER_SELECTOR)
    if (contextTrigger !== null) addDialog(contextTrigger, CONTEXT_SUPPLIER, false)
  }
  for (const anchor of page.querySelectorAll<HTMLElement>(
    `[data-dsh-mobile-center] ${STATISTICS_DOCK_SELECTOR} :is([data-composer-stat],[data-composer-stats]) span[aria-describedby]`,
  )) {
    const owner = anchor.closest('[data-plugin]')?.getAttribute('data-plugin') || undefined
    if (owner !== undefined && owner !== STATISTICS_SUPPLIER) continue
    const ids = anchor.getAttribute('aria-describedby')?.trim().split(/\s+/u) ?? []
    const tooltips = ids.flatMap(id => {
      const tooltip = page.getElementById(id)
      return tooltip?.getAttribute('role') === 'tooltip'
        && tooltip.getAttribute('data-pinned') === 'true'
        && tooltip.getAttribute('data-portal') === 'true'
        ? [{ id, tooltip }] : []
    })
    if (tooltips.length === 0) continue
    popups.push({
      anchor,
      isOpen: () => tooltips.some(({ id, tooltip }) => tooltip.isConnected
        || (anchor.isConnected && (anchor.getAttribute('aria-describedby')?.split(/\s+/u) ?? []).includes(id))),
      // The anchor is one of this dock's statistics pills, so its pinned tooltip is ours to close.
      // The supplier boundary is absent from every real page for the same reason as above.
      ...(owner !== undefined && owner !== STATISTICS_SUPPLIER ? {} : { dismiss: () => {
        if (anchor.isConnected
          && tooltips.some(({ tooltip }) => tooltip.isConnected && tooltip.getAttribute('data-pinned') === 'true')) anchor.click()
      } }),
    })
  }
  return popups
}

/** A failed or pending close keeps both the anchor and the toggle's state visible. */
export function readMobileStatsRenderedCollapsed(page: Pick<Document, 'documentElement'> | undefined = globalThis.document): boolean {
  const marker = page?.documentElement.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)
  return marker === 'true' ? true : marker === 'false' ? false : readMobileStatsCollapsed()
}

function subscribeMobileStatsVisibility(listener: () => void): () => void {
  const unsubscribe = subscribeMobileStatsCollapsed(listener)
  globalThis.addEventListener?.(MOBILE_STATS_VISIBILITY_EVENT, listener)
  return () => {
    unsubscribe()
    globalThis.removeEventListener?.(MOBILE_STATS_VISIBILITY_EVENT, listener)
  }
}

/** The authenticated page effect owns this marker independently of composer mounts. */
export function installMobileStatsDisclosure(page: Document): () => void {
  const root = page.documentElement
  const previous = root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)
  const media = page.defaultView?.matchMedia(MOBILE_STATS_QUERY)
  let disposed = false
  let observer: MutationObserver | undefined
  let release: ReturnType<typeof setTimeout> | undefined
  let pending: (() => void) | undefined
  let waiting: OpenDockPopup[] = []
  /** Anchors already asked to close within one request, so a callback never clicks twice. */
  let dismissed = new WeakSet<HTMLElement>()
  const stopPending = (): void => {
    observer?.disconnect()
    observer = undefined
    if (release !== undefined) clearTimeout(release)
    release = undefined
    pending = undefined
    waiting = []
  }
  const setMarker = (collapsed: boolean): void => {
    if (root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE) === String(collapsed)) return
    root.setAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE, String(collapsed))
    globalThis.dispatchEvent?.(new CustomEvent(MOBILE_STATS_VISIBILITY_EVENT))
  }
  const finishHide = (): void => {
    stopPending()
    if (page.activeElement?.closest(STATISTICS_DOCK_SELECTOR)) page.querySelector<HTMLButtonElement>('.dsh-mobile-stats-toggle')?.focus({ preventScroll: true })
    setMarker(true)
  }
  const collect = (previousPopups: OpenDockPopup[]): OpenDockPopup[] => [...new Map([
    ...previousPopups.filter(popup => popup.isOpen()),
    // A trigger exists whether or not its panel is open. Only an open panel is something this hide
    // has to wait for, and its `isOpen` test can otherwise match an unrelated dialog on the page.
    ...openDockPopups(page).filter(popup => popup.isOpen()),
  ].map(popup => [popup.anchor, popup])).values()]
  const sync = (): void => {
    const previousPopups = waiting
    stopPending()
    const next = readMobileStatsCollapsed()
    const nextDockHidden = next && (media?.matches ?? false)
    if (!nextDockHidden) { setMarker(next); return }
    // A new hide request may retry a close that has not committed yet, so the record starts empty.
    dismissed = new WeakSet<HTMLElement>()
    // A retry can arrive after ARIA closes but before its portal unmounts.
    // Retain that observation, deduplicating anchors so a retry clicks once.
    const popups = collect(previousPopups)
    if (popups.length === 0) { finishHide(); return }
    waiting = popups
    setMarker(false)
    /** Ask a still-open popup to close, at most once per anchor across every pass. */
    const closeOnce = (popup: OpenDockPopup): void => {
      if (!popup.isOpen() || dismissed.has(popup.anchor)) return
      dismissed.add(popup.anchor)
      popup.dismiss?.()
    }
    const settle = (): void => {
      if (disposed || pending !== settle) return
      // A user can open another popup while closure is pending. It becomes part of what this hide
      // waits for, and it is closed once so the wait can finish; without that the same popup holds
      // the hide open indefinitely.
      waiting = collect(waiting)
      for (const popup of waiting) closeOnce(popup)
      if (waiting.some(popup => popup.isOpen())) return
      finishHide()
    }
    pending = settle
    const Observer = page.defaultView?.MutationObserver ?? globalThis.MutationObserver
    if (Observer !== undefined) {
      observer = new Observer(settle)
      observer.observe(page.body ?? root, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-expanded', 'aria-describedby', 'data-pinned'] })
    }
    // Bound the wait. `settle` only runs on a mutation, so a close the panel ignores would otherwise
    // keep this observer attached for the rest of the session, running two full-document scans on
    // every DOM change. Giving up releases that; it does not hide the dock while its panel is still
    // mounted, which would contradict the invariant above and misreport the state.
    release = setTimeout(() => {
      if (disposed || pending !== settle) return
      stopPending()
      setMarker(false)
    }, CLOSE_SETTLE_TIMEOUT_MS)
    // Observe before dispatch: React commits can be synchronous or deferred.
    // Repeated requests may retry a failed close; observation never clicks the same popup twice.
    for (const popup of popups) closeOnce(popup)
    settle()
  }
  const unsubscribe = subscribeMobileStatsCollapsed(sync)
  if (media !== undefined) {
    if (typeof media.addEventListener === 'function') media.addEventListener('change', sync)
    else media.addListener(sync)
  }
  sync()
  return () => {
    disposed = true
    stopPending()
    unsubscribe()
    if (media !== undefined) {
      if (typeof media.removeEventListener === 'function') media.removeEventListener('change', sync)
      else media.removeListener(sync)
    }
    if (previous === null) root.removeAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)
    else root.setAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE, previous)
  }
}

export const MOBILE_STATS_DISCLOSURE_STYLES = `
.dsh-mobile-stats-toggle { display:none; }
@media (max-width:768px) {
  html.dsh-native-mobile-active .dsh-mobile-stats-toggle { box-sizing:border-box; display:inline-flex; flex:0 0 44px; align-items:center; justify-content:center; width:44px; min-width:44px; height:44px; min-height:44px; padding:0; border:0; border-radius:50%; background:transparent; color:var(--dsw-alias-label-secondary,CanvasText); cursor:pointer; touch-action:manipulation; }
  html.dsh-native-mobile-active .dsh-mobile-stats-toggle:hover { background:var(--dsw-alias-interactive-bg-hover); }
  html.dsh-native-mobile-active .dsh-mobile-stats-toggle:active { background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover)); }
  html.dsh-native-mobile-active .dsh-mobile-stats-toggle:focus-visible { outline:2px solid var(--dsw-alias-state-business-primary,#4c82f7); outline-offset:2px; }
  html.dsh-native-mobile-active .dsh-mobile-stats-toggle[aria-expanded="true"] { color:var(--dsw-alias-state-business-primary,#4c82f7); }
  html.dsh-native-mobile-active[${MOBILE_STATS_COLLAPSED_ATTRIBUTE}="true"] [data-dsh-mobile-center] ${STATISTICS_DOCK_SELECTOR} { display:none !important; }
}
`

/** A public input-right slot entry; DSH keeps the real dock and its React tree mounted. */
export function MobileStatsToggle({ locale }: { readonly locale: MobileControlLocale }): ReturnType<typeof createElement> {
  const collapsed = useSyncExternalStore(subscribeMobileStatsVisibility, readMobileStatsRenderedCollapsed, () => false)
  const label = MOBILE_STATS_COPY[locale][collapsed ? 'show' : 'hide']
  return createElement('button', {
    type: 'button',
    className: 'dsh-mobile-stats-toggle',
    lang: locale,
    title: label,
    'aria-label': label,
    'aria-expanded': !collapsed,
    onPointerDown: (event: { preventDefault(): void }): void => {
      // Preserve editor focus unless focus is inside the dock that is about to hide.
      if (document.activeElement?.closest(STATISTICS_DOCK_SELECTOR) == null) event.preventDefault()
    },
    onClick: (): void => { writeMobileStatsCollapsed(!collapsed) },
  }, createElement('svg', {
    width: 22, height: 22, viewBox: '0 0 24 24', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
  },
  createElement('path', { d: 'M3 18V12M8 18V8M13 18V4' }),
  createElement('path', { d: collapsed ? 'm17 10 3 3 3-3' : 'm17 13 3-3 3 3' })))
}
