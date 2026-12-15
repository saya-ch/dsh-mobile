import { createHash, generateKeyPairSync } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, vi, type TestContext } from 'vitest'
import type { ApnsDelivery } from '../src/mobile-push/apns-delivery.js'
import * as privateIo from '../src/mobile-push/apns-private-io.js'
import type { ApnsSnapshot } from '../src/mobile-push/apns-registry.js'
import { ApnsSender } from '../src/mobile-push/apns-sender.js'
import type { PushHost } from '../src/mobile-push/contracts.js'
import { PushDelivery } from '../src/mobile-push/delivery.js'
import { PushGatewayCoordinator } from '../src/mobile-push/gateway.js'
import { PushRegistry } from '../src/mobile-push/registry.js'
import { createVapidKeys, type PushSender } from '../src/mobile-push/sender.js'
import { MemoryPushStore } from '../src/mobile-push/store.js'
import { ApnsOwnerManager } from '../src/plugin.js'

const owner = { scopeId: 'scope-a', deviceId: 'device-a', origin: 'https://mobile.example.test' }
const key = { ...owner, installationId: 'installation-a' }
const preferences = { question: true, plan: true, approval: true, response: true, goal: true, failure: true }
const originalToken = 'ab'.repeat(32)
const changedToken = 'cd'.repeat(32)
const registryStateLimit = 4 * 1024 * 1024
const winRecoveryTimeout = process.platform === 'win32' ? 60_000 : undefined
function makeHost(reconcile: PushHost['reconcile'] = async () => 'eligible') {
  const sessionListeners = new Set<(sessionId: string) => void>()
  const host: PushHost = {
    available: true,
    subscribe: (_onEvent, onSessionChange) => {
      sessionListeners.add(onSessionChange)
      return () => { sessionListeners.delete(onSessionChange) }
    },
    reconcile,
    eligible: async () => true,
    sessionExists: async () => true,
    resolveTarget: async source => ({ sessionId: source.targetSessionId, interaction: 'current' }),
    close: async () => undefined,
  }
  return { host, emitSessionChange: (sessionId: string) => { for (const listener of sessionListeners) listener(sessionId) } }
}

function offlineSender(): ApnsSender {
  return new ApnsSender({ connect: () => { throw new Error('APNs transport is disabled in this fixture') } })
}

function freshPrivateKeyPem(): string {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  return String(privateKey.export({ type: 'pkcs8', format: 'pem' }))
}

async function fixture({ onTestFinished }: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-apns-recovery-'))
  const configFile = join(root, 'mobile-push', 'apns-config.json')
  const registryFile = join(root, 'mobile-push', 'apns-registrations.json')
  let reconcileResult: 'eligible' | 'stale' | 'unverifiable' = 'eligible'
  const { host, emitSessionChange } = makeHost(async () => reconcileResult)
  const sender = offlineSender()
  const send = vi.spyOn(sender, 'send').mockImplementation(async input =>
    await input.beforeRequest(new AbortController().signal) ? { kind: 'accepted' } : { kind: 'cancelled' })
  const recovered = vi.fn()
  const manager = new ApnsOwnerManager(root, { sender, onRecovered: recovered })
  const webRegistry = new PushRegistry(new MemoryPushStore(), createVapidKeys)
  await webRegistry.initialize()
  const webSender = { send: vi.fn(async () => ({ kind: 'accepted' as const })) } as unknown as PushSender
  const webDelivery = new PushDelivery({ host, registry: webRegistry, sender: webSender })
  let mountedDelivery: ApnsDelivery | undefined
  let coordinator: PushGatewayCoordinator | undefined
  onTestFinished(async () => {
    coordinator?.close()
    try { await webDelivery.close() } finally {
      try { await webRegistry.close() } finally {
        try { await mountedDelivery?.close() } finally {
          try { await manager.close() } finally { await rm(root, { recursive: true, force: true }) }
        }
      }
    }
  })
  await manager.initialize()
  const bundleId = 'io.example.dshmobile'
  await manager.configure({
    teamId: 'TEAM000001', keyId: 'KEY0000001', bundleId, environment: 'auto',
    p8PrivateKey: freshPrivateKeyPem(),
  })
  const delivery = mountedDelivery = manager.createDelivery(host)
  await delivery.start()
  manager.attachDelivery(delivery)
  const apnsCoord = manager.coordinatorFor(delivery)
  const { registry } = apnsCoord
  coordinator = new PushGatewayCoordinator(host, webRegistry, webDelivery, apnsCoord)
  coordinator.attachOrigin({ ...owner, authorizedDevices: async () => [{ id: owner.deviceId, expiresAt: Date.now() + 60_000 }] })
  await registry.upsert(owner, {
    installationId: key.installationId, deviceToken: originalToken, bundleId, environment: 'sandbox', locale: 'en', preferences,
  }, manager.activeConfigSnapshot().value!)

  const latchConfigWriteFailure = async () => {
    const committedBeforeFault = registry.snapshot()
    const recoveredCallsBefore = recovered.mock.calls.length
    const nextKeyId = manager.activeConfigSnapshot().value?.keyId === 'KEY0000002' ? 'KEY0000009' : 'KEY0000002'
    // Make the real config writer fail before touching the registry, then put back the original config.
    const backup = join(root, 'saved-apns-config.json')
    await rename(configFile, backup)
    await mkdir(configFile, { mode: 0o700 })
    try {
      await expect(manager.configure({ teamId: 'TEAM000001', keyId: nextKeyId, bundleId, environment: 'auto' }))
        .rejects.toMatchObject({ code: 'apns_admin_unavailable' })
    } finally {
      await rmdir(configFile)
      await rename(backup, configFile)
    }
    expect(manager.canStartDelivery()).toBe(false)
    expect(manager.activeConfigSnapshot().value).toBeUndefined()
    expect(() => registry.snapshot()).toThrow('apns_admin_unavailable')
    expect(recovered).toHaveBeenCalledTimes(recoveredCallsBefore)
    return committedBeforeFault
  }
  const failRotation = async () => {
    const update = { teamId: 'TEAM000001', keyId: 'KEY0000002', bundleId, environment: 'auto', p8PrivateKey: freshPrivateKeyPem() }
    const before = await readFile(registryFile)
    const lock = join(root, 'registry-write-lock.json')
    await link(registryFile, lock)
    try {
      await expect(manager.configure(update)).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
    } finally {
      await unlink(lock)
    }
    expect(JSON.parse(await readFile(configFile, 'utf8'))).toMatchObject(update)
    expect(await readFile(registryFile)).toEqual(before)
    expect(manager.canStartDelivery()).toBe(false)
    expect(() => registry.snapshot()).toThrow('apns_admin_unavailable')
    return update
  }
  return {
    root, manager, delivery, registry, coordinator, configFile, registryFile, bundleId, recovered, send,
    latchConfigWriteFailure, failRotation, emitSessionChange, setReconcileResult: (next: 'eligible' | 'stale' | 'unverifiable') => { reconcileResult = next },
  }
}

it('keeps a mounted APNs owner fail-closed until both restored stores validate', async context => {
  const { root, manager, delivery, registry, registryFile, recovered, send, latchConfigWriteFailure } = await fixture(context)
  const committed = await latchConfigWriteFailure()
  const latchedEpoch = manager.activeConfigSnapshot().epoch
  await writeFile(registryFile, '{not json')

  const fresh = new ApnsOwnerManager(root, { sender: offlineSender() })
  try {
    await fresh.initialize()
    expect(fresh.canStartDelivery()).toBe(false)
    expect(fresh.activeConfigSnapshot().value).toBeUndefined()
    await expect(fresh.status()).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
    await expect(manager.status()).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
    expect(manager.canStartDelivery()).toBe(fresh.canStartDelivery())
  } finally {
    await fresh.close()
  }
  expect(manager.activeConfigSnapshot().value).toBeUndefined()
  expect(recovered).not.toHaveBeenCalled()
  expect(() => registry.snapshot()).toThrow('apns_admin_unavailable')
  expect(await readFile(registryFile, 'utf8')).toBe('{not json')
  await expect(registry.config(owner, key.installationId, undefined))
    .resolves.toEqual({ available: false, configured: false, ownerGeneration: 0 })
  await expect(delivery.notifyCustom({ sessionId: 'blocked', title: 'Blocked', body: 'Corrupt APNs registry' }))
    .rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  expect(send).not.toHaveBeenCalled()

  const changedDigest = createHash('sha256').update(changedToken).digest('hex')
  await writeFile(registryFile, JSON.stringify({
    ...committed,
    registrations: committed.registrations.map(row => ({ ...row, deviceToken: changedToken, tokenDigest: changedDigest })),
  }))
  recovered.mockImplementation(() => {
    expect(manager.canStartDelivery()).toBe(true)
    expect(manager.activeConfigSnapshot().value?.keyId).toBe('KEY0000001')
    expect(registry.snapshot().registrations[0]?.deviceToken).toBe(changedToken)
  })
  const configured = {
    configured: true, hasPrivateKey: true, teamId: 'TEAM000001', keyId: 'KEY0000001', bundleId: 'io.example.dshmobile', environment: 'auto',
  }
  expect(await Promise.all([manager.status(), manager.status()])).toEqual([configured, configured])
  expect(recovered).toHaveBeenCalledTimes(1)
  expect(manager.coordinatorFor(delivery).registry).toBe(registry)
  expect(manager.activeConfigSnapshot().epoch).toBeGreaterThan(latchedEpoch)
  await expect(delivery.test(key)).resolves.toBeUndefined()
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ deviceToken: changedToken, category: 'test' }))
}, winRecoveryTimeout)

it('does not reload a healthy APNs owner on status or repeated initialization', async context => {
  const { manager, registry, registryFile, recovered } = await fixture(context)
  const initialStatus = await manager.status()
  const initialEpoch = manager.activeConfigSnapshot().epoch
  await writeFile(registryFile, '{not json')

  await manager.initialize()
  await registry.initialize()
  expect(await manager.status()).toEqual(initialStatus)
  expect(manager.activeConfigSnapshot().epoch).toBe(initialEpoch)
  expect(registry.snapshot().registrations[0]?.deviceToken).toBe(originalToken)
  expect(recovered).not.toHaveBeenCalled()
}, winRecoveryTimeout)

it('finishes a saved key rotation only on matching Save after Refresh, leaving unrelated fingerprints alone', async context => {
  const { manager, registry, registryFile, delivery, bundleId, failRotation, send } = await fixture(context)
  await registry.upsert(owner, {
    installationId: 'installation-b', deviceToken: changedToken, bundleId, environment: 'sandbox', locale: 'en', preferences,
  }, { ...manager.activeConfigSnapshot().value!, keyId: 'KEY0000009' })
  const before = registry.snapshot()
  const { p8PrivateKey: _key, ...retry } = await failRotation()
  const { editRevision } = await manager.status(true)
  expect(registry.snapshot()).toEqual(before)
  await expect(registry.config(owner, key.installationId, manager.activeConfigSnapshot().value)).resolves.toMatchObject({
    registration: { enabled: false, health: 'repair-required', error: 'apns_configuration_changed' },
  })
  expect(send).not.toHaveBeenCalled()

  await expect(manager.configure(retry, { editRevision })).resolves.toMatchObject({ configured: true, keyId: retry.keyId })
  await expect(delivery.test(key)).resolves.toBeUndefined()
  const after = registry.snapshot()
  expect(after.registrations[0]).toEqual({ ...before.registrations[0], configFingerprint: expect.any(String) })
  expect(after.registrations[0]!.configFingerprint).not.toBe(before.registrations[0]!.configFingerprint)
  expect(after.registrations[1]).toEqual(before.registrations[1])
  expect(JSON.parse(await readFile(registryFile, 'utf8'))).toEqual(after)
  const epoch = manager.activeConfigSnapshot().epoch
  await manager.configure(retry)
  expect(manager.activeConfigSnapshot().epoch).toBe(epoch)
}, winRecoveryTimeout)

it('revalidates both stores before retrying a full matching rotation without Refresh', async context => {
  const { manager, registry, registryFile, delivery, failRotation, recovered } = await fixture(context)
  const before = await readFile(registryFile)
  const update = await failRotation()
  await writeFile(registryFile, '{invalid')
  await expect(manager.configure(update)).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  expect(await readFile(registryFile, 'utf8')).toBe('{invalid')
  expect(() => registry.snapshot()).toThrow('apns_admin_unavailable')
  expect(recovered).not.toHaveBeenCalled()
  await writeFile(registryFile, before)
  await manager.configure(update)
  expect(registry.snapshot().registrations[0]).toMatchObject({ ...key, enabled: true, generation: 2 })
  await expect(delivery.test(key)).resolves.toBeUndefined()
  expect(recovered).toHaveBeenCalledTimes(1)
}, winRecoveryTimeout)

for (const refresh of [false, true]) {
  it(`recovers a rotation reported failed after config replacement ${refresh ? 'after Refresh' : 'by direct Save'}`, async context => {
    const { manager, registry, registryFile, delivery, configFile, bundleId } = await fixture(context)
    const update = { teamId: 'TEAM000001', keyId: 'KEY0000002', bundleId, environment: 'auto', p8PrivateKey: freshPrivateKeyPem() }
    const before = await readFile(registryFile)
    const { configStore } = manager.coordinatorFor(delivery)
    const save = configStore.save.bind(configStore)
    const fault = vi.spyOn(configStore, 'save').mockImplementationOnce(async candidate => {
      await save(candidate)
      throw new Error('parent sync failed after rename')
    })
    try {
      await expect(manager.configure(update)).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
    } finally {
      fault.mockRestore()
    }
    expect(JSON.parse(await readFile(configFile, 'utf8'))).toMatchObject(update)
    expect(await readFile(registryFile)).toEqual(before)
    expect(() => registry.snapshot()).toThrow('apns_admin_unavailable')
    const edit = refresh ? { editRevision: (await manager.status(true)).editRevision } : undefined
    await manager.configure(update, edit)
    await expect(delivery.test(key)).resolves.toBeUndefined()
    expect(registry.snapshot().registrations[0]).toMatchObject({ ...key, enabled: true, generation: 2 })
  }, winRecoveryTimeout)
}

it('does not adopt another key’s registration when narrowing the environment', async context => {
  const { manager, registry, registryFile, delivery, bundleId } = await fixture(context)
  const stale = { ...owner, installationId: 'installation-b' }
  await registry.upsert(owner, {
    installationId: stale.installationId, deviceToken: changedToken, bundleId, environment: 'sandbox', locale: 'en', preferences,
  }, { ...manager.activeConfigSnapshot().value!, keyId: 'KEY0000009' })
  const before = registry.snapshot().registrations
  await manager.configure({ teamId: 'TEAM000001', keyId: 'KEY0000001', bundleId, environment: 'sandbox' })
  await expect(delivery.test(stale)).rejects.toThrow('push_test_unavailable')
  await expect(delivery.test(key)).resolves.toBeUndefined()
  expect(JSON.parse(await readFile(registryFile, 'utf8')).registrations).toEqual(before)
}, winRecoveryTimeout)

it('does not treat an environment change after Refresh as a matching rotation retry', async context => {
  const { manager, registryFile, delivery, failRotation } = await fixture(context)
  const before = await readFile(registryFile)
  const update = await failRotation()
  const { editRevision } = await manager.status(true)
  await manager.configure({ ...update, environment: 'sandbox' }, { editRevision })
  await expect(delivery.test(key)).rejects.toThrow('push_test_unavailable')
  expect(await readFile(registryFile)).toEqual(before)
}, winRecoveryTimeout)

it('exposes only a compatible binding for accepted results during a healthy key save', async context => {
  const { manager, registry, bundleId } = await fixture(context)
  const prior = registry.snapshot().registrations[0]!.configFingerprint
  const reconfigure = registry.reconfigure.bind(registry)
  const entered = Promise.withResolvers<'writing'>()
  const release = Promise.withResolvers<void>()
  const held = vi.spyOn(registry, 'reconfigure').mockImplementationOnce(async (...args) => {
    entered.resolve('writing')
    await release.promise
    await reconfigure(...args)
  })
  const save = manager.configure({ teamId: 'TEAM000001', keyId: 'KEY0000002', bundleId, environment: 'auto' })
  const settled = save.then(() => 'settled', () => 'settled')
  try {
    expect(await Promise.race([entered.promise, settled])).toBe('writing')
    const during = manager.activeConfigSnapshot()
    expect(during.value).toBeUndefined()
    expect(during.compatibleSaveTapBinding).toEqual({ bundleId, environment: 'auto', fingerprints: [prior, expect.any(String)] })
    registry.latchUnavailable()
    expect(manager.activeConfigSnapshot().compatibleSaveTapBinding).toBeUndefined()
  } finally {
    release.resolve()
    await settled
    held.mockRestore()
  }
  await expect(save).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  expect(manager.activeConfigSnapshot().compatibleSaveTapBinding).toBeUndefined()
}, winRecoveryTimeout)

it('does not replay a partial key rotation after the saved private key was replaced offline', async context => {
  const { manager, registry, registryFile, delivery, configFile, failRotation } = await fixture(context)
  const before = await readFile(registryFile)
  const update = { ...await failRotation(), p8PrivateKey: freshPrivateKeyPem() }
  await writeFile(configFile, JSON.stringify({ version: 1, ...update }))
  const { editRevision } = await manager.status(true)
  await manager.configure(update, { editRevision })
  await expect(delivery.test(key)).rejects.toThrow('push_test_unavailable')
  expect(await readFile(registryFile)).toEqual(before)
  expect(registry.snapshot().registrations).toHaveLength(1)
}, winRecoveryTimeout)

it('rejects a matching retry if the saved key changed on disk after Refresh', async context => {
  const { manager, registryFile, configFile, failRotation } = await fixture(context)
  const before = await readFile(registryFile)
  const update = await failRotation()
  const { editRevision } = await manager.status(true)
  const changed = JSON.stringify({ version: 1, ...update, p8PrivateKey: freshPrivateKeyPem() })
  await writeFile(configFile, changed)
  await expect(manager.configure(update, { editRevision })).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  expect(manager.canStartDelivery()).toBe(false)
  expect(await readFile(configFile, 'utf8')).toBe(changed)
  expect(await readFile(registryFile)).toEqual(before)
}, winRecoveryTimeout)

it('rejects a pending rotation if the saved key is replaced during registry reload', async context => {
  const { manager, registry, registryFile, configFile, failRotation } = await fixture(context)
  const before = await readFile(registryFile)
  const update = await failRotation()
  const { editRevision } = await manager.status(true)
  const changed = JSON.stringify({ version: 1, ...update, keyId: 'KEY0000003' })
  const read = privateIo.readApnsPrivateFile
  let readyOnReplacement: boolean | undefined
  const swap = vi.spyOn(privateIo, 'readApnsPrivateFile').mockImplementation(async (file, limit) => {
    const bytes = await read(file, limit)
    if (file === registryFile) await privateIo.writeApnsPrivateFile(configFile, changed, 16 * 1024)
    if (file === configFile && bytes === changed) readyOnReplacement = manager.canStartDelivery()
    return bytes
  })
  try {
    await expect(manager.configure(update, { editRevision })).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  } finally {
    swap.mockRestore()
  }
  expect(readyOnReplacement).toBe(false)
  expect(manager.canStartDelivery()).toBe(false)
  expect(manager.activeConfigSnapshot().value).toBeUndefined()
  expect(() => registry.snapshot()).toThrow('apns_admin_unavailable')
  expect(await readFile(configFile, 'utf8')).toBe(changed)
  expect(await readFile(registryFile)).toEqual(before)
}, winRecoveryTimeout)

it('does not activate a pending key replaced during registry reconfiguration', async context => {
  const { manager, registry, configFile, delivery, failRotation } = await fixture(context)
  const update = await failRotation()
  const changed = JSON.stringify({ version: 1, ...update, keyId: 'KEY0000003' })
  const reconfigure = registry.reconfigure.bind(registry)
  const swap = vi.spyOn(registry, 'reconfigure').mockImplementationOnce(async (...args) => {
    await reconfigure(...args)
    await privateIo.writeApnsPrivateFile(configFile, changed, 16 * 1024)
  })
  try {
    await expect(manager.configure(update)).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  } finally {
    swap.mockRestore()
  }
  expect(manager.activeConfigSnapshot().value).toBeUndefined()
  expect(() => registry.snapshot()).toThrow('apns_admin_unavailable')
  expect(await readFile(configFile, 'utf8')).toBe(changed)
  await expect(manager.status()).resolves.toMatchObject({ keyId: 'KEY0000003' })
  await expect(delivery.test(key)).rejects.toThrow('push_test_unavailable')
}, winRecoveryTimeout)

it('never recovers a partial key rotation by matching Save in a new owner', async context => {
  const { root, manager, registryFile, delivery, coordinator, failRotation } = await fixture(context)
  const before = await readFile(registryFile)
  const update = await failRotation()
  coordinator.close()
  await delivery.close()
  await manager.close()
  const fresh = new ApnsOwnerManager(root, { sender: offlineSender() })
  try {
    await fresh.initialize()
    const { editRevision } = await fresh.status(true)
    await fresh.configure(update, { editRevision })
    expect(await readFile(registryFile)).toEqual(before)
  } finally {
    await fresh.close()
  }
}, winRecoveryTimeout)

it('hides APNs snapshots while re-reading registrations and does not rebind an offline key change', async context => {
  const { manager, delivery, registry, configFile, registryFile, recovered, send, latchConfigWriteFailure } = await fixture(context)
  await latchConfigWriteFailure()
  const configBytes = await readFile(configFile, 'utf8')
  const registryBytes = await readFile(registryFile, 'utf8')
  await writeFile(configFile, configBytes.replace('KEY0000001', 'KEY0000002'))

  const entered = Promise.withResolvers<'reading'>()
  const release = Promise.withResolvers<void>()
  const read = privateIo.readApnsPrivateFile
  const heldRead = vi.spyOn(privateIo, 'readApnsPrivateFile').mockImplementation(async (file, limit) => {
    if (file === registryFile) {
      entered.resolve('reading')
      await release.promise
    }
    return read(file, limit)
  })
  const recovery = manager.status()
  const settled = recovery.then(() => 'settled' as const, () => 'settled' as const)
  try {
    expect(await Promise.race([entered.promise, settled])).toBe('reading')
    expect(() => registry.snapshot()).toThrow('apns_admin_unavailable')
    expect(manager.activeConfigSnapshot().value).toBeUndefined()
    expect(manager.canStartDelivery()).toBe(false)
    expect(recovered).not.toHaveBeenCalled()
  } finally {
    release.resolve()
    await settled
    heldRead.mockRestore()
  }
  await expect(recovery).resolves.toMatchObject({ configured: true, keyId: 'KEY0000002' })
  await manager.configure({ teamId: 'TEAM000001', keyId: 'KEY0000002', bundleId: 'io.example.dshmobile', environment: 'auto' })
  await expect(registry.config(owner, key.installationId, manager.activeConfigSnapshot().value)).resolves.toMatchObject({
    registration: { enabled: false, health: 'repair-required', error: 'apns_configuration_changed' },
  })
  await expect(delivery.test(key)).rejects.toThrow('push_test_unavailable')
  expect(send).not.toHaveBeenCalled()
  expect(await readFile(registryFile, 'utf8')).toBe(registryBytes)
  expect(recovered).toHaveBeenCalledTimes(1)
}, winRecoveryTimeout)

it('does not treat a missing sidecar as absent consent for a known owner after a write fault', async context => {
  const { root, manager, registry, registryFile } = await fixture(context)
  const backup = join(root, 'saved-apns-registrations.json')
  await rename(registryFile, backup)
  await mkdir(registryFile, { mode: 0o700 })
  try {
    await expect(registry.disable(key)).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  } finally {
    await rmdir(registryFile)
  }
  expect(() => registry.snapshot()).toThrow('apns_admin_unavailable')

  // An owner without any last-known row can still log out without creating a sidecar.
  await expect(manager.logout({ ...owner, deviceId: 'never-enrolled' })).resolves.toBeUndefined()
  await expect(readFile(registryFile)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(manager.logout(owner)).rejects.toThrow('push_unavailable')

  await rename(backup, registryFile)
  expect(await manager.status()).toMatchObject({ configured: true })
  await expect(manager.logout(owner)).resolves.toBeUndefined()
  expect(JSON.parse(await readFile(registryFile, 'utf8'))).toMatchObject({
    registrations: [{ ...key, enabled: false }],
  })
}, winRecoveryTimeout)

it('fails closed immediately at the registry on a config write fault across stale reads, direct, queued, and background writes', async context => {
  const { manager, delivery, registry, coordinator, configFile, registryFile, bundleId, recovered, send, latchConfigWriteFailure, emitSessionChange, setReconcileResult } = await fixture(context)

  // 1. A mutation already queued behind an in-flight registry write fails closed as soon as the config fault latches.
  // Also seed a pending intent so background delivery reconciliation has work if the registry were still usable.
  const now = Date.now()
  await registry.transaction(state => ({
    ...state,
    pending: [{
      id: 'pending-bg-1',
      key,
      source: {
        sourceId: 'source-bg-1', sessionId: 'sess-bg', targetSessionId: 'sess-bg', category: 'question',
        createdAt: now, expiresAt: now + 60_000, lifetime: 'live',
      },
      ownerGeneration: 0,
      recipientGeneration: state.registrations[0]!.generation,
      attempts: 0,
      nextAttemptAt: now + 60_000,
    }],
  }))
  const realWrite = privateIo.writeApnsPrivateFile
  const firstWriteEntered = Promise.withResolvers<void>()
  const releaseFirstWrite = Promise.withResolvers<void>()
  let registryWriteCalls = 0
  const writeSpy = vi.spyOn(privateIo, 'writeApnsPrivateFile').mockImplementation(async (file, contents, limit, options) => {
    if (file === registryFile) {
      registryWriteCalls += 1
      if (registryWriteCalls === 1) {
        firstWriteEntered.resolve()
        await releaseFirstWrite.promise
      }
    }
    return realWrite(file, contents, limit, options)
  })
  let committedBeforeFault: ApnsSnapshot
  try {
    committedBeforeFault = registry.snapshot()
    const beforeFaultBytes = await readFile(registryFile)
    const firstTx = registry.transaction(state => ({ ...state, pending: [] }))
    const firstTxOutcome = firstTx.then(() => 'fulfilled' as const, (error: unknown) => error)
    await firstWriteEntered.promise
    const queuedTx = registry.transaction(state => state)
    const queuedTxOutcome = queuedTx.then(() => 'fulfilled' as const, (error: unknown) => error)

    // Trigger a real config write fault while firstTx is in flight and queuedTx is waiting on registry.queue.
    const backup = join(configFile, '..', 'saved-apns-config-queued.json')
    await rename(configFile, backup)
    await mkdir(configFile, { mode: 0o700 })
    try {
      await expect(manager.configure({ teamId: 'TEAM000001', keyId: 'KEY0000002', bundleId, environment: 'auto' }))
        .rejects.toMatchObject({ code: 'apns_admin_unavailable' })
    } finally {
      await rmdir(configFile)
      await rename(backup, configFile)
    }
    expect(() => registry.snapshot()).toThrow('apns_admin_unavailable')

    releaseFirstWrite.resolve()
    expect(await firstTxOutcome).toMatchObject({ code: 'apns_admin_unavailable' })
    expect(await queuedTxOutcome).toMatchObject({ code: 'apns_admin_unavailable' })
    expect(await readFile(registryFile)).toEqual(beforeFaultBytes)
    // The queued mutation must never have attempted disk I/O.
    expect(registryWriteCalls).toBe(1)
  } finally {
    releaseFirstWrite.resolve()
    writeSpy.mockRestore()
  }

  // 2. Immediately after the config fault (before any Refresh), phone & Host reads do not expose stale state.
  await expect(coordinator.apnsConfig(owner, key.installationId))
    .resolves.toEqual({ available: false, configured: false, ownerGeneration: 0 })
  await expect(registry.config(owner, key.installationId, undefined))
    .resolves.toEqual({ available: false, configured: false, ownerGeneration: 0 })
  await expect(delivery.notifyCustom({ sessionId: 'latched', title: 'Latched', body: 'Blocked' }))
    .rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  await expect(delivery.test(key)).rejects.toThrow('push_test_unavailable')
  expect(send).not.toHaveBeenCalled()

  // 3. Direct, coordinator, manager, and logout writes cannot overwrite a corrupt registry file before Refresh.
  await writeFile(registryFile, '{not json')
  setReconcileResult('stale')
  emitSessionChange('sess-bg')
  await Promise.resolve()
  await expect(coordinator.apnsDisable(owner, key.installationId)).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  await expect(registry.disable(key)).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  await expect(registry.transaction(state => state)).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  await expect(registry.invalidateDevices(owner.scopeId, [owner.deviceId])).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  await expect(delivery.invalidateDevices(owner.scopeId, [owner.deviceId])).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  await expect(manager.invalidateDevices(owner.scopeId, [owner.deviceId])).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  await expect(coordinator.logout(owner)).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  await expect(manager.logout(owner)).rejects.toThrow('push_unavailable')
  await expect(manager.logout({ ...owner, deviceId: 'never-enrolled' })).rejects.toThrow('push_unavailable')
  expect(await readFile(registryFile, 'utf8')).toBe('{not json')
  expect(recovered).not.toHaveBeenCalled()

  // 4. Direct/coordinator/manager writes also cannot overwrite a valid higher-generation registry file before Refresh.
  const changedDigest = createHash('sha256').update(changedToken).digest('hex')
  const higherGenSnapshot: ApnsSnapshot = {
    ...committedBeforeFault,
    ownerGenerationFloor: 40,
    registrations: committedBeforeFault.registrations.map(row => ({
      ...row, deviceToken: changedToken, tokenDigest: changedDigest, generation: 41,
    })),
  }
  const higherGenText = `${JSON.stringify(higherGenSnapshot)}\n`
  await writeFile(registryFile, higherGenText)
  await expect(coordinator.apnsDisable(owner, key.installationId)).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  await expect(registry.transaction(state => state)).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  await expect(manager.invalidateDevices(owner.scopeId, [owner.deviceId])).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  await expect(manager.logout(owner)).rejects.toThrow('push_unavailable')
  expect(await readFile(registryFile, 'utf8')).toBe(higherGenText)

  // 5. A failed Refresh when config is corrupt keeps the actual registry latched too.
  const validConfigText = await readFile(configFile, 'utf8')
  await writeFile(configFile, '{bad config')
  await expect(manager.status()).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  expect(recovered).not.toHaveBeenCalled()
  expect(() => registry.snapshot()).toThrow('apns_admin_unavailable')
  await expect(coordinator.apnsConfig(owner, key.installationId))
    .resolves.toEqual({ available: false, configured: false, ownerGeneration: 0 })
  expect(await readFile(registryFile, 'utf8')).toBe(higherGenText)

  // 6. Restoring valid config and calling Refresh recovers once with the higher-generation disk state intact.
  await writeFile(configFile, validConfigText)
  expect(await manager.status()).toMatchObject({ configured: true, keyId: 'KEY0000001' })
  expect(recovered).toHaveBeenCalledTimes(1)
  expect(registry.snapshot().ownerGenerationFloor).toBe(40)
  expect(registry.snapshot().registrations[0]).toMatchObject({ deviceToken: changedToken, generation: 41 })

  // 7. After a config write fault and missing sidecar, unknown owner logout still works while known owner fails closed.
  await latchConfigWriteFailure()
  await rm(registryFile)
  await expect(manager.logout({ ...owner, deviceId: 'never-enrolled' })).resolves.toBeUndefined()
  await expect(readFile(registryFile)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(manager.logout(owner)).rejects.toThrow('push_unavailable')
}, winRecoveryTimeout)

it('reloads and validates disk before latched Save without prior Refresh, preserving corrupt disk and higher generations', async context => {
  const { manager, registry, configFile, registryFile, bundleId, recovered, latchConfigWriteFailure } = await fixture(context)
  const committed = await latchConfigWriteFailure()
  const originalConfig = await readFile(configFile, 'utf8')
  const replacementKey = freshPrivateKeyPem()

  // Corrupt registry on disk: latched Save (without Refresh) fails closed without touching either file or running onRecovered.
  await writeFile(registryFile, '{not json')
  await expect(manager.configure({
    teamId: 'TEAM000001', keyId: 'KEY0000002', bundleId, environment: 'auto', p8PrivateKey: replacementKey,
  })).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  expect(await readFile(registryFile, 'utf8')).toBe('{not json')
  expect(await readFile(configFile, 'utf8')).toBe(originalConfig)
  expect(() => registry.snapshot()).toThrow('apns_admin_unavailable')
  expect(manager.canStartDelivery()).toBe(false)
  expect(recovered).not.toHaveBeenCalled()

  // Valid higher-generation registry on disk: latched Save (without Refresh) reloads disk and advances generation floor monotonically.
  const changedDigest = createHash('sha256').update(changedToken).digest('hex')
  await writeFile(registryFile, JSON.stringify({
    ...committed,
    ownerGenerationFloor: 40,
    registrations: committed.registrations.map(row => ({
      ...row, deviceToken: changedToken, tokenDigest: changedDigest, generation: 41,
    })),
  }))
  expect(await manager.configure({
    teamId: 'TEAM000001', keyId: 'KEY0000002', bundleId, environment: 'auto', p8PrivateKey: replacementKey,
  })).toEqual({
    configured: true, hasPrivateKey: true, teamId: 'TEAM000001', keyId: 'KEY0000002', bundleId, environment: 'auto',
  })
  expect(recovered).toHaveBeenCalledTimes(1)
  expect(manager.canStartDelivery()).toBe(true)
  const afterSaveDisk = JSON.parse(await readFile(registryFile, 'utf8')) as ApnsSnapshot
  expect(afterSaveDisk.registrations).toEqual([])
  expect(afterSaveDisk.ownerGenerationFloor).toBe(42)
  const enrolled = await registry.upsert(owner, {
    installationId: key.installationId, deviceToken: changedToken, bundleId, environment: 'sandbox', locale: 'en', preferences,
  }, manager.activeConfigSnapshot().value!)
  expect(enrolled.ownerGeneration).toBe(42)
  expect(enrolled.registration.generation).toBe(43)

  // Failed config save during latched Save keeps the registry latched and preserves the advanced generation floor on disk.
  await latchConfigWriteFailure()
  const configHardLink = join(configFile, '..', 'config-save-lock.json')
  await link(configFile, configHardLink)
  try {
    await expect(manager.configure({
      teamId: 'TEAM000001', keyId: 'KEY0000003', bundleId, environment: 'auto', p8PrivateKey: replacementKey,
    })).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
    expect(() => registry.snapshot()).toThrow('apns_admin_unavailable')
    expect(recovered).toHaveBeenCalledTimes(1)
    const afterFailedSaveDisk = JSON.parse(await readFile(registryFile, 'utf8')) as ApnsSnapshot
    expect(afterFailedSaveDisk.registrations).toEqual([])
    expect(afterFailedSaveDisk.ownerGenerationFloor).toBe(44)
  } finally {
    await unlink(configHardLink).catch(() => undefined)
  }
}, winRecoveryTimeout)

it('validates and reloads disk before latched Remove without prior Refresh and before deleting config', async context => {
  const { root, manager, registry, configFile, registryFile, recovered, latchConfigWriteFailure } = await fixture(context)
  const committed = await latchConfigWriteFailure()
  const originalConfig = await readFile(configFile, 'utf8')

  // Corrupt registry on disk: latched Remove (without Refresh) refuses BEFORE deleting apns-config.json or overwriting registry.
  await writeFile(registryFile, '{not json')
  await expect(manager.remove()).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  expect(await readFile(configFile, 'utf8')).toBe(originalConfig)
  expect(await readFile(registryFile, 'utf8')).toBe('{not json')
  expect(() => registry.snapshot()).toThrow('apns_admin_unavailable')
  expect(manager.canStartDelivery()).toBe(false)
  expect(recovered).not.toHaveBeenCalled()

  // Valid higher-generation registry on disk, but config delete fails (hardlink): registry stays untouched and latched.
  const changedDigest = createHash('sha256').update(changedToken).digest('hex')
  const higherGenText = `${JSON.stringify({
    ...committed,
    ownerGenerationFloor: 50,
    registrations: committed.registrations.map(row => ({
      ...row, deviceToken: changedToken, tokenDigest: changedDigest, generation: 51,
    })),
  })}\n`
  await writeFile(registryFile, higherGenText)
  const configHardLink = join(root, 'mobile-push', 'config-delete-lock.json')
  await link(configFile, configHardLink)
  try {
    await expect(manager.remove()).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
    // Crash-safe remove ordering clears registrations with a monotonic floor BEFORE attempting config delete.
    const afterFailedDeleteDisk = JSON.parse(await readFile(registryFile, 'utf8')) as ApnsSnapshot
    expect(afterFailedDeleteDisk.registrations).toEqual([])
    expect(afterFailedDeleteDisk.ownerGenerationFloor).toBe(52)
    expect(() => registry.snapshot()).toThrow('apns_admin_unavailable')
    expect(recovered).not.toHaveBeenCalled()
  } finally {
    await unlink(configHardLink).catch(() => undefined)
  }

  // Once config delete can succeed: latched Remove (without Refresh) deletes config and clears registry using the reloaded floor.
  expect(await manager.remove()).toEqual({ configured: false, hasPrivateKey: false })
  await expect(readFile(configFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  const afterRemoveDisk = JSON.parse(await readFile(registryFile, 'utf8')) as ApnsSnapshot
  expect(afterRemoveDisk.registrations).toEqual([])
  expect(afterRemoveDisk.ownerGenerationFloor).toBe(53)
  expect(recovered).toHaveBeenCalledTimes(1)
  expect(manager.canStartDelivery()).toBe(true)
  expect(manager.activeConfigSnapshot().value).toBeUndefined()
}, winRecoveryTimeout)

it('fails closed on Refresh when disk is missing, rolled back to older consent/generations, or mutates consent at equal generation', async context => {
  const { manager, registry, registryFile, bundleId, recovered, latchConfigWriteFailure } = await fixture(context)
  // Capture the older enabled snapshot (generation 1, ownerGeneration 0) with the same config fingerprint.
  const oldEnabledText = await readFile(registryFile, 'utf8')
  const oldEnabledSnapshot = registry.snapshot()
  expect(oldEnabledSnapshot.ownerGenerationFloor).toBe(1)
  expect(oldEnabledSnapshot.registrations[0]).toMatchObject({ enabled: true, generation: 2 })

  // Durably log out owner -> advances ownerGeneration to 2 and row generation to 3 with enabled: false.
  await manager.logout(owner)
  const loggedOutText = await readFile(registryFile, 'utf8')
  const loggedOutSnapshot = registry.snapshot()
  expect(loggedOutSnapshot.registrations[0]).toMatchObject({ enabled: false, generation: 3 })
  expect(loggedOutSnapshot.ownerGenerations.find(row => row.deviceId === owner.deviceId)?.generation).toBe(2)

  // Latch via config write fault while registry remembers the disabled gen-2/owner-1 state.
  await latchConfigWriteFailure()

  // 1. Rollback resurrection attempt: restoring the old enabled gen-1 snapshot (same config fingerprint) MUST fail closed.
  await writeFile(registryFile, oldEnabledText)
  await expect(manager.status()).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  expect(recovered).not.toHaveBeenCalled()
  expect(manager.canStartDelivery()).toBe(false)
  expect(() => registry.snapshot()).toThrow('apns_admin_unavailable')
  expect(await readFile(registryFile, 'utf8')).toBe(oldEnabledText)

  // 2. Equal-generation incompatible consent mutation (disabled -> enabled at gen 2, or preferences mutation at gen 2) MUST fail closed.
  const tamperedEnabledSameGen: ApnsSnapshot = {
    ...loggedOutSnapshot,
    registrations: loggedOutSnapshot.registrations.map(row => ({ ...row, enabled: true })),
  }
  await writeFile(registryFile, JSON.stringify(tamperedEnabledSameGen))
  await expect(manager.status()).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  const tamperedPrefsSameGen: ApnsSnapshot = {
    ...loggedOutSnapshot,
    registrations: loggedOutSnapshot.registrations.map(row => ({
      ...row, preferences: { ...row.preferences, question: false },
    })),
  }
  await writeFile(registryFile, JSON.stringify(tamperedPrefsSameGen))
  await expect(manager.status()).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  expect(recovered).not.toHaveBeenCalled()

  // 3. Missing disk (ENOENT) after known generations/consent MUST fail closed without clearing known logout guard.
  await rm(registryFile)
  await expect(manager.status()).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  await expect(readFile(registryFile)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(manager.logout(owner)).rejects.toThrow('push_unavailable')
  expect(recovered).not.toHaveBeenCalled()

  // 4. Valid non-regressed restoration (exact logged-out gen-2 snapshot) recovers cleanly.
  await privateIo.writeApnsPrivateFile(registryFile, loggedOutText, registryStateLimit)
  await expect(manager.status()).resolves.toMatchObject({ configured: true, keyId: 'KEY0000001' })
  expect(recovered).toHaveBeenCalledTimes(1)
  expect(registry.snapshot().registrations[0]).toMatchObject({ enabled: false, generation: 3 })

  // 5. Cleared higher floor (floor = 4, zero registrations) cannot regress to ENOENT or floor = 3 on Refresh.
  await registry.clear()
  expect(registry.snapshot().ownerGenerationFloor).toBe(4)
  await latchConfigWriteFailure()
  await rm(registryFile)
  await expect(manager.status()).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  await privateIo.writeApnsPrivateFile(registryFile, JSON.stringify({ version: 1, ownerGenerations: [], ownerGenerationFloor: 3, registrations: [], pending: [], receipts: [], references: [] }), registryStateLimit)
  await expect(manager.status()).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  expect(recovered).toHaveBeenCalledTimes(1)

  // 6. Valid non-regressed external repair (floor 4, newer enrollment at gen 5) recovers and preserves monotonic generations.
  const repairedDigest = createHash('sha256').update(changedToken).digest('hex')
  const repairedSnapshot: ApnsSnapshot = {
    version: 1,
    ownerGenerations: [],
    ownerGenerationFloor: 4,
    registrations: [{
      ...oldEnabledSnapshot.registrations[0]!,
      deviceToken: changedToken,
      tokenDigest: repairedDigest,
      generation: 5,
      enabled: true,
      health: 'ready',
    }],
    pending: [],
    receipts: [],
    references: [],
  }
  await privateIo.writeApnsPrivateFile(registryFile, JSON.stringify(repairedSnapshot), registryStateLimit)
  await expect(manager.status()).resolves.toMatchObject({ configured: true, keyId: 'KEY0000001' })
  expect(recovered).toHaveBeenCalledTimes(2)
  expect(registry.snapshot().ownerGenerationFloor).toBe(4)
  expect(registry.snapshot().registrations[0]).toMatchObject({ deviceToken: changedToken, generation: 5, enabled: true })
  const nextEnrolled = await registry.upsert(owner, {
    installationId: key.installationId, deviceToken: originalToken, bundleId, environment: 'sandbox', locale: 'en', preferences,
  }, manager.activeConfigSnapshot().value!)
  expect(nextEnrolled.ownerGeneration).toBe(4)
  expect(nextEnrolled.registration.generation).toBe(6)
}, winRecoveryTimeout)

it('aborts an in-flight mutating registry write before rename when a config fault latches or disk changes in place', async ({ onTestFinished }) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-apns-prepromote-'))
  const configFile = join(root, 'mobile-push', 'apns-config.json')
  const registryFile = join(root, 'mobile-push', 'apns-registrations.json')
  let pauseNextTmp = false
  let enteredPrePromote = Promise.withResolvers<void>()
  let releasePrePromote = Promise.withResolvers<void>()
  let registryRenameCount = 0

  vi.resetModules()
  vi.doMock('node:fs/promises', async importOriginal => {
    const fs = await importOriginal<typeof import('node:fs/promises')>()
    return {
      ...fs,
      lstat: async (path: Parameters<typeof fs.lstat>[0], opts?: Parameters<typeof fs.lstat>[1]) => {
        if (pauseNextTmp && typeof path === 'string' && path.includes('.apns-registrations.json.') && path.endsWith('.tmp')) {
          pauseNextTmp = false
          enteredPrePromote.resolve()
          await releasePrePromote.promise
        }
        return fs.lstat(path, opts as never)
      },
      rename: async (from: Parameters<typeof fs.rename>[0], to: Parameters<typeof fs.rename>[1]) => {
        if (to === registryFile) registryRenameCount += 1
        return fs.rename(from, to)
      },
    }
  })

  let manager: { close: () => Promise<void> } | undefined
  onTestFinished(async () => {
    releasePrePromote.resolve()
    try { await manager?.close() } finally {
      vi.doUnmock('node:fs/promises')
      vi.resetModules()
      await rm(root, { recursive: true, force: true })
    }
  })

  const { ApnsOwnerManager: MockedManager } = await import('../src/plugin.js')
  const { ApnsSender: MockedSender } = await import('../src/mobile-push/apns-sender.js')
  const sender = new MockedSender({ connect: () => { throw new Error('APNs transport disabled') } })
  const mgr = new MockedManager(root, { sender })
  manager = mgr
  await mgr.initialize()
  const bundleId = 'io.example.dshmobile'
  await mgr.configure({
    teamId: 'TEAM000001', keyId: 'KEY0000001', bundleId, environment: 'auto', p8PrivateKey: freshPrivateKeyPem(),
  })
  const delivery = mgr.createDelivery(makeHost().host)
  const { registry } = mgr.coordinatorFor(delivery)
  await registry.upsert(owner, {
    installationId: key.installationId, deviceToken: originalToken, bundleId, environment: 'sandbox', locale: 'en', preferences,
  }, mgr.activeConfigSnapshot().value!)
  const enabledBytes = await readFile(registryFile, 'utf8')

  // Case 1: Real mutating disable(key) paused right before rename; config fault latches -> rename MUST NOT execute and disk stays enabled.
  registryRenameCount = 0
  enteredPrePromote = Promise.withResolvers<void>()
  releasePrePromote = Promise.withResolvers<void>()
  pauseNextTmp = true
  const mutatingDisable = registry.disable(key)
  const disableOutcome = mutatingDisable.then(() => 'fulfilled' as const, (error: unknown) => error)
  await enteredPrePromote.promise

  const backup1 = join(root, 'saved-config-1.json')
  await rename(configFile, backup1)
  await mkdir(configFile, { mode: 0o700 })
  try {
    await expect(mgr.configure({ teamId: 'TEAM000001', keyId: 'KEY0000002', bundleId, environment: 'auto' }))
      .rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  } finally {
    await rmdir(configFile)
    await rename(backup1, configFile)
  }
  releasePrePromote.resolve()
  expect(await disableOutcome).toMatchObject({ code: 'apns_admin_unavailable' })
  expect(registryRenameCount).toBe(0)
  expect(await readFile(registryFile, 'utf8')).toBe(enabledBytes)
  expect((await readdir(dirname(registryFile))).filter(name => name.endsWith('.tmp'))).toEqual([])

  // Recover and test Case 2: real mutating transaction paused before rename while disk is overwritten in place on the same inode + config fault latches.
  await expect(mgr.status()).resolves.toMatchObject({ configured: true, keyId: 'KEY0000001' })
  const inodeBefore = (await lstat(registryFile)).ino
  registryRenameCount = 0
  enteredPrePromote = Promise.withResolvers<void>()
  releasePrePromote = Promise.withResolvers<void>()
  pauseNextTmp = true
  const now = Date.now()
  const mutatingTx = registry.transaction(state => ({
    ...state,
    pending: [{
      id: 'pre-promote-intent',
      key,
      source: {
        sourceId: 'src-pre-promote', sessionId: 'sess-pp', targetSessionId: 'sess-pp', category: 'question',
        createdAt: now, expiresAt: now + 60_000, lifetime: 'live',
      },
      ownerGeneration: 0,
      recipientGeneration: state.registrations[0]!.generation,
      attempts: 0,
      nextAttemptAt: now + 60_000,
    }],
  }))
  const txOutcome = mutatingTx.then(() => 'fulfilled' as const, (error: unknown) => error)
  await enteredPrePromote.promise

  await writeFile(registryFile, '{corrupt-same-inode')
  expect((await lstat(registryFile)).ino).toBe(inodeBefore)
  const backup2 = join(root, 'saved-config-2.json')
  await rename(configFile, backup2)
  await mkdir(configFile, { mode: 0o700 })
  try {
    await expect(mgr.configure({ teamId: 'TEAM000001', keyId: 'KEY0000002', bundleId, environment: 'auto' }))
      .rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  } finally {
    await rmdir(configFile)
    await rename(backup2, configFile)
  }
  releasePrePromote.resolve()
  expect(await txOutcome).toMatchObject({ code: 'apns_admin_unavailable' })
  expect(registryRenameCount).toBe(0)
  expect(await readFile(registryFile, 'utf8')).toBe('{corrupt-same-inode')
  expect(() => registry.snapshot()).toThrow('apns_admin_unavailable')
  expect((await readdir(dirname(registryFile))).filter(name => name.endsWith('.tmp'))).toEqual([])
  await delivery.close()
}, winRecoveryTimeout)

it('fails closed in healthy remove() without deleting apns-config.json when apns-registrations.json is corrupt on disk', async context => {
  const { manager, registry, configFile, registryFile, recovered } = await fixture(context)
  const originalConfig = await readFile(configFile, 'utf8')
  // Manager is healthy (wasHealthy === true), but disk apns-registrations.json is invalid before remove().
  await writeFile(registryFile, '{not json')
  await expect(manager.remove()).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
  expect(await readFile(configFile, 'utf8')).toBe(originalConfig)
  expect(await readFile(registryFile, 'utf8')).toBe('{not json')
  expect(() => registry.snapshot()).toThrow('apns_admin_unavailable')
  expect(manager.canStartDelivery()).toBe(false)
  expect(recovered).not.toHaveBeenCalled()
}, winRecoveryTimeout)
