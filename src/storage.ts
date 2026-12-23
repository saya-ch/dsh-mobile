import { parseJsonText } from './json-file.js'
import { randomBytes } from 'node:crypto'
import { lstat, mkdir, readFile, rename } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  inheritPrivateFileProtection,
  preparePrivateDirectoryMutation,
  promotePrivateFileProtection,
  restrictPrivateDirectory,
  restrictPrivateFile,
} from './private-file.js'
import { writePrivateStateDurably } from './durable-state.js'

/** Harden the state directory once on Windows; temporary files then inherit its ACL instead of spawning icacls each save. */
export const PRIVATE_STATE_WRITE_HOOKS = {
  prepareDirectory: (directory: string): Promise<void> =>
    process.platform === 'win32' ? restrictPrivateDirectory(directory, { recursive: false }) : Promise.resolve(),
  verifyDirectory: async (directory: string): Promise<void> => {
    if (process.platform === 'win32') await preparePrivateDirectoryMutation(directory)
  },
  inheritTemporary: (temporary: string): Promise<() => void> => inheritPrivateFileProtection(temporary),
  promoteTemporary: (temporary: string, file: string): Promise<void> => promotePrivateFileProtection(temporary, file),
}

/** Persistent record containing only a digest of the long-lived device credential. */
export interface StoredDevice {
  readonly id: string
  readonly label: string
  readonly tokenDigest: string
  readonly createdAt: number
  readonly expiresAt: number
  readonly lastSeenAt: number
  /** Native pairing identity bound to this credential; older records omit it. */
  readonly nativeInstanceId?: string
  /** Legacy tombstone accepted on load; AccessController removes it during initialization. */
  readonly revokedAt?: number
  /**
   * What the device is, from its user-agent at pairing time (`iPhone · Safari`).
   *
   * Optional because records written before this existed have none, and because an absent
   * or unparsable user-agent is not a reason to refuse a pairing.
   */
  readonly client?: string
}

/** Versioned device state. Raw device and Session credentials are never members. */
export interface DeviceSnapshot {
  readonly version: 1 | 2
  readonly devices: readonly StoredDevice[]
}

/** Persistence seam for device-token digests and revocation metadata. */
export interface DeviceStore {
  /** Read either supported version without assigning identities to legacy rows. */
  load(): Promise<DeviceSnapshot>
  /** Validate and persist version 2, retaining any credential identity bindings. */
  save(snapshot: DeviceSnapshot): Promise<void>
}

const deviceStoreGenerations = new WeakMap<DeviceStore, number>()

/** Bumped by built-in stores on every save so authorization caches notice direct writes immediately. */
export function deviceStoreGeneration(store: DeviceStore): number {
  return deviceStoreGenerations.get(store) ?? 0
}

function bumpDeviceStoreGeneration(store: DeviceStore): void {
  deviceStoreGenerations.set(store, deviceStoreGeneration(store) + 1)
}

function assertInteger(value: unknown, name: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`device state ${name} must be a non-negative integer`)
  }
}

function parseDevice(value: unknown): StoredDevice {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('device state contains an invalid device')
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string' || !/^[a-f\d]{32}$/u.test(record.id)) throw new Error('device state contains an invalid id')
  if (typeof record.label !== 'string' || record.label.length < 1 || record.label.length > 64 || /[\u0000-\u001f\u007f]/u.test(record.label)) {
    throw new Error('device state contains an invalid label')
  }
  if (typeof record.tokenDigest !== 'string' || !/^[a-f\d]{64}$/u.test(record.tokenDigest)) {
    throw new Error('device state contains an invalid credential digest')
  }
  if (record.nativeInstanceId !== undefined
    && (typeof record.nativeInstanceId !== 'string' || !/^[a-f\d]{64}$/u.test(record.nativeInstanceId))) {
    throw new Error('device state contains an invalid native instance id')
  }
  assertInteger(record.createdAt, 'createdAt')
  assertInteger(record.expiresAt, 'expiresAt')
  assertInteger(record.lastSeenAt, 'lastSeenAt')
  if (record.revokedAt !== undefined) assertInteger(record.revokedAt, 'revokedAt')
  if (record.expiresAt <= record.createdAt) {
    throw new Error('device state contains inconsistent timestamps (expiresAt must be after createdAt)')
  }
  if (record.lastSeenAt < record.createdAt) {
    throw new Error('device state contains inconsistent timestamps (lastSeenAt precedes createdAt)')
  }
  return Object.freeze({
    id: record.id,
    label: record.label,
    tokenDigest: record.tokenDigest,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    lastSeenAt: record.lastSeenAt,
    ...(record.nativeInstanceId === undefined ? {} : { nativeInstanceId: record.nativeInstanceId }),
    ...(record.revokedAt === undefined ? {} : { revokedAt: record.revokedAt }),
  })
}

/** Validate durable data before it can authorize a device. */
export function parseDeviceSnapshot(value: unknown, maximumDevices = 256): DeviceSnapshot {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('device state must be an object')
  const snapshot = value as Record<string, unknown>
  if ((snapshot.version !== 1 && snapshot.version !== 2)
    || !Array.isArray(snapshot.devices) || snapshot.devices.length > maximumDevices) {
    throw new Error('device state has an unsupported version or device count')
  }
  const devices = snapshot.devices.map(parseDevice)
  if (new Set(devices.map(device => device.id)).size !== devices.length
    || new Set(devices.map(device => device.tokenDigest)).size !== devices.length) {
    throw new Error('device state contains duplicate device identities')
  }
  return Object.freeze({ version: snapshot.version, devices: Object.freeze(devices) })
}

function snapshotForSave(snapshot: DeviceSnapshot, maximumDevices?: number): DeviceSnapshot {
  const validated = parseDeviceSnapshot(snapshot, maximumDevices)
  return Object.freeze({ version: 2, devices: validated.devices })
}

/**
 * Where a store reports something the person needs to know.
 *
 * `process.emitWarning` alone is not enough: the plugin's own log is a Cordis exporter, so a Node warning
 * never reaches it, and the Desktop keeps only a short stderr tail. A quarantined state file means every
 * paired device has to pair again, which the person will notice — they have to be told why.
 */
export interface StoreReporter {
  warn(form: string, ...args: unknown[]): void
}

/** Atomic JSON implementation with symlink refusal and owner-only file creation. */
export class JsonDeviceStore implements DeviceStore {
  constructor(
    private readonly file: string,
    private readonly maximumDevices = 256,
    private readonly reporter?: StoreReporter,
  ) {}

  async load(): Promise<DeviceSnapshot> {
    let stat
    try {
      stat = await lstat(this.file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze({ version: 1, devices: Object.freeze([]) })
      throw error
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) {
      throw new Error('device state must be a regular file no larger than 1 MiB')
    }
    await restrictPrivateFile(this.file)
    // Reading is separated from parsing on purpose. A read error is not evidence that the file is damaged:
    // an antivirus scan, a backup agent or a concurrent writer can hold it for a moment, and treating that
    // as corruption would move a perfectly healthy file aside and discard every working pairing. Only a
    // file that was read and then failed to parse is quarantined.
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      throw new Error('device state could not be read', { cause: error })
    }
    let parsed: unknown
    try {
      parsed = parseJsonText(raw) as unknown
    } catch (error) {
      // A corrupt state file must not take the whole plugin down. Every route, channel and the panel
      // start from this store, and the endpoint that could reset it is served by the gateway that this
      // failure prevents from starting — so refusing here leaves the user with a plugin that will not
      // activate and no way to recover from inside it.
      //
      // Starting from "no devices paired" is fail-closed, not fail-open: this file holds only token
      // digests, so an empty list matches no token and grants no access, and pairing again requires a
      // fresh window opened from the desktop's loopback. The damaged file is kept beside the original
      // rather than deleted, so the state that was lost can still be inspected.
      // A unique suffix, not a timestamp: two quarantines in the same millisecond would otherwise rename
      // onto the same path and the second would overwrite the first damaged copy.
      const quarantined = `${this.file}.corrupt-${randomBytes(6).toString('hex')}`
      try {
        // Restricted before it is moved: if this fails, the file is still at its own path and nothing
        // has been lost. Doing it after the rename would mean a failed restriction leaves the state gone and
        // a world-readable copy behind.
        await restrictPrivateFile(this.file)
        await rename(this.file, quarantined)
      } catch (quarantineError) {
        // Quarantining is what makes starting safe. If it fails, refuse to start rather than run on a
        // state nobody can explain.
        throw new Error('device state is not valid JSON and could not be quarantined', {
          cause: new AggregateError([error, quarantineError], 'device state quarantine failed'),
        })
      }
      const detail = `device state was not valid JSON and has been moved to ${quarantined}; every paired device must pair again`
      process.emitWarning(detail, { code: 'DSH_MOBILE_DEVICE_STATE_CORRUPT' })
      // The Node warning goes to stderr, which the plugin's own log never sees; the reporter is what
      // actually reaches the person reading dsh-mobile.log.
      this.reporter?.warn('%s', detail)
      // Written back so a second load sees the same answer instead of the ENOENT branch, and so the next
      // start does not quarantine the same state again.
      const empty: DeviceSnapshot = Object.freeze({ version: 1, devices: Object.freeze([]) })
      try {
        await this.save(empty)
      } catch (writeError) {
        this.reporter?.warn('%s', `the quarantined device state could not be rewritten: ${String(writeError)}`)
      }
      return empty
    }
    return parseDeviceSnapshot(parsed, this.maximumDevices)
  }

  async save(snapshot: DeviceSnapshot): Promise<void> {
    const validated = snapshotForSave(snapshot, this.maximumDevices)
    const directory = dirname(this.file)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    try {
      const current = await lstat(this.file)
      if (!current.isFile() || current.isSymbolicLink()) throw new Error('device state target must remain a regular file')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    // Durable write: the temporary file is restricted and flushed before the rename publishes it, so an
    // unclean shutdown cannot leave a zero-filled state file behind. See `writePrivateStateDurably`.
    await writePrivateStateDurably(this.file, `${JSON.stringify(validated)}\n`, restrictPrivateFile, PRIVATE_STATE_WRITE_HOOKS)
    bumpDeviceStoreGeneration(this)
  }
}

/** In-memory store useful for embedding and deterministic tests. */
export class MemoryDeviceStore implements DeviceStore {
  private snapshot: DeviceSnapshot

  constructor(initial: DeviceSnapshot = { version: 1, devices: [] }) {
    this.snapshot = parseDeviceSnapshot(initial)
  }

  async load(): Promise<DeviceSnapshot> {
    return structuredClone(this.snapshot)
  }

  async save(snapshot: DeviceSnapshot): Promise<void> {
    this.snapshot = structuredClone(snapshotForSave(snapshot))
    bumpDeviceStoreGeneration(this)
  }

  /** Return a defensive copy for assertions or administrative export. */
  inspect(): DeviceSnapshot {
    return structuredClone(this.snapshot)
  }
}
