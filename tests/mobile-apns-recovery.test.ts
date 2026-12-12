import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi, type TestContext } from 'vitest'
import type { ApnsDelivery } from '../src/mobile-push/apns-delivery.js'
import * as privateIo from '../src/mobile-push/apns-private-io.js'
import { ApnsSender } from '../src/mobile-push/apns-sender.js'
import type { PushHost } from '../src/mobile-push/contracts.js'
import { ApnsOwnerManager } from '../src/plugin.js'

const owner = { scopeId: 'scope-a', deviceId: 'device-a', origin: 'https://mobile.example.test' }
const key = { ...owner, installationId: 'installation-a' }
const preferences = { question: true, plan: true, approval: true, response: true, goal: true, failure: true }
const originalToken = 'ab'.repeat(32)
const changedToken = 'cd'.repeat(32)
const host: PushHost = {
  available: true,
  subscribe: () => () => undefined,
  reconcile: async () => 'eligible',
  eligible: async () => true,
  sessionExists: async () => true,
  resolveTarget: async source => ({ sessionId: source.targetSessionId, interaction: 'current' }),
  close: async () => undefined,
}

function offlineSender(): ApnsSender {
  return new ApnsSender({ connect: () => { throw new Error('APNs transport is disabled in this fixture') } })
}

async function fixture({ onTestFinished }: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-apns-recovery-'))
  const configFile = join(root, 'mobile-push', 'apns-config.json')
  const registryFile = join(root, 'mobile-push', 'apns-registrations.json')
  const sender = offlineSender()
  const send = vi.spyOn(sender, 'send').mockImplementation(async input =>
    await input.beforeRequest(new AbortController().signal) ? { kind: 'accepted' } : { kind: 'cancelled' })
  const recovered = vi.fn()
  const manager = new ApnsOwnerManager(root, { sender, onRecovered: recovered })
  let mountedDelivery: ApnsDelivery | undefined
  onTestFinished(async () => {
    try { await mountedDelivery?.close() } finally {
      try { await manager.close() } finally { await rm(root, { recursive: true, force: true }) }
    }
  })
  await manager.initialize()
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const bundleId = 'io.example.dshmobile'
  await manager.configure({
    teamId: 'TEAM000001', keyId: 'KEY0000001', bundleId, environment: 'auto',
    p8PrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  })
  const delivery = mountedDelivery = manager.createDelivery(host)
  await delivery.start()
  manager.attachDelivery(delivery)
  delivery.attachOrigin({ ...owner, authorizedDevices: async () => [{ id: owner.deviceId, expiresAt: Date.now() + 60_000 }] })
  const { registry } = manager.coordinatorFor(delivery)
  await registry.upsert(owner, {
    installationId: key.installationId, deviceToken: originalToken, bundleId, environment: 'sandbox', locale: 'en', preferences,
  }, manager.activeConfigSnapshot().value!)

  const latchConfigWriteFailure = async () => {
    // Make the real config writer fail before touching the registry, then put back the original config.
    const backup = join(root, 'saved-apns-config.json')
    await rename(configFile, backup)
    await mkdir(configFile, { mode: 0o700 })
    try {
      await expect(manager.configure({ teamId: 'TEAM000001', keyId: 'KEY0000002', bundleId, environment: 'auto' }))
        .rejects.toMatchObject({ code: 'apns_admin_unavailable' })
    } finally {
      await rmdir(configFile)
      await rename(backup, configFile)
    }
    expect(manager.canStartDelivery()).toBe(false)
    expect(manager.activeConfigSnapshot().value).toBeUndefined()
    expect(registry.snapshot().registrations[0]?.deviceToken).toBe(originalToken)
    expect(recovered).not.toHaveBeenCalled()
  }
  return { root, manager, delivery, registry, configFile, registryFile, recovered, send, latchConfigWriteFailure }
}

it('keeps a mounted APNs owner fail-closed until both restored stores validate', async context => {
  const { root, manager, delivery, registry, registryFile, recovered, send, latchConfigWriteFailure } = await fixture(context)
  await latchConfigWriteFailure()
  const committed = registry.snapshot()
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
})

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
})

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
  await expect(registry.config(owner, key.installationId, manager.activeConfigSnapshot().value)).resolves.toMatchObject({
    registration: { enabled: false, health: 'repair-required', error: 'apns_configuration_changed' },
  })
  await expect(delivery.test(key)).rejects.toThrow('push_test_unavailable')
  expect(send).not.toHaveBeenCalled()
  expect(await readFile(registryFile, 'utf8')).toBe(registryBytes)
  expect(recovered).toHaveBeenCalledTimes(1)
})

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
})
