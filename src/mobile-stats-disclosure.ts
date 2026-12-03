import { createElement, useSyncExternalStore } from 'react'
import type { MobileControlLocale } from './client-messages.js'

export const MOBILE_STATS_STORAGE_KEY = 'dsh-mobile.stats-collapsed'
export const MOBILE_STATS_CHANGE_EVENT = 'dsh-mobile:stats-disclosure-change'
export const MOBILE_STATS_COLLAPSED_ATTRIBUTE = 'data-dsh-mobile-stats-collapsed'
const STATISTICS_DOCK_SELECTOR = ':is([data-composer-dock],[class*="_dock"]:has([data-composer-stats]))'
// Only surfaces DSH itself owns are dismissed before their anchor disappears:
// its statistics dialogs and its Context meter. A third-party dock entry may
// also expose aria-expanded, but repeating its trigger is not a dismissal
// contract this client is entitled to assume.
const STATISTICS_DIALOG_TRIGGER_SELECTOR = '[data-composer-stat] button[aria-haspopup="dialog"][aria-expanded="true"],'
  + ' [data-composer-stats] button[aria-haspopup="dialog"][aria-expanded="true"]'
const CONTEXT_METER_TRIGGER_SELECTOR = ':scope > [class*="_root"] > [class*="_trigger"][aria-haspopup="dialog"][aria-expanded="true"]'
const MOBILE_STATS_QUERY = '(max-width:768px)'

export const MOBILE_STATS_COPY = {
  it: { hide: 'Nascondi statistiche', show: 'Mostra statistiche' },
  en: { hide: 'Hide statistics', show: 'Show statistics' },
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

function closeExpandedDockDialogs(page: Document): void {
  const focusWasInsideDock = Boolean(page.activeElement?.closest(STATISTICS_DOCK_SELECTOR))
  for (const dock of page.querySelectorAll<HTMLElement>(`[data-dsh-mobile-center] ${STATISTICS_DOCK_SELECTOR}`)) {
    // Opening one statistics dialog closes its siblings, so recheck each
    // captured trigger before activating it instead of reopening a closed one.
    for (const trigger of Array.from(dock.querySelectorAll<HTMLButtonElement>(STATISTICS_DIALOG_TRIGGER_SELECTOR))) {
      if (trigger.isConnected && trigger.getAttribute('aria-expanded') === 'true') trigger.click()
    }
    const contextTrigger = dock.querySelector<HTMLButtonElement>(CONTEXT_METER_TRIGGER_SELECTOR)
    if (contextTrigger?.isConnected) contextTrigger.click()
  }
  // Newer DSH static readings can pin a Tooltip portal. Its ARIA id binds
  // the original span to the bubble; click only a witnessed pinned Tooltip.
  for (const anchor of page.querySelectorAll<HTMLElement>(
    `[data-dsh-mobile-center] ${STATISTICS_DOCK_SELECTOR} :is([data-composer-stat],[data-composer-stats]) span[aria-describedby]`,
  )) {
    const ids = anchor.getAttribute('aria-describedby')?.trim().split(/\s+/u) ?? []
    if (ids.some(id => {
      const tooltip = page.getElementById(id)
      return tooltip?.getAttribute('role') === 'tooltip'
        && tooltip.getAttribute('data-pinned') === 'true'
        && tooltip.getAttribute('data-portal') === 'true'
    })) anchor.click()
  }
  if (focusWasInsideDock) page.querySelector<HTMLButtonElement>('.dsh-mobile-stats-toggle')?.focus({ preventScroll: true })
}

/** The authenticated page effect owns this marker independently of composer mounts. */
export function installMobileStatsDisclosure(page: Document): () => void {
  const root = page.documentElement
  const previous = root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)
  const media = page.defaultView?.matchMedia(MOBILE_STATS_QUERY)
  let current = readMobileStatsCollapsed()
  let dockHidden = current && (media?.matches ?? false)
  root.setAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE, String(current))
  const sync = (): void => {
    const next = readMobileStatsCollapsed()
    const nextDockHidden = next && (media?.matches ?? false)
    if (!dockHidden && nextDockHidden) closeExpandedDockDialogs(page)
    current = next
    dockHidden = nextDockHidden
    root.setAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE, String(next))
  }
  const unsubscribe = subscribeMobileStatsCollapsed(sync)
  if (media !== undefined) {
    if (typeof media.addEventListener === 'function') media.addEventListener('change', sync)
    else media.addListener(sync)
  }
  return () => {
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
  const collapsed = useSyncExternalStore(subscribeMobileStatsCollapsed, readMobileStatsCollapsed, () => false)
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
