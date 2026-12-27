import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const area = manifest.dsh.dataDirs[0]

// This is a declaration contract, not a backup consumer implementation.
// Actual consumer matching is verified separately with an owned fixture.
describe('portable Mobile customization declaration', () => {
  it('keeps the DSH bundle and client loading metadata intact', () => {
    expect(manifest.dsh.bundle).toEqual({ patch: './cordis.patch.yml' })
    expect(manifest.dsh.client).toEqual({
      platform: 'web',
      inject: [
        '@deepseek-ai/dsh-client-connection', '@deepseek-ai/dsh-client-ui-sidebar',
        '@deepseek-ai/dsh-client-ui-conversation', '@deepseek-ai/dsh-api-session-controller',
        '@deepseek-ai/dsh-client-ui-workspace',
      ],
      immediately: true,
    })
  })

  it('selects only standard customization definitions, not the whole state directory', () => {
    expect(manifest.dsh.dataDirsVersion).toBe(2)
    expect(manifest.dsh.dataDirs).toHaveLength(1)
    expect(area).toMatchObject({ id: 'mobile-customizations', root: 'dshHome', path: 'mobile-access', role: 'config' })
    expect(area.include).toEqual([
      'mobile.css', 'mobile.js', 'extensions/*/extension.json', 'extensions/*/host.mjs',
      'extensions/*/mobile.js', 'extensions/*/mobile.css', 'extensions/*/assets/**',
    ])
    expect(area.env).toBeUndefined()
    expect(area.resolve).toBeUndefined()
    expect(area.children).toBeUndefined()
    expect(area.allowOutsideHome).toBeUndefined()
  })

  it('excludes machine state and common secret formats as a second guard', () => {
    expect(area.exclude).toEqual(expect.arrayContaining([
      'devices.json', 'setup.json', 'control.json', 'installation-id', 'client-modules.json',
      'websocket-paths.json', 'mobile-push', 'remote', 'tls', 'iroh-tls', 'components',
      'staging', 'logs', 'state', 'caddy', '*credential*', '*secret*', '*token*',
      '*.key', '*.pem', '*.p8', '*.p12', '*.lock', '*.tmp*', '*.log',
    ]))
  })

  it('labels the scope in all supported interface languages', () => {
    expect(Object.keys(area.label).sort()).toEqual(['de', 'en', 'es', 'fr', 'it', 'ja', 'ko', 'zh'])
    for (const label of Object.values(area.label)) expect(label).toEqual(expect.any(String))
  })
})
