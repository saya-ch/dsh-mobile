import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MOBILE_STATS_CHANGE_EVENT,
  MOBILE_STATS_COLLAPSED_ATTRIBUTE,
  MOBILE_STATS_COPY,
  MOBILE_STATS_DISCLOSURE_STYLES,
  MOBILE_STATS_STORAGE_KEY,
  installMobileStatsDisclosure,
  readMobileStatsCollapsed,
  subscribeMobileStatsCollapsed,
  writeMobileStatsCollapsed,
} from '../src/mobile-stats-disclosure.js'

let stored: Map<string, string>
let bus: EventTarget
const disposers: Array<() => void> = []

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
  writeMobileStatsCollapsed(false)
  stored.clear()
})

afterEach(() => {
  disposers.splice(0).forEach(dispose => { dispose() })
  vi.unstubAllGlobals()
})

/** One fake dock exposing the two DSH-owned surfaces the disclosure may close. */
function fakeDock({ statistics = [], context, foreign = [] }: {
  statistics?: Array<{ click: () => void }>
  context?: { click: () => void }
  foreign?: Array<{ click: () => void }>
}) {
  const connected = new Set<unknown>([...statistics, ...foreign, ...context === undefined ? [] : [context]])
  const element = (node: { click: () => void }) => ({ ...node, isConnected: connected.has(node), getAttribute: () => 'true' })
  return {
    dock: {
      querySelectorAll: (selector: string) => (selector.includes('data-composer-stat') ? statistics : [...statistics, ...foreign]).map(element),
      querySelector: (selector: string) => selector.includes('_trigger') && context !== undefined ? element(context) : null,
    },
    foreign,
  }
}

function storageEvent(key: string | null): void {
  bus.dispatchEvent(Object.assign(new Event('storage'), { key }))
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
      statistics: [{ click: () => { order.push('close-statistics') } }],
      context: { click: () => { order.push('close-context') } },
    })
    const page = {
      documentElement: {
        getAttribute: (name: string) => attributes.get(name) ?? null,
        setAttribute: (name: string, value: string) => { attributes.set(name, value); order.push(`marker:${value}`) },
        removeAttribute: (name: string) => { attributes.delete(name) },
      },
      defaultView: { matchMedia: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }) },
      querySelectorAll: (selector: string) => selector.includes('aria-describedby')
        ? []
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
      statistics: [{ click: () => { actions.push('close-statistics') } }],
      context: { click: () => { actions.push('close-context') } },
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
      querySelectorAll: (selector: string) => selector.includes('aria-describedby')
        ? []
        : selector.includes('data-composer-dock') ? [dock] : [],
    } as unknown as Document
    const dispose = installMobileStatsDisclosure(page)
    expect(actions).toEqual(['marker:true'])
    narrow = true
    onChange?.()
    expect(actions).toEqual(['marker:true', 'close-statistics', 'close-context', 'marker:true'])
    dispose()
    expect(onChange).toBeUndefined()
  })

  it('leaves a third-party dock entry open instead of invoking its trigger', () => {
    const foreignClick = vi.fn()
    const { dock, foreign } = fakeDock({ foreign: [{ click: foreignClick }] })
    const attributes = new Map<string, string>()
    const page = {
      documentElement: {
        getAttribute: (name: string) => attributes.get(name) ?? null,
        setAttribute: (name: string, value: string) => { attributes.set(name, value) },
        removeAttribute: (name: string) => { attributes.delete(name) },
      },
      defaultView: { matchMedia: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }) },
      querySelectorAll: (selector: string) => selector.includes('aria-describedby')
        ? []
        : selector.includes('data-composer-dock') ? [dock] : [],
    } as unknown as Document
    const dispose = installMobileStatsDisclosure(page)
    writeMobileStatsCollapsed(true)
    expect(foreign).toHaveLength(1)
    expect(foreignClick).not.toHaveBeenCalled()
    dispose()
  })

  it('clicks only a static statistics anchor whose linked portal Tooltip is pinned', () => {
    const pinnedClick = vi.fn()
    const hoverClick = vi.fn()
    const anchor = (id: string, click: () => void) => ({ getAttribute: () => id, click })
    const attributes = new Map<string, string>()
    const page = {
      documentElement: {
        getAttribute: (name: string) => attributes.get(name) ?? null,
        setAttribute: (name: string, value: string) => { attributes.set(name, value) },
        removeAttribute: (name: string) => { attributes.delete(name) },
      },
      defaultView: { matchMedia: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }) },
      querySelectorAll: (selector: string) => selector.includes('aria-describedby') ? [anchor('pinned', pinnedClick), anchor('hover', hoverClick)] : [],
      getElementById: (id: string) => ({ getAttribute: (name: string) => name === 'role' ? 'tooltip' : name === 'data-portal' ? 'true' : id === 'pinned' ? 'true' : null }),
    } as unknown as Document
    const dispose = installMobileStatsDisclosure(page)
    writeMobileStatsCollapsed(true)
    expect(pinnedClick).toHaveBeenCalledOnce()
    expect(hoverClick).not.toHaveBeenCalled()
    dispose()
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
    expect(MOBILE_STATS_DISCLOSURE_STYLES).toContain('[class*="_dock"]:has([data-composer-stats])')
    expect(MOBILE_STATS_DISCLOSURE_STYLES).toContain('@media (max-width:768px)')
    expect(MOBILE_STATS_DISCLOSURE_STYLES).toContain('width:44px')
    expect(MOBILE_STATS_DISCLOSURE_STYLES).toContain('height:44px')
  })
})
