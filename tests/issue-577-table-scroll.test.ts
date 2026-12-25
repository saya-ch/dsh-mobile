import { describe, expect, it } from 'vitest'
import {
  ensureMobileTableScrollContainer,
  isReusableHostTableScroller,
  NATIVE_MOBILE_STYLES,
} from '../src/native-mobile.js'

class FakeClassList {
  private readonly tokens: Set<string>

  constructor(initial: string[] = []) {
    this.tokens = new Set(initial)
  }

  contains(token: string): boolean {
    return this.tokens.has(token)
  }

  [Symbol.iterator](): IterableIterator<string> {
    return this.tokens[Symbol.iterator]()
  }

  get value(): string {
    return [...this.tokens].join(' ')
  }
}

class FakeElement {
  readonly dataset: Record<string, string> = {}
  readonly style: Record<string, string> = {}
  readonly children: FakeElement[] = []
  readonly attributes = new Map<string, string>()
  readonly classList: FakeClassList
  parentElement: FakeElement | null = null

  constructor(
    readonly tagName: string,
    classes: string[] = [],
  ) {
    this.classList = new FakeClassList(classes)
  }

  get className(): string {
    return this.classList.value
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      if (node.parentElement !== null) {
        const index = node.parentElement.children.indexOf(node)
        if (index >= 0) node.parentElement.children.splice(index, 1)
      }
      node.parentElement = this
      this.children.push(node)
    }
  }

  before(node: FakeElement): void {
    const parent = this.parentElement
    if (parent === null) return
    const index = parent.children.indexOf(this)
    if (index < 0) return
    node.parentElement = parent
    parent.children.splice(index, 0, node)
  }
}

function asHtml<T>(value: FakeElement): T {
  return value as unknown as T
}

function installFakeDocument(computedOverflow?: WeakMap<FakeElement, string>): { created: FakeElement[]; restore: () => void } {
  const created: FakeElement[] = []
  const previousDocument = (globalThis as { document?: unknown }).document
  const previousHtmlElement = (globalThis as { HTMLElement?: unknown }).HTMLElement
  const previousGetComputedStyle = (globalThis as { getComputedStyle?: unknown }).getComputedStyle

  Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: FakeElement })
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: (tag: string) => {
        const node = new FakeElement(tag.toUpperCase())
        created.push(node)
        return node
      },
    },
  })
  Object.defineProperty(globalThis, 'getComputedStyle', {
    configurable: true,
    value: (node: FakeElement) => ({ overflowX: computedOverflow?.get(node) ?? node.style.overflowX ?? 'visible' }),
  })

  return {
    created,
    restore: () => {
      if (previousDocument === undefined) delete (globalThis as { document?: unknown }).document
      else Object.defineProperty(globalThis, 'document', { configurable: true, value: previousDocument })
      if (previousHtmlElement === undefined) delete (globalThis as { HTMLElement?: unknown }).HTMLElement
      else Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: previousHtmlElement })
      if (previousGetComputedStyle === undefined) delete (globalThis as { getComputedStyle?: unknown }).getComputedStyle
      else Object.defineProperty(globalThis, 'getComputedStyle', { configurable: true, value: previousGetComputedStyle })
    },
  }
}

describe('issue #577 reusable host table scroll containers', () => {
  it('forces horizontal scrolling and resets resting bottom padding on marked wrappers', () => {
    const rule = NATIVE_MOBILE_STYLES.split('\n')
      .map(line => line.trim())
      .find(line => line.startsWith('[data-dsh-mobile-table-scroll] {'))
    expect(rule).toBeDefined()
    expect(rule).toContain('overflow-x:auto !important;')
    expect(rule).toContain('padding-bottom:0 !important;')
    expect(rule).toContain('overscroll-behavior-x:contain;')
  })

  it('reuses DSH _tableScroll / md-table-wide wrappers even when resting overflow-x is hidden', () => {
    const { created, restore } = installFakeDocument()
    try {
      const center = new FakeElement('DIV')
      for (const classes of [
        ['abc12_tableScroll', 'md-table-wide'],
        ['_tableScroll_abc12'],
        ['tableScroll-abc12'],
        ['MarkdownText-module__tableScroll___a1B2c'],
        ['tableScroll'],
      ]) {
        const hostWrapper = new FakeElement('DIV', classes)
        hostWrapper.style.overflowX = 'hidden'
        const table = new FakeElement('TABLE')
        hostWrapper.append(table)
        center.append(hostWrapper)

        expect(isReusableHostTableScroller(asHtml(hostWrapper), asHtml(center))).toBe(true)
        const first = ensureMobileTableScrollContainer(asHtml(table), asHtml(center))
        const second = ensureMobileTableScrollContainer(asHtml(table), asHtml(center))

        expect(first).toBe(hostWrapper)
        expect(second).toBe(hostWrapper)
        expect(hostWrapper.dataset.dshMobileTableScroll).toBe('true')
        expect(table.parentElement).toBe(hostWrapper)
      }
      expect(created).toHaveLength(0)

      // False-positive class names must not be treated as table scrollers.
      for (const cls of ['tableScrollBar', 'tableScrollWrapper', 'myTableScroll']) {
        const el = new FakeElement('DIV', [cls])
        el.append(new FakeElement('TABLE'))
        expect(isReusableHostTableScroller(asHtml(el), asHtml(center))).toBe(false)
      }
    } finally {
      restore()
    }
  })

  it('reuses a single-child stylesheet-computed horizontal scroller without nesting', () => {
    const computed = new WeakMap<FakeElement, string>()
    const { created, restore } = installFakeDocument(computed)
    try {
      for (const overflow of ['auto', 'scroll']) {
        const center = new FakeElement('DIV')
        const hostWrapper = new FakeElement('DIV')
        computed.set(hostWrapper, overflow)
        const table = new FakeElement('TABLE')
        hostWrapper.append(table)
        center.append(hostWrapper)

        const result = ensureMobileTableScrollContainer(asHtml(table), asHtml(center))
        expect(result).toBe(hostWrapper)
        expect(hostWrapper.dataset.dshMobileTableScroll).toBe('true')
        expect(table.parentElement).toBe(hostWrapper)
      }
      expect(created).toHaveLength(0)
    } finally {
      restore()
    }
  })

  it('wraps tables when the parent is center, a table cell, a dialog/tabpanel, multi-child, or a layout container', () => {
    const { created, restore } = installFakeDocument()
    try {
      const center = new FakeElement('DIV')
      center.style.overflowX = 'auto'
      const bareTable = new FakeElement('TABLE')
      center.append(bareTable)
      expect(isReusableHostTableScroller(asHtml(center), asHtml(center))).toBe(false)

      const wrapped = ensureMobileTableScrollContainer(asHtml(bareTable), asHtml(center)) as unknown as FakeElement
      expect(wrapped).not.toBe(center)
      expect(wrapped.dataset.dshMobileTableScroll).toBe('true')
      expect(bareTable.parentElement).toBe(wrapped)
      expect(created).toHaveLength(1)

      // Idempotent on subsequent sync passes.
      const again = ensureMobileTableScrollContainer(asHtml(bareTable), asHtml(center)) as unknown as FakeElement
      expect(again).toBe(wrapped)
      expect(created).toHaveLength(1)

      for (const tag of ['TD', 'TH']) {
        const cell = new FakeElement(tag)
        cell.style.overflowX = 'auto'
        cell.append(new FakeElement('TABLE'))
        expect(isReusableHostTableScroller(asHtml(cell), asHtml(center))).toBe(false)
      }

      for (const role of ['dialog', 'tabpanel']) {
        const el = new FakeElement('DIV')
        el.attributes.set('role', role)
        el.style.overflowX = 'auto'
        el.append(new FakeElement('TABLE'))
        expect(isReusableHostTableScroller(asHtml(el), asHtml(center))).toBe(false)
      }

      for (const flag of ['dshMobileMessageColumn', 'dshMobileMessageScroll', 'dshMobileView', 'conversationScroll'] as const) {
        const container = new FakeElement('DIV')
        container.dataset[flag] = 'true'
        container.style.overflowX = 'auto'
        const table = new FakeElement('TABLE')
        container.append(table)
        expect(isReusableHostTableScroller(asHtml(container), asHtml(center))).toBe(false)
        const result = ensureMobileTableScrollContainer(asHtml(table), asHtml(center)) as unknown as FakeElement
        expect(result).not.toBe(container)
        expect(table.parentElement).toBe(result)
      }

      const multi = new FakeElement('DIV')
      multi.style.overflowX = 'auto'
      const multiTable = new FakeElement('TABLE')
      multi.append(multiTable, new FakeElement('P'))
      expect(isReusableHostTableScroller(asHtml(multi), asHtml(center))).toBe(false)
      const wrappedMulti = ensureMobileTableScrollContainer(asHtml(multiTable), asHtml(center)) as unknown as FakeElement
      expect(wrappedMulti).not.toBe(multi)
      expect(multiTable.parentElement).toBe(wrappedMulti)
    } finally {
      restore()
    }
  })
})
