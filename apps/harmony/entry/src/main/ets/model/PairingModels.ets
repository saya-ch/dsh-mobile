import { GatewayOrigin, isPublicDocumentPath } from '../security/GatewayPolicy'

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
