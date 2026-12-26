import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { load } from 'js-yaml'
import { afterEach, describe, expect, it, vi } from 'vitest'

type Gate = { if?: string; 'continue-on-error'?: boolean | string }
type Step = Gate & { name?: string; run?: string; env?: Record<string, string>; 'working-directory'?: string }
type Job = Gate & { name?: string; needs?: string | readonly string[]; 'timeout-minutes'?: number; strategy?: { matrix: Readonly<Record<string, readonly string[]>> }; steps: readonly Step[] }
type Workflow = { name: string; concurrency: { group: string; 'cancel-in-progress': boolean }; jobs: Record<string, Job> }

async function workflow(name: 'ci' | 'windows-client' | 'ios-preview' | 'ci-matrix-schedule'): Promise<Workflow> {
  return load(await readFile(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8')) as Workflow
}
const ci = () => workflow('ci')

// Evaluates `${{ a.b.c || d.e.f }}`: an empty pull-request number is false, so a push falls through to its full ref.
function groupFor(group: string, github: Record<string, unknown>): string {
  return group.replace(/\$\{\{([^}]+)\}\}/gu, (_match: string, expression: string) => {
    for (const candidate of expression.split('||').map(part => part.trim())) {
      const value = candidate.split('.').reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], { github })
      if (value !== undefined && value !== null && value !== '') return String(value)
    }
    return ''
  })
}

describe('scheduling', () => {
  it.each(['ci', 'windows-client'] as const)('%s cancels only the same pull request or push commit, never a same-named fork branch', async name => {
    const { name: title, concurrency } = await workflow(name)
    const { group } = concurrency
    expect(concurrency['cancel-in-progress']).toBe(true)
    for (const part of ['github.event_name', 'github.event.pull_request.number', 'github.sha']) expect(group).toContain(part)
    expect(group).not.toContain('github.head_ref')
    const forkPull = (number: number) =>
      groupFor(group, { workflow: title, event_name: 'pull_request', head_ref: 'main', ref: `refs/pull/${number}/merge`, event: { pull_request: { number } } })
    expect(forkPull(1)).toBe(`${title}-pull_request-1`)
    expect(forkPull(2)).not.toBe(forkPull(1))
    const push = (sha: string) => groupFor(group, { workflow: title, event_name: 'push', event: {}, ref: 'refs/heads/main', sha })
    expect(push('first')).toBe(`${title}-push-first`)
    expect(push('second')).not.toBe(push('first'))
  })
  it.each(['ci', 'windows-client', 'ios-preview', 'ci-matrix-schedule'] as const)('%s bounds every job so a hung runner fails', async name => {
    for (const [id, job] of Object.entries((await workflow(name)).jobs)) expect(job['timeout-minutes'], id).toBeGreaterThan(0)
  })
})

describe('prerequisite validation', () => {
  const contract = 'dsh-compatibility'
  const gateCommand = 'npm run check:version && npm run check:companion-package'
  async function gate(): Promise<Step> {
    const step = (await ci()).jobs[contract]!.steps.find(step => step.run?.includes('check:companion-package'))
    expect(step).toBeDefined()
    return step!
  }

  it('validates versions inside the unconditional required check', async () => {
    const job = (await ci()).jobs[contract]!
    expect(job.name).toBe('Current DSH frontend contract')
    expect(job.if).toBeUndefined()
    expect(job.needs).toBeUndefined()
    const step = await gate()
    const runs = job.steps.map(s => s.run)
    const preflight = runs.indexOf(step.run)
    for (const checkout of ['dsh', 'dsh-modules']) {
      expect(runs.slice(0, preflight)).toContain(`node mobile/scripts/check-dsh-compatibility.mjs ${checkout}`)
    }
    expect(step.if).toBeUndefined()
    expect(step['continue-on-error']).toBeFalsy()
    expect(job['continue-on-error']).toBeFalsy()
    expect(step['working-directory']).toBe('mobile')
    // The parsed run block carries either command's failure through `&&`.
    expect(step.run).toBe(gateCommand)
  })
  it('starts the browser, push, Gateway and cloudflared jobs only after it succeeds', async () => {
    const { jobs } = await ci()
    // The exact dependency list is asserted, not a subset: the required check
    // still gates these lanes and the path selection joins it.
    for (const id of ['mobile-client-boot', 'push-packed-rc3', 'push-contract-platforms', 'cloudflared-macos']) {
      expect(jobs[id]?.needs, id).toEqual(['dsh-compatibility', 'select'])
    }
    expect(jobs.gateway?.needs, 'gateway').toBe(contract)
    // The native hosts and the App lanes stay independent of the required
    // check: they wait for the path selection only, and never for it.
    for (const id of ['funnel-host', 'iroh-host', 'android', 'android-iroh-native']) {
      const needs = jobs[id]?.needs
      const list = needs === undefined ? [] : typeof needs === 'string' ? [needs] : [...needs]
      expect(list, id).not.toContain(contract)
      expect(list, id).toEqual(id === 'android' ? [] : ['select'])
    }
  })
  it('reports the required status checks under the names branch protection matches', async () => {
    const { jobs } = await ci()
    // A required check is unconditional: a job that carries an `if` can be
    // skipped, and a skipped required check never satisfies branch protection.
    expect(jobs['dsh-compatibility']!.name).toBe('Current DSH frontend contract')
    expect(jobs['dsh-compatibility']!.if).toBeUndefined()
    expect(jobs['android']!.name).toBe('Android')
    expect(jobs['android']!.if).toBeUndefined()
    const gateway = jobs.gateway!
    expect(gateway.name).toBe('Gateway (${{ matrix.os }}, Node ${{ matrix.node }})')
    expect(gateway.if).toBeUndefined()
    const { os, node } = gateway.strategy!.matrix as unknown as { os: readonly string[], node: readonly string[] }
    expect(os.flatMap(osName => node.map(nodeName => `Gateway (${osName}, Node ${nodeName})`)).sort()).toEqual([
      'Gateway (ubuntu-latest, Node 22.19.0)',
      'Gateway (ubuntu-latest, Node 24.x)',
      'Gateway (windows-latest, Node 22.19.0)',
      'Gateway (windows-latest, Node 24.x)',
    ])
    // The path selection is a job of its own and reports under a name no
    // required check uses.
    expect(jobs.select!.name).toBe('CI path selection')
    expect(jobs.select!.if).toBeUndefined()
    expect(jobs.select!.needs).toBeUndefined()
    const names = Object.values(jobs).map(job => job.name).filter((name): name is string => name !== undefined)
    for (const required of ['Current DSH frontend contract', 'Android', 'Gateway (${{ matrix.os }}, Node ${{ matrix.node }})']) {
      expect(names).toContain(required)
    }
  })

  // Models the Ubuntu CI job under bash without `-e`, so the step itself must propagate failures.
  describe.skipIf(process.platform === 'win32')('gate execution in a private checkout', () => {
    const roots: string[] = []
    afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))) })
    // Everything both checks read, copied without node_modules. `npm run` is expanded to
    // its script from the copied manifest, so no nested npm writes logs or cache state.
    const files = [
      'package.json', 'package-lock.json', 'LICENSE', 'scripts/check-release-version.mjs', 'scripts/check-companion-package.mjs',
      'packages/question-fixes/package.json', 'packages/question-fixes/LICENSE', 'apps/mobile/android/app/build.gradle.kts', 'apps/mobile/release.json',
    ]
    async function run(overrides: Record<string, (manifest: Record<string, unknown>) => void> = {}) {
      const root = await mkdtemp(join(tmpdir(), 'dsh-mobile-prerequisite-'))
      roots.push(root)
      for (const file of files) {
        await mkdir(dirname(join(root, file)), { recursive: true })
        await copyFile(new URL(`../${file}`, import.meta.url), join(root, file))
      }
      for (const [file, mutate] of Object.entries(overrides)) {
        const path = join(root, file)
        const manifest = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
        mutate(manifest)
        await writeFile(path, JSON.stringify(manifest, null, 2))
      }
      const { scripts } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
      const command = (await gate()).run!.replace(/npm run ([\w:-]+)/gu, (_match, name: string) => scripts[name]!)
      const result = spawnSync('/bin/bash', ['--noprofile', '--norc', '-c', command], {
        cwd: root, encoding: 'utf8', timeout: 30_000, env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
      })
      if (result.error) throw result.error
      expect(result.signal).toBeNull()
      return { status: result.status, output: result.stdout + result.stderr }
    }
    it('passes on a consistent checkout', async () => {
      const { status, output } = await run()
      expect(status, output).toBe(0)
      expect(output).toContain('is ready for packaging')
    })
    it('rejects a mismatched companion version rather than a missing input', async () => {
      const { status, output } = await run({ 'packages/question-fixes/package.json': companion => { companion.version = '0.0.0' } })
      expect(status).not.toBe(0)
      expect(output).toContain('release versions ok')
      expect(output).toContain('The component must belong to this Mobile artifact')
      expect(output).not.toMatch(/ENOENT|Cannot find module/u)
    })
    it('does not reach the companion check after a failed version check', async () => {
      const { status, output } = await run({ 'package-lock.json': lock => { lock.version = '0.0.1' } })
      expect(status).not.toBe(0)
      expect(output).toContain('release version check failed')
      expect(output).not.toContain('is ready for packaging')
    })
  })
})

describe('single-pass coverage', () => {
  const lane = "matrix.os == 'ubuntu-latest' && matrix.node == '24.x'"
  it.each([['true', true], ['false', false], ['1', false], [undefined, false]] as const)('enables V8 coverage only for DSH_CI_COVERAGE=%s', async (value, enabled) => {
    const previous = process.env.DSH_CI_COVERAGE
    try {
      if (value === undefined) delete process.env.DSH_CI_COVERAGE
      else process.env.DSH_CI_COVERAGE = value
      vi.resetModules()
      const { default: config } = await import('../vitest.config.js')
      expect(config.test?.coverage?.enabled).toBe(enabled)
      expect(config.test?.coverage?.provider).toBe('v8')
    } finally {
      if (previous === undefined) delete process.env.DSH_CI_COVERAGE
      else process.env.DSH_CI_COVERAGE = previous
    }
  })
  it('measures coverage inside the one verify run and checks the report before the optional upload', async () => {
    const steps = (await ci()).jobs.gateway!.steps
    // Any test-runner invocation that names no test file is the whole suite.
    const suites = steps.map(step => step.run ?? '')
      .filter(run => /npm run verify|npm (?:run )?test|vitest run/u.test(run) && !/tests\/[\w./-]+\.test\.ts/u.test(run))
    expect(suites).toEqual(['npm run verify'])
    const verify = steps.find(step => step.run === 'npm run verify')!
    expect(verify.env?.DSH_CI_COVERAGE).toBe(`\${{ ${lane} }}`)
    const report = steps.find(step => step.name === 'Check the coverage report')!
    // Independent of the upload token: a fork without the secret must still fail here.
    expect(report.if).toBe(lane)
    expect(report['continue-on-error']).toBeFalsy()
    const order = steps.map(step => (step === verify ? 'verify' : step === report ? 'report' : step.name))
    expect(order.indexOf('report')).toBeGreaterThan(order.indexOf('verify'))
    expect(order.indexOf('report')).toBeLessThan(order.indexOf('Check the Codecov token'))
  })

  describe.skipIf(process.platform === 'win32')('coverage report check', () => {
    const roots: string[] = []
    afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
    async function check(report: string | undefined) {
      const root = await mkdtemp(join(tmpdir(), 'dsh-mobile-coverage-'))
      roots.push(root)
      await mkdir(join(root, 'coverage'))
      if (report !== undefined) await writeFile(join(root, 'coverage', 'lcov.info'), report)
      const step = (await ci()).jobs.gateway!.steps.find(step => step.name === 'Check the coverage report')!
      const result = spawnSync('/bin/bash', ['--noprofile', '--norc', '-c', step.run!], { cwd: root, encoding: 'utf8', timeout: 10_000 })
      if (result.error) throw result.error
      expect(result.signal).toBeNull()
      return { status: result.status, output: result.stdout + result.stderr }
    }
    it('accepts a populated report', async () => {
      const { status, output } = await check('TN:\nSF:src/index.ts\nend_of_record\n')
      expect(status, output).toBe(0)
    })
    it.each([['missing', undefined], ['empty', '']] as const)('fails on an %s report and names it', async (_kind, report) => {
      const { status, output } = await check(report)
      expect(status).not.toBe(0)
      expect(output).toContain('coverage/lcov.info')
    })
    it('fails on a nonempty report with no source record and names it', async () => {
      const { status, output } = await check('TN:\nend_of_record\n')
      expect(status).not.toBe(0)
      expect(output).toContain('coverage/lcov.info')
    })
  })
})
