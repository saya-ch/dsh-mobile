import { createElement, useSyncExternalStore } from 'react'
import {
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
    desc: 'In the Android App, pressing Back when no panel is open opens the session drawer instead of leaving the app. Pressing Back while the drawer is open closes it; pressing Back again within 1.5 seconds leaves the app.',
    on: 'On',
    off: 'Off',
  },
  zh: {
    title: '返回键呼出会话列表',
    desc: '在 Android App 中，无面板展开时按返回键会打开会话抽屉而不是退出应用。抽屉展开时按返回键会将其关闭，1.5 秒内再次按返回键则退出应用。',
    on: '已开启',
    off: '已关闭',
  },
  it: {
    title: 'Il tasto Indietro apre l’elenco delle sessioni',
    desc: 'Nell’app Android, premere Indietro senza pannelli aperti apre il cassetto delle sessioni invece di uscire dall’app. Con il cassetto aperto lo chiude; premendo di nuovo Indietro entro 1,5 secondi si esce dall’app.',
    on: 'Attivo',
    off: 'Disattivo',
  },
  ja: {
    title: '戻るボタンでセッション一覧を開く',
    desc: 'Android アプリでパネルが開いていないときに戻るを押すと、アプリを離れずにセッションドロワーを開きます。ドロワーが開いているときに押すと閉じ、1.5 秒以内にもう一度押すとアプリを離れます。',
    on: 'オン',
    off: 'オフ',
  },
  ko: {
    title: '뒤로 버튼으로 세션 목록 열기',
    desc: 'Android 앱에서 열린 패널이 없을 때 뒤로 가기를 누르면 앱을 나가는 대신 세션 서랍을 엽니다. 서랍이 열린 상태에서 누르면 닫히고, 1.5초 안에 다시 누르면 앱을 나갑니다.',
    on: '켜짐',
    off: '꺼짐',
  },
  es: {
    title: 'El botón Atrás abre la lista de sesiones',
    desc: 'En la app de Android, pulsar Atrás sin paneles abiertos abre el cajón de sesiones en lugar de salir de la app. Si el cajón está abierto, lo cierra; si vuelves a pulsar Atrás en 1,5 segundos, sales de la app.',
    on: 'Activado',
    off: 'Desactivado',
  },
  fr: {
    title: 'Le bouton Retour ouvre la liste des sessions',
    desc: 'Dans l’application Android, appuyer sur Retour lorsqu’aucun panneau n’est ouvert ouvre le tiroir des sessions au lieu de quitter l’application. S’il est ouvert, Retour le ferme ; un second appui dans les 1,5 seconde quitte l’application.',
    on: 'Activé',
    off: 'Désactivé',
  },
  de: {
    title: 'Zurück-Taste öffnet Sitzungsliste',
    desc: 'In der Android-App öffnet Zurück die Sitzungsschublade, wenn kein Bereich geöffnet ist, statt die App zu verlassen. Ist die Schublade offen, schließt Zurück sie; erneutes Drücken innerhalb von 1,5 Sekunden verlässt die App.',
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
  return typeof window !== 'undefined'
    && isBackOpensDrawerSupported(window, typeof document === 'undefined' ? null : document)
}

function defaultSubscribeSupported(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  window.addEventListener('dsh-mobile-native-ready', listener)
  return () => { window.removeEventListener('dsh-mobile-native-ready', listener) }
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
