import { browserHandoff, parseViewerAddress, readViewerFile, type ShareStage, type ViewerFile, type ViewerStat } from './mobile-viewer-file-share.js'
import type { ViewerNativeSendResult } from './mobile-viewer-native-share.js'
import type { ViewerNativeSaveResult } from './mobile-viewer-native-save.js'
import { WORKSPACE_FILES_STAT_ENDPOINT, isAbsoluteWorkspacePath, resolveWorkspacePath, workspaceFileShapeOf, type WorkspaceFilesDescriptor, type WorkspaceFileShape, type WorkspaceLocation } from './workspace-files-shape.js'

interface Source<T> { getSnapshot(): T; subscribe(fn: () => void): () => void }
interface Target { navigationRevision?: number; occurrence?: { signal: AbortSignal; navigation: Source<{ address: string; revision: number }> } }
export interface ViewerServices {
  sidebarRight: { focusedTarget(node: Element): Target | undefined; isTargetCurrent(target: Target): boolean; mounted: Source<unknown> }
  remote: { workspaceFiles: { stat(session: string, path: string | WorkspaceLocation, signal: AbortSignal): Promise<{ ok: boolean; value?: ViewerStat; error?: { code?: string } }> } }
  /** The mounted Remote descriptors, which name the wire shape this host takes. */
  typert?: { readonly remotes?: { get(endpoint: string): WorkspaceFilesDescriptor | undefined } } | undefined
  /** The Session's working directory, used to absolutize a workspace-relative address path (DSH 0.4 requires one). */
  workingDirectory?: ((sessionId: string) => string | undefined) | undefined
  connection: { state: Source<string | undefined> }
}
/** Menu row labels. `save` stays optional so a caller that predates the save channel keeps its
 * two-row menu; the row is only added when the App advertises `files.save` and a label exists. */
export interface ViewerMenuLabels { copy: string; share: string; save?: string; ready: string; reading: string; sharing: string; failed: string; size: string }

/** Optional negotiated native bridge handoff; replaces Web Share inside the App WebView. */
export interface ViewerNativeHandoff {
  enabled(): boolean
  send(file: File, current: () => boolean, signal: AbortSignal): Promise<ViewerNativeSendResult>
}

/** Optional negotiated native save channel; an App without `files.save` leaves it disabled. */
export interface ViewerNativeSave {
  enabled(): boolean
  save(file: File, current: () => boolean, signal: AbortSignal): Promise<ViewerNativeSaveResult>
}

type Viewport = Pick<DOMRectReadOnly, 'left' | 'top' | 'width' | 'height'>
type Edges = Pick<DOMRectReadOnly, 'left' | 'right' | 'top' | 'bottom'>
type Bar = Pick<DOMRectReadOnly, 'left' | 'bottom' | 'width'>

/** Coordinates are in the layout viewport; viewport bounds already exclude safe-area insets. */
export function placeMenu(bar: Bar, viewport: Viewport, panelHeight: number, controls: readonly Edges[] = []) {
  const width = Math.min(bar.width, viewport.width)
  const left = Math.max(viewport.left, Math.min(bar.left, viewport.left + viewport.width - width))
  const top = Math.max(viewport.top, bar.bottom + 8)
  const bottom = viewport.top + viewport.height
  const overlapsControl = controls.some(c => c.left < left + width && c.right > left && c.top < top + panelHeight && c.bottom > top)
  if (top + panelHeight <= bottom && !overlapsControl) return { mode: 'dropdown' as const, left, top, width }
  return { mode: 'sheet' as const, left: viewport.left, bottom, width: viewport.width }
}

function positionMenu(dialog: HTMLDialogElement, owner: Element) {
  const visual = window.visualViewport
  const style = getComputedStyle(dialog)
  const inset = (edge: string) => Number.parseFloat(style.getPropertyValue(`--dsh-mobile-menu-safe-${edge}`)) || 0
  const viewport = {
    left: (visual?.offsetLeft ?? 0) + inset('left'),
    top: (visual?.offsetTop ?? 0) + inset('top'),
    width: Math.max(0, (visual?.width ?? window.innerWidth) - inset('left') - inset('right')),
    height: Math.max(0, (visual?.height ?? window.innerHeight) - inset('top') - inset('bottom')),
  }
  const bar = owner.getBoundingClientRect()
  // Measure wrapping at the dropdown width, even when currently presented as a sheet.
  dialog.style.width = `${Math.min(bar.width, viewport.width)}px`
  dialog.style.maxHeight = `${viewport.height}px`
  const height = dialog.getBoundingClientRect().height
  // Only the nearby preview header controls can collide with the path dropdown.
  const controls = [...owner.parentElement?.querySelectorAll('button, a[href], [role="button"]') ?? []]
    .filter(el => el !== owner && !owner.contains(el) && el.getClientRects().length && getComputedStyle(el).visibility === 'visible')
    .map(el => el.getBoundingClientRect())
  const placement = placeMenu(bar, viewport, height, controls)
  dialog.style.left = `${placement.left}px`
  dialog.style.top = `${placement.mode === 'dropdown' ? placement.top : placement.bottom}px`
  dialog.style.width = `${placement.width}px`
  dialog.style.transform = placement.mode === 'sheet' ? 'translateY(-100%)' : ''
}

/**
 * The subset of injected services the viewer menu reads.
 *
 * The injected context is a Cordis proxy: spreading it copies only its own
 * properties (just `fiber`) and loses every service resolved through the
 * proxy's get trap, so the reader is copied field by field.
 */
export interface ViewerServiceContext {
  readonly sidebarRight: ViewerServices['sidebarRight']
  readonly remote: ViewerServices['remote']
  readonly typert?: ViewerServices['typert']
  readonly connection: ViewerServices['connection']
}

/** Build the viewer menu services from an injected Cordis context. */
export function createViewerServices(
  services: ViewerServiceContext,
  workingDirectory?: (sessionId: string) => string | undefined,
): ViewerServices {
  return {
    sidebarRight: services.sidebarRight,
    remote: services.remote,
    typert: services.typert,
    connection: services.connection,
    workingDirectory,
  }
}

/** The Session service reads needed to resolve a relative viewer address. */
export interface ViewerSessionList {
  binding?(id: string): {
    readonly session: {
      workingDirectory?(): string | undefined
      readonly projections?: {
        faceOf(key: 'workingDirectory'): { getSnapshot(): unknown }
      }
    }
  } | undefined
  readonly list?: {
    getSnapshot(): {
      readonly projectionsBySession?: Readonly<Record<string, {
        readonly values: { readonly workingDirectory?: unknown }
      }>>
      readonly byId?: Readonly<Record<string, {
        readonly cwd?: string
        readonly projectionValues?: { readonly workingDirectory?: unknown }
      }>>
    }
  }
}

/**
 * The Session's current working directory.
 *
 * A move can leave the list row pointing at a different file with the same name.
 * Borrow the retained Session at read time, then check the shared projection
 * for unopened Sessions before falling back to the row and its original cwd.
 */
export function sessionWorkingDirectory(sessions: ViewerSessionList | undefined, sessionId: string): string | undefined {
  try {
    const session = sessions?.binding?.(sessionId)?.session
    // DSH 0.3 exposes the live projection face directly.
    const live = session?.workingDirectory?.() ?? session?.projections?.faceOf('workingDirectory').getSnapshot()
    if (typeof live === 'string' && live !== '') return live

    const snapshot = sessions?.list?.getSnapshot()
    const shared = snapshot?.projectionsBySession?.[sessionId]?.values.workingDirectory
    if (typeof shared === 'string' && shared !== '') return shared

    const row = snapshot?.byId?.[sessionId]
    const projected = row?.projectionValues?.workingDirectory
    return typeof projected === 'string' && projected !== '' ? projected : row?.cwd
  } catch {
    return undefined
  }
}

/**
 * The path one file is addressed by, in the spelling the host reads it.
 *
 * DSH 0.4 requires an absolute location path, and the Host refuses a
 * relative one before it ever reaches the file. A Session-relative address
 * path is therefore joined to the Session's working directory, the same base
 * DSH itself uses when it builds the address. A file on another execution
 * host already carries that host's absolute path, so it is left as it is, and
 * a host that takes the bare path is left with the address as it stands.
 */
export function viewerFilePath(
  shape: WorkspaceFileShape | undefined,
  workingDirectory: string | undefined,
  file: ViewerFile,
): string {
  if (shape !== 'location' || file.hostId !== undefined) return file.path
  return resolveWorkspacePath(workingDirectory, file.path)
}

/**
 * Stat one file in the shape the host's mounted endpoint accepts.
 *
 * The shape comes from the endpoint's own descriptor, so a host that names
 * `location` receives a `WorkspaceLocation` and a host that names `path`
 * receives the bare path string. An unknown shape is refused rather than
 * guessed: sending the wrong one fails with a message about the wire shape
 * and says nothing about the file.
 */
export async function statWorkspaceFile(
  stat: (session: string, path: string | WorkspaceLocation, signal: AbortSignal) => Promise<{ ok: boolean; value?: ViewerStat; error?: { code?: string } }>,
  session: string,
  path: string,
  hostId: string | undefined,
  signal: AbortSignal,
  shape: WorkspaceFileShape | undefined,
): Promise<{ ok: boolean; value?: ViewerStat; error?: { code?: string } }> {
  if (shape === undefined) return { ok: false, error: { code: 'workspace-file/shape-unknown' } }
  // A path-only endpoint cannot identify a remote machine. Never read its local namesake.
  if (shape === 'path' && hostId !== undefined) return { ok: false, error: { code: 'workspace-file/host-unsupported' } }
  if (shape === 'location' && !isAbsoluteWorkspacePath(path)) {
    return { ok: false, error: { code: 'workspace-file/absolute-path-required' } }
  }
  const target = shape === 'location' ? (hostId === undefined ? { path } : { hostId, path }) : path
  return stat(session, target, signal)
}

/** Install nothing in the header. The existing delegated handler asks this menu to take ownership. */
export function viewerMenu(getServices: () => ViewerServices | undefined, labels: ViewerMenuLabels, native?: ViewerNativeHandoff, save?: ViewerNativeSave) {
  let retire: (() => void) | undefined
  function browserCanShareFiles(): boolean {
    try { return navigator.canShare({ files: [new File([], 'test.txt', { type: 'text/plain' })] }) } catch { return false }
  }
  function open(owner: Element, copy: () => void): boolean {
    let close = () => {}
    try {
      const ctx = getServices()
      const viaNative = native?.enabled() === true
      if (!ctx || !window.isSecureContext || (!viaNative && window.__DSH_MOBILE_NATIVE__)
        || (!viaNative && (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function' || !browserCanShareFiles()))
        || typeof HTMLDialogElement === 'undefined' || typeof HTMLDialogElement.prototype.showModal !== 'function') return false
      if (typeof ctx.sidebarRight?.focusedTarget !== 'function' || typeof ctx.sidebarRight.isTargetCurrent !== 'function') return false
      const target = ctx.sidebarRight.focusedTarget(owner)
      const held = target, occ = held?.occurrence, nav = occ?.navigation?.getSnapshot?.()
      const file = nav && parseViewerAddress(nav.address)
      if (!held || !occ || !nav || !file || held.navigationRevision !== nav.revision || !ctx.connection?.state) return false
      const current = () => {
        try {
          return getServices() === ctx && owner.isConnected && !occ.signal.aborted && ctx.connection.state.getSnapshot() === 'connected' && ctx.sidebarRight.isTargetCurrent(held) && owner.getClientRects().length > 0 && getComputedStyle(owner).visibility === 'visible' && ctx.sidebarRight.focusedTarget(owner)?.occurrence === occ
        } catch {
          return false
        }
      }
      if (!current()) return false
      retire?.()
      const dialog = document.createElement('dialog'), choices = document.createElement('div'), status = document.createElement('div')
      dialog.className = 'dsh-mobile-viewer-file-menu'; dialog.setAttribute('aria-label', owner.getAttribute('title') || file.path)
      const button = (text: string) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = text; choices.append(b); return b }
      const cp = button(labels.copy), share = button(labels.share)
      // The save row exists only for an App that advertises `files.save`: an older listing keeps
      // copy/share instead of a control whose only possible answer is `unsupported`.
      const saveLabel = labels.save
      const saveRow = save !== undefined && saveLabel !== undefined && save.enabled() === true ? button(saveLabel) : undefined
      status.setAttribute('role', 'status'); choices.append(status); dialog.append(choices)
      const lifetime = new AbortController(), { signal } = lifetime
      // The host's accepted Workspace Files shape, read from the mounted
      // endpoint's descriptor rather than guessed from a version number.
      const shape = workspaceFileShapeOf(ctx.typert?.remotes?.get(WORKSPACE_FILES_STAT_ENDPOINT))
      const readFile = (s: AbortSignal) => readViewerFile(file, s, async (target, abort) => {
        const path = viewerFilePath(shape, ctx.workingDirectory?.(target.sessionId), target)
        const result = await statWorkspaceFile(ctx.remote.workspaceFiles.stat.bind(ctx.remote.workspaceFiles), target.sessionId, path, target.hostId, abort, shape)
        if (!result.ok || !result.value || !current()) throw Error('read')
        return result.value
      }, window.fetch.bind(window), shape ?? 'location')
      // One transfer owns both rows until it settles, so a second gesture cannot start another.
      const show = (stage: ShareStage) => {
        const busy = stage === 'reading' || stage === 'sharing'
        share.disabled = busy; if (saveRow !== undefined) saveRow.disabled = busy
        share.textContent = stage === 'ready' ? labels.ready : labels.share
        status.textContent = labels[stage]; if (stage === 'ready') share.focus()
      }
      let nativeBusy = false
      let off = () => {}, observer: MutationObserver | undefined
      const hand = browserHandoff({
        current, active: () => navigator.userActivation?.isActive === true,
        canShare: f => navigator.canShare({ files: [f] }), share: f => navigator.share({ files: [f] }),
        read: s => readFile(s),
        state: show, done: () => close(),
      })
      close = () => {
        if (signal.aborted) return
        lifetime.abort(); off(); observer?.disconnect(); hand.dispose(); retire = undefined
        try { dialog.close() } catch {}
        dialog.remove()
        if (current() && owner instanceof HTMLElement) owner.focus({ preventScroll: true })
      }
      async function nativeChoose() {
        if (nativeBusy) return
        nativeBusy = true
        try {
          show('reading')
          const prepared = await readFile(signal)
          if (!current()) { close(); return }
          show('sharing')
          const result = await native!.send(prepared, current, signal)
          if (!current()) { close(); return }
          if (result === 'shared') close()
          else if (result === 'cancelled' || result === 'stale' || result === 'unsupported') close()
          else show(result === 'too-large' ? 'size' : 'failed')
        } catch {
          if (current()) show('failed')
        } finally { nativeBusy = false }
      }
      // Same shape as nativeChoose: read the original bytes once, then let the App ask for a
      // destination through the system save dialog instead of opening a share sheet.
      async function nativeSaveChoose(adapter: ViewerNativeSave) {
        if (nativeBusy) return
        nativeBusy = true
        try {
          show('reading')
          const prepared = await readFile(signal)
          if (!current()) { close(); return }
          show('sharing')
          const result = await adapter.save(prepared, current, signal)
          if (!current()) { close(); return }
          if (result === 'saved' || result === 'cancelled' || result === 'stale' || result === 'unsupported') close()
          else show(result === 'too-large' ? 'size' : 'failed')
        } catch {
          if (current()) show('failed')
        } finally { nativeBusy = false }
      }
      // Reflow shares the staleness check; a current file only moves the open dialog.
      let frame = 0
      const run = () => {
        frame = 0
        if (!current()) close()
        else positionMenu(dialog, owner)
      }
      const schedule = () => { if (frame === 0 && !signal.aborted) frame = requestAnimationFrame(run) }
      const unsub = [ctx.connection.state.subscribe(schedule), ctx.sidebarRight.mounted.subscribe(schedule), occ.navigation.subscribe(schedule)]
      off = () => { unsub.forEach(fn => fn()); if (frame !== 0) cancelAnimationFrame(frame); frame = 0 }
      occ.signal.addEventListener('abort', close, { once: true, signal }); window.addEventListener('pagehide', close, {signal}); window.addEventListener('offline', close, {signal})
      window.addEventListener('scroll', schedule, { capture: true, passive: true, signal })
      window.addEventListener('resize', schedule, { signal })
      window.addEventListener('orientationchange', schedule, { signal })
      window.visualViewport?.addEventListener('scroll', schedule, { passive: true, signal })
      window.visualViewport?.addEventListener('resize', schedule, { signal })
      observer = new MutationObserver(records => {
        // Our own position writes must not schedule themselves for another frame.
        if (records.some(record => record.target !== dialog || record.attributeName !== 'style')) schedule()
      }); observer.observe(document.body, { subtree:true, childList:true, attributes:true, attributeFilter:['hidden','aria-hidden','class','style'] })
      cp.onclick = () => { if (current()) copy(); close() }; share.onclick = () => { if (!current()) { close(); return } if (viaNative) void nativeChoose(); else void hand.choose() }
      if (saveRow !== undefined) saveRow.onclick = () => {
        const adapter = save
        // A late capability probe can leave the row hidden; tapping a stale one closes like `unsupported`.
        if (!current() || adapter === undefined || !adapter.enabled()) { close(); return }
        void nativeSaveChoose(adapter)
      }
      dialog.oncancel = e => { e.preventDefault(); close() }; dialog.onclick = e => { if (e.target === dialog) close() }
      const back = (e: Event) => { e.preventDefault(); e.stopImmediatePropagation(); close() }; window.addEventListener('dsh-mobile:native-back', back, { capture:true, signal })
      retire = close; document.body.append(dialog)
      dialog.showModal()
      positionMenu(dialog, owner)
      cp.focus(); return true
    } catch {
      close()
      return false
    }
  }
  return { open, dispose: () => retire?.() }
}
