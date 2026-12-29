export const MOBILE_SETTINGS_GROUP_SLOT = 'settings.general.group'
export const MOBILE_SETTINGS_GROUP_ID = 'dsh-mobile'
export const MOBILE_SETTINGS_GROUP_ORDER = 65
export const MOBILE_SETTINGS_ITEM_SLOT = 'dsh-mobile.settings.general.item'
export const LEGACY_GENERAL_SETTINGS_ITEM_SLOT = 'settings.general.item'

export interface MobileSettingsSlotChildSpec {
  readonly kind: 'list'
  readonly scope: 'root'
}

export interface MobileSettingsSlotRegisterOptions {
  readonly name: string
  readonly id: string
  readonly order?: number
  readonly priority?: number
  readonly label?: string | (() => string)
  readonly children?: Readonly<Record<string, MobileSettingsSlotChildSpec>>
}

export interface MobileSettingsSlots {
  inject(key: string, callback: () => (() => void)): () => void
  register<Props>(options: MobileSettingsSlotRegisterOptions, component: (props: Props) => unknown): () => void
}

export interface MobileGeneralSettingMetadata {
  readonly id: string
  readonly order: number
}

interface MobileGeneralSettingEntry {
  readonly id: string
  readonly order: number
  readonly component: () => unknown
  disposeActive: (() => void) | undefined
}

interface MobileGeneralSettingsRegistry {
  grouped: boolean
  readonly entries: Set<MobileGeneralSettingEntry>
}

type MobileSettingsOwner = object & {
  readonly fiber?: { readonly isLive?: boolean }
}

// Keyed on a stable owner object (never on `ctx.slots`, which Cordis wraps in a fresh Proxy per read).
const registries = new WeakMap<object, MobileGeneralSettingsRegistry>()

function registryFor(owner: object): MobileGeneralSettingsRegistry {
  let registry = registries.get(owner)
  if (registry === undefined) {
    registry = { grouped: false, entries: new Set() }
    registries.set(owner, registry)
  }
  return registry
}

function injectEntry(
  slots: MobileSettingsSlots,
  entry: MobileGeneralSettingEntry,
  targetSlot: string,
): () => void {
  return slots.inject(targetSlot, () => slots.register({
    name: targetSlot,
    id: entry.id,
    order: entry.order,
  }, entry.component))
}

function mountEntry(
  slots: MobileSettingsSlots,
  entry: MobileGeneralSettingEntry,
  targetSlot: string,
  mode: 'activation' | 'fallback' = 'activation',
): void {
  entry.disposeActive?.()
  entry.disposeActive = undefined
  try {
    entry.disposeActive = injectEntry(slots, entry, targetSlot)
  } catch (error) {
    // During fallback the owner may start unloading before registration reaches Cordis.
    if (mode !== 'fallback') throw error
    const code = (error as { code?: unknown } | null)?.code
    if (code !== 'INACTIVE_EFFECT' && code !== 'NOT_LIVE') throw error
  }
}

interface GroupRenderProps {
  readonly renderSlot: (slot: string, props: Readonly<Record<string, never>>) => unknown
}

function MobileGeneralSettingsGroup({ renderSlot }: GroupRenderProps): unknown {
  return renderSlot(MOBILE_SETTINGS_ITEM_SLOT, {})
}

/**
 * Claim a dedicated General Settings group when the host declares `settings.general.group`
 * (DSH >= 0.3.0). While active, plugin-added settings mount inside that group's child slot;
 * on older hosts without the group slot, they stay on `settings.general.item` with no duplicates.
 */
export function installMobileGeneralSettingsGroup(
  slots: MobileSettingsSlots,
  getLabel: () => string,
  owner: MobileSettingsOwner,
): () => void {
  const registry = registryFor(owner)
  let disposed = false
  let disposeGroupBody: (() => void) | undefined
  const remountFallback = (): void => {
    for (const entry of registry.entries) {
      // Live slot withdrawal still needs the fallback, including on older Cordis without isLive.
      if (owner.fiber?.isLive === false) return
      mountEntry(slots, entry, LEGACY_GENERAL_SETTINGS_ITEM_SLOT, 'fallback')
    }
  }
  const disposeInject = slots.inject(MOBILE_SETTINGS_GROUP_SLOT, () => {
    const removeGroup = slots.register<GroupRenderProps>({
      name: MOBILE_SETTINGS_GROUP_SLOT,
      id: MOBILE_SETTINGS_GROUP_ID,
      order: MOBILE_SETTINGS_GROUP_ORDER,
      label: getLabel,
      children: {
        [MOBILE_SETTINGS_ITEM_SLOT]: { kind: 'list', scope: 'root' },
      },
    }, MobileGeneralSettingsGroup)
    // Keep legacy rows until every grouped registration succeeds. Own the staged effects
    // until the callback can return teardown, including if legacy retirement throws.
    const stagedRows = new Map<MobileGeneralSettingEntry, () => void>()
    const restoreLegacy: MobileGeneralSettingEntry[] = []
    try {
      for (const entry of registry.entries) {
        stagedRows.set(entry, injectEntry(slots, entry, MOBILE_SETTINGS_ITEM_SLOT))
      }
      // Retiring legacy rows notifies listeners synchronously. Route any new rows
      // from those listeners to the group, and include them in rollback if needed.
      registry.grouped = true
      for (const [entry, dispose] of stagedRows) {
        if (!registry.entries.has(entry)) {
          // The slot disposer is one-shot even if a removal listener throws.
          stagedRows.delete(entry)
          dispose()
          continue
        }
        const disposeLegacy = entry.disposeActive
        entry.disposeActive = dispose
        // Ordinary slot disposal unregisters before notifying listeners that may throw.
        restoreLegacy.push(entry)
        disposeLegacy?.()
      }
    } catch (error) {
      if (registry.grouped) {
        registry.grouped = false
        for (const entry of registry.entries) {
          if (stagedRows.has(entry) || entry.disposeActive === undefined) continue
          stagedRows.set(entry, entry.disposeActive)
          restoreLegacy.push(entry)
        }
      }
      for (const entry of restoreLegacy) entry.disposeActive = undefined
      for (const dispose of [removeGroup, ...stagedRows.values()].reverse()) {
        try { dispose() } catch { /* Continue rollback; preserve the original activation failure. */ }
      }
      for (const entry of restoreLegacy) {
        if (owner.fiber?.isLive === false) break
        if (!registry.entries.has(entry)) continue
        try {
          mountEntry(slots, entry, LEGACY_GENERAL_SETTINGS_ITEM_SLOT, 'fallback')
        } catch {
          try {
            console.warn('[DSH Mobile] Failed to restore a legacy General Settings row during rollback')
          } catch { /* Diagnostics must not interrupt rollback or mask the activation failure. */ }
        }
      }
      throw error
    }
    const teardown = (): void => {
      if (registry.grouped) {
        registry.grouped = false
        for (const entry of registry.entries) {
          entry.disposeActive?.()
          entry.disposeActive = undefined
        }
        removeGroup()
        remountFallback()
      } else {
        removeGroup()
      }
    }
    disposeGroupBody = teardown
    return teardown
  })
  return () => {
    if (disposed) return
    disposed = true
    const hadGrouped = registry.grouped
    disposeInject()
    if (hadGrouped && registry.grouped) {
      disposeGroupBody?.()
    }
  }
}

/**
 * Register a plugin-owned General Settings row in the dedicated `dsh-mobile` group when active,
 * falling back to `settings.general.item` on hosts that do not declare `settings.general.group`.
 */
export function registerMobileGeneralSetting(
  slots: MobileSettingsSlots,
  metadata: MobileGeneralSettingMetadata,
  component: () => unknown,
  owner: MobileSettingsOwner,
): () => void {
  const registry = registryFor(owner)
  const entry: MobileGeneralSettingEntry = {
    id: metadata.id,
    order: metadata.order,
    component,
    disposeActive: undefined,
  }
  registry.entries.add(entry)
  const targetSlot = registry.grouped ? MOBILE_SETTINGS_ITEM_SLOT : LEGACY_GENERAL_SETTINGS_ITEM_SLOT
  try {
    mountEntry(slots, entry, targetSlot)
  } catch (error) {
    registry.entries.delete(entry)
    throw error
  }
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    registry.entries.delete(entry)
    entry.disposeActive?.()
    entry.disposeActive = undefined
  }
}
