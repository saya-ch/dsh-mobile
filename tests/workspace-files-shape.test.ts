import { describe, expect, it } from 'vitest'
import { statWorkspaceFile } from '../src/mobile-viewer-file-menu.js'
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
    expect(workspaceFileArgs('s1', '/a/b.txt', undefined, 'location'))
      .toEqual({ workspaceFileScopeId: 's1', location: { path: '/a/b.txt' }, options: {} })
    expect(workspaceFileArgs('s1', '/a/b.txt', 'h2', 'location'))
      .toEqual({ workspaceFileScopeId: 's1', location: { hostId: 'h2', path: '/a/b.txt' }, options: {} })
    expect(workspaceFileArgs('s1', '/a/b.txt', undefined, 'path'))
      .toEqual({ workspaceFileScopeId: 's1', path: '/a/b.txt', options: {} })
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

  it('refuses an unknown shape instead of guessing one', async () => {
    const stat = async () => { throw new Error('must not be called') }
    const result = await statWorkspaceFile(stat, 's1', '/a/b', undefined, new AbortController().signal, undefined)
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('workspace-file/shape-unknown')
  })
})
