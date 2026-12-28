import { readFileSync } from 'node:fs'
import { createElement } from 'react'
// @ts-expect-error - react-dom/server ships no types here; verified at runtime
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

// The settings row is client-only. Let static rendering read the real client
// snapshot instead of the SSR fallback (`() => false`).
vi.mock('react', async importOriginal => {
  const react = await importOriginal<typeof import('react')>()
  return {
    ...react,
    useSyncExternalStore: <T>(
      _subscribe: (listener: () => void) => () => void,
      getSnapshot: () => T,
    ): T => getSnapshot(),
  }
})
import {
  BACK_CONSUMED_EVENT,
  STOCK_DRAWER_OWNER_EVENT,
  registerStockDrawerOwner,
  BACK_DRAWER_EXIT_WINDOW_MS,
  BACK_OPENS_DRAWER_EVENT,
  BACK_OPENS_DRAWER_STORAGE_KEY,
  BackDrawerController,
  attachNativeBackResetGuard,
  isAndroidNativeApp,
  isBackOpensDrawerSupported,
  notifyNativeBackConsumed,
  readBackOpensDrawerEnabled,
  resetBackOpensDrawerEnabled,
  subscribeBackOpensDrawerEnabled,
  writeBackOpensDrawerEnabled,
} from '../src/back-opens-drawer.js'
import {
  BACK_OPENS_DRAWER_COPY,
  BACK_OPENS_DRAWER_SETTINGS_ORDER,
  BackOpensDrawerSettings,
} from '../src/back-opens-drawer-settings.js'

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
  resetBackOpensDrawerEnabled()
})

function installBrowserGlobals(storage: ReturnType<typeof memStorage> | (() => never)) {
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
  if (typeof storage === 'function') {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', { get: storage, configurable: true })
    restores.push(() => {
      if (previous === undefined) delete (globalThis as Record<string, unknown>).localStorage
      else Object.defineProperty(globalThis, 'localStorage', previous)
    })
  } else {
    define('localStorage', storage)
  }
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

describe('back-opens-drawer opt-in persistence', () => {
  it('defaults to off when nothing or an unexpected value is stored', () => {
    expect(readBackOpensDrawerEnabled(memStorage())).toBe(false)
    expect(readBackOpensDrawerEnabled(memStorage({ [BACK_OPENS_DRAWER_STORAGE_KEY]: 'true' }))).toBe(true)
    expect(readBackOpensDrawerEnabled(memStorage({ [BACK_OPENS_DRAWER_STORAGE_KEY]: 'yes' }))).toBe(false)
    expect(readBackOpensDrawerEnabled(null)).toBe(false)
  })

  it('persists writes and broadcasts same-page and storage updates', () => {
    const storage = memStorage()
    const { bus, FakeStorageEvent } = installBrowserGlobals(storage)
    const seen: boolean[] = []
    const off = subscribeBackOpensDrawerEnabled(enabled => { seen.push(enabled) })

    writeBackOpensDrawerEnabled(true)
    expect(storage.getItem(BACK_OPENS_DRAWER_STORAGE_KEY)).toBe('true')
    expect(readBackOpensDrawerEnabled()).toBe(true)
    expect(seen).toEqual([true])

    storage.setItem(BACK_OPENS_DRAWER_STORAGE_KEY, 'false')
    bus.dispatchEvent(new FakeStorageEvent('storage', { key: BACK_OPENS_DRAWER_STORAGE_KEY }))
    expect(seen).toEqual([true, false])

    bus.dispatchEvent(new FakeStorageEvent('storage', { key: 'unrelated-key' }))
    expect(seen).toEqual([true, false])

    bus.dispatchEvent(new FakeStorageEvent('storage', { key: null }))
    expect(seen).toEqual([true, false, false])

    off()
    writeBackOpensDrawerEnabled(true)
    expect(seen).toEqual([true, false, false])
  })

  it('keeps the in-page value aligned when storage throws on getter or write', () => {
    const { bus } = installBrowserGlobals(() => { throw new Error('blocked storage') })
    const seen: boolean[] = []
    const off = subscribeBackOpensDrawerEnabled(enabled => { seen.push(enabled) })
    const rawEvents: Event[] = []
    const onRaw = (event: Event): void => { rawEvents.push(event) }
    bus.addEventListener(BACK_OPENS_DRAWER_EVENT, onRaw)

    expect(readBackOpensDrawerEnabled()).toBe(false)
    writeBackOpensDrawerEnabled(true)
    expect(readBackOpensDrawerEnabled()).toBe(true)
    expect(seen).toEqual([true])
    expect(rawEvents).toHaveLength(1)

    writeBackOpensDrawerEnabled(false)
    expect(readBackOpensDrawerEnabled()).toBe(false)
    expect(seen).toEqual([true, false])

    bus.removeEventListener(BACK_OPENS_DRAWER_EVENT, onRaw)
    off()
  })

  it('synchronizes across separate module instances mirroring client and layout bundles', async () => {
    const storage = memStorage()
    installBrowserGlobals(storage)
    vi.resetModules()
    const clientBundle = await import('../src/back-opens-drawer.js')
    vi.resetModules()
    const layoutBundle = await import('../src/back-opens-drawer.js')

    const seen: boolean[] = []
    const off = layoutBundle.subscribeBackOpensDrawerEnabled(enabled => { seen.push(enabled) })
    expect(layoutBundle.readBackOpensDrawerEnabled()).toBe(false)

    clientBundle.writeBackOpensDrawerEnabled(true)
    expect(layoutBundle.readBackOpensDrawerEnabled()).toBe(true)
    expect(seen).toEqual([true])

    clientBundle.writeBackOpensDrawerEnabled(false)
    expect(layoutBundle.readBackOpensDrawerEnabled()).toBe(false)
    expect(seen).toEqual([true, false])
    off()
  })

  it('shares the blocked-storage fallback across separate module instances', async () => {
    installBrowserGlobals(() => { throw new Error('blocked storage') })
    vi.resetModules()
    const clientBundle = await import('../src/back-opens-drawer.js')
    vi.resetModules()
    const layoutBundle = await import('../src/back-opens-drawer.js')

    expect(layoutBundle.readBackOpensDrawerEnabled()).toBe(false)
    clientBundle.writeBackOpensDrawerEnabled(true)
    expect(clientBundle.readBackOpensDrawerEnabled()).toBe(true)
    expect(layoutBundle.readBackOpensDrawerEnabled()).toBe(true)

    const seen: boolean[] = []
    const off = layoutBundle.subscribeBackOpensDrawerEnabled(enabled => { seen.push(enabled) })
    clientBundle.writeBackOpensDrawerEnabled(false)
    expect(layoutBundle.readBackOpensDrawerEnabled()).toBe(false)
    expect(seen).toEqual([false])
    off()
  })

  it('prefers the failed-write fallback over a stale stored value until writes or storage events succeed', () => {
    const map = new Map<string, string>([[BACK_OPENS_DRAWER_STORAGE_KEY, 'true']])
    let failWrites = true
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (failWrites) throw new Error('quota exceeded')
        map.set(key, value)
      },
    }
    const { bus, FakeStorageEvent } = installBrowserGlobals(storage)
    const seen: boolean[] = []
    const off = subscribeBackOpensDrawerEnabled(enabled => { seen.push(enabled) })

    expect(readBackOpensDrawerEnabled()).toBe(true)
    writeBackOpensDrawerEnabled(false)
    expect(readBackOpensDrawerEnabled()).toBe(false)
    expect(seen).toEqual([false])

    // An external storage update supersedes the failed-write fallback.
    bus.dispatchEvent(new FakeStorageEvent('storage', { key: BACK_OPENS_DRAWER_STORAGE_KEY }))
    expect(readBackOpensDrawerEnabled()).toBe(true)
    expect(seen).toEqual([false, true])

    // A later successful write clears the fallback and persists the new value.
    writeBackOpensDrawerEnabled(false)
    expect(readBackOpensDrawerEnabled()).toBe(false)
    failWrites = false
    writeBackOpensDrawerEnabled(false)
    expect(map.get(BACK_OPENS_DRAWER_STORAGE_KEY)).toBe('false')
    expect(readBackOpensDrawerEnabled()).toBe(false)
    off()
  })
})

describe('attachNativeBackResetGuard', () => {
  it('resets on capture-phase consumption both synchronously and after a microtask', async () => {
    const view = new EventTarget()
    const reset = vi.fn()
    const guard = attachNativeBackResetGuard(view, reset)
    const consumeCapture = (event: Event): void => {
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    view.addEventListener('dsh-mobile:native-back', consumeCapture, { capture: true })

    // Synchronous reset when the next Back arrives in the same tick.
    view.dispatchEvent(new Event('dsh-mobile:native-back', { cancelable: true }))
    expect(reset).toHaveBeenCalledTimes(0)
    view.dispatchEvent(new Event('dsh-mobile:native-back', { cancelable: true }))
    expect(reset).toHaveBeenCalledTimes(1)

    // Microtask flush resets even without a second Back event.
    await Promise.resolve()
    expect(reset).toHaveBeenCalledTimes(2)

    view.removeEventListener('dsh-mobile:native-back', consumeCapture, { capture: true })
    guard.dispose()
  })

  it('resets synchronously on notifyNativeBackConsumed and ignores self-consumption in bubble phase', async () => {
    const view = new EventTarget()
    const reset = vi.fn()
    const guard = attachNativeBackResetGuard(view, reset)
    const onConsumed = vi.fn()
    view.addEventListener(BACK_CONSUMED_EVENT, onConsumed)

    const onBubble = (event: Event): void => {
      guard.enterBubble(event)
      event.preventDefault()
    }
    view.addEventListener('dsh-mobile:native-back', onBubble)

    // Self-consumption in bubble phase must NOT reset the newly armed window.
    view.dispatchEvent(new Event('dsh-mobile:native-back', { cancelable: true }))
    await Promise.resolve()
    expect(reset).not.toHaveBeenCalled()

    // Explicit notification from an earlier capture listener resets synchronously.
    notifyNativeBackConsumed(view)
    expect(onConsumed).toHaveBeenCalledTimes(1)
    expect(reset).toHaveBeenCalledTimes(1)

    view.removeEventListener('dsh-mobile:native-back', onBubble)
    view.removeEventListener(BACK_CONSUMED_EVENT, onConsumed)
    guard.dispose()
    notifyNativeBackConsumed(view)
    expect(reset).toHaveBeenCalledTimes(1)
  })
})

describe('isAndroidNativeApp', () => {
  const androidUa = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36 DSHMobile/0.9.0'
  const harmonyUa = 'Mozilla/5.0 (Phone; OpenHarmony 5.0) AppleWebKit/537.36 ArkWeb/4.1.6.1 Mobile'
  const iosUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148'
  const desktopUa = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'

  it('matches only Android WebView hosts exposing the native bridge', () => {
    expect(isAndroidNativeApp({ __DSH_MOBILE_NATIVE__: {}, navigator: { userAgent: androidUa } })).toBe(true)
    expect(isAndroidNativeApp({ dshMobileNative: { postMessage: vi.fn() }, navigator: { userAgent: androidUa } })).toBe(true)

    expect(isAndroidNativeApp({ navigator: { userAgent: androidUa } })).toBe(false)
    expect(isAndroidNativeApp({ dshMobileNative: { postMessage: 'not-a-fn' }, navigator: { userAgent: androidUa } })).toBe(false)
    expect(isAndroidNativeApp({ __DSH_MOBILE_NATIVE__: {}, navigator: { userAgent: harmonyUa } })).toBe(false)
    expect(isAndroidNativeApp({ dshMobileNative: { postMessage: vi.fn() }, navigator: { userAgent: harmonyUa } })).toBe(false)
    expect(isAndroidNativeApp({ __DSH_MOBILE_NATIVE__: {}, navigator: { userAgent: iosUa } })).toBe(false)
    expect(isAndroidNativeApp({ __DSH_MOBILE_NATIVE__: {}, navigator: { userAgent: desktopUa } })).toBe(false)
    expect(isAndroidNativeApp({ __DSH_MOBILE_NATIVE__: {}, navigator: { userAgent: '' } })).toBe(false)
    expect(isAndroidNativeApp({ __DSH_MOBILE_NATIVE__: {} })).toBe(false)
  })

  it('tracks stock ownership across mount, rotation, upstream takeover and disposal', () => {
    const view = Object.assign(new EventTarget(), { __DSH_MOBILE_NATIVE__: {}, navigator: { userAgent: androidUa } })
    const owner = registerStockDrawerOwner(view as never)
    const changes: boolean[] = []
    view.addEventListener(STOCK_DRAWER_OWNER_EVENT, () => { changes.push(isBackOpensDrawerSupported(view)) })
    expect(isBackOpensDrawerSupported(view)).toBe(false)
    owner.update(true)
    owner.update(true)
    expect(isBackOpensDrawerSupported(view)).toBe(true)
    expect(isBackOpensDrawerSupported({ navigator: view.navigator })).toBe(false)
    owner.update(false)
    owner.update(true)
    owner.dispose()
    expect(changes).toEqual([true, false, true, false])
    expect(isBackOpensDrawerSupported({ ...view, __DSH_MOBILE_FRONTEND__: 'dedicated' })).toBe(true)
  })
})

describe('BackDrawerController', () => {
  const closed = { detailsOpen: false, drawerOpen: false, mainPanelOpen: false, canOpenDrawer: true }

  it('preserves pass-through when disabled or when the drawer cannot open', () => {
    let time = 0
    const controller = new BackDrawerController({ now: () => time })

    expect(controller.decide(closed, false)).toBe('pass-through')
    expect(controller.decide({ ...closed, canOpenDrawer: false }, true)).toBe('pass-through')
    expect(controller.decide({ ...closed, drawerOpen: true }, false)).toBe('close-drawer')
    // Closing while disabled must not arm an exit window for later enabling.
    expect(controller.decide(closed, true)).toBe('open-drawer')
  })

  it('handles clock starting at 0 and enforces the 1500ms double-back exit window', () => {
    expect(BACK_DRAWER_EXIT_WINDOW_MS).toBe(1500)
    let time = 0
    const controller = new BackDrawerController({ now: () => time })

    expect(controller.decide(closed, true)).toBe('open-drawer')
    expect(controller.decide({ ...closed, drawerOpen: true }, true)).toBe('close-drawer')

    time = 1499
    expect(controller.decide(closed, true)).toBe('pass-through')
    // Exit window is consumed once it passes through.
    expect(controller.decide(closed, true)).toBe('open-drawer')

    // At the exact 1500ms boundary, Back opens the drawer again.
    time = 2000
    expect(controller.decide({ ...closed, drawerOpen: true }, true)).toBe('close-drawer')
    time = 3500
    expect(controller.decide(closed, true)).toBe('open-drawer')

    time = 5000
    expect(controller.decide({ ...closed, drawerOpen: true }, true)).toBe('close-drawer')
    time = 7000
    expect(controller.decide(closed, true)).toBe('open-drawer')
  })

  it('prioritizes details, drawer, and main panel and clears the armed window', () => {
    let time = 100
    const controller = new BackDrawerController({ now: () => time })

    expect(controller.decide({ ...closed, detailsOpen: true, drawerOpen: true, mainPanelOpen: true }, true)).toBe('close-details')
    expect(controller.decide({ ...closed, drawerOpen: true, mainPanelOpen: true }, true)).toBe('close-drawer')
    // Closing a main panel inside the window clears the exit window.
    time = 200
    expect(controller.decide({ ...closed, mainPanelOpen: true }, true)).toBe('close-main-panel')
    time = 300
    expect(controller.decide(closed, true)).toBe('open-drawer')

    // Explicit reset (manual drawer open, wide viewport, toggle off) clears the window.
    expect(controller.decide({ ...closed, drawerOpen: true }, true)).toBe('close-drawer')
    controller.reset()
    time = 400
    expect(controller.decide(closed, true)).toBe('open-drawer')

    // Closing details inside the window clears the exit window.
    expect(controller.decide({ ...closed, drawerOpen: true }, true)).toBe('close-drawer')
    time = 500
    expect(controller.decide({ ...closed, detailsOpen: true }, true)).toBe('close-details')
    time = 600
    expect(controller.decide(closed, true)).toBe('open-drawer')
  })
})

describe('BackOpensDrawerSettings', () => {
  it('renders nothing outside Android native App hosts', () => {
    const html = renderToStaticMarkup(createElement(BackOpensDrawerSettings, {
      locale: 'en',
      isSupported: () => false,
      subscribeSupported: () => () => {},
      read: () => true,
      write: () => {},
      subscribe: () => () => {},
    }))
    expect(html).toBe('')
  })

  it('renders the shared switch row markup when supported and forwards toggles', () => {
    const htmlOff = renderToStaticMarkup(createElement(BackOpensDrawerSettings, {
      locale: 'zh',
      isSupported: () => true,
      subscribeSupported: () => () => {},
      read: () => false,
      write: () => {},
      subscribe: () => () => {},
    }))
    expect(htmlOff).toContain('class="dsh-mobile-settings_row"')
    expect(htmlOff).toContain('data-dsh-mobile-back-opens-drawer="off"')
    expect(htmlOff).toContain('role="switch"')
    expect(htmlOff).toContain('aria-checked="false"')
    expect(htmlOff).toContain(BACK_OPENS_DRAWER_COPY.zh.title)
    expect(htmlOff).toContain(BACK_OPENS_DRAWER_COPY.zh.off)

    const write = vi.fn()
    const tree = BackOpensDrawerSettings({
      locale: 'en',
      isSupported: () => true,
      subscribeSupported: () => () => {},
      read: () => true,
      write,
      subscribe: () => () => {},
    }) as { props?: { children?: readonly unknown[] } } | null
    expect(tree).not.toBeNull()
    const input = (tree?.props?.children ?? []).find(
      (child): child is { props: { onChange: (event: { currentTarget: { checked: boolean } }) => void } } =>
        typeof child === 'object' && child !== null && 'type' in child && (child as { type: unknown }).type === 'input',
    )
    expect(input).toBeDefined()
    input?.props.onChange({ currentTarget: { checked: false } })
    expect(write).toHaveBeenCalledWith(false)
    expect(BACK_OPENS_DRAWER_SETTINGS_ORDER).toBe(17)
    const rendered = renderToStaticMarkup(createElement(BackOpensDrawerSettings, {
      locale: 'en',
      isSupported: () => true,
      subscribeSupported: () => () => {},
      read: () => true,
      write,
      subscribe: () => () => {},
    }))
    expect(rendered).toContain('data-dsh-mobile-back-opens-drawer="on"')
    expect(rendered).toContain('aria-checked="true"')
    expect(rendered).toContain(BACK_OPENS_DRAWER_COPY.en.on)
  })

  it('keeps all eight locales populated and distinct', () => {
    for (const locale of ['en', 'zh', 'it', 'ja', 'ko', 'es', 'fr', 'de'] as const) {
      expect(BACK_OPENS_DRAWER_COPY[locale].title.length).toBeGreaterThan(0)
      expect(BACK_OPENS_DRAWER_COPY[locale].desc.length).toBeGreaterThan(0)
      expect(BACK_OPENS_DRAWER_COPY[locale].on).not.toBe(BACK_OPENS_DRAWER_COPY[locale].off)
    }
  })

  it('is wired into client, dedicated layout, and stock mobile adaptation', () => {
    const client = readFileSync(new URL('../src/client.ts', import.meta.url), 'utf8')
    const settings = readFileSync(new URL('../src/back-opens-drawer-settings.ts', import.meta.url), 'utf8')
    const layout = readFileSync(new URL('../src/mobile-layout.ts', import.meta.url), 'utf8')
    const native = readFileSync(new URL('../src/native-mobile.ts', import.meta.url), 'utf8')

    expect(client).toContain("id: 'dsh-mobile-back-opens-drawer', order: BACK_OPENS_DRAWER_SETTINGS_ORDER")
    expect(client).toContain('removeBackOpensDrawerRow()')
    expect(settings).toContain('dsh-mobile-native-ready')
    expect(settings).toContain('isBackOpensDrawerSupported')
    expect(layout).toContain('BackDrawerController')
    expect(layout).toContain('readBackOpensDrawerEnabled')
    expect(layout).toContain('subscribeBackOpensDrawerEnabled')
    expect(native).toContain('BackDrawerController')
    expect(native).toContain('readBackOpensDrawerEnabled')
    expect(native).toContain('subscribeBackOpensDrawerEnabled')
  })
})
