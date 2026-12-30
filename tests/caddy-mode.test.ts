import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createVolatileRemoteControlStore, JsonOriginModeStore, ManagedOriginController, type OriginModeState } from '../src/managed-origin.js'
import type { MobileAccessControlState, MobileAccessControlStore } from '../src/control.js'
import type { RemoteProviderController } from '../src/remote.js'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
function controller(name: string, events: string[]): RemoteProviderController {
  let enabled = false
  return { initialize: async () => { events.push(name + ':init') }, gateway: () => undefined,
    status: () => ({ enabled, state: enabled ? 'ready' : 'off' }),
    setEnabled: async value => { events.push(name + ':' + String(value)); enabled = value; return { enabled, state: value ? 'ready' : 'off' } },
    reconnect: async () => { events.push(name + ':reconnect'); enabled = true; return { enabled, state: 'ready' } },
    reset: async () => { enabled = false; return { enabled, state: 'off' } }, close: async () => { events.push(name + ':close'); enabled = false },
  }
}

class RecordingControlStore implements MobileAccessControlStore {
  state: MobileAccessControlState
  fail = false

  constructor(private readonly events: string[], enabled: boolean) {
    this.state = { version: 1, enabled }
  }

  async load(): Promise<MobileAccessControlState> { return this.state }
  async save(state: MobileAccessControlState): Promise<void> {
    this.events.push('store:' + String(state.enabled))
    if (this.fail) throw new Error('state write failed')
    this.state = Object.freeze({ ...state })
  }
}

describe('origin upstream ownership', () => {
  it('does not start a superseded managed intent queued before an external request', async () => {
    const events: string[] = []
    const store = createVolatileRemoteControlStore(); await store.save({ version: 1, enabled: true })
    const managed = Object.assign(controller('managed', events), { cancelPendingStart: vi.fn() })
    const wrapper = new ManagedOriginController({ store, external: controller('external', events), managed,
      modeStore: { load: async () => ({ version: 1, mode: 'external' }), save: async () => {} } })
    cleanups.push(() => wrapper.close()); await wrapper.initialize()
    const starting = wrapper.selectMode('managed')
    const switching = wrapper.selectMode('external')
    await Promise.all([starting, switching])
    expect(events).not.toContain('managed:true')
    expect(wrapper.status()).toMatchObject({ mode: 'external', enabled: true, state: 'ready' })
    expect(managed.cancelPendingStart).toHaveBeenCalledOnce()
  })

  it('restarts managed when an external intent cancels an already admitted managed probe', async () => {
    const events: string[] = []
    const entered = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>()
    const store = createVolatileRemoteControlStore(); await store.save({ version: 1, enabled: true })
    const managed = Object.assign(controller('managed', events), { cancelPendingStart: () => release.resolve() })
    const enable = managed.setEnabled
    let starts = 0
    managed.setEnabled = async value => {
      if (value && ++starts === 1) { entered.resolve(); await release.promise; return { enabled: true, state: 'error' } }
      return enable(value)
    }
    const wrapper = new ManagedOriginController({ store, external: controller('external', events), managed,
      modeStore: { load: async () => ({ version: 1, mode: 'external' }), save: async () => {} } })
    cleanups.push(() => wrapper.close()); await wrapper.initialize()
    const starting = wrapper.selectMode('managed')
    try {
      await entered.promise
      await Promise.all([wrapper.selectMode('external'), wrapper.selectMode('managed'), starting])
      expect(starts).toBe(2)
      expect(wrapper.status()).toMatchObject({ mode: 'managed', state: 'ready' })
    } finally { release.resolve() }
  })

  it('retries managed after external disable fails to persist following cancellation', async () => {
    const events: string[] = []
    const store = createVolatileRemoteControlStore(); await store.save({ version: 1, enabled: true })
    const managed = Object.assign(controller('managed', events), { cancelPendingStart: () => {} })
    const wrapper = new ManagedOriginController({ store, external: controller('external', events), managed,
      modeStore: { load: async () => ({ version: 1, mode: 'managed' }), save: async () => {} } })
    cleanups.push(() => wrapper.close()); await wrapper.initialize()
    const enable = managed.setEnabled
    managed.setEnabled = vi.fn(async value => { if (!value) throw new Error('write failed'); return enable(value) })
    await expect(wrapper.selectMode('external')).rejects.toThrow('write failed')
    await wrapper.selectMode('managed')
    expect(managed.setEnabled).toHaveBeenLastCalledWith(true)
    expect(wrapper.status()).toMatchObject({ mode: 'managed', state: 'ready' })
    managed.setEnabled = enable
  })

  it.each(['enable', 'reconnect'] as const)('does not start managed after external supersedes a pending wrapper %s write', async action => {
    const events: string[] = []
    const entered = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>()
    const store = createVolatileRemoteControlStore()
    const wrapper = new ManagedOriginController({ store, external: controller('external', events), managed: controller('managed', events),
      modeStore: { load: async () => ({ version: 1, mode: 'managed' }), save: async () => {} } })
    cleanups.push(() => wrapper.close()); await wrapper.initialize()
    const save = store.save
    store.save = async state => { if (state.enabled) { entered.resolve(); await release.promise }; await save(state) }
    const starting = action === 'enable' ? wrapper.setEnabled(true) : wrapper.reconnect()
    let switching: ReturnType<typeof wrapper.selectMode> | undefined
    try {
      await entered.promise
      switching = wrapper.selectMode('external')
    } finally { release.resolve() }
    await Promise.all([starting, switching])
    expect(events).not.toContain('managed:true')
    expect(events).not.toContain('managed:reconnect')
    expect(wrapper.status()).toMatchObject({ mode: 'external', state: 'ready' })
  })

  it('preserves the latest managed intent after external intent supersedes an earlier start', async () => {
    const events: string[] = []
    const store = createVolatileRemoteControlStore(); await store.save({ version: 1, enabled: true })
    const wrapper = new ManagedOriginController({ store, external: controller('external', events), managed: controller('managed', events),
      modeStore: { load: async () => ({ version: 1, mode: 'external' }), save: async () => {} } })
    cleanups.push(() => wrapper.close()); await wrapper.initialize()
    await Promise.all([wrapper.selectMode('managed'), wrapper.selectMode('external'), wrapper.selectMode('managed')])
    expect(events.filter(event => event === 'managed:true')).toHaveLength(1)
    expect(wrapper.status()).toMatchObject({ mode: 'managed', enabled: true, state: 'ready' })
  })
  it('defaults to external mode without writing existing settings or changing other providers', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-mobile-caddy-mode-')); cleanups.push(() => rm(root, { recursive: true, force: true }))
    const modeStore = new JsonOriginModeStore(join(root, 'upstream.json'))
    expect(await modeStore.load()).toEqual({ version: 1, mode: 'external' })
    const events: string[] = []; const controlStore = createVolatileRemoteControlStore(); await controlStore.save({ version: 1, enabled: true })
    const wrapper = new ManagedOriginController({ modeStore, store: controlStore, external: controller('external', events), managed: controller('managed', events) })
    cleanups.push(() => wrapper.close()); await wrapper.initialize()
    expect(wrapper.status()).toMatchObject({ enabled: true, state: 'ready', mode: 'external' })
    expect(events).toEqual(['external:init', 'managed:init', 'external:false', 'managed:false', 'external:true'])
    await expect(readFile(join(root, 'upstream.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    await wrapper.selectMode('managed')
    expect(events.slice(-2)).toEqual(['external:false', 'managed:true'])
    expect(await modeStore.load()).toEqual({ version: 1, mode: 'managed' })
    await wrapper.setEnabled(false); expect(wrapper.status().enabled).toBe(false)
  })
  it('restores the previous mode on a persistence failure', async () => {
    const events: string[] = []; const store = createVolatileRemoteControlStore(); await store.save({ version: 1, enabled: true })
    const wrapper = new ManagedOriginController({ store, external: controller('external', events), managed: controller('managed', events),
      modeStore: { load: async () => ({ version: 1, mode: 'external' }), save: async () => { throw new Error('write failed') } } })
    cleanups.push(() => wrapper.close()); await wrapper.initialize()
    await expect(wrapper.selectMode('managed')).rejects.toThrow('write failed')
    expect(wrapper.status()).toMatchObject({ enabled: true, mode: 'external', state: 'ready' })
    expect(events.slice(-2)).toEqual(['external:false', 'external:true'])
  })
  it('stops both children when activation fails and never revives the unselected child', async () => {
    const events: string[] = []; let mode: OriginModeState = { version: 1, mode: 'external' }
    const managed = controller('managed', events)
    const enable = managed.setEnabled
    managed.setEnabled = vi.fn(async value => { if (value) throw new Error('start failed'); return enable(value) })
    const store = createVolatileRemoteControlStore(); await store.save({ version: 1, enabled: true })
    const wrapper = new ManagedOriginController({ store, external: controller('external', events), managed,
      modeStore: { load: async () => mode, save: async value => { mode = value } } })
    cleanups.push(() => wrapper.close()); await wrapper.initialize()
    await expect(wrapper.selectMode('managed')).rejects.toThrow('start failed')
    expect(events.slice(-2)).toEqual(['external:false', 'managed:false'])
    expect(wrapper.mode()).toBe('managed'); expect(wrapper.gateway()).toBeUndefined()
  })

  it.each(['external', 'managed'] as const)('persists disable before stopping both %s children and preserves a running origin when saving fails', async mode => {
    const events: string[] = []
    const store = new RecordingControlStore(events, true)
    const wrapper = new ManagedOriginController({ store,
      external: controller('external', events), managed: controller('managed', events),
      modeStore: { load: async () => ({ version: 1, mode }), save: async () => {} } })
    cleanups.push(() => wrapper.close()); await wrapper.initialize(); events.splice(0)

    store.fail = true
    await expect(wrapper.setEnabled(false)).rejects.toThrow('state write failed')
    expect(events).toEqual(['store:false'])
    expect(wrapper.status()).toMatchObject({ enabled: true, state: 'ready', mode })

    events.splice(0); store.fail = false
    await wrapper.setEnabled(false)
    expect(events).toEqual(['store:false', 'external:false', 'managed:false'])
    expect(wrapper.status()).toMatchObject({ enabled: false, state: 'off', mode })
  })

  it.each(['external', 'managed'] as const)('persists reconnect before stopping both %s children and allows retry after a save failure', async mode => {
    const events: string[] = []
    const store = new RecordingControlStore(events, true)
    const wrapper = new ManagedOriginController({ store,
      external: controller('external', events), managed: controller('managed', events),
      modeStore: { load: async () => ({ version: 1, mode }), save: async () => {} } })
    cleanups.push(() => wrapper.close()); await wrapper.initialize(); events.splice(0)

    store.fail = true
    await expect(wrapper.reconnect()).rejects.toThrow('state write failed')
    expect(events).toEqual(['store:true'])
    expect(wrapper.status()).toMatchObject({ enabled: true, state: 'ready', mode })

    events.splice(0); store.fail = false
    await wrapper.reconnect()
    expect(events).toEqual(['store:true', 'external:false', 'managed:false', mode + ':reconnect'])
    expect(wrapper.status()).toMatchObject({ enabled: true, state: 'ready', mode })
  })
})
