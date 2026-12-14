import { createElement, useSyncExternalStore } from 'react'
import {
  readStatsToggleEnabled,
  subscribeStatsToggleEnabled,
  writeStatsToggleEnabled,
} from './stats-toggle.js'
import type { MobileControlLocale } from './client-messages.js'

/**
 * General-settings row for the statistics-dock control button.
 *
 * Off by default. The button hides and restores the dock, which is one reader's
 * convenience rather than an improvement for everyone, so a dedicated page must not
 * grow a toolbar control nobody asked for. Turning this on is what registers it.
 */
export const STATS_TOGGLE_SETTINGS_ORDER = 16

export const STATS_TOGGLE_COPY = {
  en: {
    title: 'Statistics dock: control button',
    desc: 'Adds a button to the composer toolbar that hides or restores the statistics dock. Off by default.',
    on: 'On',
    off: 'Off',
  },
  'zh-TW': {
    title: '統計欄：控制按鈕',
    desc: '在輸入框工具列上加一個按鈕，用來隱藏或還原統計欄。預設關閉。',
    on: '已開啟',
    off: '已關閉',
  },
  zh: {
    title: '统计栏：控制按钮',
    desc: '在输入框工具栏上加一个按钮，用来隐藏或恢复统计栏。默认关闭。',
    on: '已开启',
    off: '已关闭',
  },
  it: {
    title: 'Dock statistiche: pulsante',
    desc: 'Aggiunge alla barra del campo un pulsante che nasconde o ripristina il dock delle statistiche. Disattivo per impostazione predefinita.',
    on: 'Attivo',
    off: 'Disattivo',
  },
  ja: {
    title: '統計ドック：操作用ボタン',
    desc: '入力欄のツールバーに、統計ドックを隠す／戻すボタンを追加します。初期状態はオフです。',
    on: 'オン',
    off: 'オフ',
  },
  ko: {
    title: '통계 독: 제어 버튼',
    desc: '입력창 도구 모음에 통계 독을 숨기거나 되돌리는 버튼을 추가합니다. 기본값은 꺼짐입니다.',
    on: '켜짐',
    off: '꺼짐',
  },
  es: {
    title: 'Panel de estadísticas: botón',
    desc: 'Añade al compositor un botón que oculta o restaura el panel de estadísticas. Desactivado por defecto.',
    on: 'Activado',
    off: 'Desactivado',
  },
  fr: {
    title: 'Panneau de statistiques : bouton',
    desc: "Ajoute au compositeur un bouton qui masque ou rétablit le panneau de statistiques. Désactivé par défaut.",
    on: 'Activé',
    off: 'Désactivé',
  },
  de: {
    title: 'Statistik-Dock: Schaltfläche',
    desc: 'Fügt der Eingabeleiste eine Schaltfläche hinzu, die das Statistik-Dock ausblendet oder wiederherstellt. Standardmäßig aus.',
    on: 'An',
    off: 'Aus',
  },
} as const

export interface StatsToggleSettingsProps {
  readonly locale: MobileControlLocale
  /** Injected in tests; defaults to the persisted store. */
  readonly read?: () => boolean
  readonly write?: (enabled: boolean) => void
  readonly subscribe?: (listener: (enabled: boolean) => void) => () => void
}

/** Browser-only settings row; toggling it only persists the flag. */
export function StatsToggleSettings({ locale, read, write, subscribe }: StatsToggleSettingsProps): ReturnType<typeof createElement> {
  const readEnabled = read ?? (() => readStatsToggleEnabled())
  const writeEnabled = write ?? ((enabled: boolean) => { writeStatsToggleEnabled(enabled) })
  const subscribeEnabled = subscribe ?? ((listener: (enabled: boolean) => void) => subscribeStatsToggleEnabled(listener))
  const enabled = useSyncExternalStore(subscribeEnabled, readEnabled, () => false)
  const copy = STATS_TOGGLE_COPY[locale]
  // Reuse the shell's switch row markup: the whole row is the hit target, the
  // control keeps a >=44px touch box and a visible focus ring via the shared
  // classes in NATIVE_MOBILE_STYLES.
  return createElement('label', { className: 'dsh-mobile-settings_row', lang: locale === 'zh' ? 'zh-CN' : locale },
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