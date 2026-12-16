import { afterEach, describe, expect, it, vi } from 'vitest'
import { installMobileSidebarPagination, sidebarPaginationNearViewport } from '../src/mobile-sidebar-pagination.js'

class ElementStub {
  isConnected = true
  clientHeight = 100
  clientWidth = 100
  clientTop = 0
  clientLeft = 0
  classList: string[] = []
  parentElement: ElementStub | null = null
  children: ElementStub[] = []
  attrs: Record<string, string> = {}
  style = { display: 'block', visibility: 'visible', overflowY: 'visible', overflowX: 'visible' }
  y = 0
  height = 20
  textContent = 'Show more 125'
  disabled = false
  closed = false
  dedicated = false
  settings = false
  clicks = 0
  onClick = (): void => {}
  getAttribute(name: string): string | null { return this.attrs[name] ?? null }
  getClientRects(): object[] { return this.height === 0 ? [] : [{}] }
  getBoundingClientRect() { return { top: this.y, bottom: this.y + this.height, left: 0, right: 100 } }
  contains(element: unknown): boolean { return element === this || this.children.some(child => child.contains(element)) }
  closest(selector: string): ElementStub | null {
    return selector === '[data-open="false"]' && this.closed || selector === '[data-pane="sidebar"]' && this.dedicated ? this : null
  }
  querySelector(selector: string): ElementStub | null { return selector === '[data-dsh-mobile-settings]' && this.settings ? this : null }
  querySelectorAll(selector: string): ElementStub[] {
    const all = this.children.flatMap(child => [child, ...child.querySelectorAll('*')])
    if (selector === '*') return all
    if (selector.includes('overflow:')) return all.filter(child => child.matches(selector))
    if (selector.includes('workspace:')) return all.filter(child => child.attrs['data-row-key']?.startsWith('workspace:') && child.attrs['aria-expanded'] === 'true')
    return all.filter(child => child.attrs['data-row-key']?.startsWith('session:'))
  }
  matches(_selector: string): boolean { return this.attrs['data-row-key']?.startsWith('overflow:') === true && this.attrs['aria-expanded'] === 'false' }
  click(): void { this.clicks++; this.onClick() }
  append(child: ElementStub): void { child.parentElement = this; this.children.push(child) }
}

function fixture() {
  const root = new ElementStub(); root.height = 200; root.clientHeight = 200
  const contents = new ElementStub(); contents.height = 0; contents.style.display = 'contents'; root.append(contents)
  const viewport = new ElementStub(); viewport.height = 100; viewport.style.overflowY = 'auto'; contents.append(viewport)
  const group = new ElementStub(); viewport.append(group)
  const header = new ElementStub(); header.attrs = { 'data-row-key': 'workspace:one', 'aria-expanded': 'true' }; group.append(header)
  const button = new ElementStub(); button.attrs = { 'data-row-key': 'overflow:one', 'aria-expanded': 'false' }; button.y = 120; group.append(button)
  const frames = new Map<number, FrameRequestCallback>(), listeners = new Map<string, EventListener>()
  let frame = 0, mutation = (): void => {}, mobile = true, covered = false, disconnected = 0
  vi.stubGlobal('Node', ElementStub)
  vi.stubGlobal('getComputedStyle', (element: ElementStub) => element.style)
  vi.stubGlobal('document', {
    querySelector: (selector: string) => selector === '.dshm-shell' ? { getAttribute: () => '0' } : root,
    elementFromPoint: () => covered ? new ElementStub() : button.y < viewport.height ? button : viewport,
    addEventListener: (type: string, listener: EventListener) => { listeners.set(type, listener) },
    removeEventListener: (type: string) => { listeners.delete(type) },
  })
  vi.stubGlobal('window', { innerHeight: 200, innerWidth: 100,
    matchMedia: () => ({ get matches() { return mobile }, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  })
  vi.stubGlobal('MutationObserver', class {
    constructor(callback: () => void) { mutation = callback }
    observe(): void {}
    disconnect(): void { disconnected++ }
  })
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++frame, callback); return frame })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id) })
  const tick = (): void => { const next = [...frames.values()]; frames.clear(); next.forEach(callback => callback(0)) }
  const pager = installMobileSidebarPagination()
  return { root, viewport, group, header, button, frames, listeners, pager, tick,
    mutation: () => { mutation() }, desktop: () => { mobile = false }, cover: () => { covered = true },
    disconnected: () => disconnected,
    progress: () => { const row = new ElementStub(); row.attrs['data-row-key'] = 'session:' + group.children.length; group.append(row); mutation() },
  }
}

afterEach(() => vi.unstubAllGlobals())

describe('mobile sidebar continuous pagination', () => {
  it('loads one original page per rendered progress and stops outside the clipped prefetch range', () => {
    const f = fixture()
    f.button.onClick = () => { f.button.y += 100; f.progress() }
    f.tick(); f.tick()
    expect(f.button.clicks).toBe(1)
    f.button.y = 130; f.mutation(); f.tick()
    expect(f.button.clicks).toBe(2)
    f.pager.dispose()
  })

  it('never invokes Collapse, a folded workspace, or a disabled action', () => {
    const f = fixture()
    f.button.attrs['aria-expanded'] = 'true'; f.tick()
    expect(f.button.clicks).toBe(0)
    f.button.attrs['aria-expanded'] = 'false'; f.header.attrs['aria-expanded'] = 'false'; f.pager.sync(); f.tick()
    expect(f.button.clicks).toBe(0)
    f.header.attrs['aria-expanded'] = 'true'; f.button.disabled = true; f.pager.sync(); f.tick()
    expect(f.button.clicks).toBe(0)
    f.button.disabled = false; f.pager.sync(); f.tick()
    expect(f.button.clicks).toBe(1)
    f.button.attrs['aria-expanded'] = 'true'; f.progress(); f.tick()
    expect(f.button.clicks).toBe(1)
    f.pager.dispose()
  })

  it('does not repeat a no-progress page on scroll, sync, or unrelated mutations', () => {
    const f = fixture(); f.tick()
    for (let i = 0; i < 4; i++) { f.pager.sync(); f.mutation(); f.tick() }
    expect(f.button.clicks).toBe(1)
    f.progress(); f.tick()
    expect(f.button.clicks).toBe(2)
    f.pager.dispose()
  })

  it('ignores closed, desktop, hidden, or covered drawers and cancels pending work on dispose', () => {
    const f = fixture(); f.root.closed = true; f.tick()
    f.root.closed = false; f.desktop(); f.pager.sync(); f.tick()
    f.root.dedicated = true; f.button.height = 0; f.pager.sync(); f.tick()
    f.button.height = 20; f.cover(); f.pager.sync(); f.tick()
    expect(f.button.clicks).toBe(0)
    f.pager.sync(); expect(f.frames.size).toBe(1)
    f.pager.dispose(); f.mutation(); f.pager.sync(); f.tick()
    expect(f.frames.size).toBe(0)
    expect(f.listeners.size).toBe(0)
    expect(f.disconnected()).toBeGreaterThan(0)
    expect(f.button.clicks).toBe(0)
  })

  it('rejects empty viewports, rows above the clip and rows over a viewport ahead', () => {
    const clip = { top: 20, bottom: 120, left: 0, right: 100 }
    expect(sidebarPaginationNearViewport({ top: 200, bottom: 220, left: 0, right: 100 }, clip)).toBe(true)
    expect(sidebarPaginationNearViewport({ top: 220, bottom: 240, left: 0, right: 100 }, clip)).toBe(false)
    expect(sidebarPaginationNearViewport({ top: 0, bottom: 20, left: 0, right: 100 }, clip)).toBe(false)
    expect(sidebarPaginationNearViewport({ top: 20, bottom: 40, left: 0, right: 100 }, { ...clip, bottom: 20 })).toBe(false)
  })
})
