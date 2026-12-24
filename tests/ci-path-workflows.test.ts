import { readFile } from 'node:fs/promises'
import { load } from 'js-yaml'
import { describe, expect, it } from 'vitest'

interface Workflow {
  readonly on: Readonly<Record<string, unknown>>
  readonly jobs: Readonly<Record<string, {
    readonly name?: string
    readonly if?: string
    readonly needs?: string | readonly string[]
    readonly outputs?: Readonly<Record<string, string>>
    readonly 'timeout-minutes'?: number
    readonly strategy?: { readonly matrix: Readonly<Record<string, unknown>> }
    readonly steps: readonly { readonly name?: string; readonly run?: string; readonly if?: string }[]
  }>>
}

async function workflow(name: string): Promise<Workflow> {
  return load(await readFile(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8')) as Workflow
}

describe('the path selection in CI', () => {
  it('runs the selection unconditionally under a name no required check uses', async () => {
    const { jobs } = await workflow('ci')
    const select = jobs.select!
    expect(select.if).toBeUndefined()
    expect(select.needs).toBeUndefined()
    expect(select.name).toBe('CI path selection')
    const names = Object.values(jobs).map(job => job.name).filter((name): name is string => name !== undefined)
    // The selection reports under a name that is not a required check name.
    const required = ['Current DSH frontend contract', 'Android', 'Gateway (${{ matrix.os }}, Node ${{ matrix.node }})']
    for (const name of required) expect(names).toContain(name)
    expect(required).not.toContain(select.name!)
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
      for (const [id, job] of Object.entries(jobs)) {
        const flag = /needs\.select\.outputs\['([^']+)'\]/u.exec(job.if ?? '')?.[1]
        if (flag === undefined) continue
        expect(job.if, id).toContain(`needs.select.outputs['${flag}'] != 'false'`)
        expect(job.if, id).not.toContain(`needs.select.outputs['${flag}'] == 'true'`)
        // The selection itself never decides: a failed selection runs the lane.
        expect(job.if, id).toContain("needs.select.result != 'success'")
      }
    }
  })

  it('keeps every DSH version of the browser boot matrix', async () => {
    const { jobs } = await workflow('ci')
    expect(jobs['mobile-client-boot']!.strategy!.matrix.dsh).toEqual([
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

/** The DSH versions of a matrix, whether they are a list or a matrix expression. @param {unknown} matrix The matrix of a job. */
function versions(matrix: unknown): string[] {
  if (Array.isArray(matrix)) return [...matrix] as string[]
  const match = /(\[[^\]]+\])/u.exec(String(matrix))
  if (match === null) throw new Error('The matrix does not list its versions')
  return JSON.parse(match[1]!) as string[]
}

describe('the scheduled sweep', () => {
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
    expect(versions(sweep.strategy!.matrix.dsh)).toEqual(versions(pullRequest.strategy!.matrix.dsh))
    const describe_ = (job: typeof sweep) => job.steps.map(step => ({ name: step.name ?? '', run: step.run ?? '', if: step.if ?? '' }))
    // The sweep checks out the candidate commit itself; every other step is the
    // step of the pull request lane, in the same order and with the same
    // conditions.
    const sweepSteps = describe_(sweep).filter(step => step.name !== 'Verify the candidate commit')
    expect(sweepSteps.slice(1)).toEqual(describe_(pullRequest).slice(1))
  })
})
