import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { deviceStoreGeneration } from './storage.js'
import type { DeviceSnapshot, DeviceStore, StoredDevice } from './storage.js'

/** Stable error categories converted to deliberately terse HTTP responses. */
export class AccessError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code)
    this.name = 'AccessError'
  }
}

/** Resource and lifetime controls for device authentication. */
export interface AccessControllerOptions {
  readonly pairingTtlMs: number
  readonly deviceTtlMs: number
  readonly sessionTtlMs: number
  readonly maxDevices: number
  readonly maxSessions: number
  readonly rateLimitWindowMs: number
  readonly maxPairingAttempts: number
  readonly maxRateLimitKeys: number
  /** Native identity stored with newly paired device credentials. */
  readonly pairingInstanceId?: string
  /** Native response identity for older credentials without a stored binding. */
  readonly legacyInstanceId?: string
  readonly now?: () => number
}

/** Values issued once after pairing; only digests survive the response. */
export interface PairingResult {
  readonly nativeInstanceId?: string
  readonly deviceId: string
  readonly deviceToken: string
  readonly deviceExpiresAt: number
  readonly sessionToken: string
  readonly csrfToken: string
  readonly sessionExpiresAt: number
}

/** Values issued after renewal with the persistent HttpOnly device Cookie. */
export interface RenewalResult {
  readonly nativeInstanceId?: string
  readonly deviceId: string
  readonly sessionToken: string
  readonly csrfToken: string
  readonly sessionExpiresAt: number
}

/** Authenticated Session identity retained only inside the gateway. */
export interface SessionAuthorization {
  readonly sessionKey: string
  readonly deviceId: string
  readonly expiresAt: number
}

/** Result of a persistent-device reachability check without opening a Session. */
export interface DeviceProbeResult {
  readonly nativeInstanceId?: string
  readonly deviceId: string
  readonly deviceExpiresAt: number
}

/** Why a short-lived Session ended; only device revocation is sent to clients. */
export type SessionEndReason = 'logout' | 'expired' | 'evicted' | 'revoked'

/** Minimal persistent-device metadata safe for notification authorization decisions. */
export interface PersistentDeviceAuthorization {
  readonly id: string
  readonly expiresAt: number
}

/** Short lifetime for the authorization metadata read shared by controllers using the same store. */
const AUTHORIZED_DEVICES_TTL_MS = 1_000

interface AuthorizedDevicesCache {
  /** Bumped on every durable device mutation so a load that raced one is never cached. */
  generation: number
  entry: {
    readonly loadedAt: number
    /** Store revision at load time; a built-in store's direct save invalidates the entry at once. */
    readonly storeGeneration: number
    readonly devices: readonly PersistentDeviceAuthorization[]
  } | undefined
  inFlight: {
    readonly generation: number
    readonly storeGeneration: number
    readonly task: Promise<readonly PersistentDeviceAuthorization[]>
  } | undefined
}

/**
 * Keyed by the authoritative store rather than by controller: two controllers
 * sharing one store share the cache and each mutation invalidates it for both,
 * preserving immediate revocation visibility.
 */
const authorizedDevicesCaches = new WeakMap<DeviceStore, AuthorizedDevicesCache>()

function authorizedDevicesCache(store: DeviceStore): AuthorizedDevicesCache {
  let cache = authorizedDevicesCaches.get(store)
  if (cache === undefined) {
    cache = { generation: 0, entry: undefined, inFlight: undefined }
    authorizedDevicesCaches.set(store, cache)
  }
  return cache
}

function invalidateAuthorizedDevices(store: DeviceStore): void {
  const cache = authorizedDevicesCaches.get(store)
  if (cache === undefined) return
  cache.generation += 1
  cache.entry = undefined
  cache.inFlight = undefined
}

/** Why a persistent-device removal is durably committed. */
export type DeviceRemovalReason = 'revoked' | 'reset'

/** Safe device metadata returned by the loopback administration API. */
export interface DeviceSummary {
  readonly id: string
  readonly label: string
  /** Platform and browser seen at pairing time, when the request said. */
  readonly client?: string
  readonly createdAt: number
  readonly expiresAt: number
  readonly lastSeenAt: number
  readonly revokedAt?: number
}

interface PairingWindow {
  readonly digest: Buffer
  readonly expiresAt: number
}

interface SessionRecord {
  readonly key: string
  readonly deviceId: string
  readonly csrfDigest: Buffer
  readonly createdAt: number
  /** Last request that proved this Session still in use; protects active tabs and streams. */
  readonly lastUsedAt: number
  readonly expiresAt: number
}

interface LimitBucket {
  count: number
  resetAt: number
}

/** Fixed-window limiter whose attacker-controlled key table is itself bounded. */
export class BoundedRateLimiter {
  private readonly buckets = new Map<string, LimitBucket>()

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maximumKeys: number,
  ) {}

  /** Consume one attempt; unknown keys fail closed when the bounded table is full. */
  take(key: string, now: number): boolean {
    for (const [candidate, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(candidate)
    }
    const current = this.buckets.get(key)
    if (current === undefined) {
      if (this.buckets.size >= this.maximumKeys) return false
      this.buckets.set(key, { count: 1, resetAt: now + this.windowMs })
      return true
    }
    if (current.count >= this.limit) return false
    current.count += 1
    return true
  }

  /** Discard entries that no longer identify an eligible key in a trusted, finite key set. */
  retainKeys(eligible: ReadonlySet<string>): void {
    for (const key of this.buckets.keys()) {
      if (!eligible.has(key)) this.buckets.delete(key)
    }
  }

  /** Current table size, exposed for bounded-state assertions. */
  get size(): number {
    return this.buckets.size
  }
}

function opaqueToken(): string {
  return randomBytes(32).toString('base64url')
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

function digestHex(value: string): string {
  return digest(value).toString('hex')
}

function matchesDigest(value: string, expected: Buffer): boolean {
  return timingSafeEqual(digest(value), expected)
}

/**
 * The name a device is stored and listed under.
 *
 * A phone's pairing screen asks only for the pairing code, so this is reached with no
 * name almost every time. The id prefix is what makes two such devices distinguishable;
 * without it every row read "Mobile device" and revoking one meant guessing.
 */
function normalizeLabel(value: string | undefined, id: string, client: string | undefined): string {
  // The phone's pairing screen asks for the pairing code and nothing else, so a name is
  // almost never supplied. Its user-agent still says what the device is, which is what a
  // person can actually recognise; the id prefix is the last resort.
  // The row already shows the short id, so repeating it in the name would read as two
  // different identifiers for one device.
  const fallback = client ?? 'Mobile device'
  const requested = value === undefined ? '' : value.normalize('NFC').trim()
  const label = (requested === '' ? fallback : requested).normalize('NFC').trim()
  if (label.length < 1 || label.length > 64 || /[\u0000-\u001f\u007f]/u.test(label)) {
    throw new AccessError(400, 'invalid_request')
  }
  return label
}

function publicDevice(device: StoredDevice): DeviceSummary {
  return Object.freeze({
    id: device.id,
    label: device.label,
    ...(device.client === undefined ? {} : { client: device.client }),
    createdAt: device.createdAt,
    expiresAt: device.expiresAt,
    lastSeenAt: device.lastSeenAt,
    ...(device.revokedAt === undefined ? {} : { revokedAt: device.revokedAt }),
  })
}

/** Pairing, persistent-device, short-Session, revocation, and CSRF state machine. */
export class AccessController {
  private readonly now: () => number
  private readonly pairLimiter: BoundedRateLimiter
  private devices: StoredDevice[] = []
  private pairingWindow: PairingWindow | undefined
  private pairPending = false
  private readonly sessions = new Map<string, SessionRecord>()
  private readonly sessionEndedListeners = new Set<(authorization: SessionAuthorization, reason: SessionEndReason) => void>()
  private readonly devicesRemovedListeners = new Set<(ids: readonly string[], reason: DeviceRemovalReason) => void>()
  private mutation: Promise<void> = Promise.resolve()
  private initialized = false
  private closing = false
  private closeTask: Promise<void> | undefined

  constructor(private readonly store: DeviceStore, private readonly options: AccessControllerOptions) {
    this.now = options.now ?? Date.now
    this.pairLimiter = new BoundedRateLimiter(
      options.maxPairingAttempts,
      options.rateLimitWindowMs,
      options.maxRateLimitKeys,
    )
  }

  /** Load and validate digest-only durable state before accepting traffic. */
  async initialize(): Promise<void> {
    if (this.initialized || this.closing) throw new Error('access controller cannot be initialized again')
    invalidateAuthorizedDevices(this.store)
    const snapshot = await this.store.load()
    // Older releases retained revoked identities. Remove those tombstones on upgrade.
    const devices = snapshot.devices.filter(device => device.revokedAt === undefined)
    if (devices.length > this.options.maxDevices) throw new Error('device state exceeds configured maxDevices')
    if (devices.length !== snapshot.devices.length) {
      await this.store.save(this.snapshot(devices))
      invalidateAuthorizedDevices(this.store)
    }
    this.devices = devices
    this.initialized = true
  }

  private requireInitialized(): void {
    if (!this.initialized || this.closing) throw new Error('access controller is not available')
  }

  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const prior = this.mutation
    let release!: () => void
    this.mutation = new Promise<void>(resolve => { release = resolve })
    await prior
    try {
      return await operation()
    } finally {
      release()
    }
  }

  private snapshot(devices: readonly StoredDevice[]): DeviceSnapshot {
    return Object.freeze({ version: 2, devices: Object.freeze([...devices]) })
  }

  private nativeIdentity(device: StoredDevice): Pick<DeviceProbeResult, 'nativeInstanceId'> {
    const nativeInstanceId = device.nativeInstanceId ?? this.options.legacyInstanceId ?? this.options.pairingInstanceId
    return nativeInstanceId === undefined ? {} : { nativeInstanceId }
  }

  private emitSessionEnded(session: SessionRecord, reason: SessionEndReason): void {
    const authorization = Object.freeze({
      sessionKey: session.key,
      deviceId: session.deviceId,
      expiresAt: session.expiresAt,
    })
    for (const listener of this.sessionEndedListeners) listener(authorization, reason)
  }

  private emitDevicesRemoved(ids: readonly string[], reason: DeviceRemovalReason): void {
    const notificationIds = Object.freeze([...ids])
    for (const listener of [...this.devicesRemovedListeners]) {
      try {
        const result: unknown = listener(notificationIds, reason)
        void Promise.resolve(result).catch(() => undefined)
      } catch (_error) {
        // Removal is already durable; observers must not affect authorization or each other.
      }
    }
  }

  private removeSession(key: string, reason: SessionEndReason): void {
    const session = this.sessions.get(key)
    if (session === undefined) return
    this.sessions.delete(key)
    this.emitSessionEnded(session, reason)
  }

  private pruneSessions(now: number): void {
    for (const [key, session] of this.sessions) {
      if (session.expiresAt <= now) this.removeSession(key, 'expired')
    }
  }

  private createSession(device: StoredDevice, now: number): RenewalResult {
    this.pruneSessions(now)
    if (this.sessions.size >= this.options.maxSessions) {
      const sessions = [...this.sessions.values()]
      const counts = new Map<string, number>()
      for (const session of sessions) counts.set(session.deviceId, (counts.get(session.deviceId) ?? 0) + 1)
      const fairShare = Math.max(1, Math.ceil(this.options.maxSessions / Math.max(1, counts.size)))
      const ownCount = counts.get(device.id) ?? 0
      let candidates = sessions
      if (ownCount >= fairShare) {
        // A device at or above its fair share rotates its own least-recently-used
        // Session instead of taking a slot from a smaller device.
        candidates = sessions.filter(session => session.deviceId === device.id)
      } else {
        // An under-share device takes from the largest holders, comparing all
        // tied holders by recent use instead of letting map order pick one.
        let largestOther = ownCount
        for (const [deviceId, count] of counts) {
          if (deviceId !== device.id && count > largestOther) largestOther = count
        }
        if (largestOther > ownCount) {
          candidates = sessions.filter(session => session.deviceId !== device.id
            && counts.get(session.deviceId) === largestOther)
        }
      }
      const oldest = candidates.sort((left, right) =>
        left.lastUsedAt - right.lastUsedAt || left.createdAt - right.createdAt)[0]
      if (oldest !== undefined) this.removeSession(oldest.key, 'evicted')
    }
    const sessionToken = opaqueToken()
    const csrfToken = opaqueToken()
    const key = digestHex(sessionToken)
    const record: SessionRecord = Object.freeze({
      key,
      deviceId: device.id,
      csrfDigest: digest(csrfToken),
      createdAt: now,
      lastUsedAt: now,
      expiresAt: Math.min(now + this.options.sessionTtlMs, device.expiresAt),
    })
    this.sessions.set(key, record)
    return Object.freeze({
      ...this.nativeIdentity(device),
      deviceId: device.id,
      sessionToken,
      csrfToken,
      sessionExpiresAt: record.expiresAt,
    })
  }

  /** Open one short pairing window and return its one-time secret to a loopback caller only. */
  async openPairing(requestedTtlMs?: number): Promise<{ token: string; expiresAt: number }> {
    this.requireInitialized()
    return this.exclusive(async () => {
      const ttl = requestedTtlMs ?? this.options.pairingTtlMs
      if (!Number.isSafeInteger(ttl) || ttl < 10_000 || ttl > this.options.pairingTtlMs) {
        throw new AccessError(400, 'invalid_request')
      }
      const token = opaqueToken()
      const expiresAt = this.now() + ttl
      this.pairingWindow = Object.freeze({ digest: digest(token), expiresAt })
      return Object.freeze({ token, expiresAt })
    })
  }

  /** Limit invalid guesses by peer without letting them consume a valid one-time secret's admission. */
  private rejectPairingAttempt(sourceKey: string, now: number): never {
    if (!this.pairLimiter.take(sourceKey, now)) throw new AccessError(429, 'rate_limited')
    throw new AccessError(401, 'authentication_failed')
  }

  /** Consume the pairing window exactly once and persist only the device-token digest. */
  async pair(sourceKey: string, token: string, label?: string, client?: string): Promise<PairingResult> {
    this.requireInitialized()
    const initialNow = this.now()
    const initialWindow = this.pairingWindow
    // Reject unknown guesses before the serialized mutation queue. A candidate
    // is checked again inside it because another pairing or opening can replace
    // the one-time window while this request waits.
    if (token.length > 512 || initialWindow === undefined || initialWindow.expiresAt <= initialNow
      || !matchesDigest(token, initialWindow.digest)) {
      this.rejectPairingAttempt(sourceKey, initialNow)
    }
    if (this.pairPending) throw new AccessError(429, 'rate_limited')
    this.pairPending = true
    try {
      return await this.exclusive(async () => {
        const now = this.now()
        const window = this.pairingWindow
        if (window === undefined || window.expiresAt <= now || !matchesDigest(token, window.digest)) {
          if (window !== undefined && window.expiresAt <= now) this.pairingWindow = undefined
          this.rejectPairingAttempt(sourceKey, now)
        }
        this.pairingWindow = undefined
        const active = this.devices.filter(device => device.revokedAt === undefined && device.expiresAt > now)
        if (active.length >= this.options.maxDevices) throw new AccessError(409, 'device_limit')

        const deviceToken = opaqueToken()
        const deviceId = randomBytes(16).toString('hex')
        const device: StoredDevice = Object.freeze({
          id: deviceId,
          label: normalizeLabel(label, deviceId, client),
          ...(client === undefined ? {} : { client }),
          tokenDigest: digestHex(deviceToken),
          createdAt: now,
          expiresAt: now + this.options.deviceTtlMs,
          lastSeenAt: now,
          ...(this.options.pairingInstanceId === undefined ? {} : { nativeInstanceId: this.options.pairingInstanceId }),
        })
        const retained = this.devices.filter(candidate => candidate.revokedAt === undefined && candidate.expiresAt > now)
        const next = [...retained, device]
        await this.store.save(this.snapshot(next))
        invalidateAuthorizedDevices(this.store)
        this.devices = next
        const session = this.createSession(device, now)
        return Object.freeze({
          ...session,
          deviceToken,
          deviceExpiresAt: device.expiresAt,
        })
      })
    } finally {
      this.pairPending = false
    }
  }

  private async recordLastSeen(device: StoredDevice, now: number): Promise<void> {
    // Correcting the host clock can put "now" before pairing. Only the observation
    // moves monotonically. Device and Session expiry still use the actual clock.
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('device state lastSeenAt must be a non-negative integer')
    const next = [...this.devices]
    next[this.devices.indexOf(device)] = Object.freeze({ ...device, lastSeenAt: Math.max(device.lastSeenAt, now) })
    await this.store.save(this.snapshot(next))
    this.devices = next
  }

  /** Exchange a valid persistent device credential for a new short Session. */
  async renew(deviceToken: string): Promise<RenewalResult> {
    this.requireInitialized()
    return this.exclusive(async () => {
      const now = this.now()
      const device = this.requireDevice(deviceToken, now)
      await this.recordLastSeen(device, now)
      return this.createSession(device, now)
    })
  }

  /** Validate a persistent device credential without consuming a Session slot. */
  async probe(deviceToken: string): Promise<DeviceProbeResult> {
    this.requireInitialized()
    return this.exclusive(async () => {
      const now = this.now()
      const device = this.requireDevice(deviceToken, now)
      await this.recordLastSeen(device, now)
      return Object.freeze({ ...this.nativeIdentity(device), deviceId: device.id, deviceExpiresAt: device.expiresAt })
    })
  }

  /** Validate a device credential without writing state or opening a Session. */
  authorizeDevice(deviceToken: string): DeviceProbeResult {
    this.requireInitialized()
    const device = this.requireDevice(deviceToken, this.now())
    return Object.freeze({ ...this.nativeIdentity(device), deviceId: device.id, deviceExpiresAt: device.expiresAt })
  }

  private requireDevice(deviceToken: string, now: number): StoredDevice {
    if (deviceToken.length > 512) throw new AccessError(401, 'authentication_failed')
    const tokenDigest = digest(deviceToken)
    const device = this.devices.find(candidate => timingSafeEqual(Buffer.from(candidate.tokenDigest, 'hex'), tokenDigest))
    if (device === undefined) throw new AccessError(401, 'authentication_failed')
    if (device.revokedAt !== undefined) throw new AccessError(401, 'device_revoked')
    if (device.expiresAt <= now) throw new AccessError(401, 'device_expired')
    return device
  }

  /** Resolve a short Session Cookie without revealing whether device or Session failed. */
  authorizeSession(sessionToken: string): SessionAuthorization {
    this.requireInitialized()
    if (sessionToken.length > 512) throw new AccessError(401, 'authentication_failed')
    const now = this.now()
    this.pruneSessions(now)
    const key = digestHex(sessionToken)
    const session = this.sessions.get(key)
    const device = session === undefined ? undefined : this.devices.find(candidate => candidate.id === session.deviceId)
    if (session === undefined || device === undefined || device.revokedAt !== undefined || device.expiresAt <= now) {
      if (session !== undefined) this.removeSession(session.key, 'expired')
      throw new AccessError(401, 'authentication_failed')
    }
    if (session.lastUsedAt < now) {
      this.sessions.set(key, Object.freeze({ ...session, lastUsedAt: now }))
    }
    return Object.freeze({ sessionKey: key, deviceId: session.deviceId, expiresAt: session.expiresAt })
  }

  /** Require the Session-bound anti-CSRF value for an authenticated mutation. */
  assertCsrf(authorization: SessionAuthorization, csrfToken: string | undefined): void {
    const session = this.sessions.get(authorization.sessionKey)
    if (session === undefined || csrfToken === undefined || csrfToken.length > 512
      || !matchesDigest(csrfToken, session.csrfDigest)) {
      throw new AccessError(403, 'forbidden')
    }
  }

  /** Mark a long-lived authenticated stream as still using its Session. */
  touchSession(authorization: SessionAuthorization): void {
    const session = this.sessions.get(authorization.sessionKey)
    if (session === undefined) return
    const now = this.now()
    if (session.lastUsedAt < now) this.sessions.set(session.key, Object.freeze({ ...session, lastUsedAt: now }))
  }

  /** End one short Session and notify the gateway to abort its attached work. */
  logout(authorization: SessionAuthorization): void {
    this.removeSession(authorization.sessionKey, 'logout')
  }

  /** Durably delete the device, then end every Session owned by that device. */
  async revokeDevice(deviceId: string): Promise<boolean> {
    this.requireInitialized()
    return this.exclusive(async () => {
      const next = this.devices.filter(device => device.id !== deviceId)
      if (next.length === this.devices.length) return false
      await this.store.save(this.snapshot(next))
      invalidateAuthorizedDevices(this.store)
      this.devices = next
      try {
        for (const [key, session] of this.sessions) {
          if (session.deviceId === deviceId) this.removeSession(key, 'revoked')
        }
      } finally {
        this.emitDevicesRemoved([deviceId], 'revoked')
      }
      return true
    })
  }

  /** Remove every persistent credential and terminate every active Session. */
  async resetDevices(): Promise<void> {
    this.requireInitialized()
    await this.exclusive(async () => {
      const removedIds = this.devices.map(device => device.id)
      await this.store.save(this.snapshot([]))
      invalidateAuthorizedDevices(this.store)
      this.devices = []
      this.pairingWindow = undefined
      try {
        for (const key of [...this.sessions.keys()]) this.removeSession(key, 'revoked')
      } finally {
        this.emitDevicesRemoved(removedIds, 'reset')
      }
    })
  }

  /**
   * Read fresh persistent-device authorization metadata without changing credentials,
   * last-seen state, Session state, or the backing store. Reads are shared per store
   * for at most one second; pairing, revocation and reset invalidate the entry at once,
   * and expiry is always evaluated against the current clock.
   */
  async authorizedDevices(): Promise<readonly PersistentDeviceAuthorization[]> {
    this.requireInitialized()
    const cache = authorizedDevicesCache(this.store)
    const now = this.now()
    const storeGeneration = deviceStoreGeneration(this.store)
    const cached = cache.entry
    if (cached !== undefined && cached.storeGeneration === storeGeneration
      && now >= cached.loadedAt && now - cached.loadedAt < AUTHORIZED_DEVICES_TTL_MS) {
      return this.authorizedDevicesAt(cached.devices, now)
    }
    const generation = cache.generation
    let inFlight = cache.inFlight
    if (inFlight === undefined || inFlight.generation !== generation || inFlight.storeGeneration !== storeGeneration) {
      let settled = false
      let current: NonNullable<AuthorizedDevicesCache['inFlight']> | undefined
      const task = (async (): Promise<readonly PersistentDeviceAuthorization[]> => {
        try {
          const snapshot = await this.store.load()
          const devices = Object.freeze(snapshot.devices
            .filter(device => device.revokedAt === undefined)
            .map(device => Object.freeze({ id: device.id, expiresAt: device.expiresAt })))
          if (cache.generation === generation && deviceStoreGeneration(this.store) === storeGeneration) {
            cache.entry = { loadedAt: this.now(), storeGeneration, devices }
          }
          return devices
        } finally {
          settled = true
          if (current !== undefined && cache.inFlight === current) cache.inFlight = undefined
        }
      })()
      current = { generation, storeGeneration, task }
      inFlight = current
      if (!settled) cache.inFlight = current
    }
    const devices = await inFlight.task
    this.requireInitialized()
    return this.authorizedDevicesAt(devices, this.now())
  }

  private authorizedDevicesAt(
    devices: readonly PersistentDeviceAuthorization[],
    now: number,
  ): readonly PersistentDeviceAuthorization[] {
    return Object.freeze(devices.filter(device => device.expiresAt > now))
  }

  /** Safe metadata for the loopback administration surface. */
  listDevices(): readonly DeviceSummary[] {
    this.requireInitialized()
    return Object.freeze(this.devices.map(publicDevice))
  }

  /** Pairing status without exposing the one-time secret. */
  pairingStatus(): { open: boolean; expiresAt?: number } {
    this.requireInitialized()
    const window = this.pairingWindow
    if (window === undefined || window.expiresAt <= this.now()) {
      this.pairingWindow = undefined
      return Object.freeze({ open: false })
    }
    return Object.freeze({ open: true, expiresAt: window.expiresAt })
  }

  /** Subscribe gateway resources to Session logout, expiry, eviction, and device revocation. */
  onSessionEnded(listener: (authorization: SessionAuthorization, reason: SessionEndReason) => void): () => void {
    this.sessionEndedListeners.add(listener)
    return () => { this.sessionEndedListeners.delete(listener) }
  }

  /** Subscribe to durably committed removal of persistent-device authorization. */
  onDevicesRemoved(listener: (ids: readonly string[], reason: DeviceRemovalReason) => void): () => void {
    if (this.closing) throw new Error('access controller is not available')
    this.devicesRemovedListeners.add(listener)
    return () => { this.devicesRemovedListeners.delete(listener) }
  }

  /** Stop new operations, drain durable mutations, then clear volatile credentials. */
  close(): Promise<void> {
    if (this.closeTask !== undefined) return this.closeTask
    this.closing = true
    this.closeTask = this.finishClose()
    return this.closeTask
  }

  private async finishClose(): Promise<void> {
    await this.mutation
    this.pairingWindow = undefined
    try {
      for (const key of [...this.sessions.keys()]) this.removeSession(key, 'expired')
    } finally {
      this.sessionEndedListeners.clear()
      this.devicesRemovedListeners.clear()
      this.initialized = false
    }
  }

  /** Bounded volatile-state metrics for tests and local status. */
  metrics(): { sessions: number; rateLimitKeys: number } {
    return Object.freeze({ sessions: this.sessions.size, rateLimitKeys: this.pairLimiter.size })
  }
}
