import { createHash, createPrivateKey } from 'node:crypto'
import { ApnsAdminError, type ApnsAdminStatus, type ApnsAdminUpdate } from './apns-contracts.js'
import { deleteApnsPrivateFile, readApnsPrivateFile, writeApnsPrivateFile } from './apns-private-io.js'

export type ApnsConfig = Readonly<Required<ApnsAdminUpdate> & { version: 1 }>

const adminKeys = ['teamId', 'keyId', 'bundleId', 'environment', 'p8PrivateKey'] as const
const MAX_CONFIG_BYTES = 16 * 1024

function normalizeKey(value: unknown): string {
  if (typeof value !== 'string' || value.length > 4_096) throw new ApnsAdminError('apns_private_key_invalid')
  const pem = value.trim().replace(/\r\n/gu, '\n')
  if (!/^-----BEGIN PRIVATE KEY-----\n(?:[A-Za-z0-9+/]+\n)*[A-Za-z0-9+/]+={0,2}\n-----END PRIVATE KEY-----$/u.test(pem)) {
    throw new ApnsAdminError('apns_private_key_invalid')
  }
  try {
    const key = createPrivateKey(pem)
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error()
    return key.export({ type: 'pkcs8', format: 'pem' }).toString()
  } catch { throw new ApnsAdminError('apns_private_key_invalid') }
}

function parseConfig(input: unknown, stored: boolean, previous?: ApnsConfig): ApnsConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ApnsAdminError('apns_config_invalid')
  const keys = Object.keys(input)
  const { version, teamId, keyId, bundleId, environment, p8PrivateKey } = input as Record<string, unknown>
  if (keys.some(key => !(adminKeys as readonly string[]).includes(key) && !(stored && key === 'version'))
    || adminKeys.slice(0, 4).some(key => !keys.includes(key))
    || (stored && (!keys.includes('version') || version !== 1 || !keys.includes('p8PrivateKey')))
    || typeof teamId !== 'string' || !/^[A-Za-z0-9]{10}$/u.test(teamId)
    || typeof keyId !== 'string' || !/^[A-Za-z0-9]{10}$/u.test(keyId)
    || typeof bundleId !== 'string' || bundleId.length > 255 || !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/u.test(bundleId)
    || (environment !== 'auto' && environment !== 'sandbox' && environment !== 'production')) throw new ApnsAdminError('apns_config_invalid')
  // Only an omitted or empty update preserves the old key; other malformed input never does.
  const key = !stored && (!keys.includes('p8PrivateKey') || p8PrivateKey === '') ? previous?.p8PrivateKey : p8PrivateKey
  if (key === undefined || key === '') throw new ApnsAdminError('apns_private_key_required')
  return { version: 1, teamId, keyId, bundleId, environment, p8PrivateKey: normalizeKey(key) }
}

export function prepareApnsConfig(input: ApnsAdminUpdate, previous?: ApnsConfig): ApnsConfig {
  return parseConfig(input, false, previous)
}

export function describeApnsConfig(config?: ApnsConfig): ApnsAdminStatus {
  if (!config) return { configured: false, hasPrivateKey: false }
  const { teamId, keyId, bundleId, environment } = config
  return { configured: true, teamId, keyId, bundleId, environment, hasPrivateKey: true }
}

export function apnsConfigFingerprint(config: ApnsConfig): string {
  return createHash('sha256').update(JSON.stringify([config.teamId, config.keyId, config.bundleId])).digest('hex')
}

export class ApnsConfigStore {
  constructor(readonly file: string) {}

  async load(): Promise<ApnsConfig | undefined> {
    const content = await readApnsPrivateFile(this.file, MAX_CONFIG_BYTES)
    if (content === undefined) return undefined
    try { return parseConfig(JSON.parse(content), true) } catch { throw new ApnsAdminError('apns_admin_unavailable') }
  }

  async save(config: ApnsConfig): Promise<void> {
    const validated = parseConfig(config, true)
    await writeApnsPrivateFile(this.file, `${JSON.stringify(validated)}\n`, MAX_CONFIG_BYTES)
  }

  delete(): Promise<void> { return deleteApnsPrivateFile(this.file) }
}
