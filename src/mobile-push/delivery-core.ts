import { randomUUID } from 'node:crypto'
import { OUTCOME_TTL_MS, type PushCustomNotification, type PushIntent, type PushReceipt, type PushRecipientKey, type PushSource, type PushTapReference } from './contracts.js'

export const RETRY_BACKOFF_MS = [1_000, 5_000] as const
export const MAX_RECEIPTS_PER_SCOPE = 1_024
export const MAX_REFERENCES_PER_SCOPE = 1_024
export const MAX_TEST_QUEUE = 64
export const TEST_RATE_LIMIT_MS = 60_000

export function boundedSnapshot<S extends {
  pending: readonly PushIntent[]; receipts: readonly PushReceipt[]; references: readonly PushTapReference[]
}>(snapshot: S, now: number): S {
  return {
    ...snapshot,
    pending: snapshot.pending.filter(item => item.source.expiresAt > now),
    receipts: snapshot.receipts.filter(item => item.expiresAt > now),
    references: snapshot.references.filter(item => item.expiresAt > now),
  }
}

export function sourceId(source: PushSource, key: PushRecipientKey): string {
  return `${source.sourceId}\u0000${JSON.stringify([key.scopeId, key.deviceId, key.origin, key.installationId])}`
}

export function notificationText(value: unknown, maximum: number, label: string): string {
  if (typeof value !== 'string') throw new TypeError(`push_${label}_invalid`)
  const text = value.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim()
  if (text.length === 0 || text.length > maximum) throw new TypeError(`push_${label}_invalid`)
  return text
}

export function createCustomPushSource(input: PushCustomNotification, now: number): PushSource {
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
  if (sessionId === '' || sessionId.length > 4_096) throw new TypeError('push_session_id_invalid')
  const title = notificationText(input.title, 80, 'title')
  const body = notificationText(input.body, 200, 'body')
  const category = input.category ?? 'response'
  if (!['question', 'plan', 'approval', 'response', 'goal', 'failure'].includes(category)) throw new TypeError('push_category_invalid')
  const maximumExpiry = now + OUTCOME_TTL_MS
  if (input.expiresAt !== undefined && (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now)) throw new TypeError('push_expiry_invalid')
  return {
    sourceId: `custom:${randomUUID()}`, sessionId, targetSessionId: sessionId, category,
    createdAt: now, expiresAt: Math.min(input.expiresAt ?? maximumExpiry, maximumExpiry),
    lifetime: 'committed', custom: { title, body },
  }
}

export type DeliveryGuard = 'allowed' | 'denied' | 'unverifiable'

/** An allowed read only authorizes the same live, usable recipient across both async checks. */
export async function guardDeliveryIntent(checks: {
  isCurrent: () => boolean
  readRecipient: () => string | undefined
  checkSource: () => Promise<DeliveryGuard>
  checkAuthorization: () => Promise<DeliveryGuard>
}): Promise<DeliveryGuard> {
  try {
    if (!checks.isCurrent()) return 'denied'
    const stamp = checks.readRecipient()
    if (stamp === undefined) return 'denied'
    const source = await checks.checkSource()
    if (source !== 'allowed') return source
    if (!checks.isCurrent() || checks.readRecipient() !== stamp) return 'denied'
    const authorization = await checks.checkAuthorization()
    if (authorization !== 'allowed') return authorization
    return checks.isCurrent() && checks.readRecipient() === stamp ? 'allowed' : 'denied'
  } catch { return 'unverifiable' }
}
