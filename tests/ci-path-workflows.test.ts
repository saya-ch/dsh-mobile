import { readFile } from 'node:fs/promises'
import { load } from 'js-yaml'
import { describe, expect, it } from 'vitest'

interface Step {
  readonly name?: string
  readonly run?: string
  readonly if?: string
  readonly uses?: string
  readonly with?: Readonly<Record<string, unknown>>
  readonly env?: Readonly<Record<string, unknown>>
}
interface Job {
  readonly name?: string
  readonly if?: string
  readonly needs?: string | readonly string[]
  readonly outputs?: Readonly<Record<string, string>>
  readonly 'timeout-minutes'?: number
  readonly strategy?: { readonly matrix?: Readonly<Record<string, unknown>> }
  readonly steps: readonly Step[]
}
interface Workflow {
  readonly on: Readonly<Record<string, unknown>>
  readonly jobs: Readonly<Record<string, Job>>
}

const REQUIRED_CONTEXTS = [
  'Android',
  'Current DSH frontend contract',
  'Gateway (ubuntu-latest, Node 22.19.0)',
  'Gateway (ubuntu-latest, Node 24.x)',
  'Gateway (windows-latest, Node 22.19.0)',
  'Gateway (windows-latest, Node 24.x)',
]

async function workflow(name: string): Promise<Workflow> {
  return load(await readFile(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8')) as Workflow
}

/** Replace the matrix expressions of a job name with the values of one matrix entry. */
function substitute(name: string, entry: Readonly<Record<string, unknown>>): string {
  return Object.entries(entry).reduce((text, [key, value]) => text.replaceAll(`\${{ matrix.${key} }}`, String(value)), name)
}

/** The values of a matrix entry: a list, a JSON list in an expression, or a single value. */
function matrixValues(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (typeof value === 'string') {
    const match = /(\[[^\]]+\])/u.exec(value)
    if (match !== null) return JSON.parse(match[1]!) as unknown[]
  }
  return [value]
}

/** The check context names a job reports, with its matrix expanded. */
function contextNames(job: Job): string[] {
  const name = job.name ?? ''
  const matrix = job.strategy?.matrix
  if (matrix === undefined) return [name]
  const include = matrix.include
  if (Array.isArray(include)) return include.map(entry => substitute(name, entry as Readonly<Record<string, unknown>>))
  const keys = Object.keys(matrix).filter(key => key !== 'include')
  const combinations = keys.reduce<Record<string, unknown>[]>((all, key) => {
    const values = matrixValues(matrix[key])
    return all.flatMap(entry => values.map(value => ({ ...entry, [key]: value })))
  }, [{}])
  return combinations.map(entry => substitute(name, entry))
}

/**
 * Whether a step runs a smoke test of the plugin: a smoke script, a smoke
 * command of package.json or the capture of the Mobile surfaces.
 * @param {Step} step The step to read.
 * @returns {boolean} Whether the step runs a smoke test.
 */
function isSmoke(step: Step): boolean {
  const run = step.run ?? ''
  return /\bnpm run smoke:/u.test(run) || /\bnode (?:\.\/)?scripts\/smoke-[^ ]+/u.test(run) || /\bnpm run capture:screenshots\b/u.test(run)
}

/** The lanes of every workflow that reads a path selection. */function selectionLanes(document: Workflow): { id: string; flag: string; condition: string }[] {
  const lanes: { id: string; flag: string; condition: string }[] = []
  for (const [id, job] of Object.entries(document.jobs)) {
    const flag = /needs\.select\.outputs\['([^']+)'\]/u.exec(job.if ?? '')?.[1]
    if (flag !== undefined) lanes.push({ id, flag, condition: job.if ?? '' })
  }
  return lanes
}

describe('the path selection in CI', () => {
  it('runs the selection unconditionally under a name no required check uses', async () => {
    const { jobs } = await workflow('ci')
    const select = jobs.select!
    expect(select.if).toBeUndefined()
    expect(select.needs).toBeUndefined()
    expect(select.name).toBe('CI path selection')
    const names = Object.values(jobs).flatMap(job => contextNames(job))
    // The selection reports under a name that is not a required check name.
    for (const name of REQUIRED_CONTEXTS) expect(names).toContain(name)
    expect(REQUIRED_CONTEXTS).not.toContain(select.name!)
    // The selection reaches the jobs through job outputs, not through a path filter.
    for (const job of ['needs-client-matrix', 'needs-push', 'needs-funnel-host', 'needs-iroh', 'needs-android-iroh-native']) {
      expect(Object.keys(select.outputs ?? {}), job).toContain(job)
    }
  })

  it('lets the optional lanes read the selection and keeps the required dependency', async () => {
    const { jobs } = await workflow('ci')
    for (const id of ['mobile-client-boot', 'push-packed-rc3', 'push-contract-platforms', 'cloudflared-macos']) {
      expect(jobs[id]!.needs, id).toEqual(['dsh-compatibility', 'select'])
      expect(jobs[id]!.if, id).toContain("needs.select.outputs[")
    }
    for (const id of ['funnel-host', 'iroh-host', 'android-iroh-native']) {
      expect(jobs[id]!.needs, id).toBe('select')
      expect(jobs[id]!.if, id).toContain("needs.select.outputs[")
    }
  })

  it('fails open when the selection output is missing', async () => {
    // A lane is skipped only when the selection says so. A missing output must
    // run the lane: the change would otherwise turn every optional check off.
    for (const name of ['ci', 'windows-client']) {
      const { jobs } = await workflow(name)
      for (const lane of selectionLanes({ jobs } as Workflow)) {
        expect(lane.condition, lane.id).toContain('!cancelled()')
        expect(lane.condition, lane.id).toContain(`needs.select.outputs['${lane.flag}'] != 'false'`)
        expect(lane.condition, lane.id).not.toContain(`needs.select.outputs['${lane.flag}'] == 'true'`)
        // The selection itself never decides: a failed selection runs the lane.
        expect(lane.condition, lane.id).toContain("needs.select.result != 'success'")
      }
    }
  })

  it('keeps every DSH version of the browser boot matrix', async () => {
    const { jobs } = await workflow('ci')
    expect(jobs['mobile-client-boot']!.strategy!.matrix!.dsh).toEqual([
      '0.2.1-rc.3', '0.2.1-rc.5', '0.2.2-rc.2', '0.2.2-rc.3',
      '0.2.3-alpha.2', '0.3.0-rc.2', '0.3.0-rc.4', '0.3.0-rc.5', '0.4.0-rc.1', '0.4.0-rc.2',
    ])
  })

  it('trims the Windows client lane by the changed paths', async () => {
    const { jobs } = await workflow('windows-client')
    const select = jobs.select!
    expect(select.if).toBeUndefined()
    expect(select.needs).toBeUndefined()
    // Its own name, so the two selection jobs never report the same check.
    expect(select.name).toBe('Windows client path selection')
    expect(jobs['windows-client']!.needs).toBe('select')
    expect(jobs['windows-client']!.if).toContain("needs.select.outputs['needs-windows-client']")
  })
})

describe('the check context names', () => {
  it('reports every job of every workflow under a name of its own', async () => {
    const seen = new Map<string, string>()
    for (const name of ['ci', 'windows-client', 'ci-matrix-schedule']) {
      const { jobs } = await workflow(name)
      for (const [id, job] of Object.entries(jobs)) {
        for (const context of contextNames(job)) {
          // A check context is the job name. Two jobs with the same name would
          // report the same check, and a required check would stop being
          // unambiguous.
          expect(seen.get(context), `${name}/${id} reports ${context} twice`).toBeUndefined()
          seen.set(context, `${name}/${id}`)
        }
      }
    }
    expect(seen.size).toBeGreaterThan(20)
  })

  it('keeps the six required names and lets no other job use them', async () => {
    const { jobs } = await workflow('ci')
    const reported = Object.values(jobs).flatMap(job => contextNames(job))
    for (const required of REQUIRED_CONTEXTS) expect(reported).toContain(required)
    const selections = Object.values(jobs).filter(job => job.name?.endsWith('path selection'))
    expect(selections).toHaveLength(1)
    for (const selection of selections) expect(REQUIRED_CONTEXTS).not.toContain(selection.name!)
  })
})

/** The DSH versions of a matrix, whether they are a list or a matrix expression. @param {unknown} matrix The matrix of a job. */
function versions(matrix: unknown): string[] {
  if (Array.isArray(matrix)) return [...matrix] as string[]
  const match = /(\[[^\]]+\])/u.exec(String(matrix))
  if (match === null) throw new Error('The matrix does not list its versions')
  return JSON.parse(match[1]!) as string[]
}

/** Read the version selectors used by the browser smoke steps without evaluating workflow code. */
function selectedVersions(condition: string): string[] {
  const equality = [...condition.matchAll(/matrix\.dsh == '([^']+)'/gu)].map(match => match[1]!)
  const lists = [...condition.matchAll(/fromJSON\('([^']+)'\)/gu)].flatMap(match => JSON.parse(match[1]!) as string[])
  return [...new Set([...equality, ...lists])]
}

describe('the scheduled sweep', () => {
  it.each(['ci', 'ci-matrix-schedule'])('%s keeps every smoke version selector inside the rolling window', async name => {
    const { jobs } = await workflow(name)
    const job = jobs[name === 'ci' ? 'mobile-client-boot' : 'scheduled-matrix']!
    const window = versions(job.strategy!.matrix!.dsh)
    expect(window).toHaveLength(10)
    expect(new Set(window).size).toBe(10)
    expect(window).not.toContain('0.3.0-rc.3')
    expect(window).toContain('0.4.0-rc.1')
    expect(window).toContain('0.4.0-rc.2')
    const conditionalSmokes = job.steps.filter(step => isSmoke(step) && step.if?.includes('matrix.dsh'))
    expect(conditionalSmokes.length).toBeGreaterThan(20)
    for (const step of conditionalSmokes) {
      const selected = selectedVersions(step.if!)
      expect(selected.length, step.name ?? step.run).toBeGreaterThan(0)
      for (const version of selected) expect(window, step.name ?? step.run).toContain(version)
      // The current release gets every era-sampled check that its preceding rc gets.
      if (selected.includes('0.4.0-rc.1')) expect(selected, step.name ?? step.run).toContain('0.4.0-rc.2')
    }
  })

  it('validates the requested DSH versions before the matrix is built', async () => {
    const scheduled = await workflow('ci-matrix-schedule')
    const validate = scheduled.jobs['validate-versions']!
    const sweep = scheduled.jobs['scheduled-matrix']!
    // The matrix is built from the versions the validation accepted, so the
    // sweep waits for that validation and reads its output.
    const validation = validate.steps.find(step => step.name === 'Validate the requested DSH versions')!
    expect(validation.env?.EXPECTED_SHA).toBe('${{ inputs.expected_sha }}')
    expect(validation.run).toContain('"$EXPECTED_SHA" == "$GITHUB_SHA"')
    expect(sweep.steps[0]?.with?.ref).toBe('${{ github.sha }}')
    expect(sweep.needs).toContain('validate-versions')
    expect(String(sweep.strategy!.matrix!.dsh)).toContain('needs.validate-versions.outputs.versions')
    // The validation refuses a request that is not a list of version numbers.
    // The sweep never sees such a request: the validation fails first, and
    // the sweep is skipped with it.
    expect(validate.steps.some(step => (step.run ?? '').includes('scripts/validate-dsh-version-list.mjs'))).toBe(true)
    expect(validate.outputs?.versions).toContain('steps.validate.outputs.versions')
    // A sweep without a request still covers every version.
    expect(versions(sweep.strategy!.matrix!.dsh)).toHaveLength(10)
  })

  it('installs the DSH version as data and not as the text of the script', async () => {
    for (const name of ['ci', 'ci-matrix-schedule']) {
      const { jobs } = await workflow(name)
      const job = name === 'ci' ? jobs['mobile-client-boot']! : jobs['scheduled-matrix']!
      const install = job.steps.find(step => step.name === 'Install DSH and pack the Mobile bundle')!
      // The version is a value the environment carries, so the script reads it
      // as a value instead of carrying it as text.
      expect(install?.env?.DSH_VERSION, name).toBe('${{ matrix.dsh }}')
      expect(install?.run, name).toContain('"@deepseek-ai/dsh@$DSH_VERSION"')
      expect(install?.run, name).not.toContain('${{ matrix.dsh }}')
    }
  })

  it('runs on the upstream main branch only and never on a pull request', async () => {
    const scheduled = await workflow('ci-matrix-schedule')
    expect(scheduled.on.pull_request).toBeUndefined()
    expect(scheduled.on.schedule).toBeDefined()
    expect(scheduled.on.workflow_dispatch).toBeDefined()
    const job = scheduled.jobs['scheduled-matrix']!
    expect(job.if).toContain("github.repository == 'saya-ch/dsh-mobile'")
    expect(job.if).toContain("github.ref == 'refs/heads/main'")
    // A check name of its own: the sweep never reports a required check.
    expect(job.name).toBe('Scheduled DSH Mobile browser boot (${{ matrix.dsh }})')
    expect(job['timeout-minutes']).toBeGreaterThan(0)
  })

  it('covers the same versions and the same steps as the pull request matrix', async () => {
    const { jobs } = await workflow('ci')
    const scheduled = await workflow('ci-matrix-schedule')
    const pullRequest = jobs['mobile-client-boot']!
    const sweep = scheduled.jobs['scheduled-matrix']!
    expect(versions(sweep.strategy!.matrix!.dsh)).toEqual(versions(pullRequest.strategy!.matrix!.dsh))
    // Every field of a step is compared: a copy that uses another action pin,
    // another input or another condition is a drift the lane would not catch.
    // The steps that are not shared. The sweep checks out the candidate commit
    // and verifies it, and it writes the DSH runtime cache at the end. Each of
    // them is asserted on its own.
    const ownStep = (step: Step): boolean => step.uses?.startsWith('actions/checkout@') === true
      || step.name === 'Verify the candidate commit'
      || step.name === 'Save the DSH runtime of this version'
    const describe_ = (job: typeof sweep) => job.steps.map(step => ({
      // A step without a name is named by the action or the command it runs.
      key: step.name ?? step.uses ?? step.run ?? '',
      own: ownStep(step),
      run: step.run ?? '',
      if: step.if ?? '',
      uses: step.uses ?? '',
      with: JSON.stringify(step.with ?? {}),
      env: JSON.stringify(step.env ?? {}),
    }))
    const sweepSteps = describe_(sweep).filter(step => !step.own)
    const pullSteps = describe_(pullRequest).filter(step => !step.own)
    // The comparison has to see the steps of the lane, or it proves nothing.
    expect(sweepSteps.length).toBeGreaterThan(20)
    // Every shared step of the sweep is the step of the pull request lane with
    // the same name, field for field.
    const pullByKey = new Map(pullSteps.map(step => [step.key, step]))
    // Every step of the lane has a name of its own: two steps that share one
    // would compare the wrong pair.
    expect(pullByKey.size).toBe(pullSteps.length)
    for (const step of sweepSteps) {
      const other = pullByKey.get(step.key)
      expect(other, step.key).toBeDefined()
      expect({ run: step.run, if: step.if, uses: step.uses, with: step.with, env: step.env }, step.key).toEqual({
        run: other!.run, if: other!.if, uses: other!.uses, with: other!.with, env: other!.env,
      })
    }
    // The order of the shared steps is the same in both lanes.
    expect(sweepSteps.map(step => step.key)).toEqual(pullSteps.map(step => step.key))
  })

  it('limits sweep cache writes to schedules and CI writes to successful jobs', async () => {
    const scheduled = await workflow('ci-matrix-schedule')
    const sweep = scheduled.jobs['scheduled-matrix']!
    const save = sweep.steps.find(step => step.name === 'Save the DSH runtime of this version')
    expect(save?.uses).toContain('actions/cache/save@')
    expect(save?.if).toContain("github.event_name == 'schedule'")
    // A cache that was restored is not written again.
    expect(save?.if).toContain("steps.dsh-runtime-cache.outputs.cache-hit != 'true'")
    // The write happens after the smokes, so it needs the steps before it to
    // have passed. The condition says so where a reader of the file looks for
    // it.
    expect(save?.if).toContain('success()')
    // A dispatched run still restores the cache: reading it is safe.
    const restore = sweep.steps.find(step => step.name === 'Restore the DSH runtime of this version')
    expect(restore?.uses).toContain('actions/cache/restore@')
    expect(restore?.if).toBeUndefined()
    // CI also runs on main pushes, where the cache is shared with future PRs.
    const { jobs } = await workflow('ci')
    const pullSave = jobs['mobile-client-boot']!.steps.find(step => step.name === 'Save the DSH runtime of this version')
    expect(pullSave?.if).toBe("success() && steps.dsh-runtime-cache.outputs.cache-hit != 'true'")
  })

  it.each(['ci', 'ci-matrix-schedule'])('%s writes the runtime cache after every smoke test', async name => {
    const { jobs } = await workflow(name)
    const sweep = jobs[name === 'ci' ? 'mobile-client-boot' : 'scheduled-matrix']!
    const save = sweep.steps.findIndex(step => step.name === 'Save the DSH runtime of this version')
    expect(save).toBeGreaterThan(-1)
    // The smokes are the steps that run one. The write has to come after every
    // one of them: a runtime that failed a smoke says nothing about the
    // version it was built for.
    const smokes = sweep.steps.map((step, index) => ({ step, index })).filter(({ step }) => isSmoke(step))
    expect(smokes.length).toBeGreaterThan(0)
    // The last smoke of the sweep is the one the write has to come after.
    expect(smokes.at(-1)!.step.name).toBe('Reject a packed bundle missing its companion')
    for (const { step, index } of smokes) expect(save, step.name ?? step.run).toBeGreaterThan(index)
  })
})
