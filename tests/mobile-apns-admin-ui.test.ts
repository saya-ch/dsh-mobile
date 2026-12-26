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
import type { ApnsAdminEditStatus as ApnsAdminStatus } from '../src/mobile-push/apns-contracts.js'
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

const FIXTURE_REVISION = '1483c811-50b1-4bb3-9bf0-b5ae3a600937'

const CONFIGURED_STATUS: ApnsAdminStatus = {
  configured: true,
  teamId: 'TEAM000001',
  keyId: 'KEY0000001',
  bundleId: 'io.example.dshmobile',
  environment: 'auto',
  hasPrivateKey: true,
  editRevision: FIXTURE_REVISION,
}

const UNCONFIGURED_STATUS: ApnsAdminStatus = {
  configured: false,
  hasPrivateKey: false,
  editRevision: FIXTURE_REVISION,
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
      add: (...items: string[]) => {
        const names = new Set(this.className.split(' ').filter(Boolean))
        for (const name of items) names.add(name)
        this.className = [...names].join(' ')
      },
      remove: (...items: string[]) => {
        const names = new Set(this.className.split(' ').filter(Boolean))
        for (const name of items) names.delete(name)
        this.className = [...names].join(' ')
      },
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
        const status = method === 'POST' ? CONFIGURED_STATUS : UNCONFIGURED_STATUS
        return Response.json({ ...status, editRevision: '1483c811-50b1-4bb3-9bf0-b5ae3a600937' })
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
    expect(JSON.parse(String(apnsCalls[1]?.init?.body))).toMatchObject({ editRevision: '1483c811-50b1-4bb3-9bf0-b5ae3a600937' })
    expect(new Headers(apnsCalls[2]?.init?.headers).get('x-dsh-mobile-apns-edit-revision')).toBe('1483c811-50b1-4bb3-9bf0-b5ae3a600937')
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
  it.each(['GET', 'POST', 'DELETE'] as const)('fails closed on an APNs %s success response without an edit revision', async verb => {
    const { doc, openPanel } = mountClientSurface('http://127.0.0.1:3080/', (async (input, init) => {
      if (input !== APNS_ADMIN_PATH) return Response.json({})
      const method = init?.method ?? 'GET'
      const status = method === 'DELETE' ? UNCONFIGURED_STATUS : CONFIGURED_STATUS
      const { editRevision: _editRevision, ...unversioned } = status
      return Response.json(method === verb ? unversioned : status)
    }) as typeof fetch)
    openPanel()
    const section = doc.querySelector('.dsh-mobile-control__apns')!
    const save = section.querySelector('[data-apns-action="save"]')!
    const remove = section.querySelector('[data-apns-action="delete"]')!
    const feedback = section.querySelector('.dsh-mobile-control__apns-feedback')!
    const reload = section.querySelector('[data-apns-action="refresh"]')!
    await vi.waitFor(() => expect(section.getAttribute('aria-busy')).toBe('false'))
    if (verb !== 'GET') {
      const action = verb === 'POST' ? save : remove
      expect(action.disabled).toBe(false)
      action.click()
      await vi.waitFor(() => expect(section.getAttribute('aria-busy')).toBe('false'))
    }
    expect(save.disabled).toBe(true)
    expect(remove.disabled).toBe(true)
    expect(reload.hidden).toBe(false)
    const copy = MOBILE_CONTROL_MESSAGES.en
    expect(feedback.textContent).toBe(verb === 'GET' ? copy.apnsLoadFailed : verb === 'POST' ? copy.apnsSaveFailed : copy.apnsDeleteFailed)
  })

  it.each(['dirty refresh', 'intervening save', 'stale delete'] as const)('blocks a stale APNs draft after %s until explicit reload', async scenario => {
    const initialRevision = '1483c811-50b1-4bb3-9bf0-b5ae3a600937'
    const nextRevision = '2fb228c5-17bb-4916-9e15-4343f3b58085'
    let serverState = { ...CONFIGURED_STATUS, editRevision: initialRevision }
    let readError = false
    const open = () => {
      const doc = new FakeDocument()
      const posts: Record<string, unknown>[] = []
      const control = installApnsAdminControl({
        document: doc as unknown as Document,
        signal: new AbortController().signal,
        location: { protocol: 'http:', hostname: '127.0.0.1' },
        translate: translator('en'),
        request: createApnsAdminRequest({
          location: { protocol: 'http:', hostname: '127.0.0.1' },
          requestJson: async (_path, init) => {
            if (init?.method === 'GET') {
              if (readError) throw new Error('apns_admin_unavailable')
              return { ...serverState }
            }
            if (init?.method === 'DELETE') {
              const revision = new Headers(init.headers).get('x-dsh-mobile-apns-edit-revision')
              posts.push({ remove: revision })
              if (revision !== null && revision !== serverState.editRevision) throw new Error('apns_config_conflict')
              return UNCONFIGURED_STATUS
            }
            const { editRevision, teamId, bundleId, environment } = JSON.parse(String(init?.body))
            // Legacy calls are intentionally allowed. The panel must send the revision when known.
            posts.push({ editRevision, teamId, bundleId, environment })
            if (editRevision !== undefined && editRevision !== serverState.editRevision) {
              throw new Error('apns_config_conflict')
            }
            serverState = { ...serverState, teamId, bundleId, environment, editRevision: nextRevision }
            return { ...serverState }
          },
        }),
      })
      cleanup.push(control.dispose)
      const section = control.section as unknown as FakeElement
      return {
        refresh: control.refresh,
        posts,
        team: section.querySelector('[data-apns-field="teamId"]')!,
        topic: section.querySelector('[data-apns-field="bundleId"]')!,
        environment: section.querySelector('[data-apns-field="environment"]')!,
        privateKey: section.querySelector('[data-apns-field="p8PrivateKey"]')!,
        save: section.querySelector('[data-apns-action="save"]')!,
        remove: section.querySelector('[data-apns-action="delete"]')!,
        reload: section.querySelector('[data-apns-action="refresh"]')!,
        feedback: section.querySelector('.dsh-mobile-control__apns-feedback')!,
      }
    }
    const a = open()
    const b = open()
    await Promise.all([a.refresh(), b.refresh()])
    a.environment.value = 'production'
    a.environment.dispatchEvent(new Event('change'))
    b.team.value = 'TEAM000002'
    b.team.dispatchEvent(new Event('input'))
    b.topic.value = 'io.example.changed'
    b.topic.dispatchEvent(new Event('input'))
    b.save.click()
    await vi.waitFor(() => expect(b.feedback.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsSaved))
    if (scenario === 'dirty refresh') await a.refresh()

    if (scenario === 'stale delete') a.remove.click()
    else a.save.click()
    await vi.waitFor(() => expect(a.feedback.hidden).toBe(false))
    // On the unfixed path A posts the old metadata and B's values disappear.
    expect(serverState).toMatchObject({ teamId: 'TEAM000002', bundleId: 'io.example.changed', environment: 'auto' })
    expect(a.posts).toEqual(scenario === 'dirty refresh' ? [] : scenario === 'stale delete' ? [{ remove: initialRevision }] : [{
      editRevision: initialRevision,
      teamId: CONFIGURED_STATUS.teamId,
      bundleId: CONFIGURED_STATUS.bundleId,
      environment: 'production',
    }])
    const refusedPosts = a.posts.length
    expect(a.feedback.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsErrorConfigConflict)
    expect(a.save.disabled).toBe(true)
    expect(a.remove.disabled).toBe(true)
    expect(a.reload.hidden).toBe(false)
    expect(a.reload.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsReload)

    // Even successive passive GETs cannot silently rebase or replace the old form.
    a.privateKey.value = TEST_P8
    a.privateKey.dispatchEvent(new Event('input'))
    await a.refresh()
    a.save.dispatchEvent(new Event('click'))
    expect(a.posts).toHaveLength(refusedPosts)
    expect(a.team.value).toBe(CONFIGURED_STATUS.teamId)
    expect(a.environment.value).toBe('production')
    expect(a.privateKey.value === TEST_P8).toBe(true)

    // A failed explicit reload cannot discard the draft or clear the conflict.
    readError = true
    a.reload.click()
    await vi.waitFor(() => expect(a.feedback.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsErrorUnavailable))
    expect(a.save.disabled).toBe(true)
    expect(a.privateKey.value === TEST_P8).toBe(true)

    readError = false
    a.reload.click()
    await vi.waitFor(() => expect(a.save.disabled).toBe(false))
    expect(a.posts).toHaveLength(refusedPosts)
    expect(a.team.value).toBe('TEAM000002')
    expect(a.topic.value).toBe('io.example.changed')
    expect(a.environment.value).toBe('auto')
    expect(a.privateKey.value).toBe('')
    a.environment.value = 'production'
    a.environment.dispatchEvent(new Event('change'))
    a.save.click()
    await vi.waitFor(() => expect(a.feedback.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsSaved))
    expect(a.posts.at(-1)).toMatchObject({ editRevision: nextRevision, teamId: 'TEAM000002', bundleId: 'io.example.changed' })
    expect(serverState.environment).toBe('production')
  })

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
          editRevision: FIXTURE_REVISION,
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
      editRevision: FIXTURE_REVISION,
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
      // Reconcile unknown status explicitly via Refresh (no mutation replay) while retaining the typed draft.
      const refreshBtn = section.querySelector('[data-apns-action="refresh"]')!
      expect(refreshBtn.hidden).toBe(false)
      expect(section.querySelector('[data-apns-action="save"]')?.disabled).toBe(true)
      refreshBtn.click()
      await vi.waitFor(() => expect(section.querySelector('[data-apns-action="save"]')?.disabled).toBe(false))
      expect(section.querySelector('[data-apns-field="p8PrivateKey"]')?.value).toBe(TEST_P8)

      const beforeCount = fetchCalls.filter(call => call.path === APNS_ADMIN_PATH && call.init?.method === 'POST').length
      fetchMock.mockImplementationOnce(async (input: string | URL | Request, init?: RequestInit) => {
        const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
        fetchCalls.push({ path, init })
        return simulatedRedirect()
      })
      section.querySelector('[data-apns-action="save"]')!.click()
      await vi.waitFor(() => {
        expect(fetchCalls.filter(call => call.path === APNS_ADMIN_PATH && call.init?.method === 'POST')).toHaveLength(beforeCount + 1)
        expect(section.querySelector('[data-apns-action="refresh"]')?.hidden).toBe(false)
      })
      expect(section.querySelector('.dsh-mobile-control__apns-feedback')?.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsSaveFailed)
      expect(section.querySelector('[data-apns-action="save"]')?.disabled).toBe(true)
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
      { ...UNCONFIGURED_STATUS, hasPrivateKey: true },
      { ...CONFIGURED_STATUS, hasPrivateKey: false },
      { ...CONFIGURED_STATUS, p8PrivateKey: TEST_P8 },
      { ...CONFIGURED_STATUS, privateKey: 'secret' },
      { ...CONFIGURED_STATUS, editRevision: 'not-a-revision' },
      { ...UNCONFIGURED_STATUS, editRevision: null },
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
      ['apns_config_conflict', 'apnsErrorConfigConflict'],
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

  it('F1: failed read after Save/Delete invalidates status and reveals Refresh while retaining editable draft; external change clears stale write success', async () => {
    const doc = new FakeDocument()
    const controller = new AbortController()
    let getMode: 'configured' | 'fail503' | 'fail401' | 'externalChange' | 'externalDelete' = 'configured'
    let postCount = 0

    const control = installApnsAdminControl({
      document: doc as unknown as Document,
      signal: controller.signal,
      location: { protocol: 'http:', hostname: '127.0.0.1' },
      request: async (_path, init) => {
        const method = (init?.method ?? 'GET').toUpperCase()
        if (method === 'GET') {
          if (getMode === 'fail503') throw new ApnsAdminUiError('apns_admin_unavailable')
          if (getMode === 'fail401') throw new ApnsAdminUiError('admin_authentication_required')
          if (getMode === 'externalChange') return { ...CONFIGURED_STATUS, environment: 'sandbox' }
          if (getMode === 'externalDelete') return UNCONFIGURED_STATUS
          return CONFIGURED_STATUS
        }
        if (method === 'POST') {
          postCount++
          return CONFIGURED_STATUS
        }
        return UNCONFIGURED_STATUS
      },
      translate: translator('en'),
    })
    const section = control.section as unknown as FakeElement
    const badge = section.querySelector('.dsh-mobile-control__apns-badge')!
    const statusLine = section.querySelector('.dsh-mobile-control__apns-status')!
    const feedback = section.querySelector('.dsh-mobile-control__apns-feedback')!
    const teamId = section.querySelector('[data-apns-field="teamId"]')!
    const environment = section.querySelector('[data-apns-field="environment"]')!
    const privateKey = section.querySelector('[data-apns-field="p8PrivateKey"]')!
    const save = section.querySelector('[data-apns-action="save"]')!
    const remove = section.querySelector('[data-apns-action="delete"]')!
    const refreshBtn = section.querySelector('[data-apns-action="refresh"]')!

    await control.refresh()
    save.click()
    await vi.waitFor(() => expect(feedback.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsSaved))

    // Corroborating immediate read with identical authoritative state keeps write success.
    await control.refresh()
    expect(feedback.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsSaved)
    expect(badge.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsBadgeConfigured)
    expect(refreshBtn.hidden).toBe(true)

    // External removal on a subsequent successful GET clears stale write success and updates status.
    getMode = 'externalDelete'
    await control.refresh()
    expect(feedback.hidden).toBe(true)
    expect(feedback.textContent).toBe('')
    expect(badge.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsBadgeNotConfigured)
    expect(remove.disabled).toBe(true)

    // Save again, then external metadata change clears stale success banner too.
    teamId.value = 'TEAM000001'
    section.querySelector('[data-apns-field="keyId"]')!.value = 'KEY0000001'
    section.querySelector('[data-apns-field="bundleId"]')!.value = 'io.example.dshmobile'
    privateKey.value = TEST_P8
    save.click()
    await vi.waitFor(() => expect(feedback.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsSaved))
    getMode = 'externalChange'
    await control.refresh()
    expect(feedback.hidden).toBe(true)
    expect(feedback.textContent).toBe('')
    expect(environment.value).toBe('sandbox')

    // After another Save success, user starts an edited draft and a subsequent GET fails (e.g. reopen/queued):
    // must NOT swallow error, must invalidate stale Configured state, show Refresh, and retain editable draft.
    save.click()
    await vi.waitFor(() => expect(feedback.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsSaved))
    teamId.value = 'TEAM777777'
    teamId.dispatchEvent(new Event('input'))
    privateKey.value = TEST_P8
    privateKey.dispatchEvent(new Event('input'))
    getMode = 'fail503'
    await control.refresh()
    expect(badge.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsBadgeUnavailable)
    expect(statusLine.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsStatusUnavailable)
    expect(feedback.hidden).toBe(false)
    expect(feedback.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsErrorUnavailable)
    expect(refreshBtn.hidden).toBe(false)
    expect(refreshBtn.disabled).toBe(false)
    expect(save.disabled).toBe(true)
    expect(remove.disabled).toBe(true)
    expect(teamId.disabled).toBe(false)
    expect(privateKey.disabled).toBe(false)
    expect(teamId.value).toBe('TEAM777777')
    expect(privateKey.value).toBe(TEST_P8)
    expect(section.allText()).not.toContain('BEGIN PRIVATE KEY')

    // Explicit Refresh reconciles status while retaining the edited draft and re-enables Save (zero POST replay).
    const postsBeforeReconcile = postCount
    getMode = 'configured'
    refreshBtn.click()
    await vi.waitFor(() => expect(save.disabled).toBe(false))
    expect(postCount).toBe(postsBeforeReconcile)
    expect(badge.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsBadgeConfigured)
    expect(teamId.value).toBe('TEAM777777')
    expect(privateKey.value).toBe(TEST_P8)
    expect(feedback.hidden).toBe(true)

    // Queued GET failing immediately after DELETE also surfaces failure and invalidates stale Delete success.
    const deleteDone = deferred<ApnsAdminStatus>()
    const queuedDoc = new FakeDocument()
    let queuedGets = 0
    const queuedControl = installApnsAdminControl({
      document: queuedDoc as unknown as Document,
      signal: new AbortController().signal,
      location: { protocol: 'http:', hostname: '127.0.0.1' },
      request: async (_path, init) => {
        const method = (init?.method ?? 'GET').toUpperCase()
        if (method === 'GET') {
          queuedGets++
          if (queuedGets === 1) return CONFIGURED_STATUS
          throw new ApnsAdminUiError('admin_authentication_required')
        }
        return deleteDone.promise
      },
      translate: translator('en'),
    })
    const qSection = queuedControl.section as unknown as FakeElement
    await queuedControl.refresh()
    qSection.querySelector('[data-apns-action="delete"]')!.click()
    void queuedControl.refresh()
    deleteDone.resolve(UNCONFIGURED_STATUS)
    await vi.waitFor(() => expect(queuedGets).toBe(2))
    await vi.waitFor(() => {
      expect(qSection.querySelector('.dsh-mobile-control__apns-feedback')?.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsErrorAuthRequired)
    })
    expect(qSection.querySelector('.dsh-mobile-control__apns-badge')?.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsBadgeUnavailable)
    expect(qSection.querySelector('[data-apns-action="refresh"]')?.hidden).toBe(false)
    expect(qSection.querySelector('[data-apns-action="save"]')?.disabled).toBe(true)
    control.dispose()
    queuedControl.dispose()
  })

  it('F2: enforces Save/Delete postconditions and invalidates stale status on ambiguous, unavailable, timeout, and key-required failures', async () => {
    // 1. Contradictory POST response ({ configured: false }) must fail safely, invalidate status, preserve draft, and offer Refresh.
    {
      const doc = new FakeDocument()
      let posts = 0
      const control = installApnsAdminControl({
        document: doc as unknown as Document,
        signal: new AbortController().signal,
        location: { protocol: 'http:', hostname: '127.0.0.1' },
        request: async (_path, init) => {
          if ((init?.method ?? 'GET') === 'GET') return CONFIGURED_STATUS
          posts++
          return UNCONFIGURED_STATUS
        },
        translate: translator('en'),
      })
      const section = control.section as unknown as FakeElement
      await control.refresh()
      const teamId = section.querySelector('[data-apns-field="teamId"]')!
      const privateKey = section.querySelector('[data-apns-field="p8PrivateKey"]')!
      const save = section.querySelector('[data-apns-action="save"]')!
      const remove = section.querySelector('[data-apns-action="delete"]')!
      const refreshBtn = section.querySelector('[data-apns-action="refresh"]')!

      teamId.value = 'TEAM888888'
      teamId.dispatchEvent(new Event('input'))
      privateKey.value = TEST_P8
      privateKey.dispatchEvent(new Event('input'))
      save.click()
      await vi.waitFor(() => expect(section.querySelector('.dsh-mobile-control__apns-feedback')?.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsSaveFailed))
      expect(posts).toBe(1)
      expect(section.querySelector('.dsh-mobile-control__apns-badge')?.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsBadgeUnavailable)
      expect(save.disabled).toBe(true)
      expect(remove.disabled).toBe(true)
      expect(refreshBtn.hidden).toBe(false)
      expect(teamId.value).toBe('TEAM888888')
      expect(privateKey.value).toBe(TEST_P8)
      control.dispose()
    }

    // 2. Contradictory DELETE response ({ configured: true }) must fail safely, invalidate status, never claim deleted, and offer Refresh.
    {
      const doc = new FakeDocument()
      let deletes = 0
      const control = installApnsAdminControl({
        document: doc as unknown as Document,
        signal: new AbortController().signal,
        location: { protocol: 'http:', hostname: '127.0.0.1' },
        request: async (_path, init) => {
          if ((init?.method ?? 'GET') === 'GET') return CONFIGURED_STATUS
          deletes++
          return CONFIGURED_STATUS
        },
        translate: translator('en'),
      })
      const section = control.section as unknown as FakeElement
      await control.refresh()
      const save = section.querySelector('[data-apns-action="save"]')!
      const remove = section.querySelector('[data-apns-action="delete"]')!
      const refreshBtn = section.querySelector('[data-apns-action="refresh"]')!
      remove.click()
      await vi.waitFor(() => expect(section.querySelector('.dsh-mobile-control__apns-feedback')?.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsDeleteFailed))
      expect(deletes).toBe(1)
      expect(section.querySelector('.dsh-mobile-control__apns-badge')?.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsBadgeUnavailable)
      expect(save.disabled).toBe(true)
      expect(remove.disabled).toBe(true)
      expect(refreshBtn.hidden).toBe(false)
      control.dispose()
    }

    // 3. Ambiguous/unavailable/timeout/key-required-after-removal write failures invalidate stale status,
    // preserve drafts, offer explicit Refresh without replaying mutation, and reconcile cleanly.
    for (const [code, expectedKey, reconciledStatus] of [
      ['request_timeout', 'requestTimeout', CONFIGURED_STATUS],
      ['apns_admin_unavailable', 'apnsErrorUnavailable', CONFIGURED_STATUS],
      ['apns_private_key_required', 'apnsErrorPrivateKeyRequired', UNCONFIGURED_STATUS],
      ['apns_request_failed', 'apnsSaveFailed', CONFIGURED_STATUS],
    ] as const) {
      const doc = new FakeDocument()
      let gets = 0
      let posts = 0
      const control = installApnsAdminControl({
        document: doc as unknown as Document,
        signal: new AbortController().signal,
        location: { protocol: 'http:', hostname: '127.0.0.1' },
        request: async (_path, init) => {
          const method = (init?.method ?? 'GET').toUpperCase()
          if (method === 'GET') {
            gets++
            return gets === 1 ? CONFIGURED_STATUS : reconciledStatus
          }
          posts++
          throw new ApnsAdminUiError(code)
        },
        translate: translator('en'),
      })
      const section = control.section as unknown as FakeElement
      await control.refresh()
      const teamId = section.querySelector('[data-apns-field="teamId"]')!
      const privateKey = section.querySelector('[data-apns-field="p8PrivateKey"]')!
      const save = section.querySelector('[data-apns-action="save"]')!
      const remove = section.querySelector('[data-apns-action="delete"]')!
      const refreshBtn = section.querySelector('[data-apns-action="refresh"]')!
      const keyHintId = privateKey.getAttribute('aria-describedby')
      const keyHint = section.descendants().find(node => node.getAttribute('id') === keyHintId)!

      teamId.value = 'TEAM654321'
      teamId.dispatchEvent(new Event('input'))
      save.click()
      await vi.waitFor(() => expect(section.querySelector('.dsh-mobile-control__apns-feedback')?.textContent).toBe(MOBILE_CONTROL_MESSAGES.en[expectedKey]))

      expect(posts).toBe(1)
      expect(section.querySelector('.dsh-mobile-control__apns-badge')?.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsBadgeUnavailable)
      expect(save.disabled).toBe(true)
      expect(remove.disabled).toBe(true)
      expect(refreshBtn.hidden).toBe(false)
      expect(refreshBtn.disabled).toBe(false)
      expect(teamId.disabled).toBe(false)
      expect(teamId.value).toBe('TEAM654321')
      expect(privateKey.placeholder).toBe(MOBILE_CONTROL_MESSAGES.en.apnsPrivateKeyPlaceholder)
      expect(keyHint.textContent).not.toBe(MOBILE_CONTROL_MESSAGES.en.apnsPrivateKeyStoredHint)

      // Explicit Refresh reconciles server truth without replaying POST and retains the edited draft.
      refreshBtn.click()
      await vi.waitFor(() => expect(save.disabled).toBe(false))
      expect(posts).toBe(1)
      expect(gets).toBe(2)
      expect(teamId.value).toBe('TEAM654321')
      expect(section.querySelector('.dsh-mobile-control__apns-badge')?.textContent).toBe(
        reconciledStatus.configured ? MOBILE_CONTROL_MESSAGES.en.apnsBadgeConfigured : MOBILE_CONTROL_MESSAGES.en.apnsBadgeNotConfigured,
      )
      control.dispose()
    }

    // 4. DELETE timeout/unavailable invalidates stale Configured state and offers Refresh without replaying DELETE.
    {
      const doc = new FakeDocument()
      let deletes = 0
      const control = installApnsAdminControl({
        document: doc as unknown as Document,
        signal: new AbortController().signal,
        location: { protocol: 'http:', hostname: '127.0.0.1' },
        request: async (_path, init) => {
          if ((init?.method ?? 'GET') === 'GET') return CONFIGURED_STATUS
          deletes++
          throw new ApnsAdminUiError('request_timeout')
        },
        translate: translator('en'),
      })
      const section = control.section as unknown as FakeElement
      await control.refresh()
      const remove = section.querySelector('[data-apns-action="delete"]')!
      const refreshBtn = section.querySelector('[data-apns-action="refresh"]')!
      remove.click()
      await vi.waitFor(() => expect(section.querySelector('.dsh-mobile-control__apns-feedback')?.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.requestTimeout))
      expect(deletes).toBe(1)
      expect(section.querySelector('.dsh-mobile-control__apns-badge')?.textContent).toBe(MOBILE_CONTROL_MESSAGES.en.apnsBadgeUnavailable)
      expect(remove.disabled).toBe(true)
      expect(refreshBtn.hidden).toBe(false)
      refreshBtn.click()
      await vi.waitFor(() => expect(remove.disabled).toBe(false))
      expect(deletes).toBe(1)
      control.dispose()
    }
  })
})

describe('APNs admin 8-locale dictionary coverage and styles', () => {
  it('includes every consumed label and allowlisted error across all 8 locales without loopback remote guidance', () => {
    const locales: readonly MobileControlLocale[] = ['en', 'it', 'zh', 'ja', 'ko', 'es', 'fr', 'de']
    expect(APNS_ADMIN_MESSAGE_KEYS.length).toBeGreaterThanOrEqual(35)
    expect(MOBILE_CONTROL_MESSAGES.en.apnsEnvironmentAuto).toBe('Auto (match app environment)')
    expect(MOBILE_CONTROL_MESSAGES.zh.apnsEnvironmentAuto).toBe('自动（按 App 环境匹配）')
    expect(APNS_ADMIN_MESSAGE_KEYS).toContain('apnsEnvironmentHint')
    for (const locale of locales) {
      const catalog = MOBILE_CONTROL_MESSAGES[locale]
      for (const key of APNS_ADMIN_MESSAGE_KEYS) {
        const value = catalog[key]
        expect(typeof value, `${locale}.${key}`).toBe('string')
        expect(value.trim().length, `${locale}.${key}`).toBeGreaterThan(0)
        expect(value, `${locale}.${key} must not leave raw placeholders`).not.toContain('{')
      }
      expect(catalog.apnsLocalOnlyNotice, `${locale}.apnsLocalOnlyNotice`).not.toMatch(/127\.0\.0\.1|localhost|::1/iu)
      expect(catalog.apnsEnvironmentAuto, `${locale}.apnsEnvironmentAuto must not imply dual-environment key`).not.toMatch(/Sandbox\s*[&eと및y]|同时支持/iu)
      expect((catalog as Record<string, string>).apnsEnvironmentHint, `${locale}.apnsEnvironmentHint`).toBeTruthy()
    }

    // Verify mounted control renders the localized environment inline guidance linked via aria-describedby.
    const doc = new FakeDocument()
    const control = installApnsAdminControl({
      document: doc as unknown as Document,
      signal: new AbortController().signal,
      location: { protocol: 'http:', hostname: '127.0.0.1' },
      request: async () => UNCONFIGURED_STATUS,
      translate: translator('en'),
    })
    const section = control.section as unknown as FakeElement
    const envSelect = section.querySelector('[data-apns-field="environment"]')!
    const envHintId = envSelect.getAttribute('aria-describedby')
    expect(envHintId).toBeTruthy()
    const envHint = section.descendants().find(node => node.getAttribute('id') === envHintId)
    expect(envHint?.textContent).toBe((MOBILE_CONTROL_MESSAGES.en as Record<string, string>).apnsEnvironmentHint)
    control.dispose()
  })

  it('includes APNs styles in CONTROL_STYLES with allowed theme rules', () => {
    expect(APNS_ADMIN_STYLES).toContain('.dsh-mobile-control__apns')
    expect(CONTROL_STYLES).toContain(APNS_ADMIN_STYLES)
  })

  it('supports defaultExpanded while keeping default collapsed, and mounts inside the Settings subpage', () => {
    const doc = new FakeDocument()
    const collapsed = installApnsAdminControl({
      document: doc as unknown as Document,
      signal: new AbortController().signal,
      location: { protocol: 'http:', hostname: '127.0.0.1' },
      request: async () => UNCONFIGURED_STATUS,
      translate: translator('en'),
    })
    const collapsedToggle = (collapsed.section as unknown as FakeElement).querySelector('.dsh-mobile-control__apns-toggle')!
    const collapsedBody = (collapsed.section as unknown as FakeElement).querySelector('.dsh-mobile-control__apns-body')!
    expect(collapsedToggle.getAttribute('aria-expanded')).toBe('false')
    expect(collapsedBody.hidden).toBe(true)
    collapsed.dispose()

    const expanded = installApnsAdminControl({
      document: doc as unknown as Document,
      signal: new AbortController().signal,
      location: { protocol: 'http:', hostname: '127.0.0.1' },
      request: async () => UNCONFIGURED_STATUS,
      translate: translator('en'),
      defaultExpanded: true,
    })
    const expandedToggle = (expanded.section as unknown as FakeElement).querySelector('.dsh-mobile-control__apns-toggle')!
    const expandedBody = (expanded.section as unknown as FakeElement).querySelector('.dsh-mobile-control__apns-body')!
    expect(expandedToggle.getAttribute('aria-expanded')).toBe('true')
    expect(expandedBody.hidden).toBe(false)
    expanded.dispose()

    const { doc: mountedDoc, openPanel } = mountClientSurface('http://127.0.0.1:3080/', async () => Response.json({}))
    openPanel()
    const settingsView = mountedDoc.querySelector('.is-settings')!
    expect(settingsView.hidden).toBe(true)
    const modulesCard = settingsView.querySelector('.dsh-mobile-control__settings-card')
    const apnsCard = settingsView.querySelector('.dsh-mobile-control__apns')
    expect(modulesCard).not.toBeNull()
    expect(apnsCard).not.toBeNull()
    expect(settingsView.children.indexOf(modulesCard!)).toBeLessThan(settingsView.children.indexOf(apnsCard!))
    const settingsBtn = mountedDoc.querySelectorAll('button').find(b => b.getAttribute('aria-label') === MOBILE_CONTROL_MESSAGES.en.openSettings)!
    settingsBtn.click()
    expect(settingsView.hidden).toBe(false)
    expect(settingsView.querySelector('.dsh-mobile-control__apns-toggle')?.getAttribute('aria-expanded')).toBe('true')
  })

  it('keeps the Mobile Access modal open while a client module dialog is open and routes Escape to the dialog', () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/mobile-access/client-modules')) {
        return Response.json({ source: 'computer', excludedClientModules: [], entries: [{ id: 'core', required: true, dependencies: [] }] })
      }
      return Response.json({})
    })
    const { doc: mountedDoc, openPanel } = mountClientSurface('http://127.0.0.1:3080/', fetchMock)
    openPanel()
    const panel = mountedDoc.querySelector('.dsh-mobile-control__panel')!
    const settingsBtn = mountedDoc.querySelectorAll('button').find(b => b.getAttribute('aria-label') === MOBILE_CONTROL_MESSAGES.en.openSettings)!
    settingsBtn.click()
    const manageBtn = mountedDoc.querySelector('.dsh-mobile-control__settings-card')!.querySelector('.dsh-module-button')!
    Object.defineProperty(manageBtn, 'isConnected', { value: true, configurable: true })
    // FakeElement does not implement showModal/close on <dialog>, so stub them in this test.
    const originalCreate = mountedDoc.createElement.bind(mountedDoc)
    mountedDoc.createElement = ((tag: string) => {
      const node = originalCreate(tag)
      if (tag === 'dialog') {
        const dialogNode = node as FakeElement & { open: boolean; showModal: () => void; close: () => void }
        dialogNode.open = false
        dialogNode.showModal = () => { dialogNode.open = true }
        dialogNode.close = () => { dialogNode.open = false }
      }
      return node
    }) as typeof mountedDoc.createElement
    const windowTarget = globalThis.window as unknown as EventTarget
    manageBtn.click()
    const dialog = mountedDoc.querySelector('.dsh-module-dialog') as (FakeElement & { open: boolean }) | null
    expect(dialog?.open).toBe(true)

    const outside = new Event('pointerdown')
    Object.defineProperty(outside, 'target', { value: dialog })
    mountedDoc.dispatchEvent(outside)
    expect(panel.hidden).toBe(false)

    // Verify panel's own keydown guard ignores Escape while the module dialog is open.
    const panelEscape = new Event('keydown', { cancelable: true }) as KeyboardEvent
    Object.defineProperty(panelEscape, 'key', { value: 'Escape' })
    panel.dispatchEvent(panelEscape)
    expect(panel.hidden).toBe(false)

    const escape = new Event('keydown', { cancelable: true }) as KeyboardEvent
    Object.defineProperty(escape, 'key', { value: 'Escape' })
    windowTarget.dispatchEvent(escape)
    expect(mountedDoc.querySelector('.dsh-module-dialog')).toBeNull()
    expect(panel.hidden).toBe(false)
    expect(manageBtn.focused).toBe(true)

    // After closing the module dialog, clicking outside must dismiss the Mobile Access modal again.
    const outsideAfterClose = new Event('pointerdown')
    Object.defineProperty(outsideAfterClose, 'target', { value: mountedDoc.body })
    mountedDoc.dispatchEvent(outsideAfterClose)
    expect(panel.hidden).toBe(true)
  })
})
