import { describe, expect, it } from 'vitest'
import { buildDeclarativePayload, buildPushNotificationCopy } from '../src/mobile-push/payload.js'

describe('declarative Web Push payloads', () => {
  it('constructs a valid localized, same-origin payload for every supported locale', () => {
    const expectations = [
      ['en', 'Input requested', 'A response needs your attention.'],
      ['zh-CN', '需要输入', '有一项回复需要您关注。'],
      ['it', 'Input richiesto', 'Una risposta richiede la tua attenzione.'],
      ['ja', '入力が必要です', '返答にご確認が必要です。'],
      ['ko', '입력이 필요합니다', '응답을 확인해 주십시오.'],
      ['es', 'Se necesita tu entrada', 'Hay una respuesta que requiere tu atención.'],
      ['fr', 'Saisie nécessaire', 'Une réponse attend votre attention.'],
      ['de', 'Eingabe erforderlich', 'Eine Antwort benötigt Ihre Aufmerksamkeit.'],
    ] as const
    for (const [locale, title, body] of expectations) {
      const payload = JSON.parse(buildDeclarativePayload('question', locale, '/?mobile-push=opaque-123', 'push-tag-1'))
      expect(payload.web_push).toBe(8030)
      expect(payload.notification.title).toBe(title)
      expect(payload.notification.body).toBe(body)
      expect(payload.notification.lang).toBe(locale)
      expect(payload.notification.navigate).toBe('/?mobile-push=opaque-123')
      expect(payload.notification.tag).toBe('push-tag-1')
      expect(payload).not.toHaveProperty('options')
      expect(payload.notification).not.toHaveProperty('badge')
      expect(payload.notification).not.toHaveProperty('silent')
      expect(JSON.stringify(payload)).not.toMatch(/transcript|excerpt|private conversation/i)
      expect(Buffer.byteLength(JSON.stringify(payload), 'utf8')).toBeLessThanOrEqual(3072)
    }
  })

  it('has a distinct title and body for every category in all eight locales', () => {
    // A locale added to PushLocale without a complete message table would otherwise fall
    // back to English, or throw while the notification is being built.
    const locales = ['en', 'zh-CN', 'it', 'ja', 'ko', 'es', 'fr', 'de'] as const
    const categories = ['question', 'plan', 'approval', 'response', 'goal', 'failure', 'test'] as const
    for (const locale of locales) {
      const titles = new Set<string>()
      for (const category of categories) {
        const payload = JSON.parse(
          buildDeclarativePayload(category, locale, '/?mobile-push=opaque-123', 'push-tag-1'))
        expect(payload.notification.lang, `${locale}/${category} lang`).toBe(locale)
        expect(payload.notification.title, `${locale}/${category} title`).toBeTruthy()
        expect(payload.notification.body, `${locale}/${category} body`).toBeTruthy()
        expect(buildPushNotificationCopy(category, locale), `${locale}/${category} shared copy`).toEqual({
          title: payload.notification.title, body: payload.notification.body,
        })
        // A missing translation would surface as the English string in a non-English locale.
        if (locale !== 'en') {
          expect(payload.notification.title, `${locale}/${category} must not fall back to en`)
            .not.toBe('Input requested')
        }
        titles.add(payload.notification.title)
      }
      // Seven categories should not all share one title.
      expect(titles.size, `${locale} shares titles across categories`).toBeGreaterThan(1)
    }
  })

  it('rejects navigation that could leave the same-origin root query route', () => {
    for (const navigate of [
      'https://attacker.example/?mobile-push=opaque-123',
      '//attacker.example/?mobile-push=opaque-123',
      '/sessions/opaque-123',
      '/?mobile-push=opaque-123&next=https://attacker.example/',
      '/?mobile-push=',
      '/?mobile-push=opaque-123#fragment',
      '?mobile-push=opaque-123',
    ]) {
      expect(() => buildDeclarativePayload('question', 'en', navigate, 'push-tag-1')).toThrow()
    }
  })

  it('rejects oversized or malformed tags instead of emitting unsafe payloads', () => {
    expect(() => buildDeclarativePayload('response', 'en', '/?mobile-push=opaque-123', 'x'.repeat(4000))).toThrow()
    expect(() => buildDeclarativePayload('response', 'en', '/?mobile-push=opaque-123', '')).toThrow()
  })

  it('uses explicitly supplied custom text without changing navigation or locale', () => {
    const payload = JSON.parse(buildDeclarativePayload(
      'response', 'zh-CN', '/?mobile-push=opaque-123', 'push-tag-1',
      { title: '会话甲', body: '回复已准备好' },
    ))
    expect(payload.notification).toEqual({
      title: '会话甲', body: '回复已准备好', lang: 'zh-CN',
      navigate: '/?mobile-push=opaque-123', tag: 'push-tag-1',
    })
    expect(buildPushNotificationCopy('response', 'zh-CN', { title: '会话甲', body: '回复已准备好' }))
      .toEqual({ title: '会话甲', body: '回复已准备好' })
    expect(() => buildDeclarativePayload('response', 'en', '/?mobile-push=opaque-123', 'push-tag-1',
      { title: '', body: 'x' })).toThrow('push_payload_invalid')
    expect(() => buildDeclarativePayload('response', 'en', '/?mobile-push=opaque-123', 'push-tag-1',
      { title: 'x', body: 'x'.repeat(201) })).toThrow('push_payload_invalid')
  })

  it('allows the exact bare app root only for the test category', () => {
    const testTitles = [['en', 'Test notification'], ['zh-CN', '测试通知'], ['it', 'Notifica di prova']] as const
    for (const [locale, title] of testTitles) {
      const payload = JSON.parse(buildDeclarativePayload('test', locale, '/', 'push-tag-1'))
      expect(payload.notification.navigate).toBe('/')
      expect(payload.notification.title).toBe(title)
    }
    // The Test exception is category-scoped: alerts never gain the bare-root navigation.
    expect(() => buildDeclarativePayload('question', 'en', '/', 'push-tag-1')).toThrow()
    expect(() => buildDeclarativePayload('response', 'zh-CN', '/', 'push-tag-1')).toThrow()
    expect(() => buildDeclarativePayload('goal', 'it', '/', 'push-tag-1')).toThrow()
    // Test keeps the ordinary opaque-reference form available and rejects every other root-relative,
    // querying, hashing or external navigation exactly like the alert categories.
    expect(() => buildDeclarativePayload('test', 'en', '/?mobile-push=opaque-123', 'push-tag-1')).not.toThrow()
    for (const navigate of [
      '',
      '/ ',
      '/?x=1',
      '/sessions/opaque-123',
      '/#fragment',
      '//attacker.example/',
      'https://attacker.example/',
    ]) {
      expect(() => buildDeclarativePayload('test', 'en', navigate, 'push-tag-1')).toThrow()
    }
  })
})
