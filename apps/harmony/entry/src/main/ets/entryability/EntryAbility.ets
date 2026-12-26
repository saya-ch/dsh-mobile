import { AbilityConstant, common, Configuration, ConfigurationConstant, UIAbility, Want } from '@kit.AbilityKit'
import { KeyboardAvoidMode, window } from '@kit.ArkUI'
import { webview } from '@kit.ArkWeb'
import { i18n } from '@kit.LocalizationKit'
import { AppSettings, languageToSystemTag, ThemeMode } from '../model/SettingsModels'
import { SettingsStore } from '../model/SettingsStore'
import { DownloadManager } from '../model/DownloadManager'
import { ClientLog } from '../model/ClientLog'

export function resolveIsDark(mode: ThemeMode, isSystemDark: boolean): boolean {
  if (mode === 'dark') return true
  if (mode === 'light') return false
  return isSystemDark
}

export function applyAppColorMode(context: common.UIAbilityContext, mode: ThemeMode): void {
  try {
    let target: ConfigurationConstant.ColorMode = ConfigurationConstant.ColorMode.COLOR_MODE_NOT_SET
    if (mode === 'dark') target = ConfigurationConstant.ColorMode.COLOR_MODE_DARK
    else if (mode === 'light') target = ConfigurationConstant.ColorMode.COLOR_MODE_LIGHT
    context.getApplicationContext().setColorMode(target)
  } catch (_) {
    ClientLog.warn('ability', 'Failed to apply color mode')
  }
}

export function applyWindowSystemBar(win: window.Window, isDark: boolean): void {
  try {
    const contentColor: string = isDark ? '#F0F6FC' : '#111827'
    win.setWindowSystemBarProperties({
      statusBarColor: '#00000000',
      navigationBarColor: '#00000000',
      statusBarContentColor: contentColor,
      navigationBarContentColor: contentColor,
    })
  } catch (_) {
    ClientLog.warn('ability', 'Failed to update system bar properties')
  }
}

export default class EntryAbility extends UIAbility {
  private mainWindow: window.Window | null = null
  private currentTheme: ThemeMode = 'system'
  private isSystemDark: boolean = false
  private avoidAreaListener: ((data: window.AvoidAreaOptions) => void) | null = null

  onCreate(_want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    webview.WebviewController.initializeWebEngine()
    DownloadManager.cleanupStaleFiles(this.context.cacheDir)

    const settings: AppSettings = SettingsStore.readSync(this.context)
    this.currentTheme = settings.theme
    this.isSystemDark = this.context.config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK

    try {
      i18n.System.setAppPreferredLanguage(languageToSystemTag(settings.language))
    } catch (_) {
      ClientLog.warn('ability', 'Failed to set preferred language at startup')
    }

    AppStorage.setOrCreate('themeMode', settings.theme)
    AppStorage.setOrCreate('appLanguage', settings.language)
    AppStorage.setOrCreate('displayScale', settings.displayScale)
    AppStorage.setOrCreate('autoConnectLast', settings.autoConnectLast)
    AppStorage.setOrCreate('isSystemDark', this.isSystemDark)
    AppStorage.setOrCreate('safeTopVp', 0)
    AppStorage.setOrCreate('safeBottomVp', 0)
    AppStorage.setOrCreate('imeVisible', false)
  }

  onConfigurationUpdate(newConfig: Configuration): void {
    const storedTheme: string = AppStorage.get<string>('themeMode') ?? this.currentTheme
    const mode: ThemeMode = storedTheme === 'dark' || storedTheme === 'light' ? storedTheme : 'system'
    this.currentTheme = mode
    if (mode === 'system') {
      const nextDark: boolean = newConfig.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK
      this.isSystemDark = nextDark
      AppStorage.setOrCreate('isSystemDark', nextDark)
    }
    if (this.mainWindow !== null) {
      applyWindowSystemBar(this.mainWindow, resolveIsDark(mode, this.isSystemDark))
    }
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    webview.WebviewController.setWebDebuggingAccess(false)
    windowStage.loadContent('pages/Index', (error) => {
      if (error && error.code) {
        console.error('DSH Mobile HarmonyOS failed to load its connection center')
        return
      }
      // Native resize owns keyboard avoidance; do not add a second CSS IME inset.
      // Apply after loadContent attaches the UI context to the main window.
      try {
        windowStage.getMainWindowSync().getUIContext().setKeyboardAvoidMode(KeyboardAvoidMode.RESIZE)
      } catch (_) {
        console.error('DSH Mobile HarmonyOS failed to configure keyboard resize mode')
      }

      try {
        applyAppColorMode(this.context, this.currentTheme)
        const win: window.Window = windowStage.getMainWindowSync()
        this.mainWindow = win
        win.setWindowLayoutFullScreen(true)
          .then(() => {
            this.syncAvoidAreas(win)
            applyWindowSystemBar(win, resolveIsDark(this.currentTheme, this.isSystemDark))
          })
          .catch(() => {
            ClientLog.warn('ability', 'Failed to enable edge-to-edge full screen layout')
          })
        this.syncAvoidAreas(win)
        applyWindowSystemBar(win, resolveIsDark(this.currentTheme, this.isSystemDark))

        const listener = (data: window.AvoidAreaOptions): void => {
          if (data.type === window.AvoidAreaType.TYPE_SYSTEM ||
            data.type === window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR) {
            this.syncAvoidAreas(win)
          } else if (data.type === window.AvoidAreaType.TYPE_KEYBOARD) {
            AppStorage.setOrCreate('imeVisible', data.area.bottomRect.height > 0)
          }
        }
        this.avoidAreaListener = listener
        win.on('avoidAreaChange', listener)
      } catch (_) {
        ClientLog.warn('ability', 'Failed to configure window safe area and system bars')
      }
    })
  }

  onWindowStageDestroy(): void {
    if (this.mainWindow !== null && this.avoidAreaListener !== null) {
      try {
        this.mainWindow.off('avoidAreaChange', this.avoidAreaListener)
      } catch (_) {
        // Ignore teardown errors.
      }
    }
    this.avoidAreaListener = null
    this.mainWindow = null
  }

  private syncAvoidAreas(win: window.Window): void {
    try {
      const uiContext = win.getUIContext()
      const systemArea: window.AvoidArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM)
      const indicatorArea: window.AvoidArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR)
      const keyboardArea: window.AvoidArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_KEYBOARD)
      const topVp: number = Math.max(0, uiContext.px2vp(systemArea.topRect.height))
      const bottomVp: number = Math.max(0, uiContext.px2vp(indicatorArea.bottomRect.height))
      AppStorage.setOrCreate('safeTopVp', topVp)
      AppStorage.setOrCreate('safeBottomVp', bottomVp)
      AppStorage.setOrCreate('imeVisible', keyboardArea.bottomRect.height > 0)
    } catch (_) {
      ClientLog.warn('ability', 'Failed to read window avoid areas')
    }
  }
}
