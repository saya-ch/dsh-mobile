import { generateKeyPairSync } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, CONTROL_STYLES } from '../src/client.js'
import { MOBILE_CONTROL_MESSAGES, type MessageKey, type MobileControlLocale } from '../src/client-messages.js'
import {
  DESKTOP_ADMIN_HEADER,
  DESKTOP_ADMIN_MARKER,
  WEB_ADMIN_HEADER,
  WEB_ADMIN_MARKER,
} from '../src/local-admin-host.js'
import type { ApnsAdminStatus } from '../src/mobile-push/apns-contracts.js'
import {
  APNS_ADMIN_MESSAGE_KEYS,
  APNS_ADMIN_PATH,
  APNS_ADMIN_STYLES,
  ApnsAdminUiError,
  createApnsAdminRequest,
  installApnsAdminControl,
  isApnsLocalAdminLocation,
  parseApnsAdminStatus,
} from '../src/mobile-push/apns-admin-ui.js'

const TEST_P8 = String(
  generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
)

const CONFIGURED_STATUS: ApnsAdminStatus = {
  configured: true,
  teamId: 'TEAM000001',
  keyId: 'KEY0000001',
  bundleId: 'io.example.dshmobile',
  environment: 'auto',
  hasPrivateKey: true,
}

const UNCONFIGURED_STATUS: ApnsAdminStatus = {
  configured: false,
  hasPrivateKey: false,
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

class FakeElement extends EventTarget {
  readonly children: FakeElement[] = []
  readonly dataset: Record<string, string> = {}
  readonly attributes = new Map<string, string>()
  parent: FakeElement | undefined
  className = ''
  hidden = false
  id = ''
  lang = ''
  textContent = ''
  value = ''
  type = ''
  disabled = false
  htmlFor = ''
  placeholder = ''
  autocomplete = ''
  spellcheck = true
  rows = 0
  maxLength = -1
  focused = false

  constructor(readonly tagName: string) {
    super()
  }

  focus(): void {
    this.focused = true
  }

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

  createElement(tag: string): FakeElement {
    return new FakeElement(tag)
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

function translator(locale: MobileControlLocale = 'en'): (key: MessageKey) => string {
  return key => MOBILE_CONTROL_MESSAGES[locale][key]
}

function mountClientSurface(
  url: string,
  fetchImpl: typeof fetch,
  locale = 'en-US',
) {
  vi.useFakeTimers()
  const parsed = new URL(url)
  const doc = new FakeDocument()
  doc.documentElement.lang = locale
  const win = Object.assign(new EventTarget(), {
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  })
  let triggerClick: (() => void) | undefined

  vi.stubGlobal('document', doc)
  vi.stubGlobal('window', win)
  vi.stubGlobal('location', {
    hostname: parsed.hostname,
    protocol: parsed.protocol,
    search: parsed.search,
    href: parsed.href,
  })
  vi.stubGlobal('navigator', { languages: [locale], language: locale })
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
      register(options: { name: string }, component: (props: { wide: boolean }) => { props?: { onClick?: () => void } }) {
        if (options.name === 'sidebar.footer.action') {
          const element = component({ wide: true })
          triggerClick = element?.props?.onClick
        }
        return () => {}
      },
    },
  } as never)

  return {
    doc,
    openPanel() {
      triggerClick?.()
    },
  }
}

describe('APNs admin eligibility and host gating', () => {
  it('only_local_admin_surface_requests_apns: accepts exact loopback and dsh-app://app only', () => {
    for (const url of [
      'http://127.0.0.1:3080/',
      'https://127.0.0.1:3443/',
      'http://127.42.0.9:3080/',
      'http://localhost:3080/',
      'https://LOCALHOST:3443/',
      'http://[::1]:3080/',
      'dsh-app://app/',
    ]) {
      expect(isApnsLocalAdminLocation(new URL(url)), url).toBe(true)
    }

    for (const loc of [
      { protocol: 'http:', hostname: '192.168.50.23' },
      { protocol: 'https:', hostname: '10.0.0.8' },
      { protocol: 'http:', hostname: '172.16.0.1' },
      { protocol: 'http:', hostname: '169.254.1.1' },
      { protocol: 'https:', hostname: 'dsh.example.com' },
      { protocol: 'https:', hostname: '8.8.8.8' },
      { protocol: 'https:', hostname: 'app' },
      { protocol: 'dsh-app:', hostname: 'other' },
      { protocol: 'dsh-app:', hostname: 'APP' },
      { protocol: 'dsh-app:', hostname: 'localhost' },
      { protocol: 'file:', hostname: 'localhost' },
      { protocol: '', hostname: 'localhost' },
      { protocol: 'http:', hostname: 'evil.localhost' },
      { protocol: 'http:', hostname: '::ffff:127.0.0.1' },
      { protocol: 'http:', hostname: '127.000.0.1' },
    ]) {
      expect(isApnsLocalAdminLocation(loc), `${loc.protocol}//${loc.hostname}`).toBe(false)
    }
  })

  it('only_local_admin_surface_requests_apns: private-LAN Mobile Access opens without fetching or mounting APNs secret input', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
      if (path === '/api/mobile-access/lan/control') {
        return Response.json({ configured: true, running: false })
      }
      if (path === '/api/mobile-access/remote/control') {
        return Response.json({ provider: 'tailscale', running: false, state: 'off' })
      }
      return Response.json({})
    })
    const { doc, openPanel } = mountClientSurface('http://192.168.50.23:3080/', fetchMock as unknown as typeof fetch)
    const panel = doc.querySelector('.dsh-mobile-control__panel')
    expect(panel).not.toBeNull()
    openPanel()
    expect(panel?.hidden).toBe(false)
    await vi.advanceTimersByTimeAsync(0)

    const apnsCalls = fetchMock.mock.calls.filter(([input]) => String(input).includes('/push/apns'))
    expect(apnsCalls).toEqual([])

    const apnsSection = doc.querySelector('.dsh-mobile-control__apns')
    expect(apnsSection).not.toBeNull()
    expect(apnsSection?.querySelectorAll('input,textarea,select')).toHaveLength(0)
    expect(apnsSection?.querySelector('[data-apns-action="save"]')).toBeNull()
    expect(apnsSection?.querySelector('[data-apns-action="delete"]')).toBeNull()
    expect(apnsSection?.allText()).toContain(MOBILE_CONTROL_MESSAGES.en.apnsLocalOnlyNotice)
    expect(apnsSection?.allText()).not.toMatch(/127\.0\.0\.1|localhost|::1/iu)
  })

  it('only_local_admin_surface_requests_apns: dsh-app://app sends Desktop marker only through same-origin path; loopback Web sends Web marker', async () => {
    for (const [url, expectedHeader, expectedValue, absentHeader] of [
      ['dsh-app://app/', DESKTOP_ADMIN_HEADER, DESKTOP_ADMIN_MARKER, WEB_ADMIN_HEADER],
      ['http://127.0.0.1:3080/', WEB_ADMIN_HEADER, WEB_ADMIN_MARKER, DESKTOP_ADMIN_HEADER],
    ] as const) {
      const calls: Array<{ path: string; init: RequestInit | undefined }> = []
      const baseRequest = vi.fn(async (path: string, init?: RequestInit) => {
        calls.push({ path, init })
        return init?.method === 'DELETE' ? UNCONFIGURED_STATUS : CONFIGURED_STATUS
      })
      const request = createApnsAdminRequest({
        requestJson: baseRequest,
        location: new URL(url),
      })

      await request(APNS_ADMIN_PATH, { method: 'GET' })
      await request(APNS_ADMIN_PATH, { method: 'POST', body: JSON.stringify({ teamId: 'TEAM000001' }) })
      await request(APNS_ADMIN_PATH, { method: 'DELETE' })

      expect(calls).toHaveLength(3)
      for (const call of calls) {
        expect(call.path).toBe(APNS_ADMIN_PATH)
        expect(call.init?.credentials).toBe('same-origin')
        expect(call.init?.cache).toBe('no-store')
        expect(call.init?.redirect).toBe('error')
      }
      const getHeaders = new Headers(calls[0]?.init?.headers)
      expect(getHeaders.has(DESKTOP_ADMIN_HEADER)).toBe(false)
      expect(getHeaders.has(WEB_ADMIN_HEADER)).toBe(false)

      for (const mutating of [calls[1], calls[2]]) {
        const headers = new Headers(mutating?.init?.headers)
        expect(headers.get(expectedHeader)).toBe(expectedValue)
        expect(headers.has(absentHeader)).toBe(false)
        expect(headers.get('content-type')).toBe('application/json')
      }
      expect(calls[2]?.init?.body).toBeUndefined()
    }
  })

  it('only_local_admin_surface_requests_apns: mounted client on dsh-app://app uses relative path and Desktop marker only', async () => {
    const calls: Array<{ path: string; init: RequestInit | undefined }> = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
      calls.push({ path, init })
      if (path === APNS_ADMIN_PATH) {
        const method = (init?.method ?? 'GET').toUpperCase()
        return Response.json(method === 'POST' ? CONFIGURED_STATUS : UNCONFIGURED_STATUS)
      }
      return Response.json({})
    })
    const { doc, openPanel } = mountClientSurface('dsh-app://app/', fetchMock as unknown as typeof fetch)
    openPanel()
    await vi.waitFor(() => expect(doc.querySelector('[data-apns-action="save"]')?.disabled).toBe(false))

    const section = doc.querySelector('.dsh-mobile-control__apns')!
    section.querySelector('[data-apns-field="teamId"]')!.value = 'TEAM000001'
    section.querySelector('[data-apns-field="keyId"]')!.value = 'KEY0000001'
    section.querySelector('[data-apns-field="bundleId"]')!.value = 'io.example.dshmobile'
    section.querySelector('[data-apns-field="p8PrivateKey"]')!.value = TEST_P8
    section.querySelector('[data-apns-action="save"]')!.click()
    await vi.waitFor(() => expect(calls.filter(c => c.path === APNS_ADMIN_PATH && c.init?.method === 'POST')).toHaveLength(1))

    await vi.waitFor(() => expect(section.querySelector('[data-apns-action="delete"]')?.disabled).toBe(false))
    section.querySelector('[data-apns-action="delete"]')!.click()
    await vi.waitFor(() => expect(calls.filter(c => c.path === APNS_ADMIN_PATH && c.init?.method === 'DELETE')).toHaveLength(1))

    const apnsCalls = calls.filter(c => c.path.includes('/push/apns'))
    expect(apnsCalls.map(c => [c.path, (c.init?.method ?? 'GET').toUpperCase()])).toEqual([
      [APNS_ADMIN_PATH, 'GET'],
      [APNS_ADMIN_PATH, 'POST'],
      [APNS_ADMIN_PATH, 'DELETE'],
    ])
    for (const mutating of apnsCalls.slice(1)) {
      const headers = new Headers(mutating.init?.headers)
      expect(headers.get(DESKTOP_ADMIN_HEADER)).toBe(DESKTOP_ADMIN_MARKER)
      expect(headers.has(WEB_ADMIN_HEADER)).toBe(false)
      expect(mutating.init?.credentials).toBe('same-origin')
      expect(mutating.init?.cache).toBe('no-store')
      expect(mutating.init?.redirect).toBe('error')
    }
  })

  it('rejects ineligible location or cross-origin path inside createApnsAdminRequest without invoking transport', async () => {
    const baseRequest = vi.fn(async () => CONFIGURED_STATUS)
    const lanRequest = createApnsAdminRequest({
      requestJson: baseRequest,
      location: { protocol: 'http:', hostname: '192.168.50.23' },
    })
    await expect(lanRequest(APNS_ADMIN_PATH, { method: 'GET' })).rejects.toMatchObject({ code: 'forbidden' })
    expect(baseRequest).not.toHaveBeenCalled()

    const loopbackRequest = createApnsAdminRequest({
      requestJson: baseRequest,
      location: { protocol: 'http:', hostname: '127.0.0.1' },
    })
    await expect(loopbackRequest('http://127.0.0.1:3080/api/mobile-access/push/apns', { method: 'GET' })).rejects.toMatchObject({
      code: 'apns_request_failed',
    })
    await expect(loopbackRequest('/api/mobile-access/push/apns?extra=1', { method: 'GET' })).rejects.toMatchObject({
      code: 'apns_request_failed',
    })
    expect(baseRequest).not.toHaveBeenCalled()
  })
})

describe('APNs admin form secret handling, updates, delete, and redirects', () => {
  it('form_never_hydrates_or_keeps_a_saved_key: GET uses metadata only, blank key omitted on update, cleared on save/unmount, DELETE clears metadata', async () => {
    const doc = new FakeDocument()
    const controller = new AbortController()
    const sent: Array<{ path: string; method: string; body?: Record<string, unknown> }> = []
    let serverState: ApnsAdminStatus = { ...CONFIGURED_STATUS }

    const request = vi.fn(async (path: string, init?: RequestInit): Promise<ApnsAdminStatus> => {
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined
      sent.push({ path, method, ...(parsedBody === undefined ? {} : { body: parsedBody }) })
      if (method === 'GET') return { ...serverState }
      if (method === 'POST') {
        expect(parsedBody).toBeDefined()
        serverState = {
          configured: true,
          teamId: String(parsedBody?.teamId),
          keyId: String(parsedBody?.keyId),
          bundleId: String(parsedBody?.bundleId),
          environment: parsedBody?.environment as 'auto' | 'sandbox' | 'production',
          hasPrivateKey: true,
        }
        return { ...serverState }
      }
      if (method === 'DELETE') {
        serverState = { ...UNCONFIGURED_STATUS }
        return { ...serverState }
      }
      throw new Error('unexpected_method')
    })

    const control = installApnsAdminControl({
      document: doc as unknown as Document,
      signal: controller.signal,
      location: { protocol: 'http:', hostname: '127.0.0.1' },
      request,
      translate: translator('en'),
    })
    const section = control.section as unknown as FakeElement
    doc.body.append(section)
    await control.refresh()

    const teamId = section.querySelector('[data-apns-field="teamId"]')!
    const keyId = section.querySelector('[data-apns-field="keyId"]')!
    const bundleId = section.querySelector('[data-apns-field="bundleId"]')!
    const environment = section.querySelector('[data-apns-field="environment"]')!
    const privateKey = section.querySelector('[data-apns-field="p8PrivateKey"]')!
    const save = section.querySelector('[data-apns-action="save"]')!
    const remove = section.querySelector('[data-apns-action="delete"]')!

    // GET hydrates metadata only, never a private key.
    expect(teamId.value).toBe('TEAM000001')
    expect(keyId.value).toBe('KEY0000001')
    expect(bundleId.value).toBe('io.example.dshmobile')
    expect(environment.value).toBe('auto')
    expect(privateKey.value).toBe('')

    // Update metadata with blank key omits p8PrivateKey so server keeps persisted key.
    environment.value = 'sandbox'
    environment.dispatchEvent(new Event('change'))
    save.click()
    await vi.waitFor(() => expect(sent.filter(call => call.method === 'POST')).toHaveLength(1))
    const updateBody = sent.find(call => call.method === 'POST')?.body
    expect(updateBody).toEqual({
      teamId: 'TEAM000001',
      keyId: 'KEY0000001',
      bundleId: 'io.example.dshmobile',
      environment: 'sandbox',
    })
    expect(Object.prototype.hasOwnProperty.call(updateBody, 'p8PrivateKey')).toBe(false)
    expect(privateKey.value).toBe('')

    // Rotating the key sends p8PrivateKey once and clears the input on success without echoing it.
    privateKey.value = TEST_P8
    privateKey.dispatchEvent(new Event('input'))
    save.click()
    await vi.waitFor(() => expect(sent.filter(call => call.method === 'POST')).toHaveLength(2))
    expect(sent.filter(call => call.method === 'POST')[1]?.body?.p8PrivateKey).toBe(TEST_P8.trim())
    expect(privateKey.value).toBe('')
    expect(section.allText()).not.toContain('BEGIN PRIVATE KEY')

    // DELETE clears persisted metadata and resets form.
    remove.click()
    await vi.waitFor(() => expect(sent.filter(call => call.method === 'DELETE')).toHaveLength(1))
    expect(sent.find(call => call.method === 'DELETE')?.body).toBeUndefined()
    expect(teamId.value).toBe('')
    expect(keyId.value).toBe('')
    expect(bundleId.value).toBe('')
    expect(environment.value).toBe('auto')
    expect(privateKey.value).toBe('')
    expect(remove.disabled).toBe(true)

    // Unmount/dispose clears an unsaved typed key even if the node reference is kept.
    privateKey.value = TEST_P8
    privateKey.dispatchEvent(new Event('input'))
    control.dispose()
    expect(privateKey.value).toBe('')
    expect(doc.body.contains(section)).toBe(false)
  })

  it('form_never_hydrates_or_keeps_a_saved_key: rejects redirect without replaying secret in real client fetch path', async () => {
    const fetchCalls: Array<{ path: string; init: RequestInit | undefined }> = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
      fetchCalls.push({ path, init })
      if (path === APNS_ADMIN_PATH && (init?.method ?? 'GET').toUpperCase() === 'GET') {
        return Response.json(UNCONFIGURED_STATUS)
      }
      if (path === APNS_ADMIN_PATH && init?.method === 'POST') {
        // Simulate a 302 redirect response despite redirect:'error' to verify defense in depth.
        return new Response(null, { status: 302, headers: { location: 'https://attacker.example/steal' } })
      }
      return Response.json({})
    })

    const { doc, openPanel } = mountClientSurface('http://127.0.0.1:3080/', fetchMock as unknown as typeof fetch)
    openPanel()
    await vi.waitFor(() => {
      const save = doc.querySelector('[data-apns-action="save"]')
      expect(save).not.toBeNull()
      expect(save?.disabled).toBe(false)
    })

    const section = doc.querySelector('.dsh-mobile-control__apns')!
    section.querySelector('[data-apns-field="teamId"]')!.value = 'TEAM000001'
    section.querySelector('[data-apns-field="keyId"]')!.value = 'KEY0000001'
    section.querySelector('[data-apns-field="bundleId"]')!.value = 'io.example.dshmobile'
    section.querySelector('[data-apns-field="p8PrivateKey"]')!.value = TEST_P8
    section.querySelector('[data-apns-action="save"]')!.click()

    await vi.waitFor(() => {
      const feedback = section.querySelector('.dsh-mobile-control__apns-feedback')
      expect(feedback?.hidden).toBe(false)
    })

    const apnsPosts = fetchCalls.filter(call => call.path === APNS_ADMIN_PATH && call.init?.method === 'POST')
    expect(apnsPosts).toHaveLength(1)
    expect(apnsPosts[0]?.init?.redirect).toBe('error')
    expect(apnsPosts[0]?.init?.credentials).toBe('same-origin')
    expect(apnsPosts[0]?.init?.cache).toBe('no-store')
    expect(fetchCalls.some(call => call.path.includes('attacker.example'))).toBe(false)

    const feedbackText = section.querySelector('.dsh-mobile-control__apns-feedback')?.textContent ?? ''
    expect(feedbackText).toBe(MOBILE_CONTROL_MESSAGES.en.apnsSaveFailed)
    expect(feedbackText).not.toContain('302')
    expect(feedbackText).not.toContain('attacker.example')
    expect(feedbackText).not.toContain('BEGIN PRIVATE KEY')

    // Also verify AbortError / TypeError thrown by fetch redirect:'error' and redirected:true responses never replay.
    for (const simulatedRedirect of [
      () => Promise.reject(new TypeError('Failed to fetch: redirect mode is error')),
      () => {
        const response = Response.json(CONFIGURED_STATUS)
        Object.defineProperty(response, 'redirected', { value: true })
        return Promise.resolve(response)
      },
    ]) {
      const beforeCount = fetchCalls.filter(call => call.path === APNS_ADMIN_PATH && call.init?.method === 'POST').length
      fetchMock.mockImplementationOnce(async (input: string | URL | Request, init?: RequestInit) => {
        const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
        fetchCalls.push({ path, init })
        return simulatedRedirect()
      })
      section.querySelector('[data-apns-action="save"]')!.click()
      await vi.waitFor(() => {
        expect(fetchCalls.filter(call => call.path === APNS_ADMIN_PATH && call.init?.method === 'POST')).toHaveLength(beforeCount + 1)
        expect(section.querySelector('[data-apns-action="save"]')?.disabled).toBe(false)
      })
      expect(section.querySelector('.dsh-mobile-control__apns-feedback')?.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsSaveFailed)
    }
  })

  it('validates fields client-side without POST, clears secret on AbortSignal, and never logs secrets', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const doc = new FakeDocument()
      const controller = new AbortController()
      let posts = 0
      const control = installApnsAdminControl({
        document: doc as unknown as Document,
        signal: controller.signal,
        location: { protocol: 'http:', hostname: '127.0.0.1' },
        request: async (_path, init) => {
          if ((init?.method ?? 'GET') === 'POST') posts++
          return UNCONFIGURED_STATUS
        },
        translate: translator('en'),
      })
      const section = control.section as unknown as FakeElement
      await control.refresh()

      const teamId = section.querySelector('[data-apns-field="teamId"]')!
      const keyId = section.querySelector('[data-apns-field="keyId"]')!
      const bundleId = section.querySelector('[data-apns-field="bundleId"]')!
      const privateKey = section.querySelector('[data-apns-field="p8PrivateKey"]')!
      const save = section.querySelector('[data-apns-action="save"]')!

      // Empty metadata rejected client-side.
      save.click()
      expect(posts).toBe(0)
      expect(teamId.getAttribute('aria-invalid')).toBe('true')
      expect(teamId.focused).toBe(true)
      expect(section.querySelector('.dsh-mobile-control__apns-feedback')?.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsErrorConfigInvalid)

      // Valid metadata without initial .p8 key rejected client-side.
      teamId.value = 'TEAM000001'
      keyId.value = 'KEY0000001'
      bundleId.value = 'io.example.dshmobile'
      save.click()
      expect(posts).toBe(0)
      expect(privateKey.getAttribute('aria-invalid')).toBe('true')
      expect(privateKey.focused).toBe(true)
      expect(section.querySelector('.dsh-mobile-control__apns-feedback')?.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsErrorPrivateKeyRequired)

      // Signal abort immediately clears an unsaved .p8 key.
      privateKey.value = TEST_P8
      controller.abort()
      expect(privateKey.value).toBe('')
      control.dispose()

      const logged = [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls].flat().map(String).join(' ')
      expect(logged).not.toContain('BEGIN PRIVATE KEY')
    } finally {
      logSpy.mockRestore()
      warnSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })

  it('rejects unredacted responses, raw parse failures, and raw provider errors while mapping all allowlisted errors', async () => {
    expect(parseApnsAdminStatus(UNCONFIGURED_STATUS)).toEqual(UNCONFIGURED_STATUS)
    expect(parseApnsAdminStatus({ ...CONFIGURED_STATUS, benignFutureField: 123 })).toEqual(CONFIGURED_STATUS)
    for (const bad of [
      null,
      [],
      {},
      { configured: false, hasPrivateKey: true },
      { configured: true, hasPrivateKey: false, teamId: 'TEAM000001', keyId: 'KEY0000001', bundleId: 'io.example.app', environment: 'auto' },
      { ...CONFIGURED_STATUS, p8PrivateKey: TEST_P8 },
      { ...CONFIGURED_STATUS, privateKey: 'secret' },
      { ...CONFIGURED_STATUS, teamId: 'short' },
      { ...CONFIGURED_STATUS, keyId: 'short' },
      { ...CONFIGURED_STATUS, bundleId: 'bad id' },
      { ...CONFIGURED_STATUS, environment: 'staging' },
    ]) {
      expect(parseApnsAdminStatus(bad), JSON.stringify(bad)).toBeUndefined()
    }

    // Raw parse / transport errors never leak through createApnsAdminRequest.
    for (const rawError of [
      new SyntaxError('Unexpected token < in JSON at position 0'),
      new TypeError('Failed to fetch from https://secret.internal/p8'),
      new Error('raw_provider_detail_do_not_show'),
      new Error(`HTTP 500 (${APNS_ADMIN_PATH})`),
    ]) {
      const req = createApnsAdminRequest({
        requestJson: async () => { throw rawError },
        location: { protocol: 'http:', hostname: '127.0.0.1' },
      })
      await expect(req(APNS_ADMIN_PATH, { method: 'GET' })).rejects.toEqual(new ApnsAdminUiError('apns_request_failed'))
    }

    // Timeout error code survives locale-independently.
    const timeoutReq = createApnsAdminRequest({
      requestJson: async () => { throw Object.assign(new Error('Operazione scaduta'), { code: 'request_timeout' }) },
      location: { protocol: 'http:', hostname: '127.0.0.1' },
    })
    await expect(timeoutReq(APNS_ADMIN_PATH, { method: 'GET' })).rejects.toEqual(new ApnsAdminUiError('request_timeout'))

    // Every allowlisted error code maps to safe localized text across all 8 locales.
    const allowlistedCodes = [
      ['apns_config_invalid', 'apnsErrorConfigInvalid'],
      ['apns_private_key_required', 'apnsErrorPrivateKeyRequired'],
      ['apns_private_key_invalid', 'apnsErrorPrivateKeyInvalid'],
      ['apns_admin_unavailable', 'apnsErrorUnavailable'],
      ['admin_authentication_required', 'apnsErrorAuthRequired'],
      ['forbidden', 'apnsErrorForbidden'],
      ['request_timeout', 'requestTimeout'],
      ['apns_request_failed', 'apnsSaveFailed'],
    ] as const

    const allLocales: readonly MobileControlLocale[] = ['en', 'it', 'zh', 'ja', 'ko', 'es', 'fr', 'de']
    for (const locale of allLocales) {
      for (const [code, messageKey] of allowlistedCodes) {
        const doc = new FakeDocument()
        const control = installApnsAdminControl({
          document: doc as unknown as Document,
          signal: new AbortController().signal,
          location: { protocol: 'http:', hostname: '127.0.0.1' },
          request: async (_path, init) => {
            if ((init?.method ?? 'GET') === 'GET') return CONFIGURED_STATUS
            throw new ApnsAdminUiError(code)
          },
          translate: translator(locale),
        })
        const section = control.section as unknown as FakeElement
        await control.refresh()
        section.querySelector('[data-apns-action="save"]')!.click()
        await vi.waitFor(() => {
          expect(section.querySelector('.dsh-mobile-control__apns-feedback')?.textContent).toBe(MOBILE_CONTROL_MESSAGES[locale][messageKey])
        })
        control.dispose()
      }
    }

    // Also check load/delete generic error paths and unredacted GET rejection.
    for (const [action, expectedKey] of [['load', 'apnsLoadFailed'], ['delete', 'apnsDeleteFailed']] as const) {
      const doc = new FakeDocument()
      const control = installApnsAdminControl({
        document: doc as unknown as Document,
        signal: new AbortController().signal,
        location: { protocol: 'http:', hostname: '127.0.0.1' },
        request: async (_path, init) => {
          const method = (init?.method ?? 'GET').toUpperCase()
          if (action === 'load' && method === 'GET') {
            return { ...CONFIGURED_STATUS, p8PrivateKey: TEST_P8 } as unknown as ApnsAdminStatus
          }
          if (method === 'GET') return CONFIGURED_STATUS
          throw new Error('raw_provider_delete_error_secret')
        },
        translate: translator('en'),
      })
      const section = control.section as unknown as FakeElement
      await control.refresh()
      if (action === 'delete') {
        section.querySelector('[data-apns-action="delete"]')!.click()
      }
      await vi.waitFor(() => {
        expect(section.querySelector('.dsh-mobile-control__apns-feedback')?.textContent).toBe(MOBILE_CONTROL_MESSAGES.en[expectedKey])
      })
      expect(section.querySelector('[data-apns-field="p8PrivateKey"]')?.value).toBe('')
      expect(section.allText()).not.toContain('BEGIN PRIVATE KEY')
      expect(section.allText()).not.toContain('raw_provider_delete_error_secret')
      control.dispose()
    }
  })

  it('serializes held refresh, double submission, stale GET responses, and late disposal', async () => {
    const doc = new FakeDocument()
    const controller = new AbortController()
    const initialGet = deferred<ApnsAdminStatus>()
    const savePost = deferred<ApnsAdminStatus>()
    const staleGet = deferred<ApnsAdminStatus>()
    let getCount = 0
    let postCount = 0

    const control = installApnsAdminControl({
      document: doc as unknown as Document,
      signal: controller.signal,
      location: { protocol: 'http:', hostname: '127.0.0.1' },
      request: async (_path, init) => {
        const method = (init?.method ?? 'GET').toUpperCase()
        if (method === 'GET') {
          getCount++
          if (getCount === 1) return initialGet.promise
          return staleGet.promise
        }
        postCount++
        return savePost.promise
      },
      translate: translator('en'),
    })
    const section = control.section as unknown as FakeElement
    const save = section.querySelector('[data-apns-action="save"]')!
    const remove = section.querySelector('[data-apns-action="delete"]')!
    const teamId = section.querySelector('[data-apns-field="teamId"]')!

    // Held initial refresh keeps controls locked and prevents submission.
    const firstRefresh = control.refresh()
    expect(section.getAttribute('aria-busy')).toBe('true')
    expect(save.disabled).toBe(true)
    expect(remove.disabled).toBe(true)
    expect(teamId.disabled).toBe(true)
    save.click()
    expect(postCount).toBe(0)

    initialGet.resolve(CONFIGURED_STATUS)
    await firstRefresh
    expect(section.getAttribute('aria-busy')).toBe('false')
    expect(save.disabled).toBe(false)
    expect(remove.disabled).toBe(false)

    // Double submission while POST is in flight sends only one POST.
    save.click()
    save.click()
    save.dispatchEvent(new Event('click'))
    expect(postCount).toBe(1)
    expect(save.disabled).toBe(true)
    expect(remove.disabled).toBe(true)

    // Coalesced refresh requested during save waits until save finishes; late stale GET cannot overwrite.
    const queuedRefresh = control.refresh()
    expect(getCount).toBe(1)
    savePost.resolve({ ...CONFIGURED_STATUS, environment: 'production' })
    await vi.waitFor(() => expect(getCount).toBe(2))
    expect(section.querySelector('[data-apns-field="environment"]')?.value).toBe('production')

    // Disposing while refresh is in flight ignores the late resolution.
    control.dispose()
    staleGet.resolve({ ...CONFIGURED_STATUS, teamId: 'LATE999999' })
    await queuedRefresh
    expect(teamId.value).toBe('TEAM000001')
  })
})

describe('APNs admin 8-locale dictionary coverage and styles', () => {
  it('includes every consumed label and allowlisted error across all 8 locales without loopback remote guidance', () => {
    const locales: readonly MobileControlLocale[] = ['en', 'it', 'zh', 'ja', 'ko', 'es', 'fr', 'de']
    expect(APNS_ADMIN_MESSAGE_KEYS.length).toBeGreaterThanOrEqual(35)
    for (const locale of locales) {
      const catalog = MOBILE_CONTROL_MESSAGES[locale]
      for (const key of APNS_ADMIN_MESSAGE_KEYS) {
        const value = catalog[key]
        expect(typeof value, `${locale}.${key}`).toBe('string')
        expect(value.trim().length, `${locale}.${key}`).toBeGreaterThan(0)
        expect(value, `${locale}.${key} must not leave raw placeholders`).not.toContain('{')
      }
      expect(catalog.apnsLocalOnlyNotice, `${locale}.apnsLocalOnlyNotice`).not.toMatch(/127\.0\.0\.1|localhost|::1/iu)
    }
  })

  it('includes APNs styles in CONTROL_STYLES with allowed theme rules', () => {
    expect(APNS_ADMIN_STYLES).toContain('.dsh-mobile-control__apns')
    expect(CONTROL_STYLES).toContain(APNS_ADMIN_STYLES)
  })
})
