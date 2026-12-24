import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  exec: vi.fn(),
  access: vi.fn(),
  mkdtemp: vi.fn(),
  readFile: vi.fn(),
  rm: vi.fn(),
}))

vi.mock('../src/exec-file.js', () => ({ execFileText: mocks.exec }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    access: mocks.access,
    mkdtemp: mocks.mkdtemp,
    readFile: mocks.readFile,
    rm: mocks.rm,
  }
})

beforeEach(() => {
  vi.resetModules()
  vi.stubGlobal('process', { ...process, platform: 'win32', env: { SystemRoot: 'C:\\Windows' } })
  mocks.exec.mockReset().mockResolvedValue({ stdout: '', stderr: '' })
  mocks.access.mockReset().mockResolvedValue(undefined)
  mocks.mkdtemp.mockReset().mockResolvedValue('C:\\temp\\dsh-mobile-firewall-fixture')
  mocks.readFile.mockReset().mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }))
  mocks.rm.mockReset().mockResolvedValue(undefined)
})

afterEach(() => { vi.unstubAllGlobals() })

describe('elevated firewall PowerShell', () => {
  it('resolves SystemRoot from uppercase environment keys as seen in a worker thread', async () => {
    vi.stubGlobal('process', { ...process, platform: 'win32', env: { SYSTEMROOT: 'C:\\Windows' } })
    const { configureWindowsFirewall } = await import('../src/lan-setup.js')
    await configureWindowsFirewall(3443)

    const resolved = join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    expect(mocks.access).toHaveBeenCalledWith(resolved)
    expect(mocks.exec.mock.calls[0]?.[0]).toBe(resolved)
  })

  it('resolves PowerShell from WINDIR when SystemRoot is unset', async () => {
    vi.stubGlobal('process', { ...process, platform: 'win32', env: { WINDIR: 'C:\\Windows' } })
    const { windowsPowerShell } = await import('../src/lan-setup.js')

    const resolved = join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    await expect(windowsPowerShell()).resolves.toBe(resolved)
    expect(mocks.access).toHaveBeenCalledWith(resolved)
  })

  it('skips an empty SystemRoot and falls through to SYSTEMROOT', async () => {
    vi.stubGlobal('process', { ...process, platform: 'win32', env: { SystemRoot: '', SYSTEMROOT: 'C:\\Windows' } })
    const { windowsPowerShell } = await import('../src/lan-setup.js')

    const resolved = join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    await expect(windowsPowerShell()).resolves.toBe(resolved)
    expect(mocks.access).toHaveBeenCalledWith(resolved)
  })

  it('resolves PowerShell once and uses the absolute path for both the launcher and the elevated child', async () => {
    const { configureWindowsFirewall } = await import('../src/lan-setup.js')
    await configureWindowsFirewall(3443)

    const resolved = join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    expect(mocks.access).toHaveBeenCalledTimes(1)
    expect(mocks.access).toHaveBeenCalledWith(resolved)
    expect(mocks.exec).toHaveBeenCalledTimes(1)
    const call = mocks.exec.mock.calls[0]!
    const [file, args, options] = call as [string, string[], { windowsHide?: boolean }]
    expect(file).toBe(resolved)
    expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command'])
    const command = args[3] ?? ''
    expect(command).toContain(`Start-Process -FilePath '${resolved.replaceAll("'", "''")}' -Verb RunAs`)
    // The elevated child must not fall back to the bare name resolved through PATH.
    expect(command).not.toContain("-FilePath 'powershell.exe'")
    expect(options).toEqual({ windowsHide: true })
    expect(mocks.rm).toHaveBeenCalledWith('C:\\temp\\dsh-mobile-firewall-fixture', { recursive: true, force: true })
  })
})
