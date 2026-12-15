import { createHash } from 'node:crypto'
import { link, mkdtemp, readFile, readdir, realpath, rm, stat, truncate, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ApnsConfig } from '../src/mobile-push/apns-config.js'
import { writeApnsPrivateFile } from '../src/mobile-push/apns-private-io.js'
import { ApnsRegistry, type ApnsSnapshot } from '../src/mobile-push/apns-registry.js'
import type { PushRecipientKey } from '../src/mobile-push/contracts.js'
import { JsonPushStore } from '../src/mobile-push/store.js'

const owner = { scopeId: 'scope-a', deviceId: 'device-a', origin: 'https://a.example' }
const key = { ...owner, installationId: 'installation-a' }
const upperUUID = 'A1B2C3D4-E5F6-4789-ABCD-EF0123456789'
const lowerUUID = upperUUID.toLowerCase()
const preferences = { question: true, plan: false, approval: true, response: true, goal: false, failure: true }
const config: ApnsConfig = {
  version: 1, teamId: 'TEAM000001', keyId: 'KEY0000001', bundleId: 'app.example.mobile', environment: 'auto',
  p8PrivateKey: 'test-only; the registry does not parse or use the signing key',
}
const enrollment = {
  installationId: key.installationId, deviceToken: 'AB'.repeat(32), bundleId: config.bundleId,
  environment: 'sandbox', locale: 'en', preferences,
} as const
const stateLimit = 4 * 1024 * 1024
const winMultiCommitTimeout = process.platform === 'win32' ? 60_000 : undefined
const roots: string[] = []
const registries: ApnsRegistry[] = []

afterEach(async () => {
  await Promise.all(registries.splice(0).map(registry => registry.close()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

function registryFor(file: string) {
  const registry = new ApnsRegistry(file)
  registries.push(registry)
  return registry
}

async function fixture() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-apns-registry-'))
  roots.push(root)
  const file = join(root, 'apns-registrations.json')
  const registry = registryFor(file)
  await registry.initialize()
  return { root, file, registry }
}

function enroll(registry: ApnsRegistry, recipient: PushRecipientKey = key) {
  const { installationId, ...recipientOwner } = recipient
  return registry.upsert(recipientOwner, { ...enrollment, installationId }, config)
}

function ledger(recipient = key, id = 'one', recipientGeneration = 1, ownerGeneration = 0, expiresAt = Date.now() + 600_000) {
  const source = {
    sourceId: `source:${id}`, sessionId: 'session-one', targetSessionId: 'private-target', category: 'question',
    createdAt: expiresAt - 600_000, expiresAt, lifetime: 'live',
  } as const
  return {
    intent: { id, key: recipient, source, recipientGeneration, ownerGeneration, attempts: 0, nextAttemptAt: source.createdAt },
    receipt: { sourceId: source.sourceId, key: recipient, recipientGeneration, expiresAt },
    reference: { reference: `ref:${id}`, key: recipient, source, expiresAt },
  }
}

async function seedLedger(registry: ApnsRegistry, ...rows: ReturnType<typeof ledger>[]) {
  return registry.transaction(snapshot => ({
    ...snapshot, pending: [...snapshot.pending, ...rows.map(row => row.intent)],
    receipts: [...snapshot.receipts, ...rows.map(row => row.receipt)],
    references: [...snapshot.references, ...rows.map(row => row.reference)],
  }))
}

function expected(registry: ApnsRegistry, isConfigCurrent = () => true) {
  const row = registry.snapshot().registrations.find(row => row.deviceId === key.deviceId && row.origin === key.origin)!
  return { generation: row.generation, tokenDigest: row.tokenDigest, configFingerprint: row.configFingerprint, isConfigCurrent }
}

function staleAfterAdmission(registry: ApnsRegistry) {
  let current = true
  return expected(registry, () => {
    // Invalidate while the private writer is awaiting I/O, not before settlement admission.
    queueMicrotask(() => { current = false })
    return current
  })
}

describe('APNs registration sidecar', () => {
  it('restores independent private state without changing the Web Push v1 bytes', async () => {
    const { root, file, registry } = await fixture()
    const webFile = join(root, 'push-state.json')
    const original = Buffer.from(' {"version":1, "ownerGenerations":[], "registrations":[], "pending":[], "receipts":[], "references":[]}\n')
    await writeFile(webFile, original, { mode: 0o600 })
    expect((await new JsonPushStore(webFile).load()).version).toBe(1)

    await enroll(registry)
    const committed = await seedLedger(registry, ledger())
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
    await registry.close()
    expect(() => registry.snapshot()).toThrow('apns_admin_unavailable')
    const reopened = registryFor(file)
    await reopened.initialize()
    expect(reopened.snapshot()).toEqual(committed)
    expect(await readFile(webFile)).toEqual(original)

    const view = await reopened.config(owner, key.installationId, config)
    expect(view.registration).toEqual({
      generation: 1, preferences, enabled: true, health: 'ready',
      tokenDigest: createHash('sha256').update('ab'.repeat(32), 'utf8').digest('hex'), environment: 'sandbox',
    })
    expect(JSON.stringify(view)).not.toMatch(/device-a|private-target|app\.example|configFingerprint|deviceToken/u)
  }, winMultiCommitTimeout)

  it('fails closed on a physical write failure without committing the candidate', async () => {
    const { root, file, registry } = await fixture()
    await enroll(registry)
    const original = await readFile(file)
    const shadow = join(root, 'owned-hard-link.json')
    await link(file, shadow)

    await expect(registry.disable(key)).rejects.toThrow('apns_admin_unavailable')
    expect(await readFile(shadow)).toEqual(original)
    expect(() => registry.snapshot()).toThrow('apns_admin_unavailable')
    expect(await registry.config(owner, key.installationId, config)).toEqual({ available: false, configured: false, ownerGeneration: 0 })
    await expect(registry.upsert(owner, enrollment, config)).rejects.toThrow('apns_admin_unavailable')
    await unlink(shadow)
    await registry.initialize()
    expect((await registry.config(owner, key.installationId, config)).registration?.enabled).toBe(true)
  }, winMultiCommitTimeout)

  it('guards by installation, exact Owner and both mutation generations', async () => {
    const { registry } = await fixture()
    const otherDevice = { ...key, deviceId: 'device-b' }
    const otherOrigin = { ...key, origin: 'https://b.example' }
    const otherInstallation = { ...key, installationId: 'installation-b' }
    const emptyProjection = { available: true, configured: true, ownerGeneration: 0 }
    const first = await enroll(registry)
    for (const recipient of [otherDevice, otherOrigin, otherInstallation]) {
      expect(await registry.config(recipient, recipient.installationId, config)).toEqual(emptyProjection)
      await expect(registry.preferences(recipient, preferences, { ownerGeneration: 0, registrationGeneration: 1 }, config))
        .rejects.toThrow('push_conflict')
      await enroll(registry, recipient) // The same token must not transfer the original row.
    }
    expect(registry.snapshot().registrations).toHaveLength(4)

    const second = await enroll(registry)
    expect(second.registration.generation).toBeGreaterThan(first.registration.generation)
    await registry.disable(key, first.registration.generation)
    expect((await registry.config(owner, key.installationId, config)).registration?.enabled).toBe(true)
    await expect(registry.preferences(key, preferences, { ownerGeneration: 0, registrationGeneration: first.registration.generation }, config))
      .rejects.toThrow('push_conflict')
    const updated = await registry.preferences(key, { ...preferences, plan: true }, { ownerGeneration: 0, registrationGeneration: second.registration.generation }, config)
    expect(updated.preferences.plan).toBe(true)
    expect(updated.generation).toBeGreaterThan(second.registration.generation)

    await seedLedger(registry, ledger(key, 'own', updated.generation), ledger(otherOrigin, 'foreign'), ledger(otherInstallation, 'second-installation'))
    await registry.disable(key, updated.generation)
    expect(registry.snapshot().references.map(row => row.reference)).toEqual(['ref:foreign', 'ref:second-installation'])
    await expect(registry.preferences(otherInstallation, preferences, { ownerGeneration: 0, registrationGeneration: 1 }, config))
      .rejects.toThrow('push_conflict')
    await registry.disableOwner(owner)
    expect(registry.snapshot().pending.map(row => row.id)).toEqual(['foreign'])
    expect(registry.snapshot().references.map(row => row.reference)).toEqual(['ref:foreign'])
    await registry.invalidateDevices(owner.scopeId, [owner.deviceId])
    expect(registry.snapshot().registrations.map(row => row.deviceId)).toEqual(['device-b'])
    const rebound = await enroll(registry)
    expect(rebound.registration.generation).toBeGreaterThan(updated.generation)
  }, winMultiCommitTimeout)

  it('uses one registration per owner for all spellings of an installation UUID', async () => {
    const { registry } = await fixture()
    const upper = { ...key, installationId: upperUUID }
    const lower = { ...key, installationId: lowerUUID }
    const first = await enroll(registry, upper)
    expect((await registry.config(owner, lowerUUID, config)).registration).toEqual(first.registration)
    expect(registry.snapshot().registrations[0]?.installationId).toBe(lowerUUID)
    const next = await enroll(registry, lower)
    expect(next.registration.generation).toBeGreaterThan(first.registration.generation)
    await registry.disable(upper, first.registration.generation)
    expect(registry.snapshot().registrations).toHaveLength(1)
    expect((await registry.config(owner, upperUUID, config)).registration).toEqual(next.registration)
    await enroll(registry, { ...upper, origin: 'https://b.example' })
    await registry.disable(upper)
    expect((await registry.config(owner, lowerUUID, config)).registration?.enabled).toBe(false)
    expect((await registry.config({ ...owner, origin: 'https://b.example' }, lowerUUID, config)).registration?.enabled).toBe(true)
  }, winMultiCommitTimeout)

  it('finds a historical uppercase UUID without adopting orphaned delivery work from a case alias', async () => {
    const { file, registry } = await fixture()
    await enroll(registry)
    const original = registry.snapshot()
    await registry.close()
    const live = ledger({ ...key, installationId: upperUUID }, 'live')
    const orphan = ledger({ ...key, installationId: lowerUUID }, 'orphan')
    await writeApnsPrivateFile(file, JSON.stringify({
      ...original, registrations: [{ ...original.registrations[0]!, installationId: upperUUID }],
      pending: [live.intent, orphan.intent], receipts: [live.receipt, orphan.receipt], references: [live.reference, orphan.reference],
    }), stateLimit)
    const reopened = registryFor(file)
    await reopened.initialize()
    const refreshed = await reopened.refreshToken(owner, { ...enrollment, installationId: lowerUUID, deviceToken: 'cd'.repeat(32) }, config)
    expect((await reopened.config(owner, upperUUID, config)).registration).toEqual(refreshed)
    expect(reopened.snapshot()).toMatchObject({ pending: [live.intent], receipts: [live.receipt], references: [live.reference] })
    await reopened.disable({ ...key, installationId: lowerUUID })
    expect(reopened.snapshot()).toMatchObject({ pending: [], receipts: [], references: [], registrations: [{ enabled: false }] })
  }, winMultiCommitTimeout)

  it('compares both Repair generations inside the queued withdrawal, leaving stale sources untouched', async () => {
    const { registry } = await fixture()
    const { registration, ownerGeneration } = await enroll(registry)
    const revoke = registry.invalidateDevices(owner.scopeId, ['other-device'])
    const stale = registry.disable(key, registration.generation, ownerGeneration)
    await Promise.all([revoke, expect(stale).rejects.toThrow('push_conflict')])
    const current = await registry.config(owner, key.installationId, config)
    expect(current.ownerGeneration).toBeGreaterThan(ownerGeneration)
    expect(current.registration).toEqual(registration)
    await expect(registry.disable(key, registration.generation + 1, current.ownerGeneration)).rejects.toThrow('push_conflict')
    await registry.disable(key, registration.generation, current.ownerGeneration)
    const retired = await registry.config(owner, key.installationId, config)
    expect(retired.registration).toMatchObject({ enabled: false, preferences })
    await expect(registry.disable(key, retired.registration!.generation, retired.ownerGeneration)).rejects.toThrow('push_conflict')
    expect(await registry.config(owner, key.installationId, config)).toEqual(retired)
  }, winMultiCommitTimeout)

  it('drops expired and non-current queued delivery state on reopen', async () => {
    const { file, registry } = await fixture()
    const first = await enroll(registry)
    const live = ledger()
    const expired = ledger(key, 'expired', first.registration.generation, first.ownerGeneration, Date.now() - 1)
    const stale = ledger(key, 'stale', 99)
    const revoked = ledger({ ...key, deviceId: 'revoked' }, 'revoked')
    const stored: ApnsSnapshot = {
      ...registry.snapshot(), pending: [expired.intent, live.intent, stale.intent, revoked.intent],
      receipts: [expired.receipt, live.receipt, stale.receipt, revoked.receipt],
      references: [expired.reference, live.reference, revoked.reference],
    }
    await registry.close()
    await writeApnsPrivateFile(file, JSON.stringify(stored), stateLimit)
    const reopened = registryFor(file)
    await reopened.initialize()
    expect(reopened.snapshot()).toMatchObject({ pending: [live.intent], receipts: [live.receipt], references: [live.reference] })
  }, winMultiCommitTimeout)

  it.each(['another transaction', 'reopen'] as const)('preserves other devices’ pending delivery after revocation and %s', async (next) => {
    const { file, registry } = await fixture()
    const sameScope = { ...key, deviceId: 'device-b' }
    // Revoking device-a in scope-a must not revoke the same device ID in scope-b.
    const otherScope = { ...key, scopeId: 'scope-b' }
    await Promise.all([enroll(registry), enroll(registry, sameScope), enroll(registry, otherScope)])
    await seedLedger(registry, ledger(key, 'revoked'), ledger(sameScope, 'same-scope'), ledger(otherScope, 'other-scope'))
    expect(registry.snapshot().pending.map(row => row.id)).toEqual(['revoked', 'same-scope', 'other-scope'])

    await registry.invalidateDevices(owner.scopeId, [owner.deviceId])
    const expectedIds = ['same-scope', 'other-scope']
    expect(registry.snapshot().pending.map(row => row.id)).toEqual(expectedIds)
    expect(registry.snapshot().references.map(row => row.reference)).toEqual(['ref:same-scope', 'ref:other-scope'])
    if (next === 'another transaction') {
      const updated = await registry.transaction(state => state)
      expect(updated.pending.map(row => row.id)).toEqual(expectedIds)
    }

    await registry.close()
    const reopened = registryFor(file)
    await reopened.initialize()
    expect(reopened.snapshot().pending.map(row => row.id)).toEqual(expectedIds)
    expect(reopened.snapshot().references.map(row => row.reference)).toEqual(['ref:same-scope', 'ref:other-scope'])
  }, winMultiCommitTimeout)

  it('queues fresh consent after clear without admitting the withdrawn generation', async () => {
    const { file, registry } = await fixture()
    const first = await enroll(registry)
    const old = ledger(key, 'withdrawn', first.registration.generation).intent
    await registry.transaction(state => ({ ...state, pending: [old] }))
    expect(registry.snapshot().pending.map(row => row.id)).toEqual(['withdrawn'])
    await registry.clear()
    expect(registry.snapshot().pending).toEqual([])

    const replacement = await enroll(registry)
    expect(replacement.ownerGeneration).toBeGreaterThan(first.ownerGeneration)
    expect(replacement.registration.generation).toBeGreaterThan(first.registration.generation)
    // The neutral ownerGeneration field remains zero for APNs delivery, independent of the phone/API owner floor.
    const fresh = ledger(key, 'new-consent', replacement.registration.generation).intent
    const updated = await registry.transaction(state => ({ ...state, pending: [old, fresh] }))
    expect(updated.pending.map(row => row.id)).toEqual(['new-consent'])
    await registry.close()
    const reopened = registryFor(file)
    await reopened.initialize()
    expect(reopened.snapshot().pending.map(row => row.id)).toEqual(['new-consent'])
  }, winMultiCommitTimeout)

  it('rejects queued delivery even with an exact generation match on a disabled recipient', async () => {
    const { registry } = await fixture()
    await enroll(registry)
    await registry.disable(key)
    const disabled = await registry.config(owner, key.installationId, config)
    const intent = ledger(key, 'disabled', disabled.registration!.generation, disabled.ownerGeneration).intent
    const updated = await registry.transaction(state => ({ ...state, pending: [intent] }))
    expect(updated.pending).toEqual([])
  }, winMultiCommitTimeout)

  it('normalizes token refresh without granting consent or bumping the generation', async () => {
    const { file, registry } = await fixture()
    const first = await enroll(registry)
    const refreshed = await registry.refreshToken(owner, { ...enrollment, deviceToken: 'CD'.repeat(32) }, config)
    expect(refreshed.generation).toBe(first.registration.generation)
    expect(refreshed.tokenDigest).toBe(createHash('sha256').update('cd'.repeat(32), 'utf8').digest('hex'))
    expect(registry.snapshot().registrations[0]?.deviceToken).toBe('cd'.repeat(32))
    const bytes = await readFile(file)
    expect(await registry.refreshToken(owner, { ...enrollment, deviceToken: 'cd'.repeat(32) }, config)).toEqual(refreshed)
    expect(await readFile(file)).toEqual(bytes)

    await expect(registry.refreshToken(owner, { ...enrollment, installationId: 'absent' }, config)).rejects.toThrow('apns_not_enrolled')
    await expect(registry.refreshToken(owner, { ...enrollment, environment: 'production' }, config)).rejects.toThrow('apns_environment_mismatch')
    await expect(registry.refreshToken(owner, { ...enrollment, bundleId: 'app.example.other' }, config)).rejects.toThrow('apns_bundle_mismatch')
    await registry.settleRecipient(key, expected(registry), { kind: 'repair-required', reason: 'apns_bad_device_token' })
    await expect(registry.refreshToken(owner, enrollment, config)).rejects.toThrow('push_conflict')
    await enroll(registry)
    await registry.disable(key)
    await expect(registry.refreshToken(owner, enrollment, config)).rejects.toThrow('push_conflict')
  }, winMultiCommitTimeout)

  it('fails closed for missing and incompatible config, preserving explicit repair across changes', async () => {
    const { file, registry } = await fixture()
    const prod = { ...enrollment, installationId: 'production', environment: 'production' } as const
    const forceProd = { ...config, environment: 'production' } as const
    const rotated = { ...config, keyId: 'KEY0000002' }
    const first = await enroll(registry)
    const healthy = await registry.upsert(owner, prod, config)
    await expect(registry.upsert(owner, enrollment, forceProd)).rejects.toThrow('apns_environment_mismatch')
    await expect(registry.upsert(owner, { ...enrollment, bundleId: 'other.app' }, config)).rejects.toThrow('apns_bundle_mismatch')
    expect(await registry.config(owner, key.installationId, undefined)).toMatchObject({ configured: false, registration: { enabled: false, health: 'repair-required' } })
    expect((await registry.config(owner, key.installationId, forceProd)).registration).toMatchObject({ enabled: false, health: 'repair-required', error: 'apns_environment_mismatch' })
    expect((await registry.config(owner, key.installationId, rotated)).registration).toMatchObject({ enabled: false, health: 'repair-required', error: 'apns_configuration_changed' })
    await expect(registry.refreshToken(owner, enrollment, rotated)).rejects.toThrow('push_conflict')

    await registry.close()
    const reopened = registryFor(file)
    await reopened.initialize()
    expect((await reopened.config(owner, key.installationId, rotated)).registration?.enabled).toBe(false)
    await reopened.reconfigure(forceProd)
    const repaired = (await reopened.config(owner, key.installationId, forceProd)).registration!
    expect(repaired.generation).toBeGreaterThan(first.registration.generation)
    expect(repaired.error).toBe('apns_environment_mismatch')
    await reopened.reconfigure(rotated)
    expect((await reopened.config(owner, key.installationId, rotated)).registration).toEqual(repaired)
    expect((await reopened.config(owner, prod.installationId, rotated)).registration).toEqual(healthy.registration)

    await reopened.settleRecipient({ ...owner, installationId: prod.installationId }, {
      generation: healthy.registration.generation, tokenDigest: healthy.registration.tokenDigest,
      configFingerprint: reopened.snapshot().registrations.find(row => row.installationId === prod.installationId)!.configFingerprint,
      isConfigCurrent: () => true,
    }, { kind: 'repair-required', reason: 'apns_provider_token_invalid' })
    await reopened.reconfigure({ ...rotated, p8PrivateKey: 'replacement key' })
    expect((await reopened.config(owner, prod.installationId, rotated)).registration).toMatchObject({ enabled: false, health: 'repair-required', error: 'apns_provider_token_invalid' })
    expect((await reopened.upsert(owner, prod, rotated)).registration).toMatchObject({ enabled: true, health: 'ready' })
  }, winMultiCommitTimeout)

  it('only rebinds rows proven to belong to the prior configuration on a guarded rotation', async () => {
    const { registry, file } = await fixture()
    const enrolled = await enroll(registry)
    const priorFingerprint = registry.snapshot().registrations[0]!.configFingerprint
    const unrelated = { ...config, keyId: 'KEY0000003' }
    for (const environment of ['sandbox', 'production'] as const) {
      await registry.upsert(owner, { ...enrollment, installationId: environment, environment }, unrelated)
    }
    const untouched = registry.snapshot().registrations.slice(1)
    const rotated = { ...config, keyId: 'KEY0000002', environment: 'sandbox' } as const
    await registry.reconfigure(rotated, priorFingerprint)
    await registry.close()
    const reopened = registryFor(file)
    await reopened.initialize()
    expect((await reopened.config(owner, key.installationId, rotated)).registration).toEqual(enrolled.registration)
    expect(reopened.snapshot().registrations.slice(1)).toEqual(untouched)
    expect((await reopened.config(owner, 'sandbox', rotated)).registration?.enabled).toBe(false)
  }, winMultiCommitTimeout)

  it('settles only an owned matching generation, digest, fingerprint and current configuration epoch', async () => {
    const { registry } = await fixture()
    const foreign = { ...key, origin: 'https://b.example' }
    await Promise.all([enroll(registry), enroll(registry, foreign)])
    await seedLedger(registry, ledger(key), ledger(foreign, 'foreign'))
    const original = expected(registry)
    await registry.refreshToken(owner, { ...enrollment, deviceToken: '45'.repeat(32) }, config)
    await registry.settleRecipient(key, original, { kind: 'gone' })
    const refreshed = expected(registry)
    await registry.settleRecipient(key, { ...refreshed, generation: refreshed.generation + 1 }, { kind: 'gone' })
    await registry.settleRecipient(key, { ...refreshed, configFingerprint: '0'.repeat(64) }, { kind: 'gone' })
    await registry.settleRecipient({ ...key, deviceId: 'missing' }, refreshed, { kind: 'gone' })

    let current = true
    const queued = registry.transaction(state => { current = false; return state })
    const settlement = registry.settleRecipient(key, { ...refreshed, isConfigCurrent: () => current }, { kind: 'repair-required', reason: 'apns_bad_device_token' })
    await Promise.all([queued, settlement])
    expect(registry.snapshot().registrations).toHaveLength(2)
    expect(registry.snapshot().references).toHaveLength(2)
    expect((await registry.config(owner, key.installationId, config)).registration?.health).toBe('ready')

    await registry.settleRecipient(key, refreshed, { kind: 'gone' })
    expect(registry.snapshot().registrations.map(row => row.origin)).toEqual([foreign.origin])
    expect(registry.snapshot().pending.map(row => row.id)).toEqual(['foreign'])
    expect(registry.snapshot().references.map(row => row.reference)).toEqual(['ref:foreign'])
    const reenrolled = await enroll(registry)
    expect(reenrolled.registration.generation).toBeGreaterThan(refreshed.generation)
    await registry.clear()
    const afterClear = await enroll(registry)
    expect(afterClear.ownerGeneration).toBeGreaterThan(reenrolled.ownerGeneration)
    expect(afterClear.registration.generation).toBeGreaterThan(reenrolled.registration.generation)
  }, winMultiCommitTimeout)

  it.each([{ kind: 'gone' }, { kind: 'repair-required', reason: 'apns_bad_device_token' }] as const)(
    'discards $kind when rotation invalidates an admitted settlement before promotion', async outcome => {
      const { root, registry, file } = await fixture()
      const enrolled = await enroll(registry)
      const before = await seedLedger(registry, ledger())
      const bytes = await readFile(file)
      await registry.settleRecipient(key, staleAfterAdmission(registry), outcome)
      expect(registry.snapshot()).toEqual(before)
      expect(await readFile(file)).toEqual(bytes)
      expect(await readdir(root)).toEqual(['apns-registrations.json'])
      const rotated = { ...config, keyId: 'KEY0000002' }
      await registry.reconfigure(rotated)
      expect((await registry.config(owner, key.installationId, rotated)).registration).toEqual(enrolled.registration)
    }, winMultiCommitTimeout,
  )

  it('does not mask a private file fault when an admitted settlement also goes stale', async () => {
    const { root, file, registry } = await fixture()
    await enroll(registry)
    await link(file, join(root, 'owned-hard-link.json'))
    await expect(registry.settleRecipient(key, staleAfterAdmission(registry), { kind: 'gone' })).rejects.toThrow('apns_admin_unavailable')
    expect(registry.isUsable).toBe(false)
  }, winMultiCommitTimeout)

  it('rejects non-ledger changes and malformed candidate rows without persisting them', async () => {
    const { registry, file } = await fixture()
    await enroll(registry)
    const before = registry.snapshot()
    const original = await readFile(file)
    await expect(registry.transaction(state => ({ ...state, registrations: [] }))).rejects.toThrow()
    await expect(registry.transaction(state => ({ ...state, ownerGenerationFloor: 8 }))).rejects.toThrow()
    await expect(registry.transaction(state => ({ ...state, webPushOnly: true }))).rejects.toThrow()
    await expect(registry.transaction(state => ({ ...state, pending: [{ ...ledger().intent, source: { ...ledger().intent.source, privateKey: 'unsafe' } }] }))).rejects.toThrow()
    expect(registry.snapshot()).toEqual(before)
    expect(await readFile(file)).toEqual(original)
    const result = await seedLedger(registry, ledger())
    Object.assign(result.registrations[0]!.preferences, { question: false })
    expect((await registry.config(owner, key.installationId, config)).registration?.preferences.question).toBe(true)
  }, winMultiCommitTimeout)

  it('responds with the committed preferences even if the caller changes its input during I/O', async () => {
    const { registry } = await fixture()
    const enrollPreferences = { ...preferences }
    const enrolling = registry.upsert(owner, { ...enrollment, preferences: enrollPreferences }, config)
    // The serialized candidate has been built synchronously, but private I/O has not completed.
    await Promise.resolve()
    enrollPreferences.question = false
    const enrolled = await enrolling
    expect(enrolled.registration.preferences.question).toBe(true)

    const update = { ...preferences, plan: true }
    const changing = registry.preferences(key, update, { ownerGeneration: enrolled.ownerGeneration, registrationGeneration: enrolled.registration.generation }, config)
    await Promise.resolve()
    update.plan = false
    expect((await changing).preferences.plan).toBe(true)
    expect((await registry.config(owner, key.installationId, config)).registration?.preferences.plan).toBe(true)
  }, winMultiCommitTimeout)

  it('enforces registration caps across Origins and independently per scope', async () => {
    const { file, registry } = await fixture()
    for (let i = 0; i < 4; i++) await enroll(registry, { ...key, origin: `https://origin${i}.example` })
    await expect(enroll(registry)).rejects.toThrow('push_conflict')
    const sample = registry.snapshot().registrations[0]!
    await registry.close()
    const stored: ApnsSnapshot = {
      version: 1, ownerGenerations: [], pending: [], receipts: [], references: [],
      registrations: Array.from({ length: 256 }, (_, i) => ({ ...sample, deviceId: `device-${i}` })),
    }
    await writeApnsPrivateFile(file, JSON.stringify(stored), stateLimit)
    const reopened = registryFor(file)
    await reopened.initialize()
    await expect(enroll(reopened)).rejects.toThrow('push_conflict')
    await enroll(reopened, { ...key, scopeId: 'scope-b' })
    expect(reopened.snapshot().registrations).toHaveLength(257)
  }, winMultiCommitTimeout)

  it('rejects pending overflow while evicting old receipts and references within each full scope only', async () => {
    const { registry } = await fixture()
    const other = { ...key, scopeId: 'scope-b' }
    await Promise.all([enroll(registry), enroll(registry, other)])
    const rows = Array.from({ length: 1025 }, (_, i) => ledger(key, `a-${i}`))
    const foreign = ledger(other, 'b-0')
    const full = await registry.transaction(state => ({
      ...state, pending: [...rows.slice(0, 256).map(row => row.intent), foreign.intent],
      receipts: [...rows.map(row => row.receipt), foreign.receipt], references: [...rows.map(row => row.reference), foreign.reference],
    }))
    expect(full.pending).toHaveLength(257)
    expect(full.receipts).toHaveLength(1025)
    expect(full.references).toHaveLength(1025)
    expect(full.receipts.map(row => row.sourceId)).not.toContain('source:a-0')
    expect(full.references.map(row => row.reference)).not.toContain('ref:a-0')
    expect(full.receipts.slice(-2).map(row => row.sourceId)).toEqual(['source:a-1024', 'source:b-0'])
    expect(full.references.slice(-2).map(row => row.reference)).toEqual(['ref:a-1024', 'ref:b-0'])
    await expect(registry.transaction(state => ({ ...state, pending: [...state.pending, rows[256]!.intent] }))).rejects.toThrow()
    expect(registry.snapshot()).toEqual(full)
  }, winMultiCommitTimeout)

  it('allows only destructive recovery of conflicting legacy UUID aliases and fences both generations', async () => {
    const { registry, file } = await fixture()
    await enroll(registry)
    const original = registry.snapshot()
    const live = ledger({ ...key, installationId: lowerUUID }, 'legacy', 14)
    const bytes = JSON.stringify({
      ...original, ownerGenerationFloor: 10, ownerGenerations: [{ ...owner, generation: 12 }],
      registrations: [
        { ...original.registrations[0]!, installationId: upperUUID, enabled: false, generation: 31 },
        { ...original.registrations[0]!, installationId: lowerUUID, generation: 14 },
      ],
      pending: [live.intent], receipts: [live.receipt], references: [live.reference],
    })
    await writeApnsPrivateFile(file, bytes, stateLimit)
    await expect(registry.initialize({ forceReload: true })).rejects.toThrow('apns_admin_unavailable')
    await registry.close()
    const reopened = registryFor(file)
    await expect(reopened.initialize()).rejects.toThrow('apns_admin_unavailable')
    expect(() => reopened.snapshot()).toThrow('apns_admin_unavailable')
    await expect(enroll(reopened)).rejects.toThrow('apns_admin_unavailable')
    expect(await readFile(file, 'utf8')).toBe(bytes)

    const epoch = await reopened.clearFromDisk()
    expect(() => reopened.snapshot()).toThrow('apns_admin_unavailable')
    const cleared = { version: 1, ownerGenerationFloor: 32, registrations: [], ownerGenerations: [], pending: [], receipts: [], references: [] }
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(cleared)
    reopened.finishRecovery(epoch)
    expect(reopened.snapshot()).toEqual(cleared)
    const fresh = await enroll(reopened, { ...key, installationId: lowerUUID })
    expect(fresh.registration.generation).toBeGreaterThan(32)
  }, winMultiCommitTimeout)

  it.each([
    ['unrecognized root key', (state: ApnsSnapshot) => ({ ...state, keys: {} })],
    ['duplicate recipient', (state: ApnsSnapshot) => ({ ...state, registrations: [...state.registrations, state.registrations[0]] })],
    ['duplicate owner', (state: ApnsSnapshot) => ({ ...state, ownerGenerations: [{ ...owner, generation: 1 }, { ...owner, generation: 2 }] })],
    ['digest mismatch', (state: ApnsSnapshot) => ({ ...state, registrations: state.registrations.map(row => ({ ...row, tokenDigest: '0'.repeat(64) })) })],
    ['non-normalized token', (state: ApnsSnapshot) => ({ ...state, registrations: state.registrations.map(row => ({ ...row, deviceToken: row.deviceToken.toUpperCase() })) })],
    ['raw provider reason', (state: ApnsSnapshot) => ({ ...state, registrations: state.registrations.map(row => ({ ...row, enabled: false, health: 'repair-required', error: 'a raw provider reason' })) })],
    ['unsafe owner floor', (state: ApnsSnapshot) => ({ ...state, ownerGenerationFloor: Number.MAX_SAFE_INTEGER + 1 })],
    ['extra fields on a tap target', (state: ApnsSnapshot) => ({ ...state, references: state.references.map(row => ({ ...row, key: { ...row.key, inject: true } })) })],
    ['per-device overflow across Origins', (state: ApnsSnapshot) => ({ ...state, registrations: Array.from({ length: 5 }, (_, i) => ({ ...state.registrations[0]!, origin: `https://${i}.example` })) })],
  ])('rejects persisted state with %s instead of restoring partial consent', async (_description, corrupt) => {
    const { registry, file } = await fixture()
    await enroll(registry)
    const clean = await seedLedger(registry, ledger())
    await registry.close()
    const bytes = JSON.stringify(corrupt(clean))
    await writeApnsPrivateFile(file, bytes, stateLimit)
    const reopened = registryFor(file)
    await expect(reopened.initialize()).rejects.toThrow('apns_admin_unavailable')
    await expect(reopened.clearFromDisk()).rejects.toThrow('apns_admin_unavailable')
    expect(await readFile(file, 'utf8')).toBe(bytes)
    expect(() => reopened.snapshot()).toThrow('apns_admin_unavailable')
  }, winMultiCommitTimeout)

  it('logs out in place and never creates state for an owner without APNs consent', async () => {
    const { file, registry } = await fixture()
    await registry.logout({ ...owner, deviceId: 'never-enrolled' })
    await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
    await enroll(registry)
    await registry.logout(owner)
    expect(registry.snapshot().registrations.find(row => row.deviceId === owner.deviceId)?.enabled).toBe(false)
  }, winMultiCommitTimeout)

  it('keeps logout fail-closed only while unreadable consent state exists', async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-apns-registry-'))
    roots.push(root)
    const file = join(root, 'apns-registrations.json')
    const registry = registryFor(file)
    await writeApnsPrivateFile(file, 'not valid private state', stateLimit)
    await expect(registry.initialize()).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
    await expect(registry.logout(owner)).rejects.toMatchObject({ code: 'apns_admin_unavailable' })
    await rm(file)
    // No consent file can exist, so an unreadable registry has nothing to withdraw.
    await expect(registry.logout(owner)).resolves.toBeUndefined()
  }, winMultiCommitTimeout)

  it('rejects preference changes while the active configuration does not match the row', async () => {
    const { registry } = await fixture()
    const enrolled = await enroll(registry)
    const guard = { ownerGeneration: enrolled.ownerGeneration, registrationGeneration: enrolled.registration.generation }
    const update = { ...preferences, plan: true }
    await expect(registry.preferences(key, update, guard, undefined)).rejects.toThrow('push_conflict')
    await expect(registry.preferences(key, update, guard, { ...config, keyId: 'KEY0000002' })).rejects.toThrow('push_conflict')
    expect(registry.snapshot().registrations[0]?.preferences.plan).toBe(false)
  }, winMultiCommitTimeout)

  it('rejects sidecars larger than 4 MiB', async () => {
    const { registry, file } = await fixture()
    await enroll(registry)
    await registry.close()
    await truncate(file, stateLimit + 1)
    await expect(registryFor(file).initialize()).rejects.toThrow('apns_admin_unavailable')
  }, winMultiCommitTimeout)
})
