import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FunnelController, type FunnelControllerOptions, type FunnelStatus } from '../src/funnel.js'
import type { MobileAccessControlState } from '../src/control.js'

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/** A controller over a throwaway state root, with a stubbable spawn. */
async function controllerWith(
  spawnProcess: FunnelControllerOptions['spawnProcess'],
  statuses: FunnelStatus[],
): Promise<FunnelController> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-funnel-spawn-'))
  roots.push(root)
  const executable = join(root, 'sidecar.exe')
  await writeFile(executable, 'placeholder')
  await mkdir(join(root, 'tailscale'))

  let saved: MobileAccessControlState = { version: 1, enabled: false }
  return new FunnelController({
    store: {
      load: async () => saved,
      save: async (state: MobileAccessControlState) => { saved = state },
    },
    executable,
    stateDirectory: join(root, 'tailscale'),
    ownedRoot: root,
    hostname: 'fixture',
    createGateway: async () => {
      throw new Error('the gateway must not be created when the sidecar cannot start')
    },
    onStatus: status => { statuses.push(status) },
    ...(spawnProcess === undefined ? {} : { spawnProcess }),
  })
}

describe('a sidecar that cannot be spawned', () => {
  /**
   * A synchronous throw from `spawn`, which is what Windows produces for a file that exists but cannot be
   * executed. Injected rather than provoked from the file system: on POSIX the same input is an asynchronous
   * `error` event, so the guarded branch would never run and a real-spawn test could not fail on the ubuntu CI
   * lane even if the guard were deleted.
   */
  it('reports the failure instead of throwing out of setEnabled', async () => {
    const statuses: FunnelStatus[] = []
    const thrown = Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' })
    const fake = vi.fn(() => { throw thrown })
    const controller = await controllerWith(fake, statuses)

    try {
      await controller.initialize()
      // Before the guard this rejected with the raw spawn error instead of settling.
      await controller.setEnabled(true)

      // The fake must actually have been used: if the injection were silently broken, the real spawn would
      // take over and on POSIX its asynchronous error would still produce the same final state, so the
      // assertions below would pass while the guarded branch was never reached.
      expect(fake).toHaveBeenCalled()
      const [executable, args] = fake.mock.calls[0] as unknown as [string, string[]]
      expect(executable).toContain('sidecar.exe')
      expect(args).toEqual(['--state-dir', expect.any(String), '--hostname', 'fixture'])

      // The failure is published through the controller's own queue, so the assertion waits for the reported
      // state rather than assuming it is synchronous.
      await vi.waitFor(() => {
        expect(controller.status().state).toBe('error')
        expect(controller.status().errorCode).toBe('sidecar_launch_failed')
      })
      expect(statuses.at(-1)?.errorCode).toBe('sidecar_launch_failed')
    } finally {
      await controller.close()
    }
  })

  /**
   * The real thing, as an integration check of the fake above: whatever this platform does with a file that is
   * not a program, the outcome must be a reported error state rather than an exception.
   */
  it('reports a real failure of a file that is not a program', async () => {
    const statuses: FunnelStatus[] = []
    const controller = await controllerWith(undefined, statuses)

    try {
      await controller.initialize()
      await controller.setEnabled(true)

      await vi.waitFor(() => {
        expect(controller.status().state).toBe('error')
      })
      expect(controller.status().errorCode).toBeTypeOf('string')
    } finally {
      await controller.close()
    }
  })
})
