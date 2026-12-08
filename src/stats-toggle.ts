/**
 * Whether the dedicated Mobile page shows the statistics-dock control button.
 *
 * The button hides and restores the statistics dock. That is a preference, not an
 * improvement every reader wants, so it is opt-in: the setting defaults to off and
 * the button is not registered at all until someone turns it on. A default that
 * added a toolbar control would quietly change every dedicated page for readers who
 * never asked for it.
 *
 * The settings row and the toolbar live in separate bundles, so the value is
 * persisted and broadcast here rather than held in a shared singleton — the same
 * arrangement `./composer-collapse.ts` uses for its opt-in.
 */

export const STATS_TOGGLE_STORAGE_KEY = 'dsh-mobile.stats-toggle.enabled'

const STATS_TOGGLE_EVENT = 'dsh-mobile:stats-toggle'

/**
 * Remembered without storage so a page whose storage is unavailable still honours
 * the choice for as long as it lives, instead of resetting under the reader.
 */
let unpersistedEnabled: boolean | undefined

/** Read the opt-in; off unless someone turned it on. */
export function readStatsToggleEnabled(storage?: Pick<Storage, 'getItem'> | null): boolean {
  try {
    // Resolved inside the try: a restricted WebView can throw from the getter.
    const resolved = storage === undefined ? globalThis.localStorage : storage
    const stored = resolved?.getItem(STATS_TOGGLE_STORAGE_KEY) ?? null
    if (stored !== null) return stored === 'true'
    return storage === undefined ? unpersistedEnabled ?? false : false
  } catch {
    return storage === undefined ? unpersistedEnabled ?? false : false
  }
}

/** Persist the opt-in and notify the toolbar in the same page. */
export function writeStatsToggleEnabled(enabled: boolean, storage?: Pick<Storage, 'setItem'> | null): void {
  try {
    const resolved = storage === undefined ? globalThis.localStorage : storage
    if (resolved === null) throw new Error('storage unavailable')
    resolved.setItem(STATS_TOGGLE_STORAGE_KEY, String(enabled))
    unpersistedEnabled = undefined
  } catch {
    // Keep the choice in memory: a locked-down WebView must not discard it.
    unpersistedEnabled = enabled
  }
  try {
    globalThis.dispatchEvent?.(new CustomEvent(STATS_TOGGLE_EVENT, { detail: { enabled } }))
  } catch {
    /* CustomEvent is missing in some test environments; the storage event still applies. */
  }
}

/**
 * Watch the opt-in from both the settings row and another tab.
 *
 * The same-page event carries the new value; the cross-tab `storage` event does not,
 * so it re-reads. A null key means storage was cleared wholesale.
 */
export function subscribeStatsToggleEnabled(
  listener: (enabled: boolean) => void,
  storage?: Pick<Storage, 'getItem'> | null,
): () => void {
  const onLocal = (event: Event): void => {
    const detail = (event as CustomEvent<{ enabled?: boolean }>).detail
    listener(detail?.enabled ?? readStatsToggleEnabled(storage))
  }
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== null && event.key !== STATS_TOGGLE_STORAGE_KEY) return
    listener(readStatsToggleEnabled(storage))
  }
  globalThis.addEventListener?.(STATS_TOGGLE_EVENT, onLocal)
  globalThis.addEventListener?.('storage', onStorage)
  return () => {
    globalThis.removeEventListener?.(STATS_TOGGLE_EVENT, onLocal)
    globalThis.removeEventListener?.('storage', onStorage)
  }
}

/**
 * Whether the toolbar button should exist at all.
 *
 * Only an authenticated dedicated page has the toolbar the button belongs to, and
 * only a reader who turned the setting on asked for it. Keeping the rule here makes
 * it testable without applying the whole client.
 */
export function statsToggleAvailable(dedicatedPage: boolean, enabled: boolean): boolean {
  return dedicatedPage && enabled
}

/**
 * Apply the setting to what the page installs, and clear what it must not keep.
 *
 * The dock-hiding effect is part of the feature, not of the page: it writes the marker that
 * hides the dock, so installing it while the setting is off hides the dock while the only
 * control that restores it is absent. Any marker a previous session left behind is cleared for
 * the same reason.
 *
 * @param state - the page kind and whether the setting is on.
 * @param install - what to install when the feature is on; each returns its own cleanup.
 * @param clearMarker - removes the marker that hides the dock.
 * @returns a cleanup for whatever was installed; a no-op when the feature is off.
 */
export function syncStatsFeature(
  state: { readonly dedicatedPage: boolean, readonly enabled: boolean },
  install: {
    readonly disclosure: () => () => void
    readonly button: () => () => void
  },
  clearMarker: () => void,
): () => void {
  if (!statsToggleAvailable(state.dedicatedPage, state.enabled)) {
    clearMarker()
    return () => undefined
  }
  const removeDisclosure = install.disclosure()
  const removeButton = install.button()
  return () => {
    removeButton()
    removeDisclosure()
  }
}

/** Test seam for the in-memory fallback. */
export function resetStatsToggleEnabled(): void {
  unpersistedEnabled = undefined
}