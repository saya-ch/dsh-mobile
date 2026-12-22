import { spawnSync } from 'node:child_process'
import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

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
  ) => { udid: string; evidenceArg: string; only: string | undefined; isCI: boolean; reuseCIBuild: boolean; selection?: string }
  runTrustTests: (argv: string[], env: NodeJS.ProcessEnv, options: {
    spawnSyncImpl: FakeSpawnSync
    startFixtureImpl: () => Promise<void>
    runImpl: (bin: string, argv: string[], name: string, timeout: number) => Promise<void>
  }) => Promise<number>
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
  classifyFailure: (testCaseNode: unknown) => string
  runBuildForTesting: (
    runImpl: (bin: string, argv: string[], name: string, maxMs: number) => Promise<void>,
    budget: BudgetTracker,
    destination: string,
    derived: string,
  ) => Promise<void>
  resolveCIProducts: (env: NodeJS.ProcessEnv) => string
  validateOriginalXctestrun: (
    products: string,
    options?: { budget?: BudgetTracker; isCI?: boolean; spawnSyncImpl?: FakeSpawnSync; now?: () => number },
  ) => string
  resolveTestProducts: (options: {
    reuseCIBuild: boolean
    env: NodeJS.ProcessEnv
    derived: string
    destination: string
    budget: BudgetTracker
    run: (bin: string, argv: string[], name: string, maxMs: number) => Promise<void>
    runBuildForTestingImpl?: typeof runner.runBuildForTesting
    spawnSyncImpl?: FakeSpawnSync
  }) => Promise<string>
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
    expect(calls[0]?.options.killSignal).toBe('SIGKILL')
    expect(calls[0]?.options.cwd).toBe('/tmp/scratch')
    expect(calls[0]?.options.encoding).toBe('utf8')
  })

  it.skipIf(process.platform === 'win32')('kills a direct child ignoring SIGTERM with SIGKILL on timeout', () => {
    expect(() => runner.checked(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); setTimeout(() => process.exit(42), 2000)'],
      { timeout: 250 },
    )).toThrow(/signal=SIGKILL code=ETIMEDOUT timeoutMs=250/)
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
      reuseCIBuild: false,
    })

    expect(runner.parseArgs(
      ['--owned-simulator', OWNED_UDID, '--evidence', '/tmp/ev', '--only', 'DSHMobilePreviewTests/GatewayTests/testFoo'],
      { DSH_PREVIEW_LOCAL_OWNED_SIMULATOR: OWNED_UDID },
    )).toEqual({
      udid: OWNED_UDID,
      evidenceArg: '/tmp/ev',
      only: 'DSHMobilePreviewTests/GatewayTests/testFoo',
      isCI: false,
      reuseCIBuild: false,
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
    )).toEqual({
      udid: OWNED_UDID,
      evidenceArg: '/tmp/ev',
      only: 'DSHMobilePreviewTests/GatewayTests/testFoo',
      isCI: true,
      reuseCIBuild: false,
    })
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

  it('keeps every budgeted runner step and unchanged timeouts wired in source', () => {
    const source = readFileSync(scriptPath, 'utf8')
    for (const step of ['build-for-testing', 'add-root-cert', 'openssl', 'python3', 'test-without-building', 'xcresulttool']) {
      expect(source).toContain(`budget.stepBudget('${step}')`)
    }
    expect(source).toContain("budget.stepBudget('simctl-list')")
    expect(source).toContain('timeoutMs + SIGKILL_GRACE_MS')
    expect(source).toContain('LEGACY_TAP_TIMEOUT_MS')
    expect(source).toContain('TLS_PROBE_TIMEOUT_MS')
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

describe('explicit --reuse-ci-build mode', () => {
  const reuseArgs = ['--owned-simulator', OWNED_UDID, '--evidence', 'ev', '--reuse-ci-build']
  const focused = 'DSHMobilePreviewTests/A/testFoo'
  const validCIEnv = { CI: 'true', RUNNER_TEMP: tmpdir() }

  function withProductTree<T>(check: (tree: { root: string; runnerTemp: string; products: string; env: NodeJS.ProcessEnv }) => T): T {
    const root = mkdtempSync(join(tmpdir(), 'ios-preview-ci-products-'))
    const runnerTemp = join(root, 'runner-temp')
    const products = join(runnerTemp, 'preview-derived', 'Build', 'Products')
    mkdirSync(products, { recursive: true })
    const cleanup = () => rmSync(root, { recursive: true, force: true })
    try {
      const result = check({ root, runnerTemp, products, env: { CI: 'true', RUNNER_TEMP: runnerTemp } })
      if (result instanceof Promise) return result.finally(cleanup) as T
      cleanup()
      return result
    } catch (error) {
      cleanup()
      throw error
    }
  }

  function writePlist(file: string, payload: unknown, binary = false) {
    const res = spawnSync('/usr/bin/python3', [
      '-c', 'import json, plistlib, sys; open(sys.argv[1], "wb").write(plistlib.dumps(json.loads(sys.argv[2]), fmt=plistlib.FMT_BINARY if sys.argv[3] == "1" else plistlib.FMT_XML))',
      file, JSON.stringify(payload), binary ? '1' : '0',
    ], { encoding: 'utf8' })
    expect(res.status).toBe(0)
  }

  const originalPlan = (env: Record<string, string> = { DSH_PREVIEW_STATE_DIR: 'TestHost' }) => ({
    TestConfigurations: [{ TestTargets: [{ BlueprintName: 'DSHMobilePreviewTests', EnvironmentVariables: env }] }],
  })

  it('parses --reuse-ci-build opt-in and rejects local, duplicate, --only, value, and bad RUNNER_TEMP inputs', () => {
    expect(runner.parseArgs(reuseArgs, validCIEnv).reuseCIBuild).toBe(true)
    expect(runner.parseArgs(['--owned-simulator', OWNED_UDID, '--evidence', 'ev'], validCIEnv).reuseCIBuild).toBe(false)
    expect(() => runner.parseArgs(reuseArgs, { DSH_PREVIEW_LOCAL_OWNED_SIMULATOR: OWNED_UDID })).toThrow()
    expect(() => runner.parseArgs(reuseArgs, { CI: 'false', DSH_PREVIEW_LOCAL_OWNED_SIMULATOR: OWNED_UDID, RUNNER_TEMP: tmpdir() })).toThrow(/CI=true/)
    for (const env of [{ CI: 'true' }, { CI: 'true', RUNNER_TEMP: '' }, { CI: 'true', RUNNER_TEMP: 'relative/path' }]) {
      expect(() => runner.parseArgs(reuseArgs, env)).toThrow(/RUNNER_TEMP/)
    }
    expect(() => runner.parseArgs([...reuseArgs, '--reuse-ci-build'], validCIEnv)).toThrow(/Duplicate --reuse-ci-build/)
    expect(() => runner.parseArgs(['--owned-simulator', OWNED_UDID, '--owned-simulator', OTHER_UDID, '--evidence', 'ev'], validCIEnv)).toThrow(/Duplicate --owned-simulator/)
    expect(() => runner.parseArgs(['--owned-simulator', OWNED_UDID, '--evidence', 'ev', '--evidence', 'ev2'], validCIEnv)).toThrow(/Duplicate --evidence/)
    expect(() => runner.parseArgs(['--owned-simulator', OWNED_UDID, '--evidence', 'ev', '--only', focused, '--only', 'DSHMobilePreviewTests/A/testBar'], validCIEnv)).toThrow(/Duplicate --only/)
    expect(() => runner.parseArgs(['--owned-simulator', OWNED_UDID, '--evidence', 'ev', '--only', focused, '--reuse-ci-build'], validCIEnv)).toThrow(/--reuse-ci-build.*--only/)
    for (const bad of [['--reuse-ci-build', '/tmp/prebuilt'], ['--reuse-ci-build=/tmp/prebuilt']]) {
      expect(() => runner.parseArgs(['--owned-simulator', OWNED_UDID, '--evidence', 'ev', ...bad], validCIEnv))
        .toThrow('Pass --owned-simulator UUID and --evidence NEW_DIR')
    }
  })

  it('never consumes a missing --only value by rearranging argv or from an adjacent flag', () => {
    const valueless = '--only requires a following non-empty XCTest identifier'
    const base = ['--owned-simulator', OWNED_UDID, '--evidence', 'ev']
    expect(() => runner.parseArgs(['--only', ...base, focused], { CI: 'true' })).toThrow(valueless)
    expect(() => runner.parseArgs(['--only', ...base, focused], { DSH_PREVIEW_LOCAL_OWNED_SIMULATOR: OWNED_UDID })).toThrow(valueless)
    expect(() => runner.parseArgs(['--only', '--reuse-ci-build', focused, ...base], validCIEnv)).toThrow(valueless)
    expect(() => runner.parseArgs([...base, '--only', '--reuse-ci-build'], validCIEnv)).toThrow(valueless)
    expect(() => runner.parseArgs([...base, '--reuse-ci-build', '--only'], validCIEnv)).toThrow(valueless)
    expect(() => runner.parseArgs(['--owned-simulator', '--reuse-ci-build', OWNED_UDID, '--evidence', 'ev'], validCIEnv))
      .toThrow('Pass --owned-simulator UUID and --evidence NEW_DIR')
  })

  it('accepts only closed controlled selections on an explicitly reused CI build', () => {
    for (const selection of ['full', 'focused', 'focused+files', 'focused+push', 'focused+enrollment+files+navigation+push']) {
      expect(runner.parseArgs([...reuseArgs, '--selection', selection], validCIEnv).selection).toBe(selection)
    }
    expect(runner.parseArgs(reuseArgs, validCIEnv).selection).toBeUndefined()
    for (const suffix of [
      [], [''], ['  '], ['--only', focused], ['full', '--only', focused], ['full', '--selection', 'focused'],
      ['skip'], ['pure'], [focused], ['focused+files+files'], ['full+navigation'], ['focused+navigation+files'],
    ]) {
      expect(() => runner.parseArgs([...reuseArgs, '--selection', ...suffix], validCIEnv)).toThrow()
    }
    const selected = ['--selection', 'focused']
    expect(() => runner.parseArgs([...reuseArgs.slice(0, -1), ...selected], validCIEnv)).toThrow()
    expect(() => runner.parseArgs([...reuseArgs, ...selected], {
      ...validCIEnv, CI: 'false', DSH_PREVIEW_LOCAL_OWNED_SIMULATOR: OWNED_UDID,
    })).toThrow()
  })

  it('returns exactly the validated original plan path to the workflow for hashing', () => {
    withProductTree(({ env, products }) => {
      const plan = join(products, 'original.xctestrun')
      writeFileSync(plan, 'placeholder')
      const spawnSyncImpl: FakeSpawnSync = (_bin, argv) => {
        expect(argv.at(-1)).toBe(plan)
        return okSpawn('')
      }
      expect(runner.validateOriginalXctestrun(runner.resolveCIProducts(env), { spawnSyncImpl })).toBe(plan)
    })
  })

  // Exercise argument, preflight, CA, invocation, result, report and cleanup together.
  // Stub system tools and network setup except for the opt-in Darwin plist check.
  // `failure` replaces the failed case's result fields so one fake bundle carries one failure shape.
  type FailureShape = { result?: string; children?: unknown[] }
  // A failed case whose message carries no XCTest marker: public category=unclassified, text kept private.
  const secretFailure: FailureShape = { children: [{ nodeType: 'Failure Message', name: '/Users/person/Test.swift:42: SECRET_ASSERTION' }] }
  async function exercise(
    selection: string | undefined,
    fault = '',
    { brokenSummary = false, verifyFixturePlan = false, failure = secretFailure }: { brokenSummary?: boolean; verifyFixturePlan?: boolean; failure?: FailureShape } = {},
  ) {
    return withProductTree(async ({ env, products, root }) => {
      const evidence = join(root, 'private-evidence')
      const summaryPath = join(root, 'job-summary')
      if (brokenSummary) mkdirSync(summaryPath)
      const args = ['--owned-simulator', OWNED_UDID, '--evidence', evidence]
      const diagnostic = fault.startsWith('diagnostic')
      const standalone = diagnostic || fault.startsWith('local')
      const olderRuntime = standalone || fault.startsWith('legacy')
      if (!standalone) args.push('--reuse-ci-build')
      if (selection !== undefined) args.push('--selection', selection)
      const tls = 'DSHMobilePreviewTests/GatewayWebNavigationTests/testTLSUsesPlatformTrust'
      if (diagnostic) args.push('--only', tls)
      const options = standalone ? { DSH_PREVIEW_LOCAL_OWNED_SIMULATOR: OWNED_UDID } : { ...env, GITHUB_STEP_SUMMARY: summaryPath }
      const inventory = await import(new URL('./preview-tests.mjs', scriptUrl).href) as { selectTests: (mode: string) => string[] }
      const ids = diagnostic ? [tls] : inventory.selectTests(selection ?? 'full')
      const device = {
        deviceId: fault === 'wrong-device' ? OTHER_UDID : OWNED_UDID, deviceName: 'SECRET_DEVICE', platform: 'iOS Simulator',
        osVersion: olderRuntime ? '26.5' : '27.2', modelName: 'iPhone 17',
      }
      const testPlanConfiguration = { configurationId: '1', configurationName: 'Test Scheme Action' }
      const counts = { passedTests: ids.length, failedTests: 0, skippedTests: 0, expectedFailures: 0 }
      const summary = {
        result: 'Passed', totalTestCount: ids.length, ...counts, testFailures: [],
        devicesAndConfigurations: [{ device, testPlanConfiguration, ...counts }],
      }
      const suites = new Map<string, object[]>()
      for (const id of ids) {
        const [, suite, method] = id.split('/') as [string, string, string]
        const failed = fault === 'xcodebuild' && id === tls
        const swap = fault === 'grant-swap' ? method === 'testGatewaySettingsAndForgetSucceedAfterPushGrant'
          : fault.endsWith('swap') && id === ids[0]
        const name = swap ? 'testUnselected()' : `${method}()`
        if (!suites.has(suite)) suites.set(suite, [])
        suites.get(suite)!.push({
          nodeType: 'Test Case', name, nodeIdentifier: `${suite}/${name}`,
          ...(failed ? { result: 'Failed', ...failure } : { result: 'Passed' }), durationInSeconds: 3.5,
          ...(fault === 'diagnostic-nested' ? { children: [{ nodeType: 'Test Case', result: 'Failed' }] } : {}),
        })
        if (failed) suites.get(suite)!.push({ nodeType: 'Test Case', nodeIdentifier: 'SECRET_IDENTIFIER', result: 'SECRET_RESULT' })
      }
      const tests = {
        devices: [device], testPlanConfigurations: [testPlanConfiguration],
        testNodes: [{ nodeType: 'Test Plan', name: 'DSHMobilePreview', result: 'Passed', children: [{
          nodeType: 'Unit test bundle', name: 'DSHMobilePreviewTests', result: 'Passed',
          children: Array.from(suites, ([name, children]) => ({ nodeType: 'Test Suite', name, result: 'Passed', children })),
        }] }],
      }
      const commands: string[][] = []
      const reads: string[] = []
      const buildProducts = standalone ? join(evidence, 'DerivedData', 'Build', 'Products') : products
      const inspectPlan = verifyFixturePlan && process.platform === 'darwin'
      const originalPath = join(buildProducts, 'original.xctestrun')
      const preparePlan = () => {
        if (!inspectPlan) {
          writeFileSync(originalPath, 'placeholder')
          return
        }
        writePlist(originalPath, originalPlan())
        return readFileSync(originalPath, 'utf8')
      }
      let original = standalone ? undefined : preparePlan()
      let consumedPlan: SpawnSyncReturns<string> | undefined
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const status = await runner.runTrustTests(args, options, {
          startFixtureImpl: async () => {
            if (fault === 'cleanup') mkdirSync(join(evidence, 'document-counts.json'))
          },
          spawnSyncImpl: (bin, argv, spawnOptions) => {
            if (bin === '/usr/bin/python3') return inspectPlan ? spawnSync(bin, argv, spawnOptions) : okSpawn('SECRET_PLIST')
            if (bin === 'idb') return okSpawn('--udid')
            if (argv[0] === 'simctl') return okSpawn(makeSimctlJson({
              [`com.apple.CoreSimulator.SimRuntime.iOS-${olderRuntime ? '26-5' : '27-2'}`]: [simDevice()],
            }))
            const kind = argv[3]!
            reads.push(kind)
            if (kind === 'summary' && fault === 'missing') return okSpawn('')
            return okSpawn(JSON.stringify(kind === 'tests' ? tests : summary))
          },
          runImpl: async (bin, argv, name) => {
            commands.push([bin, ...argv])
            if (name === 'build-for-testing') {
              mkdirSync(buildProducts, { recursive: true })
              original = preparePlan()
            }
            if (name === 'test-without-building' && inspectPlan) {
              const flag = argv.indexOf('-xctestrun')
              if (flag >= 0 && argv[flag + 1]) consumedPlan = spawnSync('/usr/bin/python3', [
                '-c', 'import json, plistlib, sys; print(json.dumps(plistlib.load(open(sys.argv[1], "rb"))))',
                argv[flag + 1]!,
              ], { encoding: 'utf8', timeout: 5_000 })
            }
            if (name === 'add-root-cert' && fault === 'CA') throw new Error('SECRET_KEYCHAIN')
            if (name === 'test-without-building' && fault === 'xcodebuild') {
              mkdirSync(join(evidence, 'tests.xcresult'))
              throw new Error('SECRET_LOG')
            }
          },
        })
        const files = readdirSync(evidence)
        expect(files).toContain('document-counts.json')
        expect(files.some(file => file.startsWith('secrets-'))).toBe(false)
        if (inspectPlan) {
          expect(consumedPlan?.status, 'mock xcodebuild must receive a readable fixture plist').toBe(0)
          const environment = JSON.parse(consumedPlan!.stdout).TestConfigurations[0].TestTargets[0].EnvironmentVariables
          expect(environment.DSH_PREVIEW_STATE_DIR).toBe('TestHost')
          expect(environment.DSH_PREVIEW_TRUST_REQUIRED).toBe('1')
          // Stubbed fixture startup has no listeners, so the real writer must store an empty map.
          expect(JSON.parse(environment.DSH_PREVIEW_FIXTURE_MAP)).toEqual({})
          expect(environment.DSH_PREVIEW_HOSTED_CI).toBe(standalone ? undefined : '1')
          if (olderRuntime) {
            expect(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(environment.DSH_PREVIEW_LEGACY_TAP_TOKEN), 'expected a legacy tap UUID').toBe(true)
          } else {
            expect(Object.hasOwn(environment, 'DSH_PREVIEW_LEGACY_TAP_TOKEN'), 'unexpected legacy tap token').toBe(false)
          }
          expect(readFileSync(originalPath, 'utf8')).toBe(original)
        }
        const report = selection && !brokenSummary ? readFileSync(summaryPath, 'utf8') : ''
        const stdout = log.mock.calls.join('\n')
        const warnings = warn.mock.calls.flat()
        if (selection) expect([report, stdout, ...warnings, ...error.mock.calls].join('\n')).not.toMatch(/SECRET_|\/Users\/|private-evidence|job-summary|EISDIR/)
        const diagnostics = fault === 'xcodebuild' ? readFileSync(join(evidence, 'failure-summary.txt'), 'utf8') : ''
        return { status, commands, reads, ids, report, diagnostics, buildProducts, evidence, stdout, warnings }
      } finally {
        warn.mockRestore()
        error.mockRestore()
        log.mockRestore()
      }
    })
  }

  it.each([
    ['full', 150], ['focused', 30], ['focused+files', 32], ['focused+push', 35],
    ['focused+enrollment+files+navigation+push', 41], [undefined, 150],
  ] as const)('runs one unsigned controlled lane for %s and verifies its result views', async (selection, count) => {
    const { status, commands, reads, ids, report, buildProducts, evidence } = await exercise(selection, '', { verifyFixturePlan: selection === 'focused' })
    expect(status).toBe(0)
    expect(ids).toHaveLength(count)
    expect(commands).toHaveLength(2)
    expect(commands[0]?.slice(0, 5)).toEqual(['/usr/bin/xcrun', 'simctl', 'keychain', OWNED_UDID, 'add-root-cert'])
    expect(commands[1]).toEqual([
      '/usr/bin/xcodebuild', 'test-without-building', '-xctestrun', join(buildProducts, 'fixture.xctestrun'),
      '-destination', `platform=iOS Simulator,id=${OWNED_UDID}`, '-parallel-testing-enabled', 'NO',
      '-resultBundlePath', join(evidence, 'tests.xcresult'), 'CODE_SIGNING_ALLOWED=NO',
      ...(selection?.startsWith('focused') ? ids.map(id => `-only-testing:${id}`) : []),
    ])
    expect(reads.sort()).toEqual(selection ? ['summary', 'tests'] : ['tests'])
    if (selection) {
      for (const id of ids) expect(report).toContain(id)
      expect(report).toContain(`${ids.length}/${ids.length}`)
      for (const phase of ['fixture', 'test', 'cleanup']) expect(report).toMatch(new RegExp(`${phase}.*\\d+ ms`))
    }
  })

  it.each(['full', 'focused+push'])('rejects %s evidence that replaces Forget after a push grant with another passing case', async selection => {
    const { status, report } = await exercise(selection, 'grant-swap')
    expect(status).toBe(1)
    expect(report).not.toContain('executed/selected')
  })

  it.each(['valid', 'swap', 'cleanup'])('keeps %s outcomes when the optional step summary is a directory', async fault => {
    const { status, stdout, warnings, reads, ids } = await exercise('focused', fault, { brokenSummary: true })
    expect(reads.sort()).toEqual(['summary', 'tests'])
    expect(status).toBe(fault === 'valid' ? 0 : 1)
    expect(stdout).toContain('fixture: passed')
    expect(stdout).toContain(fault === 'swap' ? 'test: failed' : 'test: passed')
    expect(stdout).toContain(fault === 'cleanup' ? 'cleanup: failed' : 'cleanup: passed')
    if (fault === 'swap') {
      expect(stdout).not.toContain('executed/selected')
    } else {
      for (const id of ids) expect(stdout).toContain(id)
    }
    expect(warnings).toEqual(['Controlled trust step summary unavailable'])
  })

  it('preserves older Simulator reuse without selection but still requires all full-suite identities', async () => {
    const legacy = await exercise(undefined, 'legacy')
    expect(legacy.status).toBe(0)
    expect(legacy.reads).toEqual(['tests'])
    expect((await exercise(undefined, 'legacy-swap')).status).toBe(1)
  })

  describe.each(['focused', 'full'])('explicit %s selection', selection => {
    it.each(['missing', 'swap', 'wrong-device', 'legacy'])('refuses success on invalid CI evidence: %s', async fault => {
      const { status, report, reads } = await exercise(selection, fault)
      expect(status).toBe(1)
      expect(reads.sort()).toEqual(['summary', 'tests'])
      expect(report).not.toContain('executed/selected')
      expect(report).toMatch(/test.*failed/)
    })
  })

  it('does not start tests or leak private details after CA installation fails', async () => {
    const { status, commands, reads, report } = await exercise('focused', 'CA')
    expect(status).toBe(1)
    expect(commands).toHaveLength(1)
    expect(commands[0]?.slice(0, 5)).toEqual(['/usr/bin/xcrun', 'simctl', 'keychain', OWNED_UDID, 'add-root-cert'])
    expect(reads).toEqual([])
    expect(report).toMatch(/fixture.*failed/)
    expect(report).toMatch(/cleanup.*\d+ ms/)
  })

  it('keeps the sanitized assertion private and reports the failed case on nonzero xcodebuild', async () => {
    const { status, diagnostics, report, reads } = await exercise('focused', 'xcodebuild')
    expect(status).toBe(1)
    expect(reads).toEqual(['tests'])
    expect(diagnostics).toContain('Test.swift:42: SECRET_ASSERTION')
    expect(diagnostics).not.toContain('/Users/person')
    expect(report).toMatch(/GatewayWebNavigationTests\/testTLSUsesPlatformTrust.*3.50s/)
    expect(report).not.toContain('30/30')
  })

  it.each([
    ['category=fixture-removal', { children: [{ nodeType: 'Failure Message', name: 'XCTAssertFalse failed - Confirmed Forget must remove the actual WebKit identifier /Users/runner/secrets' }] },
      'Confirmed Forget must remove the actual WebKit identifier'],
    ['category=timeout', { children: [{ nodeType: 'Failure Message', name: '/Users/runner/Fixture.swift:1621: Preview did not reach expected state within 30 seconds (SECRET_DETAIL)' }] },
      'Preview did not reach expected state within'],
    ['category=assertion', { children: [{ nodeType: 'Failure Message', name: 'XCTAssertEqual failed: ("SECRET_ACTUAL") is not equal to ("expected")' }] },
      'XCTAssertEqual failed'],
    ['category=unclassified', secretFailure, 'SECRET_ASSERTION'],
  ])('publishes only %s for a failed known case, exits nonzero and cleans up', async (want, failure, privateDetail) => {
    const { status, report, diagnostics, stdout, warnings } = await exercise('focused', 'xcodebuild', { failure })
    expect(status).toBe(1)
    expect(report).toContain(`Not passed: DSHMobilePreviewTests/GatewayWebNavigationTests/testTLSUsesPlatformTrust (3.50s) ${want}`)
    expect(report).toMatch(/Controlled trust test: failed \(\d+ ms\)/)
    expect(report).toMatch(/Controlled trust cleanup: passed \(\d+ ms\)/)
    expect(report).not.toContain('executed/selected')
    // The private summary keeps the detail; the public report carries only the fixed label.
    expect(diagnostics).toContain(privateDetail)
    for (const raw of ['WebKit identifier', 'Preview did not reach', 'XCTAssertEqual failed', 'SECRET_ASSERTION']) {
      expect(report).not.toContain(raw)
    }
    expect([report, stdout, ...warnings].join('\n')).not.toMatch(/SECRET_|\/Users\/|private-evidence|job-summary/)
  })

  it('checks complete identities on older local runtimes without requiring CI summary metadata', async () => {
    expect((await exercise(undefined, 'local', { verifyFixturePlan: true })).status).toBe(0)
    expect((await exercise(undefined, 'local-swap')).status).toBe(1)
    const diagnostic = await exercise(undefined, 'diagnostic')
    expect(diagnostic.status).toBe(0)
    expect(diagnostic.reads).toEqual(['tests'])
    expect(diagnostic.commands.at(-1)?.at(-1)).toBe('-only-testing:DSHMobilePreviewTests/GatewayWebNavigationTests/testTLSUsesPlatformTrust')
    expect((await exercise(undefined, 'diagnostic-nested')).status).toBe(1)
  })

  it('validates CI Build/Products and rejects missing, multiple, patched-name, non-file, or redirected inputs', () => {
    withProductTree(({ products, runnerTemp, env }) => {
      writeFileSync(join(products, 'DSHMobilePreview_iphonesimulator27.2-arm64.xctestrun'), 'placeholder')
      expect(runner.resolveCIProducts(env)).toBe(products)
      expect(() => runner.resolveCIProducts({ RUNNER_TEMP: runnerTemp })).toThrow(/CI=true/)
      expect(() => runner.resolveCIProducts({ CI: 'true', RUNNER_TEMP: 'relative/path' })).toThrow(/RUNNER_TEMP/)
    })
    const invalid: Array<(tree: { runnerTemp: string; products: string }) => void> = [
      () => {},
      ({ products }) => { writeFileSync(join(products, 'a.xctestrun'), 'a'); writeFileSync(join(products, 'b.xctestrun'), 'b') },
      ({ products }) => { writeFileSync(join(products, 'a.xctestrun'), 'a'); writeFileSync(join(products, 'fixture.xctestrun'), 'f') },
      ({ products }) => writeFileSync(join(products, 'fixture.xctestrun'), 'f'),
      ({ products }) => mkdirSync(join(products, 'a.xctestrun')),
      ({ runnerTemp }) => rmSync(join(runnerTemp, 'preview-derived'), { recursive: true, force: true }),
    ]
    for (const arrange of invalid) {
      withProductTree(tree => { arrange(tree); expect(() => runner.resolveCIProducts(tree.env)).toThrow() })
    }
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    withProductTree(tree => {
      writeFileSync(join(tree.products, 'original.xctestrun'), 'placeholder')
      const linkedProducts = join(tree.root, 'linked-products')
      mkdirSync(join(linkedProducts, 'preview-derived', 'Build'), { recursive: true })
      symlinkSync(tree.products, join(linkedProducts, 'preview-derived', 'Build', 'Products'), linkType)
      expect(() => runner.resolveCIProducts({ CI: 'true', RUNNER_TEMP: linkedProducts })).toThrow(/directory/)
      const linkedDerived = join(tree.root, 'linked-derived')
      mkdirSync(linkedDerived, { recursive: true })
      symlinkSync(join(tree.runnerTemp, 'preview-derived'), join(linkedDerived, 'preview-derived'), linkType)
      expect(() => runner.resolveCIProducts({ CI: 'true', RUNNER_TEMP: linkedDerived })).toThrow(/directory/)
    })
  })

  it.skipIf(process.platform === 'win32')('rejects a symlinked xctestrun file', () => {
    withProductTree(tree => {
      const outside = join(tree.root, 'outside.xctestrun')
      writeFileSync(outside, 'placeholder')
      symlinkSync(outside, join(tree.products, 'original.xctestrun'))
      expect(() => runner.resolveCIProducts(tree.env)).toThrow(/regular file/)
    })
  })

  it('builds once ordinarily, builds zero times on reuse, and fails invalid reuse before build or commands', async () => {
    let builds = 0
    let preflights = 0
    const commands: string[] = []
    const budget = runner.createBudget({ isCI: true })
    const run = async (...args: unknown[]) => { commands.push(args.join(' ')) }
    const buildImpl: typeof runner.runBuildForTesting = async (runImpl, _budget, destination, derived) => {
      builds += 1
      expect(runImpl).toBe(run)
      expect(destination).toBe('platform=iOS Simulator,id=TEST')
      expect(derived).toBe('/tmp/derived')
    }
    const okPreflight: FakeSpawnSync = (bin, argv, options) => {
      preflights += 1
      expect(bin).toBe('/usr/bin/python3')
      expect(argv[0]).toBe('-c')
      expect(options.timeout).toBe(120_000)
      return okSpawn('')
    }
    const failPreflight: FakeSpawnSync = () => ({ status: 1, signal: null, stdout: '', stderr: 'already patched' })

    await withProductTree(async ({ products, env }) => {
      await expect(runner.resolveTestProducts({
        reuseCIBuild: true, env, derived: '/tmp/derived', destination: 'x', budget, run, runBuildForTestingImpl: buildImpl, spawnSyncImpl: okPreflight,
      })).rejects.toThrow(/exactly one/)
      expect([builds, preflights, commands.length]).toEqual([0, 0, 0])

      writeFileSync(join(products, 'original.xctestrun'), 'placeholder')
      await expect(runner.resolveTestProducts({
        reuseCIBuild: true, env, derived: '/tmp/derived', destination: 'x', budget, run, runBuildForTestingImpl: buildImpl, spawnSyncImpl: failPreflight,
      })).rejects.toThrow(/already patched/)
      expect([builds, commands.length]).toEqual([0, 0])

      await expect(runner.resolveTestProducts({
        reuseCIBuild: true, env, derived: '/tmp/derived', destination: 'x', budget, run, runBuildForTestingImpl: buildImpl, spawnSyncImpl: okPreflight,
      })).resolves.toBe(products)
      expect([builds, preflights]).toEqual([0, 1])

      await expect(runner.resolveTestProducts({
        reuseCIBuild: false, env, derived: '/tmp/derived', destination: 'platform=iOS Simulator,id=TEST', budget, run, runBuildForTestingImpl: buildImpl, spawnSyncImpl: okPreflight,
      })).resolves.toBe(join('/tmp/derived', 'Build', 'Products'))
      expect([builds, preflights]).toEqual([1, 1])
    })
  })

  it.skipIf(process.platform !== 'darwin')('preflights XML and binary plists via python3 plistlib', () => {
    withProductTree(({ products }) => {
      const file = join(products, 'DSHMobilePreview_iphonesimulator27.2-arm64.xctestrun')
      writePlist(file, originalPlan(), false)
      expect(() => runner.validateOriginalXctestrun(products)).not.toThrow()
      writePlist(file, originalPlan(), true)
      expect(() => runner.validateOriginalXctestrun(products)).not.toThrow()
      for (const key of ['DSH_PREVIEW_TRUST_REQUIRED', 'DSH_PREVIEW_FIXTURE_MAP', 'DSH_PREVIEW_LEGACY_TAP_TOKEN', 'DSH_PREVIEW_HOSTED_CI']) {
        writePlist(file, originalPlan({ [key]: '1' }), true)
        expect(() => runner.validateOriginalXctestrun(products)).toThrow(key)
      }
      writePlist(file, { TestConfigurations: [{ TestTargets: [{ BlueprintName: 'OtherTests' }] }] }, false)
      expect(() => runner.validateOriginalXctestrun(products)).toThrow(/hosted test target/)
    })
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

  it('strips directory names with prose connectors via sourceLocation and metadata-free fallback while preserving prose comparators', () => {
    const payload = {
      testNodes: [
        {
          nodeType: 'Test Case',
          name: 'testConnectorDirs()',
          nodeIdentifier: 'GatewayEnrollmentTests/testConnectorDirs()',
          result: 'Failed',
          durationInSeconds: 2.0,
          children: [
            {
              nodeType: 'Failure Message',
              name:
                '/Users/runner/Build and Test/Fixture.swift:42 and ' +
                '/Users/runner/build and test/apps/ios/Fixture.swift:42: XCTAssertFalse failed',
            },
            {
              nodeType: 'Failure Message',
              name: '(/Users/runner/build and test (ci)/Fixture$&.swift:42) and C:\\Users\\build and test\\Other.swift:9',
              sourceLocation: {
                filePath: '/Users/runner/build and test (ci)/Fixture$&.swift',
                lineNumber: 42,
              },
            },
            {
              nodeType: 'Failure Message',
              name:
                'Expected /Users/runner/tmp/dir vs apps/ios/Fixture.swift; ' +
                'Compare /Users/runner/tmp/dir and Fixture.swift:42; ' +
                'Expected /Users/runner/tmp/dir and Apps/ios/Fixture.swift',
            },
          ],
        },
      ],
    }

    const report = runner.formatSanitizedFailureReport(payload)
    expect(report).toContain(
      ': Fixture.swift:42 and Fixture.swift:42: XCTAssertFalse failed | ' +
      '(Fixture$&.swift:42) and Other.swift:9 | ' +
      'Expected dir vs apps/ios/Fixture.swift; Compare dir and Fixture.swift:42; Expected dir and Apps/ios/Fixture.swift',
    )
    expect(report).not.toContain('Build and Test')
    expect(report).not.toContain('build and test')
    expect(report).not.toContain('/Users/runner')
  })
})

describe('classifyFailure()', () => {
  const message = (name: string) => ({ nodeType: 'Failure Message', name })
  const webKitIdentifier = 'Confirmed Forget must remove the actual WebKit identifier'

  it.each([
    // GatewayEnrollmentTests.swift: the XCTAssertFalse at :240 and the FixtureStoreRemovalTimeout thrown at :1562.
    ['fixture-removal', [
      { result: 'Failed', children: [message(`XCTAssertFalse failed - ${webKitIdentifier}`)] },
      { result: 'Failed', children: [message('threw error: Fixture store removal did not complete after 3 attempt(s) in 1.5s (preflight=0.1)')] },
    ]],
    // waitForPreview (GatewayEnrollmentTests.swift:1621), awaitRequests (GatewayRecoveryTests.swift:1021), then XCTest's own.
    ['timeout', [
      { result: 'Failed', children: [message('/Users/runner/Fixture.swift:1621: Preview did not reach expected state within 30 seconds (detail)')] },
      { result: 'Failed', children: [message('threw error: Timed out waiting for fixture requests at /__preview/no-receipt: expected at least 1, observed 0.')] },
      { result: 'Failed', children: [message('Asynchronous wait failed: Exceeded timeout of 8 seconds, with unfulfilled expectations: "page"')] },
      { result: 'Failed', children: [message('Asynchronous wait failed - Exceeded timeout of 8 seconds, with unfulfilled expectations: "page".')] },
      { result: 'Failed', children: [message('Fixture.swift:42: Asynchronous wait failed: Exceeded timeout of 8 seconds')] },
      { result: 'Failed', children: [message('Exceeded execution time allowance of 600.0 seconds')] },
      { result: 'Failed', children: [message('Test -[FooTests testBar] exceeded execution time allowance of 1 minute.')] },
      { result: 'Failed', children: [{ nodeType: 'Failure Message', details: 'Preview did not reach expected state within 1 seconds' }] },
      { result: 'Failed', children: [{ nodeType: 'Test Case Run', children: [{ nodeType: 'Test Step', children: [message('Exceeded execution time allowance of 2 seconds')] }] }] },
    ]],
    ['assertion', [
      { result: 'Failed', children: [message('XCTAssertEqual failed: ("a") is not equal to ("b")')] },
      { result: 'Failed', children: [message('XCTAssertTrue failed')] },
      { result: 'Failed', children: [message('XCTAssertEqual failed: ("unexpected") is not equal to ("Timed out waiting for fixture requests at /__preview/no-receipt")')] },
      { result: 'Failed', children: [message('XCTUnwrap failed: Missing required loopback HTTPS fixture map')] }, // unprovisioned is not removal
    ]],
    // Regression controls: only positive evidence classifies; everything else stays unclassified.
    ['unclassified', [
      { result: 'Failed', children: [message('SECRET_ARBITRARY_TEXT')] },
      { result: 'Skipped' }, // a skip is not a fixture removal
      { result: 'Failed', children: [message('threw error: cancelled')] }, // unrelated thrown error
      { result: 'Failed', children: [message('XCTAssertEqual')] }, // no "failed": not an assertion marker
      { result: 'Failed', children: [{ nodeType: 'Attachment', name: 'crash.log' }] },
      { result: 'Failed', children: [message('  ')] },
      { result: 'Failed', durationInSeconds: 1_500 }, // duration alone never times out
      {},
      undefined,
    ]],
  ] as const)('classifies known failure shapes as %s', (want, nodes) => {
    for (const node of nodes) expect(runner.classifyFailure(node), JSON.stringify(node)).toBe(want)
  })

  it.each([
    ['fixture-removal', { result: 'Failed', children: [message(`XCTAssertFalse failed - ${webKitIdentifier}`), message('Preview did not reach expected state within 30 seconds')] }],
    ['timeout', { result: 'Failed', children: [message('XCTAssertEqual failed: ("a") is not equal to ("b")'), message('Asynchronous wait failed: Exceeded timeout of 8 seconds')] }],
  ] as const)('keeps the priority fixture-removal > timeout > assertion when %s and a lower marker coexist', (want, node) => {
    expect(runner.classifyFailure(node)).toBe(want)
  })

  it('ignores a nested test case so an unselected case never classifies its parent', () => {
    const node = { result: 'Failed', children: [{ nodeType: 'Test Case', result: 'Failed', children: [message('Exceeded execution time allowance of 600.0 seconds')] }] }
    expect(runner.classifyFailure(node)).toBe('unclassified')
  })
})
