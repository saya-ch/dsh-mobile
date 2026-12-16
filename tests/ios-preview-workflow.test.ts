import { spawnSync } from 'node:child_process'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { load } from 'js-yaml'
import { afterEach, describe, expect, it } from 'vitest'

type Step = {
  id?: string
  uses?: string
  if?: string
  with?: Record<string, unknown>
  env?: Record<string, string>
  run?: string
  'timeout-minutes'?: number | string
  'continue-on-error'?: boolean
}
type Job = Step & { 'runs-on': string; needs?: string; outputs?: Record<string, string>; steps: Step[] }
type Workflow = {
  on: Record<string, unknown>
  permissions: Record<string, string>
  concurrency: Record<string, string>
  env: Record<string, string>
  jobs: { select: Job; 'ios-preview': Job }
}
const workflow = load(await readFile(new URL('../.github/workflows/ios-preview.yml', import.meta.url), 'utf8')) as Workflow
const mac = workflow.jobs['ios-preview']
const linux = workflow.jobs.select
const scripts = new URL('../apps/ios/scripts/', import.meta.url)
const { selectTests } = await import(new URL('preview-tests.mjs', scripts).href)
const pure: string[] = selectTests('pure')
const first = '11111111-2222-3333-4444-555555555555'
const second = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE'
const sha = 'a'.repeat(40)
const focused = 'focused+enrollment+files+navigation+push'
const plan = 'DSHMobilePreview_iphonesimulator27.2-arm64.xctestrun'
const plist = '<plist><dict><key>TestConfigurations</key><array><dict><key>TestTargets</key><array><dict>' +
  '<key>BlueprintName</key><string>DSHMobilePreviewTests</string></dict></array></dict></array></dict></plist>'
const firstId = '${{ steps.first-simulator.outputs.udid }}'
const trustId = '${{ steps.trust-simulator.outputs.udid || steps.first-simulator.outputs.udid }}'
const fullOnly = "env.SELECTION == 'full'"
const cleanupPure = "always() && env.SELECTION == 'full' && steps.first-simulator.outputs.udid != ''"
const cleanupTrust = "always() && (steps.trust-simulator.outputs.udid != '' || (env.SELECTION != 'full' && steps.first-simulator.outputs.udid != ''))"
const checkPlan = "always() && steps.build-for-testing.outcome == 'success'"
const checkCleanup = "always() && steps.first-simulator.outputs.udid != ''"
const focusedOnly = "env.SELECTION != 'full'"

function step(id: string, job = mac) {
  const found = job.steps.find(s => s.id === id)
  expect(found, `missing step ${id}`).toBeDefined()
  return found!
}

it('routes every PR and main push on Linux, isolates nightly and candidate runs, and pins both checkouts', () => {
  expect(workflow.on).toEqual({ pull_request: null, push: { branches: ['main'] }, schedule: [{ cron: '17 3 * * *' }],
    workflow_dispatch: { inputs: { expected_sha: { type: 'string', required: true, description: expect.any(String) } } } })
  expect(workflow.permissions).toEqual({ contents: 'read' })
  expect(workflow.concurrency).toEqual({
    group: '${{ github.workflow }}-${{ github.event_name }}-${{ github.event.pull_request.number || github.run_id }}',
    'cancel-in-progress': "${{ github.event_name == 'pull_request' }}",
  })
  expect(Object.keys(workflow.jobs)).toEqual(['select', 'ios-preview'])
  expect(linux['runs-on']).toBe('ubuntu-latest')
  expect(linux.if).toBe("github.event_name != 'schedule' || (github.repository == 'saya-ch/dsh-mobile' && github.ref == 'refs/heads/main')")
  expect(linux.outputs).toEqual({ selection: '${{ steps.route.outputs.selection }}' })
  expect(step('route', linux).env?.EXPECTED_SHA).toBe('${{ inputs.expected_sha }}')
  expect(step('route', linux).run).toContain('node apps/ios/scripts/select-preview-ci.mjs')
  expect(mac.needs).toBe('select')
  expect(mac.if).toBe("needs.select.result == 'success' && needs.select.outputs.selection != 'skip'")
  expect(mac.env?.SELECTION).toBe('${{ needs.select.outputs.selection }}')
  expect(mac['runs-on']).toBe('xcode-27')
  expect(mac['timeout-minutes']).toBe(120)
  for (const job of [linux, mac]) {
    const actions = job.steps.filter(s => s.uses)
    expect(actions.map(s => s.uses)).toEqual([/^actions\/checkout@[a-f0-9]{40}$/, /^actions\/setup-node@[a-f0-9]{40}$/].map(re => expect.stringMatching(re)))
    expect(actions[0]!.with).toEqual({ ref: '${{ github.sha }}', 'persist-credentials': false, ...(job === linux ? { 'fetch-depth': 0 } : {}) })
    expect(actions[1]!.with).toEqual({ 'node-version': '24.x', 'package-manager-cache': false })
    for (const s of job.steps) {
      expect(s['continue-on-error']).toBeUndefined()
      expect(s.run ?? '').not.toMatch(/\$\{\{|\bsecrets\b|--only\b|-parallel-testing-enabled YES/)
    }
  }
})

it('keeps one unsigned serial build, explicit owned destinations, budget and cleanup guards', () => {
  expect(mac.steps[0]?.id).toBe('pure-clock')
  expect(mac.steps.flatMap(s => s.id ?? [])).toEqual([
    'pure-clock', 'validate-selection', 'first-simulator', 'boot-first-simulator', 'build-for-testing', 'discover-tests',
    'pure-lane', 'verify-pure-lane', 'delete-pure-simulator', 'trust-simulator', 'boot-trust-simulator',
    'trust-lane', 'verify-plan', 'delete-trust-simulator', 'verify-cleanup',
  ])
  for (const id of ['boot-first-simulator', 'build-for-testing', 'discover-tests', 'pure-lane', 'verify-pure-lane', 'delete-pure-simulator']) {
    expect(step(id).env?.SIM_UDID).toBe(firstId)
  }
  expect(step('trust-simulator').env?.PURE_SIM_UDID).toBe(firstId)
  expect(step('boot-trust-simulator').env?.SIM_UDID).toBe('${{ steps.trust-simulator.outputs.udid }}')
  for (const id of ['trust-lane', 'delete-trust-simulator']) expect(step(id).env?.SIM_UDID).toBe(trustId)
  expect(step('build-for-testing')['timeout-minutes']).toBe(15)
  expect(step('build-for-testing').env?.PURE_STARTED_AT).toBe('${{ steps.pure-clock.outputs.started_at }}')
  expect(step('discover-tests')['timeout-minutes']).toBe(10)
  expect(step('pure-lane')['timeout-minutes']).toBe('${{ fromJSON(steps.build-for-testing.outputs.pure_timeout_minutes) }}')
  for (const id of ['pure-clock', 'pure-lane', 'verify-pure-lane', 'trust-simulator', 'boot-trust-simulator']) expect(step(id).if).toBe(fullOnly)
  for (const id of ['first-simulator', 'boot-first-simulator', 'build-for-testing', 'trust-lane']) expect(step(id).if).toBeUndefined()
  expect(step('delete-pure-simulator').if).toBe(cleanupPure)
  expect(step('verify-plan').if).toBe(checkPlan)
  expect(step('delete-trust-simulator').if).toBe(cleanupTrust)
  expect(step('discover-tests').if).toBe(focusedOnly)
  expect(step('verify-cleanup').if).toBe(checkCleanup)
  expect(step('verify-cleanup').env).toEqual({ FIRST_UDID: firstId, SECOND_UDID: '${{ steps.trust-simulator.outputs.udid }}' })
  expect(mac.steps.filter(s => s.run?.includes('xcodebuild build-for-testing'))).toHaveLength(1)
})

// Stub only the platform boundary. Use the real inventory CLI, product preflight and plan checks.
function results() {
  const device = { deviceId: first, platform: 'iOS Simulator', osVersion: '27.2', modelName: 'iPhone 17' }
  const configuration = { configurationId: '1', configurationName: 'Test Scheme Action' }
  const counts = { totalTestCount: pure.length, passedTests: pure.length, failedTests: 0, skippedTests: 0, expectedFailures: 0 }
  const summary = { result: 'Passed', testFailures: [], ...counts, devicesAndConfigurations: [{ ...counts, device, testPlanConfiguration: configuration }] }
  const suites = Object.entries(Object.groupBy(pure, id => id.split('/')[1]!)).map(([name, ids]) => ({
    name, nodeType: 'Test Suite', result: 'Passed', children: ids!.map(id => ({
      nodeType: 'Test Case', result: 'Passed', name: `${id.split('/')[2]}()`, nodeIdentifier: `${id.slice(id.indexOf('/') + 1)}()`,
    })),
  }))
  const bundle = { name: 'DSHMobilePreviewTests', nodeType: 'Unit test bundle', result: 'Passed', children: suites }
  const tests = { devices: [device], testPlanConfigurations: [configuration],
    testNodes: [{ name: 'DSHMobilePreview', nodeType: 'Test Plan', result: 'Passed', children: [bundle] }] }
  return { summary, tests }
}

describe.skipIf(process.platform === 'win32')('iOS preview workflow step behavior', () => {
  const roots: string[] = []
  afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
  })

  async function harness(selection: string, overrides: Record<string, string> = {}) {
    const root = await mkdtemp(join(tmpdir(), 'ios-preview-wf-'))
    roots.push(root)
    const bin = join(root, 'bin')
    const temp = join(root, 'runner temp')
    const logs: string[] = []
    const original = join(temp, 'preview-derived/Build/Products', plan)
    const summary = join(root, 'summary')
    await mkdir(bin)
    await mkdir(temp)
    await mkdir(join(root, 'apps/ios/scripts'), { recursive: true })
    for (const source of ['preview-tests.mjs', 'run-preview-trust-tests.mjs']) {
      await copyFile(new URL(source, scripts), join(root, 'apps/ios/scripts', source))
    }
    const stub = async (name: string, body: string) => {
      const file = join(bin, name)
      // Cleanup pipes xcrun into node. Even one shell printf can split a multiline argument across writes.
      const log = `${file}.log`
      logs.push(log)
      await writeFile(log, '')
      await writeFile(file, `#!/bin/sh\nset -eu\n(IFS="$(printf '\\037')"; printf '%s\\037%s\\036' ${name} "$*") >> "$0.log"\n${body}\n`)
      await chmod(file, 0o755)
    }
    await stub('git', '[ "$*" = "rev-parse HEAD" ]; echo "$HEAD_SHA"')
    await stub('date', '[ "$*" = "+%s" ]; echo "$STUB_NOW"')
    await stub('xcrun', `case "$1 $2" in
      'simctl list') if [ "$3" = devices ]; then
          test "$4" = -j
          printf '{"devices":{"%s":[{"udid":"99999999-9999-9999-9999-999999999999"}' "$SIM_RUNTIME"
          for record in "$RUNNER_TEMP"/*.live; do
            if [ -f "$record" ]; then printf ',{"udid":"%s"}' "$(cat "$record")"; fi
          done
          printf ']}}\\n'
        else printf '%s\\n' "$SIM_RUNTIME" "$SIM_DEVICE_TYPE"; fi;;
      'simctl create')
        [ "$FAIL" != create ] || exit 1
        if [ "$3" = dsh-preview-trust-ci ]; then id="\${SECOND:-${second}}"; else id="\${FIRST:-${first}}"; fi
        echo "$id" | tee "$RUNNER_TEMP/$id.live";;
      'simctl bootstatus') [ "$FAIL" != "boot-$3" ];;
      'simctl shutdown') ;;
      'simctl delete')
        test -f "$RUNNER_TEMP/$3.live"
        if [ "$FAIL" = "delete-$3" ] && [ ! -e "$RUNNER_TEMP/retried" ]; then touch "$RUNNER_TEMP/retried"; exit 1; fi
        if [ "$FAIL" != remain ]; then mv "$RUNNER_TEMP/$3.live" "$RUNNER_TEMP/$3.gone"; fi;;
      'xcresulttool get')
        echo PRIVATE_IDENTIFIER >&2
        [ "$3" = test-results ] && [ "$5" = --path ] && [ "$6" = "$RUNNER_TEMP/pure-lane.xcresult" ] || exit 1
        case "$4" in summary) echo "$SUMMARY_JSON";; tests) echo "$TESTS_JSON";; *) exit 1;; esac
        [ "$FAIL" != "$4" ] && [ "$FAIL" != pure-unreadable ] || exit 73;;
      *) exit 99;;
    esac`)
    await stub('xcodebuild', `case "$1" in
      build-for-testing)
        [ "$FAIL" != build ] && [ -z "\${TEST_RUNNER_DSH_PREVIEW_HOSTED_CI:-}" ] || exit 1
        mkdir -p "\${ORIGINAL%/*}"
        printf '%s' '${plist}' > "$ORIGINAL"
        if [ "$FAIL" = duplicate ]; then cp "$ORIGINAL" "\${ORIGINAL%/*}/second.xctestrun"; fi;;
      test-without-building)
        echo PRIVATE_IDENTIFIER; echo PRIVATE_IDENTIFIER >&2
        case " $* " in *' -enumerate-tests '*)
          [ "$FAIL" != enumerate ] || exit 66
          while [ "$1" != -test-enumeration-output-path ]; do shift; done
          if [ "$FAIL" != discovery ]; then printf '%s' "$DISCOVERY_JSON" > "$2"; fi
          exit 0;; esac
        [ "$TEST_RUNNER_DSH_PREVIEW_HOSTED_CI" = 1 ] || exit 1
        [ -z "\${TEST_RUNNER_DSH_PREVIEW_TRUST_REQUIRED:-}\${TEST_RUNNER_DSH_PREVIEW_FIXTURE_MAP:-}" ] || exit 1
        [ "$FAIL" != pure-missing ] || exit 65
        mkdir "$RUNNER_TEMP/pure-lane.xcresult"
        case "$FAIL" in pure*) exit 65;; esac;;
      *) exit 98;;
    esac`)
    await stub('node', `case "$1" in
      apps/ios/scripts/select-preview-ci.mjs)
        printf '%s' "$ROUTE" > "$GITHUB_OUTPUT"; [ "$FAIL" != route ];;
      apps/ios/scripts/run-preview-trust-tests.mjs)
        [ "$CI" = true ] && [ "$FAIL" != trust ] || exit 1
        touch "\${ORIGINAL%/*}/fixture.xctestrun"
        if [ "$FAIL" = mutate ]; then echo altered >> "$ORIGINAL"; fi;;
      apps/ios/scripts/preview-tests.mjs)
        if [ "$2" = exclusions ] && [ "$FAIL" = exclusions ]; then echo '-skip-testing:DSHMobilePreviewTests/Fake/testA'; exit 1; fi
        exec "$NODE" "$@";;
      *) exec "$NODE" "$@";;
    esac`)
    const data = results()
    const discovery = { errors: [], values: [{ testPlan: 'DSHMobilePreview', disabledTests: [],
      enabledTests: selectTests('full').map((id: string) => ({ identifier: `${id}()` })) }] }
    const run = (id: string, env: Record<string, string> = {}) => {
      const res = spawnSync('/bin/bash', ['--noprofile', '--norc', '-c', step(id, id === 'route' ? linux : mac).run!], {
        cwd: root, encoding: 'utf8', timeout: 10_000,
        env: { PATH: `${bin}:/usr/bin:/bin`, NODE: process.execPath, CI: 'true', RUNNER_TEMP: temp, ORIGINAL: original,
          GITHUB_STEP_SUMMARY: summary, GITHUB_SHA: sha, HEAD_SHA: sha, SELECTION: selection, STUB_NOW: '1800000000', FAIL: '',
          GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/530/merge', GITHUB_REPOSITORY: 'saya-ch/dsh-mobile',
          SUMMARY_JSON: JSON.stringify(data.summary), TESTS_JSON: JSON.stringify(data.tests), DISCOVERY_JSON: JSON.stringify(discovery),
          ...workflow.env, ...overrides, ...env },
      })
      if (res.error) throw res.error
      expect(res.signal).toBeNull()
      expect(res.stdout + res.stderr).not.toContain('PRIVATE_IDENTIFIER')
      return res
    }
    // Execute the checked step order with Actions' implicit success() and explicit always() conditions.
    const execute = async () => {
      const failures: string[] = []
      const reports: Record<string, { status: number | null; text: string }> = {}
      const outputs: Record<string, Record<string, string>> = {}
      for (const { id, if: condition } of mac.steps) {
        if (!id) continue
        const a = outputs['first-simulator']?.udid ?? ''
        const b = outputs['trust-simulator']?.udid ?? ''
        const full = selection === 'full'
        if (condition === cleanupPure) { if (!full || !a) continue }
        else if (condition === cleanupTrust) { if (!b && (full || !a)) continue }
        else if (condition === checkPlan) { if (!outputs['build-for-testing']) continue }
        else if (condition === checkCleanup) { if (!a) continue }
        else if (failures.length || (condition === fullOnly && !full) || (condition === focusedOnly && full)) continue
        const out = join(root, id)
        const result = run(id, { GITHUB_OUTPUT: out, PURE_STARTED_AT: outputs['pure-clock']?.started_at ?? '', PURE_SIM_UDID: a,
          FIRST_UDID: a, SECOND_UDID: b,
          SIM_UDID: step(id).env?.SIM_UDID === firstId ? a : b || a })
        reports[id] = { status: result.status, text: (result.stdout + result.stderr).trim() }
        if (result.status !== 0) failures.push(id)
        else outputs[id] = Object.fromEntries((await readFile(out, 'utf8').catch(() => '')).trim().split('\n').map(line => line.split('=')))
      }
      const records = await Promise.all(logs.map(file => readFile(file, 'utf8')))
      const calls = records.join('').split('\x1e').filter(Boolean).map(c => c.split('\x1f'))
      const removed = calls.filter(c => c[2] === 'delete').map(c => c[3])
      const trust = calls.filter(c => c[1] === 'apps/ios/scripts/run-preview-trust-tests.mjs')
      const remaining = await Promise.all([first, second].map(id => readFile(join(temp, `${id}.live`), 'utf8').catch(() => '')))
      expect(await readFile(summary, 'utf8').catch(() => '')).not.toContain('PRIVATE_IDENTIFIER')
      return { failures, reports, calls, removed, trust, remaining: remaining.filter(Boolean).map(id => id.trim()) }
    }
    return { root, temp, original, summary, run, execute }
  }

  it.each([['1800000121', 57], ['1800000977', 43], ['1800003540', 1], ['1800003541', null], ['1800003601', null]] as const)(
    'bounds pure testing through %s', async (now, minutes) => {
      const h = await harness('full')
      const out = join(h.root, 'build')
      const build = h.run('build-for-testing', { SIM_UDID: first, PURE_STARTED_AT: '1800000000', STUB_NOW: now, GITHUB_OUTPUT: out })
      expect(build.status, build.stderr).toBe(minutes === null ? 1 : 0)
      if (minutes === null) expect(build.stdout.trim()).toBe('::error::Pure lane has no full minute left in its 60-minute budget')
      expect(await readFile(out, 'utf8').catch(() => '')).toBe(minutes === null ? '' : `pure_timeout_minutes=${minutes}\n`)
    })

  it('still validates and hashes the focused plan past the pure cutoff without setting a pure timeout', async () => {
    const h = await harness(focused)
    const out = join(h.root, 'build')
    const build = h.run('build-for-testing', { SIM_UDID: first, PURE_STARTED_AT: '1800000000', STUB_NOW: '1800003601', GITHUB_OUTPUT: out })
    expect(build.status, build.stdout + build.stderr).toBe(0)
    expect(await readFile(out, 'utf8').catch(() => '')).toBe('')
    expect(h.run('verify-plan').status).toBe(0)
  })

  it.each(['full', focused])('builds once and executes exactly the %s path', async selection => {
    const h = await harness(selection)
    const { failures, reports, calls, removed, trust, remaining } = await h.execute()
    expect(failures).toEqual([])
    expect(remaining).toEqual([])
    expect(calls).toContainEqual(['xcrun', 'simctl', 'list', 'devices', '-j'])
    const full = selection === 'full'
    expect(removed).toEqual(full ? [first, second] : [first])
    expect(calls.filter(c => c[2] === 'shutdown').map(c => c[3])).toEqual(removed)
    expect(calls.filter(c => c[2] === 'create')).toHaveLength(removed.length)
    expect(calls.filter(c => c[2] === 'bootstatus').map(c => c[3])).toEqual(removed)
    const builds = calls.filter(c => c[0] === 'xcodebuild')
    expect(builds).toHaveLength(2)
    for (const c of builds) expect(c).toEqual(expect.arrayContaining([`platform=iOS Simulator,id=${first}`, 'CODE_SIGNING_ALLOWED=NO', '-parallel-testing-enabled', 'NO']))
    expect(builds[0]![1]).toBe('build-for-testing')
    expect(builds[1]!.slice(1, 4)).toEqual(['test-without-building', '-xctestrun', h.original])
    if (full) {
      expect(reports['pure-lane']).toEqual({ status: 0, text: '' })
      expect(reports['verify-pure-lane']?.text).toBe(`Verified pure: ${pure.length}/${pure.length} selected identities passed`)
      const skips = selectTests('full').filter((id: string) => !pure.includes(id)).map((id: string) => `-skip-testing:${id}`)
      expect(builds[1]!.filter(a => a.startsWith('-skip-testing:'))).toEqual(skips)
      expect(await readFile(h.summary, 'utf8')).toContain(`Verified pure: ${pure.length}/${pure.length}`)
    } else {
      expect(reports['discover-tests']).toEqual({ status: 0, text: '' })
      expect(builds[1]).toEqual(expect.arrayContaining(['-enumerate-tests', '-test-enumeration-style', 'flat', '-test-enumeration-format', 'json']))
      expect(builds[1]!.some(arg => /-(skip|only)-testing/.test(arg))).toBe(false)
      expect(calls).toContainEqual(['node', 'apps/ios/scripts/preview-tests.mjs', 'discovery', join(h.temp, 'discovery.json')])
    }
    expect(trust).toEqual([['node', 'apps/ios/scripts/run-preview-trust-tests.mjs', '--owned-simulator', full ? second : first,
      '--evidence', join(h.temp, 'preview-trust-evidence'), '--reuse-ci-build', '--selection', selection]])
    expect(await readFile(h.original, 'utf8')).toBe(plist)
  })

  it.each([
    [focused, 'create', 'first-simulator', []], [focused, `boot-${first}`, 'boot-first-simulator', [first]],
    [focused, 'build', 'build-for-testing', [first]], [focused, 'duplicate', 'build-for-testing', [first]],
    [focused, 'trust', 'trust-lane', [first]], [focused, 'mutate', 'verify-plan', [first]],
    ['full', 'exclusions', 'validate-selection', []],
    ['full', `boot-${second}`, 'boot-trust-simulator', [first, second]],
    ['full', 'trust', 'trust-lane', [first, second]], ['full', 'mutate', 'verify-plan', [first, second]],
  ] as const)('fails %s on %s and only deletes owned devices', async (selection, fail, failedStep, expected) => {
    const { failures, calls, removed, trust, remaining } = await (await harness(selection, { FAIL: fail })).execute()
    expect(failures).toEqual([failedStep])
    expect(remaining).toEqual([])
    expect(removed).toEqual(expected)
    expect(trust).toHaveLength(['trust', 'mutate'].includes(fail) ? 1 : 0)
    if (failedStep === 'validate-selection') expect(calls.some(c => c[2] === 'create')).toBe(false)
  })

  it.each([
    [focused, 'enumerate', 'discover-tests', 'Test discovery', 66],
    [focused, 'discovery', 'discover-tests', 'Discovery validation', 1],
    ['full', 'summary', 'verify-pure-lane', 'Pure summary extraction', 73],
    ['full', 'tests', 'verify-pure-lane', 'Pure tests extraction', 73],
    ['full', 'verify', 'verify-pure-lane', 'Pure result validation', 1],
  ] as const)('reports only the failed stage and original status for %s %s', async (selection, fail, id, stage, status) => {
    const h = await harness(selection, { FAIL: fail, ...(fail === 'verify' ? { SUMMARY_JSON: 'PRIVATE_IDENTIFIER' } : {}) })
    const { failures, reports, removed, trust, remaining } = await h.execute()
    expect(failures).toEqual([id])
    expect(reports[id]).toEqual({ status, text: `::error::${stage} failed (exit ${status})` })
    expect(removed).toEqual([first])
    expect(remaining).toEqual([])
    expect(trust).toHaveLength(0)
  })

  it.each(['pure', 'pure-missing', 'pure-unreadable', 'pure-malformed'])(
    'preserves xcodebuild status and reports only allowlisted failed pure IDs on %s', async fail => {
      const tests = results().tests
      const cases = tests.testNodes[0]!.children[0]!.children.find(s => s.name === 'GatewayEnrollmentTests')!.children
      const failed = { nodeType: 'Test Case', result: 'Failed', name: '/Users/PRIVATE_IDENTIFIER/Test.swift',
        children: [{ nodeType: 'Failure Message', name: 'PRIVATE_IDENTIFIER' }] }
      cases.splice(0, cases.length,
        { ...failed, nodeIdentifier: 'GatewayEnrollmentTests/testSetupExplainsGatewayOperatorTrust()' },
        { ...failed, nodeIdentifier: 'GatewayEnrollmentTests/testConfirmedForgetRemovesStoreAndReturnsToSetup()' },
        { ...failed, nodeIdentifier: 'PRIVATE_IDENTIFIER' },
        { ...failed, nodeIdentifier: 'GatewayEnrollmentTests/testMalformedIdentifiersFailClosedBeforeWebKit()', result: 'Skipped' })
      const h = await harness('full', { FAIL: fail, TESTS_JSON: fail === 'pure-malformed' ? 'PRIVATE_IDENTIFIER' : JSON.stringify(tests) })
      const { failures, reports, removed, trust, remaining } = await h.execute()
      expect(failures).toEqual(['pure-lane'])
      const suffix = fail === 'pure' ? '\nFailed: DSHMobilePreviewTests/GatewayEnrollmentTests/testSetupExplainsGatewayOperatorTrust' : ''
      expect(reports['pure-lane']).toEqual({ status: 65, text: `::error::Pure test execution failed (exit 65)${suffix}` })
      expect(reports['verify-pure-lane']).toBeUndefined()
      expect(removed).toEqual([first])
      expect(remaining).toEqual([])
      expect(trust).toHaveLength(0)
    })

  it('stays red but removes a surviving first device without starting another lane', async () => {
    const result = await (await harness('full', { FAIL: `delete-${first}` })).execute()
    expect(result.failures).toContain('delete-pure-simulator')
    expect(result.trust).toHaveLength(0)
    expect(result.removed).toEqual([first, first])
    expect(result.remaining).toEqual([])
  })

  it('cannot pass when deletion reports success but leaves the device behind', async () => {
    const result = await (await harness(focused, { FAIL: 'remain' })).execute()
    expect(result.failures).toEqual(['verify-cleanup'])
    expect(result.removed).toEqual([first, first])
    expect(result.remaining).toEqual([first])
  })

  it.each([
    [`selection=${focused}\n`, '', true], ['selection=skip\n', '', true], ['selection=full\n', '', true],
    ['selection=full\n', 'route', false], ['', '', false], ['selection=\n', '', false],
    ['selection=skip\nselection=full\n', '', false], ['selection=skip\n\n', '', false],
  ] as const)('accepts only one successful Linux output %j (%s)', async (route, fail, valid) => {
    const h = await harness(focused, { ROUTE: route, FAIL: fail })
    const output = join(h.root, 'selected')
    const result = h.run('route', { GITHUB_OUTPUT: output })
    expect(result.status === 0).toBe(valid)
    expect(await readFile(output, 'utf8').catch(() => '')).toBe(valid ? route : '')
  })

  it.each(['', 'FULL', 'skip', 'pure', 'focused+unknown', 'focused;exit 0'])('rejects invalid Mac selection %j before device creation', async mode => {
    const result = await (await harness(mode)).execute()
    expect(result.failures).toEqual(['validate-selection'])
    expect(result.calls.some(c => c[2] === 'create')).toBe(false)
  })

  it('fails on a different checkout, off-main dispatch, or a downgraded manual or nightly run', async () => {
    const h = await harness(focused)
    for (const vars of [{ HEAD_SHA: 'b'.repeat(40) }, { GITHUB_EVENT_NAME: 'schedule', GITHUB_REF: 'refs/heads/main' },
      { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', EXPECTED_SHA: sha },
      { GITHUB_EVENT_NAME: 'workflow_dispatch', SELECTION: 'full', EXPECTED_SHA: sha },
      { GITHUB_EVENT_NAME: 'workflow_dispatch', SELECTION: 'full', GITHUB_REF: 'refs/heads/main', EXPECTED_SHA: 'c'.repeat(40) },
    ]) expect(h.run('validate-selection', vars).status, JSON.stringify(vars)).not.toBe(0)
    expect(step('validate-selection').env?.EXPECTED_SHA).toBe('${{ inputs.expected_sha }}')
  })

  it('rejects an invalid or reused UDID and a pre-existing build directory', async () => {
    const h = await harness('full')
    const output = join(h.root, 'invalid')
    expect(h.run('first-simulator', { FIRST: 'booted', GITHUB_OUTPUT: output }).status).not.toBe(0)
    expect(h.run('trust-simulator', { SECOND: first, PURE_SIM_UDID: first, GITHUB_OUTPUT: output }).status).not.toBe(0)
    expect(await readFile(output, 'utf8').catch(() => '')).toBe('')
    await mkdir(join(h.temp, 'preview-derived'))
    expect(h.run('build-for-testing', { SIM_UDID: first, GITHUB_OUTPUT: output, PURE_STARTED_AT: '1800000000' }).stderr).toContain('preview-derived')
  })

  it.each(['skippedTests', 'failedTests', 'expectedFailures', 'passedTests', 'totalTestCount'])('refuses invalid %s through real inventory verification', async field => {
    const h = await harness('full')
    for (const value of [undefined, false, null, 1]) {
      const bad = { ...results().summary, [field]: value }
      expect(h.run('verify-pure-lane', { SUMMARY_JSON: JSON.stringify(bad), SIM_UDID: first }).status).not.toBe(0)
    }
  })
})
