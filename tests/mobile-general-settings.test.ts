import { describe, expect, it, vi } from 'vitest'
import {
  LEGACY_GENERAL_SETTINGS_ITEM_SLOT,
  MOBILE_SETTINGS_GROUP_ID,
  MOBILE_SETTINGS_GROUP_ORDER,
  MOBILE_SETTINGS_GROUP_SLOT,
  MOBILE_SETTINGS_ITEM_SLOT,
  installMobileGeneralSettingsGroup,
  registerMobileGeneralSetting,
  type MobileSettingsSlotRegisterOptions,
  type MobileSettingsSlots,
} from '../src/mobile-general-settings.js'

function createFakeSlots(declaredInitially: readonly string[]) {
  type Injection = { cb: () => () => void; cleanup?: (() => void) | undefined }
  const declared = new Set(declaredInitially)
  const registered = new Map<string, { options: MobileSettingsSlotRegisterOptions; component: (props: unknown) => unknown }>()
  const injectCallbacks = new Map<string, Set<Injection>>()
  const calls: string[] = []

  // Like SlotRegistry, retire a failed setup; unreturned registrations still need cleanup.
  function activate(entry: Injection, callbacks: Set<Injection>): void {
    try {
      entry.cleanup = entry.cb()
    } catch (error) {
      callbacks.delete(entry)
      throw error
    }
  }

  const slots: MobileSettingsSlots = {
    inject(key, callback) {
      calls.push(`inject:${key}`)
      const entry: Injection = { cb: callback }
      let set = injectCallbacks.get(key)
      if (set === undefined) { set = new Set(); injectCallbacks.set(key, set) }
      set.add(entry)
      if (declared.has(key)) activate(entry, set)
      return () => {
        set?.delete(entry)
        entry.cleanup?.()
        entry.cleanup = undefined
      }
    },
    register(options, component) {
      const slotKey = `${options.name}:${options.id}`
      calls.push(`register:${slotKey}`)
      registered.set(slotKey, { options, component: component as (props: unknown) => unknown })
      if (options.children !== undefined) {
        for (const child of Object.keys(options.children)) declare(child)
      }
      return () => {
        calls.push(`dispose:${slotKey}`)
        registered.delete(slotKey)
        if (options.children !== undefined) {
          for (const child of Object.keys(options.children)) undeclare(child)
        }
      }
    },
  }

  function declare(key: string): void {
    if (declared.has(key)) return
    declared.add(key)
    const callbacks = injectCallbacks.get(key)
    if (callbacks === undefined) return
    for (const entry of [...callbacks]) {
      if (entry.cleanup === undefined) activate(entry, callbacks)
    }
  }

  function undeclare(key: string): void {
    if (!declared.has(key)) return
    declared.delete(key)
    for (const entry of [...(injectCallbacks.get(key) ?? [])]) {
      entry.cleanup?.()
      entry.cleanup = undefined
    }
  }

  return { slots, registered, calls, declare, undeclare }
}

describe('mobile general settings group', () => {
  it('registers plugin settings inside the dedicated group on DSH >= 0.3.0 without touching settings.general.item', () => {
    const host = createFakeSlots([MOBILE_SETTINGS_GROUP_SLOT, LEGACY_GENERAL_SETTINGS_ITEM_SLOT])
    const owner = {}
    const getLabel = vi.fn(() => 'Mobile access')
    const disposeGroup = installMobileGeneralSettingsGroup(host.slots, getLabel, owner)
    const disposeRow = registerMobileGeneralSetting(host.slots, { id: 'dsh-mobile-stats-toggle', order: 16 }, () => 'stats', owner)

    const group = host.registered.get(`${MOBILE_SETTINGS_GROUP_SLOT}:${MOBILE_SETTINGS_GROUP_ID}`)
    expect(group?.options.order).toBe(MOBILE_SETTINGS_GROUP_ORDER)
    expect((group?.options.label as () => string)()).toBe('Mobile access')
    expect(group?.options.children).toEqual({
      [MOBILE_SETTINGS_ITEM_SLOT]: { kind: 'list', scope: 'root' },
    })
    const renderSlot = vi.fn(() => 'rendered')
    expect(group?.component({ renderSlot })).toBe('rendered')
    expect(renderSlot).toHaveBeenCalledWith(MOBILE_SETTINGS_ITEM_SLOT, {})

    expect(host.registered.has(`${MOBILE_SETTINGS_ITEM_SLOT}:dsh-mobile-stats-toggle`)).toBe(true)
    expect(host.registered.has(`${LEGACY_GENERAL_SETTINGS_ITEM_SLOT}:dsh-mobile-stats-toggle`)).toBe(false)

    disposeRow()
    expect(host.registered.has(`${MOBILE_SETTINGS_ITEM_SLOT}:dsh-mobile-stats-toggle`)).toBe(false)
    disposeGroup()
    expect(host.registered.size).toBe(0)
  })

  it('falls back to settings.general.item on hosts without settings.general.group', () => {
    const host = createFakeSlots([LEGACY_GENERAL_SETTINGS_ITEM_SLOT])
    const owner = {}
    const disposeGroup = installMobileGeneralSettingsGroup(host.slots, () => 'Mobile access', owner)
    const disposeRow = registerMobileGeneralSetting(host.slots, { id: 'dsh-mobile-client-modules', order: 125 }, () => 'modules', owner)

    expect(host.registered.has(`${MOBILE_SETTINGS_GROUP_SLOT}:${MOBILE_SETTINGS_GROUP_ID}`)).toBe(false)
    expect(host.registered.has(`${LEGACY_GENERAL_SETTINGS_ITEM_SLOT}:dsh-mobile-client-modules`)).toBe(true)

    disposeRow()
    disposeGroup()
    expect(host.registered.size).toBe(0)
  })

  it('migrates fallback items into the group on late activation with zero duplicates and restores on group teardown', () => {
    const host = createFakeSlots([LEGACY_GENERAL_SETTINGS_ITEM_SLOT])
    const owner = { fiber: {} }
    const disposeRow = registerMobileGeneralSetting(host.slots, { id: 'dsh-mobile-display-scale', order: 12 }, () => 'scale', owner)
    expect(host.registered.has(`${LEGACY_GENERAL_SETTINGS_ITEM_SLOT}:dsh-mobile-display-scale`)).toBe(true)

    const disposeGroup = installMobileGeneralSettingsGroup(host.slots, () => '移动访问', owner)
    expect(host.registered.has(`${LEGACY_GENERAL_SETTINGS_ITEM_SLOT}:dsh-mobile-display-scale`)).toBe(true)

    host.declare(MOBILE_SETTINGS_GROUP_SLOT)
    expect(host.registered.has(`${LEGACY_GENERAL_SETTINGS_ITEM_SLOT}:dsh-mobile-display-scale`)).toBe(false)
    expect(host.registered.has(`${MOBILE_SETTINGS_ITEM_SLOT}:dsh-mobile-display-scale`)).toBe(true)

    disposeGroup()
    expect(host.registered.has(`${MOBILE_SETTINGS_ITEM_SLOT}:dsh-mobile-display-scale`)).toBe(false)
    expect(host.registered.has(`${LEGACY_GENERAL_SETTINGS_ITEM_SLOT}:dsh-mobile-display-scale`)).toBe(true)

    disposeRow()
    expect(host.registered.size).toBe(0)
  })

  it.each([false, true])('adopts a row added during legacy retirement (rollback: %s)', (rollback) => {
    const host = createFakeSlots([LEGACY_GENERAL_SETTINGS_ITEM_SLOT])
    const owner = { fiber: { isLive: true } }
    const disposeGroup = installMobileGeneralSettingsGroup(host.slots, () => 'Mobile access', owner)
    const error = new Error('legacy slot removal listener failed')
    const register = host.slots.register
    let disposeLate: (() => void) | undefined
    host.slots.register = (options, component) => {
      const dispose = register(options, component)
      if (options.name !== LEGACY_GENERAL_SETTINGS_ITEM_SLOT || options.id !== 'first' || disposeLate) return dispose
      return () => {
        dispose()
        disposeLate = registerMobileGeneralSetting(host.slots, { id: 'late', order: 12 }, () => null, owner)
        if (rollback) throw error
      }
    }
    const first = registerMobileGeneralSetting(host.slots, { id: 'first', order: 11 }, () => null, owner)

    const activate = () => host.declare(MOBILE_SETTINGS_GROUP_SLOT)
    if (rollback) expect(activate).toThrow(error)
    else activate()

    const target = rollback ? LEGACY_GENERAL_SETTINGS_ITEM_SLOT : MOBILE_SETTINGS_ITEM_SLOT
    const other = rollback ? MOBILE_SETTINGS_ITEM_SLOT : LEGACY_GENERAL_SETTINGS_ITEM_SLOT
    for (const id of ['first', 'late']) {
      expect(host.registered.has(`${target}:${id}`), `${id} should be in ${target}`).toBe(true)
      expect(host.registered.has(`${other}:${id}`), `${id} should not be in ${other}`).toBe(false)
      expect(host.calls.filter((call) => call === `register:${MOBILE_SETTINGS_ITEM_SLOT}:${id}`)).toHaveLength(1)
    }
    expect(host.calls.filter((call) => call === `register:${LEGACY_GENERAL_SETTINGS_ITEM_SLOT}:late`)).toHaveLength(rollback ? 1 : 0)

    disposeGroup()
    first()
    disposeLate?.()
    expect(host.registered.size).toBe(0)
  })

  it('does not adopt a row whose initial registration threw', () => {
    const host = createFakeSlots([LEGACY_GENERAL_SETTINGS_ITEM_SLOT])
    const owner = { fiber: { isLive: true } }
    const disposeGroup = installMobileGeneralSettingsGroup(host.slots, () => 'Mobile access', owner)
    const error = new Error('legacy row registration failed')
    const register = host.slots.register
    host.slots.register = () => { throw error }

    expect(() => registerMobileGeneralSetting(host.slots, { id: 'failed-row', order: 12 }, () => null, owner)).toThrow(error)
    host.slots.register = register
    host.declare(MOBILE_SETTINGS_GROUP_SLOT)
    expect([...host.registered.keys()]).toEqual([`${MOBILE_SETTINGS_GROUP_SLOT}:${MOBILE_SETTINGS_GROUP_ID}`])

    disposeGroup()
    expect(host.registered.size).toBe(0)
  })

  it.each([false, true])('keeps legacy rows mounted on failed late adoption (rollback disposer throws: %s)', (throwOnRollback) => {
    const host = createFakeSlots([LEGACY_GENERAL_SETTINGS_ITEM_SLOT])
    const owner = { fiber: { isLive: true } }
    const disposeGroup = installMobileGeneralSettingsGroup(host.slots, () => 'Mobile access', owner)
    const first = registerMobileGeneralSetting(host.slots, { id: 'first', order: 11 }, () => null, owner)
    const second = registerMobileGeneralSetting(host.slots, { id: 'second', order: 12 }, () => null, owner)
    const error = new Error('second grouped row registration failed')
    const register = host.slots.register
    host.slots.register = (options, component) => {
      if (options.name === MOBILE_SETTINGS_ITEM_SLOT && options.id === 'second') throw error
      const dispose = register(options, component)
      if (!throwOnRollback || options.name !== MOBILE_SETTINGS_ITEM_SLOT) return dispose
      return () => {
        dispose()
        throw new Error('staged row cleanup failed')
      }
    }

    expect(() => host.declare(MOBILE_SETTINGS_GROUP_SLOT)).toThrow(error)
    const third = registerMobileGeneralSetting(host.slots, { id: 'third', order: 13 }, () => null, owner)
    const legacyKeys = ['first', 'second', 'third'].map((id) => `${LEGACY_GENERAL_SETTINGS_ITEM_SLOT}:${id}`)
    expect([...host.registered.keys()]).toEqual(legacyKeys)
    for (const key of legacyKeys) {
      expect(host.calls.filter((call) => call === `register:${key}`)).toHaveLength(1)
      expect(host.calls).not.toContain(`dispose:${key}`)
    }
    expect(host.calls).toContain(`dispose:${MOBILE_SETTINGS_ITEM_SLOT}:first`)

    disposeGroup()
    first()
    second()
    third()
    expect(host.registered.size).toBe(0)
  })

  it('rolls back both staged rows when retiring the first legacy row throws', () => {
    const host = createFakeSlots([LEGACY_GENERAL_SETTINGS_ITEM_SLOT])
    const owner = { fiber: { isLive: true } }
    const disposeGroup = installMobileGeneralSettingsGroup(host.slots, () => 'Mobile access', owner)
    const error = new Error('legacy slot removal listener failed')
    const register = host.slots.register
    let groupedRowsAtFailure: string[] = []
    let failOnce = true
    host.slots.register = (options, component) => {
      const dispose = register(options, component)
      if (options.name !== LEGACY_GENERAL_SETTINGS_ITEM_SLOT || options.id !== 'first') return dispose
      return () => {
        dispose()
        if (!failOnce) return
        failOnce = false
        groupedRowsAtFailure = [...host.registered.keys()].filter((key) => key.startsWith(`${MOBILE_SETTINGS_ITEM_SLOT}:`))
        throw error
      }
    }
    const first = registerMobileGeneralSetting(host.slots, { id: 'first', order: 11 }, () => null, owner)
    const second = registerMobileGeneralSetting(host.slots, { id: 'second', order: 12 }, () => null, owner)

    expect(() => host.declare(MOBILE_SETTINGS_GROUP_SLOT)).toThrow(error)
    expect(groupedRowsAtFailure).toEqual([`${MOBILE_SETTINGS_ITEM_SLOT}:first`, `${MOBILE_SETTINGS_ITEM_SLOT}:second`])
    for (const id of ['first', 'second']) {
      expect(host.calls.filter((call) => call === `register:${MOBILE_SETTINGS_ITEM_SLOT}:${id}`)).toHaveLength(1)
    }
    const third = registerMobileGeneralSetting(host.slots, { id: 'third', order: 13 }, () => null, owner)
    expect([...host.registered.keys()].sort()).toEqual(['first', 'second', 'third'].map((id) => `${LEGACY_GENERAL_SETTINGS_ITEM_SLOT}:${id}`))
    expect(host.calls.filter((call) => call === `dispose:${LEGACY_GENERAL_SETTINGS_ITEM_SLOT}:first`)).toHaveLength(1)
    expect(host.calls).not.toContain(`dispose:${LEGACY_GENERAL_SETTINGS_ITEM_SLOT}:second`)

    disposeGroup()
    first()
    second()
    third()
    expect(host.registered.size).toBe(0)
  })

  it('warns without exception details when restoration fails and continues rollback', () => {
    const host = createFakeSlots([LEGACY_GENERAL_SETTINGS_ITEM_SLOT])
    const owner = { fiber: { isLive: true } }
    const disposeGroup = installMobileGeneralSettingsGroup(host.slots, () => 'Mobile access', owner)
    const retirementError = new Error('private retirement details')
    const restorationError = new Error('private restoration details')
    const register = host.slots.register
    let restoring = false
    host.slots.register = (options, component) => {
      if (options.name !== LEGACY_GENERAL_SETTINGS_ITEM_SLOT) return register(options, component)
      if (restoring && options.id === 'first') throw restorationError
      const dispose = register(options, component)
      if (restoring || options.id !== 'second') return dispose
      return () => {
        dispose()
        restoring = true
        throw retirementError
      }
    }
    const first = registerMobileGeneralSetting(host.slots, { id: 'first', order: 11 }, () => null, owner)
    const second = registerMobileGeneralSetting(host.slots, { id: 'second', order: 12 }, () => null, owner)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    try {
      let thrown: unknown
      try { host.declare(MOBILE_SETTINGS_GROUP_SLOT) } catch (error) { thrown = error }
      expect(thrown).toBe(retirementError)
      expect([...host.registered.keys()]).toEqual([`${LEGACY_GENERAL_SETTINGS_ITEM_SLOT}:second`])
      expect(warn.mock.calls).toEqual([['[DSH Mobile] Failed to restore a legacy General Settings row during rollback']])
    } finally {
      warn.mockRestore()
    }

    disposeGroup()
    first()
    second()
    expect(host.registered.size).toBe(0)
  })

  it('removes all staged rows without attempting fallback when retirement makes the owner non-live', () => {
    const host = createFakeSlots([LEGACY_GENERAL_SETTINGS_ITEM_SLOT])
    const owner = { fiber: { isLive: true } }
    const disposeGroup = installMobileGeneralSettingsGroup(host.slots, () => 'Mobile access', owner)
    const retirementError = new Error('legacy slot removal listener failed')
    const register = host.slots.register
    host.slots.register = (options, component) => {
      const dispose = register(options, component)
      if (options.name !== LEGACY_GENERAL_SETTINGS_ITEM_SLOT || options.id !== 'second') return dispose
      return () => {
        dispose()
        owner.fiber.isLive = false
        throw retirementError
      }
    }
    const first = registerMobileGeneralSetting(host.slots, { id: 'first', order: 11 }, () => null, owner)
    const second = registerMobileGeneralSetting(host.slots, { id: 'second', order: 12 }, () => null, owner)
    const callsBeforeActivation = host.calls.length

    let thrown: unknown
    try { host.declare(MOBILE_SETTINGS_GROUP_SLOT) } catch (error) { thrown = error }
    expect(thrown).toBe(retirementError)
    const activationCalls = host.calls.slice(callsBeforeActivation)
    expect(activationCalls).toContain(`register:${MOBILE_SETTINGS_ITEM_SLOT}:first`)
    expect(activationCalls).toContain(`register:${MOBILE_SETTINGS_ITEM_SLOT}:second`)
    expect(activationCalls).not.toContain(`inject:${LEGACY_GENERAL_SETTINGS_ITEM_SLOT}`)
    expect(host.registered.size).toBe(0)

    disposeGroup()
    first()
    second()
  })

  it('shares group state across distinct slots proxy wrappers when given the same owner', () => {
    const host = createFakeSlots([MOBILE_SETTINGS_GROUP_SLOT, LEGACY_GENERAL_SETTINGS_ITEM_SLOT])
    const owner = {}
    const proxyA: MobileSettingsSlots = { ...host.slots }
    const proxyB: MobileSettingsSlots = { ...host.slots }
    const disposeGroup = installMobileGeneralSettingsGroup(proxyA, () => '移动访问', owner)
    const disposeRow = registerMobileGeneralSetting(proxyB, { id: 'dsh-mobile-client-modules', order: 125 }, () => 'modules', owner)

    expect(host.registered.has(`${MOBILE_SETTINGS_ITEM_SLOT}:dsh-mobile-client-modules`)).toBe(true)
    expect(host.registered.has(`${LEGACY_GENERAL_SETTINGS_ITEM_SLOT}:dsh-mobile-client-modules`)).toBe(false)

    disposeRow()
    disposeGroup()
    expect(host.registered.size).toBe(0)
  })

  it('restores the legacy row exactly once when the group slot is withdrawn from a live owner', () => {
    const host = createFakeSlots([MOBILE_SETTINGS_GROUP_SLOT, LEGACY_GENERAL_SETTINGS_ITEM_SLOT])
    const owner = { fiber: { isLive: true } }
    const disposeGroup = installMobileGeneralSettingsGroup(host.slots, () => '移动访问', owner)
    const row = { id: 'dsh-mobile-display-scale', order: 12 }
    const disposeRow = registerMobileGeneralSetting(host.slots, row, () => 'scale', owner)
    const groupedKey = `${MOBILE_SETTINGS_ITEM_SLOT}:${row.id}`
    const legacyKey = `${LEGACY_GENERAL_SETTINGS_ITEM_SLOT}:${row.id}`

    host.undeclare(MOBILE_SETTINGS_GROUP_SLOT)
    disposeGroup()
    disposeGroup()
    expect([...host.registered.keys()]).toEqual([legacyKey])
    expect(host.calls.filter((call) => call === `register:${legacyKey}`)).toHaveLength(1)

    disposeRow()
    disposeRow()
    expect(host.registered.size).toBe(0)
    expect(host.calls.filter((call) => call === `dispose:${groupedKey}`)).toHaveLength(1)
    expect(host.calls.filter((call) => call === `dispose:${legacyKey}`)).toHaveLength(1)
  })

  it('does not attempt to remount an active row when group teardown runs on a non-live owner', () => {
    const host = createFakeSlots([MOBILE_SETTINGS_GROUP_SLOT, LEGACY_GENERAL_SETTINGS_ITEM_SLOT])
    const owner = { fiber: { isLive: true } }
    const disposeGroup = installMobileGeneralSettingsGroup(host.slots, () => '移动访问', owner)
    const row = { id: 'dsh-mobile-display-scale', order: 12 }
    const disposeRow = registerMobileGeneralSetting(host.slots, row, () => 'scale', owner)
    const groupedKey = `${MOBILE_SETTINGS_ITEM_SLOT}:${row.id}`
    expect(host.registered.has(groupedKey)).toBe(true)

    owner.fiber.isLive = false
    disposeGroup()
    disposeGroup()
    disposeRow()
    disposeRow()
    const fallbackAttempts = host.calls.filter((call) => call === `inject:${LEGACY_GENERAL_SETTINGS_ITEM_SLOT}`).length
    expect(fallbackAttempts).toBe(0)
    expect(host.registered.size).toBe(0)
    expect(host.calls.filter((call) => call === `dispose:${groupedKey}`)).toHaveLength(1)
  })

  it.each(['INACTIVE_EFFECT', 'NOT_LIVE'])('ignores %s during a fallback registration race', (code) => {
    const host = createFakeSlots([MOBILE_SETTINGS_GROUP_SLOT, LEGACY_GENERAL_SETTINGS_ITEM_SLOT])
    const owner = { fiber: { isLive: true } }
    const disposeGroup = installMobileGeneralSettingsGroup(host.slots, () => '移动访问', owner)
    const disposeRow = registerMobileGeneralSetting(host.slots, { id: 'dsh-mobile-display-scale', order: 12 }, () => 'scale', owner)
    const originalInject = host.slots.inject
    host.slots.inject = (key, callback) => {
      if (key === LEGACY_GENERAL_SETTINGS_ITEM_SLOT) {
        owner.fiber.isLive = false
        throw Object.assign(new Error(code), { code })
      }
      return originalInject(key, callback)
    }

    expect(disposeGroup).not.toThrow()
    expect(owner.fiber.isLive).toBe(false)
    disposeRow()
    expect(host.registered.size).toBe(0)
  })

  it('propagates unrelated fallback registration failures', () => {
    const host = createFakeSlots([MOBILE_SETTINGS_GROUP_SLOT, LEGACY_GENERAL_SETTINGS_ITEM_SLOT])
    const owner = { fiber: { isLive: true } }
    const disposeGroup = installMobileGeneralSettingsGroup(host.slots, () => '移动访问', owner)
    const disposeRow = registerMobileGeneralSetting(host.slots, { id: 'dsh-mobile-display-scale', order: 12 }, () => 'scale', owner)
    const error = Object.assign(new Error('invalid slot registration'), { code: 'INVALID_REGISTRATION' })
    host.slots.inject = () => { throw error }

    expect(disposeGroup).toThrow(error)
    expect(disposeGroup).not.toThrow()
    disposeRow()
    expect(host.registered.size).toBe(0)
  })

  it.each(['INACTIVE_EFFECT', 'NOT_LIVE'])('propagates %s on normal row activation', (code) => {
    const host = createFakeSlots([LEGACY_GENERAL_SETTINGS_ITEM_SLOT])
    const owner = {}
    const error = Object.assign(new Error(code), { code })
    host.slots.inject = () => { throw error }

    expect(() => registerMobileGeneralSetting(host.slots, { id: 'dsh-mobile-display-scale', order: 12 }, () => 'scale', owner)).toThrow(error)
  })
})
