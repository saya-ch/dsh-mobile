import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { createElement, type ComponentType } from 'react'
// @ts-expect-error - react-dom/server ships no types here; verified at runtime
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { parseMobileBootPlan, rewriteMobileIndex, splitMobileBootBatch } from '../src/gateway.js'
import { CSRF_COOKIE, CSRF_HEADER } from '../src/http-security.js'
import {
  MOBILE_LAYOUT_MESSAGES,
  MOBILE_LAYOUT_STYLES,
  TOUCH_PRIMARY_QUERY,
  WIDE_LAYOUT_ATTRIBUTE,
  WIDE_LAYOUT_MIN_SHORTER_SIDE_PX,
  WIDE_LAYOUT_MIN_WIDTH_PX,
  apply as applyMobileLayout,
  closeDetailsFromScrim,
  isComposerActionTap,
  isComposerOwnedFocus,
  isMobileScrimOpen,
  isSessionRowNavigation,
  isSidebarRightControl,
  isWideViewportLayout,
  resolveSidebarWidth,
  SIDEBAR_MAX_WIDTH_PX,
  SIDEBAR_MIN_WIDTH_PX,
  SIDEBAR_WIDTH_STORAGE_KEY,
  resolveComposerImePolicy,
  resolveDeviceShortSide,
  resolveMobileLayoutLanguage,
  resolveMobileRightbarLayout,
} from '../src/mobile-layout.js'
import {
  notifyNativeBackConsumed,
  resetBackOpensDrawerEnabled,
  writeBackOpensDrawerEnabled,
} from '../src/back-opens-drawer.js'

// The dedicated frame is client-only. Let the static render read the real
// client snapshot for hooks that do not provide an SSR snapshot.
vi.mock('react', async importOriginal => {
  const react = await importOriginal<typeof import('react')>()
  return {
    ...react,
    useSyncExternalStore: <T>(subscribe: (listener: () => void) => () => void, getSnapshot: () => T, getServerSnapshot = getSnapshot): T =>
      react.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot),
  }
})

function index(entries: unknown[]): string {
  return `<!doctype html><html><head><script>window.__DSH_BOOT__ = ${JSON.stringify({ rev: 'stock', entries })};</script></head><body></body></html>`
}

function currentIndex(entries: unknown[]): string {
  return `<!doctype html><html><head><script>globalThis["__DSH_BOOT__"] = ${JSON.stringify({ rev: 'stock', entries })};</script></head><body></body></html>`
}

/**
 * Minimal DOM the dedicated layout touches while booting: the style element it
 * appends, the theme presenter's meta tag, and a narrow-viewport matchMedia.
 * @returns a disposer restoring every global it replaced.
 */
function stubClientGlobals(viewport = { wide: false }): () => void {
  const globals = globalThis as Record<string, unknown>
  const previous = new Map<string, unknown>()
  const define = (name: string, value: unknown): void => {
    if (!previous.has(name)) previous.set(name, globals[name])
    globals[name] = value
  }
  const style = { dataset: {}, style: {}, setAttribute() {}, remove() {} }
  const meta = { name: '', content: '', isConnected: false, append() {}, remove() {} }
  const events = new EventTarget()
  define('document', {
    documentElement: { style: { setProperty() {}, removeProperty() {} }, lang: 'en' },
    body: { style: { setProperty() {}, removeProperty() {} }, toggleAttribute() {}, removeAttribute() {}, backgroundColor: '' },
    head: { append() {} },
    createElement: (tag: string) => tag === 'meta' ? meta : style,
    querySelector: () => null,
    title: '',
  })
  define('window', {
    // A wide stub stands for a tablet: the width floor, the device short side and
    // the pointer query all follow `viewport.wide`, so a test can flip it mid-run.
    get innerWidth() { return viewport.wide ? 1024 : 390 },
    get innerHeight() { return viewport.wide ? 800 : 844 },
    get screen() { return viewport.wide ? { width: 1024, height: 800 } : { width: 390, height: 844 } },
    matchMedia: () => ({ matches: viewport.wide, addEventListener() {}, removeEventListener() {} }),
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
    setInterval: () => 0,
    clearInterval() {},
  })
  define('getComputedStyle', () => ({ backgroundColor: '' }))
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete globals[name]
      else globals[name] = value
    }
  }
}

type MarkerSessions = {
  readonly current?: string
  readonly byId: Readonly<Record<string, {
    readonly blank?: boolean
    readonly id?: string
    readonly title?: string
    readonly running?: boolean
    readonly retainedBy?: Readonly<Record<string, number>>
  }>>
}

/** Render the actual registered Mobile root without requiring a browser or DSH server. */
function renderSessionMarkers(snapshots: readonly MarkerSessions[]): (string | undefined)[] {
  return renderSessionRoot(snapshots).map(root => root.marker)
}

type RenderedSessionRoot = {
  readonly marker: string | undefined
  readonly seats: readonly string[]
  readonly select: (state: MarkerSessions) => unknown
}

/**
 * Render the registered Mobile root and report both the published marker and the slots the
 * layout requested. The details seat is requested only while a Session is active, so it shows
 * whether the layout recognized one.
 */
function renderSessionRoot(snapshots: readonly MarkerSessions[]): RenderedSessionRoot[] {
  const restore = stubClientGlobals()
  const cleanups: Array<() => void> = []
  type RootProps = {
    renderSlot: (name: string) => null
    useSessions: <T>(selector: (state: MarkerSessions) => T) => T
  }
  let Root: ComponentType<RootProps> | undefined
  try {
    applyMobileLayout({
      effect: (effect: () => void | (() => void)) => {
        const cleanup = effect()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      },
      get: () => undefined,
      on: () => () => {},
      reflect: { provide: () => () => {} },
      slots: {
        register: (options: { name: string }, component: ComponentType<RootProps>) => {
          if (options.name === 'root') Root = component
          return () => {}
        },
        entries: () => [],
        subscribe: () => () => {},
      },
      theme: { getTheme: () => ({ active: { colorScheme: 'light', tokens: {} } }) },
    } as never)
    const Layout = Root
    if (Layout === undefined) throw new Error('Mobile layout did not register its root')
    return snapshots.map(state => {
      const seats: string[] = []
      let select!: RenderedSessionRoot['select']
      const markup = renderToStaticMarkup(createElement(Layout, {
        renderSlot: (name: string) => {
          seats.push(name)
          return null
        },
        useSessions: selector => {
          select = selector
          return selector(state)
        },
      })) as string
      const main = /<main\b[^>]*>/u.exec(markup)?.[0]
      if (main === undefined) throw new Error('Mobile layout did not render its main element')
      return { marker: /\bdata-dsh-mobile-session="([^"]*)"/u.exec(main)?.[1], seats, select }
    })
  } finally {
    for (const cleanup of cleanups.reverse()) cleanup()
    restore()
  }
}

function retainedSession(id: string, retainedBy: Readonly<Record<string, number>>, blank = false) {
  return { id, retainedBy, blank, displayTitle: id, running: false, updatedAt: 0 }
}

describe('dedicated mobile layout session marker', () => {
  it('renders the exact main-view Session for each selection without a legacy current field', () => {
    expect(renderSessionMarkers([
      { byId: { a: retainedSession('a', { mainView: 1 }), b: retainedSession('b', {}) } },
      { byId: { a: retainedSession('a', { recentViews: 1 }), b: retainedSession('b', { mainView: 2 }) } },
    ])).toEqual(['a', 'b'])
  })

  it('does not fall back to legacy current when the list projects main-view ownership', () => {
    const a = retainedSession('a', { recentViews: 1 })
    expect(renderSessionMarkers([
      { current: 'a', byId: { a, b: retainedSession('b', { mainView: 1 }) } },
      { current: 'a', byId: { a, b: retainedSession('b', {}) } },
      { current: 'a', byId: { a, b: retainedSession('b', { mainView: 1 }, true) } },
    ])).toEqual(['b', undefined, undefined])
  })

  it.each([false, true])('omits the marker while distinct Sessions hold main-view references (one blank: %s)', blank => {
    expect(renderSessionMarkers([{
      byId: {
        b: retainedSession('b', { mainView: 1 }, blank),
        a: retainedSession('a', { mainView: 1 }),
      },
    }])).toEqual([undefined])
  })

  it('preserves legacy current only for a known nonblank Session', () => {
    const byId = { a: { blank: false }, b: { blank: true }, c: {} }
    expect(renderSessionMarkers([
      { current: 'a', byId }, { current: 'b', byId }, { current: 'c', byId },
      { current: 'missing', byId }, { byId },
    ])).toEqual(['a', undefined, undefined, undefined, undefined])
  })
})

describe('dedicated mobile layout active Session', () => {
  it('scans the catalog once per registered-root evaluation', () => {
    let enumerations = 0
    const byId = new Proxy({ a: retainedSession('a', { mainView: 1 }), b: retainedSession('b', {}) }, {
      ownKeys(target) {
        enumerations++
        return Reflect.ownKeys(target)
      },
    })
    expect(renderSessionRoot([{ byId }])[0]?.marker).toBe('a')
    expect(enumerations).toBe(1)
  })

  it('keeps title and running for a blank owner but never falls back during a handoff', () => {
    const { select } = renderSessionRoot([{ byId: {} }])[0]!
    const a = { ...retainedSession('a', { mainView: 1 }, true), title: 'New', running: true }
    const b = retainedSession('b', { mainView: 1 })
    expect(select({ byId: { a } })).toStrictEqual({ activeId: undefined, title: 'New', running: true })
    expect(select({ current: 'a', byId: { a, b } })).toStrictEqual({ activeId: undefined, title: undefined, running: false })
    expect(select({ current: 'b', byId: { b: { blank: false } } })).toStrictEqual({ activeId: 'b', title: undefined, running: false })
  })

  it('follows owner switches and same-owner edits, reusing only unchanged projections', () => {
    const { select } = renderSessionRoot([{ byId: {} }])[0]!
    const a = { ...retainedSession('a', { mainView: 1 }), title: 'First' }
    const b = { ...a, id: 'b' }
    const snapshot = { byId: { a } }
    const first = { activeId: 'a', title: 'First', running: false }
    expect(select(snapshot)).toEqual(first)
    expect(select({ byId: { b } })).toEqual({ activeId: 'b', title: 'First', running: false })
    const returned = select(snapshot)
    expect(returned).toEqual(first)
    a.title = 'Edited'
    expect(select(snapshot)).toEqual({ activeId: 'a', title: 'Edited', running: false })
    a.running = true
    const previous = select(snapshot)
    expect(previous).toEqual({ activeId: 'a', title: 'Edited', running: true })
    expect(returned).toEqual(first)
    renderSessionRoot([{ byId: { b } }]) // Another root must not evict this selection.
    const unrelatedEdit = { byId: { a: { ...a }, b: retainedSession('b', {}) } }
    expect(select(unrelatedEdit)).toBe(previous)
  })

  // DSH dropped the `current` field in 0.1.6-alpha.2, so every reader that still asked for
  // it found no Session on all supported releases: the details seat was never requested and
  // prefetch and reading mode stayed off.
  it('recognizes the main-view owner without a legacy current field', () => {
    const roots = renderSessionRoot([
      { byId: { a: retainedSession('a', { mainView: 1 }), b: retainedSession('b', {}) } },
      { byId: { a: retainedSession('a', { recentViews: 1 }), b: retainedSession('b', { mainView: 2 }) } },
    ])
    expect(roots.map(root => root.seats.includes('details'))).toEqual([true, true])
  })

  it('requests no details seat while no Session owns the main view', () => {
    const roots = renderSessionRoot([
      { byId: { a: retainedSession('a', { recentViews: 1 }) } },
      { byId: { a: retainedSession('a', { mainView: 1 }, true) } },
      { byId: {} },
    ])
    expect(roots.map(root => root.seats.includes('details'))).toEqual([false, false, false])
  })

  it('requests no details seat while two Sessions hold the main view', () => {
    const roots = renderSessionRoot([{
      byId: {
        a: retainedSession('a', { mainView: 1 }),
        b: retainedSession('b', { mainView: 1 }),
      },
    }])
    expect(roots[0]?.seats.includes('details')).toBe(false)
  })
})

interface BootEntry {
  id: string
  url: string
  rev: string
  inject?: string[]
  external?: string[]
  immediately?: boolean
}

const connectionModule = '@deepseek-ai/dsh-client-connection'
const rendererModule = '@deepseek-ai/dsh-client-ui-renderer'
const gatewayModule = '@deepseek-ai/dsh-api-gateway'
const remotesModule = '@deepseek-ai/dsh-api-remotes'
const settingsModule = '@deepseek-ai/dsh-client-ui-settings'

function remoteSettingsEntries(): BootEntry[] {
  const entry = (id: string, inject: string[] = []): BootEntry => ({ id, url: `/plugins/${id}.js`, rev: 'stock', inject })
  return [
    entry(connectionModule),
    entry(rendererModule),
    entry('@deepseek-ai/dsh-typert-registry'),
    entry(gatewayModule, ['@deepseek-ai/dsh-typert-registry', connectionModule]),
    entry(remotesModule, [gatewayModule]),
    entry(settingsModule, [remotesModule]),
    entry('@deepseek-ai/dsh-client-locale', [settingsModule]),
    entry('@deepseek-ai/dsh-client-ui-session', [remotesModule]),
    entry('@deepseek-ai/dsh-client-ui-theme', [settingsModule]),
    entry('@deepseek-ai/dsh-client-ui-layout', [
      '@deepseek-ai/dsh-client-locale', rendererModule,
      '@deepseek-ai/dsh-client-ui-session', '@deepseek-ai/dsh-client-ui-theme',
    ]),
    entry('@deepseek-ai/dsh-client-ui-sidebar', [settingsModule]),
    { ...entry('dsh-mobile', [connectionModule, '@deepseek-ai/dsh-client-ui-sidebar']), immediately: true },
  ]
}

/**
 * Extract the boot manifest JSON text from rewritten test HTML.
 *
 * The manifest is our own JSON.stringify output, so the first balanced closing
 * brace ends it; later bootstrap code must not leak into the parsed payload.
 * This stays valid no matter where the boot assignment sits in the script,
 * which matters since the transport guard may throw after it (#460).
 */
function extractBootManifestJson(html: string): string {
  const start = /(?:window\.__DSH_BOOT__|globalThis\["__DSH_BOOT__"\])\s*=\s*/u.exec(html)
  if (start?.index === undefined) throw new Error('missing test boot manifest')
  const text = html.slice(start.index + start[0].length)
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{') depth++
    else if (char === '}') {
      depth--
      if (depth === 0) return text.slice(0, index + 1)
    }
  }
  throw new Error('missing test boot manifest')
}

function bootEntries(html: string): BootEntry[] {
  return (JSON.parse(extractBootManifestJson(html)) as { entries: BootEntry[] }).entries
}

interface TransportHooks {
  fetch: typeof fetch
  ownsHost?: boolean
  openStream?: () => void
  loadBundle?: () => void
}

/** Minimal DOM event target with capture ordering and immediate-propagation stops. */
function createEventTarget() {
  interface Entry { readonly type: string; readonly fn: (event: PageEvent) => void; readonly capture: boolean }
  interface PageEvent {
    readonly type: string
    defaultPrevented: boolean
    immediateStopped: boolean
    stopImmediatePropagation(): void
    preventDefault(): void
  }
  const entries: Entry[] = []
  const captureOf = (options?: boolean | { capture?: boolean }): boolean =>
    typeof options === 'boolean' ? options : options?.capture === true
  return {
    entries,
    addEventListener(type: string, fn: (event: PageEvent) => void, options?: boolean | { capture?: boolean }): void {
      entries.push({ type, fn, capture: captureOf(options) })
    },
    removeEventListener(type: string, fn: (event: PageEvent) => void, options?: boolean | { capture?: boolean }): void {
      const capture = captureOf(options)
      const at = entries.findIndex(entry => entry.type === type && entry.fn === fn && entry.capture === capture)
      if (at >= 0) entries.splice(at, 1)
    },
    /** Capture listeners run before bubble listeners, as the DOM specifies. */
    dispatch(type: string): PageEvent {
      const ordered = [...entries.filter(entry => entry.type === type && entry.capture),
        ...entries.filter(entry => entry.type === type && !entry.capture)]
      let immediateStopped = false
      const event: PageEvent = {
        type,
        defaultPrevented: false,
        get immediateStopped() { return immediateStopped },
        stopImmediatePropagation() { immediateStopped = true },
        preventDefault() { event.defaultPrevented = true },
      }
      for (const entry of ordered) {
        if (immediateStopped) break
        entry.fn(event)
      }
      return event
    },
  }
}

function bootstrapPage(html: string, existingTransport?: TransportHooks) {
  const nativeFetch = vi.fn<typeof fetch>(async () => new Response('{}', { status: 200 }))
  const nativeBridge = Object.freeze({ request: vi.fn() })
  const events = createEventTarget()
  const navigator = { onLine: true }
  const page: {
    fetch: typeof fetch
    __DSH_TRANSPORT__?: TransportHooks
    __DSH_BOOT__?: unknown
    __DSH_MOBILE_FRONTEND__?: string
    dshMobileNative: typeof nativeBridge
    navigator: typeof navigator
    addEventListener: typeof events.addEventListener
    removeEventListener: typeof events.removeEventListener
    dispatchEvent: (event: Event) => boolean
    setTimeout: typeof setTimeout
    clearTimeout: typeof clearTimeout
  } = {
    fetch: nativeFetch,
    dshMobileNative: nativeBridge,
    navigator,
    addEventListener: events.addEventListener,
    removeEventListener: events.removeEventListener,
    dispatchEvent: (event: Event) => { events.dispatch(event.type); return true },
    setTimeout,
    clearTimeout,
  }
  if (existingTransport !== undefined) page.__DSH_TRANSPORT__ = existingTransport
  const script = /<script>([\s\S]*?)<\/script>/u.exec(html)?.[1]
  if (script === undefined) throw new Error('missing bootstrap script')
  return {
    page,
    navigator,
    events,
    nativeFetch,
    nativeBridge,
    run() {
      runInNewContext(script, {
        window: page,
        globalThis: page,
        document: { cookie: `${CSRF_COOKIE}=paired-csrf-token` },
        location: new URL('https://phone.example/'),
        AbortController, Event, Headers, Request, URL,
      })
    },
  }
}

describe('dedicated mobile layout boot', () => {
  it('replaces only the stock layout bundle and marks the page as dedicated', () => {
    const output = rewriteMobileIndex(index([
      { id: '@deepseek-ai/dsh-client-runtime', url: '/runtime.js', rev: 'runtime' },
      {
        id: '@deepseek-ai/dsh-client-ui-layout',
        url: '/layout.js',
        rev: 'layout',
        inject: ['@deepseek-ai/dsh-client-runtime', '@deepseek-ai/dsh-client-ui-theme'],
      },
      { id: '@deepseek-ai/dsh-client-ui-conversation', url: '/conversation.js', rev: 'conversation' },
    ]))

    expect(output).toContain('window.__DSH_MOBILE_FRONTEND__="dedicated"')
    expect(output).toContain('window.fetch=(input,init)=>')
    expect(output).toContain('x-dsh-mobile-csrf')
    // The boot manifest is assigned before the transport guard, so a conflicting
    // transport (#460) can no longer suppress it; the CSRF wrapper follows.
    expect(output.indexOf('window.__DSH_BOOT__')).toBeLessThan(output.indexOf('window.fetch=(input,init)=>'))
    expect(output).toContain('"url":"/mobile-access/mobile-layout.js"')
    expect(output).toContain('"inject":["@deepseek-ai/dsh-client-runtime","@deepseek-ai/dsh-client-ui-theme"]')
    expect(output).toContain('"url":"/conversation.js"')
    expect(output).not.toContain('"url":"/layout.js"')
    expect(output).toContain('viewport-fit=cover')
    expect(output).toContain('interactive-widget=resizes-content')
    expect(output).not.toContain('__DSH_TRANSPORT__')
  })

  it('orders the authenticated mobile client before settings without retaining the sidebar cycle', () => {
    const output = rewriteMobileIndex(index([
      { id: '@deepseek-ai/dsh-client-connection', url: '/connection.js', rev: 'connection', inject: [] },
      { id: '@deepseek-ai/dsh-client-runtime', url: '/runtime.js', rev: 'runtime', inject: ['@deepseek-ai/dsh-client-connection'] },
      {
        id: '@deepseek-ai/dsh-client-ui-layout',
        url: '/layout.js',
        rev: 'layout',
        inject: ['@deepseek-ai/dsh-client-runtime', '@deepseek-ai/dsh-client-ui-theme'],
      },
      {
        id: '@deepseek-ai/dsh-client-ui-settings',
        url: '/settings.js',
        rev: 'settings',
        inject: ['@deepseek-ai/dsh-client-connection', '@deepseek-ai/dsh-client-runtime'],
      },
      {
        id: 'dsh-mobile',
        url: '/dsh-mobile.js',
        rev: 'mobile',
        inject: ['@deepseek-ai/dsh-client-connection', '@deepseek-ai/dsh-client-ui-sidebar'],
        immediately: true,
      },
    ]))

    expect(output).toContain('"id":"dsh-mobile","url":"/dsh-mobile.js","rev":"mobile","inject":["@deepseek-ai/dsh-client-connection","@deepseek-ai/dsh-client-runtime"]')
    expect(output).toContain('"id":"@deepseek-ai/dsh-client-ui-settings","url":"/settings.js","rev":"settings","inject":["@deepseek-ai/dsh-client-connection","@deepseek-ai/dsh-client-runtime","dsh-mobile"]')
    expect(output).not.toContain('"id":"dsh-mobile","url":"/dsh-mobile.js","rev":"mobile","inject":["@deepseek-ai/dsh-client-connection","@deepseek-ai/dsh-client-ui-sidebar"]')
  })

  it('rebuilds the DSH 0.1.2 application batch around the dedicated layout', () => {
    const entries = [
      { id: '@deepseek-ai/dsh-client-connection', url: '/plugins/connection.js?rev=connection', rev: 'connection', inject: [] },
      { id: '@deepseek-ai/dsh-client-ui-renderer', url: '/plugins/renderer.js?rev=renderer', rev: 'renderer', inject: [] },
      {
        id: '@deepseek-ai/dsh-client-ui-layout',
        url: '/plugins/layout.js?rev=layout',
        rev: 'layout',
        inject: [
          '@deepseek-ai/dsh-client-locale',
          '@deepseek-ai/dsh-client-ui-renderer',
          '@deepseek-ai/dsh-client-ui-session',
          '@deepseek-ai/dsh-client-ui-theme',
        ],
      },
      {
        id: '@deepseek-ai/dsh-client-ui-settings',
        url: '/plugins/settings.js?rev=settings',
        rev: 'settings',
        inject: ['@deepseek-ai/dsh-client-connection', '@deepseek-ai/dsh-api-remotes'],
      },
      {
        id: 'dsh-mobile',
        url: '/plugins/dsh-mobile.js?rev=mobile',
        rev: 'mobile',
        inject: ['@deepseek-ai/dsh-client-connection', '@deepseek-ai/dsh-client-ui-sidebar'],
        immediately: true,
      },
    ]
    const source = `<!doctype html><html><head><script>globalThis["__DSH_BOOT__"] = ${JSON.stringify({
      rev: 'stock',
      entries,
      batches: [{ phase: 'application', url: '/plugins/application.js?rev=stock', rev: 'stock-batch', entries: entries.map(entry => entry.id) }],
    })};</script></head><body></body></html>`
    const output = rewriteMobileIndex(source)

    expect(output).toContain('"url":"/mobile-access/mobile-layout.js"')
    expect(output).toContain('"inject":["@deepseek-ai/dsh-client-connection","@deepseek-ai/dsh-client-ui-renderer"]')
    expect(output).toContain('"inject":["@deepseek-ai/dsh-client-connection","@deepseek-ai/dsh-api-remotes","dsh-mobile"]')
    expect(output).toMatch(/"url":"\/mobile-access\/mobile-boot\/[a-f\d]{64}\.js"/u)
    expect(output).not.toContain('/plugins/application.js?rev=stock')
    // Rows are emitted in the canonical (id-sorted) order, not manifest order,
    // so the derived batch is stable across restarts of an unchanged manifest.
    expect(output).toContain(`"entries":${JSON.stringify([...entries.map(entry => entry.id)].sort())}`)
  })

  it('derives the same merged batch, key, and body order from a reordered manifest', () => {
    const entries = [
      { id: '@deepseek-ai/dsh-client-connection', url: '/plugins/connection.js?rev=connection', rev: 'connection', inject: [] },
      { id: '@deepseek-ai/dsh-client-ui-renderer', url: '/plugins/renderer.js?rev=renderer', rev: 'renderer', inject: [] },
      {
        id: '@deepseek-ai/dsh-client-ui-layout',
        url: '/plugins/layout.js?rev=layout',
        rev: 'layout',
        inject: [
          '@deepseek-ai/dsh-client-locale',
          '@deepseek-ai/dsh-client-ui-renderer',
          '@deepseek-ai/dsh-client-ui-session',
          '@deepseek-ai/dsh-client-ui-theme',
        ],
      },
      {
        id: '@deepseek-ai/dsh-client-ui-settings',
        url: '/plugins/settings.js?rev=settings',
        rev: 'settings',
        inject: ['@deepseek-ai/dsh-client-connection', '@deepseek-ai/dsh-api-remotes'],
      },
      {
        id: 'dsh-mobile',
        url: '/plugins/dsh-mobile.js?rev=mobile',
        rev: 'mobile',
        inject: ['@deepseek-ai/dsh-client-connection', '@deepseek-ai/dsh-client-ui-sidebar'],
        immediately: true,
      },
    ]
    const manifest = (ordered: typeof entries): string =>
      `<!doctype html><html><head><script>globalThis["__DSH_BOOT__"] = ${JSON.stringify({
        rev: 'stock',
        entries: ordered,
        batches: [{ phase: 'application', url: '/plugins/application.js?rev=stock', rev: 'stock-batch', entries: ordered.map(entry => entry.id) }],
      })};</script></head><body></body></html>`
    const splitFor = (ordered: typeof entries) => {
      const plan = parseMobileBootPlan(manifest(ordered))
      return splitMobileBootBatch(plan.planEntries ?? [], new Map(), new Set())
    }
    const summarize = (split: ReturnType<typeof splitFor>) => split.plans.map(plan => ({
      key: plan.key,
      path: plan.path,
      ids: plan.entries.map(entry => entry.id),
      urls: plan.entries.map(entry => entry.url),
    }))

    const forward = splitFor(entries)
    const reverse = splitFor([...entries].reverse())

    // The same module set must derive the same merged batch: one key (the URL)
    // and one body order (the ETag). Upstream lists these entries in
    // module-registration order, which is not stable across restarts of an
    // unchanged configuration, so an order-sensitive derivation re-hashes every
    // batch after each restart and every paired device re-downloads the whole
    // boot payload.
    expect(summarize(reverse)).toEqual(summarize(forward))
    expect(reverse.rows).toEqual(forward.rows)
  })

  it.each([false, true])('assigns the alpha.2 boot manifest before the authenticated HTTP transport guard (reverse roster: %s)', reverse => {
    const entries = remoteSettingsEntries()
    if (reverse) entries.reverse()
    const output = rewriteMobileIndex(currentIndex(entries))
    const rewritten = bootEntries(output)
    expect(rewritten.find(entry => entry.id === 'dsh-mobile')?.inject).toEqual([connectionModule, rendererModule])
    expect(rewritten.find(entry => entry.id === gatewayModule)?.inject).toEqual([
      '@deepseek-ai/dsh-typert-registry', connectionModule, 'dsh-mobile',
    ])
    expect(rewritten.find(entry => entry.id === settingsModule)?.inject).toEqual([remotesModule, 'dsh-mobile'])
    expect(output.indexOf('globalThis["__DSH_BOOT__"]')).toBeLessThan(output.indexOf('window.__DSH_TRANSPORT__='))
    const bootstrap = bootstrapPage(output)
    bootstrap.run()
    expect(bootstrap.page.__DSH_TRANSPORT__?.ownsHost).toBe(true)
    expect(bootstrap.page.__DSH_TRANSPORT__?.fetch).toBeTypeOf('function')
    expect(bootstrap.page.__DSH_TRANSPORT__).not.toHaveProperty('openStream')
    expect(bootstrap.page.__DSH_TRANSPORT__).not.toHaveProperty('loadBundle')
    expect(bootstrap.page.__DSH_MOBILE_FRONTEND__).toBe('dedicated')
    expect(bootstrap.page.__DSH_BOOT__).toBeDefined()
    expect(bootstrap.page.dshMobileNative).toBe(bootstrap.nativeBridge)
    expect(bootstrap.nativeFetch).not.toHaveBeenCalled()
  })

  it('preserves fetch credentials, cancellation, body, and CSRF without a recursive transport', async () => {
    const bootstrap = bootstrapPage(rewriteMobileIndex(currentIndex(remoteSettingsEntries())))
    bootstrap.run()
    const transport = bootstrap.page.__DSH_TRANSPORT__!
    const signal = new AbortController().signal
    const target = new URL('https://phone.example/api/settings/mutate')
    await transport.fetch(target, {
      method: 'POST', credentials: 'include', signal, body: 'payload', headers: { 'x-existing': 'kept' },
    })
    expect(bootstrap.nativeFetch).toHaveBeenCalledOnce()
    const [input, init] = bootstrap.nativeFetch.mock.calls[0]!
    expect(input).toBe(target)
    expect(init).toMatchObject({ method: 'POST', credentials: 'include', body: 'payload' })
    expect(init?.signal).toBe(signal)
    expect(new Headers(init?.headers).get(CSRF_HEADER)).toBe('paired-csrf-token')
    expect(new Headers(init?.headers).get('x-existing')).toBe('kept')

    await transport.fetch(target, { method: 'POST', headers: { [CSRF_HEADER]: 'explicit-token' } })
    expect(new Headers(bootstrap.nativeFetch.mock.calls[1]![1]?.headers).get(CSRF_HEADER)).toBe('explicit-token')
    const externalInit = { method: 'POST', credentials: 'omit' as const }
    await transport.fetch(new URL('https://other.example/api/test'), externalInit)
    expect(bootstrap.nativeFetch.mock.calls[2]![1]).toBe(externalInit)
    expect(bootstrap.nativeFetch).toHaveBeenCalledTimes(3)
  })

  it('refuses an existing transport without replacing or promoting its capabilities', () => {
    const existing = Object.freeze({ fetch: vi.fn<typeof fetch>(), ownsHost: false, openStream: vi.fn(), loadBundle: vi.fn() })
    const bootstrap = bootstrapPage(rewriteMobileIndex(currentIndex(remoteSettingsEntries())), existing)
    expect(() => bootstrap.run()).toThrow('DSH Mobile cannot replace an existing transport override')
    expect(bootstrap.page.__DSH_TRANSPORT__).toBe(existing)
    expect(existing.ownsHost).toBe(false)
    expect(bootstrap.page.fetch).toBe(bootstrap.nativeFetch)
    // The manifest and its markers are assigned before the guard runs, so a
    // conflicting transport (#460) leaves a bootable page instead of a blank one.
    expect(bootstrap.page.__DSH_BOOT__).toBeDefined()
    expect(bootstrap.page.__DSH_MOBILE_FRONTEND__).toBe('dedicated')
  })

  it('keeps the gateway reachable when the OS only loses public internet', async () => {
    const bootstrap = bootstrapPage(rewriteMobileIndex(currentIndex(remoteSettingsEntries())))
    try {
      bootstrap.navigator.onLine = false
      bootstrap.run()
      const suspended = vi.fn()
      bootstrap.page.addEventListener('offline', suspended)
      bootstrap.events.dispatch('offline')
      await vi.waitFor(() => { expect(bootstrap.nativeFetch).toHaveBeenCalledOnce() })
      expect(bootstrap.nativeFetch.mock.calls[0]?.[0]).toBe('/mobile-access/health')
      expect(bootstrap.page.navigator.onLine).toBe(true)
      expect(suspended).not.toHaveBeenCalled()
    } finally {
      bootstrap.events.dispatch('pagehide')
    }
  })

  it('stops the offline event before DSH connection recovery can suspend retries', () => {
    const bootstrap = bootstrapPage(rewriteMobileIndex(currentIndex(remoteSettingsEntries())))
    bootstrap.run()
    // Mirrors dsh-client-connection's watchBrowserNetwork listener, which is the
    // only consumer of `offline` in DSH and publishes `disconnected` on it.
    const suspended = vi.fn()
    bootstrap.page.addEventListener('offline', suspended)
    const event = bootstrap.events.dispatch('offline')
    expect(suspended).not.toHaveBeenCalled()
    expect(event.immediateStopped).toBe(true)
    // `online` stays untouched: recovery still resumes the sequence on a real transition.
    const resumed = vi.fn()
    bootstrap.page.addEventListener('online', resumed)
    bootstrap.events.dispatch('online')
    expect(resumed).toHaveBeenCalledOnce()
    bootstrap.events.dispatch('pagehide')
  })

  it('replays true gateway loss and recovery to the Connection and other listeners', async () => {
    const bootstrap = bootstrapPage(rewriteMobileIndex(currentIndex(remoteSettingsEntries())))
    bootstrap.nativeFetch.mockResolvedValueOnce(new Response('{}', { status: 503 }))
    bootstrap.nativeFetch.mockResolvedValueOnce(new Response('{}', { status: 200 }))
    try {
      bootstrap.run()
      const suspended = vi.fn()
      const resumed = vi.fn()
      bootstrap.page.addEventListener('offline', suspended)
      bootstrap.page.addEventListener('online', resumed)
      bootstrap.events.dispatch('offline')
      await vi.waitFor(() => { expect(suspended).toHaveBeenCalledOnce() })
      expect(bootstrap.page.navigator.onLine).toBe(false)
      await Promise.resolve()
      bootstrap.events.dispatch('offline')
      await vi.waitFor(() => { expect(resumed).toHaveBeenCalledOnce() })
      expect(bootstrap.page.navigator.onLine).toBe(true)
    } finally {
      bootstrap.events.dispatch('pagehide')
    }
  })

  it('rechecks a lost gateway and resumes even without an OS online event', async () => {
    vi.useFakeTimers()
    const bootstrap = bootstrapPage(rewriteMobileIndex(currentIndex(remoteSettingsEntries())))
    bootstrap.nativeFetch.mockResolvedValueOnce(new Response('{}', { status: 503 }))
    bootstrap.nativeFetch.mockResolvedValueOnce(new Response('{}', { status: 200 }))
    try {
      bootstrap.run()
      const suspended = vi.fn()
      const resumed = vi.fn()
      bootstrap.page.addEventListener('offline', suspended)
      bootstrap.page.addEventListener('online', resumed)
      bootstrap.events.dispatch('offline')
      await vi.advanceTimersByTimeAsync(0)
      expect(suspended).toHaveBeenCalledOnce()
      expect(bootstrap.page.navigator.onLine).toBe(false)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(resumed).toHaveBeenCalledOnce()
      expect(bootstrap.page.navigator.onLine).toBe(true)
      expect(bootstrap.nativeFetch).toHaveBeenCalledTimes(2)
    } finally {
      bootstrap.events.dispatch('pagehide')
      vi.useRealTimers()
    }
  })

  it('keeps ordinary page listeners and event-target bookkeeping working', () => {
    const bootstrap = bootstrapPage(rewriteMobileIndex(currentIndex(remoteSettingsEntries())))
    bootstrap.run()
    const received: string[] = []
    const listener = (event: { type: string }): void => { received.push(event.type) }
    bootstrap.page.addEventListener('resize', listener)
    bootstrap.events.dispatch('resize')
    bootstrap.page.removeEventListener('resize', listener)
    bootstrap.events.dispatch('resize')
    expect(received).toEqual(['resize'])
  })

  it.each([
    { name: 'missing Remote assembly', module: remotesModule, change: 'remove' },
    { name: 'duplicate Remote assembly', module: remotesModule, change: 'duplicate' },
    { name: 'Remote assembly without Gateway', module: remotesModule, change: 'dependencies' },
    { name: 'missing Gateway', module: gatewayModule, change: 'remove' },
    { name: 'duplicate Gateway', module: gatewayModule, change: 'duplicate' },
    { name: 'Gateway without Connection', module: gatewayModule, change: 'dependencies' },
  ])('rejects the alpha.2 settings graph with $name', ({ module, change }) => {
    const entries = remoteSettingsEntries()
    const position = entries.findIndex(entry => entry.id === module)
    const entry = entries[position]!
    if (change === 'remove') entries.splice(position, 1)
    else if (change === 'duplicate') entries.push({ ...entry })
    else entry.inject = []
    expect(() => rewriteMobileIndex(currentIndex(entries))).toThrow('settings Remote graph has unsupported dependencies')
  })

  it('rejects settings that has neither the Connection nor the Remote assembly dependency', () => {
    const entries = remoteSettingsEntries()
    entries.find(entry => entry.id === settingsModule)!.inject = [rendererModule]
    expect(() => rewriteMobileIndex(currentIndex(entries))).toThrow('settings module has unsupported dependencies')
  })

  it('accepts the DSH 0.1.1 global injection syntax', () => {
    const output = rewriteMobileIndex(currentIndex([
      {
        id: '@deepseek-ai/dsh-client-ui-layout',
        url: '/layout.js',
        rev: 'layout',
        inject: ['@deepseek-ai/dsh-client-runtime', '@deepseek-ai/dsh-client-ui-theme'],
      },
    ]))

    expect(output).toContain('window.__DSH_MOBILE_FRONTEND__="dedicated"')
    expect(output).toContain('globalThis["__DSH_BOOT__"] = {')
    expect(output).toContain('"url":"/mobile-access/mobile-layout.js"')
  })

  it('selects and localizes the dedicated layout language', () => {
    expect(resolveMobileLayoutLanguage('it-IT', ['en-US'])).toBe('it')
    expect(resolveMobileLayoutLanguage('zh-CN', ['it-IT', 'en-US'])).toBe('zh')
    expect(resolveMobileLayoutLanguage('', ['en-GB'])).toBe('en')
    // An unsupported language still falls back; `fr` is supported now.
    expect(resolveMobileLayoutLanguage('', ['pt-BR'])).toBe('en')
    expect(MOBILE_LAYOUT_MESSAGES.it).toEqual({
      closePanels: 'Chiudi pannelli',
      workspaceNavigation: 'Navigazione area di lavoro e sessioni',
      backToConversation: 'Torna alla conversazione',
      composerRestore: 'Mostra il campo di scrittura',
      resizeSidebar: 'Ridimensiona la barra laterale',
      resizeRightbar: 'Ridimensiona il pannello laterale',
    })
    expect(MOBILE_LAYOUT_MESSAGES.en.closePanels).toBe('Close panels')
    expect(MOBILE_LAYOUT_MESSAGES.en.backToConversation).toBe('Back to conversation')
    expect(MOBILE_LAYOUT_MESSAGES.zh.workspaceNavigation).toBe('工作区与会话导航')
    expect(MOBILE_LAYOUT_MESSAGES.zh.backToConversation).toBe('返回会话')
    expect(MOBILE_LAYOUT_MESSAGES.zh.composerRestore).toBe('展开输入框')
  })

  it('adapts stable DSH question surfaces for touch screens', () => {
    const narrowStart = MOBILE_LAYOUT_STYLES.indexOf('@media(max-width:600px){')
    const wideStart = MOBILE_LAYOUT_STYLES.indexOf(`.dshm-shell[${WIDE_LAYOUT_ATTRIBUTE}="1"]{grid-template-columns:auto minmax(0,1fr)}`)
    expect(narrowStart).toBeGreaterThan(0)
    expect(wideStart).toBeGreaterThan(narrowStart)
    const shared = MOBILE_LAYOUT_STYLES.slice(0, narrowStart)
    const narrow = MOBILE_LAYOUT_STYLES.slice(narrowStart, wideStart)
    expect(shared).not.toContain('[data-question-key]')
    expect(shared).not.toContain('[data-plan-review-key]')
    expect(narrow).toContain('[data-question-key]')
    expect(narrow).toContain('[data-question-scroll]')
    expect(narrow).toContain('[data-plan-review-key]')
    expect(narrow).toContain('[data-plan-review-scroll]')
    expect(narrow).toContain('[data-plan-review-key]>section>div:last-child')
    expect(narrow).toContain('max-height:min(42dvh,360px)')
    expect(narrow).toContain('height:auto!important')
    expect(narrow).toContain('min-height:44px')
  })

  it('docks the sidebar by the device short side, not the viewport height', () => {
    expect(WIDE_LAYOUT_MIN_WIDTH_PX).toBe(900)
    expect(WIDE_LAYOUT_MIN_SHORTER_SIDE_PX).toBe(600)
    // A landscape phone is wider than the width threshold but its screen's short
    // side is a phone's: docking it hid the conversation behind a permanent rail
    // and removed the panel return bar.
    expect(isWideViewportLayout(932, resolveDeviceShortSide(932, 430, 932, 430))).toBe(false)
    // Tablets dock in both orientations.
    expect(isWideViewportLayout(909, resolveDeviceShortSide(909, 1314, 909, 1314))).toBe(true)
    expect(isWideViewportLayout(1363, resolveDeviceShortSide(1364, 909, 1363, 860))).toBe(true)
    // Pad 9 Pro Max landscape with the soft keyboard open: the viewport is
    // 1363x441, the screen is 1364x909. A viewport-height floor would undock a
    // docked tablet mid-sentence, so the height must not reach the decision.
    const padLandscape = resolveDeviceShortSide(1364, 909, 1363, 441)
    expect(padLandscape).toBe(909)
    expect(isWideViewportLayout(1363, padLandscape)).toBe(true)
    expect(isWideViewportLayout(1363, resolveDeviceShortSide(909, 1364, 909, 841))).toBe(true)
    // A short desktop window keeps the upstream decision: the screen behind it is
    // large, and the width floor still rejects a narrow window.
    expect(isWideViewportLayout(1400, resolveDeviceShortSide(1920, 1080, 1400, 500))).toBe(true)
    expect(isWideViewportLayout(899, resolveDeviceShortSide(1920, 1080, 899, 1080))).toBe(false)
    // Without usable screen metrics the viewport is the only evidence available.
    expect(resolveDeviceShortSide(0, 0, 1363, 441)).toBe(441)
    expect(resolveDeviceShortSide(undefined, undefined, 932, 430)).toBe(430)
    // Rotation does not change the short side, and the boundary stays exact.
    expect(resolveDeviceShortSide(909, 1364, 1364, 841)).toBe(909)
    expect(isWideViewportLayout(900, 600)).toBe(true)
    expect(isWideViewportLayout(900, 599)).toBe(false)
  })

  it('gives the whole main area to the conversation on a wide viewport', () => {
    // 0.8.10 capped this column at 720px and centred it. On a 1904px window that
    // left ~560px of empty space on each side and the column read as fixed
    // (#465), so the wide band hands the conversation its full share again.
    expect(MOBILE_LAYOUT_STYLES).not.toContain('--dshm-content-column-gutter')
    expect(MOBILE_LAYOUT_STYLES).not.toContain('data-dshm-content-column')
    expect(MOBILE_LAYOUT_STYLES).not.toContain('max-width:768px')
    // No rule may cap the conversation slot inside the owned shell.
    expect(MOBILE_LAYOUT_STYLES).not.toMatch(/\.dshm-mainContent\{[^}]*max-width/u)
  })

  it('lets a wide window drag the docked sidebar to a sane width', () => {
    // A wide band used to keep one fixed 340px sidebar, so the conversation
    // could not be given more room (#465).
    expect(resolveSidebarWidth(340)).toBe(340)
    expect(resolveSidebarWidth(420)).toBe(420)
    // Both ends are clamped, and a missing or unusable value keeps the default.
    expect(resolveSidebarWidth(SIDEBAR_MIN_WIDTH_PX - 1)).toBe(SIDEBAR_MIN_WIDTH_PX)
    expect(resolveSidebarWidth(SIDEBAR_MAX_WIDTH_PX + 1)).toBe(SIDEBAR_MAX_WIDTH_PX)
    expect(resolveSidebarWidth(null)).toBe(340)
    expect(resolveSidebarWidth(Number.NaN)).toBe(340)
    expect(resolveSidebarWidth(Number.POSITIVE_INFINITY)).toBe(340)
    // Fractions are rounded so the persisted value stays an integer.
    expect(resolveSidebarWidth(300.6)).toBe(301)
    expect(SIDEBAR_WIDTH_STORAGE_KEY).toBe('dsh-mobile.sidebarWidth')
    // The shell publishes the width as a variable the stylesheet follows, and
    // only the wide band renders the handle.
    expect(MOBILE_LAYOUT_STYLES).toContain('--dshm-sidebar-width')
    expect(MOBILE_LAYOUT_STYLES).toContain('.dshm-sidebarResize')
    expect(MOBILE_LAYOUT_STYLES).toContain(`.dshm-shell[${WIDE_LAYOUT_ATTRIBUTE}="1"] .dshm-drawer[data-open=true]>.dshm-sidebarResize{display:block`)
  })

  it('never animates the drawer width, which would reflow the sidebar every frame', () => {
    // Opening the drawer used to transition `width`. That reflows the whole
    // sidebar subtree (a virtualized session list plus workspace rows) on every
    // frame, which is the sluggish opening users reported since 0.1.0. The width
    // snaps and the motion comes from the content slide and the shadow.
    expect(MOBILE_LAYOUT_STYLES).not.toMatch(/\.dshm-drawer\{[^}]*transition:[^;}]*width/u)
    expect(MOBILE_LAYOUT_STYLES).not.toMatch(/\.dshm-drawer\{[^}]*will-change:\s*width/u)
    expect(MOBILE_LAYOUT_STYLES).not.toMatch(/\.dshm-main\{[^}]*transition:[^;}]*margin-right/u)
    // The child slide still owns the motion, and it is transform-only.
    expect(MOBILE_LAYOUT_STYLES).toContain('@keyframes dshm-drawer-slide-open{from{transform:translateX(-6px)}to{transform:translateX(0)}}')
  })

  it('publishes the wide band as a shell attribute instead of a media query', () => {
    // Media queries cannot read `screen`, so the stylesheet follows the marker
    // the JS decision writes on the shell. An absent marker is the narrow default.
    expect(WIDE_LAYOUT_ATTRIBUTE).toBe('data-dshm-wide')
    expect(MOBILE_LAYOUT_STYLES).toContain(`.dshm-shell[${WIDE_LAYOUT_ATTRIBUTE}="1"]{grid-template-columns:auto minmax(0,1fr)!important}`)
    expect(MOBILE_LAYOUT_STYLES).toContain(`.dshm-shell[${WIDE_LAYOUT_ATTRIBUTE}="1"] .dshm-drawer{position:static;grid-area:1/1;box-shadow:none;z-index:auto}`)
    // An absent marker is the narrow default, so a static fixture or the pre-mount
    // paint cannot render a half-docked shell.
    expect(MOBILE_LAYOUT_STYLES).toContain(`.dshm-shell:not([${WIDE_LAYOUT_ATTRIBUTE}="1"]) .dshm-details{width:100%;max-width:100%;box-shadow:none}`)
    // The folded-rail offset is the narrow band plus its pre-existing width floor,
    // gated on the drawer's own folded state so a render path that publishes only
    // `data-open` still keeps the conversation clear of the fixed rail.
    expect(MOBILE_LAYOUT_STYLES).toContain(`@media(min-width:769px){.dshm-shell:not([${WIDE_LAYOUT_ATTRIBUTE}="1"]):has(.dshm-drawer[data-open=false]`)
    // No viewport-height media query may decide the band: that is what flipped a
    // docked tablet when its keyboard opened.
    expect(MOBILE_LAYOUT_STYLES).not.toContain('min-height:600px')
    expect(MOBILE_LAYOUT_STYLES).not.toContain('@media(min-width:900px)')
    // One source of truth: no media query may mention either band constant, so CSS
    // can never re-decide the band from a viewport metric that the JS read
    // (`innerWidth` plus `screen`) might disagree with. The queries that remain
    // are width-only rules with no JS counterpart.
    const preludes = [...MOBILE_LAYOUT_STYLES.matchAll(/@media([^{]+)\{/gu)].map(match => (match[1] ?? '').trim())
    expect(preludes).toEqual(['(min-width:769px)', '(max-width:420px)', '(max-width:600px)',
      '(prefers-reduced-motion:reduce)', '(pointer:coarse)'])
    for (const prelude of preludes) {
      expect(prelude).not.toContain(`${WIDE_LAYOUT_MIN_WIDTH_PX}px`)
      // A height feature is how the falsified viewport-height rule looked, and the
      // question-card `max-width:600px` band is a width rule for its own surfaces.
      expect(prelude).not.toContain('min-height:')
      expect(prelude).not.toContain('max-height:')
    }
    const source = readFileSync(new URL('../src/mobile-layout.ts', import.meta.url), 'utf8')
    expect(source).toContain("[WIDE_LAYOUT_ATTRIBUTE]: wideViewport ? '1' : '0'")
    // The width half of the decision reads the layout viewport, deliberately: the
    // shell owns scrolling (html,body,#root overflow hidden), so no document
    // scrollbar can shrink it, and `visualViewport` would shrink with the keyboard.
    expect(source).toContain('const width = window.innerWidth')
    expect(source).not.toContain('visualViewport')
    expect(source).toContain('const wideViewport = isWideViewportLayout(viewport.width, viewport.shortSide)')
    // The panel return bar is the JS-side consequence: a landscape phone keeps it.
    expect(source).toContain('state.panelInfo.activePanelId !== null && !wideViewport ? createElement')
  })

  it.each([
    [false, false, false, false],
    [true, false, false, true],
    [false, true, false, true],
    [true, true, false, true],
    [true, false, true, false],
    [false, true, true, true],
    [true, true, true, true],
  ])(
    'shows the modal scrim for sidebar=%s detailsModal=%s wide=%s as %s',
    (sidebarOpen, detailsModalOpen, wideViewport, expected) => {
      expect(isMobileScrimOpen(sidebarOpen, detailsModalOpen, wideViewport)).toBe(expected)
    },
  )

  it('collapses the optional DSH right Sidebar before closing the Mobile drawer', () => {
    const events: string[] = []
    const sidebarRight = {
      expanded: true,
      isExpanded() { return this.expanded },
      toggleExpanded() { this.expanded = !this.expanded; events.push('official') },
    }

    expect(isSidebarRightControl(sidebarRight)).toBe(true)
    closeDetailsFromScrim(sidebarRight, () => { events.push('mobile') })

    expect(sidebarRight.expanded).toBe(false)
    expect(events).toEqual(['official', 'mobile'])
  })

  it('closes locally when the old host has no right-Sidebar service', () => {
    const closeDetails = vi.fn()
    closeDetailsFromScrim(undefined, closeDetails)
    expect(closeDetails).toHaveBeenCalledOnce()
  })

  it('does not reopen an official right Sidebar that is already collapsed', () => {
    const toggleExpanded = vi.fn()
    const closeDetails = vi.fn()
    closeDetailsFromScrim({ isExpanded: () => false, toggleExpanded }, closeDetails)
    expect(toggleExpanded).not.toHaveBeenCalled()
    expect(closeDetails).toHaveBeenCalledOnce()
  })

  it('rejects partial optional service values', () => {
    expect(isSidebarRightControl(null)).toBe(false)
    expect(isSidebarRightControl({ isExpanded: () => true })).toBe(false)
    expect(isSidebarRightControl({ toggleExpanded: () => {} })).toBe(false)
  })

  it.each([
    [375, false, false, false, false, false, 375],
    [375, false, false, true, false, false, 375],
    [755, false, false, true, false, false, 755],
    [756, false, false, true, false, false, 756],
    [899, false, false, true, false, false, 899],
    [899, false, true, true, false, false, 899],
    [900, true, true, true, false, false, 460],
    [900, true, false, true, false, true, 405],
    // A landscape phone keeps the full-width overlay even with the sidebar open.
    [932, false, true, true, false, false, 932],
    // Closed drawer on a narrow viewport still overlays: only the wide shell
    // declares the third column a docked panel needs.
    [932, false, false, true, false, false, 932],
    [1039, true, true, true, false, false, 460],
    [1040, true, true, true, false, true, 300],
    [1200, true, true, true, false, true, 460],
    [1200, true, true, false, false, false, 460],
    [1200, true, true, true, true, false, 460],
    // Tablets dock in either orientation.
    [909, true, true, true, false, false, 460],
    [1363, true, true, true, false, true, 460],
    // Pad 9 Pro Max landscape with the keyboard open is still a wide viewport.
    [1363, true, true, true, false, true, 460],
  ] as const)(
    'resolves rightbar viewport=%i wide=%s sidebar=%s track=%s fullscreen=%s as docked=%s width=%i',
    (viewportWidth, wideViewport, sidebarOpen, track, fullscreen, docked, width) => {
      expect(resolveMobileRightbarLayout(viewportWidth, wideViewport, sidebarOpen, track, fullscreen))
        .toEqual({ docked, width })
    },
  )

  it('reserves only the resolved native rightbar track', () => {
    expect(MOBILE_LAYOUT_STYLES).toContain('margin-right:0;')
    // The docked panel owns a grid column, so the conversation really gives the room
    // up; a margin on a grid item cannot shrink it inside its track.
    expect(MOBILE_LAYOUT_STYLES).toContain('.dshm-shell[data-rightbar-docked=true] .dshm-main{margin-right:0}')
    expect(MOBILE_LAYOUT_STYLES).not.toContain('--dsh-sidebar-width')
    expect(MOBILE_LAYOUT_STYLES).not.toContain('data-dsh-sidebar-dragging')
  })

  it('bounds the shell before dynamic viewport units enhance its height', () => {
    const shell = /\.dshm-shell\{([^}]+)\}/u.exec(MOBILE_LAYOUT_STYLES)?.[1]
    expect(shell).toContain('height:100%;height:100dvh;')
    expect(MOBILE_LAYOUT_STYLES).toContain('html,body,#root{width:100%;height:100%;overflow:hidden}')
    // A pre-dvh parser drops the enhancement; the root still bounds the scrollport.
    const legacyShell = shell?.replace(/height:100dvh;/u, '')
    expect(legacyShell).toContain('height:100%;')
  })

  it('owns only the mobile root grid geometry against unlayered skin overrides', () => {
    const ownership = MOBILE_LAYOUT_STYLES.slice(MOBILE_LAYOUT_STYLES.indexOf('@layer dsh-mobile-layout{'),
      MOBILE_LAYOUT_STYLES.indexOf('.dshm-main{'))
    expect(ownership).toContain('.dshm-shell{display:grid!important;grid-template-rows:minmax(0,1fr)!important;grid-template-columns:minmax(0,1fr)!important}')
    expect(ownership).toContain(`.dshm-shell[${WIDE_LAYOUT_ATTRIBUTE}="1"]{grid-template-columns:auto minmax(0,1fr)!important}`)
    expect(ownership).not.toMatch(/color|background|shadow|sidebar-collapsed|centerCol/u)
  })

  it('uses the full phone viewport for the right panel without changing wide docking', () => {
    expect(MOBILE_LAYOUT_STYLES).toContain(`.dshm-shell:not([${WIDE_LAYOUT_ATTRIBUTE}="1"]) .dshm-details{width:100%;max-width:100%;box-shadow:none}`)
    expect(MOBILE_LAYOUT_STYLES).toContain(`.dshm-shell:not([${WIDE_LAYOUT_ATTRIBUTE}="1"]) .dshm-details [data-sidebar-right-toggle],.dshm-shell:not([${WIDE_LAYOUT_ATTRIBUTE}="1"]) .dshm-details [data-sidebar-right-mode]{min-width:48px;min-height:48px}`)
    expect(MOBILE_LAYOUT_STYLES).toContain('.dshm-shell[data-rightbar-docked=true] .dshm-details{position:relative;grid-area:1/3')
    const source = readFileSync(new URL('../src/mobile-layout.ts', import.meta.url), 'utf8')
    expect(source).toContain('const scrimOpen = !rightbarFullWidth && isMobileScrimOpen(')
    expect(source).toContain("rightbarFullWidth ? { inert: 'true', 'aria-hidden': true } : {}")
  })

  it('draws a theme-aware docked separator without changing geometry or hit targets', () => {
    expect(MOBILE_LAYOUT_STYLES).toContain('.dshm-shell[data-rightbar-docked=true] .dshm-details::after{content:"";position:absolute;inset:0 auto 0 0;width:.5px;background:var(--dsw-alias-border-l4);z-index:11;pointer-events:none}')
  })

  it('lets a fullscreen right panel own the whole viewport instead of the docked track', () => {
    // The native panel paints itself at 100vw; clipped to the 94vw/460px
    // overlay, a tablet only saw the right strip of its header and body.
    expect(MOBILE_LAYOUT_STYLES).toContain('.dshm-shell[data-rightbar-fullscreen=true] .dshm-details{inset:0;width:100vw;max-width:100vw;box-shadow:none}')
    const source = readFileSync(new URL('../src/mobile-layout.ts', import.meta.url), 'utf8')
    expect(source).toContain('const rightbarFullscreen = state.detailsOpen && state.rightbarFullscreen')
    // A fullscreen panel covers the conversation: it must not stay tabbable or
    // need a scrim behind it, exactly like the phone overlay already behaves.
    expect(source).toContain('const rightbarFullWidth = state.detailsOpen && !rightbarDocked && (!wideViewport || rightbarFullscreen)')
  })

  it('passes inert as a non-empty string, the only value both React majors accept', () => {
    // `inert` is the one attribute here with no single React-safe form:
    //  - React 18 does not know the attribute, so a boolean falls into its
    //    "unknown attribute + boolean => remove" path and the panel stays focusable;
    //  - React 19 knows it as a boolean attribute and treats an empty string as
    //    false, removing it again.
    // A non-empty string survives both: React 18 passes it straight to
    // setAttribute, and React 19 only strips booleans and null.
    const source = readFileSync(new URL('../src/mobile-layout.ts', import.meta.url), 'utf8')
    const usages = [...source.matchAll(/inert:\s*([^,}\n]+)/gu)]
    expect(usages.length).toBeGreaterThanOrEqual(3)
    for (const [, value] of usages) {
      expect(value?.trim(), 'inert must be a non-empty string literal').toBe("'true'")
    }
  })

  it('writes explicit right-panel marker values and omits inactive fullscreen', () => {
    // Dock and open styles match string values. The fullscreen marker also serves
    // presence-based selectors written for the stock AppFrame.
    const source = readFileSync(new URL('../src/mobile-layout.ts', import.meta.url), 'utf8')
    const assignments = [...source.matchAll(/['"](data-open|data-rightbar-docked)['"]\s*:\s*([^,\n]+)/gu)]
    expect(assignments.length).toBeGreaterThanOrEqual(4)
    for (const [, marker, value] of assignments) {
      expect(value, `${marker} must be coerced to a string`).toMatch(/\?\s*'true'\s*:\s*'false'$/u)
    }
    expect(source).toContain("'data-rightbar-fullscreen': rightbarFullscreen ? 'true' : undefined")
  })

  it('suppresses the fixed whale toggle only while the right modal is open', () => {
    const source = readFileSync(new URL('../src/mobile-layout.ts', import.meta.url), 'utf8')
    expect(source).toContain("'data-right-modal': state.detailsOpen && !rightbarDocked")
    expect(source).toContain("state.detailsOpen && !rightbarDocked ? { inert: 'true', 'aria-hidden': true } : {}")
    expect(MOBILE_LAYOUT_STYLES).toContain('.dshm-drawer[data-right-modal=true]{display:none!important}')
  })

  it('keeps the narrow overlay drawer CSS untouched while docking the wide sidebar', () => {
    expect(MOBILE_LAYOUT_STYLES).toContain('.dshm-drawer{position:fixed')
    expect(MOBILE_LAYOUT_STYLES).toContain(`.dshm-shell[${WIDE_LAYOUT_ATTRIBUTE}="1"]{grid-template-columns:auto minmax(0,1fr)}`)
    expect(MOBILE_LAYOUT_STYLES).toContain(`.dshm-shell[${WIDE_LAYOUT_ATTRIBUTE}="1"] .dshm-main{grid-area:1/2;z-index:1}`)
    expect(MOBILE_LAYOUT_STYLES).toContain(`.dshm-shell[${WIDE_LAYOUT_ATTRIBUTE}="1"] .dshm-drawer{position:static`)
    expect(MOBILE_LAYOUT_STYLES).toContain(`.dshm-shell[${WIDE_LAYOUT_ATTRIBUTE}="1"] .dshm-drawer[data-open=true]{width:var(--dshm-sidebar-width,340px)`)
  })

  it('keeps a resting drawer free of transforms so stock fixed panels stay viewport-anchored', () => {
    // Issue #413: the sidebar's Cordis plugin panel is a stock `position:fixed`
    // surface whose own comment says fixed positioning exists so the sidebar's
    // overflow clip cannot cut it. A resting transform on the drawer's child made
    // that child the containing block for fixed descendants, so the open drawer
    // clipped the panel and the collapsed drawer left it floating over the page.
    // The slide must come from a keyframe animation instead, which ends without
    // leaving a transform behind.
    const drawerChild = /\.dshm-drawer>\*\{([^}]*)\}/u.exec(MOBILE_LAYOUT_STYLES)?.[1]
    expect(drawerChild).toBeDefined()
    expect(drawerChild).not.toContain('transform')
    expect(MOBILE_LAYOUT_STYLES).toContain(
      '@keyframes dshm-drawer-slide-open{from{transform:translateX(-6px)}to{transform:translateX(0)}}',
    )
    expect(MOBILE_LAYOUT_STYLES).toContain(
      '@keyframes dshm-drawer-slide-closed{from{transform:translateX(0)}to{transform:translateX(-6px)}}',
    )
    // A stock fixed surface inside the sidebar gets phone containment: viewport
    // width instead of the 420px desktop box, above our drawer/details layers but
    // below the stock floating slot layer (300), with a scrollable height cap.
    const selector = `.dshm-shell:not([${WIDE_LAYOUT_ATTRIBUTE}="1"]) [data-cordis-panel]`
    const start = MOBILE_LAYOUT_STYLES.indexOf(selector)
    expect(start).toBeGreaterThan(-1)
    const rule = MOBILE_LAYOUT_STYLES.slice(start, MOBILE_LAYOUT_STYLES.indexOf('}', start))
    expect(rule).toContain('position:fixed!important')
    expect(rule).toContain('inset:auto 8px max(8px,env(safe-area-inset-bottom)) 8px!important')
    expect(rule).toContain('max-width:min(420px,calc(100vw - 16px))!important')
    expect(rule).toContain('max-height:min(60vh,calc(100dvh - 96px))!important')
    expect(rule).toContain('overflow-y:auto!important')
    const zIndex = Number(/z-index:(\d+)/u.exec(rule)?.[1])
    expect(zIndex).toBeGreaterThan(80)
    expect(zIndex).toBeLessThan(300)
    // Reduced motion keeps the resting state transform-free by dropping the slide.
    expect(MOBILE_LAYOUT_STYLES).toContain('.dshm-drawer>*{animation:none!important}')
  })

  it('lets the wide conversation column outrank the static rail without passing the scrim', () => {
    // A plugin may mount its dialog inside the composer's own stacking context.
    // On a wide viewport the navigation rail is a static grid column, so it must
    // not outrank the conversation column and clip that dialog's left edge
    // (issue #309). The column still has to stay below the scrim so a modal shell
    // surface keeps dimming it, and the phone overlay drawer keeps its own layer.
    const wide = MOBILE_LAYOUT_STYLES.slice(MOBILE_LAYOUT_STYLES.indexOf(`.dshm-shell[${WIDE_LAYOUT_ATTRIBUTE}="1"]{grid-template-columns:auto minmax(0,1fr)}`),
      MOBILE_LAYOUT_STYLES.indexOf('@media(prefers-reduced-motion'))
    expect(wide).toContain(`.dshm-drawer{position:static;grid-area:1/1;box-shadow:none;z-index:auto}`)
    expect(wide).toContain(`.dshm-main{grid-area:1/2;z-index:1}`)
    const zOf = (selector: string): number => {
      const start = MOBILE_LAYOUT_STYLES.indexOf(selector)
      expect(start).toBeGreaterThan(-1)
      const rule = MOBILE_LAYOUT_STYLES.slice(start, MOBILE_LAYOUT_STYLES.indexOf('}', start))
      const parsed = /z-index:(\d+)/u.exec(rule)
      expect(parsed).not.toBeNull()
      return Number(parsed?.[1])
    }
    const conversation = zOf('.dshm-main{grid-area:1/2;')
    const scrim = zOf('.dshm-scrim{position:fixed;')
    const details = zOf('.dshm-details{position:fixed;')
    expect(conversation).toBe(1)
    expect(conversation).toBeLessThan(scrim)
    expect(scrim).toBeLessThan(details)
    // No private third-party class names are part of this contract.
    expect(MOBILE_LAYOUT_STYLES).not.toContain('lc-modal')
  })

  it('keeps its own chrome opaque when a skin makes the theme layers translucent', () => {
    // The drawer and the details panel sit above the conversation on a phone.
    // A skin may set --dsw-alias-bg-layer-1 translucent, or leave it unresolved,
    // which is invalid at computed-value time. Compositing the theme color over
    // the CSS Canvas system color keeps conversation text from bleeding through.
    for (const selector of ['.dshm-drawer{position:fixed', '.dshm-details{position:fixed']) {
      const start = MOBILE_LAYOUT_STYLES.indexOf(selector)
      expect(start).toBeGreaterThan(-1)
      const rule = MOBILE_LAYOUT_STYLES.slice(start, MOBILE_LAYOUT_STYLES.indexOf('}', start))
      expect(rule).toContain('background-color:Canvas')
      expect(rule).toContain('background-image:linear-gradient(var(--dsw-alias-bg-layer-1')
    }
    const navStart = MOBILE_LAYOUT_STYLES.indexOf('.dshm-panelNav{display:flex')
    const nav = MOBILE_LAYOUT_STYLES.slice(navStart, MOBILE_LAYOUT_STYLES.indexOf('}', navStart))
    expect(nav).toContain('background-color:Canvas')
    expect(nav).toContain('background-image:linear-gradient(var(--dsw-alias-bg-base')
  })

  it('sets a minimum editable font while preserving the content-font preference', () => {
    // Stock menus portal into document.body (model picker search, trigger
    // menus), outside .dshm-shell, so the 16px floor must scope from the body
    // itself or Safari still zooms those inputs and never zooms back.
    expect(MOBILE_LAYOUT_STYLES).toContain(
      'body:has(.dshm-shell) :is(input,textarea,[contenteditable=true],[contenteditable=plaintext-only],[contenteditable=""]){font-size:max(16px,1em,var(--dsh-content-font-size,1em))!important}',
    )
    expect(MOBILE_LAYOUT_STYLES).not.toContain('.dshm-shell :is(input,textarea,')
    expect(MOBILE_LAYOUT_STYLES).not.toContain('.dshm-shell textarea{font-size:16px}')
  })

  it('opens the wide sidebar by default without resetting explicit toggles', () => {
    const source = readFileSync(new URL('../src/mobile-layout.ts', import.meta.url), 'utf8')
    expect(source).toContain('sidebarOpen: viewportIsWide()')
    expect(source).toContain('sharedController ??= new MobileLayoutController()')
    expect(source).toContain('if (viewportIsWide()) return')
    expect(source).toContain('isMobileScrimOpen(state.sidebarOpen, state.detailsOpen && !rightbarDocked, wideViewport)')
    expect(source).toContain("'aria-hidden': !scrimOpen")
    expect(source).toContain('tabIndex: scrimOpen ? 0 : -1')
  })

  it('projects the current session title into the browser tab like the stock layout', () => {
    const source = readFileSync(new URL('../src/mobile-layout.ts', import.meta.url), 'utf8')
    expect(source).toContain('document.title = `${sessionTitle} — ${productTitle}`')
    expect(source).toContain('return () => { document.title = productTitle }')
  })

  it('exposes legacy dsh-web pane anchors so community center-column plugins can mount', () => {
    const source = readFileSync(new URL('../src/mobile-layout.ts', import.meta.url), 'utf8')
    expect(source).toContain("'data-pane': 'conversation'")
    expect(source).toContain("'data-pane': 'sidebar'")
    expect(source).toContain("'data-sidebar-collapsed': ''")
    expect(MOBILE_LAYOUT_STYLES).toContain('.dshm-main{grid-area:1/1;position:relative;')
  })

  it('opens the command menu without summoning the mobile soft keyboard', () => {
    // The composer focuses its editor on purpose when the Add menu opens, so the
    // phone withholds the IME instead of moving that focus: blurring it made the
    // tap feel dead, and a mousedown-only listener never ran on a finger tap.
    const source = readFileSync(new URL('../src/mobile-layout.ts', import.meta.url), 'utf8')
    expect(source).toContain("document.addEventListener('pointerdown', applyComposerImePolicy, true)")
    expect(source).toContain("document.removeEventListener('pointerdown', applyComposerImePolicy, true)")
    expect(source).toContain("editor.setAttribute('inputmode', 'none')")
    expect(source).toContain("target.matches('input,textarea') || target.isContentEditable")
    expect(source).toContain("active.matches('input,textarea') || active.isContentEditable")
    expect(source).not.toContain('suppressCommandAutofocus')
  })

  it('shares panelInfo between the root hook and layout service', () => {
    const restore = stubClientGlobals()
    try {
      const cleanups: Array<() => void> = []
      const mainEntries: Array<{ options: { key?: string } }> = [{ options: { key: 'alpha' } }]
      let notifyMainEntries = (): void => {}
      let root: { children: Record<string, { kind: string; scope: string }> } | undefined
      let rootComponent: ((props: Record<string, never>) => unknown) | undefined
      let contribution: { hooks: { panelInfo: { getSnapshot: () => { activePanelId: string | null }, subscribe: (listener: () => void) => () => void } } } | undefined
      let layout: {
        panelInfo: { getSnapshot: () => { activePanelId: string | null }, subscribe: (listener: () => void) => () => void }
        selectPanel: (id: string | null) => void
        retainMainPanels: (ids: readonly string[]) => void
        openRightbar: (track?: boolean, fullscreen?: boolean) => void
        closeRightbar: () => void
        beginNavigation: () => AbortSignal
      } | undefined
      let mobileController: { getSnapshot: () => { detailsOpen: boolean } } | undefined
      let sidebarRightService: unknown
      const get = vi.fn((name: string): unknown => name === 'sidebarRight' ? sidebarRightService : undefined)
      const ctx = {
        effect: (effect: () => void | (() => void)) => {
          const cleanup = effect()
          if (typeof cleanup === 'function') cleanups.push(cleanup)
        },
        get,
        on: () => () => {},
        reflect: { provide: (name: string, value: unknown) => {
          if (name !== 'layout') return () => {}
          layout = value as typeof layout
          mobileController = value as typeof mobileController
          return () => {}
        } },
        slots: {
          register: (options: Record<string, unknown>, component: unknown) => {
            root = options as typeof root
            rootComponent = component as typeof rootComponent
            return () => {}
          },
          provideRoot: (value: unknown) => { contribution = value as typeof contribution; return () => {} },
          entries: (name: string) => name === 'main' ? mainEntries : [],
          subscribe: (name: string, listener: () => void) => {
            if (name === 'main') notifyMainEntries = listener
            return () => { notifyMainEntries = () => {} }
          },
        },
        theme: { getTheme: () => ({ active: { colorScheme: 'light' as const, tokens: {} } }) },
      }
      applyMobileLayout(ctx as never)

      // The conversation panel moved into this keyed slot in DSH 0.1.5.
      expect(root?.children.main?.kind).toBe('keyed')
      expect(root?.children.main?.scope).toBe('root')
      expect(Object.keys(root?.children ?? {})).toContain('conversation')
      expect(root?.children.rightbar).toEqual({ kind: 'single', scope: 'root' })

      // Missing this hook fails assembly for every usePanelInfo registration.
      const panelInfo = contribution?.hooks.panelInfo
      expect(panelInfo).toBeDefined()
      expect(panelInfo?.getSnapshot()).toEqual({ activePanelId: null })
      expect(layout?.panelInfo).toBe(panelInfo)

      const seen: Array<{ activePanelId: string | null }> = []
      panelInfo?.subscribe(() => { seen.push(panelInfo.getSnapshot()) })
      layout?.selectPanel('alpha')
      mainEntries.splice(0, mainEntries.length, { options: { key: 'beta' } })
      // Validation reads the live registry instead of waiting for its batched
      // subscription notification.
      layout?.selectPanel('beta')
      expect(() => { layout?.selectPanel('missing') }).toThrow('main panel "missing" is not registered')
      mainEntries.splice(0)
      notifyMainEntries()
      expect(seen).toEqual([{ activePanelId: 'alpha' }, { activePanelId: 'beta' }, { activePanelId: null }])

      // DSH 0.1.7-rc.2 client plugins read the same store off the layout
      // service member (ctx.layout.panelInfo), the way the official
      // LayoutController exposes it. Without the member plugin-manager fails
      // activation on the dedicated frontend and open-in-app's shortcut
      // target throws at invocation time.
      const servicePanelInfo = layout?.panelInfo
      expect(servicePanelInfo).toBeDefined()
      expect(servicePanelInfo?.getSnapshot()).toEqual({ activePanelId: null })
      const serviceSeen: Array<{ activePanelId: string | null }> = []
      const disposeServicePanelListener = servicePanelInfo?.subscribe(() => {
        serviceSeen.push(servicePanelInfo.getSnapshot())
      })
      mainEntries.splice(0, mainEntries.length, { options: { key: 'gamma' } })
      layout?.selectPanel('gamma')
      expect(serviceSeen).toEqual([{ activePanelId: 'gamma' }])
      expect(typeof disposeServicePanelListener).toBe('function')
      disposeServicePanelListener?.()

      // The right panel (dsh-better-sidebar and friends) drives the drawer
      // through these two; without them syncPresentation throws.
      expect(typeof layout?.openRightbar).toBe('function')
      expect(typeof layout?.closeRightbar).toBe('function')
      layout?.openRightbar(true, false)
      expect(mobileController?.getSnapshot()).toMatchObject({ detailsOpen: true })
      layout?.closeRightbar()
      expect(mobileController?.getSnapshot()).toMatchObject({ detailsOpen: false })
      expect(get).not.toHaveBeenCalled()

      // The optional service is registered after the layout, so the scrim's
      // callback must discover it when the user acts rather than at boot.
      layout?.openRightbar(true, false)
      const frameElement = rootComponent?.({}) as { props: { requestDetailsClose: () => void } }
      const toggleExpanded = vi.fn()
      sidebarRightService = { isExpanded: () => true, toggleExpanded }
      frameElement.props.requestDetailsClose()
      expect(get).toHaveBeenCalledWith('sidebarRight')
      expect(toggleExpanded).toHaveBeenCalledOnce()
      expect(mobileController?.getSnapshot()).toMatchObject({ detailsOpen: false })

      // The new-session button goes startSession -> openWorkspace ->
      // ctx.layout.beginNavigation(); a missing method made it silently no-op.
      const first = layout?.beginNavigation()
      const second = layout?.beginNavigation()
      expect(first).toBeInstanceOf(AbortSignal)
      expect(first?.aborted).toBe(true)
      expect(second?.aborted).toBe(false)
      expect(AbortSignal.any([second as AbortSignal]).aborted).toBe(false)

      for (const cleanup of cleanups.reverse()) cleanup()
      expect(second?.aborted).toBe(true)

      const source = readFileSync(new URL('../src/mobile-layout.ts', import.meta.url), 'utf8')
      expect(source).toContain("entryKey: state.panelInfo.activePanelId ?? 'conversation'")
      expect(source).toContain("fallback: props.renderSlot('conversation', {})")
      expect(source).toContain("hasSession ? props.renderSlot('details', {}) : undefined")
      expect(source).toContain('disposePanelInfo()')
      // A phone-width viewport must still report room: reporting false makes
      // RightbarSeat collapse the surface right after it opens.
      expect(source).toContain('canShow: true')
      expect(source).not.toContain('canShow: window.innerWidth >=')
      expect(source).toContain("ctx.get('sidebarRight')")
      expect(source).toContain("export const inject: readonly string[] = ['slots', 'theme']")
      expect(source).not.toMatch(/export const inject[^\n]*sidebarRight/u)
    } finally {
      restore()
    }
  })

  it('consumes native Back one visible mobile layer at a time', () => {
    const viewport = { wide: false }
    const restore = stubClientGlobals(viewport)
    const cleanups: Array<() => void> = []
    const toggleExpanded = vi.fn()
    let layout: {
      getSnapshot: () => { sidebarOpen: boolean; detailsOpen: boolean; panelInfo: { activePanelId: string | null } }
      closeRightbar: () => void
      openRightbar: (track?: boolean, fullscreen?: boolean) => void
      selectPanel: (id: string | null) => void
      toggleSidebar: () => void
    } | undefined
    const dispose = (): void => {
      for (const cleanup of cleanups.reverse()) cleanup()
      cleanups.length = 0
    }
    const back = (cancelable = true): Event => {
      const event = new Event('dsh-mobile:native-back', { cancelable })
      window.dispatchEvent(event)
      return event
    }
    try {
      applyMobileLayout({
        effect: (effect: () => void | (() => void)) => {
          const cleanup = effect()
          if (typeof cleanup === 'function') cleanups.push(cleanup)
        },
        get: () => ({ isExpanded: () => true, toggleExpanded }),
        on: () => () => {},
        reflect: { provide: (name: string, value: unknown) => {
          if (name === 'layout') layout = value as typeof layout
          return () => {}
        } },
        slots: {
          register: () => () => {},
          entries: (name: string) => name === 'main' ? [{ options: { key: 'alpha' } }] : [],
          subscribe: () => () => {},
        },
        theme: { getTheme: () => ({ active: { colorScheme: 'light' as const, tokens: {} } }) },
      } as never)
      const controller = layout
      expect(controller).toBeDefined()
      controller?.closeRightbar()
      controller?.selectPanel(null)
      if (controller?.getSnapshot().sidebarOpen) controller.toggleSidebar()
      controller?.selectPanel('alpha')
      controller?.toggleSidebar()
      controller?.openRightbar(true, false)

      const claimed = new Event('dsh-mobile:native-back', { cancelable: true })
      claimed.preventDefault()
      window.dispatchEvent(claimed)
      expect(controller?.getSnapshot()).toMatchObject({ detailsOpen: true, sidebarOpen: true })
      expect(back(false).defaultPrevented).toBe(false)
      expect(controller?.getSnapshot()).toMatchObject({ detailsOpen: true, sidebarOpen: true })

      expect(back().defaultPrevented).toBe(true)
      expect(toggleExpanded).toHaveBeenCalledOnce()
      expect(controller?.getSnapshot()).toMatchObject({
        detailsOpen: false, sidebarOpen: true, panelInfo: { activePanelId: 'alpha' },
      })

      expect(back().defaultPrevented).toBe(true)
      expect(controller?.getSnapshot()).toMatchObject({ sidebarOpen: false, panelInfo: { activePanelId: 'alpha' } })

      expect(back().defaultPrevented).toBe(true)
      expect(controller?.getSnapshot().panelInfo.activePanelId).toBeNull()

      expect(back().defaultPrevented).toBe(false)

      controller?.toggleSidebar()
      viewport.wide = true
      expect(back().defaultPrevented).toBe(false)
      expect(controller?.getSnapshot().sidebarOpen).toBe(true)
      viewport.wide = false
      expect(back().defaultPrevented).toBe(true)
      expect(controller?.getSnapshot().sidebarOpen).toBe(false)

      controller?.selectPanel('alpha')
      dispose()
      expect(back().defaultPrevented).toBe(false)
      expect(controller?.getSnapshot().panelInfo.activePanelId).toBe('alpha')
    } finally {
      viewport.wide = false
      layout?.selectPanel(null)
      layout?.closeRightbar()
      if (layout?.getSnapshot().sidebarOpen) layout.toggleSidebar()
      dispose()
      restore()
    }
  })

  it('opens the sidebar on Back when opted in and preserves the 1500ms exit window', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    const viewport = { wide: false }
    const restore = stubClientGlobals(viewport)
    const bus = new EventTarget()
    const storageMap = new Map<string, string>()
    const globals = globalThis as Record<string, unknown>
    const previous = new Map<string, PropertyDescriptor | undefined>()
    const defineGlobal = (key: string, value: unknown): void => {
      previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
      Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
    }
    defineGlobal('addEventListener', bus.addEventListener.bind(bus))
    defineGlobal('removeEventListener', bus.removeEventListener.bind(bus))
    defineGlobal('dispatchEvent', bus.dispatchEvent.bind(bus))
    defineGlobal('localStorage', {
      getItem: (key: string) => storageMap.get(key) ?? null,
      setItem: (key: string, value: string) => { storageMap.set(key, value) },
    })
    const cleanups: Array<() => void> = []
    let layout: {
      getSnapshot: () => { sidebarOpen: boolean; detailsOpen: boolean; panelInfo: { activePanelId: string | null } }
      closeRightbar: () => void
      selectPanel: (id: string | null) => void
      toggleSidebar: () => void
    } | undefined
    const dispose = (): void => {
      for (const cleanup of cleanups.reverse()) cleanup()
      cleanups.length = 0
    }
    const back = (): Event => {
      const event = new Event('dsh-mobile:native-back', { cancelable: true })
      window.dispatchEvent(event)
      return event
    }
    // At-target EventTarget listeners run in registration order rather than
    // true DOM capture-before-bubble order, so register the higher-priority
    // overlay listener before applyMobileLayout to simulate a pre-layout consumer.
    let earlierOverlayMode: 'off' | 'prevent' | 'stop-and-notify' = 'off'
    const earlierOverlay = (event: Event): void => {
      if (earlierOverlayMode === 'off') return
      event.preventDefault()
      if (earlierOverlayMode === 'stop-and-notify') {
        event.stopImmediatePropagation()
        notifyNativeBackConsumed(window)
      }
    }
    window.addEventListener('dsh-mobile:native-back', earlierOverlay)
    try {
      applyMobileLayout({
        effect: (effect: () => void | (() => void)) => {
          const cleanup = effect()
          if (typeof cleanup === 'function') cleanups.push(cleanup)
        },
        get: () => ({ isExpanded: () => true, toggleExpanded: vi.fn() }),
        on: () => () => {},
        reflect: { provide: (name: string, value: unknown) => {
          if (name === 'layout') layout = value as typeof layout
          return () => {}
        } },
        slots: {
          register: () => () => {},
          entries: (name: string) => name === 'main' ? [{ options: { key: 'alpha' } }] : [],
          subscribe: () => () => {},
        },
        theme: { getTheme: () => ({ active: { colorScheme: 'light' as const, tokens: {} } }) },
      } as never)
      const controller = layout
      expect(controller).toBeDefined()
      controller?.closeRightbar()
      controller?.selectPanel(null)
      if (controller?.getSnapshot().sidebarOpen) controller.toggleSidebar()

      // Disabled by default: Back passes through.
      expect(back().defaultPrevented).toBe(false)
      expect(controller?.getSnapshot().sidebarOpen).toBe(false)

      // A saved preference must not intercept Back on another host.
      writeBackOpensDrawerEnabled(true)
      expect(back().defaultPrevented).toBe(false)
      expect(controller?.getSnapshot().sidebarOpen).toBe(false)
      Object.assign(window, { __DSH_MOBILE_NATIVE__: {}, navigator: { userAgent: 'Android' } })
      // Enabled: Back opens the sidebar; closing with Back arms the 1500ms exit window.
      expect(back().defaultPrevented).toBe(true)
      expect(controller?.getSnapshot().sidebarOpen).toBe(true)
      expect(back().defaultPrevented).toBe(true)
      expect(controller?.getSnapshot().sidebarOpen).toBe(false)

      // Second Back within 1500ms passes through unclaimed.
      vi.advanceTimersByTime(1000)
      expect(back().defaultPrevented).toBe(false)
      expect(controller?.getSnapshot().sidebarOpen).toBe(false)

      // Independently verify timeout expiry at the layout layer: arm the window
      // by closing the sidebar with Back, advance a full 1500ms without an
      // intermediate Back press, and confirm Back opens the sidebar again.
      expect(back().defaultPrevented).toBe(true)
      expect(controller?.getSnapshot().sidebarOpen).toBe(true)
      expect(back().defaultPrevented).toBe(true)
      expect(controller?.getSnapshot().sidebarOpen).toBe(false)
      vi.advanceTimersByTime(1500)
      expect(back().defaultPrevented).toBe(true)
      expect(controller?.getSnapshot().sidebarOpen).toBe(true)

      // Reopening the sidebar manually clears any armed exit window.
      expect(back().defaultPrevented).toBe(true)
      expect(controller?.getSnapshot().sidebarOpen).toBe(false)
      controller?.toggleSidebar()
      controller?.toggleSidebar()
      vi.advanceTimersByTime(500)
      expect(back().defaultPrevented).toBe(true)
      expect(controller?.getSnapshot().sidebarOpen).toBe(true)

      // Wide viewport leaves Back unclaimed.
      controller?.toggleSidebar()
      viewport.wide = true
      expect(back().defaultPrevented).toBe(false)
      expect(controller?.getSnapshot().sidebarOpen).toBe(false)

      // Viewport resize round-trip (narrow -> wide -> narrow) within 1.5s without controller updates clears the exit window.
      viewport.wide = false
      window.dispatchEvent(new Event('resize'))
      expect(back().defaultPrevented).toBe(true)
      expect(controller?.getSnapshot().sidebarOpen).toBe(true)
      expect(back().defaultPrevented).toBe(true)
      expect(controller?.getSnapshot().sidebarOpen).toBe(false)
      vi.advanceTimersByTime(300)
      viewport.wide = true
      window.dispatchEvent(new Event('resize'))
      vi.advanceTimersByTime(200)
      viewport.wide = false
      window.dispatchEvent(new Event('resize'))
      expect(back().defaultPrevented).toBe(true)
      expect(controller?.getSnapshot().sidebarOpen).toBe(true)

      // Higher-priority overlay consuming Back within 1.5s clears the exit window.
      expect(back().defaultPrevented).toBe(true)
      expect(controller?.getSnapshot().sidebarOpen).toBe(false)
      vi.advanceTimersByTime(200)
      earlierOverlayMode = 'prevent'
      expect(back().defaultPrevented).toBe(true)
      expect(controller?.getSnapshot().sidebarOpen).toBe(false)
      earlierOverlayMode = 'off'
      vi.advanceTimersByTime(200)
      expect(back().defaultPrevented).toBe(true)
      expect(controller?.getSnapshot().sidebarOpen).toBe(true)

      // Stopped propagation with notifyNativeBackConsumed also clears the exit window.
      expect(back().defaultPrevented).toBe(true)
      expect(controller?.getSnapshot().sidebarOpen).toBe(false)
      vi.advanceTimersByTime(200)
      earlierOverlayMode = 'stop-and-notify'
      expect(back().defaultPrevented).toBe(true)
      expect(controller?.getSnapshot().sidebarOpen).toBe(false)
      earlierOverlayMode = 'off'
      vi.advanceTimersByTime(200)
      expect(back().defaultPrevented).toBe(true)
      expect(controller?.getSnapshot().sidebarOpen).toBe(true)

      // Reset cleanly before checking toggle-off pass-through.
      controller?.toggleSidebar()

      // Toggling the setting off restores pass-through immediately.
      viewport.wide = false
      writeBackOpensDrawerEnabled(false)
      expect(back().defaultPrevented).toBe(false)
    } finally {
      window.removeEventListener('dsh-mobile:native-back', earlierOverlay)
      viewport.wide = false
      writeBackOpensDrawerEnabled(false)
      resetBackOpensDrawerEnabled()
      layout?.selectPanel(null)
      layout?.closeRightbar()
      if (layout?.getSnapshot().sidebarOpen) layout.toggleSidebar()
      dispose()
      for (const [key, descriptor] of previous) {
        if (descriptor === undefined) delete globals[key]
        else Object.defineProperty(globalThis, key, descriptor)
      }
      restore()
      vi.useRealTimers()
    }
  })

  it('closes the narrow overlay drawer when a sidebar panel row is selected', () => {
    // Selecting Plugins (or any sidebar.panellist row) renders the panel in the
    // center column, which the open overlay drawer covers; the selection must
    // dismiss the drawer the way a session-row navigation does.
    const viewport = { wide: false }
    const restore = stubClientGlobals(viewport)
    const cleanups: Array<() => void> = []
    let layout: {
      getSnapshot: () => { sidebarOpen: boolean; panelInfo: { activePanelId: string | null } }
      selectPanel: (id: string | null) => void
      toggleSidebar: () => void
    } | undefined
    const dispose = (): void => {
      for (const cleanup of cleanups.reverse()) cleanup()
      cleanups.length = 0
    }
    try {
      applyMobileLayout({
        effect: (effect: () => void | (() => void)) => {
          const cleanup = effect()
          if (typeof cleanup === 'function') cleanups.push(cleanup)
        },
        get: () => undefined,
        on: () => () => {},
        reflect: { provide: (name: string, value: unknown) => {
          if (name === 'layout') layout = value as typeof layout
          return () => {}
        } },
        slots: {
          register: () => () => {},
          entries: (name: string) => name === 'main'
            ? [{ options: { key: 'alpha' } }, { options: { key: 'beta' } }]
            : [],
          subscribe: () => () => {},
        },
        theme: { getTheme: () => ({ active: { colorScheme: 'light' as const, tokens: {} } }) },
      } as never)
      const controller = layout
      expect(controller).toBeDefined()
      controller?.selectPanel(null)
      if (controller?.getSnapshot().sidebarOpen) controller.toggleSidebar()

      controller?.toggleSidebar()
      expect(controller?.getSnapshot().sidebarOpen).toBe(true)
      controller?.selectPanel('alpha')
      expect(controller?.getSnapshot()).toMatchObject({ sidebarOpen: false, panelInfo: { activePanelId: 'alpha' } })

      // Re-tapping the active row while the drawer covers the panel still means
      // "take me there", so the drawer dismisses without changing the panel.
      controller?.toggleSidebar()
      controller?.selectPanel('alpha')
      expect(controller?.getSnapshot()).toMatchObject({ sidebarOpen: false, panelInfo: { activePanelId: 'alpha' } })

      // An unregistered id stays a validation throw and never dismisses the drawer.
      controller?.toggleSidebar()
      expect(() => controller?.selectPanel('missing')).toThrow('main panel "missing" is not registered')
      expect(controller?.getSnapshot().sidebarOpen).toBe(true)
      controller?.toggleSidebar()

      // A docked desktop sidebar (>=900px) survives panel selection.
      viewport.wide = true
      controller?.toggleSidebar()
      controller?.selectPanel('beta')
      expect(controller?.getSnapshot()).toMatchObject({ sidebarOpen: true, panelInfo: { activePanelId: 'beta' } })
    } finally {
      viewport.wide = false
      layout?.selectPanel(null)
      if (layout?.getSnapshot().sidebarOpen) layout.toggleSidebar()
      dispose()
      restore()
    }
  })

  it('exposes a one-tap return from a main panel on narrow screens', () => {
    // A selected main panel (Plugins, Schedules) replaces the conversation and
    // stock ships no close control for it; the frame must offer the same
    // one-tap exit the Settings modal has, without touching stock surfaces.
    const source = readFileSync(new URL('../src/mobile-layout.ts', import.meta.url), 'utf8')
    expect(source).toContain('messages.backToConversation')
    expect(source).toContain('props.controller.selectPanel(null)')
    expect(source).toMatch(/panelInfo\.activePanelId !== null && !wideViewport/)
    expect(MOBILE_LAYOUT_STYLES).toContain('.dshm-panelBack{')
    expect(MOBILE_LAYOUT_STYLES).toMatch(/\.dshm-panelBack\{[^}]*min-height:48px/)
    expect(MOBILE_LAYOUT_STYLES).toMatch(/\.dshm-panelNav\{[^}]*flex-shrink:0/)
    expect(MOBILE_LAYOUT_STYLES).toMatch(/\.dshm-mainContent\{[^}]*flex:1/)
    expect(MOBILE_LAYOUT_STYLES).not.toMatch(/\.dshm-panelBack\{[^}]*position:(?:absolute|fixed)/)
    // Keyboard users on a narrow desktop need a visible focus ring too.
    expect(MOBILE_LAYOUT_STYLES).toMatch(/\.dshm-panelBack:focus-visible\{[^}]*outline/)
    for (const language of ['en', 'zh', 'it'] as const) {
      expect(MOBILE_LAYOUT_MESSAGES[language].backToConversation).not.toBe('')
    }
  })

  it('keeps the legacy layout usable when the renderer cannot publish root hooks', () => {
    const restore = stubClientGlobals()
    const cleanups: Array<() => void> = []
    try {
      expect(() => { applyMobileLayout({
        effect: (effect: () => void | (() => void)) => {
          const cleanup = effect()
          if (typeof cleanup === 'function') cleanups.push(cleanup)
        },
        get: () => undefined,
        on: () => () => {},
        reflect: { provide: () => () => {} },
        slots: {
          register: () => () => {},
          entries: () => [],
          subscribe: () => () => {},
        },
        theme: { getTheme: () => ({ active: { colorScheme: 'light' as const, tokens: {} } }) },
      } as never) }).not.toThrow()
    } finally {
      for (const cleanup of cleanups.reverse()) cleanup()
      restore()
    }
  })

  it('fails closed when the upstream page cannot identify one layout module', () => {
    expect(() => rewriteMobileIndex(index([]))).toThrow('no unique layout module')
    expect(() => rewriteMobileIndex('<html></html>')).toThrow('no boot manifest')
  })

  it('fails closed when the stock layout dependency contract changes', () => {
    expect(() => rewriteMobileIndex(index([
      { id: '@deepseek-ai/dsh-client-ui-layout', url: '/layout.js', rev: 'layout', inject: ['new-runtime'] },
    ]))).toThrow('unsupported dependencies')
  })
})

const layoutId = '@deepseek-ai/dsh-client-ui-layout'
const chartLayoutInject = ['@deepseek-ai/dsh-client-locale', rendererModule, '@deepseek-ai/dsh-client-ui-session', '@deepseek-ai/dsh-client-ui-theme']

function batchedIndex(ids: string[]): string {
  const others = ids
    .filter(id => id !== layoutId)
    .map(id => ({ id, url: `/plugins/${id}.js`, rev: 'r' }))
  const layout = { id: layoutId, url: '/plugins/layout.js', rev: 'rl', inject: chartLayoutInject }
  const entries = [...others, layout]
  const graph = {
    rev: 'stock',
    entries,
    batches: [{ phase: 'application', url: '/plugins/application.js', rev: 'stock-batch', entries: entries.map(entry => entry.id) }],
  }
  return `<!doctype html><html><head><script>globalThis["__DSH_BOOT__"] = ${JSON.stringify(graph)};</script></head><body></body></html>`
}

function exclusionIndex(extra: BootEntry[] = [], separate: string[] = []): string {
  const base: BootEntry[] = [
    { id: 'bootstrap', url: '/plugins/bootstrap.js', rev: 'bootstrap' },
    { id: '@deepseek-ai/dsh-client-runtime', url: '/plugins/runtime.js', rev: 'runtime' },
    { id: '@deepseek-ai/dsh-client-ui-theme', url: '/plugins/theme.js', rev: 'theme' },
    { id: connectionModule, url: '/plugins/connection.js', rev: 'connection' },
    { id: layoutId, url: '/plugins/layout.js', rev: 'layout', inject: ['@deepseek-ai/dsh-client-runtime', '@deepseek-ai/dsh-client-ui-theme'] },
    { id: 'dsh-mobile', url: '/plugins/dsh-mobile.js', rev: 'mobile', inject: [connectionModule, '@deepseek-ai/dsh-client-ui-sidebar'] },
  ]
  const entries = [...base, ...extra]
  const graph = {
    rev: 'stock',
    entries,
    batches: [
      { phase: 'bootstrap', url: '/plugins/bootstrap-batch.js', rev: 'bootstrap-batch', entries: ['bootstrap'] },
      { phase: 'application', url: '/plugins/application.js', rev: 'app-batch', entries: entries.map(entry => entry.id).filter(id => id !== 'bootstrap' && !separate.includes(id)) },
      ...(separate.length > 0 ? [{ phase: 'application', url: '/plugins/separate.js', rev: 'separate-batch', entries: separate }] : []),
    ],
  }
  const preloads = graph.batches.filter(batch => batch.phase === 'application')
    .map(batch => `<link rel="preload" as="script" href="${batch.url}">`).join('')
  return `<!doctype html><html><head><link rel="preload" as="image" href="/unrelated.png">${preloads}<script src="/plugins/bootstrap-batch.js"></script><script>globalThis["__DSH_BOOT__"] = ${JSON.stringify(graph)};</script></head><body></body></html>`
}

function parsedBoot(html: string): { rev: string; entries: BootEntry[]; batches: { phase: string; url: string; entries: string[] }[] } {
  return JSON.parse(extractBootManifestJson(html)) as { rev: string; entries: BootEntry[]; batches: { phase: string; url: string; entries: string[] }[] }
}

describe('optional mobile client module exclusion', () => {
  const leaf: BootEntry = { id: '@example/leaf', url: '/plugins/leaf.js', rev: 'leaf' }

  it('keeps the default graph and removes selected entries before forming batches and revision', () => {
    const html = exclusionIndex([leaf, { id: '@example/solo', url: '/plugins/solo.js', rev: 'solo' }], ['@example/solo'])
    const original = parsedBoot(rewriteMobileIndex(html))
    const selected = parsedBoot(rewriteMobileIndex(html, ['@example/leaf', '@example/solo']))
    expect(original.entries.map(entry => entry.id)).toContain('@example/leaf')
    expect(selected.entries.map(entry => entry.id)).not.toContain('@example/leaf')
    expect(selected.entries.map(entry => entry.id)).not.toContain('@example/solo')
    expect(selected.batches.flatMap(batch => batch.entries)).not.toContain('@example/leaf')
    expect(selected.batches.flatMap(batch => batch.entries)).not.toContain('@example/solo')
    expect(selected.batches.some(batch => batch.url === '/plugins/separate.js')).toBe(false)
    expect(rewriteMobileIndex(html, ['@example/leaf', '@example/solo'])).not.toContain('href="/plugins/application.js"')
    expect(rewriteMobileIndex(html, ['@example/leaf', '@example/solo'])).not.toContain('href="/plugins/separate.js"')
    expect(rewriteMobileIndex(html, ['@example/leaf', '@example/solo'])).toContain('<link rel="preload" as="image" href="/unrelated.png">')
    expect(rewriteMobileIndex(html, ['@example/leaf', '@example/solo'])).toContain('<script src="/plugins/bootstrap-batch.js"></script>')
    expect(selected.rev).not.toBe(original.rev)
    const plan = parseMobileBootPlan(html, ['@example/leaf', '@example/solo'])
    expect(plan.planEntries?.map(entry => entry.id)).not.toContain('@example/leaf')
  })

  it('rejects missing, core, immediate, and bootstrap modules', () => {
    const html = exclusionIndex([leaf, { id: '@example/urgent', url: '/plugins/urgent.js', rev: 'urgent', immediately: true }])
    for (const id of [layoutId, connectionModule, 'dsh-mobile', '@example/urgent', 'bootstrap']) {
      expect(() => rewriteMobileIndex(html, [id])).toThrow(`module ${id} is required for mobile boot or belongs to a bootstrap batch`)
    }
    expect(() => rewriteMobileIndex(html, ['@example/missing'])).toThrow('module @example/missing is not installed')
    expect(() => rewriteMobileIndex(html, ['@example/leaf', '@example/leaf'])).toThrow('duplicate module ids')
  })

  it('rejects exclusions still required by a retained inject or external edge', () => {
    const injected: BootEntry = { id: '@example/inject-consumer', url: '/plugins/inject.js', rev: 'inject', inject: [leaf.id] }
    const external: BootEntry = { id: '@example/external-consumer', url: '/plugins/external.js', rev: 'external', external: [`${leaf.id}/client`] }
    expect(() => rewriteMobileIndex(exclusionIndex([leaf, injected]), [leaf.id])).toThrow(`module ${injected.id} still depends on excluded module ${leaf.id}`)
    expect(() => rewriteMobileIndex(exclusionIndex([leaf, external]), [leaf.id])).toThrow(`module ${external.id} still depends on excluded module ${leaf.id}`)
    const selected = parsedBoot(rewriteMobileIndex(exclusionIndex([leaf, injected, external]), [leaf.id, injected.id, external.id]))
    expect(selected.entries.map(entry => entry.id)).not.toContain(leaf.id)
  })

  it('reassembles a second application batch when an excluded module shares it with retained modules', () => {
    const html = exclusionIndex([leaf, { id: '@example/other', url: '/plugins/other.js', rev: 'other' }], [leaf.id, '@example/other'])
    const output = rewriteMobileIndex(html, [leaf.id])
    const graph = parsedBoot(output)
    expect(graph.entries.map(entry => entry.id)).not.toContain(leaf.id)
    expect(graph.batches.flatMap(batch => batch.entries)).toContain('@example/other')
    expect(graph.batches.flatMap(batch => batch.entries)).not.toContain(leaf.id)
    expect(graph.batches.filter(batch => batch.url.startsWith('/mobile-access/mobile-boot/'))).toHaveLength(2)
    expect(output).not.toContain('href="/plugins/separate.js"')
    expect((output.match(/<link rel="preload" as="script" href="\/mobile-access\/mobile-boot\//gu) ?? [])).toHaveLength(2)
  })

  it('can omit document preview with its dependent Open In entry across application batches', () => {
    const documentPreview = '@deepseek-ai/dsh-client-ui-sidebar-documentpreview'
    const openInApp = '@deepseek-ai/dsh-client-ui-open-in-app'
    const html = exclusionIndex([
      { id: documentPreview, url: '/plugins/document-preview.js', rev: 'preview' },
      { id: openInApp, url: '/plugins/open-in-app.js', rev: 'open', inject: [documentPreview] },
      { id: '@example/retained', url: '/plugins/retained.js', rev: 'retained' },
    ], [openInApp, '@example/retained'])
    expect(() => rewriteMobileIndex(html, [documentPreview])).toThrow(`module ${openInApp} still depends on excluded module ${documentPreview}`)
    const output = rewriteMobileIndex(html, [documentPreview, openInApp])
    const graph = parsedBoot(output)
    expect(graph.entries.map(entry => entry.id)).not.toContain(documentPreview)
    expect(graph.entries.map(entry => entry.id)).not.toContain(openInApp)
    expect(graph.entries.map(entry => entry.id)).toContain('@example/retained')
    expect(graph.batches.flatMap(batch => batch.entries)).toContain('@example/retained')
    expect(output).not.toContain('href="/plugins/application.js"')
    expect(output).not.toContain('href="/plugins/separate.js"')
  })

  it('rewrites an entity-escaped application preload to the actual mobile batch', () => {
    const html = exclusionIndex([leaf]).replaceAll('/plugins/application.js', '/plugins/application.js?a=1&amp;b=2')
      .replace('"url":"/plugins/application.js?a=1&amp;b=2"', '"url":"/plugins/application.js?a=1&b=2"')
    const output = rewriteMobileIndex(html, [leaf.id])
    expect(output).not.toContain('href="/plugins/application.js?a=1&amp;b=2"')
    expect(output).toMatch(/<link rel="preload" as="script" href="\/mobile-access\/mobile-boot\/[a-f\d]{64}\.js">/u)
  })

  it('requires a complete batched graph when exclusion is selected', () => {
    expect(() => rewriteMobileIndex(index([{ id: layoutId, url: '/layout.js', rev: 'layout', inject: ['@deepseek-ai/dsh-client-runtime', '@deepseek-ai/dsh-client-ui-theme'] }]), [leaf.id]))
      .toThrow('this DSH version has no batched boot manifest')
  })
})

describe('mobile boot batch chunking', () => {
  it('merges every entry into one batch when no sizes are provided', () => {
    const plan = parseMobileBootPlan(batchedIndex(['a', 'b']))
    expect(plan.planEntries).toBeDefined()
    const split = splitMobileBootBatch(plan.planEntries!, new Map(), new Set())
    expect(split.plans).toHaveLength(1)
    expect(split.rows).toHaveLength(1)
    expect(split.rows[0]!.url).toMatch(/^\/mobile-access\/mobile-boot\/[a-f\d]{64}\.js$/u)
    expect(split.rows[0]!.entries).toEqual(expect.arrayContaining(['a', 'b', layoutId]))
  })

  it('passes an entry at the per-entry cap through its own batch', () => {
    const plan = parseMobileBootPlan(batchedIndex(['a', 'b']))
    const split = splitMobileBootBatch(plan.planEntries!, new Map([
      ['/plugins/a.js', 9 * 1024 * 1024],
      ['/plugins/b.js', 4096],
    ]), new Set())
    expect(split.plans).toHaveLength(1)
    expect(split.rows).toHaveLength(2)
    const solo = split.rows.find(row => row.entries.length === 1 && row.entries[0] === 'a')
    expect(solo).toBeDefined()
    expect(solo!.url).toBe('/plugins/a.js')
    expect(solo!.rev).toBe('r')
    const merged = split.rows.find(row => row.url.startsWith('/mobile-access/mobile-boot/'))
    expect(merged!.entries).toEqual(expect.arrayContaining([layoutId, 'b']))
    expect(split.rows.flatMap(row => row.entries).sort()).toEqual(['a', 'b', layoutId].sort())
  })

  it('only rejects what the caller measured or explicitly flagged', () => {
    const plan = parseMobileBootPlan(batchedIndex(['a', 'b']))
    const split = splitMobileBootBatch(plan.planEntries!, new Map(), new Set(['/plugins/a.js']))
    expect(split.rows.find(row => row.entries.length === 1 && row.entries[0] === 'a')?.url).toBe('/plugins/a.js')
    expect(split.rows.find(row => row.url.startsWith('/mobile-access/'))?.entries).toEqual(expect.arrayContaining([layoutId, 'b']))
  })

  it('chunks a large application batch into multiple merged batches', () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f']
    const plan = parseMobileBootPlan(batchedIndex(ids))
    const sizes = new Map(ids.map(id => [`/plugins/${id}.js`, 5 * 1024 * 1024]))
    const split = splitMobileBootBatch(plan.planEntries!, sizes, new Set())
    expect(split.plans.length).toBeGreaterThan(1)
    expect(split.rows.filter(row => row.url.startsWith('/mobile-access/'))).toHaveLength(split.plans.length)
    expect(split.rows.filter(row => row.url.startsWith('/plugins/'))).toHaveLength(0)
    expect(split.rows.flatMap(row => row.entries).sort()).toEqual([...ids, layoutId].sort())
  })

  it('keeps each merged batch inside the phone download budget', () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']
    const plan = parseMobileBootPlan(batchedIndex(ids))
    const sizes = new Map(ids.map(id => [`/plugins/${id}.js`, 2 * 1024 * 1024]))
    const split = splitMobileBootBatch(plan.planEntries!, sizes, new Set())
    const merged = split.rows.filter(row => row.url.startsWith('/mobile-access/mobile-boot/'))
    expect(merged.length).toBeGreaterThan(1)
    for (const row of merged) {
      const bytes = row.entries.reduce((total, id) => total + (sizes.get(`/plugins/${id}.js`) ?? 0) + 3, 0)
      expect(bytes).toBeLessThanOrEqual(3 * 1024 * 1024)
    }
    expect(split.rows.flatMap(row => row.entries).sort()).toEqual([...ids, layoutId].sort())
  })

  it('keeps the layout module inside a merged batch even when the batch is otherwise oversized', () => {
    const plan = parseMobileBootPlan(batchedIndex(['a']))
    const split = splitMobileBootBatch(plan.planEntries!, new Map([
      ['/plugins/a.js', 9 * 1024 * 1024],
    ]), new Set())
    const merged = split.rows.find(row => row.url.startsWith('/mobile-access/mobile-boot/'))
    expect(merged?.entries).toEqual([layoutId])
    expect(split.rows.filter(row => row.url.startsWith('/plugins/')).map(row => row.entries[0])).toEqual(['a'])
  })
})

/**
 * Element stub whose `closest` answers the whole ancestor chain with one answer.
 * @param found - whether the queried selector matches anywhere up the chain.
 * @returns the stub, cast to the element the policy reads.
 */
function closestStub(found: boolean): Element {
  return { closest: () => (found ? {} : null) } as unknown as Element
}

describe('composer soft-keyboard policy', () => {
  it('leaves Enter translation to the guarded native composer binding', () => {
    const source = readFileSync(new URL('../src/mobile-layout.ts', import.meta.url), 'utf8')
    expect(source).toContain("document.addEventListener('keydown', onTyping, true)")
    expect(source).not.toContain('shouldPreserveComposerEnter')
    expect(source).toContain('const COMPOSER_EDITOR_SELECTOR = `${COMPOSER_CARD_SELECTOR} :is([contenteditable="true"],[contenteditable="plaintext-only"],[contenteditable=""])`')
  })

  it('withholds the IME for the Add trigger on a touch-primary device', () => {
    expect(resolveComposerImePolicy(closestStub(true), true)).toBe('withhold')
  })

  it('matches only a listbox trigger inside the composer card', () => {
    let queried = ''
    const target = { closest: (selector: string) => { queried = selector; return null } } as unknown as Element
    expect(resolveComposerImePolicy(target, true)).toBe('restore')
    expect(queried).toBe('[data-composer-card] button[aria-haspopup="listbox"]')
  })

  it('restores the IME for every other tap on a touch-primary device', () => {
    // The composer itself is the important case: reaching for the draft has to
    // bring the keyboard back, or the withheld attribute would strand it.
    expect(resolveComposerImePolicy(closestStub(false), true)).toBe('restore')
  })

  it('leaves a device with a real keyboard untouched', () => {
    expect(resolveComposerImePolicy(closestStub(true), false)).toBe('ignore')
    expect(resolveComposerImePolicy(closestStub(false), false)).toBe('ignore')
  })

  it('ignores a pointer event with no element target', () => {
    expect(resolveComposerImePolicy(null, true)).toBe('ignore')
    expect(resolveComposerImePolicy(null, false)).toBe('ignore')
  })

  it('treats only the composer as its own keyboard owner', () => {
    expect(isComposerOwnedFocus(closestStub(true))).toBe(true)
    expect(isComposerOwnedFocus(closestStub(false))).toBe(false)
    expect(isComposerOwnedFocus(null)).toBe(false)
  })

  it('gates on the no-hover query rather than a viewport width', () => {
    expect(TOUCH_PRIMARY_QUERY).toBe('(hover: none), (pointer: coarse)')
  })

  it('stops withholding the IME once the surface goes away', () => {
    // A withheld editor outliving the surface would strand the composer without
    // a keyboard for the rest of the session.
    const source = readFileSync(new URL('../src/mobile-layout.ts', import.meta.url), 'utf8')
    expect(source).toContain('`${COMPOSER_CARD_SELECTOR} [inputmode="none"]`')
    expect(source).toContain("editor.removeAttribute('inputmode')")
  })

  it('only suppresses composer autofocus while changing Sessions on a touch device', () => {
    const source = readFileSync(new URL('../src/mobile-layout.ts', import.meta.url), 'utf8')
    expect(source).toContain('if (performance.now() < suppressComposerUntil.current) target.blur()')
    expect(source).toContain('isSessionRowNavigation(event.target) && window.matchMedia(TOUCH_PRIMARY_QUERY).matches')
    expect(source).toContain("editor.setAttribute('inputmode', 'none')")
    expect(source).toContain('if (document.activeElement === editor) editor.blur()')
    expect(source).toContain('suppressComposerUntil.current = 0')
    expect(source).toContain('restoreNavigationIme()')
    expect(source).toContain('if (viewportIsWide()) return')
    expect(source.indexOf('isSessionRowNavigation(event.target)')).toBeLessThan(source.indexOf('if (viewportIsWide()) return', source.indexOf('const closeDrawerAfterSessionAction')))
  })

  it('shares the composer autofocus policy across every panel return', () => {
    const source = readFileSync(new URL('../src/mobile-layout.ts', import.meta.url), 'utf8')
    const start = source.indexOf('useLayoutEffect(() => {')
    const end = source.indexOf('}, [state.panelInfo.activePanelId])', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const effect = source.slice(start, end)
    expect(effect).toContain('previousPanelId.current')
    expect(effect).toContain('TOUCH_PRIMARY_QUERY')
    expect(effect).toContain('suppressComposerUntil.current = performance.now() + 500')
    expect(effect.indexOf('restoreNavigationIme()')).toBeLessThan(effect.indexOf('suppressComposerUntil.current ='))
  })

  it('recognizes another Session row without treating the current row or its menu as navigation', () => {
    const target = (selected: boolean, menu: boolean): Element => {
      const row = { getAttribute: () => String(selected) }
      const action = menu ? {} : null
      return { closest: (selector: string) => selector.startsWith('[role="treeitem"]') ? row : action } as unknown as Element
    }
    expect(isSessionRowNavigation(target(false, false))).toBe(true)
    expect(isSessionRowNavigation(target(true, false))).toBe(false)
    expect(isSessionRowNavigation(target(false, true))).toBe(false)
    expect(isSessionRowNavigation(null)).toBe(false)
  })

  it('ignores send taps without an element target', () => {
    expect(isComposerActionTap(null)).toBe(false)
  })
})

it('keeps plugin panel controls tappable on coarse pointers, with an opt-out', () => {
  expect(MOBILE_LAYOUT_STYLES).toContain('[data-dsh-panel="1"]')
  expect(MOBILE_LAYOUT_STYLES).toContain('min-height:44px!important')
  expect(MOBILE_LAYOUT_STYLES).toContain('data-dsh-adapt="off"')
  expect(MOBILE_LAYOUT_STYLES).toContain('overscroll-behavior:contain')
})

it('excludes plugin card open-buttons from the touch floor; their overlay owns the hit area', () => {
  // DSH renders a plugin card's title as a button whose ::after overlay already
  // covers the whole card, so the 44px floor only inflates the title box and pushes
  // the description away from it. `cardOpen` is that button's identity: the plugin
  // manager renders `cardTitle cardOpen`, but the marketplace card renders `cardOpen`
  // alone, so requiring both classes exempted only half of them. `cardTitle` on its
  // own lands on `<span>`s and a `<strong>`, which the floor never matched anyway.
  expect(MOBILE_LAYOUT_STYLES).toContain(
    ':not([role="switch"],[role="checkbox"],[role="radio"],[role="slider"],button[class*="_cardOpen"],[data-dsh-adapt="off"],[data-dsh-adapt="off"] *)'
  )
  // The two-class spelling exempted only the plugin manager; the marketplace card
  // renders `cardOpen` alone, so half of what this rule describes stayed inflated.
  expect(MOBILE_LAYOUT_STYLES).not.toContain('button[class*="_cardTitle"][class*="_cardOpen"]')
})

it('drops the conversation rail inset from headers inside an open plugin panel', () => {
  // `.dshm-shell header` reserves the collapsed drawer rail for the conversation
  // header. An open third-party panel sits under the mobile back bar instead, so
  // its page headers must align with the panel's own body content.
  expect(MOBILE_LAYOUT_STYLES).toContain('.dshm-shell :where(.dshm-main:not([data-dsh-panel="1"])) header{padding-left:52px}')
  expect(MOBILE_LAYOUT_STYLES).not.toContain('.dshm-main[data-dsh-panel="1"] header{padding-left:')
})

it('stops Android WebView font boosting from inflating fixed-px line boxes', () => {
  expect(MOBILE_LAYOUT_STYLES).toContain('-webkit-text-size-adjust:100%')
  expect(MOBILE_LAYOUT_STYLES).toContain('text-size-adjust:100%')
})
