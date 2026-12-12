import type { ApnsConfigView, ApnsEnvironment, ApnsTokenInput } from './apns-contracts.js'
import type { MobileApnsBrowserApi } from './browser-api.js'
import { DEFAULT_PUSH_PREFERENCES, type MobilePushController, type MobilePushEnvironment, type MobilePushSnapshot, type MobilePushState } from './client.js'
import type { PushPreferences } from './contracts.js'
import { isPushInstallationId } from './installation-id.js'

type NativeStatus = {
  readonly supported: true
  readonly permission: NotificationPermission
  readonly token: string | null
  readonly bundleId: string
  readonly environment: ApnsEnvironment
  readonly installationId?: string
  readonly error?: 'token_unavailable'
}
export type ApnsBridgeStatus = { readonly supported: false } | NativeStatus
export interface ApnsBridge {
  status(): Promise<ApnsBridgeStatus>
  requestPermissionAndToken(): Promise<ApnsBridgeStatus>
  retryRegistration?(): Promise<ApnsBridgeStatus>
}

const unsupported = Object.freeze({ supported: false } as const)
function normalizedToken(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-f0-9]{64,128}$/iu.test(value) ? value.toLowerCase() : undefined
}
function parseNativeStatus(value: unknown): ApnsBridgeStatus {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return unsupported
  const { supported, permission, token, bundleId, environment, installationId, error } = value as Record<string, unknown>
  const hex = token === null ? null : normalizedToken(token)
  const grantId = installationId === undefined ? undefined
    : isPushInstallationId(installationId) ? installationId.toLowerCase() : null
  if (supported !== true || (permission !== 'default' && permission !== 'granted' && permission !== 'denied')
    || hex === undefined || grantId === null || typeof bundleId !== 'string' || !/^[a-z0-9.-]{1,255}$/iu.test(bundleId)
    || (environment !== 'sandbox' && environment !== 'production')
    || (error !== undefined && (error !== 'token_unavailable' || hex !== null || permission !== 'granted'))) return unsupported
  return {
    supported: true, permission, token: hex, bundleId, environment,
    ...(grantId === undefined ? {} : { installationId: grantId }),
    ...(error === undefined ? {} : { error }),
  }
}

/** WebKit has no WithReply flag; a real handler's rejection is not permission to start Web Push. */
export function detectApnsBridge(view: Window): ApnsBridge | undefined {
  const handler = (view as Window & { webkit?: { messageHandlers?: { dshMobilePush?: { postMessage?: unknown } } } })
    .webkit?.messageHandlers?.dshMobilePush
  const postMessage = handler?.postMessage
  if (typeof postMessage !== 'function') return undefined
  const call = async (action: 'status' | 'requestPermissionAndToken'): Promise<ApnsBridgeStatus> => {
    try {
      const reply: unknown = postMessage.call(handler, { action })
      if ((typeof reply !== 'object' && typeof reply !== 'function') || reply === null
        || typeof (reply as { then?: unknown }).then !== 'function') return unsupported
      return parseNativeStatus(await reply)
    } catch { return unsupported }
  }
  const retryRegistration = async (): Promise<ApnsBridgeStatus> => {
    try {
      const reply: unknown = postMessage.call(handler, { action: 'retryRegistration' })
      if ((typeof reply !== 'object' && typeof reply !== 'function') || reply === null
        || typeof (reply as { then?: unknown }).then !== 'function') return unsupported
      return parseNativeStatus(await reply)
    } catch {
      // Older native shells reject unknown actions instead of retrying; fall back to a read.
      return call('status')
    }
  }
  return { status: () => call('status'), requestPermissionAndToken: () => call('requestPermissionAndToken'), retryRegistration }
}

const STORAGE_KEY = 'dsh-mobile-apns-installation'
const POLL_WINDOW_MS = 15_000
const POLL_INTERVAL_MS = 1_000
const codeOf = (error: unknown): unknown => (error as { readonly code?: unknown } | null)?.code

async function tokenDigest(token: string): Promise<string> {
  const bytes = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}

/** The native bridge owns OS permission and tokens; the gateway owns remote delivery consent. */
export function createMobileApnsController(api: MobileApnsBrowserApi, bridge: ApnsBridge, environment: MobilePushEnvironment): MobilePushController {
  const listeners = new Set<() => void>()
  let snapshot: MobilePushSnapshot = Object.freeze({ channel: 'apns', state: 'unsupported' })
  let config: ApnsConfigView | undefined
  let native: ApnsBridgeStatus | undefined
  let activeInstallationId: string | undefined
  let fallbackId: string | undefined
  let active = false
  let revision = 0
  let mutation = false
  let reading: number | undefined
  let readAfter: false | 'status' | 'retry' = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let pollUntil = 0
  // Keep only a digest and public guards, never the raw token. A stale rejection does not
  // authorize another attempt with the very same observation (including after focus/reconnect).
  let refusedToken: string | undefined

  const peekStoredId = (): string | undefined => {
    try {
      const saved = environment.storage?.getItem(STORAGE_KEY)
      return isPushInstallationId(saved) ? saved : undefined
    } catch { return undefined }
  }
  const readFallbackId = (): string => {
    const saved = peekStoredId()
    if (saved !== undefined) return saved
    if (fallbackId !== undefined) return fallbackId
    const fresh = environment.randomUUID?.() ?? globalThis.crypto?.randomUUID?.()
    if (!isPushInstallationId(fresh)) throw new Error('uuid unavailable')
    fallbackId = fresh
    return fresh
  }
  const persistId = (id: string): string => {
    fallbackId = id
    try { environment.storage?.setItem(STORAGE_KEY, id) } catch { /* Canonical identity remains in memory. */ }
    return id
  }

  const current = (owner: number) => active && owner === revision
  const visible = () => environment.isVisible?.() !== false
  const mayRefresh = (owner: number) => current(owner) && visible()
  const isLegacyProjection = (): boolean =>
    native?.supported === true
    && native.installationId !== undefined
    && activeInstallationId !== undefined
    && activeInstallationId !== native.installationId

  const publish = (state: MobilePushState, error?: string, pendingPreferences?: PushPreferences, testInFlight = false): void => {
    const preferences = pendingPreferences ?? config?.registration?.preferences
    snapshot = Object.freeze({ channel: 'apns', state, canDisable: config?.registration?.enabled === true,
      ...(native?.supported ? { permission: native.permission } : {}),
      ...(preferences === undefined ? {} : { preferences }), ...(error === undefined ? {} : { error }),
      ...(pendingPreferences === undefined ? {} : { preferencesPending: true }), ...(testInFlight ? { testInFlight } : {}) })
    for (const listener of listeners) listener()
  }
  const show = (error?: string): void => {
    if (native?.supported === false || config?.available === false) { publish('unsupported', error); return }
    if (!config || !native) { publish('failed', error ?? 'push.apns.refreshFailed'); return }
    if (!config.configured) { publish('unconfigured', error); return }
    const row = config.registration
    if (native.permission === 'denied') { publish('denied', error); return }
    if (!row) { publish('ready', error); return }
    // The Host can turn off a provider-rejected row but retain it for repair, including
    // its category choices. Only a healthy disabled row is the ordinary Disabled state.
    if (row.health === 'ready' && !row.enabled) { publish('disabled', error); return }
    if (row.environment !== native.environment || row.error === 'apns_environment_mismatch' || row.error === 'apns_configuration_changed') {
      publish('repair', error ?? 'push.apns.mismatch'); return
    }
    if (row.health !== 'ready' || native.permission !== 'granted' || native.error !== undefined || isLegacyProjection()) { publish('repair', error); return }
    publish('enabled', error)
  }
  const cancelPoll = (): void => {
    clearTimeout(timer); timer = undefined; pollUntil = 0
  }

  async function loadConfig(reply: NativeStatus, isCurrent: () => boolean, legacyHint?: string): Promise<{ observed: ApnsConfigView; id: string } | undefined> {
    const grantId = reply.installationId
    if (grantId !== undefined) {
      const observed = await api.getConfig(grantId)
      if (!isCurrent()) return undefined
      const legacyId = peekStoredId() ?? legacyHint
      if (observed.available && observed.registration === undefined && legacyId !== undefined && legacyId !== grantId) {
        const legacy = await api.getConfig(legacyId)
        if (!isCurrent()) return undefined
        if (legacy.registration !== undefined && (legacy.registration.enabled || legacy.registration.health === 'repair-required')) {
          return { observed: legacy, id: legacyId }
        }
      }
      return { observed, id: grantId }
    }
    const id = readFallbackId()
    const observed = await api.getConfig(id)
    return isCurrent() ? { observed, id } : undefined
  }

  /** Reproject one current Host read after a rejected write. It never reads native status or writes. */
  async function readBack(owner: number, error: string, legacyHint?: string): Promise<void> {
    if (!native?.supported) {
      if (current(owner)) show(error)
      return
    }
    try {
      const loaded = await loadConfig(native, () => current(owner), legacyHint)
      if (loaded && current(owner)) { config = loaded.observed; activeInstallationId = loaded.id; show(error) }
    } catch {
      if (current(owner)) publish('failed', 'push.apns.refreshFailed')
    }
  }

  async function read(owner: number, poll: boolean, retry: boolean): Promise<void> {
    try {
      // Keep a single status in flight even if its WebKit reply outlives stop/start.
      // Polls reuse the observed config and do not hit the Host while waiting for the App.
      let rawReply: ApnsBridgeStatus
      if (retry && bridge.retryRegistration !== undefined) {
        try {
          rawReply = await bridge.retryRegistration()
        } catch {
          if (!mayRefresh(owner)) return
          rawReply = await bridge.status()
        }
      } else {
        rawReply = await bridge.status()
      }
      if (!mayRefresh(owner)) return
      const reply = parseNativeStatus(rawReply)
      native = reply
      if (!reply.supported) {
        config = undefined
        activeInstallationId = undefined
        publish('unsupported')
        return
      }
      let observed: ApnsConfigView | undefined
      let observedId: string | undefined
      if (poll) {
        observed = config
        observedId = activeInstallationId
      } else {
        const loaded = await loadConfig(reply, () => mayRefresh(owner)).catch(() => undefined)
        if (!mayRefresh(owner)) return
        observed = loaded?.observed
        observedId = loaded?.id
      }
      if (observed === undefined || observedId === undefined) {
        publish('failed', 'push.apns.refreshFailed')
        return
      }
      config = observed
      activeInstallationId = observedId
      const row = observed.registration
      if (!observed.available || !observed.configured || !row?.enabled || row.health !== 'ready'
        || reply.permission !== 'granted' || row.environment !== reply.environment || isLegacyProjection()) { show(); return }
      const token = normalizedToken(reply.token)
      if (token === undefined) {
        const remaining = pollUntil - Date.now()
        show(remaining > 0 ? undefined : 'push.apns.tokenUnavailable')
        if (!mayRefresh(owner) || remaining <= 0) return
        timer = setTimeout(() => {
          timer = undefined
          if (!mayRefresh(owner)) return
          if (Date.now() > pollUntil) { show('push.apns.tokenUnavailable'); return }
          startRead(owner, true, false)
        }, Math.min(POLL_INTERVAL_MS, remaining))
        return
      }
      const digest = await tokenDigest(token)
      if (!mayRefresh(owner)) return
      if (digest === row.tokenDigest) { refusedToken = undefined; show(); return }
      const attempt = JSON.stringify([observedId, observed.ownerGeneration, row.generation, row.tokenDigest, reply.bundleId, reply.environment, digest])
      if (attempt === refusedToken) { show('push.apns.refreshFailed'); return }
      try {
        const result = await api.refreshToken({ installationId: observedId, deviceToken: token, bundleId: reply.bundleId, environment: reply.environment })
        if (mayRefresh(owner)) { refusedToken = undefined; config = { ...observed, registration: result.registration }; show() }
      } catch (error) {
        if (!mayRefresh(owner)) return
        if (codeOf(error) === 'apns_token_stale') {
          refusedToken = attempt
          await readBack(owner, 'push.apns.refreshFailed')
        } else show('push.apns.refreshFailed')
      }
    } catch {
      if (mayRefresh(owner)) publish('failed', 'push.apns.refreshFailed')
    }
  }

  const shouldRetryRegistration = (): boolean =>
    native?.supported === true
    && native.permission === 'granted'
    && native.token === null
    && native.error === undefined
    && !isLegacyProjection()
    && (snapshot.state === 'failed'
      || (config?.registration?.enabled === true && config.registration.health === 'ready'))

  function startRead(owner: number, poll: boolean, retry: boolean): void {
    reading = owner
    void read(owner, poll, retry).finally(() => {
      reading = undefined
      if (readAfter !== false) {
        const queued = readAfter
        readAfter = false
        scheduleRefresh(queued === 'retry')
      }
    })
  }
  function scheduleRefresh(retry: boolean): void {
    if (!active) return
    if (!visible()) {
      cancelPoll()
      readAfter = false
      // Hiding the page cancels silent work, not the explicit prompt that can itself hide it.
      if (!mutation) revision += 1
      return
    }
    if (mutation) return
    if (reading !== undefined) {
      if (retry) {
        cancelPoll()
        revision += 1
        readAfter = 'retry'
      } else if (!current(reading) && readAfter === false) {
        readAfter = 'status'
      }
      return
    }
    cancelPoll()
    pollUntil = Date.now() + POLL_WINDOW_MS
    startRead(++revision, false, retry)
  }
  const refresh = (): void => { scheduleRefresh(false) }
  const refreshFromGesture = (): void => { scheduleRefresh(shouldRetryRegistration()) }
  const begin = (): number => { cancelPoll(); readAfter = false; mutation = true; return ++revision }
  const finish = (owner: number): void => { if (current(owner)) mutation = false }
  const failureMessage = (error: unknown): string => codeOf(error) === 'apns_bundle_mismatch' || codeOf(error) === 'apns_environment_mismatch'
    ? 'push.apns.mismatch' : codeOf(error) === 'request_timeout' ? 'push.error.timeout' : 'push.error.generic'

  return {
    start() { if (!active) { active = true; publish('pending'); refresh() } },
    stop() {
      active = false; revision += 1; mutation = false; readAfter = false
      cancelPoll(); config = undefined; native = undefined; activeInstallationId = undefined; refusedToken = undefined
    },
    refresh,
    refreshFromGesture,
    async prepare() { /* The native App uses no browser worker or preparation. */ },
    async enableFromGesture() {
      if (!active || mutation || !config?.configured || !config.available || !['ready', 'disabled', 'repair'].includes(snapshot.state)) return
      const previous = snapshot.state
      const base = config
      const priorId = activeInstallationId
      const priorEnabled = config.registration?.enabled === true
      const preferences = config.registration?.preferences ?? DEFAULT_PUSH_PREFERENCES
      const owner = begin()
      publish('pending')
      let legacyHint: string | undefined = base.registration !== undefined ? priorId : undefined
      try {
        if (!current(owner)) return
        const rawReply = await bridge.requestPermissionAndToken()
        if (!current(owner)) return
        const reply = parseNativeStatus(rawReply)
        native = reply
        if (!reply.supported || reply.permission === 'denied' || reply.permission === 'default') { show(); return }
        const deviceToken = normalizedToken(reply.token)
        if (reply.permission !== 'granted' || deviceToken === undefined) {
          publish(previous, 'push.apns.tokenUnavailable'); return
        }
        const grantId = reply.installationId
        const targetId = grantId ?? readFallbackId()
        const retiringLegacyId = previous === 'repair' && priorEnabled
          && grantId !== undefined && priorId !== undefined && priorId !== grantId
          ? priorId : undefined
        if (retiringLegacyId !== undefined) {
          await api.disable({ installationId: retiringLegacyId })
          if (!current(owner)) return
          persistId(targetId)
          activeInstallationId = targetId
          config = { available: base.available, configured: base.configured, ownerGeneration: base.ownerGeneration }
          legacyHint = undefined
        }
        const input: ApnsTokenInput = { installationId: targetId, deviceToken, bundleId: reply.bundleId, environment: reply.environment }
        const result = await api.enroll({ ...input, locale: environment.locale ?? 'en', preferences })
        if (!current(owner)) {
          // We already sent this particular enrollment. Never revoke by ID alone: a newer
          // enrollment may now own the row. No POST is started for a merely late App reply.
          if (result.registration.enabled) await api.disable({ installationId: targetId, ifGeneration: result.registration.generation }).catch(() => undefined)
          return
        }
        persistId(targetId)
        activeInstallationId = targetId
        config = { available: true, configured: true, ...result }
        refusedToken = undefined
        show()
      } catch (error) {
        if (current(owner)) await readBack(owner, failureMessage(error), legacyHint)
      } finally { finish(owner) }
    },
    async disable() {
      // Test does not own consent. Never make the user wait for a push provider to turn sends off.
      if (!active || (mutation && snapshot.testInFlight !== true) || !config?.registration?.enabled || !activeInstallationId) return
      const base = config
      const row = config.registration
      const installationId = activeInstallationId
      const owner = begin()
      publish('pending')
      try {
        if (!current(owner)) return
        await api.disable({ installationId })
        if (!current(owner)) return
        const grantId = native?.supported ? native.installationId : undefined
        if (grantId !== undefined && installationId !== grantId) {
          // The legacy row is now retired on the Host; adopt the native grant ID so it is not re-queried.
          persistId(grantId)
          activeInstallationId = grantId
          config = { available: base.available, configured: base.configured, ownerGeneration: base.ownerGeneration }
        } else {
          config = { ...base, registration: { ...row, enabled: false } }
        }
        refusedToken = undefined
        show()
      } catch (error) {
        if (current(owner)) await readBack(owner, failureMessage(error), installationId)
      } finally { finish(owner) }
    },
    async updatePreferences(preferences) {
      if (!active || mutation || !config?.registration?.enabled || snapshot.state !== 'enabled' || !activeInstallationId) return
      const base = config
      const installationId = activeInstallationId
      const guard = { ownerGeneration: base.ownerGeneration, registrationGeneration: config.registration.generation }
      const owner = begin()
      publish('pending', undefined, preferences)
      try {
        if (!current(owner)) return
        const registration = await api.updatePreferences({ installationId, preferences, guard })
        if (current(owner)) { config = { ...base, registration }; show() }
      } catch (error) {
        if (current(owner)) await readBack(owner, failureMessage(error))
      } finally { finish(owner) }
    },
    async sendTest() {
      if (!active || mutation || snapshot.state !== 'enabled' || !activeInstallationId) return
      const installationId = activeInstallationId
      const owner = begin()
      publish('enabled', undefined, undefined, true)
      try {
        if (!current(owner)) return
        await api.sendTest({ installationId })
        if (current(owner)) show('push.test.accepted')
      } catch (error) {
        if (current(owner)) await readBack(owner, codeOf(error) === 'rate_limited' ? 'push.test.rateLimited' : 'push.test.failed')
      } finally { finish(owner) }
    },
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}
