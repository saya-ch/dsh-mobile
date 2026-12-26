import { describe, expect, it } from 'vitest'
import { describeClient } from '../src/client-platform.js'

describe('describing the client that paired', () => {
  it('names an iPhone and its browser', () => {
    const userAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15'
      + ' (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
    expect(describeClient(userAgent)).toBe('iPhone · Safari')
  })

  it('names an Android phone and its browser without also calling it Linux', () => {
    // An Android user-agent contains `Linux`; taking the first matching platform would
    // label every phone as a desktop.
    const userAgent = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36'
      + ' (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'
    expect(describeClient(userAgent)).toBe('Android · Chrome')
  })

  it('names HarmonyOS clients ahead of Android and Linux tokens', () => {
    expect(describeClient('DSHMobileHarmonyOS/0.1.0-alpha.1')).toBe('HarmonyOS')
    expect(describeClient('Mozilla/5.0 (Linux; HarmonyOS 5.0; ArkWeb) Chrome/114.0.0.0 Mobile Safari/537.36')).toBe('HarmonyOS · Chrome')
    expect(describeClient('Mozilla/5.0 (Phone; OpenHarmony 5.0; Android 12) AppleWebKit/537.36 Chrome/114.0.0.0 Mobile Safari/537.36')).toBe('HarmonyOS · Chrome')
  })

  it('names Edge rather than the Chrome it also contains', () => {
    const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      + ' (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0'
    expect(describeClient(userAgent)).toBe('Windows · Edge')
  })

  it('does not report Safari for a Chromium browser that carries the token', () => {
    const userAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36'
      + ' (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    expect(describeClient(userAgent)).toBe('Mac · Chrome')
  })

  it('says nothing rather than guessing when the string is unrecognisable', () => {
    // An unknown agent must not become a device name: a wrong description is worse than
    // none, because the list is used to decide which device to revoke.
    expect(describeClient('curl/8.0.1')).toBeUndefined()
    expect(describeClient('')).toBeUndefined()
    expect(describeClient(undefined)).toBeUndefined()
  })

  it('still describes a platform when the browser is unknown', () => {
    expect(describeClient('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)')).toBe('iPhone')
  })

  it('keeps the description short enough to sit in a row', () => {
    const described = describeClient('Mozilla/5.0 (Linux; Android 14) Chrome/120.0.0.0')
    expect(described).toBeDefined()
    expect((described ?? '').length).toBeLessThanOrEqual(48)
  })
})