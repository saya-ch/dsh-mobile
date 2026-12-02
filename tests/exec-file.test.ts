import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ stdout: 'hello\n' as unknown, stderr: '' as unknown, error: null as Error | null }))
vi.mock('node:child_process', () => ({
  // A desktop-style callback wrapper has no custom promisify metadata.
  execFile: (_file: string, _args: string[], _options: unknown, callback: (error: Error | null, stdout: unknown, stderr: unknown) => void) => {
    callback(state.error, state.stdout, state.stderr)
  },
}))
import { execFile } from 'node:child_process'
import { execFileText } from '../src/exec-file.js'

afterEach(() => { state.stdout = 'hello\n'; state.stderr = ''; state.error = null })

describe('desktop-compatible subprocess output', () => {
    it('decodes a console stream written in the system code page', async () => {
    // A Windows console tool writes the OEM code page. Asking Node to decode it as
    // UTF-8 replaced every byte with U+FFFD, so a Chinese cancellation arrived as
    // `???` and could not be told apart from a failure. The stub hands back the raw
    // bytes the way `encoding: 'buffer'` does.
    state.error = new Error('command failed')
    state.stdout = Buffer.from([])
    state.stderr = Buffer.from([
      0xB2, 0xD9, 0xD7, 0xF7, 0xD2, 0xD1, 0xB1, 0xBB, 0xD3, 0xC3, 0xBB, 0xA7, 0xC8, 0xA1, 0xCF, 0xFB,
    ])
    const error = await execFileText('tool', []).catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(Error)
    expect((error as { stderr?: string }).stderr).toBe('操作已被用户取消')
  })

  it('leaves a UTF-8 stream alone', async () => {
    state.error = new Error('command failed')
    state.stdout = Buffer.from([])
    state.stderr = Buffer.from('héllo 操作', 'utf8')
    const error = await execFileText('tool', []).catch((failure: unknown) => failure)
    expect((error as { stderr?: string }).stderr).toBe('héllo 操作')
  })

  it('reproduces the lost stdout property with generic promisify', async () => {
    const result = await promisify(execFile)('fixture', [], { encoding: 'utf8' })
    expect(result).toBe('hello\n')
    expect(result.stdout).toBeUndefined()
  })

  it('preserves both streams without relying on promisify metadata', async () => {
    state.stderr = 'warning\n'
    await expect(execFileText('fixture', [])).resolves.toEqual({ stdout: 'hello\n', stderr: 'warning\n' })
  })

  it('propagates command failures instead of accepting output', async () => {
    state.error = new Error('permission denied')
    await expect(execFileText('fixture', [])).rejects.toBe(state.error)
  })

  it('rejects missing output with an actionable error instead of a trim crash', async () => {
    state.stdout = undefined
    await expect(execFileText('fixture', [])).rejects.toThrow('subprocess returned invalid text output')
  })
})
