import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { load } from 'js-yaml'
import { afterEach, describe, expect, it } from 'vitest'

type Step = {
  id?: string
  uses?: string
  if?: string
  env?: Record<string, string>
  run?: string
  'timeout-minutes'?: number | string
  'continue-on-error'?: boolean
}

type Workflow = {
  env: Record<string, string>
  jobs: Record<string, { needs?: unknown; 'runs-on': string; 'timeout-minutes'?: number; steps: Step[] }>
}

const WORKFLOW_URL = new URL('../.github/workflows/ios-preview.yml', import.meta.url)
const PURE_UDID = '11111111-2222-3333-4444-555555555555'
const TRUST_UDID = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE'
const XCTESTRUN = 'DSHMobilePreview_iphonesimulator27.2-arm64.xctestrun'
const XCTESTRUN_BODY = '<?xml version="1.0"?><plist><dict/></plist>\n'

async function readUdid(outputPath: string): Promise<string> {
  const content = await readFile(outputPath, 'utf8').catch(() => '')
  return /^udid=(.+)$/m.exec(content)?.[1] ?? ''
}

async function loadWorkflow() {
  const workflow = load(await readFile(WORKFLOW_URL, 'utf8')) as Workflow
  const jobs = Object.values(workflow.jobs)
  expect(jobs).toHaveLength(1)
  const job = jobs[0]!
  const step = (id: string) => {
    const found = job.steps.find(candidate => candidate.id === id)
    expect(found, `missing step "${id}"`).toBeDefined()
    return found!
  }
  return { workflow, job, step }
}

describe('iOS preview workflow', () => {
  it('runs one xcode-27 job with serial build, pure gate, trust reuse and guarded cleanups', async () => {
    const { workflow, job, step } = await loadWorkflow()

    expect(job['runs-on']).toBe('xcode-27')
    expect(job.needs).toBeUndefined()
    expect(job['timeout-minutes']).toBe(120)
    expect(Number(workflow.env.PURE_EXPECTED_PASSED)).toBeGreaterThan(0)

    const expectedOrder = [
      'pure-clock', 'pure-simulator', 'boot-pure-simulator', 'build-for-testing', 'pure-lane', 'verify-pure-lane',
      'delete-pure-simulator', 'trust-simulator', 'boot-trust-simulator', 'trust-lane', 'delete-trust-simulator',
    ]
    const indices = expectedOrder.map(id => job.steps.findIndex(s => s.id === id))
    expect(indices[0]).toBeGreaterThanOrEqual(0)
    for (let i = 1; i < indices.length; i++) {
      expect(indices[i]!).toBeGreaterThan(indices[i - 1]!)
    }
    const checkout = job.steps.findIndex(s => s.uses?.startsWith('actions/checkout@'))
    expect(checkout).toBeGreaterThan(indices[0]!)

    for (const id of ['boot-pure-simulator', 'build-for-testing', 'pure-lane', 'delete-pure-simulator']) {
      expect(step(id).env?.SIM_UDID).toBe('${{ steps.pure-simulator.outputs.udid }}')
    }
    expect(step('trust-simulator').env?.PURE_SIM_UDID).toBe('${{ steps.pure-simulator.outputs.udid }}')
    for (const id of ['boot-trust-simulator', 'trust-lane', 'delete-trust-simulator']) {
      expect(step(id).env?.SIM_UDID).toBe('${{ steps.trust-simulator.outputs.udid }}')
    }

    expect(step('build-for-testing')['timeout-minutes']).toBe(15)
    expect(step('build-for-testing').env?.PURE_STARTED_AT).toBe('${{ steps.pure-clock.outputs.started_at }}')
    expect(step('pure-lane')['timeout-minutes']).toBe('${{ fromJSON(steps.build-for-testing.outputs.pure_timeout_minutes) }}')
    expect(step('build-for-testing').run).not.toContain('mkdir -p')
    expect(job.steps.filter(s => s.run?.includes('build-for-testing')).map(s => s.id))
      .toEqual(['build-for-testing'])
    for (const s of job.steps) {
      expect(s.uses ?? '').not.toMatch(/upload-artifact|download-artifact|cache/i)
      expect(s.run ?? '').not.toMatch(/CODE_SIGNING_ALLOWED=NO\s+test\b|-parallel-testing-enabled YES/)
    }

    expect(step('verify-pure-lane')['continue-on-error']).toBeUndefined()
    expect(step('delete-pure-simulator').if).toBe("always() && steps.pure-simulator.outputs.udid != ''")
    expect(step('trust-simulator').if).toBeUndefined()
    expect(step('trust-lane')['continue-on-error']).toBeUndefined()
    expect(step('trust-lane').env?.CI).toBe('true')
    expect(step('trust-lane').run).toContain('--reuse-ci-build')
    expect(step('trust-lane').run).not.toContain('--only')
    expect(step('delete-trust-simulator').if).toBe("always() && steps.trust-simulator.outputs.udid != ''")
  })
})

describe.skipIf(process.platform === 'win32')('iOS preview workflow step behavior', () => {
  const roots: string[] = []

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await rm(root, { recursive: true, force: true })
    }
  })

  function summaryJson(expected: number, overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
      result: 'Passed',
      totalTestCount: expected,
      passedTests: expected,
      failedTests: 0,
      skippedTests: 0,
      expectedFailures: 0,
      devicesAndConfigurations: [
        { device: { platform: 'iOS Simulator', osVersion: '27.2', osBuildNumber: '24A0', modelName: 'iPhone 17' } },
      ],
      ...overrides,
    })
  }

  async function makeEnv(workflowEnv: Record<string, string>) {
    const root = await mkdtemp(join(tmpdir(), 'ios-preview-wf-'))
    roots.push(root)
    const bin = join(root, 'bin')
    const temp = join(root, 'temp')
    const log = join(root, 'calls.log')
    await mkdir(bin)
    await mkdir(temp)
    await writeFile(log, '')

    const stub = async (name: string, body: string) => {
      const record = [
        '{',
        `  printf '%s\\037%s' ${name} "\${CI:-}"`,
        '  for a in "$@"; do printf \'\\037%s\' "$a"; done',
        '  printf \'\\036\'',
        '} >> "$STUB_LOG"',
      ].join('\n')
      const path = join(bin, name)
      await writeFile(path, `#!/bin/sh\nset -eu\n${record}\n${body}\n`)
      await chmod(path, 0o755)
    }

    const okSummary = summaryJson(Number(workflowEnv.PURE_EXPECTED_PASSED))
    await stub('xcrun', `case "$1 $2 \${3:-}" in
      "simctl list runtimes") printf '%s\\n' "$SIM_RUNTIME";;
      "simctl list devicetypes") printf '%s\\n' "$SIM_DEVICE_TYPE";;
      "simctl create "*)
        [ "\${FAIL_CREATE:-}" != 1 ] || exit 1
        if [ -n "\${FORCE_UDID:-}" ]; then printf '%s\\n' "$FORCE_UDID"
        elif [ "$3" = dsh-preview-trust-ci ]; then printf '%s\\n' '${TRUST_UDID}'
        else printf '%s\\n' '${PURE_UDID}'; fi;;
      "simctl bootstatus "*) [ "\${FAIL_BOOT:-}" != 1 ] || exit 1;;
      "simctl shutdown "*|"simctl delete "*) ;;
      "xcresulttool get test-results")
        if [ -n "\${SUMMARY_JSON:-}" ]; then printf '%s\\n' "$SUMMARY_JSON"
        else printf '%s\\n' '${okSummary}'; fi;;
      *) exit 99;;
    esac`)

    await stub('xcodebuild', `if [ "$1" = build-for-testing ]; then
      [ -z "\${TEST_RUNNER_DSH_PREVIEW_HOSTED_CI:-}" ] || exit 97
      mkdir -p "$RUNNER_TEMP/preview-derived/Build/Products"
      printf '%s\\n' '${XCTESTRUN_BODY.trimEnd()}' > "$RUNNER_TEMP/preview-derived/Build/Products/${XCTESTRUN}"
    elif [ "$1" = test-without-building ]; then
      [ "\${TEST_RUNNER_DSH_PREVIEW_HOSTED_CI:-}" = 1 ] || exit 96
      [ -z "\${TEST_RUNNER_DSH_PREVIEW_TRUST_REQUIRED:-}\${TEST_RUNNER_DSH_PREVIEW_FIXTURE_MAP:-}" ] || exit 95
      mkdir -p "$RUNNER_TEMP/pure-lane.xcresult"
    else
      exit 98
    fi`)

    await stub('node', '[ "${FAIL_NODE:-}" != 1 ] || exit 1')
    await stub('date', '[ "$*" = "+%s" ]; printf \'%s\\n\' "$STUB_NOW"')

    const run = (script: string, extra: Record<string, string> = {}) => {
      const env = { PATH: `${bin}:/usr/bin:/bin`, RUNNER_TEMP: temp, STUB_LOG: log, ...workflowEnv, ...extra }
      const res = spawnSync('/bin/bash', ['--noprofile', '--norc', '-c', script], {
        cwd: root,
        env,
        encoding: 'utf8',
        timeout: 10_000,
      })
      if (res.error) throw res.error
      expect(res.signal).toBeNull()
      return res
    }

    const calls = async () => {
      const raw = await readFile(log, 'utf8')
      return raw.split('\x1e').filter(Boolean).map(record => {
        const [tool = '', ci = '', ...argv] = record.split('\x1f')
        return { tool, ci, argv }
      })
    }

    return { root, temp, run, calls }
  }

  it.each([
    { scenario: 'after an early build', now: '1800000121', minutes: 57 },
    { scenario: 'after slow setup and build', now: '1800000977', minutes: 43 },
    { scenario: 'with exactly one minute left', now: '1800003540', minutes: 1 },
    { scenario: 'with less than one minute left', now: '1800003541', minutes: null },
    { scenario: 'after the pure budget expires', now: '1800003601', minutes: null },
  ])('bounds the pure test step $scenario', async ({ now, minutes }) => {
    const { workflow, step } = await loadWorkflow()
    const h = await makeEnv(workflow.env)
    const out = join(h.root, 'build.out')
    await writeFile(out, '')
    const build = h.run(step('build-for-testing').run!, {
      SIM_UDID: PURE_UDID, PURE_STARTED_AT: '1800000000', STUB_NOW: now, GITHUB_OUTPUT: out,
    })

    if (minutes === null) {
      expect(build.status).toBe(1)
      expect(build.stdout).toContain('::error::Pure lane has no full minute left')
      expect(await readFile(out, 'utf8')).toBe('')
    } else {
      expect(build.status).toBe(0)
      expect(await readFile(out, 'utf8')).toBe(`pure_timeout_minutes=${minutes}\n`)
    }
  })

  it('builds once, keeps original xctestrun for pure exclusions, and reuses build on a distinct trust UDID', async () => {
    const { workflow, step } = await loadWorkflow()
    const h = await makeEnv(workflow.env)
    const clockOut = join(h.root, 'clock.out')
    const buildOut = join(h.root, 'build.out')
    const pureOut = join(h.root, 'pure.out')
    const trustOut = join(h.root, 'trust.out')

    const start = '1800000000'
    expect(h.run(step('pure-clock').run!, { STUB_NOW: start, GITHUB_OUTPUT: clockOut }).status).toBe(0)
    expect(await readFile(clockOut, 'utf8')).toBe(`started_at=${start}\n`)
    expect(h.run(step('pure-simulator').run!, { GITHUB_OUTPUT: pureOut }).status).toBe(0)
    const pureUdid = await readUdid(pureOut)
    expect(h.run(step('boot-pure-simulator').run!, { SIM_UDID: pureUdid }).status).toBe(0)
    expect(h.run(step('build-for-testing').run!, {
      SIM_UDID: pureUdid, PURE_STARTED_AT: start, STUB_NOW: '1800000060', GITHUB_OUTPUT: buildOut,
    }).status).toBe(0)
    for (const id of ['pure-lane', 'verify-pure-lane', 'delete-pure-simulator']) {
      expect(h.run(step(id).run!, { SIM_UDID: pureUdid }).status).toBe(0)
    }

    const xctestrun = join(h.temp, 'preview-derived', 'Build', 'Products', XCTESTRUN)
    expect(await readFile(xctestrun, 'utf8')).toBe(XCTESTRUN_BODY)

    expect(h.run(step('trust-simulator').run!, { GITHUB_OUTPUT: trustOut, PURE_SIM_UDID: pureUdid }).status).toBe(0)
    const trustUdid = await readUdid(trustOut)
    expect(trustUdid).not.toBe(pureUdid)
    for (const id of ['boot-trust-simulator', 'trust-lane', 'delete-trust-simulator']) {
      expect(h.run(step(id).run!, { CI: 'true', SIM_UDID: trustUdid }).status).toBe(0)
    }

    const log = await h.calls()
    expect(log.filter(c => c.tool === 'xcodebuild' && c.argv[0] === 'build-for-testing')).toHaveLength(1)

    const declaredSkips = step('pure-lane').run!.match(/-skip-testing:\S+/g) ?? []
    expect(declaredSkips.length).toBeGreaterThan(0)
    const pureCall = log.find(c => c.tool === 'xcodebuild' && c.argv[0] === 'test-without-building')!
    expect(pureCall.argv).toEqual(expect.arrayContaining(['-xctestrun', xctestrun, ...declaredSkips]))

    expect(log.find(c => c.tool === 'node')).toEqual({
      tool: 'node',
      ci: 'true',
      argv: [
        'apps/ios/scripts/run-preview-trust-tests.mjs',
        '--owned-simulator', trustUdid,
        '--evidence', join(h.temp, 'preview-trust-evidence'),
        '--reuse-ci-build',
      ],
    })
  })

  it('fails closed on pre-existing build path, invalid products, pure count/skip mismatches and trust exit', async () => {
    const { workflow, step } = await loadWorkflow()
    const expected = Number(workflow.env.PURE_EXPECTED_PASSED)

    const hPre = await makeEnv(workflow.env)
    await mkdir(join(hPre.temp, 'preview-derived'))
    const preBuild = hPre.run(step('build-for-testing').run!, {
      SIM_UDID: PURE_UDID,
      PURE_STARTED_AT: '1800000000',
      STUB_NOW: '1800000060',
      GITHUB_OUTPUT: join(hPre.root, 'build.out'),
    })
    expect(preBuild.status).not.toBe(0)
    expect(preBuild.stderr).toContain('preview-derived')
    expect((await hPre.calls()).filter(c => c.tool === 'xcodebuild')).toHaveLength(0)

    const invalidProductSetups = [
      async (p: string) => {
        await mkdir(p, { recursive: true })
      },
      async (p: string) => {
        await mkdir(p, { recursive: true })
        await writeFile(join(p, 'a.xctestrun'), '')
        await writeFile(join(p, 'b.xctestrun'), '')
      },
      async (p: string, r: string) => {
        await mkdir(p, { recursive: true })
        await writeFile(join(r, 'x.xctestrun'), '')
        await symlink(join(r, 'x.xctestrun'), join(p, XCTESTRUN))
      },
      async (p: string, r: string) => {
        await mkdir(join(r, 'ext'))
        await writeFile(join(r, 'ext', XCTESTRUN), '')
        await mkdir(join(p, '..'), { recursive: true })
        await symlink(join(r, 'ext'), p)
      },
      async (p: string) => {
        await mkdir(p, { recursive: true })
        await writeFile(join(p, 'fixture.xctestrun'), '')
      },
    ]

    for (const setup of invalidProductSetups) {
      const h = await makeEnv(workflow.env)
      await setup(join(h.temp, 'preview-derived', 'Build', 'Products'), h.root)
      expect(h.run(step('pure-lane').run!, { SIM_UDID: PURE_UDID }).status).not.toBe(0)
      expect((await h.calls()).filter(c => c.tool === 'xcodebuild')).toHaveLength(0)
    }

    const hCheck = await makeEnv(workflow.env)
    const badSummaries: [Record<string, unknown>, string][] = [
      [{ skippedTests: 1 }, '1 skipped'],
      [{ failedTests: 1 }, '1 failed'],
      [{ expectedFailures: 1 }, '1 expected failures'],
      [{ result: 'Failed' }, 'result is Failed'],
      [{ totalTestCount: expected + 1 }, `expected ${expected} passed tests, got ${expected} of ${expected + 1} executed`],
      [{ passedTests: expected - 1 }, `expected ${expected} passed tests, got ${expected - 1} of ${expected} executed`],
      [{ devicesAndConfigurations: [{ device: { platform: 'iOS Simulator', osVersion: '26.5' } }] }, 'expected iOS 27.2 simulator'],
    ]
    for (const [overrides, reason] of badSummaries) {
      const res = hCheck.run(step('verify-pure-lane').run!, { SUMMARY_JSON: summaryJson(expected, overrides) })
      expect(res.status).toBe(1)
      expect(res.stdout).toContain(`::error::${reason}`)
    }

    const trustFail = hCheck.run(step('trust-lane').run!, { CI: 'true', SIM_UDID: TRUST_UDID, FAIL_NODE: '1' })
    expect(trustFail.status).not.toBe(0)
  })

  it.each(['skippedTests', 'failedTests', 'expectedFailures'])('requires an explicit integer zero for %s', async field => {
    const { workflow, step } = await loadWorkflow()
    const expected = Number(workflow.env.PURE_EXPECTED_PASSED)
    const h = await makeEnv(workflow.env)
    // JSON.stringify omits undefined; false compares equal to 0 in Python.
    for (const value of [undefined, false, null]) {
      const res = h.run(step('verify-pure-lane').run!, { SUMMARY_JSON: summaryJson(expected, { [field]: value }) })
      expect(res.status).toBe(1)
      expect(res.stdout).toContain(`::error::${field} must be an integer`)
    }
  })

  it('cleans only the failed Simulator UDID on boot failure and skips cleanup on absent create output', async () => {
    const { workflow, step } = await loadWorkflow()
    const lanes = [
      {
        create: 'pure-simulator', boot: 'boot-pure-simulator', del: 'delete-pure-simulator',
        udid: PURE_UDID, other: TRUST_UDID, env: {},
      },
      {
        create: 'trust-simulator', boot: 'boot-trust-simulator', del: 'delete-trust-simulator',
        udid: TRUST_UDID, other: PURE_UDID, env: { PURE_SIM_UDID: PURE_UDID },
      },
    ] as const

    for (const lane of lanes) {
      const h = await makeEnv(workflow.env)
      const out = join(h.root, `${lane.create}.out`)
      expect(h.run(step(lane.create).run!, { GITHUB_OUTPUT: out, ...lane.env }).status).toBe(0)
      const created = await readUdid(out)
      expect(created).toBe(lane.udid)

      expect(h.run(step(lane.boot).run!, { SIM_UDID: created, FAIL_BOOT: '1' }).status).not.toBe(0)
      expect(step(lane.del).if).toBe(`always() && steps.${lane.create}.outputs.udid != ''`)
      expect(h.run(step(lane.del).run!, { SIM_UDID: created }).status).toBe(0)

      const cleaned = (await h.calls())
        .filter(c => c.tool === 'xcrun' && (c.argv[1] === 'shutdown' || c.argv[1] === 'delete'))
        .map(c => c.argv)
      expect(cleaned).toEqual([['simctl', 'shutdown', lane.udid], ['simctl', 'delete', lane.udid]])
      expect(cleaned.flat()).not.toContain(lane.other)

      const failOut = join(h.root, `${lane.create}.fail`)
      const createFail = h.run(step(lane.create).run!, { GITHUB_OUTPUT: failOut, FAIL_CREATE: '1', ...lane.env })
      expect(createFail.status).not.toBe(0)
      expect(await readUdid(failOut)).toBe('')
    }

    const hDup = await makeEnv(workflow.env)
    const dupOut = join(hDup.root, 'dup.out')
    const dupRes = hDup.run(step('trust-simulator').run!, {
      GITHUB_OUTPUT: dupOut,
      PURE_SIM_UDID: PURE_UDID,
      FORCE_UDID: PURE_UDID,
    })
    expect(dupRes.status).not.toBe(0)
    expect(await readUdid(dupOut)).toBe('')
  })
})
