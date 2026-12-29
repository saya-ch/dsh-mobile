import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { TURN_MENU_COPY, TURN_MENU_SETTINGS_ORDER, turnMenuCopy } from '../src/turn-menu-settings.js'
import { BACK_OPENS_DRAWER_SETTINGS_ORDER } from '../src/back-opens-drawer-settings.js'
import { STATS_TOGGLE_SETTINGS_ORDER } from '../src/stats-toggle-settings.js'
import type { MobileControlLocale } from '../src/client-messages.js'

const locales: readonly MobileControlLocale[] = ['en', 'zh', 'it', 'ja', 'ko', 'es', 'fr', 'de']

describe('turn menu settings row', () => {
  const row = readFileSync(new URL('../src/turn-menu-settings.ts', import.meta.url), 'utf8')
  const wiring = readFileSync(new URL('../src/turn-menu.ts', import.meta.url), 'utf8')
  const client = readFileSync(new URL('../src/client.ts', import.meta.url), 'utf8')
  const controller = readFileSync(new URL('../src/session-turn-menu.ts', import.meta.url), 'utf8')

  it('persists only through the shared store', () => {
    expect(row).toContain('readTurnMenuEnabled')
    expect(row).toContain('writeTurnMenuEnabled')
    expect(row).toContain('subscribeTurnMenuEnabled')
  })

  it('starts from the off default rather than a visible one', () => {
    expect(wiring).toContain('unpersistedEnabled ?? false')
  })

  it('routes the gate through the shared decision and asks for the public session slot', () => {
    expect(client).toContain('syncTurnMenuFeature(')
    expect(client).toContain('dedicatedPage: dedicatedStats')
    expect(client).toContain("name: 'conversation.session.header.actions', id: 'dsh-mobile-turn-menu'")
    expect(client).toContain('registerMobileGeneralSetting(ctx.slots, {')
    expect(client).toContain("id: 'dsh-mobile-turn-menu-setting', order: TURN_MENU_SETTINGS_ORDER")
    expect(client).toContain('removeTurnMenuRow()')
    expect(client).toContain('removeTurnMenu();')
  })

  it('registers the settings row only on an authenticated dedicated page', () => {
    expect(client).toContain('const removeTurnMenuRow = dedicatedStats')
  })

  it('uses the public turnOutline projection and the public session loader', () => {
    expect(controller).toContain("readProjection('turnOutline')")
    expect(controller).toContain("context.get('sessions')")
    expect(controller).toContain('loadThrough(seq)')
    expect(controller).toContain('[data-chat-turn]')
    expect(controller).toContain('[data-conversation-scroll]')
    expect(controller).not.toContain('__reactFiber')
    expect(controller).not.toContain('__reactProps')
  })

  it('keeps the menu order after the existing rows', () => {
    expect(TURN_MENU_SETTINGS_ORDER).toBeGreaterThan(STATS_TOGGLE_SETTINGS_ORDER)
    expect(TURN_MENU_SETTINGS_ORDER).toBeGreaterThan(BACK_OPENS_DRAWER_SETTINGS_ORDER)
  })

  it('keeps every locale populated', () => {
    for (const locale of locales) {
      expect(TURN_MENU_COPY[locale].title.length).toBeGreaterThan(0)
      expect(TURN_MENU_COPY[locale].desc.length).toBeGreaterThan(0)
      expect(TURN_MENU_COPY[locale].on).not.toBe(TURN_MENU_COPY[locale].off)
      const copy = turnMenuCopy(locale)
      expect(copy.title.length).toBeGreaterThan(0)
      expect(copy.count(2).length).toBeGreaterThan(0)
      expect(copy.turn(1).length).toBeGreaterThan(0)
      expect(copy.promptEmpty.length).toBeGreaterThan(0)
      expect(copy.responseEmpty.length).toBeGreaterThan(0)
    }
    expect(turnMenuCopy('zh').title).toBe('按轮次跳转')
    expect(turnMenuCopy('zh').count(3)).toBe('共 3 轮')
    expect(turnMenuCopy('zh').turn(2)).toBe('第 2 轮')
  })
})
