import { createHash, generateKeyPairSync } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { MemoryPushStore } from '../src/mobile-push/store.js'
import { PushRegistry } from '../src/mobile-push/registry.js'
import { validatePushSubscription } from '../src/mobile-push/endpoint.js'
import type { PushEnrollmentResult, PushOwner, PushPreferences, PushRegistration, PushRetiredSubscription, PushSnapshot, VapidKeys } from '../src/mobile-push/contracts.js'

const prefs: PushPreferences = { question: true, plan: true, approval: true, response: true, goal: true, failure: true }
function generateVapidKeys(): VapidKeys {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' })
  return { publicKey: Buffer.concat([Buffer.from([4]), Buffer.from(pair.x!, 'base64url'), Buffer.from(pair.y!, 'base64url')]).toString('base64url'), privateKey: pair.d! }
}
function fingerprintOf(keys: VapidKeys): string { return createHash('sha256').update(Buffer.from(keys.publicKey, 'base64url')).digest('hex') }
const keys = generateVapidKeys()
const owner: PushOwner = { scopeId: 'scope-a', deviceId: 'device-a', origin: 'https://mobile.example.test' }
const subscription = { endpoint: 'https://push.apple.com/topic/token-a', keys: { p256dh: 'p256dh-a', auth: 'auth-a' } }
const fcmSubscription = {
  endpoint: 'https://fcm.googleapis.com/wp/device:token',
  keys: { p256dh: 'BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU', auth: 'AAAAAAAAAAAAAAAAAAAAAA' },
}
const keyFingerprint = fingerprintOf(keys)
function storedRegistration(ownerFields: PushOwner, installationId: string, generation: number, endpoint: string): PushRegistration {
  return { ...ownerFields, installationId, subscription: { ...subscription, endpoint }, locale: 'en', preferences: prefs, generation, keyFingerprint, enabled: true, health: 'ready' }
}
function pushSnapshot(overrides: Partial<PushSnapshot> = {}): PushSnapshot {
  return { version: 1, keys: { ...keys, fingerprint: keyFingerprint }, ownerGenerations: [], registrations: [], pending: [], receipts: [], references: [], ...overrides }
}
function registry(store: import('../src/mobile-push/registry.js').PushStore = new MemoryPushStore()) { return new PushRegistry(store, () => keys) }
function enrollment(overrides: Record<string, unknown> = {}) { return { installationId: 'install-a', subscription, locale: 'en' as const, preferences: prefs, keyFingerprint, ownerGeneration: 0, registrationGeneration: 0, ...overrides } }

describe('push registration ownership and consent', () => {
  it('creates keys once, persists explicit consent, and reconciles idempotently without another cleanup right', async () => {
    const store = new MemoryPushStore()
    const first = registry(store)
    await first.initialize()
    const publicKey = await first.publicKey()
    expect(publicKey).toBe(keys.publicKey)
    const enabled = await first.upsert(owner, enrollment())
    expect(enabled.registration.enabled).toBe(true)
    expect(enabled.mutationGeneration).toBe(1)
    const again = await first.upsert(owner, enrollment({ ownerGeneration: 0, registrationGeneration: enabled.registration.generation }))
    expect(again.registration).toEqual(enabled.registration)
    expect(again.mutationGeneration).toBeUndefined()
    const restarted = registry(store)
    await restarted.initialize()
    expect(await restarted.publicKey()).toBe(publicKey)
    await restarted.close()
    await first.close()
  })

  it('disables only the exact recipient and advances the generation only for its owner', async () => {
    const key = { ...owner, installationId: 'install-a' }
    const others = [{ ...key, scopeId: 'scope-b' }, { ...key, deviceId: 'device-b' }, { ...key, origin: 'https://other.example.test' }]
    const registrations = [key, { ...key, installationId: 'install-b' }, ...others].map((row, i) =>
      storedRegistration(row, row.installationId, 1, `${subscription.endpoint}-${i}`))
    const service = registry(new MemoryPushStore(pushSnapshot({ registrations })))
    await service.initialize()
    await service.disable(key)
    expect(await service.config(owner, 'install-a')).toMatchObject({ status: 'disabled', ownerGeneration: 1, registrationGeneration: 2 })
    expect(await service.config(owner, 'install-b')).toMatchObject({ status: 'enabled', ownerGeneration: 1, registrationGeneration: 1 })
    for (const other of others) expect(await service.config(other, 'install-a')).toMatchObject({ status: 'enabled', ownerGeneration: 0, registrationGeneration: 1 })
    await service.close()
  })

  it('rejects stale enrollment even when the subscription data is identical', async () => {
    const service = registry()
    await service.initialize()
    const enabled = await service.upsert(owner, enrollment())
    await expect(service.upsert(owner, enrollment({ registrationGeneration: 0 }))).rejects.toThrow(/generation/u)
    await service.close()
    expect(enabled.registration.enabled).toBe(true)
  })

  it('disable advances owner generation, blocks prepared enrollment, and conditional disable cannot disable newer consent', async () => {
    const service = registry()
    await service.initialize()
    const first = await service.upsert(owner, enrollment())
    const preparedGeneration = first.registration.generation
    await service.disable({ ...owner, installationId: 'install-a' }, preparedGeneration)
    await expect(service.upsert(owner, enrollment())).rejects.toThrow(/generation/u)
    const reenabled = await service.upsert(owner, enrollment({ ownerGeneration: 1, registrationGeneration: preparedGeneration + 1 }))
    expect(reenabled.registration.enabled).toBe(true)
    await service.disable({ ...owner, installationId: 'install-a' }, preparedGeneration)
    expect((await service.upsert(owner, enrollment({ ownerGeneration: 1, registrationGeneration: reenabled.registration.generation }))).registration.enabled).toBe(true)
    await service.close()
  })

  it('projects Apple opt-out ahead of retained suspension until explicit re-enrollment', async () => {
    const store = new MemoryPushStore()
    const service = registry(store)
    await service.initialize()
    try {
      const key = { ...owner, installationId: 'install-a' }
      const first = await service.upsert(owner, enrollment())
      await service.settleRecipient(key, first.registration.generation, 'suspended')
      expect((await service.config(owner, key.installationId)).status).toBe('suspended')
      await service.disable(key)
      expect(store.inspect().registrations[0]).toMatchObject({ enabled: false, health: 'suspended' })
      const disabled = await service.config(owner, key.installationId)
      expect(disabled.status).toBe('disabled')
      await service.upsert(owner, enrollment({ ownerGeneration: disabled.ownerGeneration, registrationGeneration: disabled.registrationGeneration }))
      expect((await service.config(owner, key.installationId)).status).toBe('enabled')
    } finally { await service.close() }
  })

  it.each([
    { provider: 'Apple', sub: subscription, status: 'repair-required' },
    { provider: 'FCM', sub: fcmSubscription, status: 'disabled' },
  ])('preserves the opted-out $provider projection when repair is required', async ({ sub, status }) => {
    const service = registry(new MemoryPushStore(pushSnapshot({ registrations: [
      { ...storedRegistration(owner, 'install-a', 1, sub.endpoint), subscription: sub, enabled: false, health: 'repair-required' },
    ] })))
    await service.initialize()
    try {
      expect(await service.config(owner, 'install-a')).toMatchObject({ available: false, status })
    } finally { await service.close() }
  })

  it('does not allow an enrollment queued behind a durable Disable to resurrect consent', async () => {
    const backing = new MemoryPushStore()
    let arm = false
    let announce!: () => void
    const started = new Promise<void>(resolve => { announce = resolve })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const service = registry({
      load: () => backing.load(),
      async save(snapshot) { if (arm) { arm = false; announce(); await gate }; await backing.save(snapshot) },
    })
    await service.initialize()
    const enabled = await service.upsert(owner, enrollment())
    arm = true
    const disabling = service.disable({ ...owner, installationId: 'install-a' })
    await started
    expect((await service.config(owner, 'install-a')).status).toBe('enabled')
    const oldPrepared = service.upsert(owner, enrollment({ registrationGeneration: enabled.registration.generation }))
    release()
    await disabling
    await expect(oldPrepared).rejects.toThrow(/generation/u)
    expect(backing.inspect().registrations[0]?.enabled).toBe(false)
    await service.close()
  })

  it('exposes fresh config guards and serializes bounded delivery-state transactions', async () => {
    const store = new MemoryPushStore()
    const service = registry(store)
    await service.initialize()
    const config = await service.config(owner, 'install-a')
    expect(config).toMatchObject({ available: true, installationId: 'install-a', ownerGeneration: 0, registrationGeneration: 0, status: 'disabled', publicKey: keys.publicKey, keyFingerprint })
    expect(config).not.toHaveProperty('privateKey')
    await service.transact(snapshot => ({ ...snapshot, receipts: [{ sourceId: 'source-opaque', key: { ...owner, installationId: 'install-a' }, recipientGeneration: 0, expiresAt: Date.now() + 60_000 }] }))
    expect(service.snapshot().receipts).toHaveLength(1)
    const source = { sourceId: 'source-opaque', sessionId: 'session-id', targetSessionId: 'session-id', category: 'response' as const, createdAt: Date.now(), expiresAt: Date.now() + 60_000, lifetime: 'committed' as const }
    await service.transact(snapshot => ({ ...snapshot, references: [{ reference: 'opaque-tap-ref', key: { ...owner, installationId: 'install-a' }, source, expiresAt: source.expiresAt }] }))
    expect(service.snapshot().references).toHaveLength(1)
    await expect(service.transact(snapshot => ({ ...snapshot, registrations: [{ ...snapshot.registrations[0]!, enabled: true }] }))).rejects.toThrow(/only update delivery state/u)
    await expect(service.transact(snapshot => ({ ...snapshot, ownerGenerationFloor: 10 }))).rejects.toThrow(/only update delivery state/u)
    await service.close()
  })

  it('ignores late recipient outcomes and applies a current outcome only to its matching generation', async () => {
    const store = new MemoryPushStore()
    const service = registry(store)
    await service.initialize()
    const first = await service.upsert(owner, enrollment())
    const key = { ...owner, installationId: 'install-a' }
    const changed = await service.preferences(key, { ...prefs, failure: false }, { ownerGeneration: 0, registrationGeneration: first.registration.generation })
    await service.settleRecipient(key, first.registration.generation, 'gone')
    expect(service.snapshot().registrations[0]).toEqual(changed)
    await service.settleRecipient(key, changed.generation, 'suspended')
    expect(service.snapshot().registrations[0]).toMatchObject({ enabled: true, health: 'suspended', generation: changed.generation + 1 })
    await service.settleRecipient(key, changed.generation, 'gone')
    expect(service.snapshot().registrations).toHaveLength(1)
    await service.settleRecipient(key, changed.generation + 1, 'gone')
    expect(service.snapshot().registrations).toHaveLength(0)
    expect((await service.config(owner, 'install-a')).ownerGeneration).toBe(changed.generation + 2)
    await service.close()
  })

  it('rejects endpoint takeover but permits canonical-id recovery for the same owner', async () => {
    const service = registry()
    await service.initialize()
    const first = await service.upsert(owner, enrollment())
    const recovered = await service.upsert(owner, enrollment({ installationId: 'new-local-id', ownerGeneration: 0, registrationGeneration: 0 }))
    expect(recovered.registration.installationId).toBe('install-a')
    expect(recovered.mutationGeneration).toBeUndefined()
    await expect(service.upsert({ ...owner, deviceId: 'device-b' }, enrollment({ installationId: 'install-b' }))).rejects.toThrow(/owner|endpoint|conflict/u)
    await service.close()
    expect(first.registration.deviceId).toBe('device-a')
  })

  it.each(['p256dh', 'auth'] as const)('FCM key rotation changes the fingerprint without replacing Apple state (%s)', async rotatedKey => {
    const store = new MemoryPushStore()
    const service = registry(store)
    await service.initialize()
    const apple = await service.upsert(owner, enrollment())
    const first = await service.upsert(owner, enrollment({ installationId: 'install-fcm', subscription: fcmSubscription }))
    const before = await service.config(owner, 'install-fcm')
    const updatedKeys = {
      ...fcmSubscription.keys,
      [rotatedKey]: rotatedKey === 'p256dh' ? generateVapidKeys().publicKey : 'AQEBAQEBAQEBAQEBAQEBAQ',
    }
    const nextEnrollment = enrollment({
      installationId: 'install-fcm', subscription: { ...fcmSubscription, keys: updatedKeys },
      registrationGeneration: first.registration.generation,
    })
    const rotated = await service.upsert(owner, nextEnrollment)
    expect(rotated.mutationGeneration).toBe(first.registration.generation + 1)
    expect(store.inspect().registrations).toEqual([
      apple.registration, expect.objectContaining({ installationId: 'install-fcm', subscription: { ...fcmSubscription, keys: updatedKeys } }),
    ])
    const config = await service.config(owner, 'install-fcm')
    expect(config.subscriptionFingerprint).toMatch(/^[0-9a-f]{64}$/u)
    expect(config.subscriptionFingerprint).not.toBe(before.subscriptionFingerprint)
    expect(config).not.toHaveProperty('subscription')
    expect(await service.config(owner, 'install-a')).not.toHaveProperty('subscriptionFingerprint')
    const repeated = await service.upsert(owner, { ...nextEnrollment, registrationGeneration: rotated.registration.generation })
    expect(repeated).toEqual({ registration: rotated.registration })
    await service.close()
  })

  it('FCM cannot adopt an endpoint owned by another device', async () => {
    const store = new MemoryPushStore()
    const service = registry(store)
    await service.initialize()
    const fcm = validatePushSubscription(fcmSubscription)
    const first = await service.upsert(owner, enrollment({ subscription: fcm }))
    const other = { ...owner, deviceId: 'device-b' }
    await expect(service.upsert(other, enrollment({ subscription: fcm }))).rejects.toThrow(/already owned/u)
    expect(store.inspect().registrations).toEqual([first.registration])
    const otherConfig = await service.config(other, 'install-a')
    expect(otherConfig.status).toBe('disabled')
    expect(otherConfig).not.toHaveProperty('subscriptionFingerprint')
    expect(otherConfig).not.toHaveProperty('subscription')
    await service.close()
  })

  it('FCM cannot duplicate the endpoint of a different installation', async () => {
    const store = new MemoryPushStore()
    const service = registry(store)
    await service.initialize()
    const apple = await service.upsert(owner, enrollment())
    const fcm = await service.upsert(owner, enrollment({ installationId: 'install-fcm', subscription: fcmSubscription }))
    // An unoccupied ID may recover the canonical registration without owning a write.
    const recovered = await service.upsert(owner, enrollment({ installationId: 'unoccupied', subscription: fcmSubscription }))
    expect(recovered).toEqual({ registration: fcm.registration })
    await expect(service.upsert(owner, enrollment({
      subscription: fcmSubscription, registrationGeneration: apple.registration.generation,
    }))).rejects.toThrow(/conflict/u)
    expect(store.inspect().registrations).toEqual([apple.registration, fcm.registration])
    await service.close()
  })

  it('stores canonical endpoint identity on enrollment', async () => {
    const service = registry()
    await service.initialize()
    const alias = { ...subscription, endpoint: 'https://WEB.PUSH.APPLE.COM:443/topic/canonical-enroll' }
    const result = await service.upsert(owner, enrollment({ subscription: alias }))
    expect(result.registration.subscription.endpoint).toBe('https://web.push.apple.com/topic/canonical-enroll')
    await service.close()
  })

  it('rejects case and explicit-default-port aliases of another owner endpoint', async () => {
    const service = registry()
    await service.initialize()
    const canonical = { ...subscription, endpoint: 'https://web.push.apple.com/topic/token-a' }
    await service.upsert(owner, enrollment({ subscription: canonical }))
    const alias = { ...subscription, endpoint: 'https://WEB.PUSH.APPLE.COM:443/topic/token-a' }
    await expect(service.upsert({ ...owner, deviceId: 'device-b' }, enrollment({ installationId: 'install-b', subscription: alias }))).rejects.toThrow(/owner|endpoint|conflict/u)
    expect(service.snapshot().registrations).toHaveLength(1)
    await service.close()
  })

  it('rejects a fifth registration on one device without evicting prior installations', async () => {
    const store = new MemoryPushStore()
    const service = registry(store)
    await service.initialize()
    for (let n = 0; n < 4; n++) await service.upsert(owner, enrollment({ installationId: `install-${n}`, subscription: { ...subscription, endpoint: `${subscription.endpoint}-${n}` } }))
    await expect(service.upsert(owner, enrollment({ installationId: 'install-overflow', subscription: { ...subscription, endpoint: `${subscription.endpoint}-overflow` } }))).rejects.toThrow(/limit/u)
    expect(store.inspect().registrations).toHaveLength(4)
    await service.close()
  })

  it('closes admission before mutations queued behind a held save can commit', async () => {
    const backing = new MemoryPushStore()
    let hold = false
    let saves = 0
    let announce!: () => void
    const saveStarted = new Promise<void>(resolve => { announce = resolve })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const service = registry({
      load: () => backing.load(),
      async save(snapshot) { saves++; if (hold) { hold = false; announce(); await gate }; await backing.save(snapshot) },
    })
    await service.initialize()
    const registered = await service.upsert(owner, enrollment())
    const key = { ...owner, installationId: 'install-a' }
    const baselineSaves = saves
    hold = true
    const disabling = service.disable(key)
    await saveStarted
    const closing = service.close()
    const queuedDisable = service.disable(key)
    release()
    await expect(disabling).resolves.toBeUndefined()
    await closing
    await expect(queuedDisable).rejects.toThrow(/closed/u)
    expect(saves).toBe(baselineSaves + 1)
    expect(backing.inspect().registrations[0]?.generation).toBe(registered.registration.generation + 1)
  })

  it('does not revive a prepared enrollment when key reset is held at its durable save barrier', async () => {
    const backing = new MemoryPushStore()
    let arm = false
    let announce!: () => void
    const started = new Promise<void>(resolve => { announce = resolve })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const service = registry({ load: () => backing.load(), async save(snapshot) { if (arm) { arm = false; announce(); await gate }; await backing.save(snapshot) } })
    await service.initialize()
    const enabled = await service.upsert(owner, enrollment())
    arm = true
    const resetting = service.resetKeys()
    await started
    const prepared = service.upsert(owner, enrollment({ registrationGeneration: enabled.registration.generation }))
    release()
    await resetting
    await expect(prepared).rejects.toThrow(/generation/u)
    expect(backing.inspect().registrations).toHaveLength(0)
    await service.close()
  })

  it('ignores a stale conditional disable after distinct-key reset', async () => {
    const initialKeys = generateVapidKeys()
    const rotatedKeys = generateVapidKeys()
    expect(rotatedKeys.publicKey).not.toBe(initialKeys.publicKey)
    const generated = [initialKeys, rotatedKeys]
    let keyFactoryCalls = 0
    const service = new PushRegistry(new MemoryPushStore(), () => generated[keyFactoryCalls++]!)
    await service.initialize()
    const initial = await service.upsert(owner, enrollment({ keyFingerprint: fingerprintOf(initialKeys) }))
    await service.resetKeys()
    const config = await service.config(owner, 'install-a')
    const fresh = await service.upsert(owner, enrollment({
      keyFingerprint: fingerprintOf(rotatedKeys), ownerGeneration: config.ownerGeneration, registrationGeneration: config.registrationGeneration,
      subscription: { ...subscription, endpoint: 'https://push.apple.com/topic/fresh-after-reset' },
    }))
    expect(fresh.registration.generation).toBeGreaterThan(initial.registration.generation)
    await service.disable({ ...owner, installationId: 'install-a' }, initial.registration.generation)
    expect(service.snapshot().registrations[0]).toEqual(fresh.registration)
    await service.close()
  })

  it('ignores a stale gone result after distinct-key reset', async () => {
    const initialKeys = generateVapidKeys()
    const rotatedKeys = generateVapidKeys()
    expect(rotatedKeys.publicKey).not.toBe(initialKeys.publicKey)
    const generated = [initialKeys, rotatedKeys]
    let keyFactoryCalls = 0
    const service = new PushRegistry(new MemoryPushStore(), () => generated[keyFactoryCalls++]!)
    await service.initialize()
    const initial = await service.upsert(owner, enrollment({ keyFingerprint: fingerprintOf(initialKeys) }))
    const key = { ...owner, installationId: 'install-a' }
    await service.resetKeys()
    const config = await service.config(owner, 'install-a')
    const fresh = await service.upsert(owner, enrollment({
      keyFingerprint: fingerprintOf(rotatedKeys), ownerGeneration: config.ownerGeneration, registrationGeneration: config.registrationGeneration,
      subscription: { ...subscription, endpoint: 'https://push.apple.com/topic/fresh-after-reset-gone' },
    }))
    expect(fresh.registration.generation).toBeGreaterThan(initial.registration.generation)
    await service.settleRecipient(key, initial.registration.generation, 'gone')
    expect(service.snapshot().registrations[0]).toEqual(fresh.registration)
    await service.close()
  })

  it('ignores an old gone callback after a same-key recipient is removed and re-enrolled', async () => {
    const service = registry()
    await service.initialize()
    const initial = await service.upsert(owner, enrollment())
    const key = { ...owner, installationId: 'install-a' }
    await service.settleRecipient(key, initial.registration.generation, 'gone')
    const config = await service.config(owner, 'install-a')
    const fresh = await service.upsert(owner, enrollment({
      ownerGeneration: config.ownerGeneration, registrationGeneration: config.registrationGeneration,
      subscription: { ...subscription, endpoint: 'https://push.apple.com/topic/re-enrolled-after-gone' },
    }))
    expect(fresh.registration.generation).toBeGreaterThan(initial.registration.generation)
    await service.settleRecipient(key, initial.registration.generation, 'gone')
    expect(service.snapshot().registrations[0]).toEqual(fresh.registration)
    await service.close()
  })

  it('ignores a stale suspended outcome after reset assigns a nonrepeating recipient generation', async () => {
    const initialKeys = generateVapidKeys()
    const rotatedKeys = generateVapidKeys()
    expect(rotatedKeys.publicKey).not.toBe(initialKeys.publicKey)
    const generated = [initialKeys, rotatedKeys]
    let keyFactoryCalls = 0
    const service = new PushRegistry(new MemoryPushStore(), () => generated[keyFactoryCalls++]!)
    await service.initialize()
    const initial = await service.upsert(owner, enrollment({ keyFingerprint: fingerprintOf(initialKeys) }))
    const key = { ...owner, installationId: 'install-a' }
    await service.resetKeys()
    const config = await service.config(owner, 'install-a')
    const fresh = await service.upsert(owner, enrollment({
      keyFingerprint: fingerprintOf(rotatedKeys), ownerGeneration: config.ownerGeneration, registrationGeneration: config.registrationGeneration,
      subscription: { ...subscription, endpoint: 'https://push.apple.com/topic/fresh-after-reset-suspended' },
    }))
    await service.settleRecipient(key, initial.registration.generation, 'suspended')
    expect(service.snapshot().registrations[0]).toEqual(fresh.registration)
    expect(fresh.registration.generation).toBeGreaterThan(initial.registration.generation)
    await service.close()
  })

  it('rejects a pre-reset preference guard after distinct-key re-enrollment', async () => {
    const initialKeys = generateVapidKeys()
    const rotatedKeys = generateVapidKeys()
    expect(rotatedKeys.publicKey).not.toBe(initialKeys.publicKey)
    const initialFingerprint = fingerprintOf(initialKeys)
    const rotatedFingerprint = fingerprintOf(rotatedKeys)
    const generated = [initialKeys, rotatedKeys]
    let keyFactoryCalls = 0
    const store = new MemoryPushStore()
    const service = new PushRegistry(store, () => generated[keyFactoryCalls++]!)
    await service.initialize()
    const initial = await service.upsert(owner, enrollment({ keyFingerprint: initialFingerprint }))
    await service.resetKeys()
    const refreshed = await service.config(owner, 'install-a')
    expect(refreshed).toMatchObject({ ownerGeneration: 2, registrationGeneration: 0, keyFingerprint: rotatedFingerprint })
    const reenabled = await service.upsert(owner, enrollment({
      keyFingerprint: rotatedFingerprint,
      ownerGeneration: refreshed.ownerGeneration,
      registrationGeneration: refreshed.registrationGeneration,
      subscription: { ...subscription, endpoint: 'https://push.apple.com/topic/rotated-token' },
    }))
    expect(reenabled.registration.generation).toBe(initial.registration.generation + 2)
    const oldRecipient = { ...owner, installationId: 'install-a' }
    await expect(service.preferences(oldRecipient, { ...prefs, response: false }, {
      ownerGeneration: 0, registrationGeneration: initial.registration.generation,
    })).rejects.toThrow(/generation/u)
    expect(service.snapshot().registrations[0]).toEqual(reenabled.registration)
    await service.close()
  })

  it('sets reset floor above old floor, every owner row, and every removed registration', async () => {
    const otherOwner = { ...owner, deviceId: 'device-b' }
    const store = new MemoryPushStore(pushSnapshot({
      ownerGenerationFloor: 10,
      ownerGenerations: [{ ...owner, generation: 4 }, { ...otherOwner, generation: 8 }],
      registrations: [
        storedRegistration(owner, 'install-a', 20, 'https://web.push.apple.com/topic/reset-20'),
        storedRegistration(otherOwner, 'install-b', 18, 'https://web.push.apple.com/topic/reset-18'),
      ],
    }))
    const service = registry(store)
    await service.initialize()
    await service.resetKeys()
    expect(service.snapshot().ownerGenerationFloor).toBe(21)
    expect(service.snapshot().registrations).toEqual([])
    expect(service.snapshot().pending).toEqual([])
    expect(service.snapshot().receipts).toEqual([])
    expect(service.snapshot().references).toEqual([])
    await service.close()
  })

  it('defaults a legacy snapshot to zero and retains the reset floor after registry restart', async () => {
    const store = new MemoryPushStore()
    const service = registry(store)
    await service.initialize()
    await expect(service.config(owner, 'install-a')).resolves.toMatchObject({ ownerGeneration: 0, registrationGeneration: 0 })
    await service.upsert(owner, enrollment())
    await service.resetKeys()
    expect(service.snapshot().ownerGenerationFloor).toBe(2)
    await service.close()
    const restarted = registry(store)
    await restarted.initialize()
    expect(await restarted.config(owner, 'install-a')).toMatchObject({ ownerGeneration: 2, registrationGeneration: 0 })
    await restarted.close()
  })

  it('fails closed on lost key material when registrations already exist', async () => {
    const store = new MemoryPushStore()
    const service = registry(store)
    await service.initialize()
    const reg = await service.upsert(owner, enrollment())
    const { keys: _keys, ...withoutKeys } = store.inspect()
    await store.save(withoutKeys)
    const recovered = registry(store)
    await recovered.initialize()
    await expect(recovered.publicKey()).rejects.toThrow(/repair/u)
    expect(store.inspect().registrations[0]?.health).toBe('repair-required')
    expect(reg.registration.enabled).toBe(true)
    await service.close()
    await recovered.close()
  })

  it('marks corrupted persisted VAPID material repair-required without generating replacements', async () => {
    const store = new MemoryPushStore()
    const service = registry(store)
    await service.initialize()
    await service.upsert(owner, enrollment())
    const before = store.inspect()
    const corruptPublic = Buffer.from(keys.publicKey, 'base64url')
    corruptPublic[1] = (corruptPublic[1] ?? 0) ^ 1
    await store.save({ ...before, keys: { ...before.keys!, publicKey: corruptPublic.toString('base64url') } })
    const recovered = registry(store)
    await recovered.initialize()
    await expect(recovered.publicKey()).rejects.toThrow(/repair/u)
    expect(store.inspect().keys?.fingerprint).toBe(keyFingerprint)
    expect(store.inspect().registrations[0]?.health).toBe('repair-required')
    await service.close()
    await recovered.close()
  })

  it('holds the purge floor with the state until the durable save completes', async () => {
    const initial = pushSnapshot({
      ownerGenerationFloor: 4,
      ownerGenerations: [{ ...owner, generation: 6 }],
      registrations: [storedRegistration(owner, 'install-a', 10, 'https://web.push.apple.com/topic/barrier-purge')],
    })
    const backing = new MemoryPushStore(initial)
    let hold = false
    let announce!: () => void
    const started = new Promise<void>(resolve => { announce = resolve })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const service = registry({
      load: () => backing.load(),
      async save(snapshot) { if (hold) { hold = false; announce(); await gate }; await backing.save(snapshot) },
    })
    await service.initialize()
    hold = true
    const purging = service.purgeDevices('scope-a', [owner.deviceId])
    await started
    expect(backing.inspect()).toEqual(initial)
    await expect(service.config(owner, 'install-a')).resolves.toMatchObject({ ownerGeneration: 6, registrationGeneration: 10, status: 'enabled' })
    release()
    await purging
    expect(backing.inspect().ownerGenerationFloor).toBe(11)
    expect(backing.inspect().registrations).toEqual([])
    await service.close()
  })

  it('keeps registry state unchanged when a durable purge save fails', async () => {
    const initial = pushSnapshot({
      ownerGenerationFloor: 4,
      ownerGenerations: [{ ...owner, generation: 6 }],
      registrations: [storedRegistration(owner, 'install-a', 10, 'https://web.push.apple.com/topic/failed-purge')],
    })
    const backing = new MemoryPushStore(initial)
    const service = registry({ load: () => backing.load(), async save() { throw new Error('durable save failed') } })
    await service.initialize()
    await expect(service.purgeDevices('scope-a', [owner.deviceId])).rejects.toThrow('durable save failed')
    expect(backing.inspect()).toEqual(initial)
    expect(service.snapshot()).toEqual(initial)
    await service.close()
  })

  it('makes empty device purge a no-op but advances the global floor for an unknown withdrawn id', async () => {
    const backing = new MemoryPushStore(pushSnapshot())
    let saves = 0
    const service = registry({ load: () => backing.load(), async save(snapshot) { saves++; await backing.save(snapshot) } })
    await service.initialize()
    const before = backing.inspect()
    await service.purgeDevices('scope-a', [])
    expect(backing.inspect()).toEqual(before)
    expect(saves).toBe(0)
    await service.purgeDevices('scope-a', ['device-a'])
    expect(service.snapshot().ownerGenerationFloor).toBe(1)
    await expect(service.config(owner, 'install-a')).resolves.toMatchObject({ ownerGeneration: 1, registrationGeneration: 0 })
    await expect(service.upsert(owner, enrollment({ ownerGeneration: 0 }))).rejects.toThrow(/generation/u)
    await service.close()
  })

  it('advances from max row and removed-recipient generations without changing other consent', async () => {
    const otherOwner = { ...owner, deviceId: 'device-b' }
    const removed = storedRegistration(owner, 'install-a', 20, 'https://web.push.apple.com/topic/removed-20')
    const preserved = storedRegistration(otherOwner, 'install-b', 3, 'https://web.push.apple.com/topic/preserved-3')
    const store = new MemoryPushStore(pushSnapshot({
      ownerGenerationFloor: 2,
      ownerGenerations: [{ ...owner, generation: 4 }, { ...otherOwner, generation: 8 }],
      registrations: [removed, preserved],
    }))
    const service = registry(store)
    await service.initialize()
    await service.purgeDevices('scope-a', [owner.deviceId])
    expect(store.inspect().ownerGenerationFloor).toBe(21)
    expect(store.inspect().ownerGenerations).toEqual([{ ...otherOwner, generation: 8 }])
    expect(store.inspect().registrations).toEqual([preserved])
    await expect(service.config(otherOwner, 'install-b')).resolves.toMatchObject({ ownerGeneration: 21, registrationGeneration: 3, status: 'enabled' })
    const otherKey = { ...otherOwner, installationId: 'install-b' }
    await expect(service.preferences(otherKey, { ...prefs, response: false }, { ownerGeneration: 8, registrationGeneration: 3 })).rejects.toThrow(/generation/u)
    const changed = await service.preferences(otherKey, { ...prefs, response: false }, { ownerGeneration: 21, registrationGeneration: 3 })
    expect(changed).toMatchObject({ enabled: true, generation: 4, preferences: { ...prefs, response: false } })
    await service.close()
  })

  it('rejects a floor advance that would exceed safe integer range without committing', async () => {
    const floor = Number.MAX_SAFE_INTEGER
    const store = new MemoryPushStore(pushSnapshot({ ownerGenerationFloor: floor }))
    const service = registry(store)
    await service.initialize()
    await expect(service.purgeDevices('scope-a', ['unknown-device'])).rejects.toThrow(/safe|generation floor/u)
    expect(store.inspect().ownerGenerationFloor).toBe(floor)
    await service.close()
  })

  it('settles gone at the owner-row cap without inserting a tombstone', async () => {
    const ownerRows = Array.from({ length: 1024 }, (_, index) => ({
      scopeId: 'scope-a', deviceId: `retired-${String(index).padStart(4, '0')}`, origin: owner.origin, generation: 5,
    }))
    const goneOwner = { ...owner, deviceId: 'gone-device' }
    const goneRegistration = storedRegistration(goneOwner, 'gone-install', 20, 'https://web.push.apple.com/topic/gone-at-cap')
    const store = new MemoryPushStore(pushSnapshot({ ownerGenerations: ownerRows, registrations: [goneRegistration] }))
    const service = registry(store)
    await service.initialize()
    await service.settleRecipient({ ...goneOwner, installationId: 'gone-install' }, 20, 'gone')
    expect(store.inspect().ownerGenerationFloor).toBe(21)
    expect(store.inspect().registrations).toEqual([])
    expect(store.inspect().ownerGenerations).toHaveLength(1024)
    expect(store.inspect().ownerGenerations.some(row => row.deviceId === 'gone-device')).toBe(false)
    await service.close()
  })

  it('reclaims only selected retired owners at the generation cap without reviving their stale guards', async () => {
    const retired = Array.from({ length: 1024 }, (_, index) => ({
      scopeId: 'scope-a', deviceId: `retired-${String(index).padStart(4, '0')}`, origin: owner.origin, generation: 5,
    }))
    const store = new MemoryPushStore({ version: 1, keys: { ...keys, fingerprint: keyFingerprint }, ownerGenerations: retired, registrations: [], pending: [], receipts: [], references: [] })
    const service = registry(store)
    await service.initialize()
    const purgedOwner = { ...owner, deviceId: 'retired-0000' }
    await service.purgeDevices('scope-a', [purgedOwner.deviceId])
    await expect(service.upsert(purgedOwner, enrollment({
      installationId: 'old-install', ownerGeneration: 5, registrationGeneration: 0,
      subscription: { ...subscription, endpoint: 'https://push.apple.com/topic/old-install' },
    }))).rejects.toThrow(/generation/u)
    await expect(service.disable({ ...owner, deviceId: 'new-device', installationId: 'new-install' })).resolves.toBeUndefined()
    const ownerRows = store.inspect().ownerGenerations
    expect(ownerRows).toHaveLength(1024)
    expect(ownerRows.some(row => row.deviceId === purgedOwner.deviceId)).toBe(false)
    expect(ownerRows.some(row => row.deviceId === 'retired-0001')).toBe(true)
    expect(ownerRows.some(row => row.deviceId === 'new-device')).toBe(true)
    await service.close()
  })

  it('rejects a registration beyond the authorization-scope limit without evicting an owner', async () => {
    const rows = Array.from({ length: 256 }, (_, index) => ({
      scopeId: 'scope-a', deviceId: `device-${index}`, origin: owner.origin, installationId: `i-${index}`,
      subscription: { endpoint: `https://push.apple.com/${index}`, keys: { p256dh: 'p', auth: 'a' } }, locale: 'en' as const,
      preferences: prefs, generation: 1, keyFingerprint, enabled: true, health: 'ready' as const,
    }))
    const store = new MemoryPushStore({ version: 1, keys: { ...keys, fingerprint: keyFingerprint }, ownerGenerations: [], registrations: rows, pending: [], receipts: [], references: [] })
    const service = registry(store)
    await service.initialize()
    await expect(service.upsert({ ...owner, deviceId: 'device-overflow' }, enrollment({ installationId: 'overflow' }))).rejects.toThrow(/scope/u)
    expect(store.inspect().registrations).toHaveLength(256)
    await service.close()
  })

  it('never stores user prompt or tool text in push state', async () => {
    const store = new MemoryPushStore()
    const service = registry(store)
    await service.initialize()
    await service.upsert(owner, enrollment())
    const persisted = JSON.stringify(store.inspect())
    expect(persisted).not.toContain('question text')
    expect(persisted).not.toContain('tool arguments')
    await service.close()
  })
})

const fcmEndpoint = (n: number) => `https://fcm.googleapis.com/wp/device:token-${n}`
/** A current-guard FCM enrollment for `installationId`; each endpoint gives a distinct subscription fingerprint. */
async function fcmInput(service: PushRegistry, ownerFields: PushOwner, installationId: string, endpoint: string) {
  const config = await service.config(ownerFields, installationId)
  return { installationId, subscription: { endpoint, keys: fcmSubscription.keys }, locale: 'en' as const, preferences: prefs,
    keyFingerprint: config.keyFingerprint!, ownerGeneration: config.ownerGeneration, registrationGeneration: config.registrationGeneration }
}
async function enrollFcm(service: PushRegistry, ownerFields: PushOwner, installationId: string, endpoint: string) {
  return service.upsert(ownerFields, await fcmInput(service, ownerFields, installationId, endpoint))
}
/** Settles `gone` against exactly the generation an enrollment returned, as delivery's settle path does. */
const retire = (service: PushRegistry, ownerFields: PushOwner, enrolled: PushEnrollmentResult) =>
  service.settleRecipient({ ...ownerFields, installationId: enrolled.registration.installationId }, enrolled.registration.generation, 'gone')
/** A memory store that logs every durable write in order and captures what each sidecar save received. */
function trackedStore(backing = new MemoryPushStore()) {
  const calls: string[] = []
  const saved: Array<readonly PushRetiredSubscription[]> = []
  const store = {
    load: () => backing.load(),
    async save(snapshot: PushSnapshot) { calls.push('save'); await backing.save(snapshot) },
    async loadRetired() { calls.push('loadRetired'); return backing.loadRetired() },
    async saveRetired(rows: readonly PushRetiredSubscription[]) { calls.push(`saveRetired:${rows.length}`); saved.push(rows.map(row => ({ ...row }))); await backing.saveRetired(rows) },
  }
  return { store, calls, saved, backing }
}
/** A store whose only home for retired records is the registry's memory. */
function memoryOnlyStore(backing = new MemoryPushStore()) {
  return { load: () => backing.load(), save: (snapshot: PushSnapshot) => backing.save(snapshot) }
}

describe('retired Chrome subscriptions', () => {
  it('retires an FCM subscription on gone and leaves Apple gone-removal unchanged', async () => {
    const { store, saved } = trackedStore()
    const service = registry(store)
    await service.initialize()
    const apple = await service.upsert(owner, enrollment())
    const fcm = await enrollFcm(service, owner, 'install-fcm', fcmEndpoint(1))
    const before = await service.config(owner, 'install-fcm')
    expect(before.subscriptionFingerprint).toMatch(/^[0-9a-f]{64}$/u)
    await retire(service, owner, fcm)
    // Both halves: what the sidecar received, and what the client's config read reports.
    expect(saved).toEqual([[{ ...owner, installationId: 'install-fcm', fingerprint: before.subscriptionFingerprint, retiredAt: expect.any(Number) }]])
    expect(await service.config(owner, 'install-fcm')).toMatchObject({ status: 'disabled', retiredSubscriptionFingerprints: [before.subscriptionFingerprint] })
    expect(await service.config(owner, 'install-fcm')).not.toHaveProperty('subscriptionFingerprint')
    // Apple keeps today's removal: no record and no sidecar write.
    await service.settleRecipient({ ...owner, installationId: 'install-a' }, apple.registration.generation, 'gone')
    expect(service.snapshot().registrations).toEqual([])
    expect(saved).toHaveLength(1)
    expect(service.retiredSubscriptions()).toMatchObject([{ ...owner, installationId: 'install-fcm' }])
    await service.close()
  })

  it('writes the retired record before committing the row removal', async () => {
    const { store, calls } = trackedStore()
    const service = registry(store)
    await service.initialize()
    const fcm = await enrollFcm(service, owner, 'install-fcm', fcmEndpoint(1))
    calls.length = 0
    await retire(service, owner, fcm)
    expect(calls).toEqual(['saveRetired:1', 'save'])
    await service.close()
  })

  it('keeps the enabled row beside its retired record when the row removal fails to commit', async () => {
    // The write-ahead order has a cost: the sidecar is durable before `commit`, so a main save that
    // throws leaves the record and the row it describes together. The page must not read that as Enabled.
    const backing = new MemoryPushStore()
    let failNextSave = false
    const store = { load: () => backing.load(), loadRetired: () => backing.loadRetired(), saveRetired: (rows: readonly PushRetiredSubscription[]) => backing.saveRetired(rows),
      async save(snapshot: PushSnapshot) { if (failNextSave) { failNextSave = false; throw new Error('disk full') } await backing.save(snapshot) } }
    const service = registry(store)
    await service.initialize()
    const fcm = await enrollFcm(service, owner, 'install-fcm', fcmEndpoint(1))
    const before = await service.config(owner, 'install-fcm')
    failNextSave = true
    await expect(retire(service, owner, fcm)).rejects.toThrow('disk full')
    // The record was written first and kept; the row was never removed, in memory or on disk.
    expect(service.retiredSubscriptions()).toMatchObject([{ ...owner, installationId: 'install-fcm', fingerprint: before.subscriptionFingerprint }])
    expect(service.snapshot().registrations).toMatchObject([{ installationId: 'install-fcm', enabled: true, generation: fcm.registration.generation }])
    expect(backing.inspect().registrations).toMatchObject([{ installationId: 'install-fcm', enabled: true }])
    // One fingerprint in both lists, under a status the page would otherwise render as Enabled.
    expect(await service.config(owner, 'install-fcm')).toMatchObject({ status: 'enabled',
      subscriptionFingerprint: before.subscriptionFingerprint, retiredSubscriptionFingerprints: [before.subscriptionFingerprint] })
    await service.close()
    // A restart reads the same split back: the sidecar landed, the main file did not.
    const restarted = registry(backing)
    await restarted.initialize()
    expect(restarted.retiredSubscriptions()).toMatchObject([{ ...owner, installationId: 'install-fcm', fingerprint: before.subscriptionFingerprint }])
    expect(await restarted.config(owner, 'install-fcm')).toMatchObject({ status: 'enabled',
      subscriptionFingerprint: before.subscriptionFingerprint, retiredSubscriptionFingerprints: [before.subscriptionFingerprint] })
    await restarted.close()
  })

  it('refuses to re-enroll a retired subscription for the same owner and reports it in config', async () => {
    const service = registry()
    await service.initialize()
    const fcm = await enrollFcm(service, owner, 'install-fcm', fcmEndpoint(1))
    const before = await service.config(owner, 'install-fcm')
    await retire(service, owner, fcm)
    expect(await service.config(owner, 'install-fcm')).toMatchObject({ retiredSubscriptionFingerprints: [before.subscriptionFingerprint] })
    // Refused before any ownership or generation check: a wrong guard still reads as retired, and nothing is written.
    const same = await fcmInput(service, owner, 'install-fcm', fcmEndpoint(1))
    await expect(service.upsert(owner, same)).rejects.toThrow(/retired/u)
    await expect(service.upsert(owner, { ...same, registrationGeneration: same.registrationGeneration + 7 })).rejects.toThrow(/retired/u)
    expect(service.snapshot().registrations).toEqual([])
    // A fresh subscription enrolls, and that success clears the record.
    const fresh = await enrollFcm(service, owner, 'install-fcm', fcmEndpoint(2))
    expect(fresh.registration.enabled).toBe(true)
    expect(service.retiredSubscriptions()).toEqual([])
    expect(await service.config(owner, 'install-fcm')).not.toHaveProperty('retiredSubscriptionFingerprints')
    await service.close()
  })

  it('does not refuse a retired fingerprint owned by another device', async () => {
    const service = registry()
    await service.initialize()
    const fcm = await enrollFcm(service, owner, 'install-fcm', fcmEndpoint(1))
    await retire(service, owner, fcm)
    // The refusal and the config list are owner-scoped: another device may present the same subscription,
    // and its enroll leaves the first device's record untouched.
    const other = { ...owner, deviceId: 'device-b' }
    const adopted = await enrollFcm(service, other, 'install-b', fcmEndpoint(1))
    expect(adopted.registration.enabled).toBe(true)
    expect(service.retiredSubscriptions()).toMatchObject([{ ...owner, installationId: 'install-fcm' }])
    expect(await service.config(other, 'install-b')).not.toHaveProperty('retiredSubscriptionFingerprints')
    await expect(service.upsert(owner, await fcmInput(service, owner, 'install-fcm', fcmEndpoint(1)))).rejects.toThrow(/retired/u)
    await service.close()
  })

  it('ignores a late recipient outcome so it never retires a newer generation', async () => {
    const { store, saved } = trackedStore()
    const service = registry(store)
    await service.initialize()
    const first = await enrollFcm(service, owner, 'install-fcm', fcmEndpoint(1))
    const key = { ...owner, installationId: 'install-fcm' }
    const changed = await service.preferences(key, { ...prefs, failure: false }, { ownerGeneration: 0, registrationGeneration: first.registration.generation })
    await service.settleRecipient(key, first.registration.generation, 'gone')
    expect(service.snapshot().registrations[0]).toEqual(changed)
    await service.settleRecipient(key, changed.generation, 'suspended')
    await service.settleRecipient(key, changed.generation, 'gone')
    expect(service.snapshot().registrations[0]).toMatchObject({ enabled: true, health: 'suspended', generation: changed.generation + 1 })
    expect(service.retiredSubscriptions()).toEqual([])
    expect(saved).toEqual([])
    await service.settleRecipient(key, changed.generation + 1, 'gone')
    expect(service.snapshot().registrations).toEqual([])
    expect(service.retiredSubscriptions()).toMatchObject([key])
    expect(saved).toHaveLength(1)
    await service.close()
  })

  it('bounds retired records per device and scope', async () => {
    vi.useFakeTimers()
    try {
      const service = registry(new MemoryPushStore())
      await service.initialize()
      let clock = 1_700_000_000_000
      const retireNext = async (ownerFields: PushOwner, installationId: string, n: number) => {
        vi.setSystemTime(clock++)
        await retire(service, ownerFields, await enrollFcm(service, ownerFields, installationId, fcmEndpoint(n)))
      }
      const installations = () => service.retiredSubscriptions().map(row => row.installationId)
      for (let n = 0; n < 4; n++) await retireNext(owner, `install-${n}`, n)
      // Four records fit on one device; the fifth retires the oldest.
      await retireNext(owner, 'install-4', 4)
      expect(installations()).toEqual(['install-1', 'install-2', 'install-3', 'install-4'])
      // 252 more devices fill the scope; the 257th record retires the scope's oldest, whatever device holds it.
      for (let n = 0; n < 252; n++) await retireNext({ ...owner, deviceId: `device-${n}` }, 'install-x', 100 + n)
      expect(service.retiredSubscriptions()).toHaveLength(256)
      await retireNext({ ...owner, deviceId: 'device-252' }, 'install-x', 999)
      const rows = service.retiredSubscriptions()
      expect(rows).toHaveLength(256)
      expect(rows.some(row => row.installationId === 'install-1')).toBe(false)
      expect(rows.filter(row => row.deviceId === owner.deviceId).map(row => row.installationId)).toEqual(['install-2', 'install-3', 'install-4'])
      expect(Math.min(...rows.map(row => row.retiredAt))).toBe(rows.find(row => row.installationId === 'install-2')!.retiredAt)
      await service.close()
    } finally { vi.useRealTimers() }
  })

  it('evicts from each dimension when a full scope and a full device overflow together', async () => {
    vi.useFakeTimers()
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    try {
      const store = new MemoryPushStore()
      const service = registry(store)
      await service.initialize()
      let clock = 1_700_000_000_000
      const retireNext = async (ownerFields: PushOwner, installationId: string, n: number) => {
        vi.setSystemTime(clock++)
        await retire(service, ownerFields, await enrollFcm(service, ownerFields, installationId, fcmEndpoint(n)))
      }
      // Other devices' records are this scope's oldest, and they come first in the set.
      for (let n = 0; n < 252; n++) await retireNext({ ...owner, deviceId: `device-${n}` }, 'install-x', 100 + n)
      for (let n = 0; n < 4; n++) await retireNext(owner, `install-${n}`, n)
      expect(service.retiredSubscriptions()).toHaveLength(256)
      // The scope is full and this device is full. A single eviction satisfies both caps only when it
      // comes from the over-full device; otherwise the set stays over a cap and no save can accept it.
      await retireNext(owner, 'install-4', 4)
      const rows = service.retiredSubscriptions()
      expect(rows).toHaveLength(256)
      expect(rows.filter(row => row.deviceId === owner.deviceId).map(row => row.installationId)).toEqual(['install-1', 'install-2', 'install-3', 'install-4'])
      // What memory holds is what the durable store accepted: the save round-trips through parsePushRetired.
      expect(await store.loadRetired()).toEqual(rows)
      expect(warning).not.toHaveBeenCalled()
      await service.close()
    } finally { warning.mockRestore(); vi.useRealTimers() }
  })

  it("clears retired records on device purge and key reset, and never another installation's", async () => {
    const service = registry(new MemoryPushStore())
    await service.initialize()
    await retire(service, owner, await enrollFcm(service, owner, 'install-a', fcmEndpoint(1)))
    // A sibling installation's successful enroll leaves the retired installation's record alone.
    await enrollFcm(service, owner, 'install-b', fcmEndpoint(2))
    expect(service.retiredSubscriptions()).toMatchObject([{ ...owner, installationId: 'install-a' }])
    // The retired installation's own enroll, the Repair's Enable, clears exactly its record.
    await enrollFcm(service, owner, 'install-a', fcmEndpoint(3))
    expect(service.retiredSubscriptions()).toEqual([])
    expect(await service.config(owner, 'install-a')).not.toHaveProperty('retiredSubscriptionFingerprints')
    // A device purge removes the purged device's records like every other per-device row.
    const sibling = (await service.snapshot().registrations).find(row => row.installationId === 'install-b')!
    await retire(service, owner, { registration: sibling })
    expect(service.retiredSubscriptions()).toMatchObject([{ ...owner, installationId: 'install-b' }])
    await service.purgeDevices('scope-a', [owner.deviceId])
    expect(service.retiredSubscriptions()).toEqual([])
    expect(await service.config(owner, 'install-b')).not.toHaveProperty('retiredSubscriptionFingerprints')
    // A key reset clears every record, other devices' included.
    const otherDevice = { ...owner, deviceId: 'device-b' }
    await retire(service, owner, await enrollFcm(service, owner, 'install-c', fcmEndpoint(4)))
    await retire(service, otherDevice, await enrollFcm(service, otherDevice, 'install-d', fcmEndpoint(5)))
    expect(service.retiredSubscriptions()).toHaveLength(2)
    await service.resetKeys()
    expect(service.retiredSubscriptions()).toEqual([])
    expect(await service.config(owner, 'install-c')).not.toHaveProperty('retiredSubscriptionFingerprints')
    await service.close()
  })

  it('keeps records in memory when the store has no sidecar, and across a restart when it has', async () => {
    // An inline double without the optional methods: the registry's memory is the only home.
    const backing = new MemoryPushStore()
    const plain = registry(memoryOnlyStore(backing))
    await plain.initialize()
    const first = await enrollFcm(plain, owner, 'install-fcm', fcmEndpoint(1))
    const firstBefore = await plain.config(owner, 'install-fcm')
    await retire(plain, owner, first)
    expect(await plain.config(owner, 'install-fcm')).toMatchObject({ status: 'disabled', retiredSubscriptionFingerprints: [firstBefore.subscriptionFingerprint] })
    await expect(plain.upsert(owner, await fcmInput(plain, owner, 'install-fcm', fcmEndpoint(1)))).rejects.toThrow(/retired/u)
    await plain.close()
    // Nothing reached the version-1 snapshot, so a registry over it starts clean.
    const amnesic = registry(memoryOnlyStore(backing))
    await amnesic.initialize()
    expect(await amnesic.config(owner, 'install-fcm')).not.toHaveProperty('retiredSubscriptionFingerprints')
    await amnesic.close()
    // A store with the sidecar keeps the record across a restart, refusal included.
    const store = new MemoryPushStore()
    const live = registry(store)
    await live.initialize()
    const second = await enrollFcm(live, owner, 'install-fcm', fcmEndpoint(2))
    const before = await live.config(owner, 'install-fcm')
    await retire(live, owner, second)
    await live.close()
    const restarted = registry(store)
    await restarted.initialize()
    expect(await restarted.config(owner, 'install-fcm')).toMatchObject({ status: 'disabled', retiredSubscriptionFingerprints: [before.subscriptionFingerprint] })
    await expect(restarted.upsert(owner, await fcmInput(restarted, owner, 'install-fcm', fcmEndpoint(2)))).rejects.toThrow(/retired/u)
    await restarted.close()
  })

  it('still removes the row when the sidecar write fails and keeps the record in memory', async () => {
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    try {
      const backing = new MemoryPushStore()
      const service = registry({ ...memoryOnlyStore(backing), loadRetired: () => backing.loadRetired(),
        async saveRetired() { throw new Error('disk full') } })
      await service.initialize()
      const fcm = await enrollFcm(service, owner, 'install-fcm', fcmEndpoint(1))
      const before = await service.config(owner, 'install-fcm')
      await expect(retire(service, owner, fcm)).resolves.toBeUndefined()
      expect(service.snapshot().registrations).toEqual([])
      expect(backing.inspect().registrations).toEqual([])
      expect(await service.config(owner, 'install-fcm')).toMatchObject({ status: 'disabled', retiredSubscriptionFingerprints: [before.subscriptionFingerprint] })
      await expect(service.upsert(owner, await fcmInput(service, owner, 'install-fcm', fcmEndpoint(1)))).rejects.toThrow(/retired/u)
      expect(warning).toHaveBeenCalledTimes(1)
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('retired'), { code: 'DSH_MOBILE_PUSH_RETIRED_WRITE_FAILED' })
      await service.close()
    } finally { warning.mockRestore() }
  })

  it('starts with no records and a warning when the sidecar is unreadable', async () => {
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    try {
      // A file that cannot be read, and one whose rows do not validate: neither switches push off.
      const unreadable: Array<() => Promise<readonly PushRetiredSubscription[]>> = [
        async () => { throw new Error('permission denied') },
        async () => [{ scopeId: 'scope-a' }] as unknown as readonly PushRetiredSubscription[],
      ]
      for (const loadRetired of unreadable) {
        const service = registry({ ...memoryOnlyStore(), loadRetired })
        await expect(service.initialize()).resolves.toBeUndefined()
        expect(service.retiredSubscriptions()).toEqual([])
        expect(await service.config(owner, 'install-fcm')).not.toHaveProperty('retiredSubscriptionFingerprints')
        // Enrollment and a later retirement still work.
        const fcm = await enrollFcm(service, owner, 'install-fcm', fcmEndpoint(1))
        expect(fcm.registration.enabled).toBe(true)
        await retire(service, owner, fcm)
        expect(service.retiredSubscriptions()).toHaveLength(1)
        await service.close()
      }
      expect(warning).toHaveBeenCalledTimes(2)
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('retired'), { code: 'DSH_MOBILE_PUSH_RETIRED_UNREADABLE' })
    } finally { warning.mockRestore() }
  })

  it('treats a leftover empty sidecar as no records', async () => {
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    try {
      const store = new MemoryPushStore()
      await store.saveRetired([])
      const service = registry(store)
      await service.initialize()
      expect(service.retiredSubscriptions()).toEqual([])
      expect(await service.config(owner, 'install-fcm')).not.toHaveProperty('retiredSubscriptionFingerprints')
      expect(warning).not.toHaveBeenCalled()
      await service.close()
    } finally { warning.mockRestore() }
  })

  it('warns and keeps going when the sidecar cannot be unlinked', async () => {
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    try {
      const backing = new MemoryPushStore()
      const service = registry({ ...memoryOnlyStore(backing), loadRetired: () => backing.loadRetired(),
        async saveRetired(rows: readonly PushRetiredSubscription[]) { if (rows.length === 0) throw new Error('unlink denied'); await backing.saveRetired(rows) } })
      await service.initialize()
      await retire(service, owner, await enrollFcm(service, owner, 'install-fcm', fcmEndpoint(1)))
      expect(await service.config(owner, 'install-fcm')).toMatchObject({ status: 'disabled' })
      expect(service.retiredSubscriptions()).toHaveLength(1)
      // The clear that follows a successful enroll cannot reach the file: memory is empty and push continues.
      const fresh = await enrollFcm(service, owner, 'install-fcm', fcmEndpoint(2))
      expect(fresh.registration.enabled).toBe(true)
      expect(service.retiredSubscriptions()).toEqual([])
      expect(await service.config(owner, 'install-fcm')).not.toHaveProperty('retiredSubscriptionFingerprints')
      expect(warning).toHaveBeenCalledTimes(1)
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('retired'), { code: 'DSH_MOBILE_PUSH_RETIRED_UNLINK_FAILED' })
      await service.close()
    } finally { warning.mockRestore() }
  })

  it('exposes retired records for the authorization sweep', async () => {
    const { store, saved } = trackedStore()
    const service = registry(store)
    // Like snapshot(), the accessor refuses before initialize().
    expect(() => service.retiredSubscriptions()).toThrow(/not initialized/u)
    await service.initialize()
    expect(service.retiredSubscriptions()).toEqual([])
    await retire(service, owner, await enrollFcm(service, owner, 'install-fcm', fcmEndpoint(1)))
    const rows = service.retiredSubscriptions()
    expect(rows).toEqual(saved[0])
    // A defensive copy: the sweep cannot mutate the registry's records.
    const copy = rows as PushRetiredSubscription[]
    copy.pop()
    expect(service.retiredSubscriptions()).toHaveLength(1)
    await service.close()
  })
})
