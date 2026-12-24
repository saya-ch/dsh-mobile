import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

const read = (path: string) => readFileSync(new URL(`../apps/harmony/${path}`, import.meta.url), 'utf8')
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
})
