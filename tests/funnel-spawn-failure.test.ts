import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FunnelController, type FunnelStatus } from '../src/funnel.js'
import type { MobileAccessControlState } from '../src/control.js'

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/**
 * A sidecar that exists but cannot be executed must be reported, not thrown.
 *
 * Measured on Windows: `spawn` throws *synchronously* with `UNKNOWN` when the target is a file that is not a
 * valid executable, while a missing target arrives as an `ENOENT` error event. The controller attaches its
 * `error` listener after the call, so the synchronous case escaped as an uncaught exception and the panel only
 * ever showed a generic "Tailscale unavailable" with no reason.
 *
 * On POSIX the same input produces an error event instead, so the assertion is on the reported outcome rather
 * than on which internal branch produced it.
 */
describe('a sidecar that cannot be spawned', () => {
  it('reports the launch failure instead of throwing out of setEnabled', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-funnel-spawn-'))
    roots.push(root)
    const executable = join(root, 'sidecar.exe')
    // Exists, and is not a program.
    await writeFile(executable, 'this is not an executable')
    await mkdir(join(root, 'tailscale'))

    const statuses: FunnelStatus[] = []
    let saved: MobileAccessControlState = { version: 1, enabled: false }
    const controller = new FunnelController({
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
    })

    try {
      await controller.initialize()
      // Before the guard this rejected with the raw spawn error instead of settling.
      await controller.setEnabled(true)

      // The failure is published through the controller's own queue, as the `error` event path already does,
      // so the assertion waits for the reported state rather than assuming it is synchronous.
      await vi.waitFor(() => {
        expect(controller.status().state).toBe('error')
        expect(controller.status().errorCode).toBe('sidecar_launch_failed')
      })
      expect(statuses.at(-1)?.errorCode).toBe('sidecar_launch_failed')
    } finally {
      await controller.close()
    }
  })
})
