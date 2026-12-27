import { describe, expect, it } from 'vitest'
import { hasUpstreamBrowsePicker, installMobileDirectoryPicker } from '../src/mobile-directory-picker.js'

/** The DSH boot graph shape the client runtime publishes on every page. */
function view(entries: { id: string }[]): object {
  return { __DSH_BOOT__: { entries } }
}

describe('upstream browse picker detection', () => {
  it('recognises DSH\'s own browse surface', () => {
    expect(hasUpstreamBrowsePicker(view([{ id: '@deepseek-ai/dsh-client-ui-directory-picker-browse' }]))).toBe(true)
  })

  it('uses the advertised backend when the adaptive host loads both factories', () => {
    const graph = view([
      { id: '@deepseek-ai/dsh-client-ui-directory-picker-browse' },
      { id: '@deepseek-ai/dsh-client-ui-directory-picker-native' },
      { id: '@deepseek-ai/dsh-host-directory-picker-auto' },
    ])
    expect(hasUpstreamBrowsePicker({ ...graph, __DSH_DIRECTORY_PICKER_BACKEND__: { kind: 'browse' } })).toBe(true)
    expect(hasUpstreamBrowsePicker({ ...graph, __DSH_DIRECTORY_PICKER_BACKEND__: { kind: 'native' } })).toBe(false)
    expect(hasUpstreamBrowsePicker(graph)).toBe(false)
  })

  it('ignores the native surface, which a remote browser cannot open', () => {
    expect(hasUpstreamBrowsePicker(view([{ id: '@deepseek-ai/dsh-client-ui-directory-picker-native' }]))).toBe(false)
  })

  it('ignores a page without a published boot graph', () => {
    expect(hasUpstreamBrowsePicker({})).toBe(false)
  })

  it('ignores unrelated entries', () => {
    expect(hasUpstreamBrowsePicker(view([{ id: '@deepseek-ai/dsh-api-gateway' }, { id: 'dsh-mobile' }]))).toBe(false)
  })

  it('does not mistake a community wrapper for the real upstream surface', () => {
    expect(hasUpstreamBrowsePicker(view([{ id: 'community/dsh-client-ui-directory-picker-browse-wrapper' }]))).toBe(false)
  })

  it('ignores malformed boot entries without crashing the Mobile page', () => {
    expect(hasUpstreamBrowsePicker({ __DSH_BOOT__: null })).toBe(false)
    expect(hasUpstreamBrowsePicker({ __DSH_BOOT__: { entries: 'browse' } })).toBe(false)
    expect(hasUpstreamBrowsePicker({ __DSH_BOOT__: { entries: [null, 1, {}] } })).toBe(false)
  })
})

describe('dedicated Mobile directory picker', () => {
  const legacy = ['sidebar.workspaces.directoryFlow', 'conversation.hero.workspace.directoryFlow', 'workspace.picker.directoryFlow']
  const edit = 'workspace.dialogs.directoryFlow'

  function fixture(failAt?: string) {
    let styled = false
    const doc = {
      createElement: () => ({ dataset: {}, remove() { styled = false } }),
      head: { append() { styled = true } },
    } as unknown as Document
    const active = new Set<string>()
    const watchers = new Map<string, () => void>()
    const slots: Parameters<typeof installMobileDirectoryPicker>[0]['slots'] = {
      inject(name, mount) {
        if (name === failAt) throw new Error('setup failed')
        let remove: (() => void) | undefined
        const declare = () => { remove = mount() }
        if (legacy.includes(name)) declare()
        watchers.set(name, declare)
        return () => { watchers.delete(name); remove?.() }
      },
      register({ name, id, priority }) {
        expect(id).toBe('dsh-mobile-directory-picker')
        expect(priority).toBe(-1)
        active.add(name)
        return () => { active.delete(name) }
      },
    }
    return { active, watchers, styled: () => styled, install: () => installMobileDirectoryPicker({ slots }, doc) }
  }

  it('keeps older flows live while waiting for Edit workspace and removes all four on unload', async () => {
    const picker = fixture()
    const stop = picker.install()
    expect(picker.active).toEqual(new Set(legacy))
    picker.watchers.get(edit)!()
    expect(picker.active).toEqual(new Set([...legacy, edit]))
    await stop()
    expect(picker.active.size).toBe(0)
    expect(picker.watchers.size).toBe(0)
    expect(picker.styled()).toBe(false)
  })

  it('rolls back earlier registrations if a later injection fails', () => {
    const picker = fixture(edit)
    expect(picker.install).toThrow('setup failed')
    expect(picker.active.size).toBe(0)
    expect(picker.watchers.size).toBe(0)
    expect(picker.styled()).toBe(false)
  })
})
