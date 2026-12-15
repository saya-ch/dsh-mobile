import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { load } from 'js-yaml'
import { describe, expect, it } from 'vitest'

const helperUrl = new URL('../scripts/negative-control.mjs', import.meta.url)
const helper: {
  recordSmokeFailure: (failures: Error[], error: unknown) => void
  completeSmoke: (failures: readonly Error[], marker?: string, observed?: boolean, emit?: (text: string) => void) => void
  verifyNegativeControlLog: (log: string, marker: string) => void
  createWebPushOwnershipReporter: (emit: (text: string) => void) => (updates: Record<string, unknown>, error?: unknown) => void
} = await import(helperUrl.href)
const marker = 'Owned negative control detected'
const ownerMarker = 'Push ownership negative control detected'
const ownerReceipt = `DSH_MOBILE_EXPECTED_FAILURE: ${ownerMarker}`

describe('negative smoke completion', () => {
  it('requires an observed failure and confirmed cleanup instead of a marker in an aggregate stack', () => {
    const receipt: string[] = []
    const original = new Error(marker + ': old early marker')
    expect(() => helper.completeSmoke([original], marker, true, text => receipt.push(text))).toThrow(marker)
    expect(receipt).toEqual(['DSH_MOBILE_EXPECTED_FAILURE: ' + marker])
    receipt.length = 0
    for (const error of [new Error('browser close failed'), new Error('temporary profile removal failed')]) {
      const failures: Error[] = []
      helper.recordSmokeFailure(failures, new AggregateError([original, new AggregateError([error])]))
      expect(failures).toHaveLength(2)
      expect(() => helper.completeSmoke(failures, marker, true, text => receipt.push(text))).toThrow('cleanup failed')
    }
    expect(() => helper.completeSmoke([original], marker, false, text => receipt.push(text))).toThrow()
    expect(() => helper.completeSmoke([], marker, true, text => receipt.push(text))).toThrow('did not observe')
    expect(receipt).toEqual([])
    expect(() => helper.verifyNegativeControlLog(String(new AggregateError([original, new Error('cleanup failed')])), marker)).toThrow('confirmed cleanup')
  })

  it('runs the CI log validator against real CLI failures with and without cleanup errors', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-mobile-negative-receipt-'))
    try {
      for (const mode of ['expected', 'cleanup-failed', 'unobserved']) {
        const source = `import { completeSmoke, recordSmokeFailure } from ${JSON.stringify(helperUrl.href)};
const failures = [];
recordSmokeFailure(failures, ${mode === 'cleanup-failed'
          ? `new AggregateError([new Error(${JSON.stringify(marker)}), new Error('owned cleanup failed')])`
          : `new Error(${JSON.stringify(marker)})`});
completeSmoke(failures, ${JSON.stringify(marker)}, ${mode !== 'unobserved'});`
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8', timeout: 10_000, windowsHide: true })
        if (result.error !== undefined) throw result.error
        expect(result.signal).toBeNull()
        expect(result.status).toBe(1)
        const log = join(root, mode + '.log')
        await writeFile(log, result.stdout + result.stderr)
        const checked = spawnSync(process.execPath, [fileURLToPath(helperUrl), log, marker], { encoding: 'utf8', timeout: 10_000, windowsHide: true })
        if (checked.error !== undefined) throw checked.error
        expect(checked.signal).toBeNull()
        expect(checked.status, mode).toBe(mode === 'expected' ? 0 : 1)
      }
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('reports only a bounded ownership-stage diagnosis across receipt and exit outcomes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-mobile-owner-receipt-'))
    const ready = 'DSH_MOBILE_OWNERSHIP_STAGE: receipt-ready none observed passed'
    const secret = 'https://example.test/?mobile-push=synthetic-private-reference Cookie: synthetic-private-cookie'
    const snapshots = [
      { name: 'missing', code: 1, text: `Error: ${secret}\n`, expected: 'phase=unreported error=none guard=not-observed cleanup=not-started exit=1 receipts=0' },
      { name: 'duplicate', code: 1, text: `${ready}\n${ownerReceipt}\n${ownerReceipt}\n`, expected: 'phase=receipt-ready error=none guard=observed cleanup=passed exit=1 receipts=2' },
      { name: 'early-exit', code: 1, text: `DSH_MOBILE_OWNERSHIP_STAGE: runtime-startup TimeoutError not-observed passed\nError: ${ownerReceipt}\n`, expected: 'phase=runtime-startup error=TimeoutError guard=not-observed cleanup=passed exit=1 receipts=0' },
      { name: 'early-receipt', code: 1, text: `DSH_MOBILE_OWNERSHIP_STAGE: post-ownership none observed in-progress\n${ownerReceipt}\n`, expected: 'phase=post-ownership error=none guard=observed cleanup=in-progress exit=1 receipts=1' },
      { name: 'out-of-order-receipt', code: 1, text: `${ownerReceipt}\n${ready}\n`, expected: 'phase=receipt-ready error=none guard=observed cleanup=passed exit=1 receipts=1' },
      { name: 'clean-denial', code: 1, text: `${ready}\r\n${ownerReceipt}\r\nError: ${secret}\n`, expected: 'phase=receipt-ready error=none guard=observed cleanup=passed exit=1 receipts=1' },
      { name: 'unexpected-success', code: 0, text: `${ready}\n${ownerReceipt}\n`, expected: 'phase=receipt-ready error=none guard=observed cleanup=passed exit=0 receipts=1' },
    ]
    try {
      const log = join(root, 'private.log')
      for (const { name, code, text, expected } of snapshots) {
        // Never replay even diagnostic-shaped records that contain unapproved fields.
        await writeFile(log, `${text}DSH_MOBILE_OWNERSHIP_STAGE: receipt-ready synthetic-private-class observed passed\n${secret.repeat(20)}\n`)
        const checked = spawnSync(process.execPath, [fileURLToPath(helperUrl), log, ownerMarker, '--web-push-ownership', String(code)],
          { encoding: 'utf8', timeout: 10_000, windowsHide: true })
        if (checked.error !== undefined) throw checked.error
        expect(checked.signal).toBeNull()
        expect(checked.stdout.trim(), name).toBe(`Web Push ownership negative: ${expected}`)
        expect(checked.stderr, name).not.toContain('synthetic-private')
        expect.soft(checked.status, name).toBe(name === 'clean-denial' ? 0 : 1)
      }
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('never emits unapproved error names or payload fields in an ownership stage record', () => {
    const output: string[] = []
    const emit = helper.createWebPushOwnershipReporter(text => output.push(text))
    emit({ phase: 'runtime-startup', cleanup: 'in-progress', guard: 'synthetic-private-device' },
      { name: `Error\n${ownerReceipt}`, message: 'synthetic-private-token', code: 'synthetic-private-code' })
    expect(output).toEqual(['DSH_MOBILE_OWNERSHIP_STAGE: runtime-startup OtherError not-observed in-progress'])
  })

  it('classifies a real smoke input failure without republishing its private path', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-mobile-owner-input-'))
    try {
      const privatePath = join(root, 'synthetic-private-runtime-path')
      const smoke = fileURLToPath(new URL('../scripts/smoke-mobile-push.mjs', import.meta.url))
      const result = spawnSync(process.execPath, [smoke, '--negative-control-owner'], {
        encoding: 'utf8', timeout: 10_000, windowsHide: true,
        env: { ...process.env, DSH_BOOT_SMOKE_BIN: privatePath, DSH_BOOT_SMOKE_MOBILE_TARBALL: privatePath },
      })
      if (result.error !== undefined) throw result.error
      expect(result.signal).toBeNull()
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('synthetic-private-runtime-path')
      const log = join(root, 'private.log')
      await writeFile(log, result.stdout + result.stderr)
      const checked = spawnSync(process.execPath, [fileURLToPath(helperUrl), log, ownerMarker, '--web-push-ownership', '1'],
        { encoding: 'utf8', timeout: 10_000, windowsHide: true })
      if (checked.error !== undefined) throw checked.error
      expect(checked.signal).toBeNull()
      expect(checked.stdout.trim()).toBe('Web Push ownership negative: phase=inputs error=Error guard=not-observed cleanup=not-started exit=1 receipts=0')
      expect(checked.stderr).not.toContain('synthetic-private-runtime-path')
      expect(checked.status).toBe(1)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('uses the bounded ownership receipt validator on both hosted lanes even on unexpected success', async () => {
    const ci = load(await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')) as {
      readonly jobs: Readonly<Record<string, { readonly steps: readonly { readonly name?: string; readonly run?: string }[] }>>
    }
    for (const job of ['mobile-client-boot', 'push-packed-rc3']) {
      const run = ci.jobs[job]!.steps.find(step => step.name === 'Reject a tap reference owned by another paired device')?.run
      expect(run).toContain('npm run smoke:web-push -- --negative-control-owner > "$log" 2>&1 || smoke_status=$?')
      expect(run).toContain('node scripts/negative-control.mjs "$log" "Push ownership negative control detected" --web-push-ownership "$smoke_status"')
      expect(run).not.toMatch(/\b(?:cat|tee)\b/u)
    }
  })

  it('wires all three legacy negative lanes to completion receipts', async () => {
    const boot = await readFile(new URL('../scripts/smoke-dsh-mobile-boot.mjs', import.meta.url), 'utf8')
    const scroll = await readFile(new URL('../scripts/smoke-conversation-scroll.mjs', import.meta.url), 'utf8')
    const ci = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
    expect(boot).toContain('completeSmoke(failures, marker,')
    expect(scroll).toContain('completeSmoke(failures, negativeControl ?')
    for (const log of ['compat-negative.log', 'scroll-negative.log', 'companion-negative.log']) {
      expect(ci).toContain(`node scripts/negative-control.mjs "$RUNNER_TEMP/${log}"`)
    }
  })
})
