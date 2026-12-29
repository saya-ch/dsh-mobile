import { createElement, useLayoutEffect, useRef, type ReactElement } from 'react'
import type { MobileControlLocale } from './client-messages.js'
import { turnMenuCopy, type TurnMenuCopy } from './turn-menu-settings.js'

/**
 * Turn menu for the session header's Chat tab.
 *
 * The feature is registered only while the opt-in is on. It reads the public
 * `turnOutline` projection for what turns exist, uses `session.loadThrough(seq)`
 * to page history that is not loaded yet, and then lands on the turn's rendered
 * `[data-chat-turn]` row with native scroll arithmetic. DSH exposes no public
 * navigation action for the Chat view, so reading the current turn and landing
 * the scroll are DOM-geometry steps over public markers; nothing here reads
 * React internals or private CSS class names.
 *
 * Decorations (the arrow and the menu ARIA) are re-applied through a
 * MutationObserver because React owns the tab button and may replace its
 * children on re-render.
 */

/** One started turn's outline facts; mirrors the public `turnOutline` wire view. */
export interface TurnOutlineEntry {
  readonly turn: number
  readonly seq: number
  readonly prompt: string
  readonly response: string
}

const TURN_READING_OFFSET = 24
const TURN_RENDER_TIMEOUT_MS = 3000
const TURN_LOAD_TIMEOUT_MS = 15000
const TURN_MENU_MAX_HEIGHT = 320
// Allow the sticky heading, borders and a full two-line response item.
const MIN_MENU_SPACE = 140
// The arrow is an absolutely positioned decoration inside the tab. Its rotated
// bounding box must stay inside the tab so it never crowds the next tab or the
// More button, and it never participates in layout.
const ARROW_SIZE = 5
const ARROW_RADIUS = (ARROW_SIZE * Math.SQRT2) / 2
const ARROW_GAP = 2.5

/** Validate the public projection value; malformed entries are ignored. */
export function normalizeTurnOutline(value: unknown): readonly TurnOutlineEntry[] {
  if (!Array.isArray(value)) return []
  const entries: TurnOutlineEntry[] = []
  let previousTurn = Number.NEGATIVE_INFINITY
  for (const item of value) {
    if (item === null || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const turn = record.turn
    const seq = record.seq
    const prompt = record.prompt
    const response = record.response
    if (typeof turn !== 'number' || !Number.isSafeInteger(turn) || turn <= 0) continue
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) continue
    if (typeof prompt !== 'string' || typeof response !== 'string') continue
    if (turn <= previousTurn) continue
    previousTurn = turn
    entries.push({ turn, seq, prompt, response })
  }
  return entries
}

/** Stable identity of an outline's content, used to avoid redundant updates. */
export function turnOutlineKey(outline: readonly TurnOutlineEntry[]): string {
  return JSON.stringify(outline.map(entry => [entry.turn, entry.seq, entry.prompt, entry.response]))
}

/** Geometry the fixed menu should take below the tab anchor. */
export interface TurnMenuGeometry {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly maxHeight: number
}

/**
 * Place the menu below the tab, clamped inside the viewport with a gutter on
 * both sides. The list scrolls inside the menu when its content is taller.
 */
export function turnMenuGeometry(
  anchor: { readonly left: number; readonly right: number; readonly bottom: number },
  viewport: { readonly width: number; readonly height: number; readonly left?: number; readonly top?: number },
  options: { readonly gutter?: number; readonly gap?: number; readonly preferredWidth?: number; readonly maxHeight?: number } = {},
): TurnMenuGeometry {
  const gutter = options.gutter ?? 8
  const gap = options.gap ?? 4
  const preferredWidth = options.preferredWidth ?? 320
  const heightCap = options.maxHeight ?? TURN_MENU_MAX_HEIGHT
  const minLeft = (viewport.left ?? 0) + gutter
  const minTop = (viewport.top ?? 0) + gutter
  const bottom = minTop + Math.max(0, viewport.height - gutter * 2)
  const available = Math.max(0, viewport.width - gutter * 2)
  const width = Math.min(preferredWidth, available)
  const maxLeft = minLeft + available - width
  const left = Math.min(Math.max(anchor.left, minLeft), maxLeft)
  const below = Math.max(minTop, anchor.bottom + gap)
  // A sticky heading alone would cover every item. Use the visible area when
  // the keyboard or zoom leaves less than a heading and one row below the tab.
  const top = bottom - below < MIN_MENU_SPACE ? minTop : below
  const maxHeight = Math.min(heightCap, bottom - top)
  return { left, top, width, maxHeight }
}

/** New scrollTop that brings a turn's row to the reading offset; the browser clamps. */
export function turnScrollTarget(
  input: {
    readonly scrollTop: number
    readonly scrollHeight: number
    readonly clientHeight: number
    readonly scrollerTop: number
    readonly rowTop: number
  },
  offset: number = TURN_READING_OFFSET,
): number {
  const floor = Math.max(0, input.scrollHeight - input.clientHeight)
  const target = input.scrollTop + (input.rowTop - input.scrollerTop) - offset
  return Math.min(floor, Math.max(0, target))
}

/** The turn at the reading line: the last row starting at or above it. */
export function turnAtReadingLine(
  rows: readonly { readonly turn: number; readonly top: number }[],
  readingLine: number,
): number | null {
  if (rows.length === 0) return null
  let current = rows[0]!.turn
  for (const row of rows) {
    if (row.top > readingLine) break
    current = row.turn
  }
  return current
}

/** Index of the turn to mark current; falls back to the newest turn. */
export function currentTurnIndexFor(outline: readonly TurnOutlineEntry[], turn: number | null): number {
  if (outline.length === 0) return -1
  if (turn === null) return outline.length - 1
  let candidate = 0
  for (let index = 0; index < outline.length; index += 1) {
    const entry = outline[index]!
    if (entry.turn === turn) return index
    if (entry.turn < turn) candidate = index
  }
  return candidate
}

/** Next focused menu item for the roving keyboard navigation, or null for another key. */
export function moveTurnMenuIndex(current: number, count: number, key: string): number | null {
  if (count <= 0) return null
  const clamped = current < 0 ? -1 : Math.min(current, count - 1)
  switch (key) {
    case 'ArrowDown':
      return (clamped + 1 + count) % count
    case 'ArrowUp':
      return clamped <= 0 ? count - 1 : clamped - 1
    case 'Home':
      return 0
    case 'End':
      return count - 1
    default:
      return null
  }
}

/** Parse a positive integer turn marker; anything else is not a turn row. */
function parseTurnMarker(raw: string | null): number | null {
  if (raw === null || !/^[1-9]\d*$/.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) ? value : null
}

function isRendered(element: Element): boolean {
  const rect = element.getBoundingClientRect()
  return rect.width > 0 || rect.height > 0
}

/** The visible scrollport for one session's conversation, preferring a rendered one. */
export function findConversationScrollport(doc: Document, sessionId: string): HTMLElement | null {
  const contents = doc.querySelectorAll<HTMLElement>('[data-conversation-content][data-conversation-session]')
  let hidden: HTMLElement | null = null
  for (const content of contents) {
    if (content.getAttribute('data-conversation-session') !== sessionId) continue
    const ports = content.querySelectorAll<HTMLElement>('[data-conversation-scroll]')
    for (const port of ports) {
      if (port.closest('[data-conversation-content]') !== content) continue
      if (isRendered(port)) return port
      hidden ??= port
    }
  }
  return hidden
}

interface TurnRow {
  readonly turn: number
  readonly top: number
  readonly bottom: number
  readonly element: HTMLElement
}

/**
 * Outermost `[data-chat-turn]` rows of the chat flow. Nested rows belong to the
 * same turn and would skew the reading-line choice.
 */
function readTurnRows(scrollport: HTMLElement, target?: number): TurnRow[] {
  const rows: TurnRow[] = []
  // Polling for a single target must not measure and sort the entire chat every 50ms.
  const selector = target === undefined ? '[data-chat-turn]' : `[data-chat-turn="${target}"]`
  const nodes = scrollport.querySelectorAll<HTMLElement>(selector)
  for (const node of nodes) {
    const parent = node.parentElement
    const ancestor = parent === null ? null : parent.closest<HTMLElement>('[data-chat-turn]')
    if (ancestor !== null && scrollport.contains(ancestor)) continue
    const turn = parseTurnMarker(node.getAttribute('data-chat-turn'))
    if (turn === null) continue
    const rect = node.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) continue
    rows.push({ turn, top: rect.top, bottom: rect.bottom, element: node })
  }
  rows.sort((a, b) => a.top - b.top || a.turn - b.turn)
  return rows
}

function findTurnRow(scrollport: HTMLElement, turn: number): TurnRow | null {
  return readTurnRows(scrollport, turn)[0] ?? null
}

/** Page to a turn using DSH's own loader and then land on its rendered row. */
export function loadThroughWithTimeout(
  face: { loadThrough(seq: number): Promise<void> },
  seq: number,
  win: Window,
  register: (cancel: (() => void) | null) => void,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false
    let timer: number | undefined
    const finish = (loaded: boolean): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) win.clearTimeout(timer)
      register(null)
      resolve(loaded)
    }
    const started = win.performance.now()
    register(() => { finish(false) })
    timer = win.setTimeout(() => { finish(false) }, TURN_LOAD_TIMEOUT_MS)
    let pending: Promise<void>
    try {
      pending = Promise.resolve(face.loadThrough(seq))
    } catch {
      finish(false)
      return
    }
    pending.then(() => { finish(win.performance.now() - started < TURN_LOAD_TIMEOUT_MS) }, () => { finish(false) })
  })
}

/** Narrow view of DSH's public `sessions` service used for history paging only. */
export interface TurnMenuSessionsService {
  binding(id: string): { readonly session?: { loadThrough(seq: number): Promise<void> } | null } | undefined
}

export interface TurnMenuServiceContext {
  get(name: string): unknown
}

/** Read the live Session binding at call time; a missing service is not an error. */
function readSessionBinding(
  context: TurnMenuServiceContext | undefined,
  sessionId: string,
): { readonly session?: { loadThrough(seq: number): Promise<void> } | null } | undefined {
  if (context === undefined || typeof context.get !== 'function') return undefined
  try {
    const sessions = context.get('sessions') as TurnMenuSessionsService | null | undefined
    if (sessions === null || sessions === undefined || typeof sessions.binding !== 'function') return undefined
    return sessions.binding(sessionId)
  } catch {
    return undefined
  }
}

export interface InstallSessionTurnMenuOptions {
  readonly marker: HTMLElement
  readonly sessionId: string
  readonly outline: readonly TurnOutlineEntry[]
  readonly context?: TurnMenuServiceContext | undefined
  readonly getLocale?: (() => MobileControlLocale) | undefined
  readonly doc?: Document | undefined
  readonly win?: Window | undefined
}

export interface SessionTurnMenuController {
  setOutline(outline: readonly TurnOutlineEntry[]): void
  dispose(): void
}

/** Styles for the decoration and menu, installed only while the controller lives. */
export const TURN_MENU_STYLES = `
/* Borrow 4px of the tab's 5px leading padding without clipping its label. */
[role="tab"] > span:has(+ [data-dsh-mobile-turn-menu-arrow]){position:relative;left:-4px;}
[data-dsh-mobile-turn-menu-arrow]{position:absolute;display:block;box-sizing:border-box;width:${ARROW_SIZE}px;height:${ARROW_SIZE}px;margin:0;padding:0;border:0;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;pointer-events:none;opacity:.7;transform:translateY(-50%) rotate(45deg);transition:transform 120ms ease,opacity 120ms ease;}
[data-dsh-mobile-turn-menu-arrow][data-open="true"]{opacity:1;transform:translateY(-50%) rotate(-135deg);}
@media (prefers-reduced-motion:reduce){[data-dsh-mobile-turn-menu-arrow]{transition:none;}}
[data-dsh-mobile-turn-menu]{position:fixed;z-index:360;box-sizing:border-box;margin:0;padding:0;overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;border:1px solid var(--dsw-alias-border-l2,#e2e7ee);border-radius:12px;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base,#ffffff));color:var(--dsw-alias-label-primary,#171a21);box-shadow:0 12px 32px rgb(15 23 42 / 18%),0 2px 6px rgb(15 23 42 / 8%);font-family:inherit;font-size:13px;line-height:18px;text-align:start;}
[data-dsh-mobile-turn-menu][hidden]{display:none !important;}
[data-dsh-mobile-turn-menu-head]{position:sticky;top:0;z-index:1;display:flex;align-items:baseline;justify-content:space-between;gap:12px;box-sizing:border-box;padding:10px 12px 8px;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base,#ffffff));border-bottom:1px solid var(--dsw-alias-border-l2,#e2e7ee);}
[data-dsh-mobile-turn-menu-title]{min-width:0;font-size:13px;line-height:18px;font-weight:600;color:var(--dsw-alias-label-primary,#171a21);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
[data-dsh-mobile-turn-menu-count]{flex:none;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#6b7280);white-space:nowrap;}
[data-dsh-mobile-turn-menu-item]{display:flex;flex-direction:column;align-items:stretch;gap:3px;box-sizing:border-box;width:100%;margin:0;padding:10px 12px;border:0;border-top:1px solid var(--dsw-alias-border-l2,#e2e7ee);border-radius:0;background:transparent;color:var(--dsw-alias-label-primary,#171a21);font:inherit;text-align:start;cursor:pointer;-webkit-tap-highlight-color:transparent;}
[data-dsh-mobile-turn-menu-head] + [data-dsh-mobile-turn-menu-item]{border-top:0;}
[data-dsh-mobile-turn-menu-item]:focus{outline:none;}
[data-dsh-mobile-turn-menu-item]:focus-visible{outline:2px solid var(--dsw-alias-label-primary-bluish,#2563eb);outline-offset:-2px;}
[data-dsh-mobile-turn-menu-item]:hover,[data-dsh-mobile-turn-menu-item]:focus{background:var(--dsw-alias-interactive-bg-hover,#f1f3f6);}
[data-dsh-mobile-turn-menu-item][aria-current="true"]{background:var(--dsw-alias-interactive-bg-active,#f5f8ff);box-shadow:inset 3px 0 0 var(--dsw-alias-label-primary-bluish,#2563eb);}
[data-dsh-mobile-turn-menu-item] [data-dsh-mobile-turn-topline]{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;}
[data-dsh-mobile-turn-menu-item] [data-dsh-mobile-turn-label]{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;line-height:16px;font-weight:600;color:var(--dsw-alias-label-secondary,#4b5563);}
[data-dsh-mobile-turn-menu-item][aria-current="true"] [data-dsh-mobile-turn-label]{color:var(--dsw-alias-label-primary-bluish,#2563eb);}
[data-dsh-mobile-turn-menu-item] [data-dsh-mobile-turn-check]{flex:none;min-width:14px;text-align:center;font-size:12px;line-height:16px;font-weight:600;color:var(--dsw-alias-label-primary-bluish,#2563eb);}
[data-dsh-mobile-turn-menu-item] [data-dsh-mobile-turn-prompt]{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:18px;color:var(--dsw-alias-label-primary,#171a21);}
[data-dsh-mobile-turn-menu-item] [data-dsh-mobile-turn-response]{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;max-height:36px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#4b5563);overflow-wrap:anywhere;}
[data-dsh-mobile-turn-menu-item] [data-empty="true"]{color:var(--dsw-alias-label-tertiary,#6b7280);}
`

let menuSequence = 0

/** Install the turn-menu controller for one session header. */
export function installSessionTurnMenu(options: InstallSessionTurnMenuOptions): SessionTurnMenuController {
  const marker = options.marker
  const doc = options.doc ?? marker.ownerDocument ?? document
  const win = (options.win ?? doc.defaultView ?? window) as Window
  const sessionId = options.sessionId
  const context = options.context
  const getLocale = options.getLocale ?? ((): MobileControlLocale => 'en')

  let outline = options.outline
  let outlineKey = turnOutlineKey(outline)
  let disposed = false
  let header: HTMLElement | null = null
  let observer: MutationObserver | null = null
  let resizeObserver: ResizeObserver | null = null
  let tablist: HTMLElement | null = null
  let clickBoundTo: HTMLElement | null = null
  let chatTab: HTMLButtonElement | null = null
  let arrow: HTMLElement | null = null
  let arrowStyle = ''
  let arrowOpen = false
  let tabPositionAdjusted = false
  let tabPositionPrevious = ''
  let menu: HTMLElement | null = null
  let menuHead: HTMLElement | null = null
  let menuTitle: HTMLElement | null = null
  let itemButtons: HTMLButtonElement[] = []
  let open = false
  let chatActive = false
  let currentIndex = -1
  let pendingTurn: Pick<TurnOutlineEntry, 'turn' | 'seq'> | null = null
  let touchOrigin: Touch | undefined
  let cancelWait: (() => void) | null = null
  let cancelLoad: (() => void) | null = null

  const menuId = `dsh-mobile-turn-menu-${++menuSequence}`
  const titleId = `${menuId}-title`

  const style = doc.createElement('style')
  style.setAttribute('data-dsh-mobile-turn-menu-style', '')
  style.textContent = TURN_MENU_STYLES
  ;(doc.head ?? doc.documentElement).append(style)

  function setAttributeIfChanged(element: Element, name: string, value: string): void {
    if (element.getAttribute(name) !== value) element.setAttribute(name, value)
  }

  function removeAttributeIfPresent(element: Element, name: string): void {
    if (element.hasAttribute(name)) element.removeAttribute(name)
  }

  function findTablist(scope: HTMLElement): HTMLElement | null {
    const lists = scope.querySelectorAll<HTMLElement>('[data-conversation-tabs]')
    for (const list of lists) {
      if (list.getAttribute('role') === 'tablist') return list
    }
    return null
  }

  function findChatTab(list: HTMLElement): HTMLButtonElement | null {
    for (const child of list.children) {
      if (child.getAttribute('role') === 'tab') return child as HTMLButtonElement
    }
    return null
  }

  function isChatActive(): boolean {
    return chatTab !== null && chatTab.getAttribute('aria-selected') === 'true'
  }

  function currentOutlineHas(entry: Pick<TurnOutlineEntry, 'turn' | 'seq'>): boolean {
    return outline.some(candidate => candidate.turn === entry.turn && candidate.seq === entry.seq)
  }

  function cancelPendingNavigation(): void {
    pendingTurn = null
    touchOrigin = undefined
    cancelWait?.()
    cancelLoad?.()
    cancelWait = null
    cancelLoad = null
  }

  function setArrowOpen(value: boolean): void {
    arrowOpen = value
    if (arrow === null) return
    setAttributeIfChanged(arrow, 'data-open', value ? 'true' : 'false')
  }

  function clearArrow(): void {
    if (arrow !== null) arrow.remove()
    arrow = null
    arrowStyle = ''
    arrowOpen = false
    restoreTabPosition()
  }

  function clearTabAttributes(tab: HTMLElement | null): void {
    if (tab === null) return
    removeAttributeIfPresent(tab, 'aria-haspopup')
    removeAttributeIfPresent(tab, 'aria-controls')
    removeAttributeIfPresent(tab, 'aria-expanded')
  }

  function syncTabAttributes(): void {
    if (chatTab === null) return
    const activatable = !disposed && outline.length >= 2 && isChatActive()
    if (activatable) {
      ensureMenu()
      setAttributeIfChanged(chatTab, 'aria-haspopup', 'menu')
      setAttributeIfChanged(chatTab, 'aria-controls', menuId)
      setAttributeIfChanged(chatTab, 'aria-expanded', open ? 'true' : 'false')
    } else {
      clearTabAttributes(chatTab)
    }
  }

  function measureTabText(tab: HTMLElement): DOMRect | null {
    // The decoration lives inside the tab too; hide it while measuring so the
    // text geometry is the label's and never feeds back into its own placement.
    const previousDisplay = arrow === null ? null : arrow.style.display
    if (arrow !== null) arrow.style.display = 'none'
    try {
      const range = doc.createRange()
      range.selectNodeContents(tab)
      const rect = range.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) return rect
    } catch {
      /* fall through to the tab-relative fallback */
    } finally {
      if (arrow !== null) arrow.style.display = previousDisplay ?? ''
    }
    return null
  }

  function positionArrow(): void {
    if (chatTab === null || arrow === null || !chatTab.isConnected) return
    const tabRect = chatTab.getBoundingClientRect()
    if (tabRect.width <= 0 || tabRect.height <= 0) return
    const textRect = arrow.previousElementSibling?.getBoundingClientRect() ?? measureTabText(chatTab)
    let left: number
    let top: number
    if (textRect !== null) {
      left = textRect.right - tabRect.left + ARROW_GAP
      top = textRect.top + textRect.height / 2 - tabRect.top
    } else {
      left = tabRect.width - ARROW_SIZE - 2
      top = tabRect.height / 2
    }
    const maxLeft = Math.max(0, tabRect.width - 1 - ARROW_SIZE / 2 - ARROW_RADIUS)
    left = Math.min(Math.max(0, left), maxLeft)
    top = Math.min(Math.max(2, top), Math.max(2, tabRect.height - 2))
    const css = `left:${Math.round(left * 100) / 100}px;top:${Math.round(top * 100) / 100}px`
    if (css !== arrowStyle) {
      arrowStyle = css
      arrow.style.cssText = css
    }
  }

  // Native tabs are not positioned; an absolute arrow must not escape to the
  // viewport. Only add the inline containing block while the decoration exists,
  // and restore the inline value when the controller removes it or disposes.
  function ensureTabContainingBlock(): void {
    if (chatTab === null || tabPositionAdjusted) return
    if (win.getComputedStyle(chatTab).position !== 'static') return
    tabPositionPrevious = chatTab.style.position
    chatTab.style.position = 'relative'
    tabPositionAdjusted = true
  }

  function restoreTabPosition(): void {
    if (!tabPositionAdjusted) return
    if (chatTab !== null && chatTab.style.position === 'relative') chatTab.style.position = tabPositionPrevious
    tabPositionAdjusted = false
    tabPositionPrevious = ''
  }

  function ensureArrow(): void {
    if (chatTab === null) return
    if (arrow !== null && arrow.parentElement === chatTab && arrow.isConnected) return
    clearArrow()
    ensureTabContainingBlock()
    const decoration = doc.createElement('span')
    decoration.setAttribute('data-dsh-mobile-turn-menu-arrow', '')
    decoration.setAttribute('aria-hidden', 'true')
    decoration.setAttribute('data-open', open ? 'true' : 'false')
    arrow = decoration
    arrowOpen = open
    chatTab.append(decoration)
    arrowStyle = ''
    positionArrow()
  }

  function ensureMenu(): HTMLElement {
    if (menu !== null) return menu
    const element = doc.createElement('div')
    element.id = menuId
    element.setAttribute('role', 'menu')
    element.setAttribute('data-dsh-mobile-turn-menu', '')
    element.setAttribute('aria-labelledby', titleId)
    element.hidden = true
    element.addEventListener('click', onMenuClick)
    menu = element
    menuHead = null
    menuTitle = null
    itemButtons = []
    ;(doc.body ?? doc.documentElement).append(element)
    return element
  }

  function buildMenuContent(copy: TurnMenuCopy): void {
    const element = ensureMenu()
    element.replaceChildren()
    itemButtons = []
    const head = doc.createElement('div')
    head.setAttribute('data-dsh-mobile-turn-menu-head', '')
    head.setAttribute('role', 'presentation')
    const title = doc.createElement('div')
    title.id = titleId
    title.setAttribute('data-dsh-mobile-turn-menu-title', '')
    title.textContent = copy.title
    const count = doc.createElement('div')
    count.setAttribute('data-dsh-mobile-turn-menu-count', '')
    count.textContent = copy.count(outline.length)
    head.append(title, count)
    element.append(head)
    menuHead = head
    menuTitle = title
    for (const [index, entry] of outline.entries()) {
      const item = doc.createElement('button')
      item.type = 'button'
      item.setAttribute('role', 'menuitem')
      item.setAttribute('data-dsh-mobile-turn-menu-item', '')
      item.setAttribute('data-turn', String(entry.turn))
      item.tabIndex = -1
      if (index === currentIndex) item.setAttribute('aria-current', 'true')
      const topline = doc.createElement('span')
      topline.setAttribute('data-dsh-mobile-turn-topline', '')
      const label = doc.createElement('span')
      label.setAttribute('data-dsh-mobile-turn-label', '')
      label.textContent = copy.turn(entry.turn)
      const check = doc.createElement('span')
      check.setAttribute('data-dsh-mobile-turn-check', '')
      check.setAttribute('aria-hidden', 'true')
      check.textContent = index === currentIndex ? '✓' : ''
      topline.append(label, check)
      const prompt = doc.createElement('span')
      prompt.setAttribute('data-dsh-mobile-turn-prompt', '')
      prompt.textContent = entry.prompt !== '' ? entry.prompt : copy.promptEmpty
      if (entry.prompt === '') prompt.setAttribute('data-empty', 'true')
      const response = doc.createElement('span')
      response.setAttribute('data-dsh-mobile-turn-response', '')
      response.textContent = entry.response !== '' ? entry.response : copy.responseEmpty
      if (entry.response === '') response.setAttribute('data-empty', 'true')
      item.append(topline, prompt, response)
      element.append(item)
      itemButtons.push(item)
    }
  }

  function revealItem(item: HTMLElement): void {
    if (menu === null) return
    const headHeight = menuHead === null ? 0 : menuHead.getBoundingClientRect().height
    const menuRect = menu.getBoundingClientRect()
    const itemRect = item.getBoundingClientRect()
    const visibleTop = menuRect.top + Math.min(headHeight, menuRect.height)
    if (itemRect.top < visibleTop) menu.scrollTop -= visibleTop - itemRect.top
    else if (itemRect.bottom > menuRect.bottom) menu.scrollTop += itemRect.bottom - menuRect.bottom
  }

  function focusItem(index: number): void {
    const item = itemButtons[index]
    if (item === undefined) return
    item.focus({ preventScroll: true })
    revealItem(item)
  }

  function computeCurrentTurn(): number | null {
    const port = findConversationScrollport(doc, sessionId)
    if (port === null) return null
    const rows = readTurnRows(port)
    const portRect = port.getBoundingClientRect()
    const readingLine = portRect.top + Math.min(96, Math.max(0, port.clientHeight) * 0.2)
    return turnAtReadingLine(rows, readingLine)
  }

  function positionMenu(): void {
    if (menu === null || chatTab === null) return
    const anchor = chatTab.getBoundingClientRect()
    const visual = win.visualViewport
    const geometry = turnMenuGeometry(
      { left: anchor.left, right: anchor.right, bottom: anchor.bottom },
      {
        left: visual?.offsetLeft ?? 0, top: visual?.offsetTop ?? 0,
        width: visual?.width ?? win.innerWidth, height: visual?.height ?? win.innerHeight,
      },
    )
    menu.style.left = `${Math.round(geometry.left * 100) / 100}px`
    menu.style.top = `${Math.round(geometry.top * 100) / 100}px`
    menu.style.width = `${Math.round(geometry.width * 100) / 100}px`
    if (menuHead !== null) menuHead.style.position = geometry.maxHeight < MIN_MENU_SPACE ? 'static' : ''
    menu.style.maxHeight = `${Math.max(0, Math.round(geometry.maxHeight * 100) / 100)}px`
  }

  function openMenu(): void {
    if (disposed || chatTab === null || !isChatActive() || outline.length < 2) return
    const copy = turnMenuCopy(getLocale())
    currentIndex = currentTurnIndexFor(outline, computeCurrentTurn())
    const element = ensureMenu()
    buildMenuContent(copy)
    open = true
    element.hidden = false
    element.scrollTop = 0
    setArrowOpen(true)
    setAttributeIfChanged(chatTab, 'aria-expanded', 'true')
    positionMenu()
    if (currentIndex >= 0) focusItem(currentIndex)
  }

  function closeMenu(focusTab: boolean): void {
    if (!open) return
    open = false
    const element = menu
    const hadFocus = element !== null && element.contains(doc.activeElement)
    if ((focusTab || hadFocus) && chatTab !== null && chatTab.isConnected) chatTab.focus({ preventScroll: true })
    if (element !== null) {
      element.hidden = true
      element.replaceChildren()
    }
    menuHead = null
    menuTitle = null
    itemButtons = []
    currentIndex = -1
    setArrowOpen(false)
    syncTabAttributes()
  }

  function scrollPortToRow(port: HTMLElement, row: TurnRow): void {
    const portRect = port.getBoundingClientRect()
    port.scrollTop = turnScrollTarget({
      scrollTop: port.scrollTop,
      scrollHeight: port.scrollHeight,
      clientHeight: port.clientHeight,
      scrollerTop: portRect.top,
      rowTop: row.top,
    })
  }

  function waitForTurnRow(targetSession: string, entry: Pick<TurnOutlineEntry, 'turn' | 'seq'>): Promise<{ port: HTMLElement; row: TurnRow } | null> {
    return new Promise((resolve) => {
      let settled = false
      let timer: number | undefined
      const started = win.performance.now()
      const finish = (value: { port: HTMLElement; row: TurnRow } | null): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) win.clearTimeout(timer)
        if (cancelWait === cancel) cancelWait = null
        resolve(value)
      }
      const cancel = (): void => { finish(null) }
      cancelWait = cancel
      const check = (): void => {
        if (settled) return
        if (disposed || pendingTurn !== entry || !marker.isConnected || !isChatActive()
          || win.performance.now() - started >= TURN_RENDER_TIMEOUT_MS) {
          finish(null)
          return
        }
        const port = findConversationScrollport(doc, targetSession)
        if (port !== null) {
          const row = findTurnRow(port, entry.turn)
          if (row !== null) {
            finish({ port, row })
            return
          }
        }
        timer = win.setTimeout(check, 50)
      }
      check()
    })
  }

  async function selectTurn(entry: TurnOutlineEntry): Promise<void> {
    cancelPendingNavigation()
    const targetSession = sessionId
    closeMenu(false)
    if (chatTab !== null && chatTab.isConnected) chatTab.focus({ preventScroll: true })
    if (disposed) return
    const existingPort = findConversationScrollport(doc, targetSession)
    const existingRow = existingPort === null ? null : findTurnRow(existingPort, entry.turn)
    if (existingPort !== null && existingRow !== null) {
      scrollPortToRow(existingPort, existingRow)
      return
    }
    const binding = readSessionBinding(context, targetSession)
    const face = binding?.session
    if (face === undefined || face === null || typeof face.loadThrough !== 'function') return
    // A selection owns both waits. Once invalidated it cannot be revived by
    // a later projection that happens to contain the same turn and sequence.
    const request = { turn: entry.turn, seq: entry.seq }
    pendingTurn = request
    try {
      const loaded = await loadThroughWithTimeout(face, entry.seq, win, cancel => { cancelLoad = cancel })
      if (!loaded || pendingTurn !== request || !marker.isConnected || !isChatActive()) return
      const found = await waitForTurnRow(targetSession, request)
      if (found !== null && pendingTurn === request) scrollPortToRow(found.port, found.row)
    } finally {
      if (pendingTurn === request) pendingTurn = null
    }
  }

  function onMenuClick(event: Event): void {
    const target = event.target as { closest?: (selector: string) => Element | null } | null
    const item = target?.closest?.('[data-dsh-mobile-turn-menu-item]') as HTMLElement | null
    if (item === null || item === undefined || menu === null || !menu.contains(item)) return
    const raw = item.getAttribute('data-turn')
    const turn = parseTurnMarker(raw)
    if (turn === null) return
    const entry = outline.find(candidate => candidate.turn === turn)
    if (entry === undefined) return
    void selectTurn(entry)
  }

  function onTablistClick(event: Event): void {
    if (disposed) return
    const target = event.target as { closest?: (selector: string) => Element | null } | null
    const clicked = target?.closest?.('[role="tab"]') as HTMLElement | null
    if (clicked === null || clicked === undefined) return
    refresh()
    if (clicked !== chatTab || chatTab === null) return
    // Only the active Chat tab owns the menu. An inactive Chat tab keeps the
    // native click: the first tap switches back to Chat without opening a menu.
    if (chatTab.getAttribute('aria-selected') !== 'true' || outline.length < 2) return
    if (open) closeMenu(false)
    else openMenu()
  }

  function onReadingInput(event: Event): void {
    if (pendingTurn === null || !(event.target instanceof Element)) return
    const target = event.target
    if (target.closest('[data-composer-seat], [data-composer-card], input, textarea, select, [contenteditable], [role="textbox"]')) return
    if (event instanceof WheelEvent && Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
    if (event.type === 'touchstart' || event.type === 'touchmove') {
      const touches = (event as TouchEvent).touches
      const touch = touches.length === 1 ? touches[0] : undefined
      if (event.type === 'touchstart') {
        touchOrigin = touch
        return
      }
      if (!touch || !touchOrigin || touch.identifier !== touchOrigin.identifier
        || Math.abs(touch.clientY - touchOrigin.clientY) <= Math.abs(touch.clientX - touchOrigin.clientX)) return
    }
    if (event instanceof KeyboardEvent) {
      if (event.key === ' ' && target.closest('button, a, [role="button"], [role="tab"], [role="menuitem"]')) return
      if (target === doc.body || target === chatTab) {
        cancelPendingNavigation()
        return
      }
    }
    if (findConversationScrollport(doc, sessionId)?.contains(target)) cancelPendingNavigation()
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (pendingTurn !== null && !event.isComposing
      && ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) {
      onReadingInput(event)
    }
    if (!open || menu === null) return
    if (event.isComposing) return
    const key = event.key
    if (key === 'Escape' || key === 'Tab') {
      event.preventDefault()
      event.stopPropagation()
      closeMenu(true)
      return
    }
    const focused = itemButtons.indexOf(doc.activeElement as HTMLButtonElement)
    const base = focused >= 0 ? focused : currentIndex
    const next = moveTurnMenuIndex(base, itemButtons.length, key)
    if (next === null) return
    event.preventDefault()
    event.stopPropagation()
    focusItem(next)
  }

  function onPointerDown(event: Event): void {
    if (!open) return
    const target = event.target as Node | null
    if (target !== null && menu !== null && menu.contains(target)) return
    if (target !== null && chatTab !== null) {
      const element = target as { closest?: (selector: string) => Element | null }
      const tab = element.closest?.('[role="tab"]') ?? null
      if (tab !== null && tab === chatTab) return
    }
    closeMenu(false)
  }

  function onScroll(event: Event): void {
    if (!open) return
    const target = event.target as Node | null
    if (target !== null && menu !== null && target !== doc && menu.contains(target)) return
    closeMenu(false)
  }

  function onViewportChange(): void {
    if (open) closeMenu(false)
    positionArrow()
  }

  const Observer = (win as unknown as { MutationObserver: typeof MutationObserver }).MutationObserver ?? MutationObserver
  observer = new Observer(() => { refresh() })
  const Resizer = (win as unknown as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver
  if (typeof Resizer === 'function') {
    resizeObserver = new Resizer(() => { positionArrow() })
  }

  function bindHeader(): void {
    const next = marker.closest('header') as HTMLElement | null
    if (next === header) return
    observer?.disconnect()
    header = next
    if (header !== null && observer !== null) {
      observer.observe(header, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['aria-selected', 'class', 'role', 'data-conversation-tabs', 'hidden'],
      })
    }
  }

  function refresh(): void {
    if (disposed) return
    bindHeader()
    const nextTablist = header === null ? null : findTablist(header)
    if (nextTablist !== tablist) {
      if (clickBoundTo !== null) clickBoundTo.removeEventListener('click', onTablistClick)
      tablist = nextTablist
      clickBoundTo = nextTablist
      nextTablist?.addEventListener('click', onTablistClick)
    }
    const nextTab = tablist === null ? null : findChatTab(tablist)
    if (nextTab !== chatTab) {
      clearArrow()
      clearTabAttributes(chatTab)
      if (chatTab !== null) resizeObserver?.unobserve(chatTab)
      chatTab = nextTab
      if (chatTab !== null) resizeObserver?.observe(chatTab)
    }
    const usable = header !== null && tablist !== null && tablist.isConnected && chatTab !== null && chatTab.isConnected && outline.length >= 2
    const active = usable && isChatActive()
    if (chatActive && !active) cancelPendingNavigation()
    chatActive = active
    if (!usable) {
      clearArrow()
      clearTabAttributes(chatTab)
      if (open) closeMenu(false)
      return
    }
    ensureArrow()
    positionArrow()
    if (!active && open) closeMenu(false)
    syncTabAttributes()
  }

  doc.addEventListener('pointerdown', onPointerDown, true)
  doc.addEventListener('wheel', onReadingInput, { capture: true, passive: true })
  doc.addEventListener('touchstart', onReadingInput, { capture: true, passive: true })
  doc.addEventListener('touchmove', onReadingInput, { capture: true, passive: true })
  doc.addEventListener('keydown', onKeyDown, true)
  doc.addEventListener('scroll', onScroll, { capture: true, passive: true })
  win.addEventListener('resize', onViewportChange)
  win.addEventListener('orientationchange', onViewportChange)
  win.visualViewport?.addEventListener('resize', onViewportChange)
  win.visualViewport?.addEventListener('scroll', onViewportChange)

  refresh()

  return {
    setOutline(next: readonly TurnOutlineEntry[]): void {
      if (disposed) return
      const nextKey = turnOutlineKey(next)
      const changed = nextKey !== outlineKey
      outline = next
      if (pendingTurn !== null && !currentOutlineHas(pendingTurn)) cancelPendingNavigation()
      outlineKey = nextKey
      refresh()
      if (changed && open) closeMenu(false)
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      cancelPendingNavigation()
      if (open) closeMenu(false)
      if (menu !== null && menu.contains(doc.activeElement) && chatTab !== null && chatTab.isConnected) {
        chatTab.focus({ preventScroll: true })
      }
      open = false
      observer?.disconnect()
      observer = null
      resizeObserver?.disconnect()
      resizeObserver = null
      if (clickBoundTo !== null) clickBoundTo.removeEventListener('click', onTablistClick)
      clickBoundTo = null
      tablist = null
      clearArrow()
      clearTabAttributes(chatTab)
      chatTab = null
      if (menu !== null) {
        menu.removeEventListener('click', onMenuClick)
        menu.remove()
      }
      menu = null
      menuHead = null
      menuTitle = null
      itemButtons = []
      doc.removeEventListener('pointerdown', onPointerDown, true)
      doc.removeEventListener('wheel', onReadingInput, true)
      doc.removeEventListener('touchstart', onReadingInput, true)
      doc.removeEventListener('touchmove', onReadingInput, true)
      doc.removeEventListener('keydown', onKeyDown, true)
      doc.removeEventListener('scroll', onScroll, true)
      win.removeEventListener('resize', onViewportChange)
      win.removeEventListener('orientationchange', onViewportChange)
      win.visualViewport?.removeEventListener('resize', onViewportChange)
      win.visualViewport?.removeEventListener('scroll', onViewportChange)
      style.remove()
    },
  }
}

export interface SessionTurnMenuSlotProps {
  /** Session identity supplied by the public session header slot. */
  readonly sessionId?: unknown
  /** Generic projection hook supplied by the public session slot props. */
  readonly useProjection?: unknown
  readonly useConversation?: unknown
}

export interface SessionTurnMenuProps extends SessionTurnMenuSlotProps {
  /** Client context used only to read the public `sessions` service at jump time. */
  readonly context?: TurnMenuServiceContext | undefined
  /** Locale resolved at menu-open time. */
  readonly getLocale?: (() => MobileControlLocale) | undefined
}

/**
 * Session-scope header slot component. It renders a hidden marker in the header
 * actions row and installs the DOM controller on it; with the feature off this
 * component is never registered, so neither the marker nor any style exists.
 */
export function SessionTurnMenu({
  sessionId,
  useProjection,
  useConversation,
  context,
  getLocale,
}: SessionTurnMenuProps): ReactElement {
  const markerRef = useRef<HTMLSpanElement | null>(null)
  const readProjection = typeof useProjection === 'function' ? useProjection as (key: string) => unknown : null
  const projection = readProjection === null ? undefined : readProjection('turnOutline')
  // DSH excludes the whole-log projection when inherited history is folded.
  // The projection alone cannot distinguish inherited turns from local turns.
  const inheritedFolded = typeof useConversation === 'function'
    && useConversation((snapshot: { inheritedHistoryFolded?: boolean }) => snapshot.inheritedHistoryFolded === true)
  const outline = inheritedFolded ? [] : normalizeTurnOutline(projection)
  const key = turnOutlineKey(outline)
  const latestOutline = useRef(outline)
  latestOutline.current = outline
  const latestLocale = useRef(getLocale)
  latestLocale.current = getLocale
  const controllerRef = useRef<SessionTurnMenuController | null>(null)

  useLayoutEffect(() => {
    const marker = markerRef.current
    if (marker === null || typeof sessionId !== 'string' || sessionId === '') return undefined
    const controller = installSessionTurnMenu({
      marker,
      sessionId,
      outline: latestOutline.current,
      context,
      getLocale: () => latestLocale.current?.() ?? 'en',
    })
    controllerRef.current = controller
    return () => {
      if (controllerRef.current === controller) controllerRef.current = null
      controller.dispose()
    }
  }, [sessionId, context])

  useLayoutEffect(() => {
    controllerRef.current?.setOutline(latestOutline.current)
  }, [key])

  return createElement('span', {
    hidden: true,
    'aria-hidden': 'true',
    'data-dsh-mobile-turn-menu-marker': '',
    style: { display: 'none' },
    ref: markerRef,
  })
}
