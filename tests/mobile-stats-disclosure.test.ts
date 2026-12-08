import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MOBILE_STATS_CHANGE_EVENT,
  MOBILE_STATS_COLLAPSED_ATTRIBUTE,
  MOBILE_STATS_COPY,
  MOBILE_STATS_DISCLOSURE_STYLES,
  MOBILE_STATS_STORAGE_KEY,
  installMobileStatsDisclosure,
  readMobileStatsCollapsed,
  readMobileStatsRenderedCollapsed,
  subscribeMobileStatsCollapsed,
  writeMobileStatsCollapsed,
} from '../src/mobile-stats-disclosure.js'

let stored: Map<string, string>
let bus: EventTarget
const disposers: Array<() => void> = []

class FakeMutationObserver {
  static instances: FakeMutationObserver[] = []
  readonly callback: MutationCallback
  disconnected = false
  observed: Node | undefined

  constructor(callback: MutationCallback) {
    this.callback = callback
    FakeMutationObserver.instances.push(this)
  }

  observe(target: Node): void { this.observed = target }
  disconnect(): void { this.disconnected = true }
  takeRecords(): MutationRecord[] { return [] }
  trigger(): void { this.callback([], this as unknown as MutationObserver) }
}

beforeEach(() => {
  stored = new Map()
  bus = new EventTarget()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value) },
  })
  vi.stubGlobal('addEventListener', bus.addEventListener.bind(bus))
  vi.stubGlobal('removeEventListener', bus.removeEventListener.bind(bus))
  vi.stubGlobal('dispatchEvent', bus.dispatchEvent.bind(bus))
  FakeMutationObserver.instances = []
  writeMobileStatsCollapsed(false)
  stored.clear()
})

afterEach(() => {
  disposers.splice(0).forEach(dispose => { dispose() })
  vi.unstubAllGlobals()
})

type SurfaceOptions = {
  owner?: string
  autoClose?: boolean
  onClick?: () => void
}

/** Build a small DOM-like surface with the ownership and portal state the effect observes. */
let surfaceOrdinal = 0
function fakeSurface({ owner, autoClose = true, onClick }: SurfaceOptions = {}) {
  // The real DialogPill pairs `anchor-name` on the trigger with `position-anchor` on the panel, and
  // that pair is what narrows `panels` to the one dialog this trigger owns.
  const anchorName = `--fake-surface-${String(surfaceOrdinal += 1)}`
  const anchorHost = { style: { getPropertyValue: (name: string) => name === 'anchor-name' ? anchorName : '' } }
  let expanded = true
  let triggerConnected = true
  let panelConnected = true
  const ownerElement = owner === undefined ? null : {
    getAttribute: (name: string) => name === 'data-plugin' ? owner : null,
  }
  const close = (): void => {
    expanded = false
    panelConnected = false
  }
  const updateExpanded = (value: boolean): void => { expanded = value }
  const removePanel = (): void => { panelConnected = false }
  const click = vi.fn(() => {
    onClick?.()
    if (autoClose) close()
  })
  const trigger = {
    click,
    get isConnected() { return triggerConnected },
    getAttribute: (name: string) => name === 'aria-expanded' ? String(expanded) : null,
    closest: (selector: string) => selector === '[data-plugin]' ? ownerElement
      : selector === '[style*="anchor-name"]' ? anchorHost : null,
  }
  const panel = {
    get isConnected() { return panelConnected },
    style: { getPropertyValue: (name: string) => name === 'position-anchor' ? anchorName : '' },
    getAttribute: (_name: string) => null,
  }
  return { click, trigger, panel, close, updateExpanded, removePanel, disconnectTrigger: () => { triggerConnected = false } }
}

/** One fake dock exposing the two native surfaces and optional same-shaped foreign entries. */
function fakeDock({ statistics = [], context, foreign = [], anchors = [] }: {
  statistics?: ReturnType<typeof fakeSurface>[]
  context?: ReturnType<typeof fakeSurface>
  foreign?: ReturnType<typeof fakeSurface>[]
  anchors?: Array<{ click: () => void }>
}) {
  return {
    dock: {
      querySelectorAll: (selector: string) => selector.includes('data-composer-stat')
        ? [...statistics, ...foreign].map(surface => surface.trigger).filter(trigger => trigger.getAttribute('aria-expanded') === 'true')
        : [],
      querySelector: (selector: string) => selector.includes('_trigger') && context?.trigger.getAttribute('aria-expanded') === 'true' ? context.trigger : null,
    },
    foreign: foreign.map(surface => surface.click),
    anchors,
    dialogs: [...statistics, ...foreign, ...context === undefined ? [] : [context]].map(surface => surface.panel),
  }
}

function storageEvent(key: string | null): void {
  bus.dispatchEvent(Object.assign(new Event('storage'), { key }))
}

function fakePage(dock: ReturnType<typeof fakeDock>['dock'], {
  dialogs = [] as unknown[],
  narrow = true,
  observer = true,
}: { dialogs?: unknown[]; narrow?: boolean; observer?: boolean } = {}) {
  const attributes = new Map<string, string>()
  let onResize: (() => void) | undefined
  let matches = narrow
  const root = {
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute: (name: string, value: string) => { attributes.set(name, value) },
    removeAttribute: (name: string) => { attributes.delete(name) },
  }
  const page = {
    documentElement: root,
    body: {} as Node,
    defaultView: {
      ...(observer ? { MutationObserver: FakeMutationObserver } : {}),
      matchMedia: () => ({
        get matches() { return matches },
        addEventListener: (_type: string, listener: () => void) => { onResize = listener },
        removeEventListener: () => { onResize = undefined },
      }),
    },
    querySelectorAll: (selector: string) => selector === '[role="dialog"]'
      ? dialogs
      : selector.includes('aria-describedby') ? []
        : selector.includes('data-composer-dock') ? [dock] : [],
    querySelector: () => null,
    activeElement: null,
    resize: () => onResize?.(),
    setNarrow: (value: boolean) => { matches = value },
    root,
  }
  return page as unknown as Document & { resize: () => void; setNarrow: (value: boolean) => void; root: typeof root }
}

describe('dedicated Mobile statistics visibility preference', () => {
  it('defaults to visible and ignores invalid saved values', () => {
    expect(readMobileStatsCollapsed()).toBe(false)
    stored.set(MOBILE_STATS_STORAGE_KEY, 'yes')
    expect(readMobileStatsCollapsed()).toBe(false)
    stored.set(MOBILE_STATS_STORAGE_KEY, 'true')
    expect(readMobileStatsCollapsed()).toBe(true)
  })

  it('persists either choice and notifies the current page', () => {
    const seen: boolean[] = []
    const events: string[] = []
    bus.addEventListener(MOBILE_STATS_CHANGE_EVENT, event => { events.push(event.type) })
    disposers.push(subscribeMobileStatsCollapsed(() => { seen.push(readMobileStatsCollapsed()) }))
    writeMobileStatsCollapsed(true)
    expect(stored.get(MOBILE_STATS_STORAGE_KEY)).toBe('true')
    writeMobileStatsCollapsed(false)
    expect(stored.get(MOBILE_STATS_STORAGE_KEY)).toBe('false')
    expect(seen).toEqual([true, false])
    expect(events).toEqual([MOBILE_STATS_CHANGE_EVENT, MOBILE_STATS_CHANGE_EVENT])
  })

  it('keeps the last page choice when storage writes fail', () => {
    stored.set(MOBILE_STATS_STORAGE_KEY, 'false')
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: () => { throw new Error('storage denied') },
    })
    writeMobileStatsCollapsed(true)
    expect(readMobileStatsCollapsed()).toBe(true)
    expect(stored.get(MOBILE_STATS_STORAGE_KEY)).toBe('false')
    writeMobileStatsCollapsed(false)
    expect(readMobileStatsCollapsed()).toBe(false)
  })

  it('keeps the last page choice when reads fail after writes', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('storage reads denied') },
      setItem: () => { /* A host may allow writes while refusing reads. */ },
    })
    writeMobileStatsCollapsed(true)
    expect(readMobileStatsCollapsed()).toBe(true)
    writeMobileStatsCollapsed(false)
    expect(readMobileStatsCollapsed()).toBe(false)
  })

  it('uses the visible default when storage is unavailable or unreadable', () => {
    expect(readMobileStatsCollapsed(null)).toBe(false)
    expect(readMobileStatsCollapsed({ getItem: () => { throw new Error('unavailable') } })).toBe(false)
  })

  it('synchronizes relevant storage changes and storage clearing', () => {
    const seen: boolean[] = []
    disposers.push(subscribeMobileStatsCollapsed(() => { seen.push(readMobileStatsCollapsed()) }))
    stored.set(MOBILE_STATS_STORAGE_KEY, 'true')
    storageEvent('another-preference')
    expect(seen).toEqual([])
    storageEvent(MOBILE_STATS_STORAGE_KEY)
    stored.clear()
    storageEvent(null)
    expect(seen).toEqual([true, false])
  })

  it('owns the global page marker for the full client lifecycle', () => {
    const attributes = new Map<string, string>([[MOBILE_STATS_COLLAPSED_ATTRIBUTE, 'existing']])
    const page = { documentElement: {
      getAttribute: (name: string) => attributes.get(name) ?? null,
      setAttribute: (name: string, value: string) => { attributes.set(name, value) },
      removeAttribute: (name: string) => { attributes.delete(name) },
    } } as unknown as Document
    stored.set(MOBILE_STATS_STORAGE_KEY, 'true')
    const dispose = installMobileStatsDisclosure(page)
    expect(attributes.get(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('true')
    writeMobileStatsCollapsed(false)
    expect(attributes.get(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('false')
    dispose()
    expect(attributes.get(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('existing')
    writeMobileStatsCollapsed(true)
    expect(attributes.get(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('existing')
  })

  it('closes expanded dock dialogs before a synchronized hide marker is applied', () => {
    const order: string[] = []
    const attributes = new Map<string, string>()
    const { dock } = fakeDock({
      statistics: [fakeSurface({ owner: '@deepseek-ai/dsh-client-ui-chat', onClick: () => { order.push('close-statistics') } })],
      context: fakeSurface({ owner: '@deepseek-ai/dsh-client-ui-conversation', onClick: () => { order.push('close-context') } }),
    })
    const page = {
      documentElement: {
        getAttribute: (name: string) => attributes.get(name) ?? null,
        setAttribute: (name: string, value: string) => { attributes.set(name, value); order.push(`marker:${value}`) },
        removeAttribute: (name: string) => { attributes.delete(name) },
      },
      defaultView: { matchMedia: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }) },
      body: {},
      querySelectorAll: (selector: string) => selector === '[role="dialog"]'
        ? []
        : selector.includes('aria-describedby') ? []
          : selector.includes('data-composer-dock') ? [dock] : [],
    } as unknown as Document
    const dispose = installMobileStatsDisclosure(page)
    order.length = 0
    writeMobileStatsCollapsed(true)
    expect(order).toEqual(['close-statistics', 'close-context', 'marker:true'])
    dispose()
  })

  it('closes an expanded dialog when a saved collapsed dock enters the mobile breakpoint', () => {
    const actions: string[] = []
    let narrow = false
    let onChange: (() => void) | undefined
    const { dock } = fakeDock({
      statistics: [fakeSurface({ owner: '@deepseek-ai/dsh-client-ui-chat', onClick: () => { actions.push('close-statistics') } })],
      context: fakeSurface({ owner: '@deepseek-ai/dsh-client-ui-conversation', onClick: () => { actions.push('close-context') } }),
    })
    const attributes = new Map<string, string>()
    stored.set(MOBILE_STATS_STORAGE_KEY, 'true')
    const page = {
      documentElement: {
        getAttribute: (name: string) => attributes.get(name) ?? null,
        setAttribute: (name: string, value: string) => { attributes.set(name, value); actions.push(`marker:${value}`) },
        removeAttribute: (name: string) => { attributes.delete(name) },
      },
      defaultView: { matchMedia: () => ({
        get matches() { return narrow },
        addEventListener: (_type: string, listener: () => void) => { onChange = listener },
        removeEventListener: () => { onChange = undefined },
      }) },
      body: {},
      querySelectorAll: (selector: string) => selector === '[role="dialog"]'
        ? []
        : selector.includes('aria-describedby') ? []
          : selector.includes('data-composer-dock') ? [dock] : [],
    } as unknown as Document
    const dispose = installMobileStatsDisclosure(page)
    expect(actions).toEqual(['marker:true'])
    narrow = true
    onChange?.()
    expect(actions).toEqual(['marker:true', 'marker:false', 'close-statistics', 'close-context', 'marker:true'])
    dispose()
    expect(onChange).toBeUndefined()
  })

  it('leaves a third-party dock entry open instead of invoking its trigger', () => {
    const foreignSurface = fakeSurface({ owner: 'foreign-supplier' })
    const foreignClick = foreignSurface.click
    const { dock, foreign } = fakeDock({ foreign: [foreignSurface] })
    const attributes = new Map<string, string>()
    const page = {
      documentElement: {
        getAttribute: (name: string) => attributes.get(name) ?? null,
        setAttribute: (name: string, value: string) => { attributes.set(name, value) },
        removeAttribute: (name: string) => { attributes.delete(name) },
      },
      defaultView: { matchMedia: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }) },
      body: {},
      querySelectorAll: (selector: string) => selector === '[role="dialog"]'
        ? []
        : selector.includes('aria-describedby') ? []
          : selector.includes('data-composer-dock') ? [dock] : [],
    } as unknown as Document
    const dispose = installMobileStatsDisclosure(page)
    writeMobileStatsCollapsed(true)
    expect(foreign).toHaveLength(1)
    expect(foreignClick).not.toHaveBeenCalled()
    dispose()
  })

  it('clicks only a static statistics anchor whose linked portal Tooltip is pinned', () => {
    const hoverClick = vi.fn()
    let pinnedConnected = true
    let hoverConnected = true
    const owner = { getAttribute: (name: string) => name === 'data-plugin' ? '@deepseek-ai/dsh-client-ui-chat' : null }
    const anchor = (id: string, click: () => void, connected: () => boolean) => ({
      get isConnected() { return connected() },
      getAttribute: (name: string) => name === 'aria-describedby' ? id : null,
      closest: (selector: string) => selector === '[data-plugin]' ? owner : null,
      click,
    })
    const pinnedAnchor = anchor('pinned', vi.fn(() => { pinnedConnected = false }), () => pinnedConnected)
    const pinnedClick = pinnedAnchor.click
    const hoverAnchor = anchor('hover', hoverClick, () => hoverConnected)
    const attributes = new Map<string, string>()
    const page = {
      documentElement: {
        getAttribute: (name: string) => attributes.get(name) ?? null,
        setAttribute: (name: string, value: string) => { attributes.set(name, value) },
        removeAttribute: (name: string) => { attributes.delete(name) },
      },
      defaultView: { matchMedia: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }) },
      body: {},
      querySelectorAll: (selector: string) => selector.includes('aria-describedby') ? [pinnedAnchor, hoverAnchor] : [],
      getElementById: (id: string) => ({
        get isConnected() { return id === 'pinned' ? pinnedConnected : hoverConnected },
        getAttribute: (name: string) => name === 'role' ? 'tooltip' : name === 'data-portal' ? 'true' : id === 'pinned' ? 'true' : null,
      }),
    } as unknown as Document
    const dispose = installMobileStatsDisclosure(page)
    writeMobileStatsCollapsed(true)
    expect(pinnedClick).toHaveBeenCalledOnce()
    expect(hoverClick).not.toHaveBeenCalled()
    dispose()
  })

  it('waits for a native close commit and only marks collapsed after the portal is removed', () => {
    stored.set(MOBILE_STATS_STORAGE_KEY, 'true')
    const surface = fakeSurface({ owner: '@deepseek-ai/dsh-client-ui-chat', autoClose: false })
    const { dock } = fakeDock({ statistics: [surface] })
    const page = fakePage(dock, { dialogs: [surface.panel] })
    const dispose = installMobileStatsDisclosure(page)
    const firstObserver = FakeMutationObserver.instances.at(-1)

    expect(surface.click).toHaveBeenCalledOnce()
    expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('false')
    expect(firstObserver?.observed).toBe(page.body)

    // A repeated hide is a permitted retry, not a no-op because storage is already true.
    writeMobileStatsCollapsed(true)
    const retryObserver = FakeMutationObserver.instances.at(-1)
    expect(surface.click).toHaveBeenCalledTimes(2)
    expect(firstObserver?.disconnected).toBe(true)
    expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('false')

    // Closing ARIA alone is not enough while the captured portal remains connected.
    surface.updateExpanded(false)
    retryObserver?.trigger()
    expect(surface.trigger.isConnected).toBe(true)
    expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('false')

    // A retry in this intermediate state must retain the waiting portal without clicking again.
    writeMobileStatsCollapsed(true)
    const pendingPortalObserver = FakeMutationObserver.instances.at(-1)
    expect(retryObserver?.disconnected).toBe(true)
    expect(surface.click).toHaveBeenCalledTimes(2)
    expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('false')

    // The later portal-removal mutation is the point at which hiding can complete.
    surface.removePanel()
    pendingPortalObserver?.trigger()
    expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('true')
    expect(pendingPortalObserver?.disconnected).toBe(true)
    dispose()
  })

  it('keeps the dock visible when the portal disappears before its trigger closes', () => {
    stored.set(MOBILE_STATS_STORAGE_KEY, 'true')
    const surface = fakeSurface({ owner: '@deepseek-ai/dsh-client-ui-chat', autoClose: false })
    const { dock } = fakeDock({ statistics: [surface] })
    const page = fakePage(dock, { dialogs: [surface.panel] })
    const dispose = installMobileStatsDisclosure(page)
    const observer = FakeMutationObserver.instances.at(-1)

    surface.removePanel()
    observer?.trigger()
    expect(surface.trigger.getAttribute('aria-expanded')).toBe('true')
    expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('false')

    surface.updateExpanded(false)
    observer?.trigger()
    expect(surface.trigger.isConnected).toBe(true)
    expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('true')
    dispose()
  })

  it('keeps the dock visible when the native close does not commit and allows another hide retry', () => {
    stored.set(MOBILE_STATS_STORAGE_KEY, 'true')
    const surface = fakeSurface({ owner: '@deepseek-ai/dsh-client-ui-chat', autoClose: false })
    const { dock } = fakeDock({ statistics: [surface] })
    const page = fakePage(dock, { dialogs: [surface.panel] })
    const dispose = installMobileStatsDisclosure(page)
    const firstObserver = FakeMutationObserver.instances.at(-1)
    expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('false')

    firstObserver?.trigger()
    expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('false')
    writeMobileStatsCollapsed(true)
    const retryObserver = FakeMutationObserver.instances.at(-1)
    expect(surface.click).toHaveBeenCalledTimes(2)
    expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('false')
    expect(firstObserver?.disconnected).toBe(true)
    retryObserver?.trigger()
    expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('false')
    dispose()
  })

  it('closes a trigger that carries no supplier boundary, then waits for its real dialog to unmount', () => {
    // DSH tags only <style> elements with `data-plugin`, never the DOM a dialog hangs from, so a real
    // statistics trigger always looks "ownerless". Refusing to click it would leave the hide pending
    // for as long as the panel stays open, which is exactly the regression this covers.
    stored.set(MOBILE_STATS_STORAGE_KEY, 'true')
    const surface = fakeSurface({ autoClose: false })
    const { dock } = fakeDock({ statistics: [surface] })
    const page = fakePage(dock, { dialogs: [surface.panel] })
    const dispose = installMobileStatsDisclosure(page)
    const observer = FakeMutationObserver.instances.at(-1)

    expect(surface.click).toHaveBeenCalled()
    // ARIA has closed, but the portal has not unmounted, so the dock must stay visible.
    expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('false')
    surface.close()
    expect(surface.trigger.isConnected).toBe(true)
    expect(surface.trigger.getAttribute('aria-expanded')).toBe('false')
    observer?.trigger()
    expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('true')
    dispose()
  })

  it('keeps waiting when a second unknown dialog opens before the first one closes', () => {
    stored.set(MOBILE_STATS_STORAGE_KEY, 'true')
    const first = fakeSurface({ autoClose: false })
    const candidates = [first]
    const { dock, dialogs } = fakeDock({ statistics: candidates })
    const page = fakePage(dock, { dialogs })
    const dispose = installMobileStatsDisclosure(page)
    const observer = FakeMutationObserver.instances.at(-1)
    const second = fakeSurface({ autoClose: false })

    candidates.splice(0, 1, second)
    dialogs.push(second.panel)
    first.close()
    observer?.trigger()
    expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('false')
    expect(first.click).toHaveBeenCalled()
    // The second dialog was already open, so it is closed as well; the dock waits for it to unmount.
    expect(second.click).toHaveBeenCalled()

    second.close()
    observer?.trigger()
    expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('true')
    dispose()
  })

  it('still closes when the boundary carries an empty data-plugin value', () => {
    // An empty value names no foreign supplier, so it must not be read as one.
    stored.set(MOBILE_STATS_STORAGE_KEY, 'true')
    const surface = fakeSurface({ owner: '', autoClose: false })
    const { dock } = fakeDock({ statistics: [surface] })
    const page = fakePage(dock, { dialogs: [surface.panel] })
    const dispose = installMobileStatsDisclosure(page)
    const observer = FakeMutationObserver.instances.at(-1)

    expect(surface.click).toHaveBeenCalled()
    expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('false')
    surface.close()
    observer?.trigger()
    expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('true')
    dispose()
  })

  it('tracks a context ring that sets no anchor name', () => {
    // 0.2.1-rc.3 does not pair `anchor-name` with `position-anchor` on its ring, and gating the ring on
    // that pair hid the dock while its panel stayed open.
    stored.set(MOBILE_STATS_STORAGE_KEY, 'true')
    const surface = fakeSurface({ autoClose: false })
    // Nothing on this surface answers the anchor-name lookup, which is the shape under test.
    const trigger = surface.trigger as unknown as { closest: (selector: string) => unknown }
    trigger.closest = (selector: string) => selector === '[data-plugin]' ? null : null
    const { dock } = fakeDock({ context: surface })
    const page = fakePage(dock, { dialogs: [surface.panel] })
    const dispose = installMobileStatsDisclosure(page)

    // The ring is open, so the control closes it and waits rather than reporting the dock hidden.
    expect(surface.click).toHaveBeenCalled()
    expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('false')
    surface.close()
    FakeMutationObserver.instances.at(-1)?.trigger()
    expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('true')
    dispose()
  })

  it('releases the watch without hiding when the panel never closes', () => {
    vi.useFakeTimers()
    try {
      stored.set(MOBILE_STATS_STORAGE_KEY, 'true')
      const surface = fakeSurface({ autoClose: false })
      const { dock } = fakeDock({ statistics: [surface] })
      const page = fakePage(dock, { dialogs: [surface.panel] })
      const dispose = installMobileStatsDisclosure(page)
      const observer = FakeMutationObserver.instances.at(-1)
      // The close was requested and the panel is still mounted, so the dock stays visible.
      expect(surface.click).toHaveBeenCalled()
      expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('false')
      expect(observer?.disconnected).toBe(false)

      vi.advanceTimersByTime(10_000)
      // The bound releases the observation instead of completing the hide: hiding the dock while its
      // panel is still open would leave the portal anchored to a display:none element.
      expect(observer?.disconnected).toBe(true)
      expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('false')
      dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('disconnects pending observers on cancellation, resize and disposal and ignores late callbacks', () => {
    for (const cancellation of ['preference', 'resize', 'dispose'] as const) {
      stored.set(MOBILE_STATS_STORAGE_KEY, 'true')
      const surface = fakeSurface({ owner: '@deepseek-ai/dsh-client-ui-chat', autoClose: false })
      const { dock } = fakeDock({ statistics: [surface] })
      const page = fakePage(dock, { dialogs: [surface.panel] })
      const dispose = installMobileStatsDisclosure(page)
      const observer = FakeMutationObserver.instances.at(-1)
      let replacementObserver: FakeMutationObserver | undefined
      expect(observer?.disconnected).toBe(false)

      if (cancellation === 'preference') writeMobileStatsCollapsed(false)
      else if (cancellation === 'resize') {
        page.setNarrow(false)
        page.resize()
        expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('true')
        page.setNarrow(true)
        page.resize()
        replacementObserver = FakeMutationObserver.instances.at(-1)
        expect(replacementObserver).not.toBe(observer)
        expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('false')
        observer?.trigger()
        expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('false')
      } else dispose()

      expect(observer?.disconnected).toBe(true)
      observer?.trigger()
      if (cancellation === 'dispose') {
        expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe(null)
      } else if (cancellation === 'resize') {
        expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('false')
      } else {
        expect(page.root.getAttribute(MOBILE_STATS_COLLAPSED_ATTRIBUTE)).toBe('false')
      }
      if (cancellation !== 'dispose') {
        dispose()
        if (cancellation === 'resize') expect(replacementObserver?.disconnected).toBe(true)
      }
    }
  })

  it('uses the rendered marker for the toggle snapshot even when persisted preference differs', () => {
    stored.set(MOBILE_STATS_STORAGE_KEY, 'true')
    const documentElement = {
      getAttribute: (name: string) => name === MOBILE_STATS_COLLAPSED_ATTRIBUTE ? 'false' : null,
    }
    expect(readMobileStatsCollapsed()).toBe(true)
    expect(readMobileStatsRenderedCollapsed({ documentElement } as Document)).toBe(false)
    expect(readMobileStatsRenderedCollapsed({ documentElement: { getAttribute: () => null } } as unknown as Document)).toBe(true)
  })

  it('removes subscriptions and does not update after unsubscription', () => {
    const listener = vi.fn()
    const dispose = subscribeMobileStatsCollapsed(listener)
    writeMobileStatsCollapsed(true)
    expect(listener).toHaveBeenCalledTimes(1)
    dispose()
    writeMobileStatsCollapsed(false)
    storageEvent(MOBILE_STATS_STORAGE_KEY)
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('provides distinct action labels for all eight supported languages', () => {
    expect(Object.keys(MOBILE_STATS_COPY).sort()).toEqual(['de', 'en', 'es', 'fr', 'it', 'ja', 'ko', 'zh'])
    for (const copy of Object.values(MOBILE_STATS_COPY)) {
      expect(copy.hide.length).toBeGreaterThan(0)
      expect(copy.show.length).toBeGreaterThan(0)
      expect(copy.hide).not.toBe(copy.show)
    }
  })

  it('targets the current dock and retains a generic legacy dock hook', () => {
    expect(MOBILE_STATS_DISCLOSURE_STYLES).toContain('[data-composer-dock]')
    expect(MOBILE_STATS_DISCLOSURE_STYLES).toContain('[class*="_dock"]:has(:is([data-composer-stat],[data-composer-stats]))')
    expect(MOBILE_STATS_DISCLOSURE_STYLES).toContain('@media (max-width:768px)')
    expect(MOBILE_STATS_DISCLOSURE_STYLES).toContain('width:44px')
    expect(MOBILE_STATS_DISCLOSURE_STYLES).toContain('height:44px')
  })
})
