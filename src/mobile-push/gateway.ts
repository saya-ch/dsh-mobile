import type { PersistentDeviceAuthorization } from '../access.js'
import type { ApnsConfig, ApnsConfigStore } from './apns-config.js'
import type {
  ApnsConfigView,
  ApnsEnrollment,
  ApnsEnrollmentResult,
  ApnsRegistrationView,
  ApnsTokenInput,
} from './apns-contracts.js'
import type { ApnsDelivery } from './apns-delivery.js'
import type { ApnsRegistry } from './apns-registry.js'
import type { ApnsSender } from './apns-sender.js'
import type {
  PushConfig,
  PushCustomNotification,
  PushCustomNotificationResult,
  PushEnrollment,
  PushEnrollmentResult,
  PushHost,
  PushMutationGuard,
  PushOwner,
  PushPreferences,
  PushRegistration,
  PushTarget,
} from './contracts.js'
import type { PushDelivery } from './delivery.js'
import { createCustomPushSource } from './delivery-core.js'
import { validatePushSubscription } from './endpoint.js'
import type { PushRegistry } from './registry.js'

/** Trusted per-Gateway binding; authorization is freshly loaded from durable device storage. */
export interface PushGatewayOriginBinding {
  readonly scopeId: string
  readonly origin: string
  readonly authorizedDevices: () => Promise<readonly PersistentDeviceAuthorization[]>
}

/** Optional APNs lane wired into PushGatewayCoordinator; Task 7 owns config I/O and serialization. */
export interface PushGatewayApnsCoordinator {
  readonly configStore: ApnsConfigStore
  readonly registry: ApnsRegistry
  readonly delivery: ApnsDelivery
  readonly sender: ApnsSender
  readonly runWithConfiguration: <T>(run: (value: ApnsConfig | undefined) => Promise<T>) => Promise<T>
}

/** Authenticated Gateway facade; ownership fields are derived by trusted server code. */
export interface PushGatewayService {
  /** Attaches one exact scope/origin lane and returns its idempotent detach disposer. */
  attachOrigin?(binding: PushGatewayOriginBinding): () => void
  /** Persistently removes notification state after a durable device-auth removal. */
  invalidateDevices?(scopeId: string, deviceIds: readonly string[]): Promise<void>
  /** Explicit desktop-admin key reset; does not mutate pairing/device authorization. */
  reset?(): Promise<void>
  config(owner: PushOwner, installationId: string): Promise<PushConfig>
  enroll(owner: PushOwner, input: PushEnrollment): Promise<PushEnrollmentResult>
  preferences(
    owner: PushOwner,
    installationId: string,
    value: PushPreferences,
    guard: PushMutationGuard,
  ): Promise<PushRegistration>
  /** No generation is an unconditional owner disable; ifGeneration is stale-attempt cleanup only. */
  disable(owner: PushOwner, installationId: string, ifGeneration?: number): Promise<void>
  /** Explicit logout disables persistent consent before the session is cleared. */
  logout(owner: PushOwner): Promise<void>
  /** Resolves only an owned, still-valid opaque reference. */
  test(owner: PushOwner, installationId: string): Promise<void>
  notifyCustom?(input: PushCustomNotification): Promise<PushCustomNotificationResult>
  resolve(owner: PushOwner, reference: string): Promise<PushTarget | undefined>
  apnsConfig?(owner: PushOwner, installationId: string): Promise<ApnsConfigView>
  apnsEnroll?(owner: PushOwner, input: ApnsEnrollment): Promise<ApnsEnrollmentResult>
  apnsRefreshToken?(owner: PushOwner, input: ApnsTokenInput): Promise<{ registration: ApnsRegistrationView }>
  apnsPreferences?(
    owner: PushOwner,
    installationId: string,
    value: PushPreferences,
    guard: PushMutationGuard,
  ): Promise<ApnsRegistrationView>
  apnsDisable?(owner: PushOwner, installationId: string, ifGeneration?: number, ifOwnerGeneration?: number): Promise<void>
  apnsTest?(owner: PushOwner, installationId: string): Promise<void>
}

interface BoundOrigin {
  readonly binding: PushGatewayOriginBinding
  readonly dispose: () => void
  detachApns: (() => void) | undefined
}

/** One service shared by every Gateway while each Gateway owns a separate auth/origin attachment. */
export class PushGatewayCoordinator implements PushGatewayService {
  private readonly origins = new Map<string, BoundOrigin>()
  private closed = false

  constructor(
    private readonly host: PushHost,
    private readonly registry: PushRegistry,
    private readonly delivery: PushDelivery,
    private apns?: PushGatewayApnsCoordinator,
  ) {}

  get hasApns(): boolean {
    return this.apns !== undefined
  }

  /** Install an initialized APNs lane without replacing any live Web Push origin. */
  attachApns(apns: PushGatewayApnsCoordinator): void {
    if (this.closed || this.apns !== undefined) throw new Error('push_unavailable')
    const attached: BoundOrigin[] = []
    try {
      for (const row of this.origins.values()) {
        row.detachApns = apns.delivery.attachOrigin(row.binding)
        attached.push(row)
      }
      this.apns = apns
    } catch (error) {
      for (const row of attached) {
        try { row.detachApns?.() } catch { /* Continue unwinding the APNs lane only. */ }
        row.detachApns = undefined
      }
      throw error
    }
  }

  attachOrigin(binding: PushGatewayOriginBinding): () => void {
    if (this.closed) return () => undefined
    if (!binding.scopeId || !binding.origin) throw new Error('push_origin_invalid')
    let parsed: URL
    try { parsed = new URL(binding.origin) } catch { throw new Error('push_origin_invalid') }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin !== binding.origin
      || parsed.username !== '' || parsed.password !== '' || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
      throw new Error('push_origin_invalid')
    }
    const id = JSON.stringify([binding.scopeId, binding.origin])
    if (this.origins.has(id)) throw new Error('push_origin_already_attached')
    const detachDelivery = this.delivery.attachOrigin(binding)
    let detachApns: (() => void) | undefined
    if (this.apns) {
      try {
        detachApns = this.apns.delivery.attachOrigin(binding)
      } catch (error) {
        try { detachDelivery() } catch { /* Best-effort unwind of acquired Web Push binding. */ }
        throw error
      }
    }
    let active = true
    const dispose = (): void => {
      if (!active) return
      active = false
      if (this.origins.get(id) === row) this.origins.delete(id)
      let firstError: unknown
      try { detachDelivery() } catch (error) { firstError = error }
      try { row.detachApns?.() } catch (error) { firstError ??= error }
      if (firstError !== undefined) throw firstError
    }
    const row: BoundOrigin = { binding, dispose, detachApns }
    this.origins.set(id, row)
    return dispose
  }

  async invalidateDevices(scopeId: string, deviceIds: readonly string[]): Promise<void> {
    const tasks: Promise<void>[] = [Promise.resolve().then(() => this.delivery.invalidateDevices(scopeId, deviceIds))]
    if (this.apns) {
      const apnsDelivery = this.apns.delivery
      tasks.push(Promise.resolve().then(() => apnsDelivery.invalidateDevices(scopeId, deviceIds)))
    }
    const results = await Promise.allSettled(tasks)
    const rejected = results.find((item): item is PromiseRejectedResult => item.status === 'rejected')
    if (rejected) throw rejected.reason
  }

  async reset(): Promise<void> {
    await this.registry.resetKeys()
  }

  async config(owner: PushOwner, installationId: string): Promise<PushConfig> {
    await this.authorize(owner)
    const config = await this.registry.config(owner, installationId)
    return { ...config, available: config.available && this.host.available }
  }

  async enroll(owner: PushOwner, input: PushEnrollment): Promise<PushEnrollmentResult> {
    if (!this.host.available) throw new Error('push_unavailable')
    await this.authorize(owner)
    let subscription
    try { subscription = validatePushSubscription(input.subscription) }
    catch (error) {
      throw new Error(error instanceof TypeError && error.message === 'push_provider_unsupported'
        ? 'push_provider_unsupported' : 'push_subscription_invalid')
    }
    return this.registry.upsert(owner, { ...input, subscription })
  }

  async preferences(
    owner: PushOwner,
    installationId: string,
    value: PushPreferences,
    guard: PushMutationGuard,
  ): Promise<PushRegistration> {
    await this.authorize(owner)
    return this.registry.preferences({ ...owner, installationId }, value, guard)
  }

  async disable(owner: PushOwner, installationId: string, ifGeneration?: number): Promise<void> {
    await this.authorize(owner)
    await this.registry.disable({ ...owner, installationId }, ifGeneration)
  }

  async logout(owner: PushOwner): Promise<void> {
    // The facade owns APNs withdrawal when this invocation starts Web-only.
    const apns = this.apns
    await this.authorize(owner)
    const tasks: Promise<void>[] = [Promise.resolve().then(() => this.registry.disableOwner(owner))]
    if (apns) {
      tasks.push(Promise.resolve().then(() => apns.runWithConfiguration(() => apns.registry.logout(owner))))
    }
    const results = await Promise.allSettled(tasks)
    const rejected = results.find((item): item is PromiseRejectedResult => item.status === 'rejected')
    if (rejected) throw rejected.reason
  }

  async test(owner: PushOwner, installationId: string): Promise<void> {
    if (!this.host.available) throw new Error('push_unavailable')
    await this.authorize(owner)
    await this.delivery.test({ ...owner, installationId })
  }

  async notifyCustom(input: PushCustomNotification): Promise<PushCustomNotificationResult> {
    if (!this.host.available) throw new Error('push_unavailable')
    if (!this.apns) return await this.delivery.notifyCustom(input)
    const source = createCustomPushSource(input, Date.now())
    const apnsDelivery = this.apns.delivery
    const [web, apns] = await Promise.allSettled([
      Promise.resolve().then(() => this.delivery.admitCustom(source)),
      Promise.resolve().then(() => apnsDelivery.admitCustom(structuredClone(source))),
    ])
    if (web.status === 'fulfilled' && apns.status === 'fulfilled') {
      return { queued: web.value.queued + apns.value.queued, expiresAt: source.expiresAt }
    }
    if (web.status === 'fulfilled') return { queued: web.value.queued, expiresAt: source.expiresAt }
    if (apns.status === 'fulfilled') return { queued: apns.value.queued, expiresAt: source.expiresAt }
    throw web.reason
  }

  async resolve(owner: PushOwner, reference: string, waitForApns?: () => Promise<boolean>): Promise<PushTarget | undefined> {
    if (!this.host.available || !await this.authorize(owner, true)) return undefined
    let webTarget: PushTarget | undefined
    try { webTarget = await this.delivery.resolve(owner, reference) } catch { webTarget = undefined }
    if (webTarget !== undefined) return webTarget
    if (!this.apns && waitForApns !== undefined) {
      if (!await waitForApns() || this.closed || !this.host.available || !await this.authorize(owner, true)) return undefined
    }
    if (this.closed || !this.apns) return undefined
    try { return await this.apns.delivery.resolve(owner, reference) } catch { return undefined }
  }

  async apnsConfig(owner: PushOwner, installationId: string): Promise<ApnsConfigView> {
    await this.authorize(owner)
    if (!this.apns) return { available: false, configured: false, ownerGeneration: 0 }
    const apns = this.apns
    return apns.runWithConfiguration(async activeConfig => {
      const config = await apns.registry.config(owner, installationId, activeConfig)
      return { ...config, available: config.available && this.host.available }
    })
  }

  async apnsEnroll(owner: PushOwner, input: ApnsEnrollment): Promise<ApnsEnrollmentResult> {
    if (!this.host.available || !this.apns) throw new Error('push_unavailable')
    const apns = this.apns
    await this.authorize(owner)
    return apns.runWithConfiguration(async activeConfig => {
      if (!this.host.available || !activeConfig) throw new Error('push_unavailable')
      await this.authorize(owner)
      return apns.registry.upsert(owner, input, activeConfig)
    })
  }

  async apnsRefreshToken(owner: PushOwner, input: ApnsTokenInput): Promise<{ registration: ApnsRegistrationView }> {
    if (!this.host.available || !this.apns) throw new Error('push_unavailable')
    const apns = this.apns
    await this.authorize(owner)
    return apns.runWithConfiguration(async activeConfig => {
      if (!this.host.available || !activeConfig) throw new Error('push_unavailable')
      await this.authorize(owner)
      const registration = await apns.registry.refreshToken(owner, input, activeConfig)
      return { registration }
    })
  }

  async apnsPreferences(
    owner: PushOwner,
    installationId: string,
    value: PushPreferences,
    guard: PushMutationGuard,
  ): Promise<ApnsRegistrationView> {
    await this.authorize(owner)
    if (!this.apns) throw new Error('push_unavailable')
    const apns = this.apns
    return apns.runWithConfiguration(async activeConfig => {
      if (!this.host.available || !activeConfig) throw new Error('push_unavailable')
      await this.authorize(owner)
      return apns.registry.preferences({ ...owner, installationId }, value, guard, activeConfig)
    })
  }

  async apnsDisable(owner: PushOwner, installationId: string, ifGeneration?: number, ifOwnerGeneration?: number): Promise<void> {
    await this.authorize(owner)
    if (!this.apns) throw new Error('push_unavailable')
    const apns = this.apns
    await apns.runWithConfiguration(async () => {
      await this.authorize(owner)
      await apns.registry.disable({ ...owner, installationId }, ifGeneration, ifOwnerGeneration)
    })
  }

  async apnsTest(owner: PushOwner, installationId: string): Promise<void> {
    if (!this.host.available || !this.apns) throw new Error('push_unavailable')
    await this.authorize(owner)
    await this.apns.delivery.test({ ...owner, installationId })
  }

  /** Close only this service's origin attachments; its owning plugin closes shared Delivery/Host/Registry. */
  close(): void {
    if (this.closed) return
    this.closed = true
    const rows = [...this.origins.values()]
    this.origins.clear()
    for (const row of rows) {
      try { row.dispose() } catch { /* Best-effort teardown across origins. */ }
    }
  }

  private async authorize(owner: PushOwner, neutralMissing = false): Promise<boolean> {
    const row = this.origins.get(JSON.stringify([owner.scopeId, owner.origin]))
    if (!row) {
      if (neutralMissing) return false
      throw new Error('push_unavailable')
    }
    let devices: readonly PersistentDeviceAuthorization[]
    try { devices = await row.binding.authorizedDevices() } catch { throw new Error('push_unavailable') }
    if (!devices.some(device => device.id === owner.deviceId && device.expiresAt > Date.now())) {
      if (neutralMissing) return false
      throw new Error('push_unauthorized')
    }
    return true
  }
}
