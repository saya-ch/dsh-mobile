/**
 * Sender for the negotiated Android "save to a file" bridge.
 *
 * The App cannot download a `blob:`/`data:` URL: the page is the only party that can read those
 * bytes, and Java's URL stack has no `blob:` handler. So the trusted top-level document reads the
 * bytes itself, streams them through the existing exact-origin WebMessage channel in bounded
 * chunks, and the App writes them into a document the user names through ACTION_CREATE_DOCUMENT.
 * The `files.share.*` channel stays untouched: its last step opens a share sheet instead.
 */

export const VIEWER_NATIVE_SAVE_CAPABILITY = 'files.save'
/** One 192 KiB chunk keeps a Base64 WebMessage well below the bridge's 1 MiB message limit. */
export const VIEWER_NATIVE_SAVE_CHUNK_BYTES = 192 * 1024
/** The staged copy is bounded by the App's own 8 MiB transfer budget. */
export const VIEWER_NATIVE_SAVE_MAX_BYTES = 8 * 1024 * 1024

export interface ViewerNativeSaveBridge {
  capabilities(): Promise<readonly string[]> | readonly string[]
  invoke(action: string, input?: unknown, options?: { readonly signal?: AbortSignal }): Promise<unknown>
}

export type ViewerNativeSaveResult = 'saved' | 'unsupported' | 'too-large' | 'stale' | 'busy' | 'cancelled' | 'failed'

interface BridgeReply { readonly ok?: boolean; readonly id?: string; readonly nextOffset?: number }
interface BridgeError { readonly code?: unknown }

/** Encode one chunk without spreading a 192 KiB array into the call stack. */
function base64(bytes: Uint8Array): string {
  let binary = ''
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000))
  return btoa(binary)
}

/** Extract the native bridge error code when the rejection carries one. */
function bridgeErrorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? (error as BridgeError).code : undefined
}

/** A dismissed destination picker arrives as a rejection carrying the bridge's `cancelled` code. */
function dismissedByUser(error: unknown): boolean {
  return bridgeErrorCode(error) === 'cancelled'
}

/** Bind saving to late native-bridge injection (`dsh-mobile-native-ready`). */
export function bindViewerNativeSave(
  getBridge: () => ViewerNativeSaveBridge | undefined,
  events: {
    addEventListener(type: 'dsh-mobile-native-ready', listener: () => void): void
    removeEventListener(type: 'dsh-mobile-native-ready', listener: () => void): void
  },
) {
  let activeBridge: ViewerNativeSaveBridge | undefined
  let activeSender: ReturnType<typeof createViewerNativeSave> | undefined
  let saveEnabled = false
  let generation = 0
  let disposed = false
  const refresh = (): void => {
    if (disposed) return
    const bridge = getBridge()
    if (bridge === activeBridge) return
    activeBridge = bridge
    activeSender = bridge === undefined ? undefined : createViewerNativeSave(bridge)
    saveEnabled = false
    const attempt = ++generation
    if (activeSender === undefined) return
    void activeSender.supported().then(supported => {
      if (!disposed && attempt === generation && activeBridge === bridge) saveEnabled = supported
    })
  }
  refresh()
  events.addEventListener('dsh-mobile-native-ready', refresh)
  return {
    enabled: (): boolean => saveEnabled && activeSender !== undefined,
    save: (file: File, current: () => boolean, signal: AbortSignal): Promise<ViewerNativeSaveResult> =>
      activeSender === undefined ? Promise.resolve('unsupported') : activeSender.save(file, current, signal),
    dispose: (): void => {
      disposed = true
      generation += 1
      saveEnabled = false
      // A write channel must not outlive its owner: a late gesture gets `unsupported`, not a save.
      activeSender = undefined
      events.removeEventListener('dsh-mobile-native-ready', refresh)
    },
  }
}

/** One pending save per document; every failure path withdraws its partial staging. */
export function createViewerNativeSave(bridge: ViewerNativeSaveBridge) {
  let supportedPromise: Promise<boolean> | undefined
  let pending = false
  const supported = (): Promise<boolean> => supportedPromise ??= Promise.resolve(bridge.capabilities())
    .then(list => Array.isArray(list) && list.includes(VIEWER_NATIVE_SAVE_CAPABILITY))
    .catch(() => false)
  const invoke = (action: string, input: unknown, signal?: AbortSignal): Promise<BridgeReply> =>
    Promise.resolve(bridge.invoke(action, input, signal === undefined ? {} : { signal })) as Promise<BridgeReply>
  const cancel = (id: string): Promise<void> =>
    invoke('files.save.cancel', { id }, undefined).then(() => undefined, () => undefined)
  return {
    supported,
    async save(file: File, current: () => boolean, signal: AbortSignal): Promise<ViewerNativeSaveResult> {
      if (pending) return 'busy'
      pending = true // claimed synchronously so a concurrent gesture cannot begin a second save
      try {
        if (!await supported()) return 'unsupported'
        if (file.size > VIEWER_NATIVE_SAVE_MAX_BYTES) return 'too-large'
        if (!current() || signal.aborted) return 'stale'
        let id: string | undefined
        try {
          const begin = await invoke('files.save.begin', { name: file.name, mime: file.type || 'application/octet-stream', bytes: file.size }, signal)
          if (begin?.ok === false || typeof begin?.id !== 'string' || begin.id === '') return 'failed'
          id = begin.id
        } catch (error) { return bridgeErrorCode(error) === 'busy' ? 'busy' : 'failed' }
        const withdraw = async (): Promise<void> => { if (id !== undefined) await cancel(id) }
        try {
          const bytes = new Uint8Array(await file.arrayBuffer())
          for (let offset = 0; offset < bytes.length; offset += VIEWER_NATIVE_SAVE_CHUNK_BYTES) {
            if (!current() || signal.aborted) { await withdraw(); return 'cancelled' }
            const chunk = bytes.subarray(offset, offset + VIEWER_NATIVE_SAVE_CHUNK_BYTES)
            const ack = await invoke('files.save.append', { id, offset, data: base64(chunk) }, signal)
            if (ack?.ok === false || ack?.nextOffset !== offset + chunk.length) throw Error('append rejected')
          }
          if (!current() || signal.aborted) { await withdraw(); return 'cancelled' }
          // The destination picker is user-driven and can stay open for minutes, so the App's page
          // adapter holds this action on the activity budget instead of the 60 s default. Cancel
          // remains cooperative at chunk boundaries only: the adapter drops `signal` for actions
          // other than `auth.renew`, and the bytes are already staged when `finish` is sent.
          const done = await invoke('files.save.finish', { id }, signal)
          return done?.ok === true ? 'saved' : 'failed'
        } catch (error) {
          // A dismissed picker is a user decision, and the App already released its staging.
          if (dismissedByUser(error)) return 'cancelled'
          await withdraw()
          if (bridgeErrorCode(error) === 'busy') return 'busy'
          return signal.aborted ? 'cancelled' : 'failed'
        }
      } finally { pending = false }
    },
  }
}
