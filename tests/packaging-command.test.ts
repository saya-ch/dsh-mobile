import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const helperUrl = new URL('../scripts/packed-profile.mjs', import.meta.url)
const { runPackagingCommand }: {
  runPackagingCommand: (command: string, args: string[], cwd: string, overrides?: Record<string, string>, timeoutMs?: number) => Promise<string>
} = await import(helperUrl.href)
const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function failure(script: string, timeoutMs: number): Promise<Record<string, unknown>> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-mobile-packaging-command-'))
  roots.push(root)
  let message = ''
  try { await runPackagingCommand(process.execPath, ['-e', script], root, {}, timeoutMs) }
  catch (error) { message = String(error) }
  expect(message).toContain('Packaging command failed (')
  const encoded = /Packaging command failed \((\{[^\n]+\})\):/u.exec(message)?.[1]
  expect(encoded).toBeDefined()
  return JSON.parse(encoded!)
}

describe('packaging command failure evidence', () => {
  it('records output timing and a real nonzero exit separately', async () => {
    const result = await failure('console.log("finished output"); process.exitCode = 7', 10_000)
    expect(result).toMatchObject({ code: 7, signal: null, timedOut: false, timeoutMs: 10_000, exit: { code: 7, signal: null } })
    expect(result.firstOutputMs).toEqual(expect.any(Number))
    expect(result.lastOutputMs).toEqual(expect.any(Number))
    expect((result.exit as { elapsedMs: number }).elapsedMs).toBeLessThanOrEqual(result.elapsedMs as number)
  })

  it('does not mistake a completion message for process completion', async () => {
    const result = await failure('console.log("Done in 1ms"); setInterval(() => {}, 1000)', 3_000)
    expect(result).toMatchObject({ code: null, timedOut: true, timeoutMs: 3_000, exit: { code: null } })
    expect(result.signal).not.toBeNull()
    expect(result.lastOutputMs).toEqual(expect.any(Number))
    expect(result.elapsedMs as number).toBeGreaterThanOrEqual(3_000)
  })
})
