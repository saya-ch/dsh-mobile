import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createViewerServices, sessionWorkingDirectory, statWorkspaceFile, viewerFilePath, viewerMenu } from '../src/mobile-viewer-file-menu.js'
import {
  isAbsoluteWorkspacePath,
  resolveWorkspacePath,
  workspaceFileArgs,
  workspaceFileShapeOf,
  workspaceLocation,
  WORKSPACE_FILES_STAT_ENDPOINT,
} from '../src/workspace-files-shape.js'

describe('the Workspace Files wire shape', () => {
  it('reads the shape from the mounted endpoint descriptor', () => {
    // DSH 0.3 names the `path` field; DSH 0.4 names `location`.
    expect(workspaceFileShapeOf({ parameters: [{ wire: 'workspaceFileScopeId' }, { wire: 'path' }] })).toBe('path')
    expect(workspaceFileShapeOf({ parameters: [{ wire: 'workspaceFileScopeId' }, { wire: 'location' }] })).toBe('location')
  })

  it('refuses a descriptor that names neither shape', () => {
    expect(workspaceFileShapeOf(undefined)).toBeUndefined()
    expect(workspaceFileShapeOf({ parameters: [{ wire: 'workspaceFileScopeId' }] })).toBeUndefined()
    expect(workspaceFileShapeOf({})).toBeUndefined()
  })

  it('reads the shape from the endpoint the plugin calls', () => {
    expect(WORKSPACE_FILES_STAT_ENDPOINT).toBe('workspaceFiles/stat')
  })

  it('builds the args each shape expects', () => {
    // `stat` has no options parameter; `readBytes` takes one, so only a caller
    // that passes options gets them on the wire.
    expect(workspaceFileArgs('s1', '/a/b.txt', undefined, 'location'))
      .toEqual({ workspaceFileScopeId: 's1', location: { path: '/a/b.txt' } })
    expect(workspaceFileArgs('s1', '/a/b.txt', 'h2', 'location'))
      .toEqual({ workspaceFileScopeId: 's1', location: { hostId: 'h2', path: '/a/b.txt' } })
    expect(workspaceFileArgs('s1', '/a/b.txt', undefined, 'path'))
      .toEqual({ workspaceFileScopeId: 's1', path: '/a/b.txt' })
    expect(workspaceFileArgs('s1', '/a/b.txt', 'h2', 'location', { options: {} }))
      .toEqual({ workspaceFileScopeId: 's1', location: { hostId: 'h2', path: '/a/b.txt' }, options: {} })
    expect(workspaceFileArgs('s1', '/a/b.txt', undefined, 'path', { options: {} }))
      .toEqual({ workspaceFileScopeId: 's1', path: '/a/b.txt', options: {} })
  })

  it('keeps the target and scope even if the options wrapper has extra fields', () => {
    const extra = { options: {}, workspaceFileScopeId: 'other', path: '/other', location: { path: '/other' } }
    expect(workspaceFileArgs('s1', '/a/b', 'h2', 'location', extra))
      .toEqual({ workspaceFileScopeId: 's1', location: { path: '/a/b', hostId: 'h2' }, options: {} })
  })

  it('names the execution host only when the address does', () => {
    expect(workspaceLocation('/a/b.txt', undefined)).toEqual({ path: '/a/b.txt' })
    expect(workspaceLocation('/a/b.txt', 'h2')).toEqual({ hostId: 'h2', path: '/a/b.txt' })
  })
})

describe('absolute workspace paths', () => {
  it('accepts POSIX, Windows drive and UNC spellings', () => {
    expect(isAbsoluteWorkspacePath('/a/b')).toBe(true)
    expect(isAbsoluteWorkspacePath('C:\\a\\b')).toBe(true)
    expect(isAbsoluteWorkspacePath('C:/a/b')).toBe(true)
    expect(isAbsoluteWorkspacePath('\\\\server\\share\\a')).toBe(true)
  })

  it('refuses a workspace-relative path', () => {
    expect(isAbsoluteWorkspacePath('a/b')).toBe(false)
    expect(isAbsoluteWorkspacePath('./a/b')).toBe(false)
    expect(isAbsoluteWorkspacePath('')).toBe(false)
  })

  it('joins a relative path to the working directory and keeps an absolute one', () => {
    expect(resolveWorkspacePath('/work', 'a/b.txt')).toBe('/work/a/b.txt')
    expect(resolveWorkspacePath('/work/', './a/b.txt')).toBe('/work/a/b.txt')
    expect(resolveWorkspacePath('/work', '/other/b.txt')).toBe('/other/b.txt')
    expect(resolveWorkspacePath('C:\\work', 'a/b.txt')).toBe('C:\\work\\a/b.txt')
  })

  it('leaves a relative path relative without a working directory', () => {
    expect(resolveWorkspacePath(undefined, 'a/b.txt')).toBe('a/b.txt')
    expect(resolveWorkspacePath('', 'a/b.txt')).toBe('a/b.txt')
  })
})

describe('the stat call speaks the shape the host declared', () => {
  it('sends a WorkspaceLocation when the endpoint names `location`', async () => {
    const calls: unknown[][] = []
    const stat = async (session: string, target: string | { path: string; hostId?: string }) => {
      calls.push([session, target]); return { ok: true, value: { absolutePath: '/a/b', version: 'v1' } }
    }
    const result = await statWorkspaceFile(stat, 's1', '/a/b', 'h2', new AbortController().signal, 'location')
    expect(result.ok).toBe(true)
    expect(calls).toEqual([['s1', { hostId: 'h2', path: '/a/b' }]])
  })

  it('sends the bare path when the endpoint names `path`', async () => {
    const calls: unknown[][] = []
    const stat = async (session: string, target: string | { path: string; hostId?: string }) => {
      calls.push([session, target]); return { ok: true, value: { absolutePath: '/a/b', version: 'v1' } }
    }
    await statWorkspaceFile(stat, 's1', '/a/b', undefined, new AbortController().signal, 'path')
    expect(calls).toEqual([['s1', '/a/b']])
  })

  it('does not send a relative location when the session directory is unavailable', async () => {
    const stat = async () => { throw new Error('must not send a relative location') }
    const result = await statWorkspaceFile(stat, 's1', 'notes/a.txt', undefined, new AbortController().signal, 'location')
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('workspace-file/absolute-path-required')
  })

  it('refuses a remote address when the endpoint can only read a local path', async () => {
    const stat = async () => { throw new Error('must not read a local namesake') }
    const result = await statWorkspaceFile(stat, 's1', '/a/b', 'h2', new AbortController().signal, 'path')
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('workspace-file/host-unsupported')
  })

  it('refuses an unknown shape instead of guessing one', async () => {
    const stat = async () => { throw new Error('must not be called') }
    const result = await statWorkspaceFile(stat, 's1', '/a/b', undefined, new AbortController().signal, undefined)
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('workspace-file/shape-unknown')
  })
})

describe('the viewer menu addresses the file the way the host reads it', () => {
  it('joins a relative address path to the working directory for the location shape', () => {
    // DSH 0.4 refuses a relative location path before it reaches the file.
    expect(viewerFilePath('location', '/work', { sessionId: 's1', path: 'notes/report.md' })).toBe('/work/notes/report.md')
    expect(viewerFilePath('location', undefined, { sessionId: 's1', path: 'notes/report.md' })).toBe('notes/report.md')
  })

  it('keeps the bare path for the path shape', () => {
    // DSH 0.3 resolves a relative path against the workspace root itself.
    expect(viewerFilePath('path', '/work', { sessionId: 's1', path: 'notes/report.md' })).toBe('notes/report.md')
  })

  it('leaves a file on another execution host as the host spelled it', () => {
    // The path already belongs to that host's filesystem; the local working
    // directory would name a different file.
    expect(viewerFilePath('location', '/work', { sessionId: 's1', path: '/remote/notes/report.md', hostId: 'h2' })).toBe('/remote/notes/report.md')
  })
})

describe('the Session working directory', () => {
  it('keeps every injected service when read through a real Cordis context proxy', async () => {
    // Spreading the Cordis proxy copies only `fiber` and loses every service,
    // which would park the viewer menu on real hosts.
    const ctx = new Context()
    ctx.provide('sidebarRight', { focusedTarget: () => undefined, isTargetCurrent: () => false, mounted: { getSnapshot: () => undefined, subscribe: () => () => {} } })
    ctx.provide('remote', { workspaceFiles: { stat: async () => ({ ok: false }) } })
    ctx.provide('typert', { remotes: { get: () => ({ parameters: [{ wire: 'location' }] }) } })
    ctx.provide('connection', { state: { getSnapshot: () => 'connected', subscribe: () => () => {} } })
    const built = await new Promise<ReturnType<typeof createViewerServices>>(resolve => {
      ctx.inject(['sidebarRight', 'remote', 'typert', 'connection'], services => {
        // Demonstrate the trap the reader avoids: a spread drops every service.
        expect(Object.keys({ ...services })).toEqual(['fiber'])
        resolve(createViewerServices(services as unknown as Parameters<typeof createViewerServices>[0]))
        return () => {}
      })
    })
    expect(built.sidebarRight.focusedTarget({} as Element)).toBeUndefined()
    expect(built.typert?.remotes?.get('workspaceFiles/stat')?.parameters).toEqual([{ wire: 'location' }])
    expect(built.connection.state.getSnapshot()).toBe('connected')
    expect(typeof built.remote.workspaceFiles.stat).toBe('function')
  })

  it('prefers a retained Session, then the shared projection, over stale list rows', () => {
    const list = {
      getSnapshot: () => ({
        projectionsBySession: { s1: { values: { workingDirectory: '/shared' } } },
        byId: { s1: { cwd: '/original', projectionValues: { workingDirectory: '/old' } } },
      }),
    }
    const binding = (id: string) => id === 's1' ? { session: { workingDirectory: () => '/live' } } : undefined
    expect(sessionWorkingDirectory({ binding, list }, 's1')).toBe('/live')
    expect(sessionWorkingDirectory({ list }, 's1')).toBe('/shared')
    expect(sessionWorkingDirectory({ binding, list }, 'missing')).toBeUndefined()
  })

  it('reads the retained projection face on hosts without workingDirectory()', () => {
    const faceOf = vi.fn(() => ({ getSnapshot: () => '/live' }))
    const sessions = {
      binding: () => ({ session: { projections: { faceOf } } }),
      list: { getSnapshot: () => ({ byId: { s1: { cwd: '/old' } } }) },
    }
    expect(sessionWorkingDirectory(sessions, 's1')).toBe('/live')
    expect(faceOf).toHaveBeenCalledWith('workingDirectory')
  })

  it('prefers the summary projection over the original cwd', () => {
    // Moving a Session inside DSH changes where the Host resolves a relative path.
    const sessions = {
      list: {
        getSnapshot: () => ({
          byId: {
            s1: { cwd: '/original', projectionValues: { workingDirectory: '/moved' } },
            s2: { cwd: '/original' },
            s3: { cwd: '/original', projectionValues: { workingDirectory: '' } },
          },
        }),
      },
    }
    expect(sessionWorkingDirectory(sessions, 's1')).toBe('/moved')
    expect(sessionWorkingDirectory(sessions, 's2')).toBe('/original')
    expect(sessionWorkingDirectory(sessions, 's3')).toBe('/original')
    expect(sessionWorkingDirectory(sessions, 'missing')).toBeUndefined()
  })

  it('returns undefined without throwing when the Session service is absent or broken', () => {
    expect(sessionWorkingDirectory(undefined, 's1')).toBeUndefined()
    expect(sessionWorkingDirectory({ list: { getSnapshot: () => { throw new Error('boom') } } }, 's1')).toBeUndefined()
  })
})

describe('the viewer menu sends the file in the host declared shape', () => {
  function mountMenu(options: {
    readonly descriptor?: { parameters?: readonly { wire?: string }[] }
    readonly workingDirectory?: (sessionId: string) => string | undefined
    readonly send?: typeof fetch
    readonly stat: (session: string, target: string | { path: string; hostId?: string }, signal: AbortSignal) => Promise<{ ok: boolean; value?: { bytes?: number; absolutePath: string; version: string }; error?: { code?: string } }>
  }) {
    const labels = { copy: 'Copy', share: 'Share', ready: 'Ready', reading: 'Reading', sharing: 'Sharing', failed: 'Failed', size: 'Size' }
    const occ = {
      signal: new AbortController().signal,
      navigation: {
        getSnapshot: () => ({ address: 'dsh-resource://file/session/s1/notes/report.md', revision: 1 }),
        subscribe: () => () => {},
      },
    }
    const target = { navigationRevision: 1, occurrence: occ }
    const owner = {
      isConnected: true,
      getAttribute: () => 'report.md',
      getClientRects: () => [{ width: 140, height: 10 }],
      getBoundingClientRect: () => ({ left: 10, bottom: 50, width: 140 }),
      parentElement: null,
      focus: vi.fn(),
    } as unknown as Element
    interface FakeNode {
      tag: string
      textContent: string
      disabled?: boolean
      onclick?: () => void
      style: Record<string, string>
      setAttribute(name: string, value: string): void
      append(child: FakeNode): void
      focus(): void
    }
    const buttons: FakeNode[] = []
    let status: FakeNode | undefined
    const statusMarker = new WeakMap<FakeNode, string>()
    const createNode = (tag: string): FakeNode => {
      const node: FakeNode = {
        tag,
        textContent: '',
        style: {},
        setAttribute: (name: string, value: string) => { if (name === 'role') statusMarker.set(node, value) },
        append: child => {
          if (statusMarker.get(child) === 'status') status = child
          else buttons.push(child)
        },
        focus: vi.fn(),
      }
      return node
    }
    const choicesChildren = new WeakMap<FakeNode, FakeNode[]>()
    const createElement = (tag: string): FakeNode => {
      const node = createNode(tag)
      if (tag === 'dialog') {
        Object.assign(node, {
          getBoundingClientRect: () => ({ height: 110 }),
          showModal: vi.fn(),
          close: vi.fn(),
          remove: vi.fn(),
          append: (child: FakeNode) => {
            // The dialog receives the choices container; its children are the buttons and status.
            for (const entry of choicesChildren.get(child) ?? []) {
              if (statusMarker.get(entry) === 'status') status = entry
              else buttons.push(entry)
            }
          },
        })
      } else if (tag === 'div') {
        // The choices container tracks its children so the dialog can forward them.
        const children: FakeNode[] = []
        choicesChildren.set(node, children)
        node.append = child => { children.push(child); if (statusMarker.get(child) === 'status') status = child }
      }
      return node
    }
    const fetch = options.send ?? vi.fn()
    vi.stubGlobal('window', {
      isSecureContext: true,
      innerWidth: 360,
      innerHeight: 740,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      fetch,
    })
    vi.stubGlobal('document', {
      createElement,
      body: { append: vi.fn() },
    })
    vi.stubGlobal('getComputedStyle', () => ({ visibility: 'visible', getPropertyValue: () => '' }))
    vi.stubGlobal('MutationObserver', class { observe() {} disconnect() {} })
    vi.stubGlobal('HTMLDialogElement', Object.assign(function HTMLDialogElement() {}, { prototype: { showModal() {} } }))
    vi.stubGlobal('HTMLElement', class HTMLElement { focus() {} })
    vi.stubGlobal('navigator', { canShare: () => true, share: async () => {} })
    const services = {
      sidebarRight: {
        focusedTarget: () => target,
        isTargetCurrent: () => true,
        mounted: { getSnapshot: () => 's1', subscribe: () => () => {} },
      },
      remote: { workspaceFiles: { stat: options.stat } },
      typert: options.descriptor === undefined ? undefined : { remotes: { get: (endpoint: string) => endpoint === 'workspaceFiles/stat' ? options.descriptor : undefined } },
      workingDirectory: options.workingDirectory,
      connection: { state: { getSnapshot: () => 'connected', subscribe: () => () => {} } },
    }
    const sent: File[] = []
    const menu = viewerMenu(
      () => services as never,
      labels,
      { enabled: () => true, send: async file => { sent.push(file); return 'shared' } },
    )
    return { menu, owner, buttons, sent, status: () => status?.textContent }
  }

  function bytesResponse(absolutePath: string) {
    return vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body))
      const form = new FormData()
      form.set('bytes-0', new Blob([new Uint8Array([1, 2, 3])]))
      form.set('metadata', JSON.stringify({
        type: 'server-response', rpcId: request.rpcId,
        attachments: [{ part: 'bytes-0', codec: 'bytes', path: ['data'] }],
        result: { ok: true, value: { bytes: 3, absolutePath, version: 'v1', offset: 0, eof: true, data: null } },
      }))
      return new Response(form)
    })
  }

  it('uses the live directory for stat and readBytes when an old directory contains the same filename', async () => {
    const sessions = {
      binding: () => ({ session: { workingDirectory: () => '/work' } }),
      list: { getSnapshot: () => ({ byId: { s1: { cwd: '/old' } } }) },
    }
    const calls: unknown[][] = []
    const send = bytesResponse('/work/notes/report.md')
    const mounted = mountMenu({
      descriptor: { parameters: [{ wire: 'workspaceFileScopeId' }, { wire: 'location' }] },
      workingDirectory: id => sessionWorkingDirectory(sessions, id),
      send: send as unknown as typeof fetch,
      stat: async (session, target) => {
        calls.push([session, target])
        const absolutePath = typeof target === 'string' ? target : target.path
        return { ok: true, value: { bytes: 3, absolutePath, version: 'v1' } }
      },
    })
    vi.stubGlobal('crypto', { randomUUID: () => 'rpc-1' })
    expect(mounted.menu.open(mounted.owner, vi.fn())).toBe(true)
    mounted.buttons.find(button => button.textContent === 'Share')?.onclick?.()
    await vi.waitFor(() => expect(mounted.sent).toHaveLength(1))
    expect(calls).toEqual([['s1', { path: '/work/notes/report.md' }]])
    const request = JSON.parse(String((send.mock.calls[0] as unknown as [string, RequestInit])[1]?.body))
    expect(request.payload.args).toEqual({ workspaceFileScopeId: 's1', location: { path: '/work/notes/report.md' }, options: {} })
    mounted.menu.dispose()
  })

  it('sends the bare path when the descriptor names path', async () => {
    const calls: unknown[][] = []
    const send = bytesResponse('/work/notes/report.md')
    const mounted = mountMenu({
      descriptor: { parameters: [{ wire: 'workspaceFileScopeId' }, { wire: 'path' }] },
      workingDirectory: () => '/work',
      send: send as unknown as typeof fetch,
      stat: async (session, target) => {
        calls.push([session, target])
        return { ok: true, value: { bytes: 3, absolutePath: '/work/notes/report.md', version: 'v1' } }
      },
    })
    vi.stubGlobal('crypto', { randomUUID: () => 'rpc-1' })
    expect(mounted.menu.open(mounted.owner, vi.fn())).toBe(true)
    mounted.buttons.find(button => button.textContent === 'Share')?.onclick?.()
    await vi.waitFor(() => expect(mounted.sent).toHaveLength(1))
    expect(calls).toEqual([['s1', 'notes/report.md']])
    const request = JSON.parse(String((send.mock.calls[0] as unknown as [string, RequestInit])[1]?.body))
    expect(request.payload.args).toEqual({ workspaceFileScopeId: 's1', path: '/work/notes/report.md', options: {} })
    mounted.menu.dispose()
  })

  it('refuses to call stat when the endpoint descriptor names neither shape', async () => {
    const stat = vi.fn(async () => ({ ok: true, value: { bytes: 3, absolutePath: '/work/notes/report.md', version: 'v1' } }))
    const mounted = mountMenu({
      descriptor: { parameters: [{ wire: 'workspaceFileScopeId' }] },
      workingDirectory: () => '/work',
      stat,
    })
    vi.stubGlobal('crypto', { randomUUID: () => 'rpc-1' })
    expect(mounted.menu.open(mounted.owner, vi.fn())).toBe(true)
    mounted.buttons.find(button => button.textContent === 'Share')?.onclick?.()
    await vi.waitFor(() => expect(mounted.status()).toBe('Failed'))
    expect(stat).not.toHaveBeenCalled()
    mounted.menu.dispose()
  })
})
