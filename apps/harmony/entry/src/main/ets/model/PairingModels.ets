import { GatewayOrigin } from '../security/GatewayPolicy'

export type DeviceStatus = 'UNKNOWN' | 'REACHABLE' | 'UNREACHABLE' | 'REVOKED' | 'EXPIRED'

export interface PairedDevice {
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
  if (path.split('/').some((part) => part === '.' || part === '..')) return '/'
  if (path === '/mobile-access' || path.startsWith('/mobile-access/')) return '/'
  return raw
}
