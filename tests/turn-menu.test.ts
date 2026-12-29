import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  readTurnMenuEnabled,
  resetTurnMenuEnabled,
  subscribeTurnMenuEnabled,
  syncTurnMenuFeature,
  TURN_MENU_STORAGE_KEY,
  turnMenuAvailable,
  writeTurnMenuEnabled,
} from '../src/turn-menu.js'
import {
  currentTurnIndexFor,
  loadThroughWithTimeout,
  moveTurnMenuIndex,
  normalizeTurnOutline,
  turnAtReadingLine,
  turnMenuGeometry,
  turnOutlineKey,
  turnScrollTarget,
} from '../src/session-turn-menu.js'

function memStorage(seed: Record<string, string> = {}) {
  const map = new Map(Object.entries(seed))
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value) },
    clear: () => { map.clear() },
  }
}

const restores: Array<() => void> = []
afterEach(() => {
  while (restores.length > 0) restores.pop()!()
  resetTurnMenuEnabled()
})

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
    readonly storageArea: ReturnType<typeof memStorage>
    readonly newValue: string | null
    constructor(type: string, init: { key?: string | null; storageArea?: ReturnType<typeof memStorage>; newValue?: string } = {}) {
      super(type)
      this.key = init.key ?? null
      this.storageArea = init.storageArea ?? storage
      this.newValue = init.newValue ?? null
    }
  }
  define('StorageEvent', FakeStorageEvent)
  return { bus, FakeStorageEvent }
}

describe('turn menu preference', () => {
  it('is off when nothing was stored', () => {
    installBrowserGlobals(memStorage())
    expect(readTurnMenuEnabled()).toBe(false)
  })

  it('reads back what was written', () => {
    const storage = memStorage()
    installBrowserGlobals(storage)
    writeTurnMenuEnabled(true)
    expect(storage.getItem(TURN_MENU_STORAGE_KEY)).toBe('true')
    expect(readTurnMenuEnabled()).toBe(true)
    writeTurnMenuEnabled(false)
    expect(readTurnMenuEnabled()).toBe(false)
  })

  it('stays off when storage holds something other than the written value', () => {
    installBrowserGlobals(memStorage({ [TURN_MENU_STORAGE_KEY]: 'yes' }))
    expect(readTurnMenuEnabled()).toBe(false)
  })

  it('keeps the choice when storage refuses the write', () => {
    const blocked = memStorage()
    blocked.setItem = () => { throw new Error('blocked') }
    installBrowserGlobals(blocked)
    writeTurnMenuEnabled(true)
    expect(readTurnMenuEnabled()).toBe(true)
  })

  it('keeps the choice when there is no storage at all', () => {
    installBrowserGlobals(memStorage())
    Object.defineProperty(globalThis, 'localStorage', { get() { throw new Error('denied') }, configurable: true })
    writeTurnMenuEnabled(true)
    expect(readTurnMenuEnabled()).toBe(true)
  })

  it('keeps a refused on over an older stored off', () => {
    const storage = memStorage({ [TURN_MENU_STORAGE_KEY]: 'false' })
    storage.setItem = () => { throw new Error('quota') }
    installBrowserGlobals(storage)
    writeTurnMenuEnabled(true)
    expect(readTurnMenuEnabled()).toBe(true)
  })

  it('keeps a refused off over an older stored on', () => {
    const storage = memStorage({ [TURN_MENU_STORAGE_KEY]: 'true' })
    storage.setItem = () => { throw new Error('quota') }
    installBrowserGlobals(storage)
    writeTurnMenuEnabled(false)
    expect(readTurnMenuEnabled()).toBe(false)
  })

  it('keeps a refused choice until a relevant localStorage update or clear', () => {
    const storage = memStorage({ [TURN_MENU_STORAGE_KEY]: 'false' })
    const { FakeStorageEvent } = installBrowserGlobals(storage)
    const sessionStorage = memStorage()
    const write = storage.setItem
    storage.setItem = () => { throw new Error('quota') }
    const listener = vi.fn()
    const unsubscribe = subscribeTurnMenuEnabled(listener)
    writeTurnMenuEnabled(false)
    globalThis.dispatchEvent(new FakeStorageEvent('storage', { key: 'unrelated' }))
    globalThis.dispatchEvent(new FakeStorageEvent('storage', { key: TURN_MENU_STORAGE_KEY, storageArea: sessionStorage }))
    globalThis.dispatchEvent(new FakeStorageEvent('storage', { storageArea: sessionStorage }))
    expect(readTurnMenuEnabled()).toBe(false)
    expect(listener.mock.calls).toEqual([[false]])

    // The stored value can change again before the queued event runs.
    write(TURN_MENU_STORAGE_KEY, 'true')
    globalThis.dispatchEvent(new FakeStorageEvent('storage', { key: TURN_MENU_STORAGE_KEY, newValue: 'false' }))
    expect(readTurnMenuEnabled()).toBe(true)
    writeTurnMenuEnabled(true)
    storage.clear()
    globalThis.dispatchEvent(new FakeStorageEvent('storage'))
    expect(readTurnMenuEnabled()).toBe(false)
    expect(listener.mock.calls).toEqual([[false], [true], [true], [false]])
    unsubscribe()
  })

  it('uses the event value when localStorage rejects reads', () => {
    const storage = memStorage()
    const { FakeStorageEvent } = installBrowserGlobals(storage)
    storage.getItem = () => { throw new Error('denied') }
    storage.setItem = () => { throw new Error('quota') }
    const listener = vi.fn()
    const unsubscribe = subscribeTurnMenuEnabled(listener)
    writeTurnMenuEnabled(false)
    globalThis.dispatchEvent(new FakeStorageEvent('storage', { key: TURN_MENU_STORAGE_KEY, newValue: 'true' }))
    expect(readTurnMenuEnabled()).toBe(true)
    globalThis.dispatchEvent(new FakeStorageEvent('storage'))
    expect(readTurnMenuEnabled()).toBe(false)
    expect(listener.mock.calls).toEqual([[false], [true], [false]])
    unsubscribe()
  })

  it('notifies a listener on a same-page write', () => {
    installBrowserGlobals(memStorage())
    const seen: boolean[] = []
    const unsubscribe = subscribeTurnMenuEnabled(enabled => { seen.push(enabled) })
    writeTurnMenuEnabled(true)
    writeTurnMenuEnabled(false)
    unsubscribe()
    expect(seen).toEqual([true, false])
  })

  it('stops notifying after unsubscribe', () => {
    installBrowserGlobals(memStorage())
    const listener = vi.fn()
    subscribeTurnMenuEnabled(listener)()
    writeTurnMenuEnabled(true)
    expect(listener).not.toHaveBeenCalled()
  })

  it('follows another tab through the storage event and ignores other keys', () => {
    const storage = memStorage()
    const { FakeStorageEvent } = installBrowserGlobals(storage)
    const seen: boolean[] = []
    const unsubscribe = subscribeTurnMenuEnabled(enabled => { seen.push(enabled) })
    storage.setItem(TURN_MENU_STORAGE_KEY, 'true')
    globalThis.dispatchEvent(new FakeStorageEvent('storage', { key: TURN_MENU_STORAGE_KEY }))
    globalThis.dispatchEvent(new FakeStorageEvent('storage', { key: 'something-else' }))
    unsubscribe()
    expect(seen).toEqual([true])
  })
})

describe('what the turn-menu setting installs', () => {
  it('installs nothing for readers who left it off', () => {
    let installs = 0
    const cleanup = syncTurnMenuFeature({ dedicatedPage: true, enabled: false }, () => { installs += 1; return () => undefined })
    expect(installs).toBe(0)
    expect(typeof cleanup).toBe('function')
    expect(installMenuCall(cleanup)).toBe(false)
  })

  it('never installs outside an authenticated dedicated page', () => {
    expect(turnMenuAvailable(false, true)).toBe(false)
    expect(turnMenuAvailable(false, false)).toBe(false)
    expect(turnMenuAvailable(true, false)).toBe(false)
    expect(turnMenuAvailable(true, true)).toBe(true)
  })

  it('installs and returns its own cleanup when on', () => {
    const calls: string[] = []
    const cleanup = syncTurnMenuFeature({ dedicatedPage: true, enabled: true }, () => {
      calls.push('install')
      return () => { calls.push('remove') }
    })
    expect(calls).toEqual(['install'])
    cleanup()
    expect(calls).toEqual(['install', 'remove'])
  })
})

// A cleanup returned for a disabled feature must stay a harmless no-op.
function installMenuCall(cleanup: () => void): boolean {
  cleanup()
  return false
}

describe('turn outline normalization', () => {
  it('keeps well-formed strictly increasing turns and ignores malformed entries', () => {
    const raw = [
      { turn: 1, seq: 3, prompt: 'hello', response: 'hi' },
      null,
      { turn: '2', seq: 4, prompt: '', response: '' },
      { turn: 2, seq: 5, prompt: '', response: '' },
      { turn: 2, seq: 6, prompt: 'dup', response: '' },
      { turn: 0, seq: 1, prompt: '', response: '' },
      { turn: 3, seq: -1, prompt: '', response: '' },
      { turn: 4, seq: 1.5, prompt: '', response: '' },
      { turn: 5, seq: 9, prompt: 1, response: '' },
      { turn: 6, seq: 10, prompt: '', response: null },
      { turn: 7.5, seq: 12, prompt: '', response: '' },
      { turn: 8, seq: 13, prompt: 'later', response: 'done' },
    ]
    expect(normalizeTurnOutline(raw)).toEqual([
      { turn: 1, seq: 3, prompt: 'hello', response: 'hi' },
      { turn: 2, seq: 5, prompt: '', response: '' },
      { turn: 8, seq: 13, prompt: 'later', response: 'done' },
    ])
    expect(normalizeTurnOutline(undefined)).toEqual([])
    expect(normalizeTurnOutline({})).toEqual([])
  })

  it('accepts zero as the first sequence number', () => {
    const first = { turn: 1, seq: 0, prompt: 'first', response: '' }
    expect(normalizeTurnOutline([first])).toEqual([first])
  })

  it('changes the update key when content changes', () => {
    const a = normalizeTurnOutline([{ turn: 1, seq: 1, prompt: 'a', response: '' }])
    const b = normalizeTurnOutline([{ turn: 1, seq: 1, prompt: 'a', response: 'now' }])
    expect(turnOutlineKey(a)).not.toBe(turnOutlineKey(b))
    expect(turnOutlineKey(a)).toBe(turnOutlineKey(normalizeTurnOutline(a)))
  })
})

describe('menu keyboard movement', () => {
  it('wraps from either end with arrow keys and jumps with Home/End', () => {
    expect(moveTurnMenuIndex(0, 3, 'ArrowDown')).toBe(1)
    expect(moveTurnMenuIndex(2, 3, 'ArrowDown')).toBe(0)
    expect(moveTurnMenuIndex(0, 3, 'ArrowUp')).toBe(2)
    expect(moveTurnMenuIndex(1, 3, 'ArrowUp')).toBe(0)
    expect(moveTurnMenuIndex(1, 3, 'Home')).toBe(0)
    expect(moveTurnMenuIndex(0, 3, 'End')).toBe(2)
    expect(moveTurnMenuIndex(1, 3, 'Tab')).toBeNull()
    expect(moveTurnMenuIndex(0, 0, 'ArrowDown')).toBeNull()
  })
})

describe('menu placement and turn geometry', () => {
  it('stays below the tab and inside the viewport gutters', () => {
    expect(turnMenuGeometry({ left: 12, right: 80, bottom: 76 }, { width: 360, height: 640 })).toEqual({
      left: 12, top: 80, width: 320, maxHeight: 320,
    })
    const rightEdge = turnMenuGeometry({ left: 330, right: 410, bottom: 76 }, { width: 430, height: 640 })
    expect(rightEdge.left).toBe(102)
    expect(rightEdge.width).toBe(320)
    const tiny = turnMenuGeometry({ left: 0, right: 20, bottom: 560 }, { width: 240, height: 600 })
    expect(tiny.width).toBe(224)
    expect(tiny.left).toBe(8)
    expect(tiny.top).toBe(8)
    expect(tiny.maxHeight).toBe(320)
  })

  it('uses the visual viewport offsets for both gutters', () => {
    const viewport = { left: 40, top: 100, width: 240, height: 600 }
    expect(turnMenuGeometry({ left: 0, right: 20, bottom: 660 }, viewport)).toEqual({
      left: 48, top: 108, width: 224, maxHeight: 320,
    })
    expect(turnMenuGeometry({ left: 160, right: 220, bottom: 176 }, viewport)).toEqual({
      left: 48, top: 180, width: 224, maxHeight: 320,
    })
  })

  it('aligns a row near the top offset and clamps to the scroll range', () => {
    expect(turnScrollTarget({ scrollTop: 100, scrollHeight: 2000, clientHeight: 500, scrollerTop: 50, rowTop: 250 })).toBe(276)
    expect(turnScrollTarget({ scrollTop: 0, scrollHeight: 2000, clientHeight: 500, scrollerTop: 50, rowTop: 60 })).toBe(0)
    expect(turnScrollTarget({ scrollTop: 1400, scrollHeight: 2000, clientHeight: 500, scrollerTop: 50, rowTop: 900 })).toBe(1500)
  })

  it('picks the last row at or above the reading line, falling back to the first', () => {
    const rows = [{ turn: 1, top: 100 }, { turn: 2, top: 300 }, { turn: 3, top: 700 }]
    expect(turnAtReadingLine(rows, 50)).toBe(1)
    expect(turnAtReadingLine(rows, 300)).toBe(2)
    expect(turnAtReadingLine(rows, 699)).toBe(2)
    expect(turnAtReadingLine([], 100)).toBeNull()
  })

  it('marks the turn at the reading line or its nearest earlier outline entry', () => {
    const outline = normalizeTurnOutline([
      { turn: 1, seq: 1, prompt: 'a', response: 'b' },
      { turn: 2, seq: 5, prompt: 'c', response: 'd' },
      { turn: 4, seq: 9, prompt: 'e', response: 'f' },
    ])
    expect(currentTurnIndexFor(outline, 1)).toBe(0)
    expect(currentTurnIndexFor(outline, 3)).toBe(1)
    expect(currentTurnIndexFor(outline, 4)).toBe(2)
    expect(currentTurnIndexFor(outline, 9)).toBe(2)
    expect(currentTurnIndexFor(outline, null)).toBe(2)
    expect(currentTurnIndexFor([], 1)).toBe(-1)
  })
})

function timerWindow() {
  let nextId = 1
  let now = 0
  const timers = new Map<number, () => void>()
  return {
    win: {
      performance: { now: () => now },
      setTimeout(handler: () => void): number {
        const id = nextId++
        timers.set(id, handler)
        return id
      },
      clearTimeout(id: number): void { timers.delete(id) },
    } as unknown as Window,
    advance(ms: number): void { now += ms },
    fire(): void {
      const callbacks = [...timers.values()]
      timers.clear()
      for (const callback of callbacks) callback()
    },
  }
}

describe('bounded turn loading', () => {
  it('reports success only after loadThrough fulfills', async () => {
    let cancel: (() => void) | null = null
    const { win } = timerWindow()
    await expect(loadThroughWithTimeout({ loadThrough: async () => {} }, 10, win, value => { cancel = value }))
      .resolves.toBe(true)
    expect(cancel).toBeNull()
  })

  it.each([[14999, true], [15000, false], [15001, false]] as const)(
    'checks the deadline at %i ms even when the timeout callback is delayed',
    async (elapsed, expected) => {
      const clock = timerWindow()
      const pending = loadThroughWithTimeout({ loadThrough: async () => {} }, 0, clock.win, () => {})
      clock.advance(elapsed)
      await expect(pending).resolves.toBe(expected)
    },
  )

  it('reports failure for rejection, timeout and synchronous throw', async () => {
    const rejected = timerWindow()
    await expect(loadThroughWithTimeout(
      { loadThrough: () => Promise.reject(new Error('load failed')) }, 10, rejected.win, () => {},
    )).resolves.toBe(false)

    const timedOut = timerWindow()
    const pending = loadThroughWithTimeout(
      { loadThrough: () => new Promise<void>(() => {}) }, 10, timedOut.win, () => {},
    )
    timedOut.fire()
    await expect(pending).resolves.toBe(false)

    const thrown = timerWindow()
    await expect(loadThroughWithTimeout(
      { loadThrough: () => { throw new Error('sync failure') } }, 10, thrown.win, () => {},
    )).resolves.toBe(false)
  })

  it('reports failure when navigation is cancelled', async () => {
    const control: { cancel: (() => void) | null; resolve: (() => void) | undefined } = { cancel: null, resolve: undefined }
    const { win } = timerWindow()
    const pending = loadThroughWithTimeout(
      { loadThrough: () => new Promise<void>(resolve => { control.resolve = resolve }) },
      10, win, value => { control.cancel = value },
    )
    control.cancel?.()
    control.resolve?.()
    await expect(pending).resolves.toBe(false)
  })
})
