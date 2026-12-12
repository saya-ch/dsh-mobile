import type { PushLocale, PushPreferences } from './contracts.js'

export type ApnsEnvironment = 'sandbox' | 'production'
export type ApnsAdminEnvironment = 'auto' | ApnsEnvironment
export interface ApnsAdminUpdate {
  readonly teamId: string
  readonly keyId: string
  readonly bundleId: string
  readonly environment: ApnsAdminEnvironment
  readonly p8PrivateKey?: string
}
export interface ApnsAdminStatus {
  readonly configured: boolean
  readonly teamId?: string
  readonly keyId?: string
  readonly bundleId?: string
  readonly environment?: ApnsAdminEnvironment
  readonly hasPrivateKey: boolean
}
export type ApnsAdminErrorCode = 'apns_config_invalid' | 'apns_private_key_required' | 'apns_private_key_invalid' | 'apns_admin_unavailable'

/** Safe across the Host/Browser boundary; never wraps a raw provider, crypto or filesystem error. */
export class ApnsAdminError extends Error {
  constructor(readonly code: ApnsAdminErrorCode) {
    super(code)
    this.name = 'ApnsAdminError'
  }
}

export interface ApnsTokenInput {
  readonly installationId: string
  readonly deviceToken: string
  readonly bundleId: string
  readonly environment: ApnsEnvironment
}
export interface ApnsEnrollment extends ApnsTokenInput {
  readonly locale: PushLocale
  readonly preferences: PushPreferences
}
export type ApnsRepairReason = 'apns_environment_mismatch' | 'apns_bad_device_token' | 'apns_token_not_for_topic'
  | 'apns_provider_token_invalid' | 'apns_configuration_changed'
export interface ApnsRegistrationView {
  readonly generation: number
  readonly preferences: PushPreferences
  readonly enabled: boolean
  readonly health: 'ready' | 'repair-required'
  readonly tokenDigest: string
  readonly environment: ApnsEnvironment
  readonly error?: ApnsRepairReason
}
export interface ApnsConfigView {
  readonly available: boolean
  readonly configured: boolean
  readonly ownerGeneration: number
  readonly registration?: ApnsRegistrationView
}
export interface ApnsEnrollmentResult {
  readonly ownerGeneration: number
  readonly registration: ApnsRegistrationView
}
