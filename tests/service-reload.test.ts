import { Context, Service } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'

/*
 * A Cordis `_reload` re-runs a plugin body on the *same* fiber and does not dispose the services that body
 * provided — `_reload` copies the previous store into the new generation. So a body that registered a
 * service on every run threw `service "…" has been registered`, the activation failed, and an in-place
 * plugin update needed a DSH restart. These tests pin the registration contract the plugin now follows:
 * provide once, then retarget.
 *
 * They use the real framework, because the failure is a framework behaviour: a hand-written fake would
 * reproduce whatever the test assumed instead of what Cordis does.
 */

class ProbeService extends Service {
  private sink: ((value: string) => string) | undefined

  constructor(ctx: Context) {
    super(ctx, 'probeService')
  }

  useSink(sink: (value: string) => string): void {
    this.sink = sink
  }

  call(value: string): string {
    const sink = this.sink
    if (sink === undefined) throw new Error('probe_unavailable')
    return sink(value)
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    probeService: ProbeService
  }
}

/** Run one turn of the injected plugin body, with an injectable dependency to force a reload. */
async function withReloadablePlugin(
  register: (ctx: Context, run: number) => void,
): Promise<{ runs: number; failure: string }> {
  const ctx = new Context()
  let dependency: (() => void) | undefined
  let runs = 0

  const provideDependency = (): void => {
    if (dependency === undefined) dependency = ctx.provide('probeDependency', { ready: true })
  }
  const withdrawDependency = (): void => {
    if (dependency !== undefined) {
      dependency()
      dependency = undefined
    }
  }

  const plugin = {
    name: 'probe',
    inject: ['probeDependency'],
    apply: (context: Context): void => {
      runs += 1
      register(context, runs)
    },
  }

  provideDependency()
  await ctx.plugin(plugin)

  // Withdrawing and re-providing the injected service is what makes the body run again.
  withdrawDependency()
  provideDependency()
  await new Promise(resolve => { setTimeout(resolve, 60) })

  let failure = ''
  try {
    await ctx.plugin(plugin)
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error)
  } finally {
    await ctx.fiber.dispose()
  }
  return { runs, failure }
}

describe('a service registered by a plugin body survives an injected reload', () => {
  it('fails when the body registers unconditionally, which is the behaviour that forced a restart', async () => {
    // Reverse control: this is what the plugin used to do. If a future change removes the guard, the
    // regression shows up here rather than only on a user's machine after an update.
    const { runs, failure } = await withReloadablePlugin(context => {
      new ProbeService(context)
    })
    expect(runs).toBeGreaterThan(1)
    expect(failure).toMatch(/has been registered/u)
  })

  it('reuses the registration and retargets it to the newest run', async () => {
    const { runs, failure } = await withReloadablePlugin((context, run) => {
      const existing = context.reflect.get('probeService') as ProbeService | undefined
      const service = existing ?? new ProbeService(context)
      service.useSink(value => `${value}#${String(run)}`)
    })

    expect(failure).toBe('')
    expect(runs).toBeGreaterThan(1)
  })

  it('hands the reopened plugin the newest sink, not the one from the first run', async () => {
    const ctx = new Context()
    let dependency: (() => void) | undefined
    let run = 0

    const provideDependency = (): void => {
      if (dependency === undefined) dependency = ctx.provide('probeDependency', { ready: true })
    }
    const withdrawDependency = (): void => {
      if (dependency !== undefined) {
        dependency()
        dependency = undefined
      }
    }

    const plugin = {
      name: 'probe',
      inject: ['probeDependency'],
      apply: (context: Context): void => {
        run += 1
        const existing = context.reflect.get('probeService') as ProbeService | undefined
        const service = existing ?? new ProbeService(context)
        service.useSink(value => `${value}#${String(run)}`)
      },
    }

    try {
      provideDependency()
      await ctx.plugin(plugin)
      expect(ctx.probeService.call('a')).toBe('a#1')

      withdrawDependency()
      provideDependency()
      await new Promise(resolve => { setTimeout(resolve, 60) })
      await ctx.plugin(plugin)

      // The registration is the same object, but its sink must be the latest run's.
      expect(ctx.probeService.call('b')).toBe(`b#${String(run)}`)
      expect(run).toBeGreaterThan(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
