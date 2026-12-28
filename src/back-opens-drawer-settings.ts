import { createElement, useSyncExternalStore } from 'react'
import {
  STOCK_DRAWER_OWNER_EVENT,
  isBackOpensDrawerSupported,
  readBackOpensDrawerEnabled,
  subscribeBackOpensDrawerEnabled,
  writeBackOpensDrawerEnabled,
} from './back-opens-drawer.js'
import type { MobileControlLocale } from './client-messages.js'

/**
 * General-settings row for the Android Back-button drawer opt-in.
 *
 * The row and the dedicated layout live in separate bundles, so the value is
 * persisted and broadcast by ./back-opens-drawer.js rather than held in a
 * shared singleton.
 */
export const BACK_OPENS_DRAWER_SETTINGS_ORDER = 17

export const BACK_OPENS_DRAWER_COPY = {
  en: {
    title: 'Back button opens session list',
    desc: 'On narrow screens, press Back to open the session drawer when no panel is open. Press Back to close it, then press again within 1.5 seconds for the usual Android Back action.',
    on: 'On',
    off: 'Off',
  },
  zh: {
    title: '返回键呼出会话列表',
    desc: '窄屏下没有面板展开时，按返回键打开会话抽屉。按返回键关闭抽屉后，1.5 秒内再按一次会执行 Android 默认返回操作。',
    on: '已开启',
    off: '已关闭',
  },
  it: {
    title: 'Il tasto Indietro apre l’elenco delle sessioni',
    desc: 'Sugli schermi stretti, premi Indietro per aprire il cassetto delle sessioni quando non ci sono pannelli aperti. Premi Indietro per chiuderlo e di nuovo entro 1,5 secondi per eseguire l’azione predefinita di Android.',
    on: 'Attivo',
    off: 'Disattivo',
  },
  ja: {
    title: '戻るボタンでセッション一覧を開く',
    desc: '画面幅が狭く、パネルが開いていないときに戻るを押すと、セッションドロワーが開きます。戻るで閉じた後、1.5 秒以内にもう一度押すと Android 標準の戻る操作になります。',
    on: 'オン',
    off: 'オフ',
  },
  ko: {
    title: '뒤로 버튼으로 세션 목록 열기',
    desc: '좁은 화면에서 열린 패널이 없을 때 뒤로 가기를 누르면 세션 서랍이 열립니다. 뒤로 가기로 서랍을 닫은 후 1.5초 안에 다시 누르면 Android의 기본 뒤로 가기 동작이 실행됩니다.',
    on: '켜짐',
    off: '꺼짐',
  },
  es: {
    title: 'El botón Atrás abre la lista de sesiones',
    desc: 'En pantallas estrechas, pulsa Atrás para abrir el cajón de sesiones cuando no haya paneles abiertos. Pulsa Atrás para cerrarlo y vuelve a pulsar en menos de 1,5 segundos para usar la acción habitual de Android.',
    on: 'Activado',
    off: 'Desactivado',
  },
  fr: {
    title: 'Le bouton Retour ouvre la liste des sessions',
    desc: 'Sur un écran étroit, appuyez sur Retour pour ouvrir le tiroir des sessions si aucun panneau n’est ouvert. Appuyez sur Retour pour le fermer, puis à nouveau dans les 1,5 seconde pour effectuer l’action habituelle d’Android.',
    on: 'Activé',
    off: 'Désactivé',
  },
  de: {
    title: 'Zurück-Taste öffnet Sitzungsliste',
    desc: 'Auf schmalen Bildschirmen öffnet Zurück die Sitzungsschublade, wenn kein Bereich geöffnet ist. Schließe sie mit Zurück und drücke innerhalb von 1,5 Sekunden erneut, um die übliche Android-Aktion auszuführen.',
    on: 'Ein',
    off: 'Aus',
  },
} as const

export interface BackOpensDrawerSettingsProps {
  readonly locale: MobileControlLocale
  /** Injected in tests; defaults to Android native bridge detection. */
  readonly isSupported?: () => boolean
  readonly subscribeSupported?: (listener: () => void) => () => void
  /** Injected in tests; defaults to the persisted store. */
  readonly read?: () => boolean
  readonly write?: (enabled: boolean) => void
  readonly subscribe?: (listener: (enabled: boolean) => void) => () => void
}

function defaultIsSupported(): boolean {
  return typeof window !== 'undefined' && isBackOpensDrawerSupported(window)
}

function defaultSubscribeSupported(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  window.addEventListener('dsh-mobile-native-ready', listener)
  window.addEventListener(STOCK_DRAWER_OWNER_EVENT, listener)
  return () => {
    window.removeEventListener('dsh-mobile-native-ready', listener)
    window.removeEventListener(STOCK_DRAWER_OWNER_EVENT, listener)
  }
}

/** Android-App-only settings row; toggling it only persists the flag. */
export function BackOpensDrawerSettings({
  locale,
  isSupported,
  subscribeSupported,
  read,
  write,
  subscribe,
}: BackOpensDrawerSettingsProps): ReturnType<typeof createElement> | null {
  const isSupportedFn = isSupported ?? defaultIsSupported
  const subscribeSupportedFn = subscribeSupported ?? defaultSubscribeSupported
  const readEnabled = read ?? (() => readBackOpensDrawerEnabled())
  const writeEnabled = write ?? ((enabled: boolean) => { writeBackOpensDrawerEnabled(enabled) })
  const subscribeEnabled = subscribe ?? ((listener: (enabled: boolean) => void) => subscribeBackOpensDrawerEnabled(listener))
  const supported = useSyncExternalStore(subscribeSupportedFn, isSupportedFn, () => false)
  const enabled = useSyncExternalStore(subscribeEnabled, readEnabled, () => false)
  if (!supported) return null
  const copy = BACK_OPENS_DRAWER_COPY[locale]
  // Reuse the shell's switch row markup: the whole row is the hit target, the
  // control keeps a >=44px touch box and a visible focus ring via the shared
  // classes in NATIVE_MOBILE_STYLES.
  return createElement('label', { className: 'dsh-mobile-settings_row', lang: locale === 'zh' ? 'zh-CN' : locale, 'data-dsh-mobile-back-opens-drawer': enabled ? 'on' : 'off' },
    createElement('div', { className: 'dsh-mobile-settings_rowText' },
      createElement('div', { className: 'dsh-mobile-settings_title' }, copy.title),
      createElement('div', { className: 'dsh-mobile-settings_desc', 'aria-live': 'polite' }, copy.desc),
    ),
    createElement('input', {
      type: 'checkbox',
      role: 'switch',
      className: 'dsh-mobile-settings_switchInput',
      checked: enabled,
      'aria-label': copy.title,
      'aria-checked': enabled ? 'true' : 'false',
      onChange: (event: { readonly currentTarget: { readonly checked: boolean } }): void => {
        writeEnabled(event.currentTarget.checked)
      },
    }),
    createElement('span', { className: 'dsh-mobile-settings_selector', 'aria-hidden': 'true' }, enabled ? copy.on : copy.off),
  )
}
