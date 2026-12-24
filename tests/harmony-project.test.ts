import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

const read = (path: string) => readFileSync(new URL(`../apps/harmony/${path}`, import.meta.url), 'utf8')
const readRepo = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const resources = (locale: string) => JSON.parse(read(`entry/src/main/resources/${locale}/element/string.json`)) as { string: { name: string; value: string }[] }

describe('Harmony project invariants', () => {
  it('keeps the English and Chinese interface dictionaries in sync', () => {
    const base = resources('base').string
    const chinese = resources('zh_CN').string
    expect(base.map(item => item.name).sort()).toEqual(chinese.map(item => item.name).sort())
    expect(new Set(base.map(item => item.name)).size).toBe(base.length)
    for (const item of [...base, ...chinese]) expect(item.value.trim().length).toBeGreaterThan(0)
  })

  it('does not opt into cleartext, broad user CAs or unrelated permissions', () => {
    const manifest = read('entry/src/main/module.json5')
    expect(manifest).toContain('ohos.permission.INTERNET')
    for (const permission of ['MICROPHONE', 'CAMERA', 'READ_IMAGEVIDEO', 'WRITE_IMAGEVIDEO', 'LOCATION']) {
      expect(manifest).not.toContain(permission)
    }
    // The compiler rejects a top-level networkSecurityConfig field. The named
    // resource file is discovered by Network Kit/RCP, not claimed as an ArkWeb flag.
    expect(manifest).not.toContain('networkSecurityConfig')
    const network = JSON.parse(read('entry/src/main/resources/base/profile/network_config.json'))
    expect(network['network-security-config']['base-config'].cleartextTrafficPermitted).toBe(false)
    expect(network['trust-global-user-ca']).toBe(false)
    expect(network['trust-current-user-ca']).toBe(false)
  })

  it('does not claim native API acceptance with a page-global JavaScript bridge', () => {
    const page = read('entry/src/main/ets/view/GatewayWebPage.ets')
    expect(page).not.toContain('javaScriptProxy(')
    expect(page).not.toContain('registerJavaScriptProxy(')
    expect(page).toContain('.onSslErrorEvent(')
    expect(page).toContain('event.handler.handleCancel()')
    expect(page).toContain('clearSslCache()')
    expect(page).toContain("this.onError('TLS')")
    expect(page).toContain('CertificateTrust.verifyWebChain')
    const client = read('entry/src/main/ets/model/GatewayClient.ets')
    expect(client).not.toContain('certificatePinning')
    expect(client).toContain('CertificateTrust.verifyRcpChain')
    expect(read('entry/src/main/ets/entryability/EntryAbility.ets')).toContain('setWebDebuggingAccess(false)')
  })

  it('does not store device credentials in unencrypted preferences', () => {
    const store = read('entry/src/main/ets/model/DeviceStore.ets')
    expect(store).toContain('HUKS_ALG_AES')
    expect(store).toContain('HUKS_MODE_GCM')
    expect(store).toContain('HUKS_TAG_AE_TAG')
    expect(store).toContain('encodeDevices(devices)')
    expect(store).toContain('decodeDevice(row)')
    expect(store).toContain('await this.encrypt(serialized)')
    expect(store).not.toContain('this.store.put(STORE_KEY, serialized)')
    expect(store).toContain('DeviceStorageUnavailable')
  })

  it('expires cookies even after the page returned to the device list', () => {
    const page = read('entry/src/main/ets/pages/Index.ets')
    const removeStart = page.indexOf('private async remove(')
    const expire = page.indexOf('await SessionCookies.expire(device.origin)', removeStart)
    const conditional = page.indexOf('if (this.activeDevice?.instanceId', removeStart)
    expect(removeStart).toBeGreaterThanOrEqual(0)
    expect(expire).toBeGreaterThan(removeStart)
    expect(expire).toBeLessThan(conditional)
    expect(page).toContain("errorKind = 'COOKIE_CLEANUP'")
    expect(page).toContain('retryCookieCleanup')
  })

  it('hardens lifecycle, storage, streaming bounds, and login interception invariants', () => {
    const ability = read('entry/src/main/ets/entryability/EntryAbility.ets')
    const loadAt = ability.indexOf("windowStage.loadContent('pages/Index'")
    const errGuardAt = ability.indexOf('if (error && error.code)', loadAt)
    const avoidModeAt = ability.indexOf('setKeyboardAvoidMode(KeyboardAvoidMode.RESIZE)', errGuardAt)
    expect(loadAt).toBeGreaterThanOrEqual(0)
    expect(errGuardAt).toBeGreaterThan(loadAt)
    expect(avoidModeAt).toBeGreaterThan(errGuardAt)
    expect(ability.slice(errGuardAt, avoidModeAt)).toContain('return')
    expect(ability).toContain('try {')

    const store = read('entry/src/main/ets/model/DeviceStore.ets')
    expect(store).toContain('const MAX_ENVELOPE_LENGTH: number = 512 * 1024')
    expect(store).toContain('private async runSession(')
    expect(store).toContain('await huks.abortSession(session.handle, initOptions)')
    expect(store).toContain("const PENDING_COOKIE_ORIGINS_KEY: string = 'pending_cookie_origins_v1'")
    for (const method of ['loadPendingCookieOrigins()', 'addPendingCookieOrigin(', 'removePendingCookieOrigins(', 'clearPendingCookieOriginsForHost(']) {
      expect(store).toContain(method)
    }

    const trust = read('entry/src/main/ets/security/CertificateTrust.ets')
    expect(trust).toContain('extractPemCertificateBase64(pem)')

    const web = read('entry/src/main/ets/view/GatewayWebPage.ets')
    expect(web).not.toMatch(/from\s+'\.\.\/[^']+\.ets'/)
    expect(web).toContain('new SslRequestTracker(32)')
    expect(web).toContain('private controllerAttached: boolean = false')
    expect(web).toContain('private notifyAuthExpired(): void')
    expect(web).toContain('isGatewayLoginPath(origin, candidate)')
    expect(web).toContain('isGatewayLoginPath(origin, event.url)')
    expect(web).toContain('if (this.controllerAttached)')
    expect(web).toContain("if (wasActive) this.onError('TLS')")

    const client = read('entry/src/main/ets/model/GatewayClient.ets')
    expect(client).toContain('new BoundedBodyCollector(maxBytes)')
    expect(client).toContain('httpEventsHandler:')
    expect(client).not.toContain('verbose: true')
    expect(client).not.toContain('SPKI pin')
    expect(client).toContain('if (body !== null)')
    expect(client).toContain('bytes = new Uint8Array(0)')
    expect(client).toContain('response.bytes.length === 0')

    const index = read('entry/src/main/ets/pages/Index.ets')
    expect(index).toContain("if (kind === 'AUTH' && this.currentView !== 'WEB') return")
    expect(index).toContain('DeviceStorageUnavailable')
    expect(index).toContain('canAutoRenewSession(this.lastAutoRenewAt, now)')
    expect(index).toContain('this.lastAutoRenewAt = 0')
    expect(index).toContain('clearPendingCookieOriginsForHost(')
    expect(index).toContain('addPendingCookieOrigin(')
    expect(index).toContain('removePendingCookieOrigins(')
    expect(index).toContain('this.devices.slice()')
    expect(index).toContain('const succeeded: Set<string> = new Set<string>()')
    expect(index).toContain('if (!this.gate.current(generation)) break')
    expect(index).toContain('const remainingDevices: PairedDevice[] = await this.store.load()')
  })

  it('keeps the Harmony workflow SHA-pinned and the CLI bootstrap script private and verified', () => {
    const workflow = readRepo('.github/workflows/harmony.yml')
    expect(workflow).toContain('branches: [main]')
    expect(workflow).toContain("'tests/harmony-*.ts'")
    expect(workflow).not.toContain("'tests/harmony-*.test.ts'")
    expect(workflow).toContain('concurrency:')
    expect(workflow).toContain('cancel-in-progress: true')
    expect(workflow).toContain('bash scripts/build-harmony-linux.sh --prepare-only')
    expect(workflow).toContain("steps.cli-cache.outputs.cache-hit != 'true' && steps.prepare-cli.outputs.ready == 'true'")
    expect(workflow).not.toContain('if: always()')
    expect(workflow).not.toContain('\n  verify:')
    expect(workflow).not.toMatch(/uses:\s+[^@\s]+@v\d+/)
    expect(workflow).toContain('v1-harmony-api20-cli-linux-x64-')

    const script = readRepo('scripts/build-harmony-linux.sh')
    expect(script).toContain('--prepare-only')
    expect(script).toContain('XDG_CACHE_HOME')
    expect(script).not.toContain('${TMPDIR:-/tmp}')
    expect(script).toContain('.verified-sha256')
    expect(script).toContain('mktemp -d "${CLI_PARENT}/.stage.XXXXXX"')
    expect(script).toContain("--proto '=https' --tlsv1.2")
    expect(script).toContain('sha256sum -c -')
    expect(script).toContain('chmod 0700')
    expect(script).toContain('pwd -P')
    expect(script).toContain('trap \'[[ -n "${tmp_work:-}" ]] && rm -rf "${tmp_work}"\' EXIT')
    expect(script).toContain('trap - EXIT')
  })
})
