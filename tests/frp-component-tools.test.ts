import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FrpComponentManager } from '../src/frp-component.js'

const tools = vi.hoisted(() => ({ execFile: vi.fn(), open: vi.fn() }))
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), execFile: tools.execFile,
}))
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(), open: tools.open,
}))

const roots: string[] = []
afterEach(async () => {
  tools.execFile.mockReset()
  tools.open.mockReset()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

// Exercise the manager's actual post-verification operations without fetching an executable
// or substituting a digest. Only the command and the four-byte read are scripted.
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-frp-tools-'))
  roots.push(root)
  const manager = new FrpComponentManager({ stateDirectory: root, platform: 'win32', arch: 'x64' })
  const archive = join(root, 'frp.zip')
  return {
    extract: () => manager['extractArtifact'](archive, root, 'frpc.exe'),
    inspect: () => manager['inspectExecutable'](join(root, 'frpc.exe')),
  }
}

type Callback = (error: Error | null, stdout: string) => void
function reply(error: Error | null, stdout = ''): void {
  tools.execFile.mockImplementationOnce((_file: string, _args: string[], _options: unknown, callback: Callback) => {
    callback(error, stdout)
  })
}

describe('FRP installer subprocess failures', () => {
  it.each([
    { stage: 'list', exit: 1, refused: false, code: 'frp_archive_unreadable' },
    { stage: 'list', exit: 2, refused: true, code: 'frp_archive_blocked' },
    { stage: 'extract', exit: 2, refused: false, code: 'frp_archive_extract_failed' },
    { stage: 'extract', exit: 1, refused: true, code: 'frp_archive_blocked' },
  ])('classifies tar $stage exit $exit as $code and omits raw command output', async ({ stage, exit, refused, code }) => {
    const { extract } = await fixture()
    if (stage === 'extract') reply(null, 'release/frpc.exe\n')
    reply(Object.assign(new Error('Command failed: tar.exe -tf private/frp.zip\nprivate output'), { code: exit }))
    const read = vi.fn(async () => {
      if (refused) throw Object.assign(new Error('read denied'), { code: 'UNKNOWN' })
      return { bytesRead: 4 }
    })
    const close = vi.fn(async () => undefined)
    tools.open.mockResolvedValueOnce({ read, close })
    await expect(extract()).rejects.toMatchObject({
      message: code, cause: { message: `${code} (tar ${stage}, ${exit})` },
    })
    expect(read).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
    expect(tools.execFile.mock.calls.at(-1)?.[1][0]).toBe(stage === 'extract' ? '-xf' : '-tf')
    expect(tools.execFile.mock.calls.at(-1)?.[2]).toMatchObject({ timeout: 120_000 })
  })

  it('distinguishes an unavailable tar from a rejected archive without probing a file', async () => {
    const { extract } = await fixture()
    tools.open.mockRejectedValueOnce(Object.assign(new Error('missing file'), { code: 'ENOENT' }))
    reply(Object.assign(new Error('spawn private/tar.exe ENOENT'), { code: 'ENOENT' }))
    await expect(extract()).rejects.toMatchObject({
      message: 'frp_archive_tool_failed', cause: { message: 'frp_archive_tool_failed (tar list, ENOENT)' },
    })
    expect(tools.open).not.toHaveBeenCalled()
  })

  it('identifies a synchronous frpc launch failure without exposing the command path', async () => {
    const { inspect } = await fixture()
    tools.execFile.mockImplementationOnce(() => { throw Object.assign(new Error('spawn UNKNOWN private/frpc.exe'), { code: 'UNKNOWN' }) })
    await expect(inspect()).rejects.toMatchObject({
      message: 'frp_component_launch_failed', cause: { message: 'frp_component_launch_failed (frpc version, UNKNOWN)' },
    })
    expect(tools.execFile.mock.calls[0]?.[1]).toEqual(['--version'])
    expect(tools.execFile.mock.calls[0]?.[2]).toMatchObject({ timeout: 5_000 })
  })

  it('bounds version inspection with the subprocess timeout and retains its safe failure', async () => {
    const { inspect } = await fixture()
    reply(Object.assign(new Error('private frpc command timed out'), { killed: true, signal: 'SIGTERM' }))
    await expect(inspect()).rejects.toMatchObject({ message: 'frp_component_verify_failed' })
    expect(tools.execFile.mock.calls[0]?.[2]).toMatchObject({ timeout: 5_000 })
  })

  it('distinguishes a rejected version command from a process that never launched', async () => {
    const { inspect } = await fixture()
    reply(Object.assign(new Error('Command failed: private/frpc.exe --version'), { code: 1 }))
    await expect(inspect()).rejects.toMatchObject({
      message: 'frp_component_verify_failed', cause: { message: 'frp_component_verify_failed (frpc version, 1)' },
    })
  })
})
