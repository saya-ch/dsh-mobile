/**
 * Whether the dedicated Mobile page replaces the Chat tab's click with a turn menu.
 *
 * The turn menu adds a decorative arrow, a menu and new click behaviour to the
 * session tab bar. Those are preferences, not improvements every reader wants, so
 * the feature is opt-in: the setting defaults to off and nothing is registered —
 * no slot component, no arrow, no style, no listener — until someone turns it on.
 * With it off the tab bar keeps its stock DOM and behavior exactly.
 *
 * The settings row and the session header live in separate bundles, so the value
 * is persisted and broadcast here rather than held in a shared singleton — the same
 * arrangement `./stats-toggle.ts` uses for its opt-in.
 */

export const TURN_MENU_STORAGE_KEY = 'dsh-mobile.turn-menu.enabled'

const TURN_MENU_EVENT = 'dsh-mobile:turn-menu'

/**
 * Remembered without storage so a page whose storage is unavailable still honours
 * the choice for as long as it lives, instead of resetting under the reader.
 */
let unpersistedEnabled: boolean | undefined

/** Read the opt-in; off unless someone turned it on. */
export function readTurnMenuEnabled(storage?: Pick<Storage, 'getItem'> | null): boolean {
  // A refused write keeps its choice in memory. The page must not fall back to
  // an older stored value, because the settings row and the installed feature
  // would then disagree until a later write succeeds.
  if (storage === undefined && unpersistedEnabled !== undefined) return unpersistedEnabled
  try {
    // Resolved inside the try: a restricted WebView can throw from the getter.
    const resolved = storage === undefined ? globalThis.localStorage : storage
    const stored = resolved?.getItem(TURN_MENU_STORAGE_KEY) ?? null
    if (stored !== null) return stored === 'true'
    return false
  } catch {
    return storage === undefined ? unpersistedEnabled ?? false : false
  }
}

/** Persist the opt-in and notify the session header in the same page. */
export function writeTurnMenuEnabled(enabled: boolean, storage?: Pick<Storage, 'setItem'> | null): void {
  try {
    const resolved = storage === undefined ? globalThis.localStorage : storage
    if (resolved === null) throw new Error('storage unavailable')
    resolved.setItem(TURN_MENU_STORAGE_KEY, String(enabled))
    unpersistedEnabled = undefined
  } catch {
    // Keep the choice in memory: a locked-down WebView must not discard it.
    unpersistedEnabled = enabled
  }
  try {
    globalThis.dispatchEvent?.(new CustomEvent(TURN_MENU_EVENT, { detail: { enabled } }))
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
export function subscribeTurnMenuEnabled(
  listener: (enabled: boolean) => void,
  storage?: Pick<Storage, 'getItem'> | null,
): () => void {
  const onLocal = (event: Event): void => {
    const detail = (event as CustomEvent<{ enabled?: boolean }>).detail
    listener(detail?.enabled ?? readTurnMenuEnabled(storage))
  }
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== null && event.key !== TURN_MENU_STORAGE_KEY) return
    listener(readTurnMenuEnabled(storage))
  }
  globalThis.addEventListener?.(TURN_MENU_EVENT, onLocal)
  globalThis.addEventListener?.('storage', onStorage)
  return () => {
    globalThis.removeEventListener?.(TURN_MENU_EVENT, onLocal)
    globalThis.removeEventListener?.('storage', onStorage)
  }
}

/**
 * Whether the session header should install the turn-menu controller.
 *
 * Only an authenticated dedicated page has the settings row and only a reader who
 * turned the setting on asked for the extra header behavior. Keeping the rule here
 * makes it testable without applying the whole client.
 */
export function turnMenuAvailable(dedicatedPage: boolean, enabled: boolean): boolean {
  return dedicatedPage && enabled
}

/**
 * Apply the setting to what the page installs, and clear what it must not keep.
 *
 * @param state - the page kind and whether the setting is on.
 * @param install - what to install when the feature is on; returns its own cleanup.
 * @returns a cleanup for whatever was installed; a no-op when the feature is off.
 */
export function syncTurnMenuFeature(
  state: { readonly dedicatedPage: boolean; readonly enabled: boolean },
  install: () => () => void,
): () => void {
  if (!turnMenuAvailable(state.dedicatedPage, state.enabled)) return () => undefined
  return install()
}

/** Test seam for the in-memory fallback. */
export function resetTurnMenuEnabled(): void {
  unpersistedEnabled = undefined
}
