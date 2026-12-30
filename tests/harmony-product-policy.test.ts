import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { runInNewContext } from 'node:vm'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { importArkts } from './harmony-arkts-loader.js'

interface AppVersionModule {
  APP_VERSION: string
  USER_AGENT: string
  PLATFORM_LABEL: string
}

interface ParsedBridgeMessage {
  kind: 'request' | 'event' | 'invalid'
  request?: { requestId: string; action: string; input: Record<string, unknown> }
  event?: { event: string; payload: Record<string, unknown> }
  requestId?: string
  message?: string
}

interface BridgePolicyModule {
  MAX_BRIDGE_MESSAGE_BYTES: number
  HARMONY_CAPABILITIES: string[]
  utf8ByteLength(raw: string): number
  isBridgeMessageWithinLimit(raw: string, limit?: number): boolean
  isAllowedBridgeAction(action: string): boolean
  isAllowedBridgeEvent(event: string): boolean
  isValidRgbChannel(value: unknown): boolean
  parseBridgeMessage(raw: string): ParsedBridgeMessage
  formatBridgeSuccess(requestId: string, value: Record<string, unknown>): string
  formatBridgeError(requestId: string, code: string, message: string): string
  formatKeyboardStateEvent(imeVisible: boolean, noHardwareKeyboard: boolean): string
  buildPageAdapterScript(expectedOrigin: string, capabilities: string[], maxMessageBytes: number, initToken?: string): string
}

interface LogEntry { timestamp: number; level: string; category: string; message: string }
interface ClientLogPolicyModule {
  MAX_LOG_ENTRIES: number
  MAX_LOG_MESSAGE_CHARS: number
  redactSensitive(raw: string): string
  appendLogEntry(entries: LogEntry[], entry: LogEntry, maxEntries?: number): LogEntry[]
  formatLogEntries(entries: LogEntry[]): string
}

interface AppSettings {
  theme: 'system' | 'light' | 'dark'
  language: 'system' | 'en' | 'zh_CN' | 'ja' | 'ko' | 'es' | 'fr' | 'de' | 'it'
  displayScale: number
  autoConnectLast: boolean
  lastDeviceKey: string
}
interface SettingsModelsModule {
  MIN_DISPLAY_SCALE: number
  MAX_DISPLAY_SCALE: number
  DEFAULT_DISPLAY_SCALE: number
  defaultSettings(): AppSettings
  isValidDisplayScale(value: number): boolean
  clampDisplayScale(value: number): number
  languageToSystemTag(language: AppSettings['language']): string
  encodeSettings(settings: AppSettings): string
  decodeSettings(raw: string): AppSettings
}

interface GatewayOrigin { host: string; port: number; serialized: string }
interface DiscoveredGateway { deviceName: string; origin: GatewayOrigin; instanceId: string }
interface GatewayPolicyModule {
  DISCOVERY_PROTOCOL: number
  isCpolarHost(host: string): boolean
  needsTailscaleVpnNotice(host: string): boolean
  parseManualOriginInput(raw: string): GatewayOrigin | null
  parseDiscoveryAnnouncement(raw: string, remoteAddress: string | null): DiscoveredGateway | null
  sanitizeDownloadFilename(raw: string): string
  resolveDownloadFilename(url: string, contentDisposition: string | null): string
  resolveDownloadMimeType(filename: string, reportedMime: string | null): string
}

interface DeviceModel {
  instanceId: string
  installationId: string | null
  deviceId: string
  displayName: string
  origin: GatewayOrigin
  deviceToken: string
  expiresAt: number
  caPem: string
  lastDocumentPath: string
  status: 'UNKNOWN' | 'REACHABLE' | 'UNREACHABLE' | 'REVOKED' | 'EXPIRED'
  mode: 'LAN' | 'REMOTE'
  requiresCa: boolean
  lastConnectedAt: number
}
interface PairingModelsModule {
  PairedDevice: new (...args: Array<Object | null>) => DeviceModel
  deviceKey(device: DeviceModel): string
  moveDeviceUp(devices: DeviceModel[], key: string): DeviceModel[]
  moveDeviceToTop(devices: DeviceModel[], key: string): DeviceModel[]
  renameDevice(devices: DeviceModel[], key: string, rawName: string): DeviceModel[] | null
  selectStartupDevice(devices: DeviceModel[], lastDeviceKey: string, now: number): DeviceModel | null
  canAdoptNewOrigin(existing: DeviceModel, targetOrigin: GatewayOrigin, now: number): boolean
  classifyRelativeTime(timestamp: number, now: number): { unit: string; value: number }
}

let appVersion: AppVersionModule
let bridge: BridgePolicyModule
let logPolicy: ClientLogPolicyModule
let settings: SettingsModelsModule
let gateway: GatewayPolicyModule
let pairing: PairingModelsModule

beforeAll(async () => {
  ;[appVersion, bridge, logPolicy, settings, gateway, pairing] = await Promise.all([
    importArkts('../apps/harmony/entry/src/main/ets/security/AppVersion.ets') as Promise<AppVersionModule>,
    importArkts('../apps/harmony/entry/src/main/ets/security/BridgePolicy.ets') as Promise<BridgePolicyModule>,
    importArkts('../apps/harmony/entry/src/main/ets/security/ClientLogPolicy.ets') as Promise<ClientLogPolicyModule>,
    importArkts('../apps/harmony/entry/src/main/ets/model/SettingsModels.ets') as Promise<SettingsModelsModule>,
    importArkts('../apps/harmony/entry/src/main/ets/security/GatewayPolicy.ets') as Promise<GatewayPolicyModule>,
    importArkts('../apps/harmony/entry/src/main/ets/model/PairingModels.ets') as Promise<PairingModelsModule>,
  ])
})

describe('Harmony AppVersion', () => {
  it('exposes consistent APP_VERSION, USER_AGENT, and PLATFORM_LABEL', () => {
    expect(appVersion.APP_VERSION.length).toBeGreaterThan(0)
    expect(appVersion.USER_AGENT).toBe(`DSHMobileHarmonyOS/${appVersion.APP_VERSION}`)
    expect(appVersion.PLATFORM_LABEL).toBe('HarmonyOS')
  })
})

describe('Harmony BridgePolicy', () => {
  it('restricts capabilities to the intentionally supported subset', () => {
    expect(bridge.HARMONY_CAPABILITIES).toContain('clipboard.write')
    expect(bridge.HARMONY_CAPABILITIES).toContain('auth.renew')
    expect(bridge.HARMONY_CAPABILITIES).toContain('files.save')
    for (const forbidden of [
      'clipboard.read',
      'camera.capture',
      'files.pick',
      'notification.show',
      'notification.request',
      'share',
      'files.share',
    ]) {
      expect(bridge.HARMONY_CAPABILITIES).not.toContain(forbidden)
    }
    expect(bridge.isAllowedBridgeAction('clipboard.read')).toBe(false)
    expect(bridge.isAllowedBridgeAction('camera.capture')).toBe(false)
    expect(bridge.isAllowedBridgeAction('clipboard.write')).toBe(true)
    expect(bridge.isAllowedBridgeEvent('keyboard.subscribe')).toBe(true)
    expect(bridge.isAllowedBridgeEvent('unknown.event')).toBe(false)
  })

  it('counts UTF-8 bytes accurately across ASCII, CJK, and emoji surrogate pairs', () => {
    expect(bridge.utf8ByteLength('abc')).toBe(3)
    expect(bridge.utf8ByteLength('é')).toBe(2)
    expect(bridge.utf8ByteLength('中')).toBe(3)
    expect(bridge.utf8ByteLength('😀')).toBe(4)
    expect(bridge.utf8ByteLength('a中😀')).toBe(8)
    // Lone surrogates encode to UTF-8 replacement character U+FFFD (3 bytes each).
    expect(bridge.utf8ByteLength('\ud800')).toBe(3)
    expect(bridge.utf8ByteLength('\udc00')).toBe(3)
    expect(bridge.utf8ByteLength('\ud800\ud800')).toBe(6)
    expect(bridge.utf8ByteLength('\ud800a')).toBe(4)

    expect(bridge.isBridgeMessageWithinLimit('😀😀', 8)).toBe(true)
    expect(bridge.isBridgeMessageWithinLimit('😀😀', 7)).toBe(false)
    expect(bridge.isBridgeMessageWithinLimit('\ud800\ud800\ud800', 9)).toBe(true)
    expect(bridge.isBridgeMessageWithinLimit('\ud800\ud800\ud800', 8)).toBe(false)
    expect(bridge.isBridgeMessageWithinLimit('\ud800a', 4)).toBe(true)
    expect(bridge.isBridgeMessageWithinLimit('\ud800a', 3)).toBe(false)
  })

  it('parses valid requests/events and rejects oversized, invalid version, and malformed messages', () => {
    const req = bridge.parseBridgeMessage(JSON.stringify({
      version: 1,
      requestId: 'req-1',
      action: 'clipboard.write',
      input: { text: 'hello' },
    }))
    expect(req.kind).toBe('request')
    expect(req.request).toEqual({ requestId: 'req-1', action: 'clipboard.write', input: { text: 'hello' } })

    const ev = bridge.parseBridgeMessage(JSON.stringify({
      version: 1,
      event: 'page.background',
      red: 255,
      green: 0,
      blue: 128,
    }))
    expect(ev.kind).toBe('event')
    expect(ev.event).toEqual({ event: 'page.background', payload: { red: 255, green: 0, blue: 128 } })

    const polluted = bridge.parseBridgeMessage(
      '{"version":1,"event":"page.background","red":1,"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2}}',
    )
    expect(polluted.kind).toBe('event')
    const payload = polluted.event!.payload
    expect(payload).toEqual({ red: 1 })
    expect(Object.prototype.hasOwnProperty.call(payload, '__proto__')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(payload, 'constructor')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(payload, 'prototype')).toBe(false)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    const oversized = JSON.stringify({ version: 1, requestId: 'r', action: 'a', input: { data: 'x'.repeat(bridge.MAX_BRIDGE_MESSAGE_BYTES) } })
    expect(bridge.parseBridgeMessage(oversized).kind).toBe('invalid')

    expect(bridge.parseBridgeMessage(JSON.stringify({ version: 2, requestId: 'r', action: 'a' })).kind).toBe('invalid')
    expect(bridge.parseBridgeMessage(JSON.stringify({ version: 1, requestId: '', action: 'a' })).kind).toBe('invalid')
    expect(bridge.parseBridgeMessage(JSON.stringify({ version: 1, requestId: 'r', action: 'a', input: [] })).kind).toBe('invalid')
    expect(bridge.parseBridgeMessage('not-json').kind).toBe('invalid')
  })

  it('validates RGB channels and formats bridge messages & keyboard events', () => {
    expect(bridge.isValidRgbChannel(0)).toBe(true)
    expect(bridge.isValidRgbChannel(255)).toBe(true)
    expect(bridge.isValidRgbChannel(-1)).toBe(false)
    expect(bridge.isValidRgbChannel(256)).toBe(false)
    expect(bridge.isValidRgbChannel(12.5)).toBe(false)
    expect(bridge.isValidRgbChannel(Number.NaN)).toBe(false)
    expect(bridge.isValidRgbChannel('128')).toBe(false)
    expect(bridge.isValidRgbChannel(undefined)).toBe(false)

    expect(JSON.parse(bridge.formatBridgeSuccess('id1', { saved: true }))).toEqual({
      requestId: 'id1',
      ok: true,
      value: { saved: true },
    })
    expect(JSON.parse(bridge.formatBridgeError('id2', 'denied', 'no'))).toEqual({
      requestId: 'id2',
      ok: false,
      code: 'denied',
      message: 'no',
    })
    expect(JSON.parse(bridge.formatKeyboardStateEvent(true, false))).toEqual({
      version: 1,
      event: 'keyboard.state',
      imeVisible: true,
      noHardwareKeyboard: false,
    })
  })

  it('builds a page adapter script bound to exact origin and single-use token without javaScriptProxy', () => {
    const script = bridge.buildPageAdapterScript('https://192.168.1.8:3443', bridge.HARMONY_CAPABILITIES, 65536, 'tok-once-123')
    expect(script).toContain('event.origin !== expectedOrigin')
    expect(script).toContain('"https://192.168.1.8:3443"')
    expect(script).toContain('event.data !== expectedToken')
    expect(script).toContain('"tok-once-123"')
    expect(script).toContain('window.removeEventListener("message", onPortInit)')
    expect(script).not.toContain('javaScriptProxy')
    expect(script).not.toContain('registerJavaScriptProxy')
  })
})

describe('Harmony ClientLogPolicy', () => {
  const opaque = 'A'.repeat(43)
  const inst = 'ab'.repeat(32)

  it('redacts pair keys, tokens, cookies, auth headers, fragments, and standalone opaque tokens', () => {
    expect(logPolicy.redactSensitive(`pair dsh2.${inst}.${opaque}`)).not.toContain(opaque)
    expect(logPolicy.redactSensitive(`pair dsh2.${inst}.${opaque}`)).not.toContain(inst)
    expect(logPolicy.redactSensitive(`url https://h/p?token=${opaque}`)).not.toContain(opaque)
    expect(logPolicy.redactSensitive(`{"deviceToken":"${opaque}"}`)).not.toContain(opaque)
    expect(logPolicy.redactSensitive(`{"sessionToken":"${opaque}"}`)).not.toContain(opaque)
    expect(logPolicy.redactSensitive(`{"csrfToken":"${opaque}"}`)).not.toContain(opaque)
    expect(logPolicy.redactSensitive(`dsh_ma_session=${opaque}; path=/`)).not.toContain(opaque)
    expect(logPolicy.redactSensitive(`Cookie: dsh_ma_session=${opaque}`)).not.toContain(opaque)
    expect(logPolicy.redactSensitive(`Authorization: Bearer ${opaque}`)).not.toContain(opaque)
    expect(logPolicy.redactSensitive(`https://h/mobile-access/pair#key=dsh2.${inst}.${opaque}`)).not.toContain(opaque)
    expect(logPolicy.redactSensitive(`https://h/mobile-access/pair#instance=${inst}&token=${opaque}`)).not.toContain(inst)
    expect(logPolicy.redactSensitive(`bare ${opaque} end`)).toBe('bare [TOKEN] end')
  })

  it('caps entry count at 120 and message length at 240 chars', () => {
    expect(logPolicy.MAX_LOG_ENTRIES).toBe(120)
    expect(logPolicy.MAX_LOG_MESSAGE_CHARS).toBe(240)

    const longMessage = 'z'.repeat(400)
    expect(logPolicy.redactSensitive(longMessage).length).toBe(240)

    let entries: LogEntry[] = []
    for (let i = 0; i < 150; i++) {
      entries = logPolicy.appendLogEntry(entries, {
        timestamp: 1000 + i,
        level: 'INFO',
        category: 'net',
        message: `event-${i}`,
      })
    }
    expect(entries).toHaveLength(120)
    expect(entries[0]!.message).toBe('event-30')
    expect(entries[119]!.message).toBe('event-149')
    expect(logPolicy.formatLogEntries([entries[0]!])).toContain('[INFO] [net] event-30')
  })
})

describe('Harmony SettingsModels', () => {
  it('round-trips valid settings and fails soft on corrupt or out-of-range inputs', () => {
    const custom: AppSettings = {
      theme: 'dark',
      language: 'zh_CN',
      displayScale: 115,
      autoConnectLast: false,
      lastDeviceKey: 'LAN:' + 'a'.repeat(64),
    }
    expect(settings.decodeSettings(settings.encodeSettings(custom))).toEqual(custom)

    expect(settings.decodeSettings('{not valid json')).toEqual(settings.defaultSettings())
    expect(settings.decodeSettings('[]')).toEqual(settings.defaultSettings())
    expect(settings.decodeSettings('')).toEqual(settings.defaultSettings())

    const partial = settings.decodeSettings(JSON.stringify({
      theme: 'neon',
      language: 'klingon',
      displayScale: 200,
      autoConnectLast: false,
      lastDeviceKey: 'ok-key',
    }))
    expect(partial.theme).toBe('system')
    expect(partial.language).toBe('system')
    expect(partial.displayScale).toBe(100)
    expect(partial.autoConnectLast).toBe(false)
    expect(partial.lastDeviceKey).toBe('ok-key')

    expect(settings.isValidDisplayScale(80)).toBe(true)
    expect(settings.isValidDisplayScale(125)).toBe(true)
    expect(settings.isValidDisplayScale(79)).toBe(false)
    expect(settings.isValidDisplayScale(126)).toBe(false)
    expect(settings.isValidDisplayScale(100.5)).toBe(false)
    expect(settings.clampDisplayScale(50)).toBe(80)
    expect(settings.clampDisplayScale(200)).toBe(125)
    expect(settings.clampDisplayScale(Number.NaN)).toBe(100)
  })

  it('maps app languages to system language tags', () => {
    expect(settings.languageToSystemTag('system')).toBe('default')
    expect(settings.languageToSystemTag('zh_CN')).toBe('zh-Hans')
    expect(settings.languageToSystemTag('en')).toBe('en')
    expect(settings.languageToSystemTag('ja')).toBe('ja')
    expect(settings.languageToSystemTag('de')).toBe('de')
  })
})

describe('Harmony GatewayPolicy discovery, downloads, and remote helpers', () => {
  const inst = 'cd'.repeat(32)
  const validAnnouncement = JSON.stringify({
    protocol: 1,
    instanceId: inst,
    deviceName: 'Workstation',
    origin: 'https://192.168.1.25:3443',
    port: 3443,
  })

  it('validates 5-key discovery announcements and rejects spoofed or malformed payloads', () => {
    const parsed = gateway.parseDiscoveryAnnouncement(validAnnouncement, '192.168.1.25')
    expect(parsed).toEqual({
      deviceName: 'Workstation',
      origin: { host: '192.168.1.25', port: 3443, serialized: 'https://192.168.1.25:3443' },
      instanceId: inst,
    })

    // Wrong remoteAddress
    expect(gateway.parseDiscoveryAnnouncement(validAnnouncement, '192.168.1.99')).toBeNull()
    // Wrong port
    expect(gateway.parseDiscoveryAnnouncement(JSON.stringify({
      protocol: 1, instanceId: inst, deviceName: 'PC', origin: 'https://192.168.1.25:3443', port: 8443,
    }), '192.168.1.25')).toBeNull()
    // Extra key
    expect(gateway.parseDiscoveryAnnouncement(JSON.stringify({
      protocol: 1, instanceId: inst, deviceName: 'PC', origin: 'https://192.168.1.25:3443', port: 3443, extra: true,
    }), '192.168.1.25')).toBeNull()
    // Bad instanceId
    expect(gateway.parseDiscoveryAnnouncement(JSON.stringify({
      protocol: 1, instanceId: 'bad', deviceName: 'PC', origin: 'https://192.168.1.25:3443', port: 3443,
    }), '192.168.1.25')).toBeNull()
    // Blank deviceName
    expect(gateway.parseDiscoveryAnnouncement(JSON.stringify({
      protocol: 1, instanceId: inst, deviceName: '   ', origin: 'https://192.168.1.25:3443', port: 3443,
    }), '192.168.1.25')).toBeNull()
    // Oversized deviceName
    expect(gateway.parseDiscoveryAnnouncement(JSON.stringify({
      protocol: 1, instanceId: inst, deviceName: 'x'.repeat(64), origin: 'https://192.168.1.25:3443', port: 3443,
    }), '192.168.1.25')).toBeNull()
    // Control and Unicode bidi control chars in deviceName
    for (const unsafeName of ['PC\u0000', 'PC\nLine', 'PC\u007f', 'PC\u202eSpoof', 'PC\u202a', 'PC\u2066', 'PC\u2069']) {
      expect(gateway.parseDiscoveryAnnouncement(JSON.stringify({
        protocol: 1, instanceId: inst, deviceName: unsafeName, origin: 'https://192.168.1.25:3443', port: 3443,
      }), '192.168.1.25')).toBeNull()
    }
  })

  it('resolves and sanitizes download filenames and falls back to extension MIME types', () => {
    expect(gateway.resolveDownloadFilename(
      'https://192.168.1.25:3443/api/download',
      "attachment; filename=fallback.txt; filename*=UTF-8''%E6%8A%A5%E5%91%8A.pdf",
    )).toBe('报告.pdf')
    expect(gateway.resolveDownloadFilename(
      'https://192.168.1.25:3443/api/download',
      'inline; filename="notes.md"',
    )).toBe('notes.md')
    expect(gateway.resolveDownloadFilename(
      'https://192.168.1.25:3443/api/file?path=dir%2Fsub%2Freport.csv',
      null,
    )).toBe('report.csv')
    expect(gateway.sanitizeDownloadFilename('../../etc/passwd\u0000\r\n')).toBe('etcpasswd')
    expect(gateway.sanitizeDownloadFilename('...')).toBe('download')

    expect(gateway.resolveDownloadMimeType('app.apk', 'application/octet-stream')).toBe('application/vnd.android.package-archive')
    expect(gateway.resolveDownloadMimeType('doc.pdf', 'application/octet-stream')).toBe('application/pdf')
    expect(gateway.resolveDownloadMimeType('pic.png', 'application/octet-stream')).toBe('image/png')
    expect(gateway.resolveDownloadMimeType('pic.png', 'image/webp')).toBe('image/webp')
  })

  it('recognizes Tailscale, cpolar, and manual origin helpers', () => {
    expect(gateway.needsTailscaleVpnNotice('box.tail123.ts.net')).toBe(true)
    expect(gateway.needsTailscaleVpnNotice('dsh.example.com')).toBe(false)
    expect(gateway.isCpolarHost('abc.r1.cpolar.top')).toBe(true)
    expect(gateway.isCpolarHost('abc.cpolar.cn')).toBe(true)
    expect(gateway.isCpolarHost('dsh.example.com')).toBe(false)
    expect(gateway.parseManualOriginInput('HTTPS://DSH.LOCAL:3443/')?.serialized).toBe('https://dsh.local:3443')
    expect(gateway.parseManualOriginInput('http://dsh.local:3443')).toBeNull()
  })
})

describe('Harmony PairingModels management helpers', () => {
  const originA = { host: '192.168.1.10', port: 3443, serialized: 'https://192.168.1.10:3443' }
  const originB = { host: '192.168.1.20', port: 3443, serialized: 'https://192.168.1.20:3443' }
  const originC = { host: 'dsh.example.com', port: 443, serialized: 'https://dsh.example.com' }

  function makeDevice(suffix: string, name: string, origin: GatewayOrigin, status: DeviceModel['status'], expiresAt: number, lastConnectedAt: number, mode: 'LAN' | 'REMOTE' = 'LAN'): DeviceModel {
    return new pairing.PairedDevice(
      suffix.repeat(64), null, suffix.repeat(32), name, origin, 't'.repeat(43), expiresAt, '', '/', status,
      mode, mode === 'LAN', lastConnectedAt,
    )
  }

  describe('Index startup lifecycle', () => {
    async function pageFixture() {
      const device = makeDevice('1', 'One', originA, 'REACHABLE', Number.MAX_SAFE_INTEGER, 100)
      const { OperationGate } = await importArkts('../apps/harmony/entry/src/main/ets/security/OperationGate.ets') as {
        OperationGate: new () => object
      }
      // Run the coordinator methods directly, excluding ArkUI decorators and rendering syntax.
      const source = readFileSync(new URL('../apps/harmony/entry/src/main/ets/pages/Index.ets', import.meta.url), 'utf8')
      const lifecycle = source.slice(source.indexOf('  private context()'), source.indexOf('  private async pair()'))
      const connectSource = source.slice(source.indexOf('  private async connect('), source.indexOf('  private async showConnectionFailure('))
      const begin = vi.fn()
      const renew = vi.fn().mockRejectedValue(new Error('fixture stops at renewal'))
      const settingsValue = settings.defaultSettings()
      const rows = Promise.withResolvers<DeviceModel[]>()
      const store = {
        load: vi.fn().mockReturnValueOnce(rows.promise).mockResolvedValue([device]),
        loadPendingCookieOrigins: vi.fn().mockResolvedValue([]),
      }
      const page = runInNewContext(stripTypeScriptTypes(`new class {
        ${lifecycle}
        ${connectSource}
      }()`), {
        ...pairing,
        SettingsStore: class { static readSync() { return settingsValue } },
        DeviceStore: function () { return store },
        POLL_INTERVAL_MS: 15_000,
        setInterval: () => 1,
        clearInterval: () => {},
      }) as {
        aboutToAppear(): void
        aboutToDisappear(): void
        initializeDevices(): Promise<void>
        cancelWork(): void
        loadDevices(): Promise<boolean>
        startWork(): number
        devices: DeviceModel[]
        currentView: string
        busy: boolean
        autoConnectAttempted: boolean
        errorKind: string
      }
      const client = { cancelAll() {}, begin, renew }
      Object.assign(page, {
        getUIContext: () => ({ getHostContext: () => ({}) }),
        currentView: 'HOME', devices: [], busy: false, deviceListVersion: 0,
        pollTimer: -1, undoTimer: -1, autoConnectAttempted: false,
        gate: new OperationGate(), lifecycleGate: new OperationGate(), pollGate: new OperationGate(), renewGate: new OperationGate(),
        client, pollClient: client, renewClient: client, discovery: { cancel() {} },
        showConnectionFailure: async () => {},
      })
      const connect = vi.spyOn(page as typeof page & { connect(device: DeviceModel, auto: boolean): Promise<void> }, 'connect')
      const initialize = vi.spyOn(page, 'initializeDevices')
      function appear() {
        page.aboutToAppear()
        return initialize.mock.results.at(-1)!.value as Promise<void>
      }
      return { page, appear, rows, store, begin, renew, connect, settingsValue, device }
    }

    it('auto-connects once from a successful startup and not again on reappearance', async () => {
      const { page, appear, rows, device, connect, renew, begin } = await pageFixture()
      rows.resolve([device])
      await appear()
      expect(connect).toHaveBeenCalledWith(device, true)
      expect(begin).toHaveBeenCalledTimes(1)
      await connect.mock.results[0]!.value
      expect(renew).toHaveBeenCalledWith(device, 1)
      page.aboutToDisappear()
      await appear()
      expect(connect).toHaveBeenCalledTimes(1)
      expect(begin).toHaveBeenCalledTimes(1)
    })

    it('clears cancelled connection state when the component reappears', async () => {
      const { page, appear, rows, device, connect, renew, begin } = await pageFixture()
      const held = Promise.withResolvers<never>()
      const entered = Promise.withResolvers<void>()
      renew.mockImplementationOnce(() => { entered.resolve(); return held.promise })
      rows.resolve([device])
      await appear()
      await entered.promise
      expect(page.busy).toBe(true)
      page.aboutToDisappear()
      await appear()
      expect(page.busy).toBe(false)
      expect((page as unknown as { connectingName: string }).connectingName).toBe('')
      expect((page as unknown as { autoConnecting: boolean }).autoConnecting).toBe(false)
      expect(begin).toHaveBeenCalledTimes(1)
      held.reject(new Error('late cancelled renewal'))
      await connect.mock.results[0]!.value
      expect(page.busy).toBe(false)
    })

    it('discards a device load completed after disappearance', async () => {
      const { page, appear, rows, begin, renew, device } = await pageFixture()
      const startup = appear()
      page.aboutToDisappear()
      rows.resolve([device])
      await startup
      expect(begin).not.toHaveBeenCalled()
      expect(renew).not.toHaveBeenCalled()
      expect(page.devices).toEqual([])
      expect(page.autoConnectAttempted).toBe(false)
    })

    it('fences disappearance while pending cookie origins are still loading', async () => {
      const { page, appear, rows, store, device, connect } = await pageFixture()
      const pending = Promise.withResolvers<string[]>()
      const entered = Promise.withResolvers<void>()
      store.loadPendingCookieOrigins.mockImplementationOnce(() => { entered.resolve(); return pending.promise })
      const startup = appear()
      rows.resolve([device])
      await entered.promise
      page.aboutToDisappear()
      pending.resolve(['https://obsolete.example'])
      await startup
      expect(connect).not.toHaveBeenCalled()
      expect(page.devices).toEqual([])
    })

    it('ignores an obsolete storage failure after disappearance', async () => {
      const { page, appear, rows, connect } = await pageFixture()
      const startup = appear()
      page.aboutToDisappear()
      page.errorKind = 'NEWER_ERROR'
      rows.reject(new Error('old load failed'))
      await startup
      expect(connect).not.toHaveBeenCalled()
      expect(page.errorKind).toBe('NEWER_ERROR')
    })

    it('only connects from the latest appearance when the first load finishes first', async () => {
      const { page, appear, rows, store, begin, device } = await pageFixture()
      const latest = Promise.withResolvers<DeviceModel[]>()
      store.load.mockReturnValueOnce(latest.promise)
      const first = appear()
      page.aboutToDisappear()
      const second = appear()
      rows.resolve([device])
      await first
      expect(begin).not.toHaveBeenCalled()
      latest.resolve([device])
      await second
      expect(begin).toHaveBeenCalledTimes(1)
    })

    it('does not let an older appearance overwrite a newer successful list', async () => {
      const { page, appear, rows, store, device, connect, begin } = await pageFixture()
      const newer = { ...device, displayName: 'Newer' }
      store.load.mockResolvedValueOnce([newer]).mockResolvedValue([newer])
      const first = appear()
      const second = appear()
      await second
      expect(connect).toHaveBeenCalledWith(newer, true)
      rows.resolve([device])
      await first
      expect(page.devices).toEqual([newer])
      expect(begin).toHaveBeenCalledTimes(1)
    })

    it('does not restart cancelled work after the startup load completes', async () => {
      const { page, appear, rows, device, connect } = await pageFixture()
      const startup = appear()
      page.cancelWork()
      rows.resolve([device])
      await startup
      expect(connect).not.toHaveBeenCalled()
      expect(page.autoConnectAttempted).toBe(false)
    })

    it('does not replace an intervening user operation after startup load completes', async () => {
      const { page, appear, rows, device, connect, begin } = await pageFixture()
      const startup = appear()
      page.startWork()
      page.busy = false // The user's operation can finish before the storage continuation.
      rows.resolve([device])
      await startup
      expect(connect).not.toHaveBeenCalled()
      expect(begin).toHaveBeenCalledTimes(1)
    })

    it.each(['load', 'loadPendingCookieOrigins'] as const)('does not auto-connect from an old list after a %s failure', async (method) => {
      const { page, appear, rows, store, begin, settingsValue, device } = await pageFixture()
      settingsValue.autoConnectLast = false
      rows.resolve([device])
      await appear()
      page.aboutToDisappear()
      settingsValue.autoConnectLast = true
      store[method].mockRejectedValueOnce(new Error('storage'))
      await appear()
      expect(page.errorKind).toBe('STORAGE')
      expect(begin).not.toHaveBeenCalled()
      expect(page.autoConnectAttempted).toBe(false)
    })

    it('does not auto-connect when another load supersedes startup', async () => {
      const { page, appear, rows, store, device, connect } = await pageFixture()
      const startup = appear()
      store.load.mockResolvedValueOnce([device])
      expect(await page.loadDevices()).toBe(true)
      rows.resolve([device])
      await startup
      expect(connect).not.toHaveBeenCalled()
      expect(page.devices).toEqual([device])
    })

    it.each(['PAIR', 'SETTINGS', 'WEB'])('respects navigation to %s during startup loading', async (view) => {
      const { page, appear, rows, device, connect } = await pageFixture()
      const startup = appear()
      page.currentView = view
      rows.resolve([device])
      await startup
      expect(connect).not.toHaveBeenCalled()
    })
  })

  it('reorders and renames devices without mutating the input array', () => {
    const a = makeDevice('1', 'One', originA, 'REACHABLE', 10_000, 100)
    const b = makeDevice('2', 'Two', originB, 'REACHABLE', 10_000, 200)
    const c = makeDevice('3', 'Three', originC, 'REACHABLE', 10_000, 300, 'REMOTE')
    const list = [a, b, c]

    expect(pairing.moveDeviceUp(list, pairing.deviceKey(c)).map(d => d.displayName)).toEqual(['One', 'Three', 'Two'])
    expect(pairing.moveDeviceUp(list, pairing.deviceKey(a)).map(d => d.displayName)).toEqual(['One', 'Two', 'Three'])
    expect(pairing.moveDeviceToTop(list, pairing.deviceKey(c)).map(d => d.displayName)).toEqual(['Three', 'One', 'Two'])
    expect(list.map(d => d.displayName)).toEqual(['One', 'Two', 'Three'])

    const renamed = pairing.renameDevice(list, pairing.deviceKey(b), '  Office Box  ')
    expect(renamed).not.toBeNull()
    expect(renamed![1]!.displayName).toBe('Office Box')
    expect(list[1]!.displayName).toBe('Two')
    expect(pairing.renameDevice(list, pairing.deviceKey(b), '   ')).toBeNull()
    expect(pairing.renameDevice(list, pairing.deviceKey(b), 'a'.repeat(33))).toBeNull()
  })

  it('selects startup device preferring lastDeviceKey, skipping revoked/expired, and checks origin adoption & relative time', () => {
    const revoked = makeDevice('1', 'Revoked', originA, 'REVOKED', 10_000, 900)
    const expired = makeDevice('2', 'Expired', originB, 'REACHABLE', 500, 800)
    const older = makeDevice('3', 'Older', originA, 'REACHABLE', 10_000, 400)
    const newer = makeDevice('4', 'Newer', originC, 'REACHABLE', 10_000, 700, 'REMOTE')
    const list = [revoked, expired, older, newer]

    expect(pairing.selectStartupDevice(list, pairing.deviceKey(older), 1000)?.displayName).toBe('Older')
    expect(pairing.selectStartupDevice(list, pairing.deviceKey(revoked), 1000)?.displayName).toBe('Newer')
    expect(pairing.selectStartupDevice(list, pairing.deviceKey(expired), 1000)?.displayName).toBe('Newer')
    expect(pairing.selectStartupDevice([revoked, expired], '', 1000)).toBeNull()

    expect(pairing.canAdoptNewOrigin(older, originB, 1000)).toBe(true)
    expect(pairing.canAdoptNewOrigin(older, originA, 1000)).toBe(false)
    expect(pairing.canAdoptNewOrigin(revoked, originB, 1000)).toBe(false)
    expect(pairing.canAdoptNewOrigin(expired, originA, 1000)).toBe(false)

    const now = 10 * 86_400_000
    expect(pairing.classifyRelativeTime(0, now)).toEqual({ unit: 'never', value: 0 })
    expect(pairing.classifyRelativeTime(now - 30_000, now)).toEqual({ unit: 'now', value: 0 })
    expect(pairing.classifyRelativeTime(now - 5 * 60_000, now)).toEqual({ unit: 'minutes', value: 5 })
    expect(pairing.classifyRelativeTime(now - 3 * 3_600_000, now)).toEqual({ unit: 'hours', value: 3 })
    expect(pairing.classifyRelativeTime(now - 2 * 86_400_000, now)).toEqual({ unit: 'days', value: 2 })
  })
})
