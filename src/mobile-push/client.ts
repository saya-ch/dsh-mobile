import type { PushConfig, PushEnrollment, PushEnrollmentResult, PushLocale, PushPreferences, PushSubscriptionData } from './contracts.js'
import { isPushInstallationId } from './installation-id.js'
import { createMobilePushWorkerAdapter } from './service-worker.js'

export type MobilePushState = 'unsupported' | 'unconfigured' | 'install' | 'denied' | 'prepare' | 'preparing' | 'ready' | 'repair' | 'pending' | 'failed' | 'enabled' | 'suspended' | 'disabled'
export interface MobilePushSnapshot {
  readonly state: MobilePushState; readonly error?: string; readonly preferences?: PushPreferences; readonly testInFlight?: boolean
  readonly channel?: 'page' | 'worker' | 'apns'; readonly canDisable?: boolean
  readonly permission?: NotificationPermission
  /** Set solely while a category preference write is pending, so its switches stay mounted. */
  readonly preferencesPending?: boolean
}
export interface MobilePushController {
  start(): void
  stop(): void
  refresh(): void
  refreshFromGesture?(): void
  prepare(): Promise<void>
  enableFromGesture(): Promise<void>
  disable(): Promise<void>
  updatePreferences(value: PushPreferences): Promise<void>
  sendTest(): Promise<void>
  getSnapshot(): MobilePushSnapshot
  subscribe(listener: () => void): () => void
}
export interface MobilePushApiAdapter {
  /** Read config for this generated id; host auth must verify any returned canonical id is same-owner. The id is never authorization. */
  getConfig(installationId: string): Promise<PushConfig>
  enroll(value: PushEnrollment): Promise<PushEnrollmentResult>
  disable(value: { readonly installationId: string; readonly ifGeneration?: number }): Promise<void>
  updatePreferences(value: { readonly installationId: string; readonly ownerGeneration: number; readonly registrationGeneration: number; readonly preferences: PushPreferences }): Promise<void>
  sendTest(value: { readonly installationId: string; readonly ownerGeneration: number; readonly registrationGeneration: number }): Promise<void>
}
export interface BrowserPushSubscription {
  readonly endpoint: string
  readonly options: { readonly applicationServerKey?: ArrayBuffer | ArrayBufferView | null }
  toJSON(): PushSubscriptionJSON
  unsubscribe(): Promise<boolean>
}
export interface BrowserPushManager {
  getSubscription(): Promise<BrowserPushSubscription | null>
  subscribe(options: { readonly userVisibleOnly: true; readonly applicationServerKey: Uint8Array<ArrayBuffer> }): Promise<BrowserPushSubscription>
}
export interface MobilePushWorkerAdapter {
  lookup(): Promise<BrowserPushManager | undefined>
  prepare(signal: AbortSignal): Promise<BrowserPushManager>
}
export interface MobilePushEnvironment {
  readonly secureContext: boolean
  readonly isTopLevel: boolean
  readonly standalone: boolean
  readonly permission: NotificationPermission | 'unsupported'
  readonly pushManager?: BrowserPushManager | undefined
  readonly worker?: MobilePushWorkerAdapter | undefined
  readonly storage?: Pick<Storage, 'getItem' | 'setItem'> | undefined
  readonly origin: string
  readonly randomUUID?: () => string
  readonly locale?: PushLocale
  readonly isVisible?: () => boolean
}
const ID_KEY = 'dsh-mobile-push-installation'
export const DEFAULT_PUSH_PREFERENCES: PushPreferences = Object.freeze({ question: true, plan: true, approval: true, response: true, goal: true, failure: true })
function decodeKey(encoded: string): Uint8Array<ArrayBuffer> {
  const normalized = encoded.replace(/-/gu, '+').replace(/_/gu, '/')
  const raw = atob(normalized + '='.repeat((4 - normalized.length % 4) % 4))
  return Uint8Array.from(raw, char => char.charCodeAt(0))
}
function errorCode(error: unknown): unknown {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined
}
function safeError(error: unknown): string {
  const code = errorCode(error)
  // A timeout left the Host's answer unknown rather than absent, so the row must invite a re-read
  // instead of reporting a plain transport failure.
  return code === 'stale_generation' ? 'push.error.stale'
    : code === 'request_timeout' ? 'push.error.timeout' : 'push.error.generic'
}
function sameKey(subscription: BrowserPushSubscription, key: Uint8Array): boolean {
  const raw = subscription.options.applicationServerKey
  if (!raw) return false
  const bytes = new Uint8Array(raw instanceof ArrayBuffer ? raw : raw.buffer, raw instanceof ArrayBuffer ? 0 : raw.byteOffset, raw instanceof ArrayBuffer ? raw.byteLength : raw.byteLength)
  return bytes.length === key.length && bytes.every((value, index) => value === key[index])
}

export function installationIdentity(environment: MobilePushEnvironment, storageKey = ID_KEY) {
  let memoryId = ''
  const remember = (id: string): string => {
    memoryId = id
    try { environment.storage?.setItem(storageKey, id) } catch { /* Canonical identity remains in memory. */ }
    return id
  }
  return {
    get(): string {
      if (memoryId) return memoryId
      try {
        const saved = environment.storage?.getItem(storageKey)
        if (isPushInstallationId(saved)) return memoryId = saved
      } catch { /* Private browsing may deny reads. */ }
      const fresh = environment.randomUUID?.() ?? globalThis.crypto?.randomUUID?.()
      if (!isPushInstallationId(fresh)) throw new Error('uuid unavailable')
      return remember(fresh)
    },
    remember,
  }
}

function subscriptionData(subscription: BrowserPushSubscription): PushSubscriptionData {
  const { endpoint, keys } = subscription.toJSON()
  if (!endpoint || !keys?.p256dh || !keys.auth) throw new Error('push_subscription_invalid')
  return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } }
}

async function fingerprint(subscription: BrowserPushSubscription): Promise<string | undefined> {
  try {
    const { endpoint, keys: { p256dh, auth } } = subscriptionData(subscription)
    const data = new TextEncoder().encode(JSON.stringify([new URL(endpoint).href, p256dh, auth]))
    const hash = await globalThis.crypto.subtle.digest('SHA-256', data)
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
  } catch { return undefined }
}

/** Worker subscriptions are browser-wide, not resources owned by a settings view or tab. */
function createWorkerPushController(api: MobilePushApiAdapter, environment: MobilePushEnvironment, worker: MobilePushWorkerAdapter): MobilePushController {
  const identity = installationIdentity(environment)
  const listeners = new Set<() => void>()
  let snapshot: MobilePushSnapshot = Object.freeze({ state: 'unsupported', channel: 'worker' })
  let config: PushConfig | undefined
  let prepared: { manager: BrowserPushManager; key: Uint8Array<ArrayBuffer>; subscription: BrowserPushSubscription | null } | undefined
  let active = false
  let revision = 0
  let busy = false
  let preparing: AbortController | undefined
  let test: object | undefined
  let rejectedEndpoint: string | undefined
  // A retired subscription this controller failed to remove; it is shown as terminal for this page's lifetime.
  let unremovableEndpoint: string | undefined

  const current = (token: number): boolean => active && revision === token
  const canDisable = (): boolean => config !== undefined && config.status !== 'disabled'
  const publish = (state: MobilePushState, error?: string, preferences = config?.preferences, preferencesPending = false): void => {
    snapshot = Object.freeze({ state, channel: 'worker', canDisable: canDisable(), testInFlight: test !== undefined,
      ...(error === undefined ? {} : { error }), ...(preferences === undefined ? {} : { preferences }),
      ...(preferencesPending ? { preferencesPending } : {}) })
    for (const listener of listeners) listener()
  }

  const readPermission = () => environment.permission

  async function reconcile(token: number, options: { manager?: BrowserPushManager; disabled?: boolean; error?: string | undefined; reportErrorWhenMatched?: boolean } = {}) {
    try {
      const requested = identity.get()
      const read = await api.getConfig(requested)
      if (!current(token)) return
      const installationId = isPushInstallationId(read.installationId) ? identity.remember(read.installationId) : requested
      config = { ...read, installationId }
      prepared = undefined
      if (readPermission() === 'denied') { publish('denied'); return }
      if (readPermission() === 'unsupported' || !read.available || !read.publicKey) { publish('unsupported'); return }

      const manager = options.manager ?? await worker.lookup()
      if (!current(token)) return
      if (readPermission() === 'denied') { publish('denied'); return }
      if (!manager) { publish('prepare', options.error); return }
      const key = decodeKey(read.publicKey)
      const subscription = await manager.getSubscription()
      if (!current(token)) return
      const conflict = subscription !== null && !sameKey(subscription, key)
      // Computed whenever the Host returned either fingerprint list: the retired check below, and the live match after it.
      const localFingerprint = !conflict && subscription && (read.subscriptionFingerprint !== undefined || read.retiredSubscriptionFingerprints !== undefined)
        ? await fingerprint(subscription) : undefined
      if (!current(token)) return
      const permission = readPermission()
      if (permission === 'denied') { publish('denied'); return }
      if (permission === 'unsupported') { publish('unsupported'); return }
      if (conflict) { publish('repair', 'push.error.subscriptionConflict'); return }
      // The provider retired this subscription (404/410), the Host remembers it and Chrome still holds
      // it: offer the two-step Repair, or the terminal state once this controller found it could not be
      // removed. This outranks the Enabled/Suspended match below, because the Host writes the record
      // before removing the row: a removal that failed to commit leaves both, and FCM has already killed
      // the subscription. Once the row is gone the Host holds no consent for it and there is nothing to
      // Disable; while a row whose removal failed still stands, Disable only stops the Host's sends.
      const listed = localFingerprint !== undefined && read.retiredSubscriptionFingerprints?.includes(localFingerprint) === true
      if (listed) {
        prepared = { manager, key, subscription }
        publish('repair', unremovableEndpoint === subscription?.endpoint ? 'push.error.subscriptionStuck' : 'push.error.subscriptionRetired')
        return
      }
      const rejected = rejectedEndpoint !== undefined && subscription?.endpoint === rejectedEndpoint
      if (!rejected) rejectedEndpoint = undefined
      if (canDisable() && permission === 'granted' && localFingerprint && localFingerprint === read.subscriptionFingerprint
        && (read.status === 'enabled' || read.status === 'suspended')) {
        publish(read.status, options.reportErrorWhenMatched ? options.error : undefined)
        return
      }
      if (rejected || options.error === 'push.error.unsupportedProvider') { publish('repair', 'push.error.unsupportedProvider'); return }
      // An explicit retired refusal this branch did not consume means Chrome no longer holds the listed
      // subscription (another tab's Repair removed it) or holds a different one. Nothing is left to
      // remove, so it is dropped: the fresh state is published (ready and Enable), never the generic
      // error and never a hint.
      if (options.error === 'push.error.subscriptionRetired') options.error = undefined
      prepared = { manager, key, subscription }
      // The split read from the Host itself: the surviving row's own fingerprint is listed as retired,
      // so FCM has killed the subscription that row describes and there is nothing left to repair. This
      // is stable across every reconciliation — focus, visibility and reconnect refreshes carry no
      // one-shot hint — so the advertised next action stays the ordinary Enable on a fresh click, with
      // Disable still offered for the surviving row. The removed hint passes through right after the
      // tap; a later refresh shows the plain ready description. Once the row is gone or replaced the
      // condition is false, and every other mismatch keeps the generic Repair.
      if (read.subscriptionFingerprint !== undefined && read.retiredSubscriptionFingerprints?.includes(read.subscriptionFingerprint) === true) publish('ready', options.error)
      else if (canDisable()) publish('repair', options.error)
      else publish(options.disabled ? 'disabled' : 'ready', options.error)
    } catch (error) {
      if (!current(token)) return
      prepared = undefined
      publish('failed', errorCode(error) === 'push_worker_conflict' ? 'push.error.workerConflict' : 'push.error.generic')
    }
  }
  const refresh = (): void => { if (active && !busy && !test) void reconcile(++revision) }
  const begin = (state: 'pending' | 'preparing', preferences?: PushPreferences): number => {
    const token = ++revision
    busy = true
    publish(state, undefined, preferences, preferences !== undefined)
    return token
  }
  const finish = (token: number): void => { if (current(token)) busy = false }

  /**
   * Two-step Repair for a subscription the provider retired: this tap only removes the rejected
   * subscription, after a fresh read; the next Enable click is the ordinary fresh-click subscribe.
   * Reached only from the Repair button, and the worker channel's only call to unsubscribe().
   */
  const repairRetired = async (manager: BrowserPushManager, installationId: string): Promise<void> => {
    const token = begin('pending')
    try {
      const read = await api.getConfig(installationId)
      if (!current(token)) return
      const subscription = await manager.getSubscription()
      if (!current(token)) return
      // Remove only what the fresh read still lists: another tab may have repaired, or Chrome may hold a new subscription.
      const local = subscription ? await fingerprint(subscription) : undefined
      const listed = local !== undefined && read.retiredSubscriptionFingerprints?.includes(local) === true
      if (!current(token)) return
      if (!subscription || !listed) { await reconcile(token); return }
      try { await subscription.unsubscribe() } catch { /* The re-read decides; a rejection is not proof of removal. */ }
      if (!current(token)) return
      const remaining = await manager.getSubscription()
      if (!current(token)) return
      if (remaining?.endpoint === subscription.endpoint) unremovableEndpoint = remaining.endpoint
      else { await reconcile(token, { error: 'push.repair.subscriptionRemoved' }); return }
      await reconcile(token)
    } catch (error) {
      if (current(token)) await reconcile(token, { error: safeError(error), reportErrorWhenMatched: true })
    } finally { finish(token) }
  }

  return {
    start() { if (!active) { active = true; publish('pending'); refresh() } },
    stop() {
      active = false; ++revision
      preparing?.abort(); preparing = undefined
      config = undefined; prepared = undefined; busy = false
      if (test) { test = undefined; publish(snapshot.state, snapshot.error) }
    },
    refresh,
    async prepare() {
      if (!active || busy || snapshot.state !== 'prepare' || !config?.available
        || environment.permission === 'denied' || environment.permission === 'unsupported') return
      const token = begin('preparing')
      if (!current(token)) return
      const abort = preparing = new AbortController()
      try {
        const manager = await worker.prepare(abort.signal)
        if (current(token)) await reconcile(token, { manager })
      } catch (error) {
        if (current(token)) {
          if (errorCode(error) === 'push_worker_conflict') publish('failed', 'push.error.workerConflict')
          else publish('prepare', 'push.error.generic')
        }
      } finally {
        if (preparing === abort) preparing = undefined
        finish(token)
      }
    },
    async enableFromGesture() {
      if (!active || busy || !config || !prepared || !['ready', 'disabled', 'repair'].includes(snapshot.state)) return
      const permission = environment.permission
      if (permission === 'denied' || permission === 'unsupported') { refresh(); return }
      // The terminal state renders no action and ignores a direct call.
      if (snapshot.state === 'repair' && snapshot.error === 'push.error.subscriptionStuck') return
      if (snapshot.state === 'repair' && snapshot.error === 'push.error.subscriptionRetired') {
        await repairRetired(prepared.manager, config.installationId)
        return
      }
      const { manager, key, subscription: existing } = prepared
      const base = config
      const token = begin('pending')
      if (!current(token)) return
      let requestedEndpoint: string | undefined
      try {
        // This invocation must be in the Enable/Repair click, not after lookup,
        // key discovery, a permission request, or any other asynchronous step.
        const subscription = !existing || permission === 'default'
          ? await manager.subscribe({ userVisibleOnly: true, applicationServerKey: key }) : existing
        if (!current(token)) return
        if (readPermission() !== 'granted') { await reconcile(token); return }
        if (!sameKey(subscription, key)) {
          prepared = undefined
          publish('repair', 'push.error.subscriptionConflict')
          return
        }
        requestedEndpoint = subscription.endpoint
        // Once sent, explicit consent is the Host's responsibility. Closing a
        // tab or losing the reply is not permission to roll it back.
        const result = await api.enroll({ installationId: base.installationId, subscription: subscriptionData(subscription),
          locale: environment.locale ?? 'en', preferences: base.preferences, keyFingerprint: base.keyFingerprint ?? '',
          ownerGeneration: base.ownerGeneration, registrationGeneration: base.registrationGeneration })
        if (!current(token)) return
        const { registration } = result
        if (registration.origin === environment.origin && isPushInstallationId(registration.installationId)) {
          // Preserve the acknowledged consent even if the follow-up read fails.
          // Showing Enabled still requires a fresh fingerprint match below.
          config = { ...base, installationId: identity.remember(registration.installationId), registrationGeneration: registration.generation,
            status: !registration.enabled ? 'disabled' : registration.health === 'ready' ? 'enabled' : registration.health,
            preferences: registration.preferences }
        }
        await reconcile(token)
      } catch (error) {
        if (!current(token)) return
        const code = errorCode(error)
        if (code === 'push_provider_unsupported') rejectedEndpoint = requestedEndpoint
        // A retired refusal covers the genuine same-owner race (the page's config predates the
        // retirement) and lands on Repair without unsubscribing anything.
        await reconcile(token, { error: code === 'push_provider_unsupported' ? 'push.error.unsupportedProvider'
          : code === 'stale_generation' ? undefined
          : code === 'request_timeout' ? 'push.error.timeout'
          : code === 'push_subscription_retired' ? 'push.error.subscriptionRetired' : 'push.error.generic' })
      } finally { finish(token) }
    },
    async disable() {
      if (!active || busy || !config || !canDisable()) return
      const base = config
      const token = begin('pending')
      if (!current(token)) return
      try {
        await api.disable({ installationId: base.installationId })
        if (!current(token)) return
        config = { ...base, status: 'disabled' }
        await reconcile(token, { disabled: true })
      } catch (error) {
        if (current(token)) await reconcile(token, { error: safeError(error), reportErrorWhenMatched: true })
      } finally { finish(token) }
    },
    async updatePreferences(value) {
      if (!active || busy || !config || snapshot.state !== 'enabled') return
      const { installationId, ownerGeneration, registrationGeneration } = config
      const token = begin('pending', value)
      if (!current(token)) return
      try {
        await api.updatePreferences({ installationId, ownerGeneration, registrationGeneration, preferences: value })
        if (current(token)) await reconcile(token)
      } catch (error) {
        if (current(token)) await reconcile(token, { error: safeError(error), reportErrorWhenMatched: true })
      } finally { finish(token) }
    },
    async sendTest() {
      if (!active || busy || test || !config || snapshot.state !== 'enabled') return
      const { installationId, ownerGeneration, registrationGeneration } = config
      const token = ++revision
      const owner = test = {}
      publish('enabled')
      try {
        if (!current(token)) return
        await api.sendTest({ installationId, ownerGeneration, registrationGeneration })
        if (current(token)) publish('enabled', 'push.test.accepted')
      } catch (error) {
        if (!current(token)) return
        await reconcile(token)
        if (current(token) && snapshot.state === 'enabled') publish('enabled', errorCode(error) === 'rate_limited' ? 'push.test.rateLimited' : 'push.test.failed')
      } finally {
        if (test === owner) { test = undefined; publish(snapshot.state, snapshot.error, snapshot.preferences, snapshot.preferencesPending === true) }
      }
    },
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}

/** Construct with a caller-owned authenticated API adapter and an explicit public window environment. */
export function createMobilePushController(api: MobilePushApiAdapter, environment: MobilePushEnvironment): MobilePushController {
  if (!environment.pushManager && environment.worker && environment.secureContext && environment.isTopLevel) {
    return createWorkerPushController(api, environment, environment.worker)
  }
  const identity = installationIdentity(environment)
  let snapshot: MobilePushSnapshot = Object.freeze({ state: 'unsupported' })
  const listeners = new Set<() => void>()
  let active = false
  let generation = 0
  let config: PushConfig | undefined
  let preparedKey: Uint8Array<ArrayBuffer> | undefined
  let existing: BrowserPushSubscription | null = null
  let preparedInstallId = ''
  let mutationBusy = false
  // Call-scoped: a Test deliberately captures `attempt` without incrementing it (a Test never fences out
  // Disable), so this flag must never clear behind that fence. It clears when THIS call settles and still
  // owns the in-flight slot, or on stop() — which invalidates the slot so a stale Test cannot clear a newer one.
  let testInFlight = false
  let testOwner = 0
  let attempt = 0
  let refreshRevision = 0
  let ownedSubscription: BrowserPushSubscription | undefined
  let currentHostSubscription: BrowserPushSubscription | undefined
  const consentedSubscriptions = new WeakSet<BrowserPushSubscription>()
  const pendingEnrollments = new WeakMap<BrowserPushSubscription, Set<number>>()
  const trackPendingEnrollment = (subscription: BrowserPushSubscription, operation: number): void => {
    let pending = pendingEnrollments.get(subscription)
    if (!pending) { pending = new Set(); pendingEnrollments.set(subscription, pending) }
    pending.add(operation)
  }
  const finishPendingEnrollment = (subscription: BrowserPushSubscription, operation: number): void => {
    const pending = pendingEnrollments.get(subscription)
    pending?.delete(operation)
    if (pending?.size === 0) pendingEnrollments.delete(subscription)
  }
  const mayUnsubscribeCreatedSubscription = (subscription: BrowserPushSubscription): boolean =>
    !consentedSubscriptions.has(subscription) && (pendingEnrollments.get(subscription)?.size ?? 0) === 0
  const publish = (value: MobilePushSnapshot): void => {
    // The live in-flight flag attaches last so every snapshot reflects it, whatever else is published.
    snapshot = Object.freeze({ ...value, testInFlight })
    for (const listener of listeners) listener()
  }
  const current = (token: number): boolean => active && generation === token
  const detect = (): MobilePushState | undefined => {
    if (!environment.secureContext || !environment.isTopLevel || !environment.pushManager || environment.permission === 'unsupported') return 'unsupported'
    if (!environment.standalone) return 'install'
    if (environment.permission === 'denied') return 'denied'
    return undefined
  }
  const refresh = async (token: number): Promise<boolean> => {
    // Reads may supersede other reads, but never a newer mutation or controller lifetime.
    const revision = ++refreshRevision, operation = attempt
    const currentRead = () => current(token) && revision === refreshRevision && operation === attempt
    const blocked = detect()
    if (blocked) { if (currentRead()) publish({ state: blocked }); return false }
    try {
      const requestedInstallId = identity.get()
      const [nextConfig, subscription] = await Promise.all([api.getConfig(requestedInstallId), environment.pushManager!.getSubscription()])
      if (!currentRead()) return false
      config = nextConfig
      existing = subscription
      preparedInstallId = nextConfig.installationId || requestedInstallId
      identity.remember(preparedInstallId)
      preparedKey = nextConfig.publicKey ? decodeKey(nextConfig.publicKey) : undefined
      if (!nextConfig.available || !preparedKey) publish({ state: 'unsupported', preferences: nextConfig.preferences })
      else if (nextConfig.status === 'enabled') {
        if (subscription) { currentHostSubscription = subscription; consentedSubscriptions.add(subscription) }
        publish({ state: nextConfig.status, preferences: nextConfig.preferences })
      }
      else if (nextConfig.status === 'suspended') {
        if (subscription) { currentHostSubscription = subscription; consentedSubscriptions.add(subscription) }
        publish({ state: 'suspended', preferences: nextConfig.preferences })
      }
      else {
        if (nextConfig.status === 'disabled' && currentHostSubscription) {
          consentedSubscriptions.delete(currentHostSubscription)
          currentHostSubscription = undefined
        }
        publish({ state: 'ready', preferences: nextConfig.preferences })
      }
      return true
    } catch (error) { if (currentRead()) publish({ state: 'failed', error: safeError(error) }); return false }
  }
  const refreshNow = (): void => { if (active && !mutationBusy) void refresh(generation) }
  return {
    start() { active = true; generation += 1; config = undefined; ownedSubscription = undefined; publish({ state: 'pending' }); refreshNow() },
    stop() {
      active = false; generation += 1; attempt += 1; mutationBusy = false
      testOwner += 1
      if (testInFlight) { testInFlight = false; publish({ ...snapshot }) }
      config = undefined; preparedKey = undefined; existing = null; ownedSubscription = undefined
    },
    refresh: refreshNow,
    async prepare() { /* The page PushManager needs no worker. */ },
    async enableFromGesture() {
      if (!active || mutationBusy || (snapshot.state !== 'ready' && snapshot.state !== 'failed' && snapshot.state !== 'disabled') || !config || !preparedKey || !environment.pushManager) return
      const token = generation, operation = ++attempt, base = config
      mutationBusy = true; publish({ state: 'pending', preferences: base.preferences })
      let subscription = existing
      let created = false
      let pendingSubscription: BrowserPushSubscription | undefined
      try {
        if (subscription && !sameKey(subscription, preparedKey)) { publish({ state: 'failed', error: 'push.error.subscriptionConflict', preferences: base.preferences }); return }
        if (!subscription) { subscription = await environment.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: preparedKey }); created = true }
        if (created) ownedSubscription = subscription
        if (!current(token) || operation !== attempt) {
          if (created && mayUnsubscribeCreatedSubscription(subscription)) {
            const removed = await subscription.unsubscribe().catch(() => false)
            if (removed && ownedSubscription === subscription) ownedSubscription = undefined
          }
          return
        }
        trackPendingEnrollment(subscription, operation)
        pendingSubscription = subscription
        const result = await api.enroll({
          installationId: preparedInstallId || base.installationId,
          subscription: subscriptionData(subscription),
          locale: environment.locale ?? 'en', preferences: base.preferences ?? DEFAULT_PUSH_PREFERENCES, keyFingerprint: base.keyFingerprint ?? '',
          ownerGeneration: base.ownerGeneration, registrationGeneration: base.registrationGeneration,
        })
        finishPendingEnrollment(subscription, operation)
        pendingSubscription = undefined
        if (!current(token) || operation !== attempt) {
          if (result.mutationGeneration !== undefined) await api.disable({ installationId: result.registration.installationId, ifGeneration: result.mutationGeneration }).catch(() => undefined)
          if (created && mayUnsubscribeCreatedSubscription(subscription)) {
            const removed = await subscription.unsubscribe().catch(() => false)
            if (removed && ownedSubscription === subscription) ownedSubscription = undefined
          }
          return
        }
        if (created) ownedSubscription = subscription
        consentedSubscriptions.add(subscription)
        currentHostSubscription = subscription
        if (result.registration.origin === environment.origin && result.registration.installationId) {
          preparedInstallId = identity.remember(result.registration.installationId)
        }
        config = { ...base, installationId: preparedInstallId || result.registration.installationId, registrationGeneration: result.registration.generation, status: result.registration.health === 'suspended' ? 'suspended' : 'enabled', preferences: result.registration.preferences }
        publish({ state: result.registration.health === 'suspended' ? 'suspended' : 'enabled', preferences: result.registration.preferences })
      } catch (error) {
        if (pendingSubscription) finishPendingEnrollment(pendingSubscription, operation)
        if (created && subscription && mayUnsubscribeCreatedSubscription(subscription)) {
          const removed = await subscription.unsubscribe().catch(() => false)
          if (removed && ownedSubscription === subscription) ownedSubscription = undefined
        }
        if (current(token) && operation === attempt) {
          const isStale = safeError(error) === 'push.error.stale'
          publish({ state: 'failed', error: safeError(error), preferences: base.preferences })
          if (isStale) void refresh(token)
        }
      } finally { if (current(token) && operation === attempt) mutationBusy = false }
    },
    async disable() {
      if (!active || !config) return
      const token = generation, operation = ++attempt, base = config
      mutationBusy = true; publish({ state: 'pending', preferences: base.preferences })
      try {
        await api.disable({ installationId: preparedInstallId || base.installationId })
        if (!current(token) || operation !== attempt) return
        config = { ...base, status: 'disabled' }; publish({ state: 'disabled', preferences: base.preferences })
        if (currentHostSubscription) consentedSubscriptions.delete(currentHostSubscription)
        currentHostSubscription = undefined
        // Keep the browser subscription after an explicit Disable. The Host
        // registration above stops delivery, and reusing this subscription
        // avoids WebKit/iOS producing an unusable replacement after a quick
        // unsubscribe/subscribe cycle.
        ownedSubscription = undefined
        if (await refresh(token) && current(token) && operation === attempt && config?.status === 'disabled') {
          publish({ state: 'disabled', preferences: config.preferences })
        }
      } catch (error) {
        if (current(token) && operation === attempt) { publish({ state: 'failed', error: safeError(error), preferences: base.preferences }); if (safeError(error) === 'push.error.stale') void refresh(token) }
      } finally { if (current(token) && operation === attempt) mutationBusy = false }
    },
    async updatePreferences(value) {
      if (!active || !config || mutationBusy) return
      const token = generation, operation = ++attempt, base = config
      mutationBusy = true; publish({ state: 'pending', preferences: value })
      try {
        await api.updatePreferences({ installationId: preparedInstallId || base.installationId, ownerGeneration: base.ownerGeneration, registrationGeneration: base.registrationGeneration, preferences: value })
        if (current(token) && operation === attempt) {
          config = { ...base, preferences: value }
          publish({ state: base.status === 'enabled' ? 'enabled' : 'ready', preferences: value })
          // Read back the host's current guard generation; never replay the preference mutation.
          await refresh(token)
        }
      } catch (error) { if (current(token) && operation === attempt) { publish({ state: 'failed', error: safeError(error), preferences: base.preferences }); if (safeError(error) === 'push.error.stale') void refresh(token) } }
      finally { if (current(token) && operation === attempt) mutationBusy = false }
    },
    async sendTest() {
      if (!active || !config || config.status !== 'enabled' || mutationBusy || testInFlight) return
      const token = generation, operation = attempt, base = config
      const owner = ++testOwner
      testInFlight = true
      publish({ state: 'enabled', preferences: base.preferences })
      try {
        await api.sendTest({ installationId: preparedInstallId || base.installationId, ownerGeneration: base.ownerGeneration, registrationGeneration: base.registrationGeneration })
        if (current(token) && operation === attempt) publish({ state: 'enabled', error: 'push.test.accepted', preferences: base.preferences })
      } catch (error) {
        // Test feedback stays separate from consent truth: a failed or throttled Test never disables controls.
        if (!current(token) || operation !== attempt) return
        const message = (error as { readonly code?: unknown })?.code === 'rate_limited' ? 'push.test.rateLimited' : 'push.test.failed'
        // One read-only read-back reflects provider health settled by the Test; never a send or mutation retry.
        const refreshed = await refresh(token)
        if (!current(token) || operation !== attempt) return
        if (refreshed && config?.status === 'enabled') publish({ state: 'enabled', error: message, preferences: config.preferences })
        // Otherwise the read-back already published the truthful newer state (suspended, ready, …).
      } finally {
        // Clear and re-emit only while this call still owns the in-flight slot: a superseding
        // Disable/preferences/stop() keeps the fence from publishing results, and stop() has
        // invalidated the slot so a stale Test cannot clear a newer Test's flag.
        if (owner === testOwner) {
          testInFlight = false
          publish({ ...snapshot })
        }
      }
    },
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}
function chromeAndroidWorker(view: Window): MobilePushWorkerAdapter | undefined {
  if (!view.isSecureContext || view.top !== view.self || !view.location.origin.startsWith('https:')
    || view.__DSH_MOBILE_NATIVE__ !== undefined || !('Notification' in view) || !('PushManager' in view)
    || typeof view.crypto?.subtle?.digest !== 'function') return undefined
  const nav = view.navigator as Navigator & { userAgentData?: { platform?: string; brands?: readonly { brand: string }[] } }
  const hints = nav.userAgentData
  if (hints?.platform !== 'Android' || !Array.isArray(hints.brands)
    || !hints.brands.some(({ brand }) => brand === 'Google Chrome')
    || hints.brands.some(({ brand }) => typeof brand !== 'string' || (brand !== 'Google Chrome' && brand !== 'Chromium'
      && !/^not(?:a)?brand$/iu.test(brand.replace(/[^a-z]/giu, ''))))
    || /;\s*wv\b|\bVersion\/|\b(?:FBAN|FBAV|Instagram|Line|GSA|MicroMessenger|SamsungBrowser|EdgA|OPR)\//iu.test(nav.userAgent)) return undefined
  const container = nav.serviceWorker
  if (typeof container?.getRegistration !== 'function' || typeof container.register !== 'function') return undefined
  return createMobilePushWorkerAdapter(container, view.location.origin)
}

/** The caller owns the authenticated dedicated page and excludes the native App. */
export function browserPushEnvironment(view: Window = window): MobilePushEnvironment {
  const nav = view.navigator as Navigator & { standalone?: boolean }
  const pushManager = (view as Window & { readonly pushManager?: BrowserPushManager }).pushManager
  const storage = (() => { try { return view.localStorage } catch { return undefined } })()
  const isInstalled = (): boolean => {
    try { return nav.standalone === true || view.matchMedia('(display-mode: standalone)').matches || view.matchMedia('(display-mode: fullscreen)').matches }
    catch { return nav.standalone === true }
  }
  return {
    secureContext: view.isSecureContext, isTopLevel: view.top === view.self,
    get standalone() { return isInstalled() },
    get permission() { return 'Notification' in view ? (view as Window & { readonly Notification: typeof Notification }).Notification.permission : 'unsupported' },
    pushManager, worker: pushManager ? undefined : chromeAndroidWorker(view), storage, origin: view.location.origin,
    randomUUID: () => view.crypto.randomUUID(),
    locale: (() => {
      const tag = view.document.documentElement.lang.toLowerCase()
      if (tag.startsWith('zh')) return 'zh-CN'
      if (tag.startsWith('it')) return 'it'
      if (tag.startsWith('ja')) return 'ja'
      if (tag.startsWith('ko')) return 'ko'
      if (tag.startsWith('es')) return 'es'
      if (tag.startsWith('fr')) return 'fr'
      if (tag.startsWith('de')) return 'de'
      return 'en'
    })(),
  }
}
