import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { FunnelController, parseFunnelEvent } from '../src/funnel.js'

describe('Funnel sidecar protocol', () => {
  it('accepts only the two official Funnel setup actions', () => {
    expect(parseFunnelEvent(JSON.stringify({
      version: 1,
      type: 'error',
      code: 'funnel_permission_required',
      url: 'https://tailscale.com/s/no-funnel',
    }))).toEqual({
      version: 1,
      type: 'error',
      code: 'funnel_permission_required',
      url: 'https://tailscale.com/s/no-funnel',
    })

    expect(() => parseFunnelEvent(JSON.stringify({
      version: 1,
      type: 'error',
      code: 'funnel_permission_required',
      url: 'https://example.com/enable',
    }))).toThrow('invalid_sidecar_protocol')

    expect(parseFunnelEvent(JSON.stringify({
      version: 1,
      type: 'error',
      code: 'funnel_https_required',
      url: 'https://login.tailscale.com/admin/feature/funnel?node=node-1',
    }))).toEqual({
      version: 1,
      type: 'error',
      code: 'funnel_https_required',
      url: 'https://login.tailscale.com/admin/feature/funnel?node=node-1',
    })
  })

  it('keeps ordinary sidecar failures free of setup links', () => {
    expect(parseFunnelEvent(JSON.stringify({
      version: 1,
      type: 'error',
      code: 'funnel_start_failed',
    }))).toEqual({ version: 1, type: 'error', code: 'funnel_start_failed' })
  })
})

describe('FunnelController lifecycle', () => {
  it('does not spawn a sidecar or publish a gateway when closed while initialize is awaiting store load', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-funnel-close-'))
    try {
      const executable = join(root, 'tailscale-funnel')
      await writeFile(executable, 'stub')
      let resolveLoad!: (value: { version: 1; enabled: boolean }) => void
      const loadPromise = new Promise<{ version: 1; enabled: boolean }>(resolve => { resolveLoad = resolve })
      const load = vi.fn(() => loadPromise)
      const spawnProcess = vi.fn()
      const controller = new FunnelController({
        store: { load, save: vi.fn(async () => {}) },
        executable,
        stateDirectory: join(root, 'funnel'),
        ownedRoot: root,
        hostname: 'test-host',
        createGateway: vi.fn(),
        spawnProcess,
      })

      const init = controller.initialize()
      await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1))
      await new Promise<void>(resolve => setImmediate(resolve))
      const closing = controller.close()
      resolveLoad({ version: 1, enabled: true })
      await Promise.all([init, closing])

      expect(spawnProcess).not.toHaveBeenCalled()
      expect(controller.gateway()).toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
