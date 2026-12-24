import { describe, expect, it, vi } from 'vitest'
import {
  bindViewerNativeSave,
  createViewerNativeSave,
  VIEWER_NATIVE_SAVE_CAPABILITY,
  VIEWER_NATIVE_SAVE_CHUNK_BYTES,
  VIEWER_NATIVE_SAVE_MAX_BYTES,
} from '../src/mobile-viewer-native-save.js'
import { VIEWER_NATIVE_CHUNK_BYTES, VIEWER_NATIVE_MAX_BYTES } from '../src/mobile-viewer-native-share.js'

const NAME = '報告.xlsx'
const MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

/** Reference native side: records the protocol and stores staged bytes per transfer id. */
function fakeNative() {
  const state = {
    calls: [] as Array<{ action: string; input: any }>,
    staged: new Map<string, Uint8Array>(),
    ids: 0,
    failAppend: -1,
    unsupported: false,
    dismiss: false,
    finishFails: false,
  }
  const bridge = {
    capabilities: async () => state.unsupported ? ['share'] : ['share', VIEWER_NATIVE_SAVE_CAPABILITY],
    invoke: vi.fn(async (action: string, input: any = {}): Promise<unknown> => {
      state.calls.push({ action, input })
      if (action === 'files.save.begin') {
        const id = `s${++state.ids}`
        state.staged.set(id, new Uint8Array(input.bytes))
        return { ok: true, id }
      }
      if (action === 'files.save.append') {
        const index = state.calls.filter(c => c.action === 'files.save.append').length
        if (index === state.failAppend) throw Object.assign(Error('offset mismatch'), { code: 'offset_mismatch' })
        const held = state.staged.get(input.id)!
        const bytes = Uint8Array.from(atob(input.data), c => c.charCodeAt(0))
        held.set(bytes, input.offset)
        return { ok: true, nextOffset: input.offset + bytes.length }
      }
      if (action === 'files.save.finish') {
        if (!state.staged.has(input.id)) throw Error('unknown save')
        // A dismissed picker releases the staged bytes and rejects like the App does.
        if (state.dismiss) { state.staged.delete(input.id); throw Object.assign(Error('the save was cancelled'), { code: 'cancelled' }) }
        return state.finishFails ? { ok: false } : { ok: true }
      }
      if (action === 'files.save.cancel') { state.staged.delete(input.id); return { ok: true, withdrawn: true } }
      throw Error('unexpected action ' + action)
    }),
  }
  return { state, bridge }
}

const fileOf = (size: number, fill = 7): File => new File([new Uint8Array(size).fill(fill)], NAME, { type: MIME })

describe('createViewerNativeSave sender', () => {
  it('an app without the negotiated capability never reaches the save channel', async () => {
    const { state, bridge } = fakeNative(); state.unsupported = true
    const sender = createViewerNativeSave(bridge)
    expect(await sender.supported()).toBe(false)
    expect(await sender.save(fileOf(3), () => true, new AbortController().signal)).toBe('unsupported')
    expect(state.calls).toEqual([])
  })

  it('streams bounded monotonic chunks, awaits each ack, and asks for a destination once', async () => {
    const { state, bridge } = fakeNative()
    const sender = createViewerNativeSave(bridge)
    const size = VIEWER_NATIVE_SAVE_CHUNK_BYTES + 1000
    expect(await sender.save(fileOf(size, 9), () => true, new AbortController().signal)).toBe('saved')
    expect(state.calls[0]).toEqual({ action: 'files.save.begin', input: { name: NAME, mime: MIME, bytes: size } })
    const appends = state.calls.filter(c => c.action === 'files.save.append')
    expect(appends.map(a => a.input.offset)).toEqual([0, VIEWER_NATIVE_SAVE_CHUNK_BYTES])
    expect(appends.map(a => atob(a.input.data).length)).toEqual([VIEWER_NATIVE_SAVE_CHUNK_BYTES, 1000])
    expect(state.calls.filter(c => c.action === 'files.save.finish')).toHaveLength(1)
    expect(state.calls.at(-1)!.action).toBe('files.save.finish')
    const staged = state.staged.get('s1')!
    expect(staged.length).toBe(size)
    expect(staged.every(b => b === 9)).toBe(true)
  })

  it('refuses an oversized file before any bridge call', async () => {
    const { state, bridge } = fakeNative()
    const sender = createViewerNativeSave(bridge)
    expect(await sender.save(fileOf(VIEWER_NATIVE_SAVE_MAX_BYTES + 1), () => true, new AbortController().signal)).toBe('too-large')
    expect(state.calls).toEqual([])
  })

  it('saves an empty file without appending a chunk', async () => {
    const { state, bridge } = fakeNative()
    const sender = createViewerNativeSave(bridge)
    expect(await sender.save(fileOf(0), () => true, new AbortController().signal)).toBe('saved')
    expect(state.calls.map(c => c.action)).toEqual(['files.save.begin', 'files.save.finish'])
    expect(state.calls[0]!.input.bytes).toBe(0)
  })

  it('a rejected append withdraws the staging and never asks for a destination', async () => {
    const { state, bridge } = fakeNative(); state.failAppend = 2
    const sender = createViewerNativeSave(bridge)
    expect(await sender.save(fileOf(VIEWER_NATIVE_SAVE_CHUNK_BYTES * 3), () => true, new AbortController().signal)).toBe('failed')
    expect(state.calls.some(c => c.action === 'files.save.finish')).toBe(false)
    expect(state.calls.at(-1)).toEqual({ action: 'files.save.cancel', input: { id: 's1' } })
    expect(state.staged.size).toBe(0)
  })

  it('aborts mid-transfer into a withdrawal, dropping the partial staging', async () => {
    const { state, bridge } = fakeNative()
    const controller = new AbortController()
    const wrapped = {
      ...bridge,
      invoke: async (action: string, input?: any) => {
        if (action === 'files.save.append' && state.calls.filter(c => c.action === 'files.save.append').length === 1) controller.abort()
        return bridge.invoke(action, input)
      },
    }
    const sender = createViewerNativeSave(wrapped)
    expect(await sender.save(fileOf(VIEWER_NATIVE_SAVE_CHUNK_BYTES * 2), () => true, controller.signal)).toBe('cancelled')
    expect(state.calls.some(c => c.action === 'files.save.finish')).toBe(false)
    expect(state.calls.at(-1)!.action).toBe('files.save.cancel')
    expect(state.staged.size).toBe(0)
  })

  it('allows only one pending save per document', async () => {
    const { bridge } = fakeNative()
    const sender = createViewerNativeSave(bridge)
    const first = sender.save(fileOf(VIEWER_NATIVE_SAVE_CHUNK_BYTES * 4), () => true, new AbortController().signal)
    expect(await sender.save(fileOf(10), () => true, new AbortController().signal)).toBe('busy')
    expect(await first).toBe('saved')
    expect(await sender.save(fileOf(10, 3), () => true, new AbortController().signal)).toBe('saved')
  })

  it('a stale document cannot begin a save', async () => {
    const { state, bridge } = fakeNative()
    const sender = createViewerNativeSave(bridge)
    expect(await sender.save(fileOf(3), () => false, new AbortController().signal)).toBe('stale')
    expect(state.calls).toEqual([])
  })

  it('reports a dismissed destination picker as cancelled without withdrawing it again', async () => {
    const { state, bridge } = fakeNative(); state.dismiss = true
    const sender = createViewerNativeSave(bridge)
    expect(await sender.save(fileOf(VIEWER_NATIVE_SAVE_CHUNK_BYTES + 1), () => true, new AbortController().signal)).toBe('cancelled')
    expect(state.calls.at(-1)!.action).toBe('files.save.finish')
    expect(state.calls.some(c => c.action === 'files.save.cancel')).toBe(false)
    expect(state.staged.size).toBe(0)
  })

  it('reports a native busy error code as busy', async () => {
    const bridge = {
      capabilities: async () => [VIEWER_NATIVE_SAVE_CAPABILITY],
      invoke: async (action: string) => {
        if (action === 'files.save.begin') throw Object.assign(Error('another save is active'), { code: 'busy' })
        return { ok: true }
      },
    }
    const sender = createViewerNativeSave(bridge)
    expect(await sender.save(fileOf(12), () => true, new AbortController().signal)).toBe('busy')
  })

  it('reports a refused destination write as failed', async () => {
    const { state, bridge } = fakeNative(); state.finishFails = true
    const sender = createViewerNativeSave(bridge)
    expect(await sender.save(fileOf(12), () => true, new AbortController().signal)).toBe('failed')
    expect(state.calls.filter(c => c.action === 'files.save.finish')).toHaveLength(1)
  })

  it('two saves with one display name keep distinct bytes', async () => {
    const { state, bridge } = fakeNative()
    const sender = createViewerNativeSave(bridge)
    await sender.save(fileOf(5, 1), () => true, new AbortController().signal)
    await sender.save(fileOf(5, 2), () => true, new AbortController().signal)
    const bytes = [...state.staged.values()]
    expect(bytes).toHaveLength(2)
    expect([...bytes[0]!]).toEqual([1, 1, 1, 1, 1])
    expect([...bytes[1]!]).toEqual([2, 2, 2, 2, 2])
  })

  it('activates the save channel when __DSH_MOBILE_NATIVE__ arrives later on dsh-mobile-native-ready', async () => {
    const { state, bridge } = fakeNative()
    let injected: typeof bridge | undefined
    const target = new EventTarget()
    const handoff = bindViewerNativeSave(() => injected, target as never)
    expect(handoff.enabled()).toBe(false)
    expect(await handoff.save(fileOf(4), () => true, new AbortController().signal)).toBe('unsupported')
    injected = bridge
    target.dispatchEvent(new Event('dsh-mobile-native-ready'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(handoff.enabled()).toBe(true)
    expect(await handoff.save(fileOf(4, 5), () => true, new AbortController().signal)).toBe('saved')
    expect(state.staged.size).toBe(1)
    handoff.dispose()
    expect(handoff.enabled()).toBe(false)
    expect(await handoff.save(fileOf(4, 6), () => true, new AbortController().signal)).toBe('unsupported')
    expect(state.staged.size).toBe(1)
  })

  it('accepts unwrapped NativeBridge response.value payloads ({ id }, { nextOffset }) without inner ok', async () => {
    const staged = new Map<string, Uint8Array>()
    const bridge = {
      capabilities: async () => [VIEWER_NATIVE_SAVE_CAPABILITY],
      invoke: async (action: string, input: any) => {
        if (action === 'files.save.begin') { staged.set('s1', new Uint8Array(input.bytes)); return { id: 's1' } }
        if (action === 'files.save.append') {
          const bytes = Uint8Array.from(atob(input.data), c => c.charCodeAt(0))
          staged.get(input.id)!.set(bytes, input.offset)
          return { nextOffset: input.offset + bytes.length }
        }
        if (action === 'files.save.finish') return { ok: true }
        return { ok: true }
      },
    }
    const sender = createViewerNativeSave(bridge)
    expect(await sender.save(fileOf(VIEWER_NATIVE_SAVE_CHUNK_BYTES + 7, 4), () => true, new AbortController().signal)).toBe('saved')
    expect([...staged.get('s1')!]).toEqual(new Array(VIEWER_NATIVE_SAVE_CHUNK_BYTES + 7).fill(4))
  })

  it('keeps the same native budget as the share channel', () => {
    expect(VIEWER_NATIVE_SAVE_CAPABILITY).toBe('files.save')
    expect(VIEWER_NATIVE_SAVE_CHUNK_BYTES).toBe(VIEWER_NATIVE_CHUNK_BYTES)
    expect(VIEWER_NATIVE_SAVE_MAX_BYTES).toBe(VIEWER_NATIVE_MAX_BYTES)
    // 192 KiB of bytes encodes to 256 KiB of Base64, comfortably inside the 1 MiB WebMessage limit.
    expect(VIEWER_NATIVE_SAVE_CHUNK_BYTES * 4 / 3).toBeLessThan(1024 * 1024)
  })
})
