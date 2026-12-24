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
