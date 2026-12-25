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

/** The lanes of every workflow that reads a path selection. */
function selectionLanes(document: Workflow): { id: string; flag: string; condition: string }[] {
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
      '0.1.7-rc.2', '0.2.0-rc.2', '0.2.1-rc.3', '0.2.1-rc.5', '0.2.2-rc.1', '0.2.2-rc.2', '0.2.2-rc.3',
      '0.2.3-alpha.2', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4',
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

describe('the scheduled sweep', () => {
  it('validates the requested DSH versions before the matrix is built', async () => {
    const scheduled = await workflow('ci-matrix-schedule')
    const validate = scheduled.jobs['validate-versions']!
    const sweep = scheduled.jobs['scheduled-matrix']!
    // The matrix is built from the versions the validation accepted, so the
    // sweep waits for that validation and reads its output.
    expect(sweep.needs).toContain('validate-versions')
    expect(String(sweep.strategy!.matrix!.dsh)).toContain('needs.validate-versions.outputs.versions')
    // The validation refuses a request that is not a list of version numbers.
    // The sweep never sees such a request: the validation fails first, and
    // the sweep is skipped with it.
    expect(validate.steps.some(step => (step.run ?? '').includes('scripts/validate-dsh-version-list.mjs'))).toBe(true)
    expect(validate.outputs?.versions).toContain('steps.validate.outputs.versions')
    // A sweep without a request still covers every version.
    expect(versions(sweep.strategy!.matrix!.dsh)).toHaveLength(12)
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
    const describe_ = (job: typeof sweep, scheduled: boolean) => job.steps.map(step => ({
      name: step.name ?? '',
      run: step.run ?? '',
      // The sweep writes the DSH runtime cache from a scheduled run only, so
      // its save step carries one extra guard the pull request lane has no use
      // for. The guard is asserted in its own test below.
      if: scheduled && step.name === 'Save the DSH runtime of this version'
        ? (step.if ?? '').replace(" && github.event_name == 'schedule'", '')
        : (step.if ?? ''),
      uses: step.uses ?? '',
      with: JSON.stringify(step.with ?? {}),
      env: JSON.stringify(step.env ?? {}),
    }))
    // The sweep checks out the candidate commit itself; every other step is the
    // step of the pull request lane, in the same order and with the same
    // conditions.
    const sweepSteps = describe_(sweep, true).filter(step => step.name !== 'Verify the candidate commit')
    expect(sweepSteps.slice(1)).toEqual(describe_(pullRequest, false).slice(1))
  })

  it('writes the DSH runtime cache from a scheduled run only', async () => {
    const scheduled = await workflow('ci-matrix-schedule')
    const sweep = scheduled.jobs['scheduled-matrix']!
    const save = sweep.steps.find(step => step.name === 'Save the DSH runtime of this version')
    expect(save?.uses).toContain('actions/cache/save@')
    // A dispatched run may check out a candidate commit that never reached
    // main, and the pull request lane restores this same key: a write from a
    // dispatched run would hand that candidate's runtime to later pull requests.
    expect(save?.if).toBe("steps.dsh-runtime-cache.outputs.cache-hit != 'true' && github.event_name == 'schedule'")
    // A dispatched run still restores the cache: reading it is safe.
    const restore = sweep.steps.find(step => step.name === 'Restore the DSH runtime of this version')
    expect(restore?.uses).toContain('actions/cache/restore@')
    expect(restore?.if).toBeUndefined()
    // The pull request lane keeps its own cache write: that cache is scoped to
    // the pull request ref.
    const { jobs } = await workflow('ci')
    const pullSave = jobs['mobile-client-boot']!.steps.find(step => step.name === 'Save the DSH runtime of this version')
    expect(pullSave?.if).toBe("steps.dsh-runtime-cache.outputs.cache-hit != 'true'")
  })
})
