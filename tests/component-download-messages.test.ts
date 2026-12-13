import { describe, expect, it } from 'vitest'
import { localizedRemoteFailure } from '../src/client.js'
import { MOBILE_CONTROL_MESSAGES, type MobileControlLocale } from '../src/client-messages.js'

describe.each(Object.keys(MOBILE_CONTROL_MESSAGES) as MobileControlLocale[])('component install errors in %s', locale => {
  const text = (code: string): string => localizedRemoteFailure(new Error(code), 'installFailed', locale)

  it.each([['cloudflared', '403'], ['frp', '503']])('names the %s download and HTTP status', (provider, status) => {
    const message = text(`${provider}_download_http_${status}`)
    expect(message).toContain(provider === 'frp' ? 'FRP' : provider)
    expect(message).toContain(`HTTP ${status}`)
    expect(message).toContain('GitHub')
    expect(message).not.toMatch(/_|[{}]/u)
  })

  it('distinguishes system tools, archive failures, component launch and unsafe paths', () => {
    const messages = [
      'frp_archive_tool_failed', 'frp_archive_unreadable', 'frp_archive_blocked', 'frp_archive_extract_failed',
      'frp_component_launch_failed', 'component_launch_failed', 'cloudflared_path_invalid',
    ].map(text)
    expect(new Set(messages).size).toBe(messages.length)
    for (const message of messages) expect(message).not.toMatch(/_|[{}]/u)
    expect(messages[0]).toContain('tar')
    expect(messages[4]).toContain('frpc')
    expect(messages[5]).not.toContain('frpc')
    expect(messages[6]).toBe(MOBILE_CONTROL_MESSAGES[locale].componentPathUnsafe)
  })

  it('keeps the cpolar-specific advice and preserves unrecognized codes', () => {
    expect(text('cpolar_download_http_403')).toBe(MOBILE_CONTROL_MESSAGES[locale].cpolarDownloadHttp.replace('{status}', '403'))
    expect(text('unknown_download_http_403')).toBe(MOBILE_CONTROL_MESSAGES[locale].installFailed.replace('{error}', 'unknown_download_http_403'))
  })
})
