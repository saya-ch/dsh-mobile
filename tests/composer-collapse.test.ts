import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  COMPOSER_COLLAPSE_DEFAULTS,
  COMPOSER_COLLAPSE_STORAGE_KEY,
  ComposerCollapseTracker,
  composerCollapseConfigFrom,
  installComposerReadingMode,
  readComposerCollapseEnabled,
  selectActiveSessionRunning,
  subscribeComposerCollapseEnabled,
  writeComposerCollapseEnabled,
} from '../src/composer-collapse.js'
import { COMPOSER_COLLAPSE_COPY } from '../src/composer-collapse-settings.js'
import { NATIVE_MOBILE_STYLES } from '../src/native-mobile.js'

function enabledConfig(overrides: Partial<typeof COMPOSER_COLLAPSE_DEFAULTS> = {}) {
  return { ...COMPOSER_COLLAPSE_DEFAULTS, enabled: true, ...overrides }
}

function memStorage(seed: Record<string, string> = {}) {
  const map = new Map(Object.entries(seed))
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v) },
  }
}

const restores: Array<() => void> = []
afterEach(() => { while (restores.length > 0) restores.pop()!() })

/**
 * The plugin runs in a browser, but vitest runs in node: give the module the
 * global event bus and storage it expects so the cross-bundle path is real
 * rather than a mock of the module under test.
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

describe('ComposerCollapseTracker', () => {
  it('tracks upward reading progress and collapses once away from bottom', () => {
    const t = new ComposerCollapseTracker(enabledConfig({ collapseThresholdPx: 160, awayFromBottomPx: 240, nearBottomPx: 80 }))
    expect(t.sample(-100, 300)).toBe('expanded')
    expect(t.sample(-50, 350)).toBe('expanded')
    expect(t.sample(-20, 370)).toBe('collapsed') // 170 >= 160 and 370 >= 240
  })

  it('does not collapse near the bottom or before awayFromBottomPx', () => {
    const t = new ComposerCollapseTracker(enabledConfig({ collapseThresholdPx: 100, awayFromBottomPx: 240, nearBottomPx: 80 }))
    expect(t.sample(-200, 60)).toBe('expanded')
    expect(t.progress()).toBe(0)
    expect(t.sample(-150, 200)).toBe('expanded') // 150 >= 100 but 200 < 240
    expect(t.sample(-10, 250)).toBe('collapsed')
  })

  it('spends reading progress when scrolling back down', () => {
    const t = new ComposerCollapseTracker(enabledConfig({ collapseThresholdPx: 160, awayFromBottomPx: 240, nearBottomPx: 80 }))
    t.sample(-120, 300)
    expect(t.sample(50, 250)).toBe('expanded')
    expect(t.progress()).toBe(70)
  })

  it('stays collapsed during minor downward scrolls until returning nearBottomPx', () => {
    const t = new ComposerCollapseTracker(enabledConfig({ collapseThresholdPx: 100, awayFromBottomPx: 240, nearBottomPx: 80 }))
    expect(t.sample(-120, 400)).toBe('collapsed')
    expect(t.sample(150, 250)).toBe('collapsed')
    expect(t.sample(180, 70)).toBe('expanded')
    expect(t.progress()).toBe(0)
  })

  it('expand() restores the composer and clears progress', () => {
    const t = new ComposerCollapseTracker(enabledConfig({ collapseThresholdPx: 100, awayFromBottomPx: 240, nearBottomPx: 80 }))
    t.sample(-120, 400)
    t.expand()
    expect(t.stateValue).toBe('expanded')
    expect(t.progress()).toBe(0)
  })

  it('ignores everything when disabled and reports the switch', () => {
    const t = new ComposerCollapseTracker(COMPOSER_COLLAPSE_DEFAULTS)
    expect(t.enabled).toBe(false)
    expect(t.sample(-200, 400)).toBe('expanded')
    expect(t.sample(-500, 900)).toBe('expanded')
    t.setEnabled(true)
    expect(t.enabled).toBe(true)
    expect(t.sample(-200, 400)).toBe('collapsed')
    t.setEnabled(false)
    expect(t.stateValue).toBe('expanded')
  })

  it('builds a config from the persisted switch', () => {
    expect(composerCollapseConfigFrom(true).enabled).toBe(true)
    expect(composerCollapseConfigFrom(false).collapseThresholdPx).toBe(COMPOSER_COLLAPSE_DEFAULTS.collapseThresholdPx)
  })
})

describe('composer collapse opt-in persistence', () => {
  it('defaults to off when nothing is stored', () => {
    expect(readComposerCollapseEnabled(memStorage())).toBe(false)
  })

  it('reads a stored true value and rejects other values', () => {
    expect(readComposerCollapseEnabled(memStorage({ [COMPOSER_COLLAPSE_STORAGE_KEY]: 'true' }))).toBe(true)
    expect(readComposerCollapseEnabled(memStorage({ [COMPOSER_COLLAPSE_STORAGE_KEY]: 'yes' }))).toBe(false)
  })

  it('keeps the safe default when storage is missing or throws', () => {
    const throwing = { getItem: () => { throw new Error('blocked') } }
    expect(readComposerCollapseEnabled(throwing)).toBe(false)
    expect(readComposerCollapseEnabled(null)).toBe(false)
    // Resolved inside the try: a blocked localStorage getter is the same failure.
    expect(readComposerCollapseEnabled()).toBe(false)
  })

  it('persists the value and announces it on this page', () => {
    const storage = memStorage()
    installBrowserGlobals(storage)
    const seen: boolean[] = []
    const off = subscribeComposerCollapseEnabled(enabled => { seen.push(enabled) })
    writeComposerCollapseEnabled(true, storage)
    expect(storage.getItem(COMPOSER_COLLAPSE_STORAGE_KEY)).toBe('true')
    expect(seen).toEqual([true])
    off()
  })

  it('keeps the row and the layout in agreement when storage refuses writes', () => {
    // A blocked storage write still announces the flip through the event, so the
    // in-page read has to report it too; otherwise the row snaps back to off while
    // the layout obeys the event.
    const blocked = memStorage()
    blocked.setItem = () => { throw new Error('blocked') }
    installBrowserGlobals(blocked)
    expect(readComposerCollapseEnabled()).toBe(false)
    const seen: boolean[] = []
    const off = subscribeComposerCollapseEnabled(enabled => { seen.push(enabled) })
    writeComposerCollapseEnabled(true)
    expect(seen).toEqual([true])
    expect(readComposerCollapseEnabled()).toBe(true)
    writeComposerCollapseEnabled(false)
    expect(readComposerCollapseEnabled()).toBe(false)
    off()
  })

  it('reacts to a storage event carrying this key only', () => {
    const storage = memStorage({ [COMPOSER_COLLAPSE_STORAGE_KEY]: 'true' })
    const { FakeStorageEvent } = installBrowserGlobals(storage)
    const seen: boolean[] = []
    const off = subscribeComposerCollapseEnabled(enabled => { seen.push(enabled) })
    globalThis.dispatchEvent(new FakeStorageEvent('storage', { key: 'other-key' }))
    globalThis.dispatchEvent(new FakeStorageEvent('storage', { key: COMPOSER_COLLAPSE_STORAGE_KEY }))
    expect(seen).toEqual([true])
    off()
  })

  it('shares the switch across two bundle instances', async () => {
    // tsdown emits client.js and mobile-layout.js as independent CJS modules that
    // each inline this file, so neither side may rely on a module singleton: the
    // row would flip its own copy and the layout would keep the boot-time value.
    // Two fresh module registries stand in for those two bundles.
    const storage = memStorage()
    installBrowserGlobals(storage)
    vi.resetModules()
    const clientBundle = await import('../src/composer-collapse.js')
    vi.resetModules()
    const layoutBundle = await import('../src/composer-collapse.js')
    const seen: boolean[] = []
    const off = layoutBundle.subscribeComposerCollapseEnabled(enabled => { seen.push(enabled) })
    clientBundle.writeComposerCollapseEnabled(true)
    expect(layoutBundle.readComposerCollapseEnabled()).toBe(true)
    expect(seen).toEqual([true])
    off()
  })
})

describe('ComposerCollapseSettings row', () => {
  // A mounted-row test would need jsdom and a second React tree; what actually
  // regressed in review was the control the row renders and the fact that no
  // style rule matched it, so assert those against the real sources.
  const row = readFileSync(new URL('../src/composer-collapse-settings.ts', import.meta.url), 'utf8')

  it('renders the shared switch row instead of a bare checkbox', () => {
    expect(row).toContain("className: 'dsh-mobile-settings_row'")
    expect(row).toContain("className: 'dsh-mobile-settings_switchInput'")
    expect(row).toContain("role: 'switch'")
    expect(row).toContain("'aria-checked'")
    expect(row).toContain("className: 'dsh-mobile-settings_selector'")
  })

  it('has a style rule for the control class it uses', () => {
    // Without this the browser renders the native checkbox next to the On/Off pill.
    expect(NATIVE_MOBILE_STYLES).toContain('.dsh-mobile-settings_switchInput {')
    expect(NATIVE_MOBILE_STYLES).toContain(':has(.dsh-mobile-settings_switchInput:focus-visible)');
  })

  it('persists only through the shared store', () => {
    expect(row).toContain('readComposerCollapseEnabled')
    expect(row).toContain('writeComposerCollapseEnabled')
    expect(row).toContain('subscribeComposerCollapseEnabled')
  })

  it('keeps every locale populated', () => {
    for (const locale of ['it', 'en', 'zh', 'ja', 'ko', 'es', 'fr', 'de'] as const) {
      expect(COMPOSER_COLLAPSE_COPY[locale].title.length).toBeGreaterThan(0)
      expect(COMPOSER_COLLAPSE_COPY[locale].desc.length).toBeGreaterThan(0)
      expect(COMPOSER_COLLAPSE_COPY[locale].on).not.toBe(COMPOSER_COLLAPSE_COPY[locale].off)
    }
  })
})

describe('layout integration contract', () => {
  // Pins the defects a review found (document scroll sampling, a switch only one
  // bundle could see, a control injected into a React-managed card) plus the
  // affordances the feature depends on. The DOM wiring lives in
  // src/composer-collapse.ts so the browser fixture can drive it; these assertions
  // keep both files honest about which container, guard and label they use.
  const layout = readFileSync(new URL('../src/mobile-layout.ts', import.meta.url), 'utf8')
  const wiring = readFileSync(new URL('../src/composer-collapse.ts', import.meta.url), 'utf8')

  it('samples the conversation scroller instead of the document', () => {
    expect(wiring).toContain("querySelector(CONVERSATION_SCROLL_SELECTOR)")
    expect(wiring).toContain("'[data-conversation-scroll]'")
    expect(wiring).not.toMatch(/window\.scrollY/)
    expect(wiring).not.toMatch(/document\.documentElement\.scrollTop/)
  })

  it('only reacts to scroll events from that container', () => {
    expect(wiring).toContain('CONVERSATION_SCROLL_SELECTOR.slice(1, -1)')
  })

  it('reads the switch through the shared persisted store', () => {
    expect(layout).toContain('subscribeComposerCollapseEnabled')
    expect(layout).toContain('readComposerCollapseEnabled')
  })

  it('installs the wiring instead of duplicating it in the layout', () => {
    expect(layout).toContain('installComposerReadingMode({')
    expect(layout).toContain('isRunning: () => runningRef.current')

  })

  it('never injects a control into the React-managed composer card', () => {
    expect(wiring).not.toContain('dshMobileComposerRestore')
    expect(wiring).not.toContain('appendChild')
    expect(wiring).toContain('--dshm-composer-restore-label')
    expect(layout).toContain('--dshm-composer-restore-label')
    expect(layout).toContain('data-dsh-mobile-composer-collapsed')
  })

  it('never collapses while a draft, a submission, or a running reply is present', () => {
    // Every non-plain phase blocks, so a release that adds a phase name (the
    // union has read as plain|adjudicating|claimed|submitting and, elsewhere,
    // sending) cannot fall through to 'not busy'.
    expect(wiring).toContain("if (phase !== '' && phase !== 'plain') return true")
    // The scroll sample checks the same busy() the mutation guard does, so a
    // draft typed before the scroll cannot be hidden by it.
    expect(wiring).toMatch(/const sample = \(\): void => \{[\s\S]*?if \(busy\(\)\)/)
    // A streaming reply returns the composer phase to plain, so the Session
    // summary flag is the only truthful signal. Both halves are pinned: the
    // layout reads it through the tested selector, and the selector reads the
    // upstream SessionSummary field.
    expect(layout).toContain('props.useSessions(selectActiveSessionRunning)')
    expect(wiring).toContain('state.byId[id]?.running === true')
    expect(wiring).toContain('[data-slot="conversation.input.attachments"] [role="group"] > *')
    expect(layout).not.toMatch(/\[data-composer-card\]\{display:none/)
  })

  it('expands only when focus enters the composer card, not a dock pill outside it', () => {
    const storage = memStorage({ [COMPOSER_COLLAPSE_STORAGE_KEY]: 'true' })
    installBrowserGlobals(storage)
    const docBus = new EventTarget()
    const attrs = new Map<string, string>()
    const styles = new Map<string, string>()
    class FakeEl {
      constructor(readonly inCard: boolean) {}
      closest(selector: string) { return selector === '[data-composer-card]' && this.inCard ? this : null }
    }
    const scroller = {
      scrollTop: 800,
      scrollHeight: 1600,
      clientHeight: 600,
      hasAttribute: (name: string) => name === 'data-conversation-scroll',
    }
    const card = {
      querySelector: () => null,
      contains: () => false,
    }
    const doc = {
      documentElement: {
        setAttribute: (k: string, v: string) => { attrs.set(k, v) },
        getAttribute: (k: string) => attrs.get(k) ?? null,
        style: {
          setProperty: (k: string, v: string) => { styles.set(k, v) },
          removeProperty: (k: string) => { styles.delete(k) },
        },
      },
      activeElement: null,
      defaultView: {
        HTMLElement: Object,
        Element: FakeEl,
        MutationObserver: class { observe() {} disconnect() {} },
        requestAnimationFrame: (cb: () => void) => { cb(); return 1 },
        cancelAnimationFrame: () => {},
      },
      querySelector: (sel: string) => sel === '[data-conversation-scroll]' ? scroller : sel === '[data-composer-card]' ? card : null,
      querySelectorAll: () => [],
      addEventListener: docBus.addEventListener.bind(docBus),
      removeEventListener: docBus.removeEventListener.bind(docBus),
    } as unknown as Document
    const handle = installComposerReadingMode({ restoreLabel: 'Show composer', isRunning: () => false, doc })
    scroller.scrollTop = 500
    const scrollEvent = new Event('scroll')
    Object.defineProperty(scrollEvent, 'target', { value: scroller })
    docBus.dispatchEvent(scrollEvent)
    expect(attrs.get('data-dsh-mobile-composer-collapsed')).toBe('true')

    const dockFocus = new Event('focusin')
    Object.defineProperty(dockFocus, 'target', { value: new FakeEl(false) })
    docBus.dispatchEvent(dockFocus)
    expect(attrs.get('data-dsh-mobile-composer-collapsed')).toBe('true')

    const cardFocus = new Event('focusin')
    Object.defineProperty(cardFocus, 'target', { value: new FakeEl(true) })
    docBus.dispatchEvent(cardFocus)
    expect(attrs.get('data-dsh-mobile-composer-collapsed')).toBe('false')
    handle.dispose()
  })

  it('resets lastTop when the scroll container element is replaced', () => {
    const storage = memStorage({ [COMPOSER_COLLAPSE_STORAGE_KEY]: 'true' })
    installBrowserGlobals(storage)
    const docBus = new EventTarget()
    const attrs = new Map<string, string>()
    const styles = new Map<string, string>()
    class FakeEl { closest() { return null } }
    const portA = { scrollTop: 3000, scrollHeight: 4000, clientHeight: 600, hasAttribute: (n: string) => n === 'data-conversation-scroll' }
    const portB = { scrollTop: 200, scrollHeight: 1600, clientHeight: 600, hasAttribute: (n: string) => n === 'data-conversation-scroll' }
    let activePort = portA
    const doc = {
      documentElement: {
        setAttribute: (k: string, v: string) => { attrs.set(k, v) },
        getAttribute: (k: string) => attrs.get(k) ?? null,
        style: { setProperty: (k: string, v: string) => { styles.set(k, v) }, removeProperty: (k: string) => { styles.delete(k) } },
      },
      activeElement: null,
      defaultView: {
        HTMLElement: Object,
        Element: FakeEl,
        MutationObserver: class { observe() {} disconnect() {} },
        requestAnimationFrame: (cb: () => void) => { cb(); return 1 },
        cancelAnimationFrame: () => {},
      },
      querySelector: (sel: string) => sel === '[data-conversation-scroll]' ? activePort : null,
      querySelectorAll: () => [],
      addEventListener: docBus.addEventListener.bind(docBus),
      removeEventListener: docBus.removeEventListener.bind(docBus),
    } as unknown as Document
    const handle = installComposerReadingMode({ restoreLabel: 'Show composer', isRunning: () => false, doc })
    activePort = portB
    const swapEvent = new Event('scroll')
    Object.defineProperty(swapEvent, 'target', { value: portB })
    docBus.dispatchEvent(swapEvent)
    expect(attrs.get('data-dsh-mobile-composer-collapsed')).toBeUndefined()
    handle.dispose()
  })

  it('guards attachment and card focus even if the editor selector does not match', () => {
    const storage = memStorage({ [COMPOSER_COLLAPSE_STORAGE_KEY]: 'true' })
    installBrowserGlobals(storage)
    const docBus = new EventTarget()
    const attrs = new Map<string, string>()
    const styles = new Map<string, string>()
    class FakeEl { closest() { return null } }
    const scroller = { scrollTop: 800, scrollHeight: 1600, clientHeight: 600, hasAttribute: (n: string) => n === 'data-conversation-scroll' }
    const card = {
      querySelector: (sel: string) => sel.includes('attachments') ? {} : null,
      contains: () => false,
    }
    const doc = {
      documentElement: {
        setAttribute: (k: string, v: string) => { attrs.set(k, v) },
        getAttribute: (k: string) => attrs.get(k) ?? null,
        style: { setProperty: (k: string, v: string) => { styles.set(k, v) }, removeProperty: (k: string) => { styles.delete(k) } },
      },
      activeElement: null,
      defaultView: {
        HTMLElement: Object,
        Element: FakeEl,
        MutationObserver: class { observe() {} disconnect() {} },
        requestAnimationFrame: (cb: () => void) => { cb(); return 1 },
        cancelAnimationFrame: () => {},
      },
      querySelector: (sel: string) => sel === '[data-conversation-scroll]' ? scroller : sel === '[data-composer-card]' ? card : null,
      querySelectorAll: () => [],
      addEventListener: docBus.addEventListener.bind(docBus),
      removeEventListener: docBus.removeEventListener.bind(docBus),
    } as unknown as Document
    const handle = installComposerReadingMode({ restoreLabel: 'Show composer', isRunning: () => false, doc })
    scroller.scrollTop = 500
    const scrollEvent = new Event('scroll')
    Object.defineProperty(scrollEvent, 'target', { value: scroller })
    docBus.dispatchEvent(scrollEvent)
    expect(attrs.get('data-dsh-mobile-composer-collapsed')).toBeUndefined()
    handle.dispose()
  })

  it('keeps the visualViewport guard on the layout source', () => {
    expect(layout).not.toContain('visualViewport')
    // The keyboard helper still lives on the shared module; the guard only
    // constrains wide-band detection, which must stay on window.innerWidth.
    expect(wiring).toContain('visualViewport')
  })
})

describe('selectActiveSessionRunning', () => {
  // The streaming guard is the one promise the composer phase cannot carry: DSH
  // returns data-phase to plain as soon as the submission is accepted, so the
  // Session summary flag owns the whole streaming window. Unit-tested here so a
  // field rename or a lane difference fails a test instead of silently disabling
  // the guard (the browser fixture cannot drive useSessions).
  it('is true while the active session is running', () => {
    expect(selectActiveSessionRunning({ current: 'a', byId: { a: { running: true } } })).toBe(true)
  })

  it('is false when running is absent or not true', () => {
    expect(selectActiveSessionRunning({ current: 'a', byId: { a: {} } })).toBe(false)
    expect(selectActiveSessionRunning({ current: 'a', byId: { a: { running: false } } })).toBe(false)
    expect(selectActiveSessionRunning({ current: 'a', byId: { a: undefined } })).toBe(false)
  })

  it('is false without an active session, and ignores other sessions running', () => {
    expect(selectActiveSessionRunning({ byId: {} })).toBe(false)
    expect(selectActiveSessionRunning({ byId: { a: { running: true } } })).toBe(false)
    expect(selectActiveSessionRunning({ current: 'b', byId: { a: { running: true }, b: {} } })).toBe(false)
  })

  // DSH dropped the `current` field in 0.1.6-alpha.2 and reports the main view as a
  // per-Session reference count instead, so a reader that still asks for `current` sees
  // no Session on every supported release and the streaming guard never fires.
  it('reads the main-view owner when the catalog projects retention', () => {
    expect(selectActiveSessionRunning({
      byId: { a: { running: true, retainedBy: { mainView: 1 } } },
    })).toBe(true)
    expect(selectActiveSessionRunning({
      byId: { a: { running: false, retainedBy: { mainView: 1 } } },
    })).toBe(false)
    // A Session that is running but does not own the main view is not the active one.
    expect(selectActiveSessionRunning({
      byId: {
        a: { running: true, retainedBy: { mainView: 1 } },
        b: { running: true, retainedBy: { recentViews: 1 } },
      },
    })).toBe(true)
    expect(selectActiveSessionRunning({
      byId: { a: { running: true, retainedBy: { recentViews: 1 } } },
    })).toBe(false)
  })

  it('omits the streaming guard while two Sessions hold the main view', () => {
    expect(selectActiveSessionRunning({
      byId: {
        a: { running: true, retainedBy: { mainView: 1 } },
        b: { running: true, retainedBy: { mainView: 1 } },
      },
    })).toBe(false)
  })
})
