import { WIDE_LAYOUT_ATTRIBUTE } from './mobile-layout-attributes.js'

const MORE_BUTTON = 'button[data-row-key^="overflow:"][aria-expanded="false"]'
const EXPANDED_GROUP = '[data-row-key^="workspace:"][aria-expanded="true"]'

export interface SidebarPaginationRect {
  readonly top: number
  readonly bottom: number
  readonly left: number
  readonly right: number
}

/** Prefetch at most one viewport below the actual clipping rectangle. */
export function sidebarPaginationNearViewport(row: SidebarPaginationRect, viewport: SidebarPaginationRect): boolean {
  const height = viewport.bottom - viewport.top
  return height > 0 && viewport.right > viewport.left && row.bottom > row.top && row.right > row.left
    && row.right > viewport.left && row.left < viewport.right && row.bottom > viewport.top
    && row.top < viewport.bottom + height
}

function intersect(a: SidebarPaginationRect, b: SidebarPaginationRect): SidebarPaginationRect {
  return { top: Math.max(a.top, b.top), bottom: Math.min(a.bottom, b.bottom),
    left: Math.max(a.left, b.left), right: Math.min(a.right, b.right) }
}

function laidOut(element: HTMLElement): boolean {
  if (!element.isConnected || element.getClientRects().length === 0) return false
  const style = getComputedStyle(element)
  return style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse'
}

function clipViewport(button: HTMLElement, root: HTMLElement): {
  readonly bounds: SidebarPaginationRect
  readonly owner: HTMLElement
} | undefined {
  let bounds = intersect(root.getBoundingClientRect(), {
    top: 0, left: 0, bottom: window.innerHeight, right: window.innerWidth,
  })
  let owner = root
  let foundOwner = false
  for (let element = button.parentElement; element !== null; element = element.parentElement) {
    // display:contents ancestors have no own client rect but their descendants
    // remain rendered and may still be clipped by higher scrollports.
    if (!element.isConnected) return undefined
    const style = getComputedStyle(element)
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return undefined
    const clipX = /^(auto|scroll|hidden|clip)$/.test(style.overflowX)
    const clipY = /^(auto|scroll|hidden|clip)$/.test(style.overflowY)
    if (clipX || clipY) {
      const rect = element.getBoundingClientRect()
      const top = rect.top + element.clientTop, left = rect.left + element.clientLeft
      bounds = intersect(bounds, {
        top: clipY ? top : bounds.top,
        bottom: clipY ? top + element.clientHeight : bounds.bottom,
        left: clipX ? left : bounds.left,
        right: clipX ? left + element.clientWidth : bounds.right,
      })
      if (!foundOwner && clipY) { owner = element; foundOwner = true }
    }
    if (element === root) break
  }
  return bounds.bottom > bounds.top && bounds.right > bounds.left ? { bounds, owner } : undefined
}

/** A fully covered drawer must not render more rows. */
function uncovered(button: HTMLElement, viewport: SidebarPaginationRect, owner: HTMLElement): boolean {
  const visible = intersect(button.getBoundingClientRect(), viewport)
  const inView = visible.bottom > visible.top && visible.right > visible.left
  const probe = inView ? visible : viewport
  const y = inView ? (probe.top + probe.bottom) / 2 : probe.bottom - Math.min(2, (probe.bottom - probe.top) / 2)
  for (const fraction of [0.2, 0.5, 0.8]) {
    const hit = document.elementFromPoint(probe.left + (probe.right - probe.left) * fraction, y)
    if (hit !== null && (inView ? button.contains(hit) : owner.contains(hit)
      && hit.closest('[role="dialog"],[aria-modal="true"]') === null)) return true
  }
  return false
}

/**
 * Page-local enhancement of DSH's existing Show more action. DSH retains group
 * expansion, its page size and the manual button. No Host writes or React state.
 */
export function installMobileSidebarPagination(): { sync: () => void; dispose: () => void } {
  const stockViewport = window.matchMedia('(max-width:768px)')
  const attempts = new Map<string, string>()
  let root: HTMLElement | undefined
  let frame = 0
  let disposed = false

  const open = (): boolean => {
    if (root === undefined || !laidOut(root) || root.clientHeight === 0
      || root.closest('[data-open="false"]') !== null
      || [...root.classList].some(token => token.endsWith('_collapsed'))
      || root.querySelector('[data-dsh-mobile-settings]') !== null) return false
    return root.closest('[data-pane="sidebar"]') !== null
      ? document.querySelector('.dshm-shell')?.getAttribute(WIDE_LAYOUT_ATTRIBUTE) === '0'
      : stockViewport.matches
  }
  const load = (): void => {
    frame = 0
    if (disposed || !open() || root === undefined) return
    const expanded = new Set([...root.querySelectorAll<HTMLElement>(EXPANDED_GROUP)]
      .map(row => row.getAttribute('data-row-key')?.slice('workspace:'.length)))
    const seen = new Set<string>()
    for (const button of root.querySelectorAll<HTMLButtonElement>(MORE_BUTTON)) {
      const key = button.getAttribute('data-row-key') ?? ''
      if (seen.has(key)) continue
      seen.add(key)
      if (!expanded.has(key.slice('overflow:'.length)) || !laidOut(button)
        || button.disabled || button.getAttribute('aria-disabled') === 'true') continue
      const viewport = clipViewport(button, root)
      if (viewport === undefined || !sidebarPaginationNearViewport(button.getBoundingClientRect(), viewport.bounds)
        || !uncovered(button, viewport.bounds, viewport.owner)) continue
      const group = button.parentElement
      if (group === null) continue
      // Keep across node replacement: unrelated mutations and no-op clicks do
      // not retry forever. Only rendered rows or remaining-count changes rearm.
      const rows = [...group.querySelectorAll<HTMLElement>('[data-row-key^="session:"]')]
        .map(row => row.getAttribute('data-row-key')).join('\n')
      const fingerprint = JSON.stringify([rows, button.textContent])
      if (attempts.get(key) === fingerprint) continue
      attempts.set(key, fingerprint)
      // The same node becomes Collapse after the final page.
      if (button.isConnected && button.matches(MORE_BUTTON) && root.contains(button)) button.click()
    }
    for (const key of attempts.keys()) if (!seen.has(key)) attempts.delete(key)
  }
  const schedule = (): void => {
    if (!disposed && frame === 0) frame = requestAnimationFrame(load)
  }
  const observer = new MutationObserver(schedule)
  const sync = (): void => {
    if (disposed) return
    const next = document.querySelector<HTMLElement>('[data-dsh-mobile-sidebar-root]') ?? undefined
    if (next !== root) {
      observer.disconnect()
      attempts.clear()
      root = next
      if (root !== undefined) observer.observe(root, {
        childList: true, subtree: true, characterData: true, attributes: true,
        attributeFilter: ['aria-expanded', 'aria-disabled', 'disabled', 'class', 'style'],
      })
    }
    schedule()
  }
  const onScroll = (event: Event): void => {
    if (event.target instanceof Node && root?.contains(event.target)) schedule()
  }
  document.addEventListener('scroll', onScroll, true)
  window.addEventListener('resize', schedule)
  stockViewport.addEventListener('change', schedule)
  sync()
  return {
    sync,
    dispose: () => {
      disposed = true
      if (frame !== 0) cancelAnimationFrame(frame)
      frame = 0
      observer.disconnect()
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', schedule)
      stockViewport.removeEventListener('change', schedule)
      attempts.clear()
      root = undefined
    },
  }
}
