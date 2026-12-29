import type { ZodType } from 'zod'

export type PushCategory = 'question' | 'plan' | 'approval' | 'response' | 'goal' | 'failure' | 'test'
export type PushPreferences = Readonly<Record<Exclude<PushCategory, 'test'>, boolean>>
export type PushProvider = 'apple' | 'fcm'
/** The locales the push pipeline ships. One source of truth for the type and the guard. */
export const PUSH_LOCALES = ['en', 'zh-CN', 'it', 'ja', 'ko', 'es', 'fr', 'de'] as const
export type PushLocale = typeof PUSH_LOCALES[number]

const PUSH_LOCALE_SET: ReadonlySet<string> = new Set(PUSH_LOCALES)

export function isPushLocale(value: unknown): value is PushLocale {
  return typeof value === 'string' && PUSH_LOCALE_SET.has(value)
}

export interface VapidKeys { readonly publicKey: string; readonly privateKey: string }
export interface PushMutationGuard { readonly ownerGeneration: number; readonly registrationGeneration: number }
export interface PushSource {
  readonly sourceId: string
  readonly sessionId: string
  readonly targetSessionId: string
  readonly category: Exclude<PushCategory, 'test'>
  readonly createdAt: number
  readonly expiresAt: number
  readonly lifetime: 'live' | 'projected' | 'committed'
  readonly turn?: number
  readonly callId?: string
  readonly goal?: { readonly id: string; readonly revision: number }
  /** Host-plugin supplied lock-screen text. */
  readonly custom?: { readonly title: string; readonly body: string }
}
export interface PushOwner { readonly scopeId: string; readonly deviceId: string; readonly origin: string }
export interface PushRecipientKey extends PushOwner { readonly installationId: string }
export function sameOwner(a: PushOwner, b: PushOwner): boolean {
  return a.scopeId === b.scopeId && a.deviceId === b.deviceId && a.origin === b.origin
}
export function sameKey(a: PushRecipientKey, b: PushRecipientKey): boolean {
  return sameOwner(a, b) && a.installationId === b.installationId
}
export interface PushSubscriptionData {
  readonly endpoint: string
  readonly keys: { readonly p256dh: string; readonly auth: string }
}
export interface PushRegistration extends PushRecipientKey {
  readonly subscription: PushSubscriptionData
  readonly locale: PushLocale
  readonly preferences: PushPreferences
  readonly generation: number
  readonly keyFingerprint: string
  readonly enabled: boolean
  readonly health: 'ready' | 'suspended' | 'repair-required'
}
/**
 * A Chrome (FCM) subscription the push provider retired with 404/410. It is kept beside the
 * version-1 snapshot, never inside it, so every earlier build still loads that file. The same
 * owner may not enroll the subscription again until a Repair removes it.
 */
export interface PushRetiredSubscription extends PushRecipientKey {
  /** sha256 hex of `JSON.stringify([canonicalEndpoint, keys.p256dh, keys.auth])`. */
  readonly fingerprint: string
  readonly retiredAt: number
}
export interface PushIntent {
  readonly id: string
  readonly key: PushRecipientKey
  readonly source: PushSource
  readonly ownerGeneration: number
  readonly recipientGeneration: number
  readonly attempts: number
  readonly nextAttemptAt: number
}
export interface PushReceipt { readonly sourceId: string; readonly key: PushRecipientKey; readonly recipientGeneration: number; readonly expiresAt: number }
export interface PushTapReference { readonly reference: string; readonly key: PushRecipientKey; readonly source: PushSource; readonly expiresAt: number }
export interface PushCustomNotification {
  readonly sessionId: string
  readonly title: string
  readonly body: string
  readonly category?: Exclude<PushCategory, 'test'>
  readonly expiresAt?: number
}
export interface PushCustomNotificationResult { readonly queued: number; readonly expiresAt: number }
export interface PushSnapshot {
  readonly version: 1
  readonly keys?: VapidKeys & { readonly fingerprint: string }
  readonly ownerGenerations: readonly (PushOwner & { readonly generation: number })[]
  readonly ownerGenerationFloor?: number
  readonly registrations: readonly PushRegistration[]
  readonly pending: readonly PushIntent[]
  readonly receipts: readonly PushReceipt[]
  readonly references: readonly PushTapReference[]
}
export interface PushTarget { readonly sessionId: string; readonly interaction: 'current' | 'resolved' }
export type PushReconcileResult = 'eligible' | 'stale' | 'unverifiable'
export interface PushHost {
  readonly available: boolean
  subscribe(onSource: (source: PushSource) => void, onChange: (sessionId: string) => void): () => void
  reconcile(source: PushSource): Promise<PushReconcileResult>
  eligible(source: PushSource): Promise<boolean>
  /** Checks stored Session existence via a read-only public observation; never creates or wakes an Agent. */
  sessionExists(sessionId: string): Promise<boolean>
  resolveTarget(source: PushSource): Promise<PushTarget | undefined>
  close(): Promise<void>
}
export interface PushEnrollment extends PushMutationGuard {
  readonly installationId: string
  readonly subscription: PushSubscriptionData
  readonly locale: PushLocale
  readonly preferences: PushPreferences
  readonly keyFingerprint: string
}
export interface PushEnrollmentResult { readonly registration: PushRegistration; readonly mutationGeneration?: number }
export interface PushConfig {
  readonly available: boolean
  readonly publicKey?: string
  readonly keyFingerprint?: string
  /** Reconciliation only: present for the requesting owner's FCM registration. */
  readonly subscriptionFingerprint?: string
  /** The requesting owner's retired Chrome subscriptions (same device and origin), at most 4; absent when there are none. */
  readonly retiredSubscriptionFingerprints?: readonly string[]
  readonly installationId: string
  readonly ownerGeneration: number
  readonly registrationGeneration: number
  readonly status: 'disabled' | 'enabled' | 'suspended' | 'repair-required'
  readonly preferences: PushPreferences
}

export const REQUEST_SETTLE_MS = 250
export const OUTCOME_COALESCE_MS = 1_000
export const ATTENTION_TTL_MS = 300_000
export const OUTCOME_TTL_MS = 1_800_000
export const MAX_REGISTRATIONS_PER_DEVICE = 4
export const MAX_REGISTRATIONS_PER_SCOPE = 256
export const MAX_PENDING_PER_SCOPE = 256
export const MAX_CONCURRENT_SENDS = 4
export const MAX_ATTEMPTS = 3
export const ATTEMPT_TIMEOUT_MS = 10_000
export const MAX_PUSH_BODY_BYTES = 16_384
export const MAX_PAYLOAD_BYTES = 3_072
export const MOBILE_PUSH_WORKER_SCOPE = '/mobile-access/push/worker/'
export const MOBILE_PUSH_WORKER_SCRIPT = `${MOBILE_PUSH_WORKER_SCOPE}sw.js`

export interface PublicInboxLike {
  readonly nextTurn?: readonly unknown[]
  readonly nextStep?: readonly unknown[]
}
export interface PublicAgentLike {
  readonly id: string
  readonly session?: { readonly id?: string; readonly header?: { readonly parentSession?: string; readonly origin?: 'subagent' } }
  readonly inbox?: PublicInboxLike
}
export interface PublicProjectionDefinition<State = unknown, Wire = unknown> {
  readonly key: string
  readonly stateSchema: ZodType<State>
  init(header: unknown, inheritedEventCount: number): State
  apply(state: State, event: unknown): State
  readonly wire: { readonly viewSchema: ZodType<Wire>; readonly view: (state: State) => Wire }
  readonly stateVersion: number
}
export interface PublicProjectionSnapshot {
  readonly asOfSeq: number
  readonly values: Record<string, unknown>
  readonly meta?: Readonly<Partial<Record<string, { readonly error: boolean }>>>
}
export interface PublicSessionObservation {
  readonly source: 'live' | 'prepared'
  readonly projections?: PublicProjectionSnapshot
  [Symbol.dispose](): void
}
export interface PublicEventContext {
  on(event: string, listener: (...args: any[]) => unknown, options?: boolean | { readonly prepend?: boolean; readonly global?: boolean }): (() => void) | void
  /**
   * Optional public service lookup. Absent on runtimes that predate it, and optional in the
   * structural type, so a context built without it still satisfies `ContextLike`.
   */
  get?: (name: string) => unknown
  userQuestions?: Record<string, unknown>
  approval?: Record<string, unknown>
  sessionProjections?: {
    stateOf?: (session: unknown, key: string) => unknown
    snapshot?: (session: unknown) => PublicProjectionSnapshot
    register?: <State, Wire>(definition: PublicProjectionDefinition<State, Wire>) => () => void
  }
  sessionQuery?: {
    observeSession?: (id: string, options: { readonly projectionMode: 'all'; readonly signal?: AbortSignal }) => Promise<PublicSessionObservation>
  }
  agents?: {
    get?: (id: string) => PublicAgentLike | undefined
    list?: () => PublicAgentLike[]
    roots?: () => PublicAgentLike[]
    isOwnedBy?: (id: string, owner: PublicAgentLike) => boolean
  }
}
/**
 * The optional public subagent runtime (`ctx.get('subagents')`). Both methods accept only the
 * exact live Agent from the registry. `rootOf` is synchronous and throws when the caller has no
 * active runtime owner; `waitForTreeWork` is async, so the same fault rejects its Promise instead
 * of throwing. It resolves once every progressing descendant has settled; its boolean reports
 * whether work was joined, never whether the root may notify.
 */
export interface PublicSubagentsLike {
  readonly rootOf?: (agent: PublicAgentLike) => PublicAgentLike
  readonly waitForTreeWork?: (root: PublicAgentLike) => Promise<boolean>
}
/** Public structural context keeps the adapter optional on older DSH runtimes. */
export type ContextLike = PublicEventContext
