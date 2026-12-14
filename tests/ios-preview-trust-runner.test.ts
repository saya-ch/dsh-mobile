import { spawnSync } from 'node:child_process'
import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

interface FakeSpawnResult {
  status: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  error?: Error & { code?: string }
}

type FakeSpawnSync = (
  bin: string,
  argv: readonly string[],
  options: SpawnSyncOptionsWithStringEncoding,
) => FakeSpawnResult

interface BudgetTracker {
  isCI: boolean
  totalMs: number
  elapsedMs: () => number
  remainingMs: () => number
  stepBudget: (name: string) => number
}

const scriptUrl = new URL('../apps/ios/scripts/run-preview-trust-tests.mjs', import.meta.url)
const scriptPath = fileURLToPath(scriptUrl)

const runner = await import(scriptUrl.href) as {
  AGGREGATE_BUDGET_MS: Readonly<{ ci: number; local: number }>
  STEP_CAPS_MS: Readonly<Record<string, Readonly<{ ci: number; local: number }>>>
  LEGACY_TAP_TIMEOUT_MS: number
  TLS_PROBE_TIMEOUT_MS: number
  SIGKILL_GRACE_MS: number
  isCIEnv: (env?: NodeJS.ProcessEnv) => boolean
  stepCapMs: (name: string, isCI?: boolean) => number
  stepBudget: (name: string, isCI: boolean, remainingMs?: number) => number
  createBudget: (options?: { isCI?: boolean; now?: () => number; totalMs?: number }) => BudgetTracker
  parseArgs: (
    argv: readonly string[],
    env?: NodeJS.ProcessEnv,
  ) => { udid: string; evidenceArg: string; only: string | undefined; isCI: boolean }
  checked: (
    bin: string,
    argv: readonly string[],
    options?: {
      timeout?: number
      cwd?: string
      maxBuffer?: number
      spawnSyncImpl?: FakeSpawnSync
      now?: () => number
    },
  ) => string
  requireOwnedSimulator: (
    udid: string,
    options?: {
      budget?: BudgetTracker
      isCI?: boolean
      spawnSyncImpl?: FakeSpawnSync
      now?: () => number
    },
  ) => number
  isDirectEntrypoint: (argv1?: string, moduleUrl?: string) => boolean
  formatSanitizedFailureReport: (testResultsJson: unknown) => string
  runBuildForTesting: (
    runImpl: (bin: string, argv: string[], name: string, maxMs: number) => Promise<void>,
    budget: BudgetTracker,
    destination: string,
    derived: string,
  ) => Promise<void>
  writeAllSync: (
    fd: number,
    text: string,
    writeSyncImpl?: (fd: number, buf: Buffer, offset: number, length: number) => number,
  ) => void
}

const OWNED_UDID = '11111111-2222-3333-4444-555555555555'
const OTHER_UDID = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE'

function createFakeClock(initialMs = 1_000) {
  let current = initialMs
  return {
    now: () => current,
    advance: (deltaMs: number) => {
      current += deltaMs
      return current
    },
    set: (valueMs: number) => {
      current = valueMs
      return current
    },
  }
}

function makeSimctlJson(devicesByRuntime: Record<string, unknown>): string {
  return JSON.stringify({ devices: devicesByRuntime })
}

function simDevice(overrides: Record<string, unknown> = {}) {
  return {
    udid: OWNED_UDID,
    isAvailable: true,
    state: 'Booted',
    deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17',
    ...overrides,
  }
}

function okSpawn(stdout: string): FakeSpawnResult {
  return { status: 0, signal: null, stdout, stderr: '' }
}

describe('iOS preview trust runner budgets and caps', () => {
  it('defines exact CI and local step caps and aggregate budgets', () => {
    expect(runner.AGGREGATE_BUDGET_MS).toEqual({
      ci: 48 * 60_000,
      local: 25 * 60_000,
    })

    const expectedCaps: ReadonlyArray<readonly [string, number, number]> = [
      ['simctl-list', 300_000, 30_000],
      ['build-for-testing', 900_000, 300_000],
      ['add-root-cert', 300_000, 30_000],
      ['openssl', 120_000, 30_000],
      ['python3', 120_000, 30_000],
      ['test-without-building', 1_500_000, 900_000],
      ['xcresulttool', 300_000, 30_000],
    ]

    expect(Object.keys(runner.STEP_CAPS_MS).sort()).toEqual(expectedCaps.map(([name]) => name).sort())
    for (const [name, ciMs, localMs] of expectedCaps) {
      expect(runner.stepCapMs(name, true)).toBe(ciMs)
      expect(runner.stepCapMs(name, false)).toBe(localMs)
      expect(runner.stepBudget(name, true)).toBe(ciMs)
      expect(runner.stepBudget(name, false)).toBe(localMs)
    }

    expect(runner.LEGACY_TAP_TIMEOUT_MS).toBe(8_000)
    expect(runner.TLS_PROBE_TIMEOUT_MS).toBe(5_000)
    expect(runner.SIGKILL_GRACE_MS).toBe(5_000)
  })

  it('recognizes only CI=true as CI mode and rejects unknown or prototype step names', () => {
    expect(runner.isCIEnv({ CI: 'true' })).toBe(true)
    expect(runner.isCIEnv({ CI: 'false' })).toBe(false)
    expect(runner.isCIEnv({ CI: '1' })).toBe(false)
    expect(runner.isCIEnv({})).toBe(false)

    expect(() => runner.stepCapMs('nonexistent-step', true)).toThrow('Unknown preview trust runner step')
    expect(() => runner.stepCapMs('toString', true)).toThrow('Unknown preview trust runner step')
    expect(() => runner.stepBudget('nonexistent-step', false, 60_000)).toThrow('Unknown preview trust runner step')
    expect(() => runner.stepBudget('constructor', false, 60_000)).toThrow('Unknown preview trust runner step')
  })

  it('clips every step timeout to the remaining monotonic aggregate budget', () => {
    const clock = createFakeClock(5_000)
    const ciBudget = runner.createBudget({ isCI: true, now: clock.now })
    expect(ciBudget.totalMs).toBe(48 * 60_000)
    expect(ciBudget.remainingMs()).toBe(2_880_000)

    expect(ciBudget.stepBudget('simctl-list')).toBe(300_000)
    expect(ciBudget.stepBudget('build-for-testing')).toBe(900_000)
    expect(ciBudget.stepBudget('test-without-building')).toBe(1_500_000)

    // After 30 minutes (1_800_000 ms), 18 minutes (1_080_000 ms) remain.
    clock.advance(1_800_000)
    expect(ciBudget.remainingMs()).toBe(1_080_000)
    expect(ciBudget.stepBudget('test-without-building')).toBe(1_080_000)
    expect(ciBudget.stepBudget('build-for-testing')).toBe(900_000)
    expect(ciBudget.stepBudget('openssl')).toBe(120_000)

    // After 47 minutes (2_820_000 ms), only 60_000 ms remain: every step clips to 60_000 ms.
    clock.advance(1_020_000)
    expect(ciBudget.remainingMs()).toBe(60_000)
    for (const step of Object.keys(runner.STEP_CAPS_MS)) {
      expect(ciBudget.stepBudget(step)).toBe(60_000)
    }

    // Local mode clips to the 25-minute local aggregate budget.
    const localClock = createFakeClock(0)
    const localBudget = runner.createBudget({ isCI: false, now: localClock.now })
    expect(localBudget.totalMs).toBe(25 * 60_000)
    localClock.advance(1_490_000)
    expect(localBudget.stepBudget('build-for-testing')).toBe(10_000)
    expect(localBudget.stepBudget('python3')).toBe(10_000)
  })

  it('fails fast before spawning when the aggregate budget is exhausted', () => {
    expect(() => runner.stepBudget('simctl-list', true, 0)).toThrow(/budget exhausted before simctl-list/i)
    expect(() => runner.stepBudget('add-root-cert', true, -100)).toThrow(/budget exhausted before add-root-cert/i)
    expect(() => runner.stepBudget('xcresulttool', true, 0.4)).toThrow(/budget exhausted before xcresulttool/i)

    const clock = createFakeClock(100)
    const budget = runner.createBudget({ isCI: true, now: clock.now })
    clock.advance(48 * 60_000)
    expect(budget.remainingMs()).toBe(0)
    expect(() => budget.stepBudget('build-for-testing')).toThrow(/budget exhausted before build-for-testing/i)

    clock.advance(5_000)
    expect(budget.remainingMs()).toBe(-5_000)
    expect(() => budget.stepBudget('test-without-building')).toThrow(/budget exhausted before test-without-building/i)

    const nonFiniteClock = createFakeClock(100)
    const nonFiniteBudget = runner.createBudget({ isCI: true, now: nonFiniteClock.now })
    nonFiniteClock.set(Number.NaN)
    expect(() => nonFiniteBudget.stepBudget('simctl-list')).toThrow(/budget exhausted before simctl-list/i)
  })
})

describe('checked() command runner and diagnostics', () => {
  it('forwards timeout and options and returns stdout on success', () => {
    const clock = createFakeClock(1_000)
    const calls: Array<{ bin: string; argv: readonly string[]; options: SpawnSyncOptionsWithStringEncoding }> = []
    const spawnSyncImpl: FakeSpawnSync = (bin, argv, options) => {
      calls.push({ bin, argv, options })
      clock.advance(42)
      return okSpawn('ok-output')
    }

    const stdout = runner.checked('/usr/bin/openssl', ['req', '-new'], {
      cwd: '/tmp/scratch',
      timeout: 120_000,
      spawnSyncImpl,
      now: clock.now,
    })

    expect(stdout).toBe('ok-output')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.bin).toBe('/usr/bin/openssl')
    expect(calls[0]?.argv).toEqual(['req', '-new'])
    expect(calls[0]?.options.timeout).toBe(120_000)
    expect(calls[0]?.options.cwd).toBe('/tmp/scratch')
    expect(calls[0]?.options.encoding).toBe('utf8')
  })

  it('rejects non-positive timeouts before spawning', () => {
    let called = 0
    const spawnSyncImpl: FakeSpawnSync = () => {
      called += 1
      return okSpawn('')
    }

    for (const badTimeout of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => runner.checked('/usr/bin/xcrun', ['simctl'], { timeout: badTimeout, spawnSyncImpl }))
        .toThrow('Invalid command timeout')
    }
    expect(called).toBe(0)
  })

  it('throws with exit, signal, timeoutMs, and elapsedMs on non-zero exit', () => {
    const clock = createFakeClock(2_000)
    const spawnSyncImpl: FakeSpawnSync = () => {
      clock.advance(315)
      return { status: 2, signal: null, stdout: '', stderr: 'device not found' }
    }

    let caught: unknown
    try {
      runner.checked('/usr/bin/xcrun', ['simctl', 'list', 'secret-arg-should-not-appear'], {
        timeout: 30_000,
        spawnSyncImpl,
        now: clock.now,
      })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    const message = (caught as Error).message
    expect(message).toContain('/usr/bin/xcrun simctl: exit=2 signal=null timeoutMs=30000 elapsedMs=315')
    expect(message).toContain('device not found')
    expect(message).not.toContain('secret-arg-should-not-appear')
  })

  it('throws with diagnostics on signal termination', () => {
    const clock = createFakeClock(5_000)
    const spawnSyncImpl: FakeSpawnSync = () => {
      clock.advance(1_250)
      return { status: null, signal: 'SIGKILL', stdout: '', stderr: 'terminated' }
    }

    expect(() => runner.checked('/usr/bin/xcrun', ['xcresulttool', 'get'], {
      timeout: 300_000,
      spawnSyncImpl,
      now: clock.now,
    })).toThrow('/usr/bin/xcrun xcresulttool: exit=null signal=SIGKILL timeoutMs=300000 elapsedMs=1250\nterminated')
  })

  it('throws with ETIMEDOUT diagnostics including timeoutMs and elapsedMs', () => {
    const clock = createFakeClock(10_000)
    const spawnSyncImpl: FakeSpawnSync = () => {
      clock.advance(300_012)
      const err = Object.assign(new Error('spawnSync /usr/bin/xcrun ETIMEDOUT'), { code: 'ETIMEDOUT' })
      return { status: null, signal: 'SIGTERM', stdout: '', stderr: '', error: err }
    }

    let caught: unknown
    try {
      runner.checked('/usr/bin/xcrun', ['simctl', 'list', 'devices', '--json'], {
        timeout: 300_000,
        spawnSyncImpl,
        now: clock.now,
      })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    const message = (caught as Error).message
    expect(message).toContain('/usr/bin/xcrun simctl: exit=null signal=SIGTERM code=ETIMEDOUT timeoutMs=300000 elapsedMs=300012')
    expect(message).toContain('ETIMEDOUT')
  })
})

describe('requireOwnedSimulator() validation and budget enforcement', () => {
  it('accepts a single available booted iPhone on an iOS runtime and forwards the clipped timeout', () => {
    const clock = createFakeClock(0)
    const ciBudget = runner.createBudget({ isCI: true, now: clock.now })
    const seenTimeouts: number[] = []
    const spawnSyncImpl: FakeSpawnSync = (bin, argv, options) => {
      expect(bin).toBe('/usr/bin/xcrun')
      expect(argv).toEqual(['simctl', 'list', 'devices', '--json'])
      seenTimeouts.push(options.timeout ?? -1)
      return okSpawn(makeSimctlJson({
        'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [
          simDevice({ udid: OTHER_UDID }),
          simDevice({ udid: OWNED_UDID }),
        ],
        'com.apple.CoreSimulator.SimRuntime.tvOS-27-0': [
          simDevice({ udid: OTHER_UDID, deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.Apple-TV-4K-3rd-generation-4K' }),
        ],
      }))
    }

    expect(runner.requireOwnedSimulator(OWNED_UDID, { budget: ciBudget, spawnSyncImpl, now: clock.now })).toBe(27)
    expect(seenTimeouts).toEqual([300_000])

    // When aggregate budget is nearly spent, simctl-list clips below 300_000 ms.
    clock.advance(48 * 60_000 - 45_000)
    expect(runner.requireOwnedSimulator(OWNED_UDID, { budget: ciBudget, spawnSyncImpl, now: clock.now })).toBe(27)
    expect(seenTimeouts).toEqual([300_000, 45_000])

    // Local mode uses 30_000 ms and returns legacy iOS major versions accurately.
    const localSpawn: FakeSpawnSync = (_bin, _argv, options) => {
      seenTimeouts.push(options.timeout ?? -1)
      return okSpawn(makeSimctlJson({
        'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [simDevice()],
      }))
    }
    expect(runner.requireOwnedSimulator(OWNED_UDID, { isCI: false, spawnSyncImpl: localSpawn })).toBe(26)
    expect(seenTimeouts[2]).toBe(30_000)
  })

  it('fails fast before spawning simctl when aggregate budget is exhausted and never retries failures', () => {
    const clock = createFakeClock(0)
    const budget = runner.createBudget({ isCI: true, now: clock.now })
    clock.advance(48 * 60_000)

    let calls = 0
    const spawnSyncImpl: FakeSpawnSync = () => {
      calls += 1
      return okSpawn(makeSimctlJson({ 'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [simDevice()] }))
    }

    expect(() => runner.requireOwnedSimulator(OWNED_UDID, { budget, spawnSyncImpl, now: clock.now }))
      .toThrow(/budget exhausted before simctl-list/i)
    expect(calls).toBe(0)

    const freshBudget = runner.createBudget({ isCI: true, now: clock.now })
    const failingSpawn: FakeSpawnSync = () => {
      calls += 1
      const err = Object.assign(new Error('spawnSync /usr/bin/xcrun ETIMEDOUT'), { code: 'ETIMEDOUT' })
      return { status: null, signal: 'SIGTERM', stdout: '', stderr: '', error: err }
    }
    expect(() => runner.requireOwnedSimulator(OWNED_UDID, { budget: freshBudget, spawnSyncImpl: failingSpawn, now: clock.now }))
      .toThrow(/ETIMEDOUT/)
    expect(calls).toBe(1)
  })

  it.each([
    ['wrong UDID', makeSimctlJson({ 'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [simDevice({ udid: OTHER_UDID })] })],
    ['Shutdown state', makeSimctlJson({ 'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [simDevice({ state: 'Shutdown' })] })],
    ['isAvailable: false', makeSimctlJson({ 'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [simDevice({ isAvailable: false })] })],
    ['non-iPhone device type (iPad-)', makeSimctlJson({ 'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [simDevice({ deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPad-Pro-11-inch-M4' })] })],
    ['non-iOS runtime (tvOS-)', makeSimctlJson({ 'com.apple.CoreSimulator.SimRuntime.tvOS-27-0': [simDevice()] })],
    ['duplicate matches in one runtime', makeSimctlJson({ 'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [simDevice(), simDevice()] })],
    ['duplicate matches across runtimes', makeSimctlJson({
      'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [simDevice()],
      'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [simDevice()],
    })],
    ['malformed iOS runtime version', makeSimctlJson({ 'com.apple.CoreSimulator.SimRuntime.iOS-': [simDevice()] })],
    ['malformed JSON syntax', '{not valid json'],
    ['JSON null root', 'null'],
    ['JSON missing devices object', '{}'],
    ['JSON array devices field', JSON.stringify({ devices: [] })],
    ['JSON non-array runtime entries', JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-27-2': 'invalid' } })],
  ])('rejects %s', (_label, payload) => {
    const spawnSyncImpl: FakeSpawnSync = () => okSpawn(payload)
    expect(() => runner.requireOwnedSimulator(OWNED_UDID, { isCI: true, spawnSyncImpl })).toThrow()
  })
})

describe('parseArgs(), CLI entrypoint guard, and wiring invariants', () => {
  it('validates CLI arguments and local vs CI authorization', () => {
    expect(runner.parseArgs(['--owned-simulator', OWNED_UDID, '--evidence', '/tmp/ev'], { CI: 'true' })).toEqual({
      udid: OWNED_UDID,
      evidenceArg: '/tmp/ev',
      only: undefined,
      isCI: true,
    })

    expect(runner.parseArgs(
      ['--owned-simulator', OWNED_UDID, '--evidence', '/tmp/ev', '--only', 'DSHMobilePreviewTests/GatewayTests/testFoo'],
      { DSH_PREVIEW_LOCAL_OWNED_SIMULATOR: OWNED_UDID },
    )).toEqual({
      udid: OWNED_UDID,
      evidenceArg: '/tmp/ev',
      only: 'DSHMobilePreviewTests/GatewayTests/testFoo',
      isCI: false,
    })

    expect(() => runner.parseArgs([], { CI: 'true' })).toThrow('Pass --owned-simulator UUID and --evidence NEW_DIR')
    expect(() => runner.parseArgs(['--owned-simulator', 'bad-id', '--evidence', '/tmp/ev'], { CI: 'true' }))
      .toThrow('An exact Simulator UDID is required')
    expect(() => runner.parseArgs(['--owned-simulator', OWNED_UDID, '--evidence', '/tmp/ev'], {}))
      .toThrow('DSH_PREVIEW_LOCAL_OWNED_SIMULATOR')
    expect(() => runner.parseArgs(['--owned-simulator', OWNED_UDID, '--evidence', '/tmp/ev', '--only', 'Bad/Test'], { CI: 'true' }))
      .toThrow('Invalid focused test identifier')
  })

  it('rejects a valueless --only instead of silently running the full suite', () => {
    const base = ['--owned-simulator', OWNED_UDID, '--evidence', '/tmp/ev']
    const message = '--only requires a following non-empty XCTest identifier'

    // Trailing `--only` with no value.
    expect(() => runner.parseArgs([...base, '--only'], { CI: 'true' }))
      .toThrow(message)
    // `--only` followed by another flag: the flag is not a test identifier.
    expect(() => runner.parseArgs([...base, '--only', '--evidence', '/tmp/other'], { CI: 'true' }))
      .toThrow(message)
    // Empty value.
    expect(() => runner.parseArgs([...base, '--only', ''], { CI: 'true' })).toThrow(message)
    // Whitespace-only value.
    expect(() => runner.parseArgs([...base, '--only', '   '], { CI: 'true' })).toThrow(message)
    // An unknown flag after --only is not a test identifier either.
    expect(() => runner.parseArgs([...base, '--only', '--unknown'], { CI: 'true' })).toThrow(message)

    // Never a full-suite run: every valueless form throws, and none returns only === undefined.
    for (const valueless of [['--only'], ['--only', '--evidence', '/tmp/other'], ['--only', ''], ['--only', '  ']]) {
      let result: unknown
      try {
        result = runner.parseArgs([...base, ...valueless], { CI: 'true' })
      } catch {
        result = undefined
      }
      expect(result).toBeUndefined()
    }
  })

  it('still accepts a valid --only and leaves the other flags intact', () => {
    expect(runner.parseArgs(
      ['--only', 'DSHMobilePreviewTests/GatewayTests/testFoo', '--owned-simulator', OWNED_UDID, '--evidence', '/tmp/ev'],
      { CI: 'true' },
    )).toEqual({ udid: OWNED_UDID, evidenceArg: '/tmp/ev', only: 'DSHMobilePreviewTests/GatewayTests/testFoo', isCI: true })
  })

  it('detects direct script invocation including relative paths and ignores imports', () => {
    expect(runner.isDirectEntrypoint(undefined, scriptUrl.href)).toBe(false)
    expect(runner.isDirectEntrypoint('/nonexistent/path/run-preview-trust-tests.mjs', scriptUrl.href)).toBe(false)
    expect(runner.isDirectEntrypoint(fileURLToPath(import.meta.url), scriptUrl.href)).toBe(false)
    expect(runner.isDirectEntrypoint(scriptPath, scriptUrl.href)).toBe(true)
    expect(runner.isDirectEntrypoint('apps/ios/scripts/run-preview-trust-tests.mjs', scriptUrl.href)).toBe(true)
  })

  it.skipIf(process.platform === 'win32')('detects direct script invocation via symlink', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ios-preview-runner-test-'))
    try {
      const linkPath = join(dir, 'run-preview-trust-tests-link.mjs')
      symlinkSync(scriptPath, linkPath)
      expect(runner.isDirectEntrypoint(linkPath, scriptUrl.href)).toBe(true)

      const symlinkRun: SpawnSyncReturns<string> = spawnSync(process.execPath, [linkPath], {
        encoding: 'utf8',
        timeout: 10_000,
      })
      expect(symlinkRun.error).toBeUndefined()
      expect(symlinkRun.status).not.toBe(0)
      expect(symlinkRun.stderr).toContain('Pass --owned-simulator UUID and --evidence NEW_DIR')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fails cleanly with the argument assertion when executed directly without args', () => {
    const result = spawnSync(process.execPath, [scriptPath], {
      encoding: 'utf8',
      timeout: 10_000,
    })
    expect(result.error).toBeUndefined()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('Pass --owned-simulator UUID and --evidence NEW_DIR')
  })

  it('forwards remaining budget to runBuildForTesting and refuses to spawn when exhausted', async () => {
    let nowMs = 0
    const budget = runner.createBudget({
      isCI: false,
      totalMs: 60_000,
      now: () => nowMs,
    })
    nowMs = 15_000
    const calls: Array<{ bin: string; argv: string[]; name: string; maxMs: number }> = []
    await runner.runBuildForTesting(
      async (bin: string, argv: string[], name: string, maxMs: number) => {
        calls.push({ bin, argv, name, maxMs })
      },
      budget,
      'platform=iOS Simulator,id=TEST',
      '/tmp/derived',
    )
    expect(calls).toHaveLength(1)
    expect(calls[0]!.name).toBe('build-for-testing')
    expect(calls[0]!.maxMs).toBe(45_000)

    nowMs = 60_000
    const exhaustedCalls: unknown[] = []
    await expect(
      runner.runBuildForTesting(
        async (...args: unknown[]) => {
          exhaustedCalls.push(args)
        },
        budget,
        'platform=iOS Simulator,id=TEST',
        '/tmp/derived',
      ),
    ).rejects.toThrow(/budget exhausted/i)
    expect(exhaustedCalls).toHaveLength(0)
  })

  it('writeAllSync handles short writes and throws on non-positive write count', () => {
    const chunks: string[] = []
    let calls = 0
    runner.writeAllSync(1, 'hello!', (_fd: number, buf: Buffer, offset: number, length: number) => {
      calls += 1
      const step = Math.min(2, length)
      chunks.push(buf.subarray(offset, offset + step).toString('utf8'))
      return step
    })
    expect(chunks.join('')).toBe('hello!')
    expect(calls).toBe(3)

    expect(() => runner.writeAllSync(1, 'hello', () => 0)).toThrow(/Short write to log fd/)
  })

  it('keeps every budgeted runner step, unchanged timeouts, and full test count wired in source', () => {
    const source = readFileSync(scriptPath, 'utf8')
    for (const step of ['build-for-testing', 'add-root-cert', 'openssl', 'python3', 'test-without-building', 'xcresulttool']) {
      expect(source).toContain(`budget.stepBudget('${step}')`)
    }
    expect(source).toContain("budget.stepBudget('simctl-list')")
    expect(source).toContain('timeoutMs + SIGKILL_GRACE_MS')
    expect(source).toContain('LEGACY_TAP_TIMEOUT_MS')
    expect(source).toContain('TLS_PROBE_TIMEOUT_MS')
    expect(source).toContain('const EXPECTED_TOTAL = 92;')
  })

  it('wires DSH_PREVIEW_HOSTED_CI into fixture.xctestrun only when CI=true', () => {
    const source = readFileSync(scriptPath, 'utf8').replace(/\r\n/g, '\n')
    expect(source).toContain('source, out, endpoints, tap_token, hosted_ci = sys.argv[1:]')
    expect(source).toContain("assert 'DSH_PREVIEW_HOSTED_CI' not in env")
    expect(source).toContain("if hosted_ci:\n    env['DSH_PREVIEW_HOSTED_CI'] = '1'")
    expect(source).toContain("join(products, testRuns[0]), patched, JSON.stringify(origins), tapToken, isCI ? '1' : ''")
  })

  it('wires CI-only sanitized failure diagnostics behind isCI, no interruption, and resultBundle existence', () => {
    const source = readFileSync(scriptPath, 'utf8').replace(/\r\n/g, '\n')
    expect(source).toContain('if (isCI && !interrupted && existsSync(resultBundle))')
    expect(source).not.toContain('if (isCI && existsSync(resultBundle))')
    expect(source).toContain('console.error(formatSanitizedFailureReport(json))')
  })

  it('anchors the B5 locale audit at the repository root and not the process working directory', () => {
    const source = readFileSync(scriptPath, 'utf8').replace(/\r\n/g, '\n')
    expect(source).toContain("const sourceDir = join(repo, 'apps/ios/DSHMobilePreview');")
    expect(source).not.toContain("const sourceDir = 'apps/ios/DSHMobilePreview';")
  })
})

describe('formatSanitizedFailureReport()', () => {
  it('includes only allowlisted fields, caps slowest list at top 10, and excludes device/attachment/secret metadata', () => {
    const passingCases = Array.from({ length: 12 }, (_, index) => ({
      nodeType: 'Test Case',
      name: `testPassing${String(index + 1).padStart(2, '0')}()`,
      nodeIdentifier: `GatewaySuite/testPassing${String(index + 1).padStart(2, '0')}()`,
      nodeIdentifierURL: 'test://com.apple.xcode/DSHMobilePreview/SECRET_URL_TOKEN',
      result: 'Passed',
      durationInSeconds: index + 0.5,
      tags: ['SECRET_TAG_VALUE'],
      children: [
        { nodeType: 'Attachment', name: '/Users/runner/private/secrets/ca.key', details: 'PRIVATE_KEY_MATERIAL' },
        { nodeType: 'Runtime Warning', name: 'Runtime warning should not appear' },
      ],
    }))

    const payload = {
      devices: [
        {
          deviceId: 'DEADBEEF-1111-2222-3333-444444444444',
          deviceName: 'SECRET-SIMULATOR-NAME',
          architecture: 'arm64',
          modelName: 'iPhone 17',
          osVersion: '27.2',
        },
      ],
      testPlanConfigurations: [{ configurationId: '1', configurationName: 'SECRET_PLAN_CONFIG' }],
      testNodes: [
        {
          nodeType: 'Test Plan',
          name: 'DSHMobilePreview',
          children: [
            {
              nodeType: 'Test Suite',
              name: 'GatewaySuite',
              children: [
                ...passingCases,
                {
                  nodeType: 'Test Case',
                  name: 'testSlowFailure()',
                  nodeIdentifier: 'GatewayEnrollmentTests/testSlowFailure()',
                  result: 'Failed',
                  durationInSeconds: 30.256,
                  children: [
                    {
                      nodeType: 'Test Case Run',
                      name: 'Run 1',
                      children: [
                        {
                          nodeType: 'Failure Message',
                          name: '/Users/runner/work/dsh-mobile/dsh-mobile/apps/ios/DSHMobilePreviewTests/GatewayEnrollmentTests.swift:397: XCTAssertFalse failed - durableState=retiring remainingPresent=true',
                          sourceLocation: {
                            filePath: '/Users/runner/work/dsh-mobile/dsh-mobile/apps/ios/DSHMobilePreviewTests/GatewayEnrollmentTests.swift',
                            lineNumber: 397,
                          },
                        },
                        {
                          nodeType: 'Attachment',
                          name: 'RAW_ATTACHMENT_SECRET',
                          details: 'SHOULD_NEVER_APPEAR',
                        },
                      ],
                    },
                  ],
                },
                {
                  nodeType: 'Test Case',
                  name: 'testFailureWithoutMessage()',
                  nodeIdentifier: 'GatewayRecoveryTests/testFailureWithoutMessage()',
                  result: 'Failed',
                  durationInSeconds: 15.1,
                },
              ],
            },
          ],
        },
      ],
    }

    const report = runner.formatSanitizedFailureReport(payload)
    expect(report).not.toContain('\r')
    expect(report).toContain('Sanitized CI failure summary (2 failing / 14 total):')
    expect(report).toContain(
      '- GatewayEnrollmentTests/testSlowFailure() [Failed, 30.26s]: GatewayEnrollmentTests.swift:397: XCTAssertFalse failed - durableState=retiring remainingPresent=true',
    )
    expect(report).toContain(
      '- GatewayRecoveryTests/testFailureWithoutMessage() [Failed, 15.10s]: (no failure message)',
    )

    // Top 10 slowest list: exactly 10 ranked entries in descending order; slowest is 30.26s, 11th+ excluded.
    const slowestLines = report.split('\n').filter(line => /^\d+\. /.test(line))
    expect(slowestLines).toHaveLength(10)
    expect(slowestLines[0]).toBe('1. GatewayEnrollmentTests/testSlowFailure() (30.26s)')
    expect(slowestLines[1]).toBe('2. GatewayRecoveryTests/testFailureWithoutMessage() (15.10s)')
    expect(slowestLines[2]).toBe('3. GatewaySuite/testPassing12() (11.50s)')
    expect(slowestLines[9]).toBe('10. GatewaySuite/testPassing05() (4.50s)')
    expect(report).not.toContain('testPassing01()')
    expect(report).not.toContain('testPassing04()')

    // Zero leakage of local directory paths or non-allowlisted fields.
    for (const forbidden of [
      '/Users/runner',
      'dsh-mobile/apps/ios',
      'DEADBEEF-1111-2222-3333-444444444444',
      'SECRET-SIMULATOR-NAME',
      'SECRET_PLAN_CONFIG',
      'SECRET_URL_TOKEN',
      'SECRET_TAG_VALUE',
      'PRIVATE_KEY_MATERIAL',
      'RAW_ATTACHMENT_SECRET',
      'SHOULD_NEVER_APPEAR',
      'Runtime warning should not appear',
    ]) {
      expect(report).not.toContain(forbidden)
    }
  })

  it('strips POSIX, Windows, home-relative, and file:// path prefixes down to basename:line safely across CRLF', () => {
    const payload = {
      testNodes: [
        {
          nodeType: 'Test Case',
          name: 'testPathSanitization()',
          nodeIdentifier: 'GatewayFilePanelTests/testPathSanitization()',
          result: 'Failed',
          durationInSeconds: 8.5,
          children: [
            {
              nodeType: 'Failure Message',
              name:
                'Preview did not reach expected state within 30.0 seconds\r\n' +
                '(/Users/alice/workspace/dsh-mobile-ios/.agents/worktrees/pr2-fix/apps/ios/DSHMobilePreviewTests/GatewayFilePanelTests.swift:2133)\r\n' +
                'also C:\\Users\\runner\\work\\dsh-mobile\\apps\\ios\\GatewayRecoveryTests.swift:231 and ' +
                'D:/Build/Agent/GatewayEnrollmentTests.swift:395 and ' +
                'file:///private/var/folders/bb/tmp/Fixture.swift:42 and ' +
                '~/workspace/local/evidence/enrollment.json',
            },
            {
              nodeType: 'Failure Message',
              name: 'Cookie check at /__preview/cookie-echo via https://127.0.0.1:54321/__preview/file-panel failed',
              sourceLocation: {
                filePath: 'C:\\Users\\runner\\work\\repo\\apps\\ios\\GatewayEnrollmentTests.swift',
                lineNumber: 628,
              },
            },
          ],
        },
      ],
    }

    const report = runner.formatSanitizedFailureReport(payload)
    expect(report).not.toContain('\r')
    expect(report).toContain('(GatewayFilePanelTests.swift:2133)')
    expect(report).toContain('GatewayRecoveryTests.swift:231')
    expect(report).toContain('GatewayEnrollmentTests.swift:395')
    expect(report).toContain('Fixture.swift:42')
    expect(report).toContain('enrollment.json')
    expect(report).toContain('GatewayEnrollmentTests.swift:628: Cookie check at /__preview/cookie-echo via https://127.0.0.1:54321/__preview/file-panel failed')

    for (const leakedPrefix of [
      '/Users/alice',
      '.agents/worktrees',
      'C:\\Users\\runner',
      'D:/Build/Agent',
      '/private/var/folders',
      '~/workspace/local',
      'C:\\Users\\runner\\work',
    ]) {
      expect(report).not.toContain(leakedPrefix)
    }
  })

  it('handles empty or malformed xcresult payloads cleanly', () => {
    const emptyReport = runner.formatSanitizedFailureReport({})
    expect(emptyReport).toBe(
      'Sanitized CI failure summary (0 failing / 0 total):\n' +
      'Failing test cases:\n' +
      '- (none recorded)\n' +
      'Top 10 slowest test cases:\n' +
      '- (none recorded)',
    )
    expect(runner.formatSanitizedFailureReport(null)).toBe(emptyReport)
  })

  it('strips directory prefixes containing spaces on POSIX, home and Windows paths without corrupting drive prefixes or swallowing prose', () => {
    const payload = {
      testNodes: [
        {
          nodeType: 'Test Case',
          name: 'testSpacedPathSanitization()',
          nodeIdentifier: 'GatewayEnrollmentTests/testSpacedPathSanitization()',
          result: 'Failed',
          durationInSeconds: 3.25,
          children: [
            {
              nodeType: 'Failure Message',
              name:
                'failed at "/Users/runner/My Folder/Fixture.swift:42" and ' +
                "'C:\\Users\\My Folder\\Fixture.swift:42' plus " +
                'D:/Build Agent Team/GatewayEnrollmentTests.swift:395 and ' +
                'file:///private/var/folders/My Folder/Fixture.swift:7 and ' +
                '~/My Folder/Fixture With Spaces.swift:9; prose that follows must stay',
            },
            {
              nodeType: 'Failure Message',
              name: 'Cookie check at /__preview/cookie-echo via https://127.0.0.1:54321/__preview/file-panel failed',
            },
            {
              nodeType: 'Failure Message',
              name:
                'file:///C:/Users/My Folder/WinFile.swift:42 and ' +
                '"/Users/runner/My Folder/No Line.swift" and ' +
                '/Users/runner/My Folder/First.swift and ~/My Folder/enrollment.json',
            },
          ],
        },
        {
          nodeType: 'Test Case',
          name: 'testWindowsDriveAndProsePreservation()',
          nodeIdentifier: 'GatewayEnrollmentTests/testWindowsDriveAndProsePreservation()',
          result: 'Failed',
          durationInSeconds: 1.1,
          children: [
            {
              nodeType: 'Failure Message',
              name:
                'C:/Users/runner/Fixture.swift:42 and C:/Users/My Folder/NoLine.swift and ' +
                '/Users/runner//My Folder/DoubleSlash.swift:12',
            },
            {
              nodeType: 'Failure Message',
              name:
                'Path /Users/runner/work/a.swift failed during GatewayRecoveryTests/testHTTPFailure:42; ' +
                'Store /Users/runner/tmp/cache failed after 1/2 retries at 12:34',
            },
            {
              nodeType: 'Failure Message',
              name:
                'Expected /Users/runner/tmp/dir to match apps/ios/Fixture.swift; ' +
                'Expected /Users/runner/tmp/dir vs apps/ios/Fixture.swift; ' +
                'Compare /Users/runner/tmp/a to apps/ios/b.swift; ' +
                'Expected /Users/runner/tmp/dir vs Fixture.swift:42',
            },
          ],
        },
      ],
    }

    const report = runner.formatSanitizedFailureReport(payload)
    expect(report).not.toContain('\r')
    expect(report).toContain('"Fixture.swift:42"')
    expect(report).toContain("'Fixture.swift:42'")
    expect(report).toContain('GatewayEnrollmentTests.swift:395')
    expect(report).toContain('Fixture.swift:7')
    expect(report).toContain('Fixture With Spaces.swift:9; prose that follows must stay')
    expect(report).toContain(
      'failed at "Fixture.swift:42" and \'Fixture.swift:42\' plus GatewayEnrollmentTests.swift:395 and ' +
      'Fixture.swift:7 and Fixture With Spaces.swift:9; prose that follows must stay',
    )
    expect(report).toContain('| WinFile.swift:42 and "No Line.swift" and First.swift and enrollment.json')
    expect(report).toContain(
      ': Fixture.swift:42 and NoLine.swift and DoubleSlash.swift:12 | ' +
      'Path a.swift failed during GatewayRecoveryTests/testHTTPFailure:42; Store cache failed after 1/2 retries at 12:34 | ' +
      'Expected dir to match apps/ios/Fixture.swift; Expected dir vs apps/ios/Fixture.swift; Compare a to apps/ios/b.swift; Expected dir vs Fixture.swift:42',
    )
    // URLs and relative /__preview paths are legitimate and must survive untouched.
    expect(report).toContain('Cookie check at /__preview/cookie-echo via https://127.0.0.1:54321/__preview/file-panel failed')
    expect(report).not.toMatch(/\b[A-Za-z]:/)

    for (const leakedPrefix of [
      '/Users/runner',
      '/My Folder',
      'C:\\Users',
      'C:/Users',
      '\\My Folder',
      'D:/Build Agent Team',
      '/private/var/folders',
      '~/My Folder',
      'file:///',
    ]) {
      expect(report).not.toContain(leakedPrefix)
    }
  })

  it('caps combined nested and parent failure messages at 3 per test', () => {
    const failure = (index: number) => ({
      nodeType: 'Failure Message',
      name: `failure number ${index}`,
    })
    const payload = {
      testNodes: [
        {
          nodeType: 'Test Case',
          name: 'testCappedMessages()',
          nodeIdentifier: 'GatewayFilePanelTests/testCappedMessages()',
          result: 'Failed',
          durationInSeconds: 1.5,
          children: [
            {
              nodeType: 'Test Case Run',
              name: 'Run 1',
              children: [failure(1), { nodeType: 'Test Step', name: 'step', children: [failure(2)] }],
            },
            {
              nodeType: 'Test Case Run',
              name: 'Run 2',
              children: [failure(3), failure(4), failure(5)],
            },
            failure(6),
          ],
        },
      ],
    }

    const report = runner.formatSanitizedFailureReport(payload)
    expect(report).toContain(
      '- GatewayFilePanelTests/testCappedMessages() [Failed, 1.50s]: failure number 1 | failure number 2 | failure number 3',
    )
    for (const index of [4, 5, 6]) {
      expect(report).not.toContain(`failure number ${index}`)
    }
    expect(report.match(/failure number \d/g)).toHaveLength(3)
  })
})
