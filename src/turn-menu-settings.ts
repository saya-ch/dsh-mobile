import { createElement, useSyncExternalStore } from 'react'
import {
  readTurnMenuEnabled,
  subscribeTurnMenuEnabled,
  writeTurnMenuEnabled,
} from './turn-menu.js'
import type { MobileControlLocale } from './client-messages.js'

/**
 * General-settings row for the turn-menu opt-in.
 *
 * Off by default. The turn menu changes the Chat tab's click behavior and adds an
 * arrow and menu to the session header, so a dedicated page must keep the stock tab
 * bar until the reader explicitly asks for it. Turning this on registers the header
 * component and installs the controller.
 */
export const TURN_MENU_SETTINGS_ORDER = 18

export const TURN_MENU_COPY = {
  en: {
    title: 'Chat tab turn menu',
    desc: 'Adds an arrow to the Chat tab and opens a turn menu from it. Tap a turn to jump there. Off by default.',
    on: 'On',
    off: 'Off',
  },
  zh: {
    title: '对话标签：按轮次跳转',
    desc: '在对话标签上显示小箭头，点按打开按轮次跳转的菜单。点选某一轮即可跳转。默认关闭。',
    on: '已开启',
    off: '已关闭',
  },
  it: {
    title: 'Scheda Chat: menu dei turni',
    desc: 'Aggiunge una freccia alla scheda Chat e apre un menu dei turni. Tocca un turno per saltarci. Disattivo per impostazione predefinita.',
    on: 'Attivo',
    off: 'Disattivo',
  },
  ja: {
    title: 'チャットタブ：ターン移動メニュー',
    desc: 'チャットタブに小さな矢印を表示し、タップするとターン移動メニューが開きます。ターンを選ぶと移動します。初期状態はオフです。',
    on: 'オン',
    off: 'オフ',
  },
  ko: {
    title: '채팅 탭: 턴 이동 메뉴',
    desc: '채팅 탭에 작은 화살표를 표시하고, 누르면 턴 이동 메뉴가 열립니다. 턴을 선택하면 해당 위치로 이동합니다. 기본값은 꺼짐입니다.',
    on: '켜짐',
    off: '꺼짐',
  },
  es: {
    title: 'Pestaña Chat: menú de turnos',
    desc: 'Añade una flecha a la pestaña Chat y abre un menú de turnos. Toca un turno para ir a él. Desactivado por defecto.',
    on: 'Activado',
    off: 'Desactivado',
  },
  fr: {
    title: 'Onglet Chat : menu des tours',
    desc: "Ajoute une flèche à l’onglet Chat et ouvre un menu des tours. Appuyez sur un tour pour vous y rendre. Désactivé par défaut.",
    on: 'Activé',
    off: 'Désactivé',
  },
  de: {
    title: 'Chat-Tab: Rundenmenü',
    desc: 'Fügt dem Chat-Tab einen kleinen Pfeil hinzu und öffnet damit ein Menü zum Springen zwischen Runden. Tippe auf eine Runde, um dorthin zu springen. Standardmäßig aus.',
    on: 'An',
    off: 'Aus',
  },
} as const

/** Copy for the menu itself, keyed by the same locale selection. */
export interface TurnMenuCopy {
  readonly title: string
  readonly count: (count: number) => string
  readonly turn: (turn: number) => string
  readonly promptEmpty: string
  readonly responseEmpty: string
}

const TURN_MENU_IT_COPY: Record<MobileControlLocale, TurnMenuCopy> = {
  en: {
    title: 'Jump to turn',
    count: count => `${count} ${count === 1 ? 'turn' : 'turns'}`,
    turn: turn => `Turn ${turn}`,
    promptEmpty: 'No prompt preview',
    responseEmpty: 'Response not finished yet',
  },
  zh: {
    title: '按轮次跳转',
    count: count => `共 ${count} 轮`,
    turn: turn => `第 ${turn} 轮`,
    promptEmpty: '暂无提问摘要',
    responseEmpty: '回答尚未完成',
  },
  it: {
    title: 'Vai al turno',
    count: count => `${count} ${count === 1 ? 'turno' : 'turni'}`,
    turn: turn => `Turno ${turn}`,
    promptEmpty: 'Nessuna anteprima della domanda',
    responseEmpty: 'Risposta non ancora completata',
  },
  ja: {
    title: 'ターンへ移動',
    count: count => `全 ${count} ターン`,
    turn: turn => `ターン ${turn}`,
    promptEmpty: '質問のプレビューはありません',
    responseEmpty: '回答はまだ完了していません',
  },
  ko: {
    title: '턴으로 이동',
    count: count => `총 ${count}턴`,
    turn: turn => `${turn}턴`,
    promptEmpty: '질문 미리보기 없음',
    responseEmpty: '응답이 아직 완료되지 않았습니다',
  },
  es: {
    title: 'Ir al turno',
    count: count => `${count} ${count === 1 ? 'turno' : 'turnos'}`,
    turn: turn => `Turno ${turn}`,
    promptEmpty: 'Sin vista previa de la pregunta',
    responseEmpty: 'Respuesta aún sin terminar',
  },
  fr: {
    title: 'Aller au tour',
    count: count => `${count} ${count === 1 ? 'tour' : 'tours'}`,
    turn: turn => `Tour ${turn}`,
    promptEmpty: 'Aucun aperçu de la question',
    responseEmpty: 'Réponse pas encore terminée',
  },
  de: {
    title: 'Zu Runde springen',
    count: count => `${count} ${count === 1 ? 'Runde' : 'Runden'}`,
    turn: turn => `Runde ${turn}`,
    promptEmpty: 'Keine Vorschau der Frage',
    responseEmpty: 'Antwort noch nicht abgeschlossen',
  },
}

/** Localized menu strings; exported so the controller and tests read one source. */
export function turnMenuCopy(locale: MobileControlLocale): TurnMenuCopy {
  return TURN_MENU_IT_COPY[locale] ?? TURN_MENU_IT_COPY.en
}

export interface TurnMenuSettingsProps {
  readonly locale: MobileControlLocale
  /** Injected in tests; defaults to the persisted store. */
  readonly read?: () => boolean
  readonly write?: (enabled: boolean) => void
  readonly subscribe?: (listener: (enabled: boolean) => void) => () => void
}

/** Browser-only settings row; toggling it only persists the flag. */
export function TurnMenuSettings({ locale, read, write, subscribe }: TurnMenuSettingsProps): ReturnType<typeof createElement> {
  const readEnabled = read ?? (() => readTurnMenuEnabled())
  const writeEnabled = write ?? ((enabled: boolean) => { writeTurnMenuEnabled(enabled) })
  const subscribeEnabled = subscribe ?? ((listener: (enabled: boolean) => void) => subscribeTurnMenuEnabled(listener))
  const enabled = useSyncExternalStore(subscribeEnabled, readEnabled, () => false)
  const copy = TURN_MENU_COPY[locale]
  // Reuse the shell's switch row markup: the whole row is the hit target, the
  // control keeps a >=44px touch box and a visible focus ring via the shared
  // classes in NATIVE_MOBILE_STYLES.
  return createElement('label', { className: 'dsh-mobile-settings_row', lang: locale === 'zh' ? 'zh-CN' : locale, 'data-dsh-mobile-turn-menu-setting': enabled ? 'on' : 'off' },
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
