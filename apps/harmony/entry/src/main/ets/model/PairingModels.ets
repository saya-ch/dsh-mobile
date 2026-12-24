import { GatewayOrigin, isPublicDocumentPath, normalizedDisplayName, normalizeOrigin } from '../security/GatewayPolicy'

export type DeviceStatus = 'UNKNOWN' | 'REACHABLE' | 'UNREACHABLE' | 'REVOKED' | 'EXPIRED'

export class PairedDevice {
  instanceId: string
  installationId: string | null
  deviceId: string
  displayName: string
  origin: GatewayOrigin
  deviceToken: string
  expiresAt: number
  caPem: string
  lastDocumentPath: string
  status: DeviceStatus

  constructor(instanceId: string, installationId: string | null, deviceId: string, displayName: string,
    origin: GatewayOrigin, deviceToken: string, expiresAt: number, caPem: string,
    lastDocumentPath: string, status: DeviceStatus) {
    this.instanceId = instanceId
    this.installationId = installationId
    this.deviceId = deviceId
    this.displayName = displayName
    this.origin = origin
    this.deviceToken = deviceToken
    this.expiresAt = expiresAt
    this.caPem = caPem
    this.lastDocumentPath = lastDocumentPath
    this.status = status
  }
}

export function copyDevice(device: PairedDevice): PairedDevice {
  return new PairedDevice(device.instanceId, device.installationId, device.deviceId, device.displayName,
    device.origin, device.deviceToken, device.expiresAt, device.caPem, device.lastDocumentPath, device.status)
}

interface StoredDevice {
  instanceId: string
  installationId: string | null
  deviceId: string
  displayName: string
  origin: string
  deviceToken: string
  expiresAt: number
  caPem: string
  lastDocumentPath: string
  status: DeviceStatus
}

/** Persist only the canonical origin string, not its derived host/port fields. */
export function encodeDevices(devices: PairedDevice[]): string {
  const rows: StoredDevice[] = []
  for (const device of devices) {
    rows.push({
      instanceId: device.instanceId,
      installationId: device.installationId,
      deviceId: device.deviceId,
      displayName: device.displayName,
      origin: device.origin.serialized,
      deviceToken: device.deviceToken,
      expiresAt: device.expiresAt,
      caPem: device.caPem,
      lastDocumentPath: device.lastDocumentPath,
      status: device.status,
    })
  }
  return JSON.stringify(rows)
}

/** Validate decrypted data before it can supply a destination or credential. */
export function decodeDevice(value: Object): PairedDevice | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const row: Record<string, Object> = value as Record<string, Object>
  if (typeof row.instanceId !== 'string' || !/^[a-f0-9]{64}$/.test(row.instanceId) ||
    typeof row.deviceId !== 'string' || !/^[a-f0-9]{32}$/.test(row.deviceId) ||
    typeof row.deviceToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(row.deviceToken) ||
    typeof row.displayName !== 'string' || normalizedDisplayName(row.displayName) !== row.displayName ||
    typeof row.origin !== 'string' ||
    typeof row.expiresAt !== 'number' || !Number.isSafeInteger(row.expiresAt) || row.expiresAt <= 0 ||
    typeof row.caPem !== 'string' || typeof row.lastDocumentPath !== 'string' ||
    typeof row.status !== 'string' || ['UNKNOWN', 'REACHABLE', 'UNREACHABLE', 'REVOKED', 'EXPIRED'].indexOf(row.status) < 0) return null
  const origin: GatewayOrigin | null = normalizeOrigin(row.origin)
  if (origin === null || origin.serialized !== row.origin) return null
  let installationId: string | null = null
  if (row.installationId !== undefined && row.installationId !== null) {
    if (typeof row.installationId !== 'string' || !/^[a-f0-9]{64}$/.test(row.installationId)) return null
    installationId = row.installationId
  }
  return new PairedDevice(row.instanceId, installationId, row.deviceId, row.displayName,
    origin, row.deviceToken, row.expiresAt, row.caPem, safeDocumentPath(row.lastDocumentPath), row.status as DeviceStatus)
}

export function deviceKey(device: PairedDevice): string {
  return device.instanceId
}

export function deviceUsable(device: PairedDevice, now: number): boolean {
  return device.status !== 'REVOKED' && device.status !== 'EXPIRED' && device.expiresAt > now
}

export function sameCredential(left: PairedDevice, right: PairedDevice): boolean {
  return deviceKey(left) === deviceKey(right) && left.deviceId === right.deviceId &&
    left.deviceToken === right.deviceToken && left.origin.serialized === right.origin.serialized && left.caPem === right.caPem
}

export function safeDocumentPath(raw: string): string {
  if (raw.length > 4096 || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\') || /[\u0000-\u0020\u007f]/.test(raw)) return '/'
  const path: string = raw.split('#')[0].split('?')[0]
  if (!isPublicDocumentPath(path)) return '/'
  return raw
}
