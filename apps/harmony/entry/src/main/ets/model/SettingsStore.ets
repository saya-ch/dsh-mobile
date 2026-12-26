import { preferences } from '@kit.ArkData'
import { common } from '@kit.AbilityKit'
import { SerialQueue } from '../security/SerialQueue'
import { AppSettings, decodeSettings, defaultSettings, encodeSettings } from './SettingsModels'

const PREFS_NAME: string = 'app_settings'
const SETTINGS_KEY: string = 'settings_v1'

/**
 * Non-secret app preferences store (theme, language, display scale, auto-connect).
 * Credentials stay strictly inside DeviceStore (HUKS AES-256-GCM).
 */
export class SettingsStore {
  private store: preferences.Preferences
  private queue: SerialQueue = new SerialQueue()

  constructor(context: common.UIAbilityContext) {
    this.store = preferences.getPreferencesSync(context, { name: PREFS_NAME })
  }

  /** Fast synchronous read for EntryAbility.onCreate before first frame render. */
  static readSync(context: common.UIAbilityContext): AppSettings {
    try {
      const prefs: preferences.Preferences = preferences.getPreferencesSync(context, { name: PREFS_NAME })
      const raw: preferences.ValueType = prefs.getSync(SETTINGS_KEY, '')
      if (typeof raw !== 'string') return defaultSettings()
      return decodeSettings(raw)
    } catch (_) {
      return defaultSettings()
    }
  }

  async load(): Promise<AppSettings> {
    return this.queue.run(async (): Promise<AppSettings> => {
      try {
        const raw: preferences.ValueType = await this.store.get(SETTINGS_KEY, '')
        if (typeof raw !== 'string') return defaultSettings()
        return decodeSettings(raw)
      } catch (_) {
        return defaultSettings()
      }
    })
  }

  async save(settings: AppSettings): Promise<void> {
    return this.queue.run(async (): Promise<void> => {
      try {
        const encoded: string = encodeSettings(settings)
        await this.store.put(SETTINGS_KEY, encoded)
        await this.store.flush()
      } catch (_) {
        // Non-secret preference write failure never blocks connection flows.
      }
    })
  }

  async updateLastDeviceKey(key: string): Promise<void> {
    return this.queue.run(async (): Promise<void> => {
      try {
        const raw: preferences.ValueType = await this.store.get(SETTINGS_KEY, '')
        const current: AppSettings = typeof raw === 'string' ? decodeSettings(raw) : defaultSettings()
        current.lastDeviceKey = key
        await this.store.put(SETTINGS_KEY, encodeSettings(current))
        await this.store.flush()
      } catch (_) {
        // Non-secret preference write failure never blocks connection flows.
      }
    })
  }
}
