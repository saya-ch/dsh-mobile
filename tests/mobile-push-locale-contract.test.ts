import { describe, expect, it } from 'vitest'
import { PUSH_LOCALES, isPushLocale } from '../src/mobile-push/contracts.js'
import { buildDeclarativePayload } from '../src/mobile-push/payload.js'
import { MOBILE_APNS_SETTINGS_COPY, MOBILE_PUSH_SETTINGS_COPY } from '../src/mobile-push/settings.js'

describe('push locale contract', () => {
  it('accepts exactly the shipped locales and rejects everything else', () => {
    for (const locale of PUSH_LOCALES) {
      expect(isPushLocale(locale), locale).toBe(true)
    }
    // A dropped entry would make every enrollment for that language fail with 400, and the
    // type alone does not catch it: the guard is a runtime set.
    expect(PUSH_LOCALES.length).toBe(8)
    expect(new Set(PUSH_LOCALES).size).toBe(8)
    for (const rejected of ['jp', 'zh', 'zh-Hant', 'de-DE', 'EN', '', 'en-US', null, 42, {}]) {
      expect(isPushLocale(rejected), String(rejected)).toBe(false)
    }
  })

  it('gives every category a distinct title and body in every locale', () => {
    const categories = ['question', 'plan', 'approval', 'response', 'goal', 'failure', 'test'] as const
    for (const locale of PUSH_LOCALES) {
      for (const category of categories) {
        const payload = JSON.parse(
          buildDeclarativePayload(category, locale, '/?mobile-push=opaque-123', 'push-tag-1'))
        const title = String(payload.notification.title).replace(/[。.!！]+$/u, '')
        const body = String(payload.notification.body).replace(/[。.!！]+$/u, '')
        // A body that only repeats the title wastes the second line of a lock-screen
        // notification; the Japanese plan message shipped like that before this check.
        expect(body, `${locale}/${category} body repeats the title`).not.toBe(title)
      }
    }
  })

  it('localizes preparation, repair, and Chrome permission instead of reusing Apple install copy', () => {
    for (const locale of PUSH_LOCALES) {
      const copy = MOBILE_PUSH_SETTINGS_COPY[locale === 'zh-CN' ? 'zh' : locale]
      for (const key of ['prepare', 'preparing', 'prepareHint', 'repair', 'repairHint', 'workerGranted', 'workerConflict', 'providerUnsupported', 'retiredHint', 'removedHint', 'stuckHint'] as const) {
        expect(copy[key], `${locale}:${key}`).toEqual(expect.stringMatching(/\S/u))
        expect(copy[key], `${locale}:${key}`).not.toBe(copy.install)
        if (locale !== 'en') expect(copy[key], `${locale}:${key}`).not.toBe(MOBILE_PUSH_SETTINGS_COPY.en[key])
      }
      expect(copy.workerGranted).not.toBe(copy.permission.granted)
    }
  })

  it('gives native iOS every state, permission and recovery label in all eight locales', () => {
    const keys = ['title', 'description', 'unconfigured', 'unsupported', 'denied', 'repair', 'repairHint', 'tokenUnavailable', 'grantSaveFailed', 'authorizationRequestFailed', 'mismatch', 'refreshFailed'] as const
    for (const locale of PUSH_LOCALES) {
      const lang = locale === 'zh-CN' ? 'zh' : locale
      const copy = MOBILE_APNS_SETTINGS_COPY[lang]
      for (const key of keys) {
        expect(copy[key], `${locale}/${key}`).toEqual(expect.stringMatching(/\S/u))
        if (lang !== 'en') expect(copy[key], `${locale}/${key}`).not.toBe(MOBILE_APNS_SETTINGS_COPY.en[key])
      }
      for (const permission of ['granted', 'default', 'denied', 'unknown'] as const) {
        expect(copy.permission[permission], `${locale}/${permission}`).toEqual(expect.stringMatching(/\S/u))
        expect(copy.permission[permission]).not.toBe(MOBILE_PUSH_SETTINGS_COPY[lang].permission[permission])
        if (lang !== 'en') expect(copy.permission[permission]).not.toBe(MOBILE_APNS_SETTINGS_COPY.en.permission[permission])
      }
      expect(copy.unsupported).not.toBe(copy.unconfigured)
    }
  })
})
