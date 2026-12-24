import { describe, expect, it, vi } from 'vitest'
import {
  installNativeBlobDownload,
  isSameOriginBlobUrl,
  normalizeNativeDownloadMime,
  resolveBlobDownloadAnchor,
  sanitizeNativeDownloadFilename,
  type NativeBlobDownloadLabels,
  type NativeBlobDownloadSaveAdapter,
} from '../src/mobile-native-blob-download.js'
import { VIEWER_NATIVE_SAVE_MAX_BYTES, type ViewerNativeSaveResult } from '../src/mobile-viewer-native-save.js'

const ORIGIN = 'https://gateway.example:3443'
const BLOB_URL = `blob:${ORIGIN}/12345678-1234-4321-8765-123456789abc`
const LABELS: NativeBlobDownloadLabels = {
  saved: 'saved!',
  tooLarge: 'too-large!',
  busy: 'busy!',
  failed: 'failed!',
}

function flush(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0))
}

interface FakeAnchor {
  tagName: string
  isConnected: boolean
  ownerDocument: Document
  href: string
  attrs: Map<string, string>
  hasAttribute(name: string): boolean
  getAttribute(name: string): string | null
  closest(selector: string): Element | null
  click(): void
}

function createHarness(options: {
  enabled?: boolean
  origin?: string
  saveResult?: ViewerNativeSaveResult
  response?: () => Promise<Response>
  saveImpl?: NativeBlobDownloadSaveAdapter['save']
  inheritedClick?: boolean
} = {}) {
  const docTarget = new EventTarget()
  const winTarget = new EventTarget()
  const toasts: string[] = []
  const savedFiles: File[] = []
  const clickCalls: string[] = []

  class FakeAnchorProto {
    click(this: FakeAnchor): void {
      clickCalls.push(this.href)
      if (this.isConnected) {
        const event = createClickEvent(this)
        docTarget.dispatchEvent(event)
      }
    }
  }
  class FakeAnchorElement extends FakeAnchorProto {}

  const hasOwnClick = options.inheritedClick !== true
  if (hasOwnClick) {
    Object.defineProperty(FakeAnchorElement.prototype, 'click', {
      configurable: true,
      writable: true,
      enumerable: false,
      value: function (this: FakeAnchor): void {
        clickCalls.push(this.href)
        if (this.isConnected) {
          const event = createClickEvent(this)
          docTarget.dispatchEvent(event)
        }
      },
    })
  }

  const fakeDocument = Object.assign(docTarget, {
    nodeType: 9,
  }) as unknown as Document

  const fetchSpy = vi.fn(async (_url: string, _init?: RequestInit): Promise<Response> => {
    if (options.response) return options.response()
    return new Response('hello world', { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } })
  })

  const fakeWindow = Object.assign(winTarget, {
    location: { origin: options.origin ?? ORIGIN },
    HTMLAnchorElement: FakeAnchorElement as unknown as typeof HTMLAnchorElement,
    fetch: fetchSpy,
  }) as unknown as Window & { readonly HTMLAnchorElement?: typeof HTMLAnchorElement }

  let enabled = options.enabled ?? true
  const saveSpy = vi.fn<NativeBlobDownloadSaveAdapter['save']>(
    options.saveImpl ?? (async (file) => {
      savedFiles.push(file)
      return options.saveResult ?? 'saved'
    }),
  )
  const nativeSave: NativeBlobDownloadSaveAdapter = {
    enabled: () => enabled,
    save: saveSpy,
  }

  function makeAnchor(init: {
    href?: string
    download?: string | null
    connected?: boolean
    ownerDocument?: Document
  } = {}): FakeAnchor {
    const attrs = new Map<string, string>()
    if (init.href !== undefined) attrs.set('href', init.href)
    if (init.download !== undefined && init.download !== null) attrs.set('download', init.download)
    const anchor = Object.create(FakeAnchorElement.prototype) as FakeAnchor
    anchor.tagName = 'A'
    anchor.isConnected = init.connected ?? true
    anchor.ownerDocument = init.ownerDocument ?? fakeDocument
    anchor.href = init.href ?? ''
    anchor.attrs = attrs
    anchor.hasAttribute = (name: string) => attrs.has(name.toLowerCase())
    anchor.getAttribute = (name: string) => attrs.get(name.toLowerCase()) ?? null
    anchor.closest = (selector: string) => (selector === 'a[download]' && attrs.has('download') ? anchor as unknown as Element : null)
    return anchor
  }

  function createClickEvent(
    target: unknown,
    overrides: Partial<MouseEvent> & { composedPath?: () => EventTarget[] } = {},
  ): MouseEvent {
    let prevented = overrides.defaultPrevented ?? false
    const event = new Event('click', { bubbles: true, cancelable: true }) as MouseEvent & {
      button: number
      metaKey: boolean
      ctrlKey: boolean
      shiftKey: boolean
      altKey: boolean
    }
    Object.defineProperties(event, {
      target: { value: target, configurable: true },
      button: { value: overrides.button ?? 0, configurable: true },
      metaKey: { value: overrides.metaKey ?? false, configurable: true },
      ctrlKey: { value: overrides.ctrlKey ?? false, configurable: true },
      shiftKey: { value: overrides.shiftKey ?? false, configurable: true },
      altKey: { value: overrides.altKey ?? false, configurable: true },
      defaultPrevented: { get: () => prevented, configurable: true },
      preventDefault: { value: () => { prevented = true }, configurable: true },
      composedPath: {
        value: overrides.composedPath ?? (() => (target ? [target as EventTarget] : [])),
        configurable: true,
      },
    })
    return event
  }

  const dispose = installNativeBlobDownload({
    document: fakeDocument,
    window: fakeWindow,
    nativeSave,
    fetch: fetchSpy,
    labels: LABELS,
    showToast: message => toasts.push(message),
  })

  return {
    fakeDocument,
    fakeWindow,
    FakeAnchorElement,
    FakeAnchorProto,
    fetchSpy,
    saveSpy,
    toasts,
    savedFiles,
    clickCalls,
    setEnabled: (value: boolean) => { enabled = value },
    makeAnchor,
    createClickEvent,
    dispose,
  }
}

describe('mobile-native-blob-download helpers', () => {
  it('validates same-origin blob URLs strictly', () => {
    expect(isSameOriginBlobUrl(BLOB_URL, ORIGIN)).toBe(true)
    expect(isSameOriginBlobUrl('blob:http://127.0.0.1:8080/abc', 'http://127.0.0.1:8080')).toBe(true)
    expect(isSameOriginBlobUrl(BLOB_URL, 'https://other.example:3443')).toBe(false)
    expect(isSameOriginBlobUrl('blob:https://gateway.example:9999/id', ORIGIN)).toBe(false)
    expect(isSameOriginBlobUrl('blob:http://gateway.example:3443/id', ORIGIN)).toBe(false)
    expect(isSameOriginBlobUrl('blob:null/1234', 'null')).toBe(false)
    expect(isSameOriginBlobUrl('blob:null/1234', ORIGIN)).toBe(false)
    expect(isSameOriginBlobUrl(`blob:${ORIGIN}/`, ORIGIN)).toBe(false)
    expect(isSameOriginBlobUrl(`blob:${ORIGIN}/has space`, ORIGIN)).toBe(false)
    expect(isSameOriginBlobUrl(`blob:${ORIGIN}/bad\u0000id`, ORIGIN)).toBe(false)
    expect(isSameOriginBlobUrl(`${ORIGIN}/file.txt`, ORIGIN)).toBe(false)
    expect(isSameOriginBlobUrl(BLOB_URL, `${ORIGIN}/`)).toBe(false)
    expect(isSameOriginBlobUrl(BLOB_URL, '')).toBe(false)
    expect(isSameOriginBlobUrl('blob:ftp://gateway.example/id', 'ftp://gateway.example')).toBe(false)
  })

  it('sanitizes native download filenames safely', () => {
    expect(sanitizeNativeDownloadFilename('report.pdf')).toBe('report.pdf')
    expect(sanitizeNativeDownloadFilename('a/b/report.pdf')).toBe('report.pdf')
    expect(sanitizeNativeDownloadFilename('a\\b\\report.pdf/')).toBe('report.pdf')
    expect(sanitizeNativeDownloadFilename('re\u0000port\u007f.pdf')).toBe('report.pdf')
    expect(sanitizeNativeDownloadFilename('   ')).toBe('download')
    expect(sanitizeNativeDownloadFilename('')).toBe('download')
    expect(sanitizeNativeDownloadFilename('.')).toBe('download')
    expect(sanitizeNativeDownloadFilename('..')).toBe('download')
    expect(sanitizeNativeDownloadFilename('../../')).toBe('download')
    expect(sanitizeNativeDownloadFilename('.handed-off')).toBe('download')
    expect(sanitizeNativeDownloadFilename('save-pending')).toBe('download')
    expect(sanitizeNativeDownloadFilename(null)).toBe('download')

    const longWithShortExt = `${'a'.repeat(240)}.csv`
    const shortened = sanitizeNativeDownloadFilename(longWithShortExt)
    expect(shortened.length).toBe(200)
    expect(shortened.endsWith('.csv')).toBe(true)

    const longWithHugeExt = `${'a'.repeat(200)}.${'x'.repeat(40)}`
    expect(sanitizeNativeDownloadFilename(longWithHugeExt)).toHaveLength(200)

    const leadingDotLong = `.${'b'.repeat(250)}`
    expect(sanitizeNativeDownloadFilename(leadingDotLong)).toHaveLength(200)
  })

  it('normalizes MIME types and falls back to octet-stream', () => {
    expect(normalizeNativeDownloadMime('Text/Plain; charset=utf-8')).toBe('text/plain')
    expect(normalizeNativeDownloadMime('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    )
    expect(normalizeNativeDownloadMime('invalid mime')).toBe('application/octet-stream')
    expect(normalizeNativeDownloadMime('')).toBe('application/octet-stream')
    expect(normalizeNativeDownloadMime(undefined)).toBe('application/octet-stream')
    expect(normalizeNativeDownloadMime(`${'a'.repeat(97)}/plain`)).toBe('application/octet-stream')
  })

  it('resolves <a download> from composedPath or closest()', () => {
    const anchor = {
      tagName: 'A',
      hasAttribute: (name: string) => name === 'download',
    } as unknown as HTMLAnchorElement
    const span = {
      tagName: 'SPAN',
      hasAttribute: () => false,
      closest: (selector: string) => (selector === 'a[download]' ? anchor : null),
    } as unknown as Element
    expect(resolveBlobDownloadAnchor(span, [span, anchor])).toBe(anchor)
    expect(resolveBlobDownloadAnchor(span, [span])).toBeNull()
    expect(resolveBlobDownloadAnchor(span)).toBe(anchor)
    expect(resolveBlobDownloadAnchor(null)).toBeNull()
  })
})

describe('installNativeBlobDownload', () => {
  it('stays inactive when nativeSave.enabled() is false', async () => {
    const h = createHarness({ enabled: false })
    const connected = h.makeAnchor({ href: BLOB_URL, download: 'notes.txt', connected: true })
    const event = h.createClickEvent(connected)
    h.fakeDocument.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)

    const detached = h.makeAnchor({ href: BLOB_URL, download: 'notes.txt', connected: false })
    detached.click()
    await flush()
    expect(h.fetchSpy).not.toHaveBeenCalled()
    expect(h.saveSpy).not.toHaveBeenCalled()
    expect(h.clickCalls).toEqual([BLOB_URL])
    h.dispose()
  })

  it('captures a connected anchor click and clicks landing on a child span', async () => {
    const h = createHarness()
    const anchor = h.makeAnchor({ href: BLOB_URL, download: 'dir/export.txt', connected: true })
    const child = {
      closest: (selector: string) => (selector === 'a[download]' ? anchor : null),
    }
    const event = h.createClickEvent(child, {
      composedPath: () => [child as unknown as EventTarget, anchor as unknown as EventTarget],
    })
    const stopPropagation = vi.spyOn(event, 'stopPropagation')
    h.fakeDocument.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(stopPropagation).not.toHaveBeenCalled()
    expect(h.fetchSpy).toHaveBeenCalledTimes(1)
    await flush()
    expect(h.saveSpy).toHaveBeenCalledTimes(1)
    expect(h.savedFiles[0]!.name).toBe('export.txt')
    expect(h.savedFiles[0]!.type).toBe('text/plain')
    expect(await h.savedFiles[0]!.text()).toBe('hello world')
    expect(h.toasts).toEqual(['saved!'])
    h.dispose()
  })

  it('captures detached programmatic a.click() without double-handling connected a.click()', async () => {
    const h = createHarness()
    const detached = h.makeAnchor({ href: BLOB_URL, download: 'report.txt', connected: false })
    detached.click()
    expect(h.clickCalls).toEqual([])
    expect(h.fetchSpy).toHaveBeenCalledTimes(1)

    const connected = h.makeAnchor({ href: BLOB_URL, download: 'connected.txt', connected: true })
    connected.click()
    expect(h.clickCalls).toEqual([BLOB_URL])
    expect(h.fetchSpy).toHaveBeenCalledTimes(2)
    await flush()
    expect(h.saveSpy).toHaveBeenCalledTimes(2)
    expect(h.savedFiles.map(f => f.name)).toEqual(['report.txt', 'connected.txt'])
    h.dispose()
  })

  it('starts fetch synchronously before a same-tick URL revoke', async () => {
    const callOrder: string[] = []
    const h = createHarness({
      response: () => {
        callOrder.push('fetch-called')
        return Promise.resolve(new Response('data', { status: 200, headers: { 'content-type': 'text/plain' } }))
      },
    })
    const detached = h.makeAnchor({ href: BLOB_URL, download: 'sync.txt', connected: false })
    detached.click()
    callOrder.push('revoke-called')
    expect(callOrder).toEqual(['fetch-called', 'revoke-called'])
    await flush()
    expect(h.saveSpy).toHaveBeenCalledTimes(1)
    h.dispose()
  })

  it('ignores missing download, non-blob, cross-origin, blob:null, modifier keys, and defaultPrevented', async () => {
    const h = createHarness()
    const cases = [
      h.createClickEvent(h.makeAnchor({ href: BLOB_URL, download: null })),
      h.createClickEvent(h.makeAnchor({ href: `${ORIGIN}/file.txt`, download: 'file.txt' })),
      h.createClickEvent(h.makeAnchor({ href: 'blob:https://evil.example/id', download: 'evil.txt' })),
      h.createClickEvent(h.makeAnchor({ href: 'blob:null/id', download: 'null.txt' })),
      h.createClickEvent(h.makeAnchor({ href: BLOB_URL, download: 'a.txt' }), { metaKey: true }),
      h.createClickEvent(h.makeAnchor({ href: BLOB_URL, download: 'a.txt' }), { ctrlKey: true }),
      h.createClickEvent(h.makeAnchor({ href: BLOB_URL, download: 'a.txt' }), { shiftKey: true }),
      h.createClickEvent(h.makeAnchor({ href: BLOB_URL, download: 'a.txt' }), { altKey: true }),
      h.createClickEvent(h.makeAnchor({ href: BLOB_URL, download: 'a.txt' }), { button: 1 }),
      h.createClickEvent(h.makeAnchor({ href: BLOB_URL, download: 'a.txt' }), { defaultPrevented: true }),
    ]
    for (const event of cases) h.fakeDocument.dispatchEvent(event)
    await flush()
    expect(h.fetchSpy).not.toHaveBeenCalled()
    expect(h.saveSpy).not.toHaveBeenCalled()
    h.dispose()
  })

  it('reports >8 MiB blobs as too-large without calling nativeSave.save', async () => {
    const h = createHarness({
      response: async () => new Response(new Uint8Array(VIEWER_NATIVE_SAVE_MAX_BYTES + 1), { status: 200 }),
    })
    const detached = h.makeAnchor({ href: BLOB_URL, download: 'huge.bin', connected: false })
    detached.click()
    await flush()
    expect(h.saveSpy).not.toHaveBeenCalled()
    expect(h.toasts).toEqual(['too-large!'])
    h.dispose()
  })

  it('shows busy and failed toasts, and stays silent for cancelled/stale/unsupported', async () => {
    for (const [result, expected] of [
      ['busy', ['busy!']],
      ['failed', ['failed!']],
      ['too-large', ['too-large!']],
      ['cancelled', []],
      ['stale', []],
      ['unsupported', []],
    ] as const) {
      const h = createHarness({ saveResult: result })
      h.makeAnchor({ href: BLOB_URL, download: 'f.bin', connected: false }).click()
      await flush()
      expect(h.toasts, result).toEqual(expected)
      h.dispose()
    }

    const hErr = createHarness({ response: async () => new Response('nope', { status: 404 }) })
    hErr.makeAnchor({ href: BLOB_URL, download: 'missing.bin', connected: false }).click()
    await flush()
    expect(hErr.toasts).toEqual(['failed!'])
    hErr.dispose()
  })

  it('aborts active fetch and restores prototype on dispose and pagehide', async () => {
    let observedSignal: AbortSignal | undefined
    const h = createHarness({
      response: () => new Promise<Response>(() => { /* intentionally pending */ }),
    })
    h.fetchSpy.mockImplementationOnce(async (_url, init) => {
      observedSignal = init?.signal ?? undefined
      return new Promise<Response>(() => { /* intentionally pending */ })
    })
    const original = Object.getOwnPropertyDescriptor(h.FakeAnchorElement.prototype, 'click')?.value
    expect(original).not.toBe(h.FakeAnchorProto.prototype.click)
    h.makeAnchor({ href: BLOB_URL, download: 'pending.bin', connected: false }).click()
    expect(observedSignal?.aborted).toBe(false)
    h.dispose()
    expect(observedSignal?.aborted).toBe(true)
    expect(Object.prototype.hasOwnProperty.call(h.FakeAnchorElement.prototype, 'click')).toBe(true)

    const hInherited = createHarness({ inheritedClick: true })
    expect(Object.prototype.hasOwnProperty.call(hInherited.FakeAnchorElement.prototype, 'click')).toBe(true)
    hInherited.fakeWindow.dispatchEvent(new Event('pagehide'))
    expect(Object.prototype.hasOwnProperty.call(hInherited.FakeAnchorElement.prototype, 'click')).toBe(false)
  })

  it('prefers parsed anchor.href over raw attribute and falls back to valid response content-type', async () => {
    const h = createHarness({
      response: async () => new Response(new Blob(['pdf-bytes'], { type: 'not a mime' }), {
        status: 200,
        headers: { 'content-type': 'application/pdf; charset=binary' },
      }),
    })
    const anchor = h.makeAnchor({
      href: `  BLOB:${ORIGIN}/normalized-id  `,
      download: 'doc.pdf',
      connected: false,
    })
    // Simulate the browser's parsed URL property normalizing whitespace and scheme case.
    anchor.href = `blob:${ORIGIN}/normalized-id`
    anchor.click()
    expect(h.fetchSpy).toHaveBeenCalledTimes(1)
    expect(h.fetchSpy.mock.calls[0]![0]).toBe(`blob:${ORIGIN}/normalized-id`)
    await flush()
    expect(h.savedFiles[0]!.name).toBe('doc.pdf')
    expect(h.savedFiles[0]!.type).toBe('application/pdf')
    h.dispose()
  })

  it('does not overwrite a later wrapper on dispose', () => {
    const h = createHarness()
    const replacement = vi.fn()
    Object.defineProperty(h.FakeAnchorElement.prototype, 'click', {
      configurable: true,
      writable: true,
      value: replacement,
    })
    h.dispose()
    expect(Object.getOwnPropertyDescriptor(h.FakeAnchorElement.prototype, 'click')?.value).toBe(replacement)
  })
})
