import { UIAbility, AbilityConstant, Want } from '@kit.AbilityKit'
import { window, KeyboardAvoidMode } from '@kit.ArkUI'
import { webview } from '@kit.ArkWeb'

export default class EntryAbility extends UIAbility {
  onCreate(_want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    webview.WebviewController.initializeWebEngine()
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
    })
  }
}
