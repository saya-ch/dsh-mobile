import { createElement, useSyncExternalStore } from 'react'
import {
  readComposerCollapseEnabled,
  subscribeComposerCollapseEnabled,
  writeComposerCollapseEnabled,
} from './composer-collapse.js'
import type { MobileControlLocale } from './client-messages.js'

/**
 * General-settings row for the reading-mode composer-collapse opt-in (issue #194).
 *
 * The row and the layout bundle are separate bundles, so the value is persisted
 * and broadcast by ./composer-collapse.js rather than held in a shared singleton.
 */
export const COMPOSER_COLLAPSE_SETTINGS_ORDER = 15

export const COMPOSER_COLLAPSE_COPY = {
  en: {
    title: 'Reading mode: collapse composer',
    desc: 'Collapse the composer to a slim bar while you read earlier messages (scrolled up, away from the bottom). Scroll back to the bottom, or tap the bar, to restore it. It never collapses while a draft or a running reply is present.',
    on: 'On',
    off: 'Off',
  },
  zh: {
    title: '阅读模式：收起输入栏',
    desc: '向上翻看历史消息、离开底部时，把输入栏收成一条细条；滚回底部或点按细条即恢复。有草稿或回复生成中时不会收起。',
    on: '已开启',
    off: '已关闭',
  },
  it: {
    title: 'Modalità lettura: comprimi il campo',
    desc: 'Riduce il campo a una barra sottile mentre leggi i messaggi precedenti (scorrendo verso l’alto, lontano dal fondo); torna in fondo o tocca la barra per ripristinarlo. Non si comprime con una bozza o una risposta in corso.',
    on: 'Attivo',
    off: 'Disattivo',
  },
  ja: {
    title: 'リーディングモード：入力欄を折りたたむ',
    desc: '過去のメッセージを読むために上へスクロールして最下部から離れている間、入力欄を細いバーに折りたたみます。最下部に戻るかバーをタップすると元に戻ります。下書きがあるときや返信の生成中は折りたたみません。',
    on: 'オン',
    off: 'オフ',
  },
  ko: {
    title: '읽기 모드: 입력창 접기',
    desc: '이전 메시지를 읽으려고 위로 스크롤해 맨 아래에서 멀어지면 입력창을 얇은 막대로 접습니다. 맨 아래로 돌아오거나 막대를 탭하면 다시 펼쳐집니다. 임시 저장된 초안이 있거나 답변을 생성하는 중에는 접지 않습니다.',
    on: '켜짐',
    off: '꺼짐',
  },
  es: {
    title: 'Modo lectura: contraer el editor',
    desc: 'Contrae el compositor en una barra delgada mientras lees mensajes anteriores (desplazado hacia arriba, lejos del final); vuelve al final o toca la barra para restaurarlo. Nunca se contrae si hay un borrador o una respuesta en curso.',
    on: 'Activado',
    off: 'Desactivado',
  },
  fr: {
    title: 'Mode lecture : réduire le champ de saisie',
    desc: "Réduit le champ de saisie en une fine barre pendant que vous relisez les messages précédents (défilement vers le haut, loin du bas) ; revenez en bas ou touchez la barre pour le restaurer. Il n'est jamais réduit en présence d'un brouillon ou d'une réponse en cours.",
    on: 'Activé',
    off: 'Désactivé',
  },
  de: {
    title: 'Lesemodus: Eingabefeld einklappen',
    desc: 'Klappt das Eingabefeld zu einer schmalen Leiste ein, solange Sie frühere Nachrichten lesen (nach oben gescrollt, weg vom Ende); zurück zum Ende scrollen oder die Leiste antippen stellt es wieder her. Bei einem Entwurf oder einer laufenden Antwort wird nie eingeklappt.',
    on: 'Ein',
    off: 'Aus',
  },
} as const

export interface ComposerCollapseSettingsProps {
  readonly locale: MobileControlLocale
  /** Injected in tests; defaults to the persisted store. */
  readonly read?: () => boolean
  readonly write?: (enabled: boolean) => void
  readonly subscribe?: (listener: (enabled: boolean) => void) => () => void
}

/** Browser-only settings row; toggling it only persists the flag. */
export function ComposerCollapseSettings({ locale, read, write, subscribe }: ComposerCollapseSettingsProps): ReturnType<typeof createElement> {
  const readEnabled = read ?? (() => readComposerCollapseEnabled())
  const writeEnabled = write ?? ((enabled: boolean) => { writeComposerCollapseEnabled(enabled) })
  const subscribeEnabled = subscribe ?? ((listener: (enabled: boolean) => void) => subscribeComposerCollapseEnabled(listener))
  const enabled = useSyncExternalStore(subscribeEnabled, readEnabled, () => false)
  const copy = COMPOSER_COLLAPSE_COPY[locale]
  // Reuse the shell's switch row markup: the whole row is the hit target, the
  // control keeps a >=44px touch box and a visible focus ring via the shared
  // classes in NATIVE_MOBILE_STYLES.
  return createElement('label', { className: 'dsh-mobile-settings_row', lang: locale === 'zh' ? 'zh-CN' : locale, 'data-dsh-mobile-composer-collapse': enabled ? 'on' : 'off' },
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
