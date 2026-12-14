import type { MobileControlLocale } from './client-messages.js'

/** DSH tags, browser language lists and Accept-Language share the same script rules.
 * A declared script wins even when the region normally uses the other script.
 */
export function mobileLanguageTag(tag: string): MobileControlLocale | undefined {
  const [language, scriptOrRegion] = tag.trim().toLowerCase().split(/[-_]/u)
  switch (language) {
    case 'zh':
      return scriptOrRegion === 'hant' || scriptOrRegion === 'tw' || scriptOrRegion === 'hk' || scriptOrRegion === 'mo'
        ? 'zh-TW' : 'zh'
    case 'it': case 'en': case 'ja': case 'ko': case 'es': case 'fr': case 'de':
      return language
    default: return undefined
  }
}

/** Resolve the first supported preference, including a browser fallback when DSH is not ready. */
export function preferredMobileLanguage(tags: readonly string[]): MobileControlLocale {
  for (const tag of tags) {
    const match = mobileLanguageTag(tag)
    if (match !== undefined) return match
  }
  return 'en'
}
