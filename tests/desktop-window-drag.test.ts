import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

const source = await readFile(new URL('../src/client.ts', import.meta.url), 'utf8')

/**
 * DSH marks every body-level portal `no-drag` on macOS, and Electron composes drag
 * regions from geometry rather than hit testing, so a fixed full-viewport wrapper
 * under `body` erases the title bar's drag region and the window cannot be moved.
 * The wrapper must stay out of the region model while the mask and panel keep
 * their own no-drag box only while they cover the window.
 */
describe('desktop control overlay and window drag regions', () => {
  it('keeps the full-viewport wrapper out of the macOS body-portal region', () => {
    expect(source).toContain("html[data-platform='darwin'] body > .dsh-mobile-control:not(#root){-webkit-app-region:initial}")
  })

  it('keeps the open mask and panel non-draggable', () => {
    expect(source).toMatch(/\.dsh-mobile-control__mask\{[^}]*-webkit-app-region:no-drag/)
    expect(source).toMatch(/\.dsh-mobile-control__panel\{[^}]*-webkit-app-region:no-drag/)
  })
})
