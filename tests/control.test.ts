import { lstat, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  FollowingMobileAccessRuntime,
  JsonMobileAccessControlStore,
  MobileAccessGatewayController,
  MobileAccessReconfigurationError,
  type MobileAccessControlState,
  type MobileAccessControlStore,
  type MobileAccessRuntime,
} from '../src/control.js'
import * as privateFiles from '../src/private-file.js'
import { execFileText } from '../src/exec-file.js'

const temporaryDirectories: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

async function controlFile(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-control-'))
  temporaryDirectories.push(directory)
  return join(directory, 'nested', 'control.json')
}

class MemoryControlStore implements MobileAccessControlStore {
  readonly saved: MobileAccessControlState[] = []
  failNextSave: Error | undefined

  constructor(public state: MobileAccessControlState) {}

  async load(): Promise<MobileAccessControlState> {
    return { ...this.state }
  }

  async save(state: MobileAccessControlState): Promise<void> {
    if (this.failNextSave !== undefined) {
      const error = this.failNextSave
      this.failNextSave = undefined
      throw error
    }
    this.state = { ...state }
    this.saved.push({ ...state })
  }
}

function runtime(close: () => void | Promise<void> = () => {}): MobileAccessRuntime {
  return { close: async () => close() }
}

describe('mobile-access configuration lifecycle', () => {
  it('does not classify an uninitialized controller as a partial configuration change', async () => {
    const controller = new MobileAccessGatewayController(new MemoryControlStore({ version: 1, enabled: false }), async () => runtime())
    const change = vi.fn(async () => {})
    const result = controller.reconfigure(change, async () => {})
    await expect(result).rejects.toThrow('not initialized')
    await expect(result).rejects.not.toBeInstanceOf(MobileAccessReconfigurationError)
    expect(change).not.toHaveBeenCalled()
    await controller.close()
  })

  it('keeps an unsuccessfully stopped runtime owned and reports recovery as required', async () => {
    let closes = 0
    const controller = new MobileAccessGatewayController(new MemoryControlStore({ version: 1, enabled: true }), async () => runtime(() => {
      if (++closes === 1) throw new Error('Owned close failure')
    }))
    await controller.initialize()
    const change = vi.fn(async () => {})
    await expect(controller.reconfigure(change, async () => {})).rejects.toMatchObject({ recovered: false })
    expect(change).not.toHaveBeenCalled()
    expect(controller.isRunning()).toBe(true)
    await controller.close()
    expect(closes).toBe(2)
  })

  it('does not enable or rewrite the preference of a stopped listener', async () => {
    const store = new MemoryControlStore({ version: 1, enabled: false })
    const start = vi.fn(async () => runtime())
    const controller = new MobileAccessGatewayController(store, start)
    await controller.initialize()
    await expect(controller.reconfigure(async () => 'saved', async () => {})).resolves.toEqual({ value: 'saved', running: false })
    expect(start).not.toHaveBeenCalled()
    expect(store.saved).toEqual([])
    await controller.close()
  })

  it('serializes a held configuration with toggles and drains it before shutdown', async () => {
    const store = new MemoryControlStore({ version: 1, enabled: true })
    const events: string[] = []
    let starts = 0
    const controller = new MobileAccessGatewayController(store, async () => {
      const id = ++starts
      events.push(`start:${id}`)
      return runtime(() => { events.push(`close:${id}`) })
    })
    await controller.initialize()
    const entered = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const change = controller.reconfigure(async () => { events.push('change'); entered.resolve(); await held.promise }, async () => {})
    await entered.promise
    const stop = controller.setRunning(false)
    let closed = false
    const closing = controller.close().then(() => { closed = true })
    await Promise.resolve()
    expect(closed).toBe(false)
    expect(events).toEqual(['start:1', 'close:1', 'change'])
    held.resolve()
    await Promise.all([change, stop, closing])
    expect(events).toEqual(['start:1', 'close:1', 'change', 'start:2', 'close:2'])
    expect(store.saved).toEqual([{ version: 1, enabled: false }])
  })

  it('restores before restarting after a rejected change and preserves the enabled preference', async () => {
    const store = new MemoryControlStore({ version: 1, enabled: true })
    const events: string[] = []
    const controller = new MobileAccessGatewayController(store, async () => {
      events.push('start')
      return runtime(() => { events.push('stop') })
    })
    await controller.initialize()
    await expect(controller.reconfigure(async () => { throw new Error('write rejected') }, async () => { events.push('restore') }))
      .rejects.toMatchObject({ recovered: true })
    expect(events).toEqual(['start', 'stop', 'restore', 'start'])
    expect(store.saved).toEqual([])
    expect(controller.isRunning()).toBe(true)
    await controller.close()
  })

  it('reports failed recovery and leaves no running candidate', async () => {
    const store = new MemoryControlStore({ version: 1, enabled: true })
    const controller = new MobileAccessGatewayController(store, async () => runtime())
    await controller.initialize()
    const result = controller.reconfigure(async () => { throw new Error('write rejected') }, async () => { throw new Error('restore rejected') })
    await expect(result).rejects.toBeInstanceOf(MobileAccessReconfigurationError)
    await expect(result).rejects.toMatchObject({ recovered: false })
    expect(controller.isRunning()).toBe(false)
    expect(store.saved).toEqual([])
    await controller.close()
  })
})

describe('mobile-access control state', () => {
  it('uses the installation default only for a missing file and persists a disabled restart', async () => {
    const file = await controlFile()
    const store = new JsonMobileAccessControlStore(file, true)

    await expect(store.load()).resolves.toEqual({ version: 1, enabled: true })
    await store.save({ version: 1, enabled: false })
    await expect(new JsonMobileAccessControlStore(file, true).load()).resolves.toEqual({ version: 1, enabled: false })

    const initiallyOff = await controlFile()
    await expect(new JsonMobileAccessControlStore(initiallyOff, false).load())
      .resolves.toEqual({ version: 1, enabled: false })
  })

  it('accepts a control file an editor saved with a byte-order mark', async () => {
    // `save` never writes a BOM, but this file is small, documented and meant to be
    // editable, and a Windows editor adds one on save. JSON.parse rejects it, which
    // took the whole store down over an invisible character. One report arrived
    // exactly that way: `Unexpected token '\\ufeff'` from this load.
    const file = await controlFile()
    // Create the directory the way the store does; controlFile() only names it.
    await new JsonMobileAccessControlStore(file, false).save({ version: 1, enabled: true })
    await writeFile(file, '\uFEFF{"version":1,"enabled":false}\n')
    await expect(new JsonMobileAccessControlStore(file, false).load())
      .resolves.toEqual({ version: 1, enabled: false })
    // The BOM is tolerated, not ignored wholesale: real junk is still not parsed. But it is quarantined
    // and the store falls back to "off", because this file gates whether the whole mobile runtime starts —
    // refusing here would leave the plugin unable to activate at all.
    await writeFile(file, '\uFEFFnot json')
    const warnings: Array<{ code?: string; message: string }> = []
    const capture = (warning: Error & { code?: string }): void => { warnings.push(warning) }
    process.on('warning', capture)
    try {
      await expect(new JsonMobileAccessControlStore(file, false).load())
        .resolves.toEqual({ version: 1, enabled: false })
      // `process.emitWarning` delivers on a later tick.
      await new Promise(resolve => { setImmediate(resolve) })
    } finally {
      process.off('warning', capture)
    }
    expect(warnings.some(warning => warning.code === 'DSH_MOBILE_CONTROL_STATE_CORRUPT')).toBe(true)
    // The damaged file is kept beside the original rather than discarded.
    const { readdir } = await import('node:fs/promises')
    const { basename, dirname } = await import('node:path')
    const siblings = await readdir(dirname(file))
    expect(siblings.some(name => name.startsWith(`${basename(file)}.corrupt-`))).toBe(true)
  })

  it('falls back to off when damaged, not to the configured default', async () => {
    // `initiallyEnabled` describes a file that was never written. A file that existed and then became
    // unreadable is a different case: the person had made a decision, and honouring the default instead
    // would let a damaged file turn mobile access on against that decision — a fail-open path.
    const file = await controlFile()
    await new JsonMobileAccessControlStore(file, true).save({ version: 1, enabled: false })
    await writeFile(file, '\uFEFFnot json')
    await expect(new JsonMobileAccessControlStore(file, true).load())
      .resolves.toEqual({ version: 1, enabled: false })
  })

  it('answers the same on a second load of a quarantined file', async () => {
    // Activation loads the control state twice. Quarantining renames the file away, so without writing the
    // fallback back the second load found no file, took the ENOENT branch and returned `initiallyEnabled` —
    // a different answer for the same state. With `initiallyEnabled: true` that was actively worse than the
    // damage: activation then decided LAN setup was required and failed.
    const file = await controlFile()
    const store = new JsonMobileAccessControlStore(file, true)
    await store.save({ version: 1, enabled: true })
    await writeFile(file, '\uFEFFnot json')

    await expect(store.load()).resolves.toEqual({ version: 1, enabled: false })
    // The same store, loading again: the answer must not change.
    await expect(store.load()).resolves.toEqual({ version: 1, enabled: false })
    // And a fresh store over the rewritten file agrees, which is what the next start sees.
    await expect(new JsonMobileAccessControlStore(file, true).load())
      .resolves.toEqual({ version: 1, enabled: false })
  })

  it('keeps access off on restart when rewriting the damaged preference fails', async () => {
    const file = await controlFile()
    const warn = vi.fn()
    const store = new JsonMobileAccessControlStore(file, true, { warn })
    await store.save({ version: 1, enabled: false })
    const damaged = Buffer.from([0xff, 0xfe, 0, 0x7b])
    await writeFile(file, damaged)
    vi.spyOn(store, 'save').mockRejectedValueOnce(new Error('fixture write failure'))

    await expect(store.load()).resolves.toEqual({ version: 1, enabled: false })
    expect(warn).toHaveBeenCalledWith('%s', expect.stringContaining('fixture write failure'))
    await expect(new JsonMobileAccessControlStore(file, true).load()).resolves.toEqual({ version: 1, enabled: false })
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 1, enabled: false })
    const copies = (await readdir(dirname(file))).filter(name => name.startsWith('control.json.corrupt-'))
    expect(copies.length).toBeGreaterThan(0)
    for (const copy of copies) expect(await readFile(join(dirname(file), copy))).toEqual(damaged)
  })

  it('leaves a damaged preference untouched when the private backup cannot be prepared', async () => {
    const file = await controlFile()
    const store = new JsonMobileAccessControlStore(file, true)
    await store.save({ version: 1, enabled: false })
    await writeFile(file, 'broken')
    const restrict = privateFiles.restrictPrivateFile
    vi.spyOn(privateFiles, 'restrictPrivateFile').mockImplementation(async path => {
      if (path.includes('.corrupt-')) throw new Error('fixture backup ACL failure')
      await restrict(path)
    })
    await expect(store.load()).rejects.toThrow('could not be quarantined')
    expect(await readFile(file, 'utf8')).toBe('broken')
    expect(await readdir(dirname(file))).toEqual(['control.json'])
  })

  it.each([
    ['{"version":2,"enabled":true}', 'version'],
    ['{"version":1,"enabled":"off"}', 'enabled'],
    ['{"version":1,"enabled":false,"extra":true}', 'unexpected fields'],
  ])('preserves unsupported but valid JSON without resetting the preference (%s)', async (body, reason) => {
    const file = await controlFile()
    const store = new JsonMobileAccessControlStore(file, false)
    await store.save({ version: 1, enabled: false })
    await writeFile(file, body)
    await expect(new JsonMobileAccessControlStore(file, true).load()).rejects.toThrow(`unsupported format (${reason})`)
    expect(await readFile(file, 'utf8')).toBe(body)
  })

  it('persists disabled state when an absent provider would otherwise start by default', async () => {
    const file = await controlFile()
    const store = new JsonMobileAccessControlStore(file, true)
    const prepared = await store.disableIfPresent()
    expect(prepared).toEqual({ version: 1, enabled: false })
    expect(Object.isFrozen(prepared)).toBe(true)
    await expect(store.load()).resolves.toEqual({ version: 1, enabled: false })
  })

  it('prepares an absent already-disabled preference without creating a file', async () => {
    const file = await controlFile()
    const store = new JsonMobileAccessControlStore(file, false)
    const permissions = vi.spyOn(privateFiles, 'restrictPrivateFile')
    await expect(store.disableIfPresent()).resolves.toEqual({ version: 1, enabled: false })
    await expect(lstat(file)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(permissions).not.toHaveBeenCalled()
  })

  it('does not replace an existing preference when private temporary-file preparation fails', async () => {
    const file = await controlFile()
    const store = new JsonMobileAccessControlStore(file, false)
    await store.save({ version: 1, enabled: true })
    const original = await readFile(file)
    const failure = new Error('fixture ACL failure')
    const permissions = vi.spyOn(privateFiles, 'restrictPrivateFile').mockRejectedValueOnce(failure)
    await expect(store.disableIfPresent()).rejects.toBe(failure)
    expect(permissions).toHaveBeenCalledWith(expect.stringMatching(/\.control\.json\.[a-f0-9]+\.tmp$/u))
    expect(await readFile(file)).toEqual(original)
    expect(await readdir(dirname(file))).toEqual(['control.json'])
  })

  it('does not expose a new preference when private temporary-file preparation fails', async () => {
    const file = await controlFile()
    const store = new JsonMobileAccessControlStore(file, true)
    const failure = new Error('fixture ACL failure')
    vi.spyOn(privateFiles, 'restrictPrivateFile').mockRejectedValueOnce(failure)
    await expect(store.disableIfPresent()).rejects.toBe(failure)
    await expect(lstat(file)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readdir(dirname(file))).toEqual([])
  })

  it('retains the temporary file permissions after promotion without another ACL operation', async () => {
    const file = await controlFile()
    const store = new JsonMobileAccessControlStore(file, false)
    const permissions = vi.spyOn(privateFiles, 'restrictPrivateFile')
    await store.save({ version: 1, enabled: false })
    expect(permissions).toHaveBeenCalledOnce()
    expect(permissions).toHaveBeenCalledWith(expect.stringMatching(/\.control\.json\.[a-f0-9]+\.tmp$/u))
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 1, enabled: false })
    if (process.platform === 'win32') {
      const systemRoot = process.env.SystemRoot ?? process.env.WINDIR
      if (systemRoot === undefined || !win32.isAbsolute(systemRoot)) throw new Error('Windows fixture system directory is unavailable')
      const icacls = win32.join(systemRoot, 'System32', 'icacls.exe')
      const { stdout } = await execFileText(icacls, [file], { timeout: 10_000 })
      // The state file inherits the exact user/SYSTEM/Administrators entries from its hardened parent
      // directory, so inherited flags are expected while untrusted principals must never appear.
      expect(/Everyone|Authenticated Users|BUILTIN\\Users|CodexSandboxUsers/iu.test(stdout)).toBe(false)
      const { stdout: parentAcl } = await execFileText(icacls, [dirname(file)], { timeout: 10_000 })
      expect(/\(I\)|Everyone|Authenticated Users|BUILTIN\\Users|CodexSandboxUsers/iu.test(parentAcl)).toBe(false)
    } else expect((await stat(file)).mode & 0o777).toBe(0o600)
  })
})

describe('MobileAccessGatewayController', () => {
  it('starts by default, persists false, and stays stopped after restart', async () => {
    const file = await controlFile()
    const start = vi.fn(async () => {
      return runtime()
    })
    const first = new MobileAccessGatewayController(new JsonMobileAccessControlStore(file, true), start)

    await first.initialize()
    expect(first.isRunning()).toBe(true)
    await first.setRunning(false)
    expect(first.isRunning()).toBe(false)
    expect(start).toHaveBeenCalledOnce()
    await first.close()

    const secondStart = vi.fn(async () => runtime())
    const second = new MobileAccessGatewayController(new JsonMobileAccessControlStore(file, true), secondStart)
    await second.initialize()
    expect(second.isRunning()).toBe(false)
    expect(secondStart).not.toHaveBeenCalled()
    await second.close()
  })

  it('serializes concurrent transitions in request order', async () => {
    const events: string[] = []
    const store = new MemoryControlStore({ version: 1, enabled: false })
    const controller = new MobileAccessGatewayController(store, async () => {
      events.push('start')
      return runtime(() => { events.push('stop') })
    })
    await controller.initialize()

    const enable = controller.setRunning(true).then(() => { events.push('enabled') })
    const disable = controller.setRunning(false).then(() => { events.push('disabled') })
    await Promise.all([enable, disable])

    expect(events).toEqual(['start', 'enabled', 'stop', 'disabled'])
    expect(store.saved).toEqual([
      { version: 1, enabled: true },
      { version: 1, enabled: false },
    ])
    expect(controller.isRunning()).toBe(false)
    await controller.close()
  })

  it('keeps false state and disk unchanged when start fails', async () => {
    const store = new MemoryControlStore({ version: 1, enabled: false })
    const controller = new MobileAccessGatewayController(store, () => Promise.reject(new Error('bind failed')))
    await controller.initialize()

    await expect(controller.setRunning(true)).rejects.toThrow('bind failed')
    expect(controller.isRunning()).toBe(false)
    expect(store.saved).toEqual([])
    expect(store.state.enabled).toBe(false)
    await controller.close()
  })

  it('closes a newly started runtime when persisting enablement fails', async () => {
    const store = new MemoryControlStore({ version: 1, enabled: false })
    const close = vi.fn()
    const controller = new MobileAccessGatewayController(store, async () => runtime(close))
    await controller.initialize()
    store.failNextSave = new Error('disk full')

    await expect(controller.setRunning(true)).rejects.toThrow('disk full')
    expect(close).toHaveBeenCalledOnce()
    expect(controller.isRunning()).toBe(false)
    expect(store.state.enabled).toBe(false)
    await controller.close()
  })

  it('restarts the old true state when persisting disablement fails', async () => {
    const store = new MemoryControlStore({ version: 1, enabled: true })
    const close = vi.fn()
    const start = vi.fn(async () => runtime(close))
    const controller = new MobileAccessGatewayController(store, start)
    await controller.initialize()
    store.failNextSave = new Error('disk full')

    await expect(controller.setRunning(false)).rejects.toThrow('disk full')
    expect(start).toHaveBeenCalledTimes(2)
    expect(close).toHaveBeenCalledOnce()
    expect(controller.isRunning()).toBe(true)
    expect(store.state.enabled).toBe(true)
    await controller.close()
  })

  it('does not persist false during owner teardown', async () => {
    const store = new MemoryControlStore({ version: 1, enabled: true })
    const close = vi.fn()
    const controller = new MobileAccessGatewayController(store, async () => runtime(close))
    await controller.initialize()

    await controller.close()
    expect(close).toHaveBeenCalledOnce()
    expect(store.saved).toEqual([])
    expect(store.state.enabled).toBe(true)
    await expect(controller.setRunning(false)).rejects.toThrow(/closing/)
  })
})

describe('FollowingMobileAccessRuntime', () => {
  it('keeps the current runtime until the selected LAN address changes', async () => {
    const events: string[] = []
    let selected = '192.168.1.20/24'
    const following = new FollowingMobileAccessRuntime(async () => {
      const key = selected
      return {
        key,
        start: async () => {
          events.push(`start:${key}`)
          return runtime(() => { events.push(`stop:${key}`) })
        },
      }
    }, error => { throw error })

    await following.initialize()
    await following.refresh()
    selected = '192.168.43.12/24'
    await following.refresh()
    await following.close()

    expect(events).toEqual([
      'start:192.168.1.20/24',
      'stop:192.168.1.20/24',
      'start:192.168.43.12/24',
      'stop:192.168.43.12/24',
    ])
  })

  it('retries a replacement that failed after the old address disappeared', async () => {
    const events: string[] = []
    let selected = 'old'
    let failReplacement = true
    const following = new FollowingMobileAccessRuntime(async () => {
      const key = selected
      return {
        key,
        start: async () => {
          events.push(`start:${key}`)
          if (key === 'new' && failReplacement) {
            failReplacement = false
            throw new Error('address not ready')
          }
          return runtime(() => { events.push(`stop:${key}`) })
        },
      }
    }, error => { throw error })

    await following.initialize()
    selected = 'new'
    await expect(following.refresh()).rejects.toThrow('address not ready')
    await following.refresh()
    await following.close()

    expect(events).toEqual(['start:old', 'stop:old', 'start:new', 'start:new', 'stop:new'])
  })

  it('recovers through beginPolling when the first selection is down', async () => {
    const events: string[] = []
    let networkUp = false
    const errors: unknown[] = []
    const following = new FollowingMobileAccessRuntime(async () => {
      if (!networkUp) throw new Error('saved LAN interface "WLAN 3" is not connected')
      return {
        key: 'up',
        start: async () => {
          events.push('start:up')
          return runtime(() => { events.push('stop:up') })
        },
      }
    }, error => { errors.push(error) })

    // Boot path: initial selection fails, poller stays armed instead of throwing.
    following.beginPolling(10)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(events).toEqual([])
    expect(errors.length).toBeGreaterThan(0)

    // The saved interface returns: the next poll starts the gateway on its own.
    networkUp = true
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(events).toEqual(['start:up'])
    await following.close()
    expect(events).toEqual(['start:up', 'stop:up'])
  })

  it('polls on the configured interval without overlapping and stops after close', async () => {
    vi.useFakeTimers()
    try {
      let selections = 0
      let inFlight = 0
      let maxInFlight = 0
      let release: (() => void) | undefined
      const following = new FollowingMobileAccessRuntime(async () => {
        selections++
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        if (selections === 2) await new Promise<void>(resolve => { release = resolve })
        inFlight--
        return { key: 'same', start: async () => runtime() }
      }, error => { throw error })

      await following.initialize(1_000)
      expect(selections).toBe(1)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(selections).toBe(2)
      // The slow poll is still running; advancing time must not start another probe.
      await vi.advanceTimersByTimeAsync(5_000)
      expect(selections).toBe(2)
      if (release === undefined) throw new Error('slow poll not started')
      release()
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(selections).toBe(3)
      expect(maxInFlight).toBe(1)
      await following.close()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(selections).toBe(3)
    } finally { vi.useRealTimers() }
  })

  it('backs off repeated refresh failures and returns to the base interval after recovery', async () => {
    vi.useFakeTimers()
    try {
      let probes = 0
      let fail = true
      const errors: unknown[] = []
      const successes: number[] = []
      const following = new FollowingMobileAccessRuntime(async () => {
        probes++
        if (fail) throw new Error('network down')
        return { key: 'up', start: async () => runtime() }
      }, error => { errors.push(error) }, () => { successes.push(probes) })

      following.beginPolling(100)
      await vi.advanceTimersByTimeAsync(99)
      expect(probes).toBe(0)
      await vi.advanceTimersByTimeAsync(1) // t=100 first failure; next delay doubles to 200
      expect(probes).toBe(1)
      expect(errors).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(199)
      expect(probes).toBe(1)
      await vi.advanceTimersByTimeAsync(1) // t=300 second failure; delay doubles to 400
      expect(probes).toBe(2)
      await vi.advanceTimersByTimeAsync(399)
      expect(probes).toBe(2)
      await vi.advanceTimersByTimeAsync(1) // t=700 third failure; delay stays capped at 400
      expect(probes).toBe(3)
      fail = false
      await vi.advanceTimersByTimeAsync(399)
      expect(probes).toBe(3)
      await vi.advanceTimersByTimeAsync(1) // t=1100 success resets to the base interval
      expect(probes).toBe(4)
      expect(successes).toEqual([4])
      await vi.advanceTimersByTimeAsync(100)
      expect(probes).toBe(5)
      await following.close()
    } finally { vi.useRealTimers() }
  })
})
