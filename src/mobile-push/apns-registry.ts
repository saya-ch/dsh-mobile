import { createHash } from 'node:crypto'
import { z } from 'zod'
import { apnsConfigFingerprint, type ApnsConfig } from './apns-config.js'
import { ApnsAdminError } from './apns-contracts.js'
import type { ApnsConfigView, ApnsEnrollment, ApnsEnrollmentResult, ApnsEnvironment, ApnsRegistrationView, ApnsRepairReason, ApnsTokenInput } from './apns-contracts.js'
import { apnsPrivateFilePresence, readApnsPrivateFile, writeApnsPrivateFile } from './apns-private-io.js'
import { MAX_ATTEMPTS, MAX_PENDING_PER_SCOPE, MAX_REGISTRATIONS_PER_DEVICE, MAX_REGISTRATIONS_PER_SCOPE, PUSH_LOCALES } from './contracts.js'
import type { PushIntent, PushMutationGuard, PushOwner, PushPreferences, PushReceipt, PushRecipientKey, PushTapReference } from './contracts.js'
import { boundedSnapshot, MAX_RECEIPTS_PER_SCOPE, MAX_REFERENCES_PER_SCOPE } from './delivery-core.js'
import { isPushInstallationId } from './installation-id.js'

/** Private state; only the registry's explicit projections may cross the phone API. */
export interface PushApnsRegistration extends PushRecipientKey {
  readonly deviceToken: string
  readonly tokenDigest: string
  readonly bundleId: string
  readonly environment: ApnsEnvironment
  readonly configFingerprint: string
  readonly locale: ApnsEnrollment['locale']
  readonly preferences: PushPreferences
  readonly generation: number
  readonly enabled: boolean
  readonly health: 'ready' | 'repair-required'
  readonly error?: ApnsRepairReason
}

export type PushApnsIntent = PushIntent
export type PushApnsReceipt = PushReceipt
export interface ApnsSnapshot {
  readonly version: 1
  readonly ownerGenerations: readonly (PushOwner & { readonly generation: number })[]
  readonly ownerGenerationFloor?: number
  readonly registrations: readonly PushApnsRegistration[]
  readonly pending: readonly PushApnsIntent[]
  readonly receipts: readonly PushApnsReceipt[]
  readonly references: readonly PushTapReference[]
}

const MAX_STATE_BYTES = 4 * 1024 * 1024
const MAX_OWNERS_PER_SCOPE = 1024
const unavailable = () => new ApnsAdminError('apns_admin_unavailable')
const conflict = () => new Error('push_conflict')
const empty = (): ApnsSnapshot => ({ version: 1, ownerGenerations: [], registrations: [], pending: [], receipts: [], references: [] })
const digestToken = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex')

const categories = ['question', 'plan', 'approval', 'response', 'goal', 'failure'] as const
const reasons = [
  'apns_environment_mismatch', 'apns_bad_device_token', 'apns_token_not_for_topic',
  'apns_provider_token_invalid', 'apns_configuration_changed',
] as const satisfies readonly ApnsRepairReason[]
const nonnegative = z.number().int().nonnegative()
const generation = nonnegative.positive()
const time = z.number().nonnegative()
const text = z.string().min(1).max(4096)
const token = z.string().regex(/^[0-9a-f]{64,128}$/u)
const digest = z.string().regex(/^[0-9a-f]{64}$/u)
const bundle = z.string().max(255).regex(/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/u)
const environment = z.enum(['sandbox', 'production'])
const preferencesSchema = z.strictObject({
  question: z.boolean(), plan: z.boolean(), approval: z.boolean(), response: z.boolean(), goal: z.boolean(), failure: z.boolean(),
})
const ownerShape = { scopeId: text, deviceId: text, origin: text }
const keyShape = { ...ownerShape, installationId: text }
const keySchema = z.strictObject(keyShape)
const ownerGenerationSchema = z.strictObject({ ...ownerShape, generation: nonnegative })
const registrationSchema = z.strictObject({
  ...keyShape, deviceToken: token, tokenDigest: digest, bundleId: bundle, environment, configFingerprint: digest,
  locale: z.enum(PUSH_LOCALES), preferences: preferencesSchema, generation, enabled: z.boolean(),
  health: z.enum(['ready', 'repair-required']), error: z.enum(reasons).optional(),
}).refine(row => row.tokenDigest === digestToken(row.deviceToken)
  && (row.health === 'ready' ? row.error === undefined : !row.enabled && row.error !== undefined))
const noticeText = (max: number) => z.string().min(1).max(max).regex(/^[^\u0000-\u001f\u007f]+$/u)
const sourceSchema = z.strictObject({
  sourceId: text, sessionId: text, targetSessionId: text, category: z.enum(categories), createdAt: time, expiresAt: time,
  lifetime: z.enum(['live', 'projected', 'committed']), turn: z.number().int().optional(), callId: z.string().max(4096).optional(),
  goal: z.strictObject({ id: text, revision: nonnegative }).optional(),
  custom: z.strictObject({ title: noticeText(80), body: noticeText(200) }).optional(),
})
const intentSchema = z.strictObject({
  // Delivery IDs can include a source ID and four JSON-escaped recipient components.
  id: z.string().min(1).max(105_000), key: keySchema, source: sourceSchema, ownerGeneration: nonnegative,
  recipientGeneration: generation, attempts: nonnegative.max(MAX_ATTEMPTS), nextAttemptAt: time,
})
const receiptSchema = z.strictObject({ sourceId: text, key: keySchema, recipientGeneration: generation, expiresAt: time })
const referenceSchema = z.strictObject({ reference: text, key: keySchema, source: sourceSchema, expiresAt: time })
  .refine(row => row.expiresAt === row.source.expiresAt)
const snapshotSchema = z.strictObject({
  version: z.literal(1), ownerGenerations: z.array(ownerGenerationSchema), ownerGenerationFloor: nonnegative.optional(),
  registrations: z.array(registrationSchema), pending: z.array(intentSchema), receipts: z.array(receiptSchema), references: z.array(referenceSchema),
})

const ownerId = (owner: PushOwner) => JSON.stringify([owner.scopeId, owner.deviceId, owner.origin])
const deviceId = (owner: PushOwner) => JSON.stringify([owner.scopeId, owner.deviceId])
const storedId = (key: PushRecipientKey) => JSON.stringify([key.scopeId, key.deviceId, key.origin, key.installationId])
const canonicalInstallationId = (id: string) => isPushInstallationId(id) ? id.toLowerCase() : id
const recipientId = (key: PushRecipientKey) => JSON.stringify([key.scopeId, key.deviceId, key.origin, canonicalInstallationId(key.installationId)])

function fits<T>(rows: readonly T[], group: (row: T) => string, limit: number): boolean {
  const counts = new Map<string, number>()
  for (const row of rows) {
    const id = group(row)
    const count = (counts.get(id) ?? 0) + 1
    if (count > limit) return false
    counts.set(id, count)
  }
  return true
}

function validateCaps(state: ApnsSnapshot): void {
  const scope = (row: PushOwner) => row.scopeId
  const ledgerScope = (row: { key: PushRecipientKey }) => row.key.scopeId
  if (!fits(state.ownerGenerations, scope, MAX_OWNERS_PER_SCOPE)
    || !fits(state.registrations, deviceId, MAX_REGISTRATIONS_PER_DEVICE)
    || !fits(state.registrations, scope, MAX_REGISTRATIONS_PER_SCOPE)
    || !fits(state.pending, ledgerScope, MAX_PENDING_PER_SCOPE)
    || !fits(state.receipts, ledgerScope, MAX_RECEIPTS_PER_SCOPE)
    || !fits(state.references, ledgerScope, MAX_REFERENCES_PER_SCOPE)) throw conflict()
}

function parseSnapshot(input: unknown, uniqueRecipient = recipientId): ApnsSnapshot {
  const result = snapshotSchema.safeParse(input)
  if (!result.success) throw unavailable()
  // Optional schema fields accept undefined before serialization. The durable JSON omits them.
  const state = result.data as ApnsSnapshot
  if (new Set(state.ownerGenerations.map(ownerId)).size !== state.ownerGenerations.length
    || new Set(state.registrations.map(uniqueRecipient)).size !== state.registrations.length) throw unavailable()
  return state
}

function nextGeneration(value: number): number {
  if (value >= Number.MAX_SAFE_INTEGER) throw conflict()
  return value + 1
}

function ownerGeneration(state: ApnsSnapshot, owner: PushOwner): number {
  return Math.max(state.ownerGenerationFloor ?? 0, state.ownerGenerations.find(row => ownerId(row) === ownerId(owner))?.generation ?? 0)
}

function withOwnerGeneration(state: ApnsSnapshot, owner: PushOwner, generation: number): ApnsSnapshot {
  const { scopeId, deviceId, origin } = owner
  return { ...state, ownerGenerations: [...state.ownerGenerations.filter(row => ownerId(row) !== ownerId(owner)), { scopeId, deviceId, origin, generation }] }
}

function advanceFloor(state: ApnsSnapshot, removed: readonly PushApnsRegistration[]): number {
  let mostRecent = state.ownerGenerationFloor ?? 0
  for (const row of state.ownerGenerations) mostRecent = Math.max(mostRecent, row.generation)
  for (const row of removed) mostRecent = Math.max(mostRecent, row.generation)
  return nextGeneration(mostRecent)
}

function samePreferences(a: PushPreferences, b: PushPreferences): boolean {
  return a.question === b.question && a.plan === b.plan && a.approval === b.approval
    && a.response === b.response && a.goal === b.goal && a.failure === b.failure
}

/**
 * In-process monotonic reload guard across store latches and force Refresh.
 * Fails closed when on-disk state is missing or rolled back below known floor, owner,
 * or row generations, or mutates consent at an equal generation. Does not claim
 * cold-restart rollback defense without an independent trusted watermark on disk.
 */
function isMonotonicReload(previous: ApnsSnapshot, loaded: ApnsSnapshot): boolean {
  if ((loaded.ownerGenerationFloor ?? 0) < (previous.ownerGenerationFloor ?? 0)) return false
  for (const row of previous.ownerGenerations) {
    if (ownerGeneration(loaded, row) < ownerGeneration(previous, row)) return false
  }
  const loadedRows = new Map(loaded.registrations.map(row => [recipientId(row), row]))
  for (const row of previous.registrations) {
    const priorOwnerGen = ownerGeneration(previous, row)
    const loadedOwnerGen = ownerGeneration(loaded, row)
    if (loadedOwnerGen < priorOwnerGen) return false
    const next = loadedRows.get(recipientId(row))
    if (next === undefined) {
      if (loadedOwnerGen <= row.generation) return false
      continue
    }
    if (next.generation < row.generation) return false
    if (next.generation === row.generation) {
      if (next.enabled !== row.enabled || next.health !== row.health || next.error !== row.error
        || next.bundleId !== row.bundleId || next.environment !== row.environment || next.locale !== row.locale
        || !samePreferences(next.preferences, row.preferences)) return false
      // Token refresh at an equal generation is valid only for an already enabled, ready row.
      if ((!row.enabled || row.health !== 'ready')
        && (next.deviceToken !== row.deviceToken || next.tokenDigest !== row.tokenDigest)) return false
    }
  }
  return true
}

/** Drops expired or obsolete delivery rows, without modifying consent. */
function currentLedger(state: ApnsSnapshot): ApnsSnapshot {
  const clean = boundedSnapshot(state, Date.now())
  // Legacy UUIDs are addressable by either spelling, but must not inherit an orphaned alias's work.
  const ready = new Map(clean.registrations.filter(row => row.enabled && row.health === 'ready').map(row => [storedId(row), row.generation]))
  return {
    ...clean,
    // The owner floor fences phone mutations, not unrelated recipients' queued work.
    pending: clean.pending.filter(row => ready.get(storedId(row.key)) === row.recipientGeneration),
    receipts: clean.receipts.filter(row => ready.get(storedId(row.key)) === row.recipientGeneration),
    references: clean.references.filter(row => ready.has(storedId(row.key))),
  }
}

function newestPerScope<T extends { key: PushRecipientKey }>(rows: readonly T[], limit: number): T[] {
  const counts = new Map<string, number>()
  // Web Push retains the most recently appended records in each scope.
  return [...rows].reverse().filter(row => {
    const scope = row.key.scopeId
    const count = counts.get(scope) ?? 0
    if (count === limit) return false
    counts.set(scope, count + 1)
    return true
  }).reverse()
}

function withoutLedger(state: ApnsSnapshot, matches: (key: PushRecipientKey) => boolean): ApnsSnapshot {
  return { ...state, pending: state.pending.filter(row => !matches(row.key)), receipts: state.receipts.filter(row => !matches(row.key)), references: state.references.filter(row => !matches(row.key)) }
}

function view(row: PushApnsRegistration, mismatch?: ApnsRepairReason): ApnsRegistrationView {
  const error = mismatch ?? row.error
  return {
    generation: row.generation, preferences: structuredClone(row.preferences), enabled: mismatch === undefined && row.enabled,
    health: mismatch === undefined ? row.health : 'repair-required', tokenDigest: row.tokenDigest, environment: row.environment,
    ...(error === undefined ? {} : { error }),
  }
}

function checkTopic(input: ApnsTokenInput, config: ApnsConfig): void {
  if (input.bundleId !== config.bundleId) throw new Error('apns_bundle_mismatch')
  if (config.environment !== 'auto' && input.environment !== config.environment) throw new Error('apns_environment_mismatch')
}

function normalizedToken(input: string): string {
  if (typeof input !== 'string' || !/^[0-9A-Fa-f]{64,128}$/u.test(input)) throw new Error('apns_token_invalid')
  return input.toLowerCase()
}

function configMismatch(row: PushApnsRegistration, config: ApnsConfig | undefined): ApnsRepairReason | undefined {
  if (!config || row.bundleId !== config.bundleId) return 'apns_configuration_changed'
  if (config.environment !== 'auto' && row.environment !== config.environment) return 'apns_environment_mismatch'
  if (row.configFingerprint !== apnsConfigFingerprint(config)) return 'apns_configuration_changed'
}

/** One writer for the independently owned APNs v1 sidecar. */
export class ApnsRegistry {
  private state = empty()
  private usable = false
  private closed = false
  private epoch = 0
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly file: string) {}

  get isUsable(): boolean {
    return !this.closed && this.usable
  }

  /** Synchronously fail-closes reads, queued writes, and in-flight commits without erasing known-owner logout state. */
  latchUnavailable(): void {
    this.epoch += 1
    this.usable = false
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(unavailable())
    const result = this.queue.then(operation)
    this.queue = result.catch(() => undefined)
    return result
  }

  private committed(): ApnsSnapshot {
    if (!this.usable) throw unavailable()
    return this.state
  }

  private async commit(candidate: ApnsSnapshot, expectedEpoch = this.epoch, settlementCurrent?: () => boolean): Promise<void> {
    const state = parseSnapshot(candidate)
    validateCaps(state)
    const bytes = `${JSON.stringify(state)}\n`
    if (Buffer.byteLength(bytes) > MAX_STATE_BYTES) throw unavailable()
    const canPromote = () => !this.closed && this.epoch === expectedEpoch
    if (!canPromote()) {
      this.usable = false
      throw unavailable()
    }
    // A healthy config rotation retires attempts without latching the registry epoch.
    let staleSettlement = false
    const beforePromote = () => {
      if (settlementCurrent && settlementCurrent() !== true) staleSettlement = true
      return !staleSettlement && canPromote()
    }
    try { await writeApnsPrivateFile(this.file, bytes, MAX_STATE_BYTES, { beforePromote }) }
    catch {
      // Only our synchronous veto proves rename was never submitted. Never infer this from a later stale attempt.
      if (staleSettlement && canPromote()) return
      // A post-rename fsync failure is ambiguous. Do not publish either version until a reopen validates disk.
      this.epoch += 1
      this.usable = false
      throw unavailable()
    }
    this.state = JSON.parse(bytes) as ApnsSnapshot
    if (!canPromote()) {
      this.usable = false
      throw unavailable()
    }
  }

  initialize({ forceReload = false }: { forceReload?: boolean } = {}): Promise<void> {
    return this.serialize(async () => {
      if (this.usable && !forceReload) return
      // Synchronous readers must not see the old consent during or after a failed reload.
      this.usable = false
      const expectedEpoch = this.epoch
      try {
        const bytes = await readApnsPrivateFile(this.file, MAX_STATE_BYTES)
        if (this.closed || this.epoch !== expectedEpoch) throw unavailable()
        const loaded = bytes === undefined ? empty() : parseSnapshot(JSON.parse(bytes))
        validateCaps(loaded)
        if (!isMonotonicReload(this.state, loaded)) throw unavailable()
        const current = currentLedger(loaded)
        if (current.pending.length !== loaded.pending.length || current.receipts.length !== loaded.receipts.length
          || current.references.length !== loaded.references.length) await this.commit(current, expectedEpoch)
        else this.state = loaded
        if (this.closed || this.epoch !== expectedEpoch) throw unavailable()
        this.usable = true
      } catch {
        this.usable = false
        throw unavailable()
      }
    })
  }

  /** Reloads strictly from disk, clears registrations with a monotonic floor, and stays latched until paired writes succeed. */
  clearFromDisk(): Promise<number> {
    return this.serialize(async () => {
      this.usable = false
      const expectedEpoch = this.epoch
      let loaded: ApnsSnapshot
      try {
        const bytes = await readApnsPrivateFile(this.file, MAX_STATE_BYTES)
        if (this.closed || this.epoch !== expectedEpoch) throw unavailable()
        // Only destructive recovery may read legacy case aliases: discard every row, never choose a grant.
        loaded = bytes === undefined ? empty() : parseSnapshot(JSON.parse(bytes), storedId)
        validateCaps(loaded)
      } catch { throw unavailable() }
      const floor = Math.max(
        advanceFloor(loaded, loaded.registrations),
        advanceFloor(this.state, this.state.registrations),
      )
      await this.commit({ ...empty(), ownerGenerationFloor: floor }, expectedEpoch)
      return expectedEpoch
    })
  }

  finishRecovery(expectedEpoch: number): void {
    if (this.closed || this.epoch !== expectedEpoch) throw unavailable()
    this.usable = true
  }

  async close(): Promise<void> {
    this.closed = true
    await this.queue
    this.usable = false
    this.state = empty()
  }

  snapshot(): ApnsSnapshot {
    if (this.closed) throw unavailable()
    return structuredClone(this.committed())
  }

  transaction(update: (snapshot: ApnsSnapshot) => ApnsSnapshot): Promise<ApnsSnapshot> {
    return this.serialize(async () => {
      const state = this.committed()
      const next = parseSnapshot(update(structuredClone(state)))
      if (next.ownerGenerationFloor !== state.ownerGenerationFloor
        || JSON.stringify(next.ownerGenerations) !== JSON.stringify(state.ownerGenerations)
        || JSON.stringify(next.registrations) !== JSON.stringify(state.registrations)) throw conflict()
      const ledger = currentLedger(next)
      await this.commit({ ...ledger, receipts: newestPerScope(ledger.receipts, MAX_RECEIPTS_PER_SCOPE), references: newestPerScope(ledger.references, MAX_REFERENCES_PER_SCOPE) })
      return structuredClone(this.state)
    })
  }

  async config(owner: PushOwner, installationId: string, activeConfig: ApnsConfig | undefined): Promise<ApnsConfigView> {
    if (!this.usable || this.closed) return { available: false, configured: false, ownerGeneration: 0 }
    const id = recipientId({ ...owner, installationId })
    const row = this.state.registrations.find(row => recipientId(row) === id)
    return {
      available: true, configured: activeConfig !== undefined, ownerGeneration: ownerGeneration(this.state, owner),
      ...(row === undefined ? {} : { registration: view(row, configMismatch(row, activeConfig)) }),
    }
  }

  upsert(owner: PushOwner, input: ApnsEnrollment, config: ApnsConfig): Promise<ApnsEnrollmentResult> {
    return this.serialize(async () => {
      const state = this.committed()
      checkTopic(input, config)
      const key = { scopeId: owner.scopeId, deviceId: owner.deviceId, origin: owner.origin, installationId: canonicalInstallationId(input.installationId) }
      const matches = (row: PushRecipientKey) => recipientId(row) === recipientId(key)
      const previous = state.registrations.find(matches)
      const ownerEpoch = ownerGeneration(state, key)
      const deviceToken = normalizedToken(input.deviceToken)
      const row: PushApnsRegistration = {
        ...key, deviceToken, tokenDigest: digestToken(deviceToken), bundleId: input.bundleId, environment: input.environment,
        configFingerprint: apnsConfigFingerprint(config), locale: input.locale, preferences: input.preferences,
        generation: nextGeneration(Math.max(ownerEpoch, previous?.generation ?? 0)), enabled: true, health: 'ready',
      }
      await this.commit({ ...withoutLedger(boundedSnapshot(state, Date.now()), matches), registrations: [...state.registrations.filter(row => !matches(row)), row] })
      return { ownerGeneration: ownerEpoch, registration: view(this.state.registrations.find(matches)!) }
    })
  }

  refreshToken(owner: PushOwner, input: ApnsTokenInput, config: ApnsConfig): Promise<ApnsRegistrationView> {
    return this.serialize(async () => {
      const state = this.committed()
      const id = recipientId({ ...owner, installationId: input.installationId })
      const row = state.registrations.find(row => recipientId(row) === id)
      if (!row) throw new Error('apns_not_enrolled')
      if (!row.enabled || row.health !== 'ready' || configMismatch(row, config)) throw conflict()
      checkTopic(input, config)
      if (row.bundleId !== input.bundleId) throw new Error('apns_bundle_mismatch')
      if (row.environment !== input.environment) throw new Error('apns_environment_mismatch')
      const deviceToken = normalizedToken(input.deviceToken)
      if (row.deviceToken === deviceToken) return view(row)
      const changed = { ...row, deviceToken, tokenDigest: digestToken(deviceToken) }
      await this.commit({ ...boundedSnapshot(state, Date.now()), registrations: state.registrations.map(row => recipientId(row) === id ? changed : row) })
      return view(this.state.registrations.find(row => recipientId(row) === id)!)
    })
  }

  /**
   * Explicit logout withdraws this owner's consent. An owner that never enrolled has nothing to
   * withdraw, so no private file is created for it; unreadable state is only excused when no
   * row was last known for this owner and no consent file can exist at all.
   */
  logout(owner: PushOwner): Promise<void> {
    return this.serialize(async () => {
      const matches = (row: PushOwner) => ownerId(row) === ownerId(owner)
      const hasKnownRegistration = this.state.registrations.some(matches)
      if (!this.usable) {
        if (hasKnownRegistration || await apnsPrivateFilePresence(this.file) !== 'absent') throw unavailable()
        return
      }
      if (!hasKnownRegistration) return
      await this.withdraw(this.committed(), owner, matches)
    })
  }

  preferences(
    key: PushRecipientKey,
    value: PushPreferences,
    guard: PushMutationGuard,
    config: ApnsConfig | undefined,
  ): Promise<ApnsRegistrationView> {
    return this.serialize(async () => {
      const state = this.committed()
      const id = recipientId(key)
      const row = state.registrations.find(row => recipientId(row) === id)
      const ownerEpoch = ownerGeneration(state, key)
      if (!row || guard.ownerGeneration !== ownerEpoch || guard.registrationGeneration !== row.generation) throw conflict()
      // Never confirm a usable registration while the active configuration cannot send to it.
      if (configMismatch(row, config)) throw conflict()
      const changed = { ...row, generation: nextGeneration(Math.max(ownerEpoch, row.generation)), preferences: value }
      await this.commit(currentLedger({ ...state, registrations: state.registrations.map(row => recipientId(row) === id ? changed : row) }))
      return view(this.state.registrations.find(row => recipientId(row) === id)!)
    })
  }

  disable(key: PushRecipientKey, ifGeneration?: number, ifOwnerGeneration?: number): Promise<void> {
    return this.serialize(async () => {
      const state = this.committed()
      const matches = (row: PushRecipientKey) => recipientId(row) === recipientId(key)
      const row = state.registrations.find(matches)
      // Only Repair guards both generations. Stale enrollment cleanup remains a no-op
      // on a row mismatch; explicit Disable stays unconditional.
      if (ifOwnerGeneration !== undefined && (!row?.enabled || row.generation !== ifGeneration
        || ownerGeneration(state, key) !== ifOwnerGeneration)) throw conflict()
      if (ifGeneration !== undefined && row?.generation !== ifGeneration) return
      await this.withdraw(state, key, matches)
    })
  }

  disableOwner(owner: PushOwner): Promise<void> {
    return this.serialize(async () => this.withdraw(this.committed(), owner, row => ownerId(row) === ownerId(owner)))
  }

  private async withdraw(state: ApnsSnapshot, owner: PushOwner, matches: (key: PushRecipientKey) => boolean): Promise<void> {
    const prior = ownerGeneration(state, owner)
    const next = withOwnerGeneration(withoutLedger(boundedSnapshot(state, Date.now()), matches), owner, nextGeneration(prior))
    const registrations = state.registrations.map(row => matches(row) ? { ...row, enabled: false, generation: nextGeneration(Math.max(prior, row.generation)) } : row)
    await this.commit({ ...next, registrations })
  }

  settleRecipient(key: PushRecipientKey, expected: {
    generation: number; tokenDigest: string; configFingerprint: string; isConfigCurrent: () => boolean
  }, outcome: { kind: 'gone' } | { kind: 'repair-required'; reason: ApnsRepairReason }): Promise<void> {
    return this.serialize(async () => {
      const state = this.committed()
      const matches = (row: PushRecipientKey) => recipientId(row) === recipientId(key)
      const row = state.registrations.find(matches)
      if (!row?.enabled || row.health !== 'ready' || row.generation !== expected.generation
        || row.tokenDigest !== expected.tokenDigest || row.configFingerprint !== expected.configFingerprint
        || expected.isConfigCurrent() !== true) return
      const clean = withoutLedger(state, matches)
      const next = nextGeneration(Math.max(ownerGeneration(state, key), row.generation))
      let candidate: ApnsSnapshot
      if (outcome.kind === 'gone') {
        candidate = withOwnerGeneration({ ...clean, registrations: clean.registrations.filter(row => !matches(row)) }, key, next)
      } else {
        const repair: PushApnsRegistration = { ...row, enabled: false, health: 'repair-required', error: outcome.reason, generation: next }
        candidate = { ...clean, registrations: clean.registrations.map(row => matches(row) ? repair : row) }
      }
      await this.commit(candidate, this.epoch, expected.isConfigCurrent)
    })
  }

  invalidateDevices(scopeId: string, ids: readonly string[]): Promise<void> {
    return this.serialize(async () => {
      const state = this.committed()
      if (ids.length === 0) return
      const devices = new Set(ids)
      const matches = (row: PushOwner) => row.scopeId === scopeId && devices.has(row.deviceId)
      const removed = state.registrations.filter(matches)
      const next = withoutLedger(boundedSnapshot(state, Date.now()), matches)
      await this.commit({
        ...next, ownerGenerationFloor: advanceFloor(state, removed), ownerGenerations: state.ownerGenerations.filter(row => !matches(row)),
        registrations: state.registrations.filter(row => !matches(row)),
      })
    })
  }

  /** Caller clears first on first setup or a change of team/topic; this handles key or environment changes. */
  reconfigure(config: ApnsConfig, priorFingerprint?: string): Promise<void> {
    return this.serialize(async () => {
      const state = this.committed()
      const fingerprint = apnsConfigFingerprint(config)
      const newlyIncompatible = new Set<string>()
      const registrations = state.registrations.map((row): PushApnsRegistration => {
        if (priorFingerprint !== undefined && row.configFingerprint !== priorFingerprint) return row
        const reason = row.bundleId !== config.bundleId ? 'apns_configuration_changed'
          : config.environment !== 'auto' && row.environment !== config.environment ? 'apns_environment_mismatch' : undefined
        if (reason === undefined) return row.configFingerprint === fingerprint ? row : { ...row, configFingerprint: fingerprint }
        if (row.health === 'repair-required') return row
        newlyIncompatible.add(recipientId(row))
        return {
          ...row, enabled: false, health: 'repair-required', error: reason,
          generation: nextGeneration(Math.max(ownerGeneration(state, row), row.generation)),
        }
      })
      if (registrations.every((row, index) => row === state.registrations[index])) return
      const clean = withoutLedger(boundedSnapshot(state, Date.now()), key => newlyIncompatible.has(recipientId(key)))
      await this.commit({ ...clean, registrations })
    })
  }

  clear(): Promise<void> {
    return this.serialize(async () => {
      const state = this.committed()
      await this.commit({ ...empty(), ownerGenerationFloor: advanceFloor(state, state.registrations) })
    })
  }
}
