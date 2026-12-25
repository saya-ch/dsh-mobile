import { AccessMode, GatewayOrigin, isPublicDocumentPath, isRemoteCandidate, normalizedDisplayName, normalizeOrigin } from '../security/GatewayPolicy'

export type DeviceStatus = 'UNKNOWN' | 'REACHABLE' | 'UNREACHABLE' | 'REVOKED' | 'EXPIRED'

export type RelativeTimeUnit = 'now' | 'minutes' | 'hours' | 'days' | 'never'

export interface RelativeTime {
  unit: RelativeTimeUnit
  value: number
}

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
  mode: AccessMode
  requiresCa: boolean
  lastConnectedAt: number

  constructor(instanceId: string, installationId: string | null, deviceId: string, displayName: string,
    origin: GatewayOrigin, deviceToken: string, expiresAt: number, caPem: string,
    lastDocumentPath: string, status: DeviceStatus,
    mode: AccessMode = 'LAN', requiresCa: boolean = false, lastConnectedAt: number = 0) {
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
    this.mode = mode
    this.requiresCa = requiresCa
    this.lastConnectedAt = lastConnectedAt
  }
}

export function copyDevice(device: PairedDevice): PairedDevice {
  return new PairedDevice(device.instanceId, device.installationId, device.deviceId, device.displayName,
    device.origin, device.deviceToken, device.expiresAt, device.caPem, device.lastDocumentPath, device.status,
    device.mode, device.requiresCa, device.lastConnectedAt)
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
  mode: AccessMode
  requiresCa: boolean
  lastConnectedAt: number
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
      mode: device.mode,
      requiresCa: device.requiresCa,
      lastConnectedAt: device.lastConnectedAt,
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
  let mode: AccessMode = isRemoteCandidate(origin.host) ? 'REMOTE' : 'LAN'
  if (row.mode !== undefined) {
    if (row.mode !== 'LAN' && row.mode !== 'REMOTE') return null
    mode = row.mode as AccessMode
  }
  let requiresCa: boolean = row.caPem.length > 0
  if (row.requiresCa !== undefined) {
    if (typeof row.requiresCa !== 'boolean') return null
    requiresCa = row.requiresCa
  }
  if (requiresCa && row.caPem.length === 0) return null
  let lastConnectedAt: number = 0
  if (row.lastConnectedAt !== undefined) {
    if (typeof row.lastConnectedAt !== 'number' || !Number.isSafeInteger(row.lastConnectedAt) || row.lastConnectedAt < 0) {
      return null
    }
    lastConnectedAt = row.lastConnectedAt
  }
  return new PairedDevice(row.instanceId, installationId, row.deviceId, row.displayName,
    origin, row.deviceToken, row.expiresAt, row.caPem, safeDocumentPath(row.lastDocumentPath), row.status as DeviceStatus,
    mode, requiresCa, lastConnectedAt)
}

export function deviceKey(device: PairedDevice): string {
  return device.mode + ':' + device.instanceId
}

export function deviceUsable(device: PairedDevice, now: number): boolean {
  return device.status !== 'REVOKED' && device.status !== 'EXPIRED' && device.expiresAt > now
}

export function sameCredential(left: PairedDevice, right: PairedDevice): boolean {
  return deviceKey(left) === deviceKey(right) && left.deviceId === right.deviceId &&
    left.deviceToken === right.deviceToken && left.origin.serialized === right.origin.serialized &&
    left.caPem === right.caPem && left.mode === right.mode && left.requiresCa === right.requiresCa
}

function indexByKey(devices: PairedDevice[], key: string): number {
  for (let index: number = 0; index < devices.length; index++) {
    if (deviceKey(devices[index]) === key) return index
  }
  return -1
}

export function canMoveUp(devices: PairedDevice[], key: string): boolean {
  return indexByKey(devices, key) > 0
}

export function canMoveToTop(devices: PairedDevice[], key: string): boolean {
  return indexByKey(devices, key) > 1
}

export function moveDeviceUp(devices: PairedDevice[], key: string): PairedDevice[] {
  const index: number = indexByKey(devices, key)
  if (index <= 0) return devices.slice()
  const next: PairedDevice[] = devices.slice()
  const item: PairedDevice = next.splice(index, 1)[0]
  next.splice(index - 1, 0, item)
  return next
}

export function moveDeviceToTop(devices: PairedDevice[], key: string): PairedDevice[] {
  const index: number = indexByKey(devices, key)
  if (index <= 0) return devices.slice()
  const next: PairedDevice[] = devices.slice()
  const item: PairedDevice = next.splice(index, 1)[0]
  next.unshift(item)
  return next
}

export function renameDevice(devices: PairedDevice[], key: string, rawName: string): PairedDevice[] | null {
  const validName: string | null = normalizedDisplayName(rawName)
  if (validName === null) return null
  const next: PairedDevice[] = []
  for (const device of devices) {
    if (deviceKey(device) === key) {
      const updated: PairedDevice = copyDevice(device)
      updated.displayName = validName
      next.push(updated)
    } else {
      next.push(device)
    }
  }
  return next
}

export function selectStartupDevice(devices: PairedDevice[], lastDeviceKey: string, now: number): PairedDevice | null {
  if (lastDeviceKey.length > 0) {
    for (const device of devices) {
      if (deviceKey(device) === lastDeviceKey && deviceUsable(device, now)) {
        return device
      }
    }
  }
  let best: PairedDevice | null = null
  for (const device of devices) {
    if (!deviceUsable(device, now) || device.lastConnectedAt <= 0) continue
    if (best === null || device.lastConnectedAt > best.lastConnectedAt) {
      best = device
    }
  }
  return best
}

export function canAdoptNewOrigin(existing: PairedDevice, targetOrigin: GatewayOrigin, now: number): boolean {
  return existing.origin.serialized !== targetOrigin.serialized && deviceUsable(existing, now)
}

export function classifyRelativeTime(timestamp: number, now: number): RelativeTime {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) {
    return { unit: 'never', value: 0 }
  }
  const diffMs: number = Math.max(0, now - timestamp)
  if (diffMs < 60000) return { unit: 'now', value: 0 }
  if (diffMs < 3600000) return { unit: 'minutes', value: Math.floor(diffMs / 60000) }
  if (diffMs < 86400000) return { unit: 'hours', value: Math.floor(diffMs / 3600000) }
  return { unit: 'days', value: Math.floor(diffMs / 86400000) }
}

export function safeDocumentPath(raw: string): string {
  if (raw.length > 4096 || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\') || /[\u0000-\u0020\u007f]/.test(raw)) return '/'
  const path: string = raw.split('#')[0].split('?')[0]
  if (!isPublicDocumentPath(path)) return '/'
  return raw
}
