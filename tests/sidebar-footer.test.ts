import { act, Children, createElement, type ReactElement, type ReactNode } from 'react'
// @ts-expect-error - react-dom ships no types here; verified at runtime
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, CONTROL_STYLES } from '../src/client.js'

class FakeElement extends EventTarget {
  readonly nodeType = 1
  readonly namespaceURI = 'http://www.w3.org/1999/xhtml'
  readonly style = {}
  readonly children: FakeElement[] = []
  checked = false
  type = ''
  name = ''
  value = ''
  readonly dataset: Record<string, string> = {}
  readonly attributes = new Map<string, string>()
  parent: FakeElement | undefined
  className = ''
  hidden = false
  id = ''
  lang = ''
  textContent = ''

  constructor(readonly tagName: string, readonly ownerDocument?: FakeDocument) { super() }
  get nodeName(): string { return this.tagName.toUpperCase() }
  get parentNode(): FakeElement | undefined { return this.parent }
  appendChild(child: FakeElement): void { this.append(child) }
  removeChild(child: FakeElement): void { child.remove() }
  focus(): void {}

  get classList() {
    return {
      toggle: (name: string, enabled: boolean) => {
        const names = new Set(this.className.split(' ').filter(Boolean))
        if (enabled) names.add(name)
        else names.delete(name)
        this.className = [...names].join(' ')
      },
    }
  }

  append(...children: FakeElement[]): void {
    for (const child of children) {
      child.remove()
      child.parent = this
      this.children.push(child)
    }
  }

  remove(): void {
    if (this.parent === undefined) return
    this.parent.children.splice(this.parent.children.indexOf(this), 1)
    this.parent = undefined
  }

  setAttribute(name: string, value: string): void { this.attributes.set(name, value) }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null }
  removeAttribute(name: string): void { this.attributes.delete(name) }
  contains(target: unknown): boolean { return target === this || this.children.some(child => child.contains(target)) }

  descendants(): FakeElement[] {
    return this.children.flatMap(child => [child, ...child.descendants()])
  }

  querySelectorAll(selector: string): FakeElement[] {
    return this.children.flatMap(child => [
      ...(child.className.split(' ').includes(selector.slice(1)) ? [child] : []),
      ...child.querySelectorAll(selector),
    ])
  }
}

class FakeDocument extends EventTarget {
  readonly documentElement = { lang: 'en-US' }
  readonly head = new FakeElement('head')
  readonly body = new FakeElement('body')
  readonly activeElement = null
  createElement(tag: string): FakeElement { return new FakeElement(tag, this) }
  createTextNode(text: string): FakeElement {
    const node = new FakeElement('#text', this)
    Object.defineProperty(node, 'nodeType', { value: 3 })
    node.textContent = text
    return node
  }
  querySelectorAll(selector: string): FakeElement[] { return this.body.querySelectorAll(selector) }
  querySelector(selector: string): FakeElement | null { return this.querySelectorAll(selector)[0] ?? null }
}

interface TriggerProps {
  'aria-expanded': boolean
  'aria-controls': string
  'aria-label': string
  className: string
  lang: string
  title: string
  type: string
  children: ReactNode
  onClick(): void
}

const cleanup: (() => void)[] = []

afterEach(() => {
  for (const remove of cleanup.splice(0).reverse()) remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const hideFooterKey = 'dsh-mobile:desktop:hide-footer'

function installFooter(locale = 'en-US', hostname = 'localhost', initiallyHidden = false) {
  vi.useFakeTimers()
  const document = new FakeDocument()
  document.documentElement.lang = locale
  const saved = new Map<string, string>()
  if (initiallyHidden) saved.set(hideFooterKey, '1')
  const localStorage = {
    getItem: vi.fn((key: string) => saved.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { saved.set(key, value) }),
    removeItem: vi.fn((key: string) => { saved.delete(key) }),
  }
  const window = Object.assign(new EventTarget(), {
    document, localStorage,
    HTMLIFrameElement: class {}, setTimeout, clearTimeout, setInterval, clearInterval,
  })
  const disconnect = vi.fn()
  const disposeSlot = vi.fn()
  let launcherAvailable = true
  let onLauncherChange: (() => void) | undefined
  let installSettings: (() => () => void) | undefined
  let disposeSettings: (() => void) | undefined
  const injectSlot = vi.fn((name: string, install: () => () => void) => {
    if (name === 'sidebar.footer.action') return install()
    expect(name).toBe('settings.section')
    // Injection waits for the host to declare the slot and survives its withdrawal.
    installSettings = install
    return () => {
      installSettings = undefined
      disposeSettings?.()
      disposeSettings = undefined
    }
  })
  let renderer: ((wide: boolean) => ReactElement<TriggerProps>) | undefined
  let section: ((props: { close: () => void }) => ReactNode) | undefined

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('localStorage', localStorage)
  vi.stubGlobal('document', document)
  vi.stubGlobal('window', window)
  vi.stubGlobal('location', { hostname, search: '' })
  vi.stubGlobal('navigator', { languages: ['en-US'], language: 'en-US' })
  vi.stubGlobal('Node', FakeElement)
  vi.stubGlobal('HTMLElement', FakeElement)
  vi.stubGlobal('MutationObserver', class {
    observe(): void {}
    disconnect = disconnect
  })
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))

  apply({
    effect(install) {
      const remove = install()
      if (remove !== undefined) cleanup.push(remove)
    },
    get: () => ({ isLoopback: true }),
    slots: {
      inject: injectSlot,
      entries: key => key === 'sidebar.settings' && launcherAvailable ? [{}] : [],
      subscribe(key, listener) {
        expect(key).toBe('sidebar.settings')
        onLauncherChange = listener
        return () => { onLauncherChange = undefined }
      },
      register(options, component) {
        expect(options.id).toBe('dsh-mobile')
        if (options.name === 'settings.section') {
          expect(options.label).toBeTypeOf('function')
          expect((options.label as () => string)()).toBe('Mobile access')
          section = component as typeof section
          return () => { section = undefined }
        }
        expect(options).toMatchObject({ name: 'sidebar.footer.action', order: 40 })
        expect(renderer).toBeUndefined()
        renderer = wide => component({ wide } as never) as ReactElement<TriggerProps>
        return () => { renderer = undefined; disposeSlot() }
      },
    },
  })

  return {
    document,
    disconnect,
    disposeSlot,
    injectSlot,
    localStorage,
    get registered() { return renderer !== undefined },
    setLauncherAvailable(available: boolean) {
      launcherAvailable = available
      onLauncherChange?.()
    },
    declareSettings() {
      expect(installSettings).toBeDefined()
      disposeSettings ??= installSettings?.()
      const Settings = section
      if (Settings === undefined) throw new Error('Mobile Access settings were not registered')
      const close = vi.fn()
      const container = document.createElement('div')
      const root = createRoot(container)
      act(() => { root.render(createElement(Settings, { close })) })
      let mounted = true
      const unmount = () => {
        if (!mounted) return
        act(() => { root.unmount() })
        mounted = false
      }
      cleanup.push(unmount)
      return {
        close,
        unmount,
        get checkbox() {
          const input = container.descendants().find(node => node.tagName === 'input' && node.type === 'checkbox')
          if (input === undefined) throw new Error('Missing footer checkbox')
          return input
        },
        get openButton() {
          const button = container.descendants().find(node => node.tagName === 'button' && node.getAttribute('aria-controls'))
          if (button === undefined) throw new Error('Missing panel button')
          return button
        },
        get error() { return container.descendants().find(node => node.getAttribute('role') === 'alert')?.textContent },
        click(target: FakeElement) {
          if (target.type === 'checkbox') target.checked = !target.checked
          // React delegates clicks to the root. The fake DOM has no bubbling.
          const event = new Event('click', { bubbles: true })
          Object.defineProperty(event, 'target', { value: target })
          act(() => { container.dispatchEvent(event) })
        },
        withdraw() {
          unmount()
          disposeSettings?.()
          disposeSettings = undefined
          expect(section).toBeUndefined()
        },
      }
    },
    render(wide: boolean): ReactElement<TriggerProps> {
      if (renderer === undefined) throw new Error('Mobile Access footer was not registered')
      return renderer(wide)
    },
    mount(wide: boolean) {
      const tree = this.render(wide)
      const button = new FakeElement('button')
      button.className = tree.props.className
      button.setAttribute('aria-expanded', String(tree.props['aria-expanded']))
      button.addEventListener('click', tree.props.onClick)
      document.body.append(button)
      return { tree, button }
    },
  }
}

function declarations(selector: string): Record<string, string> {
  const start = CONTROL_STYLES.indexOf(`${selector}{`)
  expect(start, `missing CSS rule ${selector}`).toBeGreaterThanOrEqual(0)
  const body = CONTROL_STYLES.slice(start + selector.length + 1, CONTROL_STYLES.indexOf('}', start))
  return Object.fromEntries(body.split(';').filter(Boolean).map(declaration => {
    const colon = declaration.indexOf(':')
    return [declaration.slice(0, colon), declaration.slice(colon + 1)]
  }))
}

describe('desktop Mobile Access footer', () => {
  it('shares the footer row geometry and the compact icon target', () => {
    expect(declarations('.dsh-mobile-control__trigger')).toMatchObject({
      'box-sizing': 'border-box',
      flex: '1 1 auto',
      gap: 'var(--dsh-sidebar-label-gap,6px)',
      width: '100%',
      height: '42px',
      margin: '4px 2px',
      padding: '0 calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px))',
      border: '0',
      'border-inline': 'var(--dsh-sidebar-paint-inset,3px) solid transparent',
      'background-clip': 'padding-box',
      'border-radius': 'var(--dsw-radius-md,12px)',
      'font-family': 'inherit',
      'font-size': '14px',
      'line-height': '22px',
      color: 'var(--dsw-alias-label-primary,#16181d)',
    })
    expect(declarations('.dsh-mobile-control__trigger.is-icon')).toMatchObject({
      flex: '0 0 auto',
      width: '36px',
      'min-width': '36px',
      height: '36px',
      margin: '4px 2px',
      padding: '0',
      gap: '0',
      'justify-content': 'center',
      'border-inline': '0',
      'border-radius': 'var(--dsw-radius-md,12px)',
    })
    expect(declarations('.dsh-mobile-control__trigger-icon')).toMatchObject({ width: '16px', height: '16px' })
    expect(declarations('.dsh-mobile-control__trigger.is-icon>.dsh-mobile-control__trigger-icon')).toEqual({ width: '18px', height: '18px' })
  })

  it('uses theme tokens for hover, pressed, expanded, and visible keyboard focus', () => {
    expect(declarations('.dsh-mobile-control__trigger:hover')['background-color']).toBe('var(--dsw-alias-interactive-bg-hover,#f1f3f6)')
    expect(declarations('.dsh-mobile-control__trigger:active,.dsh-mobile-control__trigger[aria-expanded="true"]')['background-color']).toBe('var(--dsw-alias-interactive-bg-active,#e8ebf0)')
    // Scoped above `.dsh-mobile-control button:focus-visible`, which is more specific.
    expect(declarations('.dsh-mobile-control .dsh-mobile-control__trigger:focus-visible')).toEqual({
      outline: '2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,currentColor))',
      'outline-offset': '-2px',
    })
    expect(CONTROL_STYLES).not.toContain('.dsh-mobile-control__trigger-icon::after')
  })

  it('lets a shared row size the label form by its own text instead of a fixed 44px', () => {
    expect(declarations('.dsh-mobile-control__trigger.is-shared')).toEqual({
      flex: '0 0 auto',
      width: 'auto',
      'max-width': '100%',
    })
    // The seat counts its peers through the capacity contract; the old
    // :only-child heuristic made one labelled button and two bare icons.
    expect(CONTROL_STYLES).not.toContain('.dsh-mobile-control__trigger:not(.is-rail):not(:only-child)')
    expect(CONTROL_STYLES).not.toContain('.dsh-mobile-control__trigger.is-rail')
  })

  it.each([
    ['en-US', 'Mobile access', 'Mobile page modules', 'Mobile defaults for this computer. Desktop plugins are unchanged.', 'Manage'],
    ['zh-CN', '移动访问', '移动页面模块', '设置此电脑的移动访问默认项；电脑插件不变。', '管理'],
    ['it-IT', 'Accesso mobile', 'Moduli della pagina mobile', 'Predefiniti mobile del computer; i plugin non cambiano.', 'Gestisci'],
  ])('keeps a localized accessible name, desktop Settings card, and vector icon in both widths for %s', (locale, label, modulesTitle, modulesDesc, manageLabel) => {
    const footer = installFooter(locale)
    expect(footer.injectSlot).toHaveBeenCalledWith('sidebar.footer.action', expect.any(Function))
    const settingsCard = footer.document.querySelector('.is-settings')?.querySelectorAll('.dsh-mobile-control__settings-card')[0] ?? null
    expect(settingsCard).not.toBeNull()
    expect(settingsCard?.querySelectorAll('.dsh-module-title')[0]?.textContent).toBe(modulesTitle)
    expect(settingsCard?.querySelectorAll('.dsh-module-description')[0]?.textContent).toBe(modulesDesc)
    expect(settingsCard?.querySelectorAll('.dsh-module-button')[0]?.textContent).toBe(manageLabel)
    for (const wide of [true, false]) {
      const tree = footer.render(wide)
      const children = Children.toArray(tree.props.children) as ReactElement<{ children?: ReactNode }>[]
      expect(tree.type).toBe('button')
      expect(tree.props).toMatchObject({ 'aria-label': label, title: label, type: 'button', 'aria-expanded': false })
      expect(tree.props.className.includes('is-icon')).toBe(!wide)
      expect(children[0]?.type).toBe('svg')
      expect(children[0]?.props).toMatchObject({
        'aria-hidden': true,
        focusable: false,
        width: 18,
        height: 18,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.25,
      })
      // The label stays in the tree in both forms; CSS hides it for the icon target.
      expect(children).toHaveLength(2)
      expect(children[1]?.props.children).toBe(label)
    }
  })

  it('opens the same panel asynchronously after closing Settings, even with the footer hidden', () => {
    const footer = installFooter()
    const panel = footer.document.querySelector('.dsh-mobile-control__panel')
    const controls = footer.render(true).props['aria-controls']
    const settings = footer.declareSettings()
    expect(panel?.id).toBe(controls)
    expect(settings.openButton.getAttribute('aria-controls')).toBe(controls)
    settings.close.mockImplementation(settings.unmount)
    settings.click(settings.checkbox)
    expect(footer.registered).toBe(false)
    settings.click(settings.openButton)
    expect(settings.close).toHaveBeenCalledOnce()
    expect(panel?.hidden).toBe(true)
    vi.advanceTimersToNextTimer()
    expect(panel?.hidden).toBe(false)
    expect(footer.document.querySelector('.dsh-mobile-control__panel')).toBe(panel)
  })

  it('releases and restores the footer registration when the display checkbox changes', () => {
    const footer = installFooter()
    const settings = footer.declareSettings()
    expect(settings.checkbox.checked).toBe(true)
    settings.click(settings.checkbox)
    expect(settings.checkbox.checked).toBe(false)
    expect(footer.localStorage.getItem(hideFooterKey)).toBe('1')
    expect(footer.disposeSlot).toHaveBeenCalledOnce()
    expect(footer.registered).toBe(false)
    settings.click(settings.checkbox)
    expect(settings.checkbox.checked).toBe(true)
    expect(footer.localStorage.getItem(hideFooterKey)).toBeNull()
    expect(footer.render(false).props['aria-label']).toBe('Mobile access')
  })

  it('keeps an entry point while Settings is absent and reapplies the saved choice when it returns', () => {
    const footer = installFooter('en-US', 'localhost', true)
    expect(footer.registered).toBe(true)
    const settings = footer.declareSettings()
    expect(settings.checkbox.checked).toBe(false)
    expect(footer.registered).toBe(false)
    settings.withdraw()
    expect(footer.registered).toBe(true)
    expect(footer.localStorage.getItem(hideFooterKey)).toBe('1')
    expect(footer.declareSettings().checkbox.checked).toBe(false)
    expect(footer.registered).toBe(false)
  })

  it('restores the footer if the settings launcher disappears while the section remains', () => {
    const footer = installFooter('en-US', 'localhost', true)
    footer.declareSettings()
    expect(footer.registered).toBe(false)
    footer.setLauncherAvailable(false)
    expect(footer.registered).toBe(true)
    footer.setLauncherAvailable(true)
    expect(footer.registered).toBe(false)
  })

  it('keeps the Plugins page and Settings dialog in sync when both are mounted', () => {
    const footer = installFooter()
    const plugins = footer.declareSettings()
    const settings = footer.declareSettings()
    settings.click(settings.checkbox)
    expect(plugins.checkbox.checked).toBe(false)
    settings.unmount()
    plugins.click(plugins.checkbox)
    expect(footer.registered).toBe(true)
    expect(footer.localStorage.getItem(hideFooterKey)).toBeNull()
  })

  it('cancels a pending open without restoring the hidden footer on unload', () => {
    const footer = installFooter('en-US', 'localhost', true)
    const settings = footer.declareSettings()
    const panel = footer.document.querySelector('.dsh-mobile-control__panel')
    settings.close.mockImplementation(settings.unmount)
    settings.click(settings.openButton)
    cleanup.pop()?.()
    const registrations = footer.injectSlot.mock.calls.length
    cleanup.pop()?.()
    vi.advanceTimersByTime(16)
    expect(footer.injectSlot).toHaveBeenCalledTimes(registrations)
    expect(footer.registered).toBe(false)
    expect(panel?.hidden).toBe(true)
    expect(footer.document.querySelector('.dsh-mobile-control__panel')).toBeNull()
  })

  it('keeps the footer visible when the saved preference cannot be read', () => {
    const footer = installFooter('en-US', 'localhost', true)
    footer.localStorage.getItem.mockImplementationOnce(() => { throw new Error('Storage unavailable') })
    const settings = footer.declareSettings()
    expect(settings.checkbox.checked).toBe(true)
    expect(footer.registered).toBe(true)
  })

  it.each([false, true])('preserves the checkbox and footer on storage failure (hidden=%s)', hidden => {
    const footer = installFooter('en-US', 'localhost', hidden)
    const settings = footer.declareSettings()
    const save = hidden ? footer.localStorage.removeItem : footer.localStorage.setItem
    save.mockImplementationOnce(() => { throw new Error('Storage unavailable') })
    settings.click(settings.checkbox)
    expect(settings.checkbox.checked).toBe(!hidden)
    expect(footer.registered).toBe(!hidden)
    expect(footer.localStorage.getItem(hideFooterKey)).toBe(hidden ? '1' : null)
    expect(settings.error).toBeTruthy()
    settings.click(settings.checkbox)
    expect(footer.registered).toBe(hidden)
    expect(settings.error).toBeFalsy()
  })

  it('keeps expanded state in sync when the open panel trigger is remounted as a rail', () => {
    const footer = installFooter()
    const wide = footer.mount(true)
    const panel = footer.document.querySelector('.dsh-mobile-control__panel')
    expect(panel?.id).toBe(wide.tree.props['aria-controls'])
    expect(panel?.hidden).toBe(true)

    wide.button.dispatchEvent(new Event('click'))
    expect(panel?.hidden).toBe(false)
    expect(wide.button.getAttribute('aria-expanded')).toBe('true')
    expect(footer.render(true).props['aria-expanded']).toBe(true)

    wide.button.remove()
    const rail = footer.mount(false)
    expect(rail.tree.props['aria-expanded']).toBe(true)
    expect(rail.button.getAttribute('aria-expanded')).toBe('true')

    footer.document.querySelector('.dsh-mobile-control__close')?.dispatchEvent(new Event('click'))
    expect(panel?.hidden).toBe(true)
    expect(rail.button.getAttribute('aria-expanded')).toBe('false')
    expect(footer.render(false).props['aria-expanded']).toBe(false)

    rail.button.dispatchEvent(new Event('click'))
    expect(panel?.hidden).toBe(false)
    rail.button.dispatchEvent(new Event('click'))
    expect(panel?.hidden).toBe(true)
    expect(rail.button.getAttribute('aria-expanded')).toBe('false')
  })

  it('registers the desktop footer on a private LAN address', () => {
    const footer = installFooter('zh-CN', '192.168.50.23')
    expect(footer.injectSlot).toHaveBeenCalledWith('sidebar.footer.action', expect.any(Function))
    expect(footer.render(true).props).toMatchObject({ 'aria-label': '移动访问', title: '移动访问' })
  })

  it('reflects outside dismissal and removes its panel, styles, and registration on disposal', () => {
    const footer = installFooter()
    const { button } = footer.mount(true)
    button.dispatchEvent(new Event('click'))
    const outside = new Event('pointerdown')
    Object.defineProperty(outside, 'target', { value: footer.document.body })
    footer.document.dispatchEvent(outside)
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(footer.render(true).props['aria-expanded']).toBe(false)

    const remove = cleanup.pop()
    expect(remove).toBeDefined()
    remove?.()
    expect(footer.document.querySelector('.dsh-mobile-control__panel')).toBeNull()
    expect(footer.document.head.children).toHaveLength(0)
    expect(footer.disposeSlot).toHaveBeenCalledOnce()
    expect(footer.disconnect).toHaveBeenCalledOnce()
  })
})
