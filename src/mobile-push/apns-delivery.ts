import { randomBytes, randomUUID } from 'node:crypto'
import { apnsConfigFingerprint, type ApnsConfig } from './apns-config.js'
import type { ApnsEnvironment, ApnsRepairReason } from './apns-contracts.js'
import type { ApnsRegistry, ApnsSnapshot, PushApnsRegistration } from './apns-registry.js'
import type { ApnsSender, ApnsSendResult } from './apns-sender.js'
import {
  MAX_ATTEMPTS,
  MAX_CONCURRENT_SENDS,
  MAX_PENDING_PER_SCOPE,
  type PushCustomNotification,
  type PushCustomNotificationResult,
  type PushHost,
  type PushIntent,
  type PushOwner,
  type PushPreferences,
  type PushReceipt,
  type PushRecipientKey,
  type PushReconcileResult,
  type PushSource,
  type PushTarget,
} from './contracts.js'
import {
  boundedSnapshot,
  createCustomPushSource,
  guardDeliveryIntent,
  invalidateQuestionPreflights,
  pendingRequestGuard,
  questionPreflight,
  MAX_RECEIPTS_PER_SCOPE,
  MAX_REFERENCES_PER_SCOPE,
  MAX_TEST_QUEUE,
  RETRY_BACKOFF_MS,
  TEST_RATE_LIMIT_MS,
  type DeliveryGuard,
  type PreflightResult,
  type QuestionPreflight,
} from './delivery-core.js'
import type { PushGatewayOriginBinding } from './gateway.js'
import { isPushInstallationId } from './installation-id.js'
import { pruneOrphanedDeferrals } from './retention.js'

const RECONCILE_INTERVAL_MS = 30_000
const UNVERIFIABLE_RECHECK_MS = 30_000

type AuthorizedDevice = Readonly<{ id: string; expiresAt: number }>
type Origin = PushGatewayOriginBinding & { active: boolean; generation: number }
type Work = { kind: 'test'; key: PushRecipientKey; resolve: () => void; reject: (error: Error) => void }

interface AttemptBase {
  readonly origin: Origin
  readonly originGeneration: number
  readonly configEpoch: number
  readonly configFingerprint: string
  readonly bundleId: string
  readonly environment: ApnsEnvironment
  readonly recipientGeneration: number
  readonly tokenDigest: string
}

interface Attempt extends AttemptBase {
  readonly reference: string
  readonly teamId: string
  readonly configEnvironment: ApnsConfig['environment']
  issued: boolean
}

type UnsentConfigFence = Pick<AttemptBase, 'bundleId' | 'environment' | 'tokenDigest'> & { readonly teamId: string }
type ConfigRotationRetention = {
  readonly unsent: Map<string, UnsentConfigFence>
  readonly issued: Set<string>
  readonly retryNotBefore: Map<string, number>
}
// Host remounts reuse the plugin-owned registry. An admitted token refresh can
// commit after the old delivery closes, so retain evidence until pending work retires.
const ROTATION_RETENTION = new WeakMap<ApnsRegistry, ConfigRotationRetention>()

interface InFlightWork {
  readonly controller: AbortController
  readonly key: PushRecipientKey
  readonly origin: Origin
  readonly question?: QuestionPreflight | undefined
  readonly configEpoch: number
  readonly configFingerprint: string
  readonly bundleId: string
  readonly environment: ApnsEnvironment
}

export interface ApnsActiveConfig {
  readonly value: ApnsConfig | undefined
  readonly epoch: number
  /** Only for settling accepted sends while the owner saves a compatible signing key. */
  readonly compatibleSaveTapBinding?: Pick<ApnsConfig, 'bundleId' | 'environment'> & { readonly fingerprints: readonly [string, string] }
}

export interface ApnsDeliveryOptions {
  readonly host: PushHost
  readonly registry: ApnsRegistry
  readonly sender: ApnsSender
  readonly config: () => ApnsActiveConfig
  readonly now?: () => number
}

function ownerId(value: PushOwner): string { return JSON.stringify([value.scopeId, value.deviceId, value.origin]) }
function keyId(value: PushRecipientKey): string { return JSON.stringify([value.scopeId, value.deviceId, value.origin, value.installationId]) }
function sameKey(a: PushRecipientKey, b: PushRecipientKey): boolean { return keyId(a) === keyId(b) }
function keyOf(row: PushRecipientKey): PushRecipientKey {
  return { scopeId: row.scopeId, deviceId: row.deviceId, origin: row.origin, installationId: row.installationId }
}
/**
 * Gateway HTTP routes validate every APNs `installationId` with `isPushInstallationId`
 * (`src/gateway.ts`), so legitimate HTTP-enrolled registrations always emit a lowercase UUID
 * `recipient`. Because the v1 sidecar registry schema stays unchanged, non-UUID rows remain
 * structurally reachable via direct internal fixtures or historical/imported non-HTTP sidecars;
 * omitting `recipient` ensures the wire never emits a non-UUID value while iOS drops unbound
 * taps fail-closed.
 */
function normalizedRecipient(installationId: string): string | undefined {
  return isPushInstallationId(installationId) ? installationId.toLowerCase() : undefined
}
// Fold UUIDs only for Test lookup and rate limiting. Persisted work requires the exact stored key.
function testIdentity(key: PushRecipientKey): string {
  return keyId({ ...key, installationId: normalizedRecipient(key.installationId) ?? key.installationId })
}
function isPreferenceEnabled(preferences: PushPreferences, category: PushSource['category']): boolean { return preferences[category] === true }
function retryDelay(intent: PushIntent, minimum = 0): number {
  return Math.max(RETRY_BACKOFF_MS[intent.attempts] ?? 5_000, minimum)
}
function pendingHas(snapshot: ApnsSnapshot, intent: PushIntent): boolean {
  return snapshot.pending.some(item => item.id === intent.id && sameKey(item.key, intent.key))
}
function knownDeviceIds(snapshot: ApnsSnapshot, scopeId: string): Set<string> {
  const ids = new Set<string>()
  for (const row of snapshot.ownerGenerations) if (row.scopeId === scopeId) ids.add(row.deviceId)
  for (const row of snapshot.registrations) if (row.scopeId === scopeId) ids.add(row.deviceId)
  for (const row of snapshot.pending) if (row.key.scopeId === scopeId) ids.add(row.key.deviceId)
  for (const row of snapshot.receipts) if (row.key.scopeId === scopeId) ids.add(row.key.deviceId)
  for (const row of snapshot.references) if (row.key.scopeId === scopeId) ids.add(row.key.deviceId)
  return ids
}
function isRepairReason(
  reason: Extract<ApnsSendResult, { kind: 'permanent' }>['reason'],
): reason is Extract<ApnsRepairReason, 'apns_bad_device_token' | 'apns_token_not_for_topic' | 'apns_provider_token_invalid'> {
  return reason === 'apns_bad_device_token' || reason === 'apns_token_not_for_topic' || reason === 'apns_provider_token_invalid'
}

/** Coordinates bounded, consent- and epoch-guarded APNs delivery while durable state stays registry-owned. */
export class ApnsDelivery {
  readonly #host: PushHost
  readonly #registry: ApnsRegistry
  readonly #sender: ApnsSender
  readonly #config: () => ApnsActiveConfig
  readonly #now: () => number
  readonly #origins = new Map<string, Origin>()
  readonly #inFlight = new Map<string, InFlightWork>()
  readonly #inFlightIds = new Set<string>()
  readonly #tasks = new Set<Promise<void>>()
  readonly #tests: Work[] = []
  readonly #testAttempts = new Map<string, number>()
  readonly #deferredUntil = new Map<string, number>()
  readonly #rotationRetention: ConfigRotationRetention
  readonly #purgeTasks = new Map<string, Promise<void>>()
  #writeQueue: Promise<void> = Promise.resolve()
  #unsubscribe: (() => void) | undefined
  #interval: ReturnType<typeof setInterval> | undefined
  #wakeTimer: ReturnType<typeof setTimeout> | undefined
  #started = false
  #closed = false
  #admitting = true
  #pumping = false
  #active = 0

  constructor(options: ApnsDeliveryOptions) {
    this.#host = options.host
    this.#registry = options.registry
    this.#sender = options.sender
    this.#config = options.config
    this.#now = options.now ?? Date.now
    let retention = ROTATION_RETENTION.get(this.#registry)
    if (!retention) {
      retention = { unsent: new Map(), issued: new Set(), retryNotBefore: new Map() }
      ROTATION_RETENTION.set(this.#registry, retention)
    }
    this.#rotationRetention = retention
  }

  async start(): Promise<void> {
    if (this.#closed) throw new Error('apns delivery is closed')
    if (this.#started) return
    this.#started = true
    this.#unsubscribe = this.#host.subscribe(
      source => this.observe(source),
      sessionId => { this.#track(this.#reconcileSession(sessionId)) },
    )
    await this.#reconcileKnownScopes()
    await this.#reconcileEnvironmentMismatches()
    await this.#reconcilePending()
    if (this.#closed) return
    this.#interval = setInterval(() => { this.#track(this.#periodicReconcile()) }, RECONCILE_INTERVAL_MS)
    this.#kick()
  }

  /** Nonblocking host-observer boundary: admission and durable outbox writes happen asynchronously. */
  observe(source: PushSource): void {
    if (!this.#admitting || !this.#started || this.#closed) return
    this.#track(this.#admit(source, false).then(() => undefined))
  }

  attachOrigin(binding: PushGatewayOriginBinding): () => void {
    if (this.#closed) return () => undefined
    const id = this.#originId(binding)
    const previous = this.#origins.get(id)
    if (previous?.active) {
      previous.active = false
      previous.generation += 1
      for (const work of this.#inFlight.values()) if (work.origin === previous) work.controller.abort()
    }
    const origin: Origin = { ...binding, active: true, generation: (previous?.generation ?? 0) + 1 }
    this.#origins.set(id, origin)
    this.#clearOriginDeferrals(origin)
    this.#kick()
    return () => {
      if (!origin.active || this.#origins.get(id) !== origin) return
      origin.active = false
      origin.generation += 1
      this.#origins.delete(id)
      for (const work of this.#inFlight.values()) {
        if (work.origin === origin) work.controller.abort()
      }
    }
  }

  configurationChanged(): void {
    if (this.#closed) return
    const current = this.#config()
    for (const work of this.#inFlight.values()) {
      if (!this.#currentMatchingConfig(work.configEpoch, work.configFingerprint, work.bundleId, work.environment)
        || work.configEpoch !== current.epoch) {
        work.controller.abort()
      }
    }
    this.#deferredUntil.clear()
    if (!this.#started) return
    if (current.value && current.value.environment !== 'auto') {
      this.#track(this.#reconcileEnvironmentMismatches().then(() => { this.#kick() }))
    }
    this.#kick()
  }

  async invalidateDevices(scopeId: string, ids: readonly string[]): Promise<void> {
    if (ids.length === 0 || this.#closed) return
    const selected = new Set(ids)
    for (const work of this.#inFlight.values()) {
      if (work.key.scopeId === scopeId && selected.has(work.key.deviceId)) work.controller.abort()
    }
    await this.#purgeDevices(scopeId, ids)
    this.#kick()
  }

  async test(key: PushRecipientKey): Promise<void> {
    if (!this.#started || this.#closed || this.#tests.length >= MAX_TEST_QUEUE) throw new Error('push_test_unavailable')
    const identity = testIdentity(key)
    const now = this.#now()
    const last = this.#testAttempts.get(identity)
    if (last !== undefined && now - last < TEST_RATE_LIMIT_MS) throw new Error('push_test_rate_limited')
    this.#testAttempts.set(identity, now)
    while (this.#testAttempts.size > 512) this.#testAttempts.delete(this.#testAttempts.keys().next().value as string)
    return new Promise<void>((resolve, reject) => {
      this.#tests.push({ kind: 'test', key: keyOf(key), resolve, reject })
      this.#kick()
    })
  }

  async notifyCustom(input: PushCustomNotification): Promise<PushCustomNotificationResult> {
    if (!this.#started || this.#closed || !this.#admitting || !this.#host.available) throw new Error('push_unavailable')
    return this.admitCustom(createCustomPushSource(input, this.#now()))
  }

  async admitCustom(source: PushSource): Promise<PushCustomNotificationResult> {
    if (!this.#started || this.#closed || !this.#admitting || !this.#host.available) throw new Error('push_unavailable')
    if (!await this.#host.sessionExists(source.sessionId)) throw new Error('push_session_unavailable')
    // Fail closed if the APNs registry writer latched unusable, even when no recipient matches yet.
    this.#registry.snapshot()
    const queued = await this.#admit(source, true)
    this.#kick()
    return { queued, expiresAt: source.expiresAt }
  }

  async resolve(owner: PushOwner, reference: string): Promise<PushTarget | undefined> {
    if (this.#closed || !reference) return undefined
    const active = this.#config()
    const config = active.value
    if (!config) return undefined
    let snapshot: ApnsSnapshot
    try { snapshot = this.#registry.snapshot() } catch { return undefined }
    const row = snapshot.references.find(item => item.reference === reference && ownerId(item.key) === ownerId(owner) && item.expiresAt > this.#now())
    if (!row || row.source.expiresAt <= this.#now()) return undefined
    const origin = this.#originFor(row.key)
    if (!origin || this.#originDetached(origin)) return undefined
    const registration = snapshot.registrations.find(item => sameKey(item, row.key))
    const fingerprint = apnsConfigFingerprint(config)
    if (!registration || !registration.enabled || registration.health !== 'ready'
      || registration.bundleId !== config.bundleId || registration.configFingerprint !== fingerprint
      || (config.environment !== 'auto' && registration.environment !== config.environment)) return undefined
    const attempt: AttemptBase = {
      origin,
      originGeneration: origin.generation,
      configEpoch: active.epoch,
      configFingerprint: fingerprint,
      bundleId: registration.bundleId,
      environment: registration.environment,
      recipientGeneration: registration.generation,
      tokenDigest: registration.tokenDigest,
    }
    if (await this.#guardKey(row.key, row.source, attempt, true) !== 'allowed') return undefined
    try {
      if (!await this.#host.sessionExists(row.source.targetSessionId)) return undefined
      const target = await this.#host.resolveTarget(row.source)
      if (!target || row.source.expiresAt <= this.#now() || !this.#isAttemptLive(attempt)) return undefined
      const current = this.#registry.snapshot().registrations.find(item => sameKey(item, row.key))
      if (!current || !current.enabled || current.health !== 'ready'
        || current.generation !== attempt.recipientGeneration
        || current.bundleId !== attempt.bundleId || current.configFingerprint !== attempt.configFingerprint
        || current.environment !== attempt.environment
        || !isPreferenceEnabled(current.preferences, row.source.category)) return undefined
      return target
    } catch { return undefined }
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#admitting = false
    this.#closed = true
    this.#unsubscribe?.()
    this.#unsubscribe = undefined
    if (this.#interval) clearInterval(this.#interval)
    if (this.#wakeTimer) clearTimeout(this.#wakeTimer)
    this.#interval = undefined
    this.#wakeTimer = undefined
    for (const work of this.#inFlight.values()) work.controller.abort()
    for (const item of this.#tests.splice(0)) item.reject(new Error('push_test_unavailable'))
    await Promise.allSettled([...this.#tasks])
    await this.#writeQueue
    await Promise.allSettled([...new Set(this.#purgeTasks.values())])
    this.#deferredUntil.clear()
    this.#pruneDeferred()
    for (const origin of this.#origins.values()) origin.active = false
    this.#origins.clear()
  }

  #track(promise: Promise<void>): void {
    const tracked = promise.catch(() => undefined)
    this.#tasks.add(tracked)
    void tracked.finally(() => this.#tasks.delete(tracked))
  }

  async #admit(source: PushSource, propagateRegistryError: boolean): Promise<number> {
    if (!this.#admitting || this.#closed || source.expiresAt <= this.#now()) return 0
    let eligible = false
    try {
      eligible = source.custom === undefined
        ? this.#host.available && await this.#host.eligible(source)
        : this.#host.available && await this.#host.sessionExists(source.sessionId)
    } catch { eligible = false }
    if (!eligible || source.expiresAt <= this.#now()) return 0
    if (!this.#config().value) return 0

    let queued = 0
    for (const origin of [...this.#origins.values()]) {
      if (!origin.active || this.#closed) continue
      const devices = await this.#readAuthorized(origin)
      if (!devices || !this.#admitting || this.#closed || this.#originDetached(origin)) continue
      const active = this.#config()
      const config = active.value
      if (!config) return queued
      const fingerprint = apnsConfigFingerprint(config)
      let snapshot: ApnsSnapshot
      try { snapshot = this.#registry.snapshot() }
      catch (error) {
        if (propagateRegistryError) throw error
        return queued
      }
      const mismatchRows: PushApnsRegistration[] = []
      const candidates: PushApnsRegistration[] = []
      const admitNow = this.#now()
      for (const reg of snapshot.registrations) {
        const authorizedDevice = devices.get(reg.deviceId)
        if (reg.scopeId !== origin.scopeId || reg.origin !== origin.origin || !authorizedDevice || authorizedDevice.expiresAt <= admitNow) continue
        if (!reg.enabled || reg.health !== 'ready') continue
        if (reg.bundleId !== config.bundleId || reg.configFingerprint !== fingerprint) continue
        if (config.environment !== 'auto' && reg.environment !== config.environment) {
          mismatchRows.push(reg)
          continue
        }
        if (isPreferenceEnabled(reg.preferences, source.category)) candidates.push(reg)
      }
      for (const row of mismatchRows) {
        try {
          await this.#registry.settleRecipient(
            keyOf(row),
            {
              generation: row.generation,
              tokenDigest: row.tokenDigest,
              configFingerprint: row.configFingerprint,
              isConfigCurrent: () => this.#isEnvironmentMismatchCurrent(active.epoch, fingerprint, row.bundleId, row.environment),
            },
            { kind: 'repair-required', reason: 'apns_environment_mismatch' },
          )
        } catch { /* Best-effort mismatch marking never aborts admission for compatible siblings. */ }
      }
      if (candidates.length === 0) continue

      const addedIds = new Set<string>()
      let committed: ApnsSnapshot
      try {
        committed = await this.#write(current => {
          addedIds.clear()
          const clean = boundedSnapshot(current, this.#now())
          if (!this.#admitting || this.#closed || this.#originDetached(origin)) return clean
          const currentActive = this.#config()
          const currentConfig = currentActive.value
          if (!currentConfig) return clean
          const currentFingerprint = apnsConfigFingerprint(currentConfig)
          const pending = [...clean.pending]
          for (const candidate of candidates) {
            const key = keyOf(candidate)
            const currentRow = clean.registrations.find(row => sameKey(row, key))
            if (!currentRow || !currentRow.enabled || currentRow.health !== 'ready'
              || currentRow.generation !== candidate.generation
              || currentRow.tokenDigest !== candidate.tokenDigest
              || currentRow.bundleId !== currentConfig.bundleId
              || currentRow.configFingerprint !== currentFingerprint
              || (currentConfig.environment !== 'auto' && currentRow.environment !== currentConfig.environment)
              || !isPreferenceEnabled(currentRow.preferences, source.category)) continue
            if (clean.receipts.some(item => item.sourceId === source.sourceId && sameKey(item.key, key))) continue
            if (pending.some(item => item.source.sourceId === source.sourceId && sameKey(item.key, key))) continue
            const count = pending.filter(item => item.key.scopeId === origin.scopeId).length
            if (count >= MAX_PENDING_PER_SCOPE) continue
            const id = randomUUID()
            pending.push({
              id,
              key,
              source: structuredClone(source),
              ownerGeneration: current.ownerGenerations.find(row => ownerId(row) === ownerId(key))?.generation ?? 0,
              recipientGeneration: currentRow.generation,
              attempts: 0,
              nextAttemptAt: this.#now(),
            })
            addedIds.add(id)
          }
          return { ...clean, pending }
        })
      } catch (error) {
        if (propagateRegistryError) throw error
        return queued
      }
      if (addedIds.size > 0) {
        for (const row of committed.pending) {
          if (addedIds.has(row.id)) queued += 1
        }
      }
    }
    this.#kick()
    return queued
  }

  async #reconcileKnownScopes(): Promise<void> {
    let snapshot: ApnsSnapshot
    try { snapshot = this.#registry.snapshot() } catch { return }
    const scopes = new Set<string>([
      ...snapshot.ownerGenerations.map(row => row.scopeId),
      ...snapshot.registrations.map(row => row.scopeId),
      ...snapshot.pending.map(row => row.key.scopeId),
      ...snapshot.receipts.map(row => row.key.scopeId),
      ...snapshot.references.map(row => row.key.scopeId),
      ...[...this.#origins.values()].map(row => row.scopeId),
    ])
    for (const scopeId of scopes) {
      if (this.#closed) return
      const scopeOrigins = [...this.#origins.values()].filter(row => row.scopeId === scopeId)
      const origin = scopeOrigins.find(row => row.active) ?? scopeOrigins[0]
      if (!origin) continue
      // Pairing mints a fresh device ID. An authorization read can predate a new
      // pairing, so only purge IDs already present when reconciliation began.
      const candidates = knownDeviceIds(snapshot, scopeId)
      const authorized = await this.#readAuthorized(origin)
      if (this.#closed || !authorized) continue
      const checkNow = this.#now()
      const removed = [...candidates].filter(id => {
        const device = authorized.get(id)
        return !device || device.expiresAt <= checkNow
      })
      if (!removed.length) continue
      try {
        // A concurrent revocation may already have purged the device and advanced the owner floor.
        const current = knownDeviceIds(this.#registry.snapshot(), scopeId)
        await this.#purgeDevices(scopeId, removed.filter(id => current.has(id)))
      } catch { return }
    }
  }

  async #reconcileEnvironmentMismatches(): Promise<void> {
    if (this.#closed) return
    const active = this.#config()
    const config = active.value
    if (!config || config.environment === 'auto') return
    const fingerprint = apnsConfigFingerprint(config)
    let snapshot: ApnsSnapshot
    try { snapshot = this.#registry.snapshot() } catch { return }
    for (const row of snapshot.registrations) {
      if (this.#closed) return
      if (!row.enabled || row.health !== 'ready') continue
      if (row.bundleId !== config.bundleId || row.configFingerprint !== fingerprint) continue
      if (row.environment === config.environment) continue
      try {
        await this.#registry.settleRecipient(
          keyOf(row),
          {
            generation: row.generation,
            tokenDigest: row.tokenDigest,
            configFingerprint: row.configFingerprint,
            isConfigCurrent: () => this.#isEnvironmentMismatchCurrent(active.epoch, fingerprint, row.bundleId, row.environment),
          },
          { kind: 'repair-required', reason: 'apns_environment_mismatch' },
        )
      } catch { /* Fail closed without crashing background maintenance. */ }
    }
  }

  async #purgeDevices(scopeId: string, ids: readonly string[]): Promise<void> {
    const waiting: Promise<void>[] = []
    const fresh: string[] = []
    for (const id of new Set(ids)) {
      const key = JSON.stringify([scopeId, id])
      const ongoing = this.#purgeTasks.get(key)
      if (ongoing) waiting.push(ongoing)
      else fresh.push(id)
    }
    if (fresh.length) {
      const task = this.#registry.invalidateDevices(scopeId, fresh)
      for (const id of fresh) this.#purgeTasks.set(JSON.stringify([scopeId, id]), task)
      const release = () => {
        for (const id of fresh) {
          if (this.#purgeTasks.get(JSON.stringify([scopeId, id])) === task) this.#purgeTasks.delete(JSON.stringify([scopeId, id]))
        }
      }
      void task.then(release, release)
      waiting.push(task)
    }
    await Promise.all(waiting)
  }

  async #reconcilePending(): Promise<void> {
    let snapshot: ApnsSnapshot
    try { snapshot = this.#registry.snapshot() } catch { return }
    for (const intent of snapshot.pending) {
      if (this.#closed) return
      if (intent.source.expiresAt <= this.#now()) { await this.#removeIntent(intent).catch(() => undefined); continue }
      const duplicate = snapshot.receipts.some(row => row.sourceId === intent.source.sourceId && sameKey(row.key, intent.key))
      if (duplicate) { await this.#removePending(intent).catch(() => undefined); continue }
      const guard = await this.#sourceGuard(intent.source)
      if (this.#closed) return
      if (guard === 'denied') await this.#removeIntent(intent).catch(() => undefined)
      else if (guard === 'unverifiable') this.#defer(intent)
    }
  }

  async #periodicReconcile(): Promise<void> {
    if (this.#closed) return
    this.#pruneDeferred()
    await this.#reconcileKnownScopes()
    await this.#reconcileEnvironmentMismatches()
    await this.#reconcilePending()
    this.#kick()
  }

  async #reconcileSession(sessionId: string): Promise<void> {
    if (this.#closed) return
    invalidateQuestionPreflights(this.#inFlight.values(), sessionId)
    let snapshot: ApnsSnapshot
    try { snapshot = this.#registry.snapshot() } catch { return }
    for (const intent of snapshot.pending) {
      if (intent.source.sessionId !== sessionId) continue
      const guard = await this.#sourceGuard(intent.source)
      if (this.#closed) return
      if (guard === 'denied') await this.#removeIntent(intent).catch(() => undefined)
      else if (guard === 'unverifiable') this.#defer(intent)
    }
    this.#kick()
  }

  #kick(): void {
    if (!this.#started || this.#closed || this.#pumping) return
    this.#pumping = true
    void this.#pump().finally(() => {
      this.#pumping = false
      this.#scheduleWake()
    })
  }

  async #pump(): Promise<void> {
    while (!this.#closed && this.#active < MAX_CONCURRENT_SENDS) {
      const test = this.#tests.shift()
      if (test) {
        this.#launchTest(test)
        continue
      }
      let intents: readonly PushIntent[]
      try { intents = this.#registry.snapshot().pending } catch { return }
      const now = this.#now()
      const intent = [...intents]
        .filter(item => !this.#inFlightIds.has(item.id) && this.#nextAttemptAt(item) <= now)
        .sort((a, b) => a.nextAttemptAt - b.nextAttemptAt || a.source.createdAt - b.source.createdAt)[0]
      if (!intent) return
      this.#deferredUntil.delete(intent.id)
      this.#launchIntent(intent)
    }
  }

  #launchIntent(intent: PushIntent): void {
    this.#active += 1
    this.#inFlightIds.add(intent.id)
    const task = this.#sendIntent(intent).catch(() => { this.#defer(intent) }).finally(() => {
      this.#inFlightIds.delete(intent.id)
      this.#inFlight.delete(intent.id)
      this.#active -= 1
      this.#kick()
    })
    this.#tasks.add(task)
    void task.finally(() => this.#tasks.delete(task))
  }

  #launchTest(work: Work): void {
    this.#active += 1
    const task = this.#sendTest(work).catch(() => undefined).finally(() => {
      this.#active -= 1
      this.#kick()
    })
    this.#tasks.add(task)
    void task.finally(() => this.#tasks.delete(task))
  }

  async #sendIntent(intent: PushIntent): Promise<void> {
    if (this.#closed) return
    if (intent.source.expiresAt <= this.#now()) { await this.#removeIntent(intent); return }
    const origin = this.#originFor(intent.key)
    if (!origin || this.#originDetached(origin)) { this.#defer(intent); return }

    const active = this.#config()
    const config = active.value
    if (!config) { this.#defer(intent); return }
    let snapshot: ApnsSnapshot
    try { snapshot = this.#registry.snapshot() } catch { this.#defer(intent); return }
    const row = snapshot.registrations.find(item => sameKey(item, intent.key))
    if (!row || !row.enabled || row.health !== 'ready' || row.generation !== intent.recipientGeneration
      || !isPreferenceEnabled(row.preferences, intent.source.category)) {
      await this.#removeIntent(intent)
      return
    }
    const fence = this.#rotationRetention.unsent.get(intent.id)
    if (fence && (row.tokenDigest !== fence.tokenDigest || row.environment !== fence.environment || row.bundleId !== fence.bundleId
      || config.teamId !== fence.teamId || config.bundleId !== fence.bundleId)) {
      await this.#removeIntent(intent)
      return
    }
    const fingerprint = apnsConfigFingerprint(config)
    if (row.bundleId !== config.bundleId || row.configFingerprint !== fingerprint) {
      this.#defer(intent)
      return
    }
    if (config.environment !== 'auto' && row.environment !== config.environment) {
      try {
        await this.#registry.settleRecipient(
          intent.key,
          {
            generation: row.generation,
            tokenDigest: row.tokenDigest,
            configFingerprint: row.configFingerprint,
            isConfigCurrent: () => this.#isEnvironmentMismatchCurrent(active.epoch, fingerprint, row.bundleId, row.environment),
          },
          { kind: 'repair-required', reason: 'apns_environment_mismatch' },
        )
      } catch { /* Fail closed if registry write fails. */ }
      await this.#removeIntent(intent).catch(() => undefined)
      return
    }

    const attemptBase: AttemptBase = {
      origin,
      originGeneration: origin.generation,
      configEpoch: active.epoch,
      configFingerprint: fingerprint,
      bundleId: row.bundleId,
      environment: row.environment,
      recipientGeneration: intent.recipientGeneration,
      tokenDigest: row.tokenDigest,
    }
    let initialInterrupted = false
    const initial = await this.#guard(intent, attemptBase, () => { initialInterrupted = true })
    if (initial !== 'allowed') {
      // An unverifiable read returns before the guard's final epoch check. Recheck
      // here, in the same turn as deciding to defer, but don't reinterpret a real denial.
      if ((initialInterrupted || initial === 'unverifiable')
        && this.#retainUnsentOnInterruption(intent, attemptBase, config.teamId)) return
      if (initial === 'denied' || this.#isAttemptConfigInvalidated(attemptBase)) await this.#denyOrDefer(intent, attemptBase)
      else this.#defer(intent)
      return
    }

    const setup = await this.#ensureReference(intent, attemptBase)
    if (!setup) {
      // The serialized write can lose the configuration race after the initial guard.
      // Don't let a relaunch bind this intent to a token refreshed in the meantime.
      if (!this.#retainUnsentOnInterruption(intent, attemptBase, config.teamId) && this.#isAttemptConfigInvalidated(attemptBase)) {
        await this.#removeIntent(intent)
      }
      return
    }
    const attempt: Attempt = {
      ...attemptBase, reference: setup.reference, teamId: setup.config.teamId, configEnvironment: setup.config.environment, issued: false,
    }

    const controller = new AbortController()
    const question = questionPreflight(intent.source)
    this.#inFlight.set(intent.id, {
      controller,
      key: intent.key,
      origin,
      question,
      configEpoch: attempt.configEpoch,
      configFingerprint: attempt.configFingerprint,
      bundleId: attempt.bundleId,
      environment: attempt.environment,
    })
    if (this.#closed || !this.#isAttemptLive(attempt)) controller.abort()
    if (intent.source.expiresAt <= this.#now()) { await this.#removeIntent(intent, attempt.reference); return }

    const recipient = normalizedRecipient(setup.registration.installationId)
    let requestInterrupted = false
    let requestGuard: PreflightResult | undefined
    let result: ApnsSendResult
    try {
      result = await this.#sender.send({
        config: setup.config,
        environment: setup.registration.environment,
        deviceToken: setup.registration.deviceToken,
        category: intent.source.category,
        locale: setup.registration.locale,
        navigate: `/?mobile-push=${attempt.reference}`,
        ...(recipient !== undefined ? { recipient } : {}),
        sourceId: intent.source.sourceId,
        expiresAt: intent.source.expiresAt,
        ...(intent.source.custom !== undefined ? { custom: intent.source.custom } : {}),
        signal: controller.signal,
        onRequestStarted: () => {
          attempt.issued = true
          this.#rotationRetention.issued.add(intent.id)
          this.#rotationRetention.unsent.delete(intent.id)
        },
        beforeRequest: pendingRequestGuard({
          question,
          attemptSignal: controller.signal,
          check: () => this.#guard(intent, attempt, () => { requestInterrupted = true }),
          isPending: () => pendingHas(this.#registry.snapshot(), intent),
          onResult: result => { requestGuard = result },
        }),
      })
    } catch {
      result = { kind: 'retry' }
    }

    if (result.kind === 'accepted') {
      await this.#settleIntent(intent, result, attempt)
      return
    }
    // Once 5xx headers arrive, even cancelling the body must honor the provider wait.
    // Persist the delay, not permission to send: the next launch reruns every guard.
    if (attempt.issued && (result.kind === 'retry' || result.kind === 'cancelled') && result.retryAfterMs !== undefined) {
      // If the write fails, a reload of this registry can expose the old due time.
      // This in-memory floor cannot cover a process restart after a failed write.
      const providerRetryAt = this.#now() + retryDelay(intent, result.retryAfterMs)
      this.#rotationRetention.retryNotBefore.set(intent.id, Math.min(intent.source.expiresAt, providerRetryAt))
      let interrupted = false
      const current = await this.#guard(intent, attempt, () => { interrupted = true })
      if (current === 'denied' && !interrupted) {
        await this.#removeIntent(intent, attempt.reference)
      } else {
        await this.#settleIntent(intent, { kind: 'retry' }, attempt, { providerRetryAt })
      }
      return
    }

    // A cancelled preflight or a failure opening the connection can return
    // without issuing a stream. Never infer that from the result alone.
    const retainUnsent = () => setup.createdReference && (requestInterrupted || requestGuard !== 'denied')
      && this.#retainUnsentOnInterruption(intent, attempt, config.teamId, attempt.reference)
    if (this.#closed) {
      // Unaccepted attempt aborted during shutdown: remove its reference while retaining pending work for restart.
      retainUnsent()
      await this.#removeReference(attempt.reference).catch(() => undefined)
      return
    }

    // Any locally aborted attempt (e.g., configurationChanged, origin detach, device invalidation)
    // must never mutate a registration even if the transport returned a late provider error.
    const cancelled = controller.signal.aborted || result.kind === 'cancelled'
    if (cancelled) {
      if ((result.kind === 'cancelled' || result.kind === 'retry') && retainUnsent()) {
        await this.#removeReference(attempt.reference)
        return
      }
      if (this.#isOriginDetachedOnly(intent, attempt)) {
        await this.#removeReference(attempt.reference).catch(() => undefined)
        this.#defer(intent)
        return
      }
    }
    let interrupted = false
    const current = controller.signal.aborted ? 'denied' : await this.#guard(intent, attempt, () => { interrupted = true })
    // Rotation can also interrupt the final guard after a failed connection.
    // Only a liveness interruption, not an observed denial, can override 'denied'.
    if ((result.kind === 'retry' || (this.#closed && cancelled)) && (interrupted || current !== 'denied') && retainUnsent()) {
      await this.#removeReference(attempt.reference)
      return
    }
    if (cancelled) {
      if (current === 'denied' || (current === 'unverifiable' && this.#isAttemptConfigInvalidated(attempt))) {
        await this.#removeIntent(intent, attempt.reference)
      } else if (current === 'unverifiable' || requestGuard === 'source-changed') {
        await this.#removeReference(attempt.reference).catch(() => undefined)
        this.#defer(intent)
      } else {
        await this.#removeReference(attempt.reference).catch(() => undefined)
        await this.#settleIntent(intent, { kind: 'retry' }, attempt, { retainUnsent })
      }
      return
    }

    // The request may already have reached APNs. An unverifiable late read must
    // not bypass the configuration fence and requeue it under signing changes.
    if (current === 'denied' || (current === 'unverifiable' && this.#isAttemptConfigInvalidated(attempt))) {
      if (this.#isOriginDetachedOnly(intent, attempt)) {
        if (result.kind !== 'retry') await this.#removeReference(attempt.reference).catch(() => undefined)
        this.#defer(intent)
      } else {
        await this.#removeIntent(intent, attempt.reference)
      }
      return
    }
    if (current === 'unverifiable') { this.#defer(intent); return }
    await this.#settleIntent(intent, result, attempt, { retainUnsent })
  }

  async #sendTest(work: Work): Promise<void> {
    if (this.#closed) { work.reject(new Error('push_test_unavailable')); return }
    const origin = this.#originFor(work.key)
    if (!origin || this.#originDetached(origin)) { work.reject(new Error('push_test_unavailable')); return }
    const active = this.#config()
    const config = active.value
    if (!config) { work.reject(new Error('push_test_unavailable')); return }
    let snapshot: ApnsSnapshot
    try { snapshot = this.#registry.snapshot() } catch { work.reject(new Error('push_test_unavailable')); return }
    const identity = testIdentity(work.key)
    const registration = snapshot.registrations.find(row => testIdentity(row) === identity)
    if (!registration || !registration.enabled || registration.health !== 'ready') {
      work.reject(new Error('push_test_unavailable'))
      return
    }
    work.key = keyOf(registration)
    const fingerprint = apnsConfigFingerprint(config)
    if (registration.bundleId !== config.bundleId || registration.configFingerprint !== fingerprint) {
      work.reject(new Error('push_test_unavailable'))
      return
    }
    if (config.environment !== 'auto' && registration.environment !== config.environment) {
      const auth = await this.#readAuthorized(origin)
      const device = auth?.get(work.key.deviceId)
      if (device && device.expiresAt > this.#now()) {
        try {
          await this.#registry.settleRecipient(
            work.key,
            {
              generation: registration.generation,
              tokenDigest: registration.tokenDigest,
              configFingerprint: registration.configFingerprint,
              isConfigCurrent: () => this.#isEnvironmentMismatchCurrent(active.epoch, fingerprint, registration.bundleId, registration.environment),
            },
            { kind: 'repair-required', reason: 'apns_environment_mismatch' },
          )
        } catch { /* Settlement failure still rejects the Test. */ }
      }
      work.reject(new Error('push_test_unavailable'))
      return
    }

    const attempt: AttemptBase = {
      origin,
      originGeneration: origin.generation,
      configEpoch: active.epoch,
      configFingerprint: fingerprint,
      bundleId: registration.bundleId,
      environment: registration.environment,
      recipientGeneration: registration.generation,
      tokenDigest: registration.tokenDigest,
    }
    const now = this.#now()
    const fakeSource: PushSource = {
      sourceId: `test:${randomUUID()}`,
      sessionId: '',
      targetSessionId: '',
      category: 'response',
      createdAt: now,
      expiresAt: now + 60_000,
      lifetime: 'committed',
    }
    const guard = await this.#guardKey(work.key, fakeSource, attempt, false)
    if (guard !== 'allowed') { work.reject(new Error('push_test_unavailable')); return }

    // Test notifications navigate to the bare root without persisting any tap reference.
    const controller = new AbortController()
    const workId = `test:${randomUUID()}`
    this.#inFlight.set(workId, {
      controller,
      key: work.key,
      origin,
      configEpoch: attempt.configEpoch,
      configFingerprint: attempt.configFingerprint,
      bundleId: attempt.bundleId,
      environment: attempt.environment,
    })
    if (this.#closed || !this.#isAttemptLive(attempt)) controller.abort()

    const recipient = normalizedRecipient(registration.installationId)
    let result: ApnsSendResult
    try {
      result = await this.#sender.send({
        config,
        environment: registration.environment,
        deviceToken: registration.deviceToken,
        category: 'test',
        locale: registration.locale,
        navigate: '/',
        ...(recipient !== undefined ? { recipient } : {}),
        sourceId: `test-${randomUUID()}`,
        expiresAt: fakeSource.expiresAt,
        signal: controller.signal,
        beforeRequest: async signal => !signal.aborted && !controller.signal.aborted
          && await this.#guardKey(work.key, fakeSource, attempt, false) === 'allowed',
      })
    } catch {
      result = { kind: 'retry' }
    } finally {
      this.#inFlight.delete(workId)
    }

    if (!this.#closed && !controller.signal.aborted) {
      if (result.kind === 'gone') {
        try { await this.#settleRecipient(work.key, attempt, { kind: 'gone' }) } catch { /* Settlement failure still rejects Test. */ }
      } else if (result.kind === 'permanent' && isRepairReason(result.reason)) {
        try { await this.#settleRecipient(work.key, attempt, { kind: 'repair-required', reason: result.reason }) } catch { /* Settlement failure still rejects Test. */ }
      }
    }

    const finalGuard = result.kind === 'accepted' && !this.#closed && !controller.signal.aborted
      ? await this.#guardKey(work.key, fakeSource, attempt, false)
      : 'denied'
    if (result.kind === 'accepted' && finalGuard === 'allowed' && !this.#closed && !controller.signal.aborted) work.resolve()
    else work.reject(new Error('push_test_unavailable'))
  }

  async #guard(intent: PushIntent, attempt: AttemptBase, onInterrupted?: () => void): Promise<DeliveryGuard> {
    return this.#guardKey(intent.key, intent.source, attempt, true, onInterrupted)
  }

  async #sourceGuard(source: PushSource): Promise<DeliveryGuard> {
    if (!this.#host.available) return 'unverifiable'
    if (source.custom !== undefined) {
      try { return await this.#host.sessionExists(source.sessionId) ? 'allowed' : 'denied' } catch { return 'unverifiable' }
    }
    let result: PushReconcileResult
    try { result = await this.#host.reconcile(source) } catch { return 'unverifiable' }
    if (result === 'eligible') return 'allowed'
    if (result === 'stale') return 'denied'
    if (source.category === 'plan' || source.category === 'approval' || (source.category === 'question' && typeof source.callId !== 'string')) return 'denied'
    return 'unverifiable'
  }

  async #guardKey(key: PushRecipientKey, source: PushSource, attempt: AttemptBase, requireEligible: boolean, onInterrupted?: () => void): Promise<DeliveryGuard> {
    const isCurrent = () => source.expiresAt > this.#now() && this.#isAttemptLive(attempt, onInterrupted)
    if (!isCurrent()) return 'denied'
    if (!this.#host.available) return 'unverifiable'
    return guardDeliveryIntent({
      isCurrent,
      readRecipient: () => {
        const snapshot = this.#registry.snapshot()
        const row = snapshot.registrations.find(item => sameKey(item, key))
        if (!row || !row.enabled || row.health !== 'ready'
          || row.generation !== attempt.recipientGeneration
          || row.tokenDigest !== attempt.tokenDigest
          || row.bundleId !== attempt.bundleId
          || row.configFingerprint !== attempt.configFingerprint
          || row.environment !== attempt.environment
          || (requireEligible && !isPreferenceEnabled(row.preferences, source.category))) return undefined
        return JSON.stringify([row.generation, row.tokenDigest, row.configFingerprint])
      },
      checkSource: async () => requireEligible ? this.#sourceGuard(source) : 'allowed',
      checkAuthorization: async () => {
        const auth = await this.#readAuthorized(attempt.origin)
        if (!auth) return 'unverifiable'
        const device = auth.get(key.deviceId)
        return device && device.expiresAt > this.#now() ? 'allowed' : 'denied'
      },
    })
  }

  async #ensureReference(
    intent: PushIntent,
    attempt: AttemptBase,
  ): Promise<{ registration: PushApnsRegistration; config: ApnsConfig; reference: string; createdReference: boolean } | undefined> {
    let reference = ''
    let createdReference = false
    let registration: PushApnsRegistration | undefined
    let config: ApnsConfig | undefined
    let committed: ApnsSnapshot
    try {
      committed = await this.#write(snapshot => {
        reference = ''
        createdReference = false
        registration = undefined
        config = undefined
        const clean = boundedSnapshot(snapshot, this.#now())
        if (!pendingHas(clean, intent) || intent.source.expiresAt <= this.#now()) return clean
        if (!this.#attemptCurrent(clean, intent, attempt)) return clean
        const currentConfig = this.#currentMatchingConfig(attempt.configEpoch, attempt.configFingerprint, attempt.bundleId, attempt.environment)
        const currentRow = clean.registrations.find(row => sameKey(row, intent.key))
        if (!currentConfig || !currentRow) return clean
        registration = currentRow
        config = currentConfig
        const old = clean.references.find(row => row.source.sourceId === intent.source.sourceId && sameKey(row.key, intent.key) && row.expiresAt > this.#now())
        reference = old?.reference ?? randomBytes(24).toString('base64url')
        if (!old) {
          createdReference = true
          const rows = clean.references.filter(row => row.key.scopeId !== intent.key.scopeId)
          const sameScope = clean.references.filter(row => row.key.scopeId === intent.key.scopeId)
          const kept = sameScope.slice(-(MAX_REFERENCES_PER_SCOPE - 1))
          return {
            ...clean,
            references: [...rows, ...kept, { reference, key: intent.key, source: structuredClone(intent.source), expiresAt: intent.source.expiresAt }],
          }
        }
        return clean
      })
    } catch { this.#defer(intent); return undefined }
    if (!registration || !config || !reference) return undefined
    if (!committed.references.some(item => item.reference === reference)) return undefined
    return { registration, config, reference, createdReference }
  }

  async #settleRecipient(
    key: PushRecipientKey,
    attempt: AttemptBase,
    outcome: { kind: 'gone' } | { kind: 'repair-required'; reason: ApnsRepairReason },
  ): Promise<void> {
    await this.#registry.settleRecipient(
      key,
      {
        generation: attempt.recipientGeneration,
        tokenDigest: attempt.tokenDigest,
        configFingerprint: attempt.configFingerprint,
        isConfigCurrent: () => this.#isAttemptLive(attempt),
      },
      outcome,
    )
  }

  async #settleIntent(
    intent: PushIntent, result: ApnsSendResult, attempt: Attempt,
    { retainUnsent, providerRetryAt }: { retainUnsent?: () => boolean; providerRetryAt?: number } = {},
  ): Promise<void> {
    if (result.kind === 'accepted') {
      await this.#write(snapshot => {
        const clean = boundedSnapshot(snapshot, this.#now())
        // APNs already accepted this request. Detachment/close stops further sends, not this
        // durable settlement. Only finish work whose original pending row and tap ref survive.
        const referenceExists = clean.references.some(row => row.reference === attempt.reference
          && sameKey(row.key, intent.key) && row.source.sourceId === intent.source.sourceId)
        if (!pendingHas(clean, intent) || !referenceExists || intent.source.expiresAt <= this.#now()
          || !this.#acceptedRecipientCurrent(clean, intent, attempt)) {
          return {
            ...clean,
            pending: clean.pending.filter(row => row.id !== intent.id),
            references: clean.references.filter(row => row.reference !== attempt.reference),
          }
        }
        const duplicate = clean.receipts.some(row => row.sourceId === intent.source.sourceId && sameKey(row.key, intent.key))
        const rows = clean.receipts.filter(row => row.key.scopeId !== intent.key.scopeId)
        const sameScope = clean.receipts.filter(row => row.key.scopeId === intent.key.scopeId)
        const receipt: PushReceipt = {
          sourceId: intent.source.sourceId,
          key: intent.key,
          recipientGeneration: intent.recipientGeneration,
          expiresAt: intent.source.expiresAt,
        }
        const receipts = duplicate ? clean.receipts : [...rows, ...sameScope.slice(-(MAX_RECEIPTS_PER_SCOPE - 1)), receipt]
        return { ...clean, pending: clean.pending.filter(row => row.id !== intent.id), receipts }
      })
      return
    }
    if (result.kind === 'gone') {
      await this.#settleRecipient(intent.key, attempt, { kind: 'gone' })
      await this.#removeIntent(intent, attempt.reference)
      return
    }
    if (result.kind === 'permanent') {
      if (isRepairReason(result.reason)) {
        await this.#settleRecipient(intent.key, attempt, { kind: 'repair-required', reason: result.reason })
      }
      await this.#removeIntent(intent, attempt.reference)
      return
    }
    if (result.kind !== 'retry') {
      await this.#removeIntent(intent, attempt.reference)
      return
    }

    const attemptCount = intent.attempts + 1
    // Only the provider wait starts at response time. Ordinary retries back off from settlement.
    const retryTime = (now: number) => providerRetryAt ?? now + retryDelay(intent, result.retryAfterMs)
    const now = this.#now()
    if (attemptCount >= MAX_ATTEMPTS || now >= intent.source.expiresAt || retryTime(now) >= intent.source.expiresAt) {
      await this.#removeIntent(intent, attempt.reference)
      return
    }
    let retryAt: number | undefined
    const committed = await this.#write(snapshot => {
      const writeTime = this.#now()
      const clean = boundedSnapshot(snapshot, writeTime)
      // The epoch can still change while this retry waits for the registry lane.
      if (!pendingHas(clean, intent) || retainUnsent?.()) {
        return { ...clean, references: clean.references.filter(row => row.reference !== attempt.reference) }
      }
      const nextAttemptAt = retryTime(writeTime)
      const current = providerRetryAt !== undefined
        ? this.#currentMatchingConfig(attempt.configEpoch, attempt.configFingerprint, attempt.bundleId, attempt.environment)
          && this.#recipientCurrent(clean, intent, attempt)
        : this.#attemptCurrent(clean, intent, attempt)
      if (!current || nextAttemptAt >= intent.source.expiresAt) {
        return {
          ...clean,
          pending: clean.pending.filter(row => row.id !== intent.id),
          references: clean.references.filter(row => row.reference !== attempt.reference),
        }
      }
      retryAt = nextAttemptAt
      return {
        ...clean,
        pending: clean.pending.map(row => row.id === intent.id ? { ...row, attempts: attemptCount, nextAttemptAt } : row),
      }
    })

    // The registry serializes ledger mutations, not signing changes during durable I/O.
    // Correct only our own retry, before releasing the in-flight ID to the next pump.
    if (retryAt === undefined || this.#currentMatchingConfig(attempt.configEpoch, attempt.configFingerprint, attempt.bundleId, attempt.environment)) return
    const matchesRetry = (row: PushIntent) => row.id === intent.id && sameKey(row.key, intent.key)
      && row.recipientGeneration === intent.recipientGeneration && row.source.sourceId === intent.source.sourceId
      && row.attempts === attemptCount && row.nextAttemptAt === retryAt
    if (!committed.pending.some(matchesRetry)) return
    await this.#write(clean => {
      const retry = clean.pending.find(matchesRetry)
      if (!retry) return clean
      const restore = clean.registrations.some(row => sameKey(row, intent.key) && row.tokenDigest === attempt.tokenDigest)
        && retainUnsent?.()
      return {
        ...clean,
        pending: restore
          ? clean.pending.map(row => row === retry ? { ...row, attempts: intent.attempts, nextAttemptAt: intent.nextAttemptAt } : row)
          : clean.pending.filter(row => row !== retry),
        references: clean.references.filter(row => row.reference !== attempt.reference),
      }
    })
  }

  async #removePending(intent: PushIntent): Promise<void> {
    await this.#write(snapshot => {
      const clean = boundedSnapshot(snapshot, this.#now())
      return { ...clean, pending: clean.pending.filter(row => row.id !== intent.id) }
    })
  }

  async #removeReference(reference: string): Promise<void> {
    try {
      if (!this.#registry.snapshot().references.some(row => row.reference === reference)) return
    } catch { return }
    await this.#write(snapshot => {
      const clean = boundedSnapshot(snapshot, this.#now())
      return { ...clean, references: clean.references.filter(row => row.reference !== reference) }
    })
  }

  async #removeIntent(intent: PushIntent, reference?: string): Promise<void> {
    try {
      const current = this.#registry.snapshot()
      const hasPending = current.pending.some(row => row.id === intent.id)
      const hasRef = reference !== undefined
        ? current.references.some(row => row.reference === reference)
        : hasPending && current.references.some(row => row.source.sourceId === intent.source.sourceId && sameKey(row.key, intent.key))
      if (!hasPending && !hasRef) return
    } catch { return }
    await this.#write(snapshot => {
      const clean = boundedSnapshot(snapshot, this.#now())
      const pendingHad = pendingHas(clean, intent)
      const pending = clean.pending.filter(row => row.id !== intent.id)
      const references = reference !== undefined
        ? clean.references.filter(row => row.reference !== reference)
        : pendingHad && !clean.receipts.some(row => row.sourceId === intent.source.sourceId && sameKey(row.key, intent.key))
          ? clean.references.filter(row => !(row.source.sourceId === intent.source.sourceId && sameKey(row.key, intent.key)))
          : clean.references
      return { ...clean, pending, references }
    })
  }

  #defer(intent: PushIntent): void {
    this.#deferredUntil.set(intent.id, this.#now() + UNVERIFIABLE_RECHECK_MS)
  }

  #nextAttemptAt(intent: PushIntent): number {
    return Math.max(intent.nextAttemptAt, this.#deferredUntil.get(intent.id) ?? 0, this.#rotationRetention.retryNotBefore.get(intent.id) ?? 0)
  }

  #retainUnsentOnInterruption(intent: PushIntent, attempt: AttemptBase, teamId: string, unusedReference?: string): boolean {
    if (intent.attempts !== 0 || this.#rotationRetention.issued.has(intent.id)
      || intent.source.expiresAt <= this.#now() || (!this.#closed && !this.#isAttemptConfigInvalidated(attempt))) return false
    const snapshot = this.#registry.snapshot()
    if (!pendingHas(snapshot, intent)) return false
    // A prior reference may already have reached the provider even when no retry was recorded.
    if (snapshot.references.some(row => row.source.sourceId === intent.source.sourceId && sameKey(row.key, intent.key)
      && row.reference !== unusedReference)) return false
    // The next launch requires a current binding for this exact origin and reruns every guard;
    // don't require the old binding to survive a rebind. Pin the destination across the gap.
    this.#rotationRetention.unsent.set(intent.id, { teamId, bundleId: attempt.bundleId, environment: attempt.environment, tokenDigest: attempt.tokenDigest })
    this.#deferredUntil.delete(intent.id)
    return true
  }

  #pruneDeferred(): void {
    let pending: readonly PushIntent[]
    try { pending = this.#registry.snapshot().pending } catch { return }
    pruneOrphanedDeferrals(this.#deferredUntil, pending)
    const { unsent, issued, retryNotBefore } = this.#rotationRetention
    if (unsent.size > 0 || issued.size > 0 || retryNotBefore.size > 0) {
      const live = new Set(pending.map(intent => intent.id))
      for (const id of unsent.keys()) if (!live.has(id)) unsent.delete(id)
      for (const id of issued) if (!live.has(id)) issued.delete(id)
      const now = this.#now()
      for (const [id, until] of retryNotBefore) if (!live.has(id) || until <= now) retryNotBefore.delete(id)
    }
  }

  async #readAuthorized(origin: Origin): Promise<Map<string, AuthorizedDevice> | undefined> {
    try {
      const rows = await origin.authorizedDevices()
      if (!Array.isArray(rows)) return undefined
      const result = new Map<string, AuthorizedDevice>()
      for (const row of rows) {
        if (!row || typeof row.id !== 'string' || row.id.length === 0 || !Number.isFinite(row.expiresAt)) return undefined
        result.set(row.id, row)
      }
      return result
    } catch { return undefined }
  }

  #currentMatchingConfig(
    expectedEpoch: number,
    expectedFingerprint: string,
    bundleId: string,
    environment: ApnsEnvironment,
  ): ApnsConfig | undefined {
    const active = this.#config()
    const config = active.value
    if (!config || active.epoch !== expectedEpoch) return undefined
    if (config.bundleId !== bundleId) return undefined
    if (config.environment !== 'auto' && config.environment !== environment) return undefined
    if (apnsConfigFingerprint(config) !== expectedFingerprint) return undefined
    return config
  }

  #isEnvironmentMismatchCurrent(
    expectedEpoch: number,
    expectedFingerprint: string,
    bundleId: string,
    environment: ApnsEnvironment,
  ): boolean {
    if (this.#closed) return false
    const active = this.#config()
    const config = active.value
    if (!config || active.epoch !== expectedEpoch) return false
    if (config.bundleId !== bundleId || apnsConfigFingerprint(config) !== expectedFingerprint) return false
    return config.environment !== 'auto' && config.environment !== environment
  }

  #isAttemptLive(attempt: AttemptBase, onInterrupted?: () => void): boolean {
    // Signal only a failed liveness check, never a source or authorization denial
    // that happened to finish while the Host was closing or detaching. Settlement
    // and unsent recovery independently recheck the signing configuration.
    if (!this.#closed && !this.#originDetached(attempt.origin) && attempt.origin.generation === attempt.originGeneration
      && !this.#isAttemptConfigInvalidated(attempt)) return true
    onInterrupted?.()
    return false
  }

  #isAttemptConfigInvalidated(attempt: AttemptBase): boolean {
    return !this.#closed && !this.#currentMatchingConfig(attempt.configEpoch, attempt.configFingerprint, attempt.bundleId, attempt.environment)
  }

  #attemptCurrent(snapshot: ApnsSnapshot, intent: PushIntent, attempt: AttemptBase): boolean {
    return this.#isAttemptLive(attempt) && this.#recipientCurrent(snapshot, intent, attempt)
  }

  #acceptedRecipientCurrent(snapshot: ApnsSnapshot, intent: PushIntent, attempt: Attempt): boolean {
    const { value, epoch, compatibleSaveTapBinding: saving } = this.#config()
    if (value) {
      if (value.teamId !== attempt.teamId || value.bundleId !== attempt.bundleId || value.environment !== attempt.configEnvironment) return false
      const fingerprint = apnsConfigFingerprint(value)
      if (!attempt.issued && (epoch !== attempt.configEpoch || fingerprint !== attempt.configFingerprint)) return false
      return this.#recipientCurrent(snapshot, intent, attempt, [fingerprint])
    }
    // During the owner's key-only save, the registry may be on either fingerprint.
    // The previous fingerprint binds team and topic; no other absent config qualifies.
    return attempt.issued && !!saving && saving.fingerprints[0] === attempt.configFingerprint
      && saving.bundleId === attempt.bundleId && saving.environment === attempt.configEnvironment
      && this.#recipientCurrent(snapshot, intent, attempt, saving.fingerprints)
  }

  #recipientCurrent(snapshot: ApnsSnapshot, intent: PushIntent, attempt: AttemptBase, fingerprints: readonly string[] = [attempt.configFingerprint]): boolean {
    const row = snapshot.registrations.find(item => sameKey(item, intent.key))
    return !!row && row.enabled && row.health === 'ready'
      && row.generation === attempt.recipientGeneration
      && row.tokenDigest === attempt.tokenDigest
      && row.bundleId === attempt.bundleId
      && fingerprints.includes(row.configFingerprint)
      && row.environment === attempt.environment
      && isPreferenceEnabled(row.preferences, intent.source.category)
  }

  #isOriginDetachedOnly(intent: PushIntent, attempt: AttemptBase): boolean {
    if (!this.#originDetached(attempt.origin)) return false
    if (this.#closed || intent.source.expiresAt <= this.#now()) return false
    if (!this.#currentMatchingConfig(attempt.configEpoch, attempt.configFingerprint, attempt.bundleId, attempt.environment)) return false
    let snapshot: ApnsSnapshot
    try { snapshot = this.#registry.snapshot() } catch { return false }
    const row = snapshot.registrations.find(item => sameKey(item, intent.key))
    return !!row && row.enabled && row.health === 'ready'
      && row.generation === attempt.recipientGeneration
      && row.tokenDigest === attempt.tokenDigest
      && row.bundleId === attempt.bundleId
      && row.configFingerprint === attempt.configFingerprint
      && row.environment === attempt.environment
      && isPreferenceEnabled(row.preferences, intent.source.category)
  }

  async #denyOrDefer(intent: PushIntent, attempt: AttemptBase): Promise<void> {
    if (this.#isOriginDetachedOnly(intent, attempt)) this.#defer(intent)
    else await this.#removeIntent(intent)
  }

  #originFor(key: PushOwner): Origin | undefined { return this.#origins.get(JSON.stringify([key.scopeId, key.origin])) }
  #originId(origin: Pick<PushGatewayOriginBinding, 'scopeId' | 'origin'>): string { return JSON.stringify([origin.scopeId, origin.origin]) }
  #originDetached(origin: Origin): boolean { return !origin.active || this.#origins.get(this.#originId(origin)) !== origin }

  #clearOriginDeferrals(origin: Origin): void {
    if (this.#deferredUntil.size === 0) return
    let pending: readonly PushIntent[]
    try { pending = this.#registry.snapshot().pending } catch { return }
    for (const intent of pending) {
      if (intent.key.scopeId === origin.scopeId && intent.key.origin === origin.origin) this.#deferredUntil.delete(intent.id)
    }
  }

  #write(update: (snapshot: ApnsSnapshot) => ApnsSnapshot): Promise<ApnsSnapshot> {
    const operation = this.#writeQueue.then(() =>
      this.#registry.transaction(snapshot => update(boundedSnapshot(snapshot, this.#now()))),
    )
    this.#writeQueue = operation.then(() => undefined, () => undefined)
    return operation
  }

  #scheduleWake(): void {
    if (this.#closed) return
    if (this.#wakeTimer) clearTimeout(this.#wakeTimer)
    this.#wakeTimer = undefined
    if (this.#active >= MAX_CONCURRENT_SENDS) return
    this.#pruneDeferred()
    let nextAt = Number.POSITIVE_INFINITY
    try {
      for (const intent of this.#registry.snapshot().pending) {
        if (this.#inFlightIds.has(intent.id)) continue
        nextAt = Math.min(nextAt, this.#nextAttemptAt(intent))
      }
    } catch { return }
    if (this.#tests.length) nextAt = this.#now()
    if (!Number.isFinite(nextAt)) return
    const delay = Math.max(0, nextAt - this.#now())
    this.#wakeTimer = setTimeout(() => { this.#wakeTimer = undefined; this.#kick() }, delay)
  }
}
