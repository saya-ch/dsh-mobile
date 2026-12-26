/**
 * Portable user settings model and fail-soft JSON serialization.
 *
 * Uses no HarmonyOS SDK imports so the repository's Node test suite executes
 * the exact production validation logic.
 */

export type ThemeMode = 'system' | 'light' | 'dark'
export type AppLanguage = 'system' | 'en' | 'zh_CN' | 'ja' | 'ko' | 'es' | 'fr' | 'de' | 'it'

export interface AppSettings {
  theme: ThemeMode
  language: AppLanguage
  displayScale: number
  autoConnectLast: boolean
  lastDeviceKey: string
}

export const MIN_DISPLAY_SCALE: number = 80
export const MAX_DISPLAY_SCALE: number = 125
export const DEFAULT_DISPLAY_SCALE: number = 100
export const SUPPORTED_THEMES: ThemeMode[] = ['system', 'light', 'dark']
export const SUPPORTED_LANGUAGES: AppLanguage[] = ['system', 'en', 'zh_CN', 'ja', 'ko', 'es', 'fr', 'de', 'it']

const CONTROL_CHARS: RegExp = /[\u0000-\u001f\u007f]/
const MAX_LAST_DEVICE_KEY_CHARS: number = 128

export function defaultSettings(): AppSettings {
  return {
    theme: 'system',
    language: 'system',
    displayScale: DEFAULT_DISPLAY_SCALE,
    autoConnectLast: true,
    lastDeviceKey: '',
  }
}

export function isValidDisplayScale(value: number): boolean {
  return typeof value === 'number'
    && Number.isFinite(value)
    && !Number.isNaN(value)
    && Number.isInteger(value)
    && value >= MIN_DISPLAY_SCALE
    && value <= MAX_DISPLAY_SCALE
}

export function clampDisplayScale(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Number.isNaN(value)) {
    return DEFAULT_DISPLAY_SCALE
  }
  const rounded: number = Math.round(value)
  if (rounded < MIN_DISPLAY_SCALE) return MIN_DISPLAY_SCALE
  if (rounded > MAX_DISPLAY_SCALE) return MAX_DISPLAY_SCALE
  return rounded
}

/** Maps an app language setting to the system tag accepted by setAppPreferredLanguage. */
export function languageToSystemTag(language: AppLanguage): string {
  if (language === 'system') return 'default'
  if (language === 'zh_CN') return 'zh-Hans'
  return language
}

export function encodeSettings(settings: AppSettings): string {
  const theme: ThemeMode = isSupportedTheme(settings.theme) ? settings.theme : 'system'
  const language: AppLanguage = isSupportedLanguage(settings.language) ? settings.language : 'system'
  const displayScale: number = clampDisplayScale(settings.displayScale)
  const autoConnectLast: boolean = typeof settings.autoConnectLast === 'boolean' ? settings.autoConnectLast : true
  const lastDeviceKey: string = sanitizeLastDeviceKey(settings.lastDeviceKey)
  const payload: AppSettings = {
    theme,
    language,
    displayScale,
    autoConnectLast,
    lastDeviceKey,
  }
  return JSON.stringify(payload)
}

/** Decodes stored settings fail-soft per field so corrupt entries never block startup. */
export function decodeSettings(raw: string): AppSettings {
  const result: AppSettings = defaultSettings()
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 8192) return result
  let parsed: Object
  try {
    parsed = JSON.parse(raw) as Object
  } catch (_) {
    return result
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return result
  const row: Record<string, Object> = parsed as Record<string, Object>

  if (typeof row.theme === 'string' && isSupportedTheme(row.theme)) {
    result.theme = row.theme as ThemeMode
  }
  if (typeof row.language === 'string' && isSupportedLanguage(row.language)) {
    result.language = row.language as AppLanguage
  }
  if (typeof row.displayScale === 'number' && isValidDisplayScale(row.displayScale)) {
    result.displayScale = row.displayScale
  }
  if (typeof row.autoConnectLast === 'boolean') {
    result.autoConnectLast = row.autoConnectLast
  }
  if (typeof row.lastDeviceKey === 'string') {
    result.lastDeviceKey = sanitizeLastDeviceKey(row.lastDeviceKey)
  }
  return result
}

function isSupportedTheme(value: string): boolean {
  return SUPPORTED_THEMES.indexOf(value as ThemeMode) >= 0
}

function isSupportedLanguage(value: string): boolean {
  return SUPPORTED_LANGUAGES.indexOf(value as AppLanguage) >= 0
}

function sanitizeLastDeviceKey(value: string): string {
  if (typeof value !== 'string') return ''
  if (value.length > MAX_LAST_DEVICE_KEY_CHARS || CONTROL_CHARS.test(value)) return ''
  return value
}
