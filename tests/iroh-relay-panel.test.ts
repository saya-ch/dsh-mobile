import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../src/client.js'
import { MOBILE_CONTROL_MESSAGES } from '../src/client-messages.js'

// The relay controls of the control panel are only reachable through the
// mounted client, so the panel is driven through a small fake DOM, the same
// way the admin surface is tested.

class FakeElement extends EventTarget {
  readonly children: FakeElement[] = []
  readonly dataset: Record<string, string> = {}
  readonly attributes = new Map<string, string>()
  parent: FakeElement | undefined
  className = ''
  hidden = false
  open = false
  id = ''
  lang = ''
  textContent = ''
  value = ''
  type = ''
  disabled = false
  htmlFor = ''
  placeholder = ''
  tabIndex = 0
  title = ''
  style: Record<string, string> = {}

  constructor(readonly tagName: string) {
    super()
  }

  focus(): void {}

  click(): void {
    if (this.disabled) return
    this.dispatchEvent(new Event('click'))
  }

  get classList() {
    return {
      toggle: (name: string, enabled?: boolean) => {
        const names = new Set(this.className.split(' ').filter(Boolean))
        const next = enabled === undefined ? !names.has(name) : enabled
        if (next) names.add(name)
        else names.delete(name)
        this.className = [...names].join(' ')
        return next
      },
      contains: (name: string) => this.className.split(' ').filter(Boolean).includes(name),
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
    const index = this.parent.children.indexOf(this)
    if (index >= 0) this.parent.children.splice(index, 1)
    this.parent = undefined
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
    if (name === 'id') this.id = value
    if (name === 'for') this.htmlFor = value
  }

  getAttribute(name: string): string | null {
    if (name === 'id' && this.id !== '') return this.id
    if (name === 'for' && this.htmlFor !== '') return this.htmlFor
    return this.attributes.get(name) ?? null
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name)
  }

  contains(target: unknown): boolean {
    return target === this || this.children.some(child => child.contains(target))
  }

  descendants(): FakeElement[] {
    return this.children.flatMap(child => [child, ...child.descendants()])
  }

  matchesSelector(selector: string): boolean {
    if (selector.startsWith('.')) {
      return this.className.split(' ').includes(selector.slice(1))
    }
    const attrMatch = /^\[([a-z0-9-]+)="([^"]+)"\]$/iu.exec(selector)
    if (attrMatch !== null) {
      const [, attr, expected] = attrMatch
      if (attr?.startsWith('data-')) {
        const key = attr.slice(5).replace(/-([a-z])/gu, (_, c: string) => c.toUpperCase())
        return this.dataset[key] === expected || this.getAttribute(attr) === expected
      }
      return this.getAttribute(attr ?? '') === expected
    }
    return this.tagName.toLowerCase() === selector.toLowerCase()
  }

  querySelectorAll(selector: string): FakeElement[] {
    const parts = selector.split(',').map(part => part.trim()).filter(Boolean)
    return this.descendants().filter(node => parts.some(part => node.matchesSelector(part)))
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }

  allText(): string {
    return [this.textContent, ...this.children.map(child => child.allText())].filter(Boolean).join(' ')
  }
}

class FakeDocument extends EventTarget {
  readonly documentElement = { lang: 'en-US' }
  readonly head = new FakeElement('head')
  readonly body = new FakeElement('body')
  readonly activeElement = null
  cookie = ''
  hidden = false
  visibilityState = 'visible'

  createElement(tag: string): FakeElement {
    return new FakeElement(tag)
  }

  createTextNode(text: string): FakeElement {
    const node = new FakeElement('#text')
    node.textContent = text
    return node
  }

  querySelectorAll(selector: string): FakeElement[] {
    return this.body.querySelectorAll(selector)
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

const cleanup: (() => void)[] = []

afterEach(() => {
  for (const remove of cleanup.splice(0).reverse()) remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function mountClientSurface(fetchImpl: typeof fetch) {
  vi.useFakeTimers()
  const doc = new FakeDocument()
  const win = Object.assign(new EventTarget(), {
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    confirm: (): boolean => true,
    open: () => null,
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  })

  vi.stubGlobal('document', doc)
  vi.stubGlobal('window', win)
  vi.stubGlobal('location', {
    hostname: '127.0.0.1',
    protocol: 'http:',
    search: '',
    href: 'http://127.0.0.1:3080/',
  })
  vi.stubGlobal('navigator', {
    languages: ['en-US'],
    language: 'en-US',
    clipboard: { writeText: async () => {} },
    share: async () => {},
  })
  vi.stubGlobal('Node', FakeElement)
  vi.stubGlobal('HTMLElement', FakeElement)
  vi.stubGlobal('MutationObserver', class {
    observe(): void {}
    disconnect(): void {}
  })
  vi.stubGlobal('fetch', fetchImpl)

  apply({
    effect(install: () => (() => void) | void) {
      const remove = install()
      if (typeof remove === 'function') cleanup.push(remove)
    },
    get: () => undefined,
    slots: {
      inject: (_name: string, install: () => () => void) => install(),
      register: () => () => {},
    },
  } as never)

  return { doc, win }
}

/** The remote state the panel reads, with the relay configuration it needs. */
function remoteState(urls: string[]) {
  return {
    provider: 'iroh',
    running: false,
    state: 'off',
    origin: '',
    providers: {
      iroh: {
        running: false,
        state: 'off',
        path: null,
        component: { installed: true, supported: true, version: '0.1.0-alpha.2' },
        configuration: {
          mode: 'custom',
          urls,
          relaySupported: true,
          maxUrls: 8,
          officialUrl: 'https://n0.relay.iroh.network/',
          sidecarVersion: '0.1.0-alpha.2',
          minSidecarVersion: '0.1.0-alpha.3',
        },
      },
    },
  }
}

/**
 * The remote state of a channel that is up, optionally carrying the hint
 * that a configured relay stayed unreachable.
 */
function readyRemoteState(errorCode?: string, relayDiagnostic?: string) {
  const base = remoteState([])
  return {
    ...base,
    running: true,
    state: 'ready',
    origin: 'http://127.0.0.1:3444',
    providers: {
      iroh: { ...base.providers.iroh, running: true, state: 'ready' },
    },
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(relayDiagnostic === undefined ? {} : { relayDiagnostic }),
  }
}

/** The status line of the remote provider, the first one in its workspace. */
function remoteStatusLine(doc: FakeDocument): FakeElement {
  return doc.querySelector('.dsh-mobile-control__remote-workspace')!.querySelectorAll('.dsh-mobile-control__status')[0]!
}

/** The tab that switches the panel to the remote view and loads its state. */
function remoteViewTab(doc: FakeDocument): FakeElement {
  return doc.querySelector('.dsh-mobile-control__switcher')!.querySelectorAll('.dsh-mobile-control__tab')[1]!
}

describe('iroh relay controls of the control panel', () => {
  it('keeps the relay controls editable and shows the saved relay URL after a save', async () => {
    const requests: Array<{ path: string; method: string; body: unknown }> = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      requests.push({ path, method, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) })
      if (path.endsWith('/api/mobile-access/remote/iroh/relay')) {
        // The saved list comes back normalized.
        return Response.json(remoteState(['https://relay.example.com/']))
      }
      if (path.endsWith('/api/mobile-access/remote/control')) return Response.json(remoteState([]))
      return Response.json({})
    })

    const { doc } = mountClientSurface(fetchMock as unknown as typeof fetch)
    const relay = doc.querySelector('.dsh-mobile-control__iroh-relay')
    expect(relay).not.toBeNull()
    const mode = relay!.querySelector('select')!
    const custom = relay!.querySelector('input')!
    const save = relay!.querySelectorAll('button').find(button => button.textContent === 'Save relay')!
    remoteViewTab(doc).click()
    await vi.waitFor(() => expect(mode.value).toBe('custom'))
    await vi.waitFor(() => expect(save.disabled).toBe(false))

    mode.value = 'custom'
    custom.value = 'https://RELAY.Example.com/'
    save.click()

    await vi.waitFor(() => expect(requests.some(request =>
      request.path.endsWith('/api/mobile-access/remote/iroh/relay') && request.method === 'POST')).toBe(true))
    expect(requests.find(request => request.method === 'POST')?.body).toEqual({
      mode: 'custom', urls: ['https://RELAY.Example.com/'], policy: 'mixed',
    })

    // The saved relay URL is backfilled in its normalized form and the
    // controls stay usable: a repaint during the request used to leave the
    // mode, the custom list and the save button disabled for good.
    await vi.waitFor(() => expect(custom.value).toBe('https://relay.example.com/'))
    expect(mode.value).toBe('custom')
    expect(mode.disabled).toBe(false)
    expect(custom.disabled).toBe(false)
    expect(save.disabled).toBe(false)
  })

  it('leaves the relay controls usable when saving the relay fails', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
      if (path.endsWith('/api/mobile-access/remote/iroh/relay')) {
        return Response.json({ error: 'iroh_relay_invalid' }, { status: 400 })
      }
      if (path.endsWith('/api/mobile-access/remote/control')) return Response.json(remoteState([]))
      return Response.json({})
    })

    const { doc } = mountClientSurface(fetchMock as unknown as typeof fetch)
    const relay = doc.querySelector('.dsh-mobile-control__iroh-relay')!
    const mode = relay.querySelector('select')!
    const custom = relay.querySelector('input')!
    const save = relay.querySelectorAll('button').find(button => button.textContent === 'Save relay')!
    remoteViewTab(doc).click()
    await vi.waitFor(() => expect(mode.value).toBe('custom'))
    await vi.waitFor(() => expect(save.disabled).toBe(false))

    mode.value = 'custom'
    custom.value = 'https://relay.example.com/'
    save.click()

    await vi.waitFor(() => expect(relay.allText()).toContain('Enter one or more https relay origins'))
    await vi.waitFor(() => expect(save.disabled).toBe(false))
    expect(mode.disabled).toBe(false)
    expect(custom.disabled).toBe(false)
  })

  it('names the unreachable relay while the channel stays ready', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
      if (path.endsWith('/api/mobile-access/remote/control')) {
        return Response.json(readyRemoteState('iroh_relay_unreachable', 'relay.one.example: timed out'))
      }
      return Response.json({})
    })

    const { doc } = mountClientSurface(fetchMock as unknown as typeof fetch)
    remoteViewTab(doc).click()

    // An unreachable relay is a degradation of the path, not a failure of the
    // channel: the status line names the relay instead of reporting a broken
    // transport, and the reason travels with the hint.
    const status = remoteStatusLine(doc)
    await vi.waitFor(() => expect(status.textContent).toContain('The configured relay could not be reached'))
    expect(status.textContent).toContain('relay.one.example: timed out')
    expect(status.textContent).not.toContain('Remote access is ready')
  })

  it('returns to the ordinary ready status after the relay recovers', async () => {
    let recovered = false
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
      if (path.endsWith('/api/mobile-access/remote/control')) {
        return Response.json(recovered
          ? readyRemoteState()
          : readyRemoteState('iroh_relay_unreachable', 'relay.one.example: timed out'))
      }
      return Response.json({})
    })

    const { doc } = mountClientSurface(fetchMock as unknown as typeof fetch)
    remoteViewTab(doc).click()
    const status = remoteStatusLine(doc)
    await vi.waitFor(() => expect(status.textContent).toContain('The configured relay could not be reached'))
    expect(status.textContent).toContain('relay.one.example: timed out')

    // The sidecar reported the relay recovered: the next control read no
    // longer carries the hint, and the panel shows the ordinary ready text.
    await Promise.resolve()
    recovered = true
    // Selecting the remote view asks the control route for a fresh read.
    doc.querySelector('.dsh-mobile-control__provider-choices')!.click()
    await vi.waitFor(() => expect(status.textContent).toContain('Remote access is ready'))
    expect(status.textContent).not.toContain('The configured relay could not be reached')
    expect(status.textContent).not.toContain('relay.one.example: timed out')
  })

  it('keeps the ordinary ready status when no relay was reported unreachable', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
      if (path.endsWith('/api/mobile-access/remote/control')) return Response.json(readyRemoteState())
      return Response.json({})
    })

    const { doc } = mountClientSurface(fetchMock as unknown as typeof fetch)
    remoteViewTab(doc).click()

    const status = remoteStatusLine(doc)
    await vi.waitFor(() => expect(status.textContent).toContain('Remote access is ready'))
    expect(status.textContent).not.toContain('The configured relay could not be reached')
  })

  it('nests relay and peers inside irohAdvanced while keeping path status visible outside', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
      if (path.endsWith('/api/mobile-access/remote/control')) return Response.json(readyRemoteState())
      return Response.json({})
    })

    const { doc } = mountClientSurface(fetchMock as unknown as typeof fetch)
    remoteViewTab(doc).click()

    const advanced = doc.querySelector('.dsh-mobile-control__iroh-advanced')!
    const relay = doc.querySelector('.dsh-mobile-control__iroh-relay')!
    const peers = doc.querySelector('.dsh-mobile-control__iroh-peers')!
    const irohSetup = advanced.parent!
    await vi.waitFor(() => expect(advanced.hidden).toBe(false))
    expect(advanced.contains(relay)).toBe(true)
    expect(advanced.contains(peers)).toBe(true)
    expect(advanced.querySelector('summary')?.textContent).toBe('Advanced (relay & transport peers)')

    const pathStatus = irohSetup.children.find(child => child.textContent.startsWith('Current path:'))
    expect(pathStatus).toBeDefined()
    expect(pathStatus!.hidden).toBe(false)
    expect(advanced.contains(pathStatus)).toBe(false)
  })

  it('auto-loads irohPeers once per ready session and reloads on manual Refresh', async () => {
    const peerId = 'a'.repeat(64)
    let controlCalls = 0
    let devicesCalls = 0
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
      if (path.endsWith('/api/mobile-access/remote/control')) {
        controlCalls += 1
        return Response.json(readyRemoteState())
      }
      if (path.endsWith('/api/mobile-access/remote/iroh/devices')) {
        devicesCalls += 1
        return Response.json({
          devices: [{ id: peerId, name: 'Pixel 9', online: true }],
        })
      }
      return Response.json({})
    })

    const { doc } = mountClientSurface(fetchMock as unknown as typeof fetch)
    remoteViewTab(doc).click()

    const peerList = doc.querySelector('.dsh-mobile-control__iroh-peers-list')!
    await vi.waitFor(() => expect(controlCalls).toBe(1))
    await vi.waitFor(() => expect(devicesCalls).toBe(1))
    await vi.waitFor(() => expect(peerList.allText()).toContain('Pixel 9'))

    // Subsequent control repaints while still ready must not re-fetch peers.
    doc.querySelector('.dsh-mobile-control__provider-choices')!.click()
    await vi.waitFor(() => expect(controlCalls).toBe(2))
    await Promise.resolve()
    await Promise.resolve()
    expect(devicesCalls).toBe(1)

    // Manual Refresh always reloads.
    const refresh = doc.querySelector('.dsh-mobile-control__iroh-peers-header')!.querySelector('button')!
    refresh.click()
    await vi.waitFor(() => expect(devicesCalls).toBe(2))
  })

  it('does not spam-retry failed irohPeers auto-loads on repaint, but retries once when opening irohAdvanced', async () => {
    const peerId = 'b'.repeat(64)
    let controlCalls = 0
    let devicesCalls = 0
    let shouldFail = true
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
      if (path.endsWith('/api/mobile-access/remote/control')) {
        controlCalls += 1
        return Response.json(readyRemoteState())
      }
      if (path.endsWith('/api/mobile-access/remote/iroh/devices')) {
        devicesCalls += 1
        if (shouldFail) return Response.json({ error: 'iroh_devices_failed' }, { status: 500 })
        return Response.json({
          devices: [{ id: peerId, name: 'ThinkPad', online: false }],
        })
      }
      return Response.json({})
    })

    const { doc } = mountClientSurface(fetchMock as unknown as typeof fetch)
    remoteViewTab(doc).click()
    await vi.waitFor(() => expect(devicesCalls).toBe(1))

    // Wait for the failure state to settle, then trigger another control repaint.
    const peersStatus = doc.querySelector('.dsh-mobile-control__iroh-peers')!.querySelectorAll('.dsh-mobile-control__component-note')[1]!
    await vi.waitFor(() => expect(peersStatus.textContent).not.toBe(''))
    doc.querySelector('.dsh-mobile-control__provider-choices')!.click()
    await vi.waitFor(() => expect(controlCalls).toBe(2))
    await Promise.resolve()
    await Promise.resolve()
    expect(devicesCalls).toBe(1)

    // Opening irohAdvanced retries once cleanly after a failed auto-load.
    shouldFail = false
    const advanced = doc.querySelector('.dsh-mobile-control__iroh-advanced')!
    advanced.open = true
    advanced.dispatchEvent(new Event('toggle'))
    await vi.waitFor(() => expect(devicesCalls).toBe(2))
    const peerList = doc.querySelector('.dsh-mobile-control__iroh-peers-list')!
    await vi.waitFor(() => expect(peerList.allText()).toContain('ThinkPad'))
  })

  it('labels the iroh copy button as pairing info and toggles its visibility with the active provider', async () => {
    let provider: 'iroh' | 'tailscale' = 'iroh'
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
      if (path.endsWith('/api/mobile-access/remote/control')) {
        return Response.json({ ...readyRemoteState(), provider })
      }
      return Response.json({})
    })
    const { doc } = mountClientSurface(fetchMock as unknown as typeof fetch)
    const buttons = doc.querySelector('.dsh-mobile-control__remote-workspace')!.querySelectorAll('button')
    const labels = buttons.map(button => button.textContent)
    expect(labels).toContain('Copy pairing info')
    expect(labels).not.toContain('Copy pairing link')

    const copyButton = buttons.find(button => button.textContent === 'Copy pairing info')!
    remoteViewTab(doc).click()
    await vi.waitFor(() => expect(copyButton.hidden).toBe(false))

    provider = 'tailscale'
    doc.querySelector('.dsh-mobile-control__provider-choices')!.click()
    await vi.waitFor(() => expect(copyButton.hidden).toBe(true))
  })

  it('shows the remote devices iroh linkage note only when iroh is the active provider', async () => {
    let provider: 'iroh' | 'tailscale' = 'iroh'
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
      if (path.endsWith('/api/mobile-access/remote/control')) {
        const base = readyRemoteState()
        return Response.json({ ...base, provider })
      }
      return Response.json({})
    })

    const { doc } = mountClientSurface(fetchMock as unknown as typeof fetch)
    const devicesView = doc.querySelector('.is-devices')!
    const note = devicesView.querySelectorAll('.dsh-mobile-control__component-note')
      .find(node => node.textContent.includes('iroh transport peer'))!
    expect(note).toBeDefined()
    expect(note.hidden).toBe(true)

    remoteViewTab(doc).click()
    await vi.waitFor(() => expect(note.hidden).toBe(false))

    provider = 'tailscale'
    doc.querySelector('.dsh-mobile-control__provider-choices')!.click()
    await vi.waitFor(() => expect(note.hidden).toBe(true))
  })

  it('shows Update buttons for an outdated sidecar, posts install confirm, and re-enables relays afterwards', async () => {
    let updated = false
    let installCalls = 0
    let installBody = ''
    const makeState = () => ({
      provider: 'iroh',
      running: false,
      state: 'off',
      origin: '',
      providers: {
        iroh: {
          running: false,
          state: 'off',
          path: null,
          component: {
            installed: true,
            supported: true,
            version: updated ? '0.1.0-alpha.3' : '0.1.0-alpha.2',
            targetVersion: '0.1.0-alpha.3',
            updateAvailable: !updated,
            downloadBytes: 15151616,
          },
          configuration: {
            mode: 'default',
            urls: [],
            relaySupported: updated,
            policySupported: updated,
            maxUrls: 8,
            officialUrl: 'https://relay.saya.work/',
            sidecarVersion: updated ? '0.1.0-alpha.3' : '0.1.0-alpha.2',
            minSidecarVersion: '0.1.0-alpha.3',
          },
        },
      },
    })
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
      if (path.endsWith('/api/mobile-access/remote/control')) {
        return Response.json(makeState())
      }
      if (path.endsWith('/api/mobile-access/remote/iroh/component/install')) {
        installCalls += 1
        installBody = String(init?.body ?? '')
        updated = true
        return Response.json(makeState())
      }
      return Response.json({})
    })

    const { doc } = mountClientSurface(fetchMock as unknown as typeof fetch)
    remoteViewTab(doc).click()

    const workspace = doc.querySelector('.dsh-mobile-control__remote-workspace')!
    const relaySection = doc.querySelector('.dsh-mobile-control__iroh-relay')!
    const relayOptions = relaySection.querySelectorAll('option')
    const findButtons = () => {
      const inline = relaySection.querySelectorAll('button').find(button => button.textContent.includes('Update official component'))
      const main = workspace.querySelectorAll('button').find(button => button !== inline && button.textContent.includes('Update official component'))
      return { inline, main }
    }

    await vi.waitFor(() => {
      const { inline, main } = findButtons()
      expect(main).toBeDefined()
      expect(inline).toBeDefined()
      expect(main!.hidden).toBe(false)
      expect(inline!.hidden).toBe(false)
      expect(main!.textContent).toMatch(/·\s*\d+(?:\.\d+)?\s*MB/u)
      expect(inline!.textContent).toMatch(/·\s*\d+(?:\.\d+)?\s*MB/u)
      expect(relayOptions.find(option => option.value === 'official')!.disabled).toBe(true)
      expect(relayOptions.find(option => option.value === 'custom')!.disabled).toBe(true)
    })

    const { inline: inlineUpdate, main: mainUpdate } = findButtons()
    inlineUpdate!.click()
    await vi.waitFor(() => expect(installCalls).toBe(1))
    expect(JSON.parse(installBody)).toEqual({ confirm: true })
    await vi.waitFor(() => {
      expect(mainUpdate!.hidden).toBe(true)
      expect(inlineUpdate!.hidden).toBe(true)
      expect(relayOptions.find(option => option.value === 'official')!.disabled).toBe(false)
      expect(relayOptions.find(option => option.value === 'custom')!.disabled).toBe(false)
    })
  })

  it('defaults newly selected custom relays to strict mode but preserves legacy mixed settings', async () => {
    const state = remoteState(['https://relay.example.com/'])
    const configuration = { ...state.providers.iroh.configuration, policySupported: true }
    const requests: unknown[] = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input)
      const response = { ...state, providers: { iroh: { ...state.providers.iroh, configuration } } }
      if (path.endsWith('/relay')) requests.push(JSON.parse(String(init?.body)))
      return Response.json(path.endsWith('/control') || path.endsWith('/relay') ? response : {})
    })
    const { doc } = mountClientSurface(fetchMock as unknown as typeof fetch)
    remoteViewTab(doc).click()
    const relay = doc.querySelector('.dsh-mobile-control__iroh-relay')!
    const mode = relay.querySelector('select')!
    const policy = relay.querySelector('.dsh-mobile-control__iroh-relay-policy')!
    const save = relay.querySelectorAll('button').find(button => button.textContent === 'Save relay')!
    await vi.waitFor(() => expect(mode.value).toBe('custom'))
    expect(policy.value).toBe('mixed')
    mode.value = 'default'
    mode.dispatchEvent(new Event('change'))
    expect(policy.hidden).toBe(true)
    mode.value = 'custom'
    mode.dispatchEvent(new Event('change'))
    expect(policy.hidden).toBe(false)
    expect(policy.value).toBe('custom-only')
    expect(relay.querySelectorAll('p').find(node => node.textContent.includes('Pair existing devices'))!.hidden).toBe(false)
    save.click()
    await vi.waitFor(() => expect(requests).toContainEqual({ mode: 'custom', urls: ['https://relay.example.com/'], policy: 'custom-only', confirmRePair: true }))
    await vi.waitFor(() => expect(save.disabled).toBe(false))
    policy.value = 'relay-only'
    policy.dispatchEvent(new Event('change'))
    save.click()
    await vi.waitFor(() => expect(requests).toContainEqual({ mode: 'custom', urls: ['https://relay.example.com/'], policy: 'relay-only', confirmRePair: true }))
    await vi.waitFor(() => expect(save.disabled).toBe(false))
    mode.value = 'official'
    mode.dispatchEvent(new Event('change'))
    save.click()
    await vi.waitFor(() => expect(requests).toContainEqual({ mode: 'official' }))
  })

  it('keeps strict choices disabled without policy support and preserves a saved unsupported strict choice', async () => {
    const state = remoteState(['https://relay.example.com/'])
    const fetchMock = vi.fn(async () => Response.json({
      ...state,
      providers: { iroh: { ...state.providers.iroh, configuration: { ...state.providers.iroh.configuration, policy: 'relay-only', policySupported: false } } },
    }))
    const { doc } = mountClientSurface(fetchMock as unknown as typeof fetch)
    remoteViewTab(doc).click()
    const relay = doc.querySelector('.dsh-mobile-control__iroh-relay')!
    const policy = relay.querySelector('.dsh-mobile-control__iroh-relay-policy')!
    const save = relay.querySelectorAll('button').find(button => button.textContent === 'Save relay')!
    await vi.waitFor(() => expect(policy.value).toBe('relay-only'))
    expect(policy.querySelectorAll('option').filter(option => option.value !== 'mixed').every(option => option.disabled)).toBe(true)
    expect(save.disabled).toBe(true)
    expect(relay.querySelectorAll('p').find(node => node.textContent.includes('Update the iroh component'))!.hidden).toBe(false)
    policy.value = 'mixed'
    policy.dispatchEvent(new Event('change'))
    expect(save.disabled).toBe(false)
  })

  it('provides a hover tooltip with keyboard and touch support next to the relay title', () => {
    const { doc } = mountClientSurface(vi.fn(async () => Response.json({})) as unknown as typeof fetch)
    const info = doc.querySelector('.dsh-mobile-control__iroh-relay-info')!
    const help = doc.querySelector('.dsh-mobile-control__iroh-relay-help')!
    expect(info.type).toBe('button')
    expect(info.getAttribute('aria-label')).toBe('How relay modes work')
    expect(info.getAttribute('aria-controls')).toBe(help.id)
    expect(info.getAttribute('aria-expanded')).toBe('false')
    expect(help.hidden).toBe(true)
    expect(help.getAttribute('role')).toBe('tooltip')
    expect(info.getAttribute('aria-describedby')).toBe(help.id)
    const tooltip = doc.querySelector('.dsh-mobile-control__iroh-relay-tooltip')!
    tooltip.dispatchEvent(new Event('mouseenter'))
    expect(help.hidden).toBe(false)
    tooltip.dispatchEvent(new Event('mouseleave'))
    expect(help.hidden).toBe(true)
    info.dispatchEvent(new Event('focus'))
    expect(help.hidden).toBe(false)
    tooltip.dispatchEvent(new Event('mouseleave'))
    expect(help.hidden).toBe(false)
    const escape = new Event('keydown', { cancelable: true })
    Object.defineProperty(escape, 'key', { value: 'Escape' })
    info.dispatchEvent(escape)
    expect(help.hidden).toBe(true)
    expect(escape.defaultPrevented).toBe(true)
    info.dispatchEvent(new Event('blur'))
    info.click()
    expect(help.hidden).toBe(false)
    expect(info.getAttribute('aria-expanded')).toBe('true')
    info.click()
    expect(help.hidden).toBe(true)
  })

  it('renders probe stages and associates paths with exact transport peer IDs, clearing stale paths', async () => {
    const peer = 'a'.repeat(64)
    let ready = true
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const path = String(input)
      if (path.endsWith('/devices')) return Response.json({ devices: [{ id: peer, name: 'Phone', online: true }, { id: 'b'.repeat(64), name: 'Other', online: true }] })
      const base = readyRemoteState()
      return Response.json(path.endsWith('/control') ? {
        ...base,
        relayProbes: ready ? [{ url: 'https://relay.example.com/', https: 'ok', qad: 'timeout', selected: true }, { url: 'https://other.example.com/', https: 'tls', qad: 'disabled', selected: false }] : [],
        providers: { iroh: { ...base.providers.iroh, paths: ready ? [{ peer, kind: 'relay', remote: 'https://relay.example.com/' }] : [] } },
      } : {})
    })
    const { doc } = mountClientSurface(fetchMock as unknown as typeof fetch)
    remoteViewTab(doc).click()
    const list = doc.querySelector('.dsh-mobile-control__iroh-peers-list')!
    const probes = doc.querySelector('.dsh-mobile-control__iroh-relay-probes')!
    await vi.waitFor(() => expect(list.querySelectorAll('li')).toHaveLength(2))
    expect(list.querySelectorAll('.dsh-mobile-control__iroh-peer-path')[0]!.textContent).toBe('Current path: via relay https://relay.example.com/')
    expect(list.querySelectorAll('.dsh-mobile-control__iroh-peer-path')[1]!.textContent).toBe('')
    expect(probes.allText()).toContain('Home relay')
    expect(probes.allText()).toContain('HTTPS · OK / QAD · timed out')
    expect(probes.allText()).toContain('HTTPS · TLS error / QAD · Disabled')
    ready = false
    doc.querySelector('.dsh-mobile-control__provider-choices')!.click()
    await vi.waitFor(() => expect(probes.hidden).toBe(true))
    expect(list.querySelectorAll('.dsh-mobile-control__iroh-peer-path')[0]!.textContent).toBe('')
  })

  it.each(['custom-only', 'relay-only', 'mixed', undefined, 'invalid'])('handles optional relayPolicy (%s) without silently weakening it', async policy => {
    const copy = vi.fn(async (_text: string) => {})
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const path = String(input)
      if (path.endsWith('/begin')) return Response.json({
        version: 1, type: 'iroh', endpointId: 'a'.repeat(64), origin: 'http://127.0.0.1:3444', localPort: 3444,
        irohCode: '123456', gatewayToken: 'test-only', caCertificate: '', instanceId: 'fixture', expiresAt: Date.now() + 300_000,
        relay: ['https://relay.example.com/'], ...(policy === undefined ? {} : { relayPolicy: policy }),
      })
      return Response.json(path.endsWith('/control') ? readyRemoteState() : {})
    })
    const { doc } = mountClientSurface(fetchMock as unknown as typeof fetch)
    vi.stubGlobal('navigator', { language: 'en-US', languages: ['en-US'], clipboard: { writeText: copy } })
    remoteViewTab(doc).click()
    const pair = doc.querySelectorAll('button').find(button => button.textContent === 'Generate iroh pairing QR code')!
    const button = doc.querySelectorAll('button').find(button => button.textContent === 'Copy pairing info')!
    await vi.waitFor(() => expect(remoteStatusLine(doc).textContent).toContain('Remote access is ready'))
    await vi.waitFor(() => expect(pair.disabled).toBe(false))
    pair.click()
    if (policy === 'invalid') {
      const result = doc.querySelector('.dsh-mobile-control__iroh-pairing')!
      await vi.waitFor(() => expect(result.allText()).toContain(MOBILE_CONTROL_MESSAGES.en.irohPairingFailed))
      expect(button.disabled).toBe(true)
      button.click()
      expect(copy).not.toHaveBeenCalled()
      return
    }
    await vi.waitFor(() => expect(button.disabled).toBe(false))
    button.click()
    await vi.waitFor(() => expect(copy).toHaveBeenCalledOnce())
    const descriptor = JSON.parse(copy.mock.calls[0]![0])
    expect(descriptor.relay).toEqual(['https://relay.example.com/'])
    if (policy === 'custom-only' || policy === 'relay-only') expect(descriptor.relayPolicy).toBe(policy)
    else expect(descriptor).not.toHaveProperty('relayPolicy')
  })

  it.each(['default', 'official', 'mixed'])('keeps the re-pair reminder before and after leaving strict mode for %s', async target => {
    const state = remoteState(['https://relay.example.com/'])
    let configuration = { ...state.providers.iroh.configuration, policySupported: true, policy: 'custom-only' }
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input)
      if (path.endsWith('/relay')) {
        const body = JSON.parse(String(init?.body))
        configuration = { ...configuration, mode: body.mode, policy: body.policy ?? 'mixed' }
      }
      return Response.json(path.endsWith('/control') || path.endsWith('/relay') ? { ...state, providers: { iroh: { ...state.providers.iroh, configuration } } } : {})
    })
    const { doc } = mountClientSurface(fetchMock as unknown as typeof fetch)
    remoteViewTab(doc).click()
    const relay = doc.querySelector('.dsh-mobile-control__iroh-relay')!
    const mode = relay.querySelector('select')!
    const policy = relay.querySelector('.dsh-mobile-control__iroh-relay-policy')!
    const reminder = relay.querySelectorAll('p').find(node => node.textContent.includes('Pair existing devices'))!
    const save = relay.querySelectorAll('button').find(button => button.textContent === 'Save relay')!
    await vi.waitFor(() => expect(policy.value).toBe('custom-only'))
    if (target === 'mixed') {
      policy.value = 'mixed'
      policy.dispatchEvent(new Event('change'))
    } else {
      mode.value = target
      mode.dispatchEvent(new Event('change'))
    }
    expect(reminder.hidden).toBe(false)
    save.click()
    await vi.waitFor(() => expect(relay.allText()).toContain('Relay setting saved'))
    expect(reminder.hidden).toBe(false)
  })

  it.each([
    { label: 'policy change', savedPolicy: 'custom-only', policy: 'relay-only', urls: ['https://old.example/'] },
    { label: 'entering strict from mixed', savedPolicy: 'mixed', policy: 'custom-only', urls: ['https://old.example/', 'https://other.example/'] },
    { label: 'old relay removal', policy: 'custom-only', urls: ['https://new.example/'] },
    { label: 'one of multiple old relays removed', policy: 'custom-only', urls: ['https://old.example/'] },
  ])('requires explicit confirmation for $label and does not POST on cancellation', async ({ savedPolicy = 'custom-only', policy: targetPolicy, urls }) => {
    const state = readyRemoteState()
    const oldUrls = ['https://old.example/', 'https://other.example/']
    const configuration = { ...state.providers.iroh.configuration, mode: 'custom', urls: oldUrls, policy: savedPolicy, policySupported: true }
    const payload = { ...state, providers: { iroh: { ...state.providers.iroh, configuration } } }
    const requests: unknown[] = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/relay')) requests.push(JSON.parse(String(init?.body)))
      return Response.json(String(input).endsWith('/control') || String(input).endsWith('/relay') ? payload : {})
    })
    const { doc, win } = mountClientSurface(fetchMock as unknown as typeof fetch)
    const confirm = vi.spyOn(win, 'confirm').mockReturnValue(false)
    remoteViewTab(doc).click()
    const relay = doc.querySelector('.dsh-mobile-control__iroh-relay')!
    const policy = relay.querySelector('.dsh-mobile-control__iroh-relay-policy')!
    const custom = relay.querySelector('input')!
    const save = relay.querySelectorAll('button').find(button => button.textContent === 'Save relay')!
    await vi.waitFor(() => expect(relay.querySelector('select')!.value).toBe('custom'))
    await vi.waitFor(() => expect(save.disabled).toBe(false))
    await vi.waitFor(() => expect(policy.value).toBe(savedPolicy))
    policy.value = targetPolicy
    policy.dispatchEvent(new Event('change'))
    custom.value = urls.join(', ')
    custom.dispatchEvent(new Event('input'))
    save.click()
    expect(confirm).toHaveBeenCalledWith(MOBILE_CONTROL_MESSAGES.en.irohRelayConfirmRePair)
    expect(requests).toEqual([])
    expect(save.disabled).toBe(false)
    confirm.mockReturnValue(true)
    save.click()
    await vi.waitFor(() => expect(requests).toEqual([{ mode: 'custom', policy: targetPolicy, urls, confirmRePair: true }]))
  })

  it('does not POST or confirm an unchanged canonical strict configuration, but allows adding a relay without confirmation', async () => {
    const state = readyRemoteState()
    let configuration = { ...state.providers.iroh.configuration, mode: 'custom', urls: ['https://old.example/'], policy: 'custom-only', policySupported: true }
    const requests: unknown[] = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/relay')) {
        const body = JSON.parse(String(init?.body))
        requests.push(body)
        configuration = { ...configuration, urls: body.urls }
      }
      return Response.json(String(input).endsWith('/control') || String(input).endsWith('/relay')
        ? { ...state, providers: { iroh: { ...state.providers.iroh, configuration } } } : {})
    })
    const { doc, win } = mountClientSurface(fetchMock as unknown as typeof fetch)
    const confirm = vi.spyOn(win, 'confirm')
    remoteViewTab(doc).click()
    const relay = doc.querySelector('.dsh-mobile-control__iroh-relay')!
    const custom = relay.querySelector('input')!
    const save = relay.querySelectorAll('button').find(button => button.textContent === 'Save relay')!
    await vi.waitFor(() => expect(custom.value).toBe('https://old.example/'))
    custom.value = 'https://OLD.example, https://old.example/'
    save.click()
    expect(requests).toEqual([])
    expect(confirm).not.toHaveBeenCalled()
    custom.value = 'https://old.example/, https://new.example/'
    save.click()
    await vi.waitFor(() => expect(requests).toEqual([{ mode: 'custom', policy: 'custom-only', urls: ['https://old.example/', 'https://new.example/'] }]))
    expect(confirm).not.toHaveBeenCalled()
  })

  it('shows the explicit re-pair error from a rejected save and preserves editable controls', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith('/relay')) return Response.json({ error: 'iroh_relay_repair_required' }, { status: 409 })
      return Response.json(String(input).endsWith('/control') ? remoteState([]) : {})
    })
    const { doc } = mountClientSurface(fetchMock as unknown as typeof fetch)
    remoteViewTab(doc).click()
    const relay = doc.querySelector('.dsh-mobile-control__iroh-relay')!
    const custom = relay.querySelector('input')!
    const save = relay.querySelectorAll('button').find(button => button.textContent === 'Save relay')!
    await vi.waitFor(() => expect(relay.querySelector('select')!.value).toBe('custom'))
    await vi.waitFor(() => expect(save.disabled).toBe(false))
    custom.value = 'https://new.example/'
    save.click()
    await vi.waitFor(() => expect(relay.allText()).toContain(MOBILE_CONTROL_MESSAGES.en.irohRelayRepairRequired))
    await vi.waitFor(() => expect(save.disabled).toBe(false))
  })

  it('surfaces an invalid saved relay file and still sends a repair save for default', async () => {
    const requests: unknown[] = []
    const invalidState = {
      ...remoteState([]),
      providers: {
        iroh: {
          ...remoteState([]).providers.iroh,
          configuration: {
            ...remoteState([]).providers.iroh.configuration,
            mode: 'default',
            urls: [],
            invalid: true,
          },
        },
      },
    }
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/relay')) {
        requests.push(JSON.parse(String(init?.body)))
        return Response.json({
          ...remoteState([]),
          providers: {
            iroh: {
              ...remoteState([]).providers.iroh,
              configuration: { ...remoteState([]).providers.iroh.configuration, mode: 'default', urls: [] },
            },
          },
        })
      }
      return Response.json(String(input).endsWith('/control') ? invalidState : {})
    })
    const { doc } = mountClientSurface(fetchMock as unknown as typeof fetch)
    remoteViewTab(doc).click()
    const relay = doc.querySelector('.dsh-mobile-control__iroh-relay')!
    const mode = relay.querySelector('select')!
    const save = relay.querySelectorAll('button').find(button => button.textContent === 'Save relay')!
    await vi.waitFor(() => expect(relay.allText()).toContain(MOBILE_CONTROL_MESSAGES.en.irohRelayInvalid))
    expect(mode.value).toBe('default')
    await vi.waitFor(() => expect(save.disabled).toBe(false))
    save.click()
    await vi.waitFor(() => expect(requests).toEqual([{ mode: 'default' }]))
  })

  it('distinguishes DSH Mobile relay from iroh / n0 default across all eight locales', () => {
    for (const [locale, messages] of Object.entries(MOBILE_CONTROL_MESSAGES)) {
      expect(messages.irohRelayHelp, locale).toContain('n0')
      for (const key of ['irohRelayInfo', 'irohRelayPolicy', 'irohRelayMixed', 'irohRelayCustomOnly', 'irohRelayOnly', 'irohRelayPolicyRequired', 'irohRelayRePair', 'irohRelayConfirmRePair', 'irohRelayRepairRequired', 'irohProbeHome', 'irohProbeOk', 'irohProbeTls', 'irohProbeDisabled'] as const) {
        expect(messages[key].trim().length, `${locale}.${key}`).toBeGreaterThan(0)
      }
      expect(messages.irohRelayOfficial, locale).toContain('DSH Mobile')
      expect(messages.irohRelayOfficial, locale).not.toMatch(/\bofficial\b|官方|公式|공식|ufficiale|oficial|officiel|offiziell/iu)
      expect(messages.irohRelayDefault, locale).toMatch(/iroh/i)
      expect(messages.irohRelayDefault, locale).toMatch(/n0/i)
      expect(messages.irohRelaySidecarRequired, locale).toContain('DSH Mobile')
      expect(messages.irohRelaySidecarRequired, locale).not.toMatch(/\bofficial\b|官方|公式|공식|ufficiale|oficial|officiel|offiziell/iu)
      expect(messages.irohRelayUnreachable, locale).toMatch(/iroh/i)
      expect(messages.irohRelayUnreachable, locale).toMatch(/n0/i)
      expect(messages.irohPhaseNote, locale).toMatch(/iroh/i)
      expect(messages.irohPhaseNote, locale).toMatch(/n0/i)
    }
  })
})
