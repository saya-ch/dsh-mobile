import { afterEach, describe, expect, it, vi } from 'vitest'
import { readStatsToggleEnabled,
  resetStatsToggleEnabled,
  STATS_TOGGLE_STORAGE_KEY,
  subscribeStatsToggleEnabled,
  syncStatsFeature,
  writeStatsToggleEnabled } from '../src/stats-toggle.js'

function memStorage(seed: Record<string, string> = {}) {
  const map = new Map(Object.entries(seed))
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value) },
  }
}

const restores: Array<() => void> = []
afterEach(() => {
  while (restores.length > 0) restores.pop()!()
  resetStatsToggleEnabled()
})

/**
 * The plugin runs in a browser, but vitest runs in node: give the module the global
 * event bus and storage it expects so the cross-bundle path is real rather than a
 * mock of the module under test.
 */
function installBrowserGlobals(storage: ReturnType<typeof memStorage>) {
  const bus = new EventTarget()
  const define = (key: string, value: unknown) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
    restores.push(() => {
      if (previous === undefined) delete (globalThis as Record<string, unknown>)[key]
      else Object.defineProperty(globalThis, key, previous)
    })
  }
  define('addEventListener', bus.addEventListener.bind(bus))
  define('removeEventListener', bus.removeEventListener.bind(bus))
  define('dispatchEvent', bus.dispatchEvent.bind(bus))
  define('localStorage', storage)
  class FakeStorageEvent extends Event {
    readonly key: string | null
    constructor(type: string, init: { key?: string | null } = {}) {
      super(type)
      this.key = init.key ?? null
    }
  }
  define('StorageEvent', FakeStorageEvent)
  return { bus, FakeStorageEvent }
}

describe('statistics dock button preference', () => {
  it('is off when nothing was stored', () => {
    installBrowserGlobals(memStorage())
    // The button hides the dock; not every reader wants that, so the default is what
    // a dedicated page did before this existed.
    expect(readStatsToggleEnabled()).toBe(false)
  })

  it('reads back what was written', () => {
    const storage = memStorage()
    installBrowserGlobals(storage)
    writeStatsToggleEnabled(true)
    expect(storage.getItem(STATS_TOGGLE_STORAGE_KEY)).toBe('true')
    expect(readStatsToggleEnabled()).toBe(true)
  })

  it('stays off when storage holds something other than the written value', () => {
    installBrowserGlobals(memStorage({ [STATS_TOGGLE_STORAGE_KEY]: 'yes' }))
    expect(readStatsToggleEnabled()).toBe(false)
  })

  it('keeps the choice when storage refuses the write', () => {
    // A blocked write must not discard the choice: the reader just turned the button
    // on, and snapping it back off would look like a broken switch.
    const blocked = memStorage()
    blocked.setItem = () => { throw new Error('blocked') }
    installBrowserGlobals(blocked)
    writeStatsToggleEnabled(true)
    expect(readStatsToggleEnabled()).toBe(true)
  })

  it('keeps the choice when there is no storage at all', () => {
    const bare = memStorage()
    installBrowserGlobals(bare)
    // A WebView can expose a throwing getter rather than an absent object.
    Object.defineProperty(globalThis, 'localStorage', { get() { throw new Error('denied') }, configurable: true })
    writeStatsToggleEnabled(true)
    expect(readStatsToggleEnabled()).toBe(true)
  })

  it('notifies a listener on a same-page write', () => {
    installBrowserGlobals(memStorage())
    const seen: boolean[] = []
    const unsubscribe = subscribeStatsToggleEnabled(enabled => { seen.push(enabled) })
    writeStatsToggleEnabled(true)
    writeStatsToggleEnabled(false)
    unsubscribe()
    expect(seen).toEqual([true, false])
  })

  it('stops notifying after unsubscribe', () => {
    installBrowserGlobals(memStorage())
    const listener = vi.fn()
    subscribeStatsToggleEnabled(listener)()
    writeStatsToggleEnabled(true)
    expect(listener).not.toHaveBeenCalled()
  })

  it('follows another tab through the storage event and ignores other keys', () => {
    const storage = memStorage()
    const { FakeStorageEvent } = installBrowserGlobals(storage)
    const seen: boolean[] = []
    const unsubscribe = subscribeStatsToggleEnabled(enabled => { seen.push(enabled) })
    // Another tab wrote the key; this tab re-reads rather than guessing the value.
    storage.setItem(STATS_TOGGLE_STORAGE_KEY, 'true')
    globalThis.dispatchEvent(new FakeStorageEvent('storage', { key: STATS_TOGGLE_STORAGE_KEY }))
    // An unrelated key must be ignored.
    globalThis.dispatchEvent(new FakeStorageEvent('storage', { key: 'something-else' }))
    unsubscribe()
    expect(seen).toEqual([true])
  })
})

describe('what the statistics-dock setting installs', () => {
  const recorder = () => {
    const calls: string[] = []
    const install = {
      disclosure: () => { calls.push('disclosure'); return () => { calls.push('remove-disclosure') } },
      button: () => { calls.push('button'); return () => { calls.push('remove-button') } },
    }
    return { calls, install, clearMarker: () => { calls.push('clear-marker') } }
  }

  it('installs nothing and clears the marker when the setting is off', () => {
    // The effect is what hides the dock. Leaving it installed while the button is gone hides
    // the dock with no way back, which is what this asserts against.
    const { calls, install, clearMarker } = recorder()
    const cleanup = syncStatsFeature({ dedicatedPage: true, enabled: false }, install, clearMarker)
    expect(calls).toEqual(['clear-marker'])
    // A previous session's marker would hide the dock on its own.
    expect(calls).toContain('clear-marker')
    cleanup()
    expect(calls).toEqual(['clear-marker'])
  })

  it('installs both the effect and the button when the setting is on', () => {
    const { calls, install, clearMarker } = recorder()
    const cleanup = syncStatsFeature({ dedicatedPage: true, enabled: true }, install, clearMarker)
    expect(calls).toEqual(['disclosure', 'button'])
    cleanup()
    expect(calls).toEqual(['disclosure', 'button', 'remove-button', 'remove-disclosure'])
  })

  it('does nothing at all on a page that has no dock', () => {
    const { calls, install, clearMarker } = recorder()
    const cleanup = syncStatsFeature({ dedicatedPage: false, enabled: true }, install, clearMarker)
    expect(calls).toEqual(['clear-marker'])
    cleanup()
    expect(calls).toEqual(['clear-marker'])
  })
})
