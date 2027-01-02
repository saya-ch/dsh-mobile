import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const checkerUrl = new URL('../scripts/check-mobile-skill.mjs', import.meta.url)
const checker: {
  validateMobileSkill: (root: string) => Promise<string[]>
} = await import(checkerUrl.href)

const roots: string[] = []
const prefix = 'dsh-mobile-skill-test-'

afterEach(async () => {
  for (const root of roots.splice(0)) {
    if (resolve(root) === root && basename(root).startsWith(prefix) && resolve(root, '..') === resolve(tmpdir())) {
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } else throw new Error('Refusing to remove an unowned mobile skill fixture')
  }
})

async function fixture(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  for (const [name, source] of Object.entries(files)) {
    await mkdir(join(root, name, '..'), { recursive: true })
    await writeFile(join(root, name), source)
  }
  return root
}

function validProviderModule(description = 'Valid DSH Mobile access skill.', includePath = true): string {
  const pathLine = includePath ? 'path: accessPath,' : ''
  return [
    "import { readFile } from 'node:fs/promises'",
    "import { fileURLToPath } from 'node:url'",
    "const accessUrl = new URL('./access.md', import.meta.url)",
    'const accessPath = fileURLToPath(accessUrl)',
    "const resourceBase = { kind: 'directory', path: fileURLToPath(new URL('./', import.meta.url)) }",
    'const candidate = {',
    "  name: 'dsh-mobile-access',",
    `  description: ${JSON.stringify(description)},`,
    `  ${pathLine}`,
    '  resourceBase,',
    '}',
    'const provider = {',
    "  name: 'dsh-mobile',",
    '  list: () => Promise.resolve([candidate]),',
    '  async get(_candidate, options) {',
    "    return { ...candidate, content: await readFile(accessUrl, { encoding: 'utf8', signal: options?.signal }) }",
    '  },',
    '}',
    "export const name = 'dsh-mobile-skill'",
    "export const inject = ['skills']",
    'export function apply(ctx) { return ctx.skills.registerProvider(() => provider) }',
    '',
  ].join('\n')
}

function validFiles(): Record<string, string> {
  return {
    'package.json': JSON.stringify({
      name: 'dsh-mobile',
      exports: {
        './mobile-skill': './packages/mobile-skill/index.mjs',
        './mobile-skill/locale/en.json': './packages/mobile-skill/locale/en.json',
        './mobile-skill/locale/zh.json': './packages/mobile-skill/locale/zh.json',
      },
      optionalDependencies: {
        'dsh-mobile-funnel-win32-x64': '0.9.0',
        'dsh-mobile-funnel-linux-x64': '0.9.0',
      },
    }, null, 2),
    'src/cpolar-component.ts': [
      "export const CPOLAR_VERSION = '3.3.18'",
      "const T = [{ platform: 'win32', arch: 'x64' }, { platform: 'linux', arch: 'x64' }]",
      '',
    ].join('\n'),
    'src/cloudflared-component.ts': [
      "export const CLOUDFLARED_VERSION = '2026.10.7'",
      "const T = [{ platform: 'win32', arch: 'x64' }, { platform: 'linux', arch: 'x64' }]",
      '',
    ].join('\n'),
    'src/frp-component.ts': [
      "export const FRP_VERSION = '0.70.1'",
      "const T = [{ platform: 'win32', arch: 'x64' }, { platform: 'win32', arch: 'arm64' }]",
      '',
    ].join('\n'),
    'src/caddy-component.ts': [
      "export const CADDY_VERSION = '2.11.7'",
      "export const CADDY_DNS_PLUGIN_VERSION = 'v0.4.3'",
      "const T = [{ platform: 'win32', arch: 'x64' }, { platform: 'linux', arch: 'x64' }]",
      '',
    ].join('\n'),
    'src/iroh-component.ts': [
      "export const IROH_VERSION = '0.1.0-alpha.3'",
      "const T = [{ platform: 'win32', arch: 'x64' }, { platform: 'linux', arch: 'x64' }]",
      '',
    ].join('\n'),
    'src/version.ts': "export const MINIMUM_ANDROID_APP_VERSION = '0.2.2'\n",
    'apps/windows/DshMobile.Win/DshMobile.Win.csproj': '<Project><PropertyGroup><Version>0.1.8-alpha</Version></PropertyGroup></Project>\n',
    'src/plugin.ts': [
      'const r1 = `${LOCAL_ADMIN_PREFIX}/diagnostics`',
      'const r2 = `${LOCAL_ADMIN_PREFIX}/remote/control`',
      'const r3 = `${LOCAL_ADMIN_PREFIX}/remote`',
      '',
    ].join('\n'),
    'src/diagnostics.ts': [
      'export type DiagnosticReason =',
      "  | 'lan-ready'",
      "  | 'remote-off'",
      '',
      'const REMOTE_ERROR_GUIDANCE: Readonly<Record<string, string>> = Object.freeze({',
      "  component_missing: 'Install plugin again.',",
      "  iroh_relay_invalid: 'Invalid relay URL.',",
      '})',
      '',
    ].join('\n'),
    'packages/mobile-skill/index.mjs': validProviderModule(),
    'packages/mobile-skill/locale/en.json': JSON.stringify({ meta: { title: 'Skill', description: 'Docs' } }, null, 2),
    'packages/mobile-skill/locale/zh.json': JSON.stringify({ meta: { title: '技能', description: '文档' } }, null, 2),
    'packages/mobile-skill/access.md': [
      '# DSH Mobile access',
      '',
      '## Channels at a glance',
      '',
      'cpolar 3.3.18, cloudflared 2026.10.7, frpc 0.70.1, caddy 2.11.7 (`v0.4.3`), iroh 0.1.0-alpha.3.',
      '',
      '## Other clients and version floors',
      '',
      'Android minimum 0.2.2, Windows 0.1.8-alpha.',
      '',
      'See [channels](references/channels.md#iroh), [api](references/management-api.md), [diag](references/diagnostics.md), and [self](#channels-at-a-glance).',
      '',
    ].join('\n'),
    'packages/mobile-skill/references/channels.md': [
      '# Channels',
      '',
      '## Tailscale Funnel',
      '',
      '### What actually runs',
      '',
      'Targets: `win32-x64`, `linux-x64`, and no `win32-arm64` package.',
      '',
      '## cpolar',
      '',
      '### Component',
      '',
      'Pinned `3.3.18`. Targets: `win32-x64`, `linux-x64`.',
      '',
      '## cloudflared',
      '',
      '### Component',
      '',
      'Pinned `2026.10.7`. Targets: `win32-x64`, `linux-x64`.',
      '',
      '## frp',
      '',
      '### Components',
      '',
      'Pinned `0.70.1`. Targets: `win32-x64`, `win32-arm64`.',
      '',
      '## origin',
      '',
      '### Managed Caddy mode',
      '',
      'Caddy `2.11.7` with DNS plugin `v0.4.3`. Targets: `win32-x64`, `linux-x64`.',
      '',
      '## iroh',
      '',
      '### Component',
      '',
      'Pinned `0.1.0-alpha.3`. Targets: `win32-x64`, `linux-x64`.',
      '',
      '### Relay choice',
      '',
      'Error: `iroh_relay_invalid`, `component_missing`.',
      '',
    ].join('\n'),
    'packages/mobile-skill/references/management-api.md': [
      '# Management API',
      '',
      '- `GET /diagnostics`',
      '- `GET /remote/control`',
      '',
    ].join('\n'),
    'packages/mobile-skill/references/diagnostics.md': [
      '# Diagnostics',
      '',
      '- `lan-ready`',
      '- `remote-off`',
      '',
    ].join('\n'),
  }
}

describe('mobile skill checks', () => {
  it('passes a valid minimal fixture including negated win32-arm64 in Funnel', async () => {
    const root = await fixture(validFiles())
    expect(await checker.validateMobileSkill(root)).toEqual([])
  })

  it('does not let a future version in ### Relay choice satisfy IROH_VERSION in ### Component', async () => {
    const files = validFiles()
    files['src/iroh-component.ts'] = [
      "export const IROH_VERSION = '0.1.0-alpha.4'",
      "const T = [{ platform: 'win32', arch: 'x64' }, { platform: 'linux', arch: 'x64' }]",
      '',
    ].join('\n')
    files['packages/mobile-skill/access.md'] = files['packages/mobile-skill/access.md']!.replace('0.1.0-alpha.3', '0.1.0-alpha.4')
    files['packages/mobile-skill/references/channels.md'] = files['packages/mobile-skill/references/channels.md']!
      .replace('### Relay choice\n', '### Relay choice\n\nFuture `0.1.0-alpha.4`.\n')
    const root = await fixture(files)
    const failures = await checker.validateMobileSkill(root)
    expect(failures.some(f => f.includes('iroh / Component') && f.includes('0.1.0-alpha.4'))).toBe(true)
  })

  it('enforces exact bidirectional targets per component and rejects negated targets as supported', async () => {
    const files = validFiles()
    // Remove win32-arm64 from frp even though Funnel mentions "no `win32-arm64`",
    // and add an extra unsupported darwin-x64 to cpolar.
    files['packages/mobile-skill/references/channels.md'] = files['packages/mobile-skill/references/channels.md']!
      .replace('Pinned `0.70.1`. Targets: `win32-x64`, `win32-arm64`.', 'Pinned `0.70.1`. Targets: `win32-x64`.')
      .replace('Pinned `3.3.18`. Targets: `win32-x64`, `linux-x64`.', 'Pinned `3.3.18`. Targets: `win32-x64`, `linux-x64`, `darwin-x64`.')
      .replace('no `win32-arm64` package.', 'no `win32-arm64` package.')
    const root = await fixture(files)
    const failures = await checker.validateMobileSkill(root)
    expect(failures.some(f => f.includes('frp / Components') && f.includes('missing target win32-arm64'))).toBe(true)
    expect(failures.some(f => f.includes('cpolar / Component') && f.includes('unexpected extra target darwin-x64'))).toBe(true)
  })

  it('rejects a negated target when code actually requires it', async () => {
    const files = validFiles()
    files['packages/mobile-skill/references/channels.md'] = files['packages/mobile-skill/references/channels.md']!
      .replace('Pinned `0.70.1`. Targets: `win32-x64`, `win32-arm64`.', 'Pinned `0.70.1`. Targets: `win32-x64`, no `win32-arm64`.')
    const root = await fixture(files)
    const failures = await checker.validateMobileSkill(root)
    expect(failures.some(f => f.includes('frp / Components') && f.includes('missing target win32-arm64'))).toBe(true)
  })

  it('rejects stale Caddy version, DNS plugin version, and Funnel target', async () => {
    const files = validFiles()
    files['src/caddy-component.ts'] = [
      "export const CADDY_VERSION = '2.11.8'",
      "export const CADDY_DNS_PLUGIN_VERSION = 'v0.4.4'",
      "const T = [{ platform: 'win32', arch: 'x64' }, { platform: 'linux', arch: 'x64' }]",
      '',
    ].join('\n')
    const pkg = JSON.parse(files['package.json']!)
    pkg.optionalDependencies['dsh-mobile-funnel-darwin-arm64'] = '0.9.0'
    files['package.json'] = JSON.stringify(pkg, null, 2)
    const root = await fixture(files)
    const failures = await checker.validateMobileSkill(root)
    expect(failures.some(f => f.includes('origin / Managed Caddy mode (Caddy)') && f.includes('2.11.8'))).toBe(true)
    expect(failures.some(f => f.includes('origin / Managed Caddy mode (DNS plugin)') && f.includes('v0.4.4'))).toBe(true)
    expect(failures.some(f => f.includes('Tailscale Funnel / What actually runs') && f.includes('darwin-arm64'))).toBe(true)
    expect(failures.some(f => f.includes('access.md / Channels at a glance (caddy)') && f.includes('2.11.8'))).toBe(true)
  })

  it('rejects stale version in access.md Channels at a glance even when channels.md is current', async () => {
    const files = validFiles()
    files['packages/mobile-skill/access.md'] = files['packages/mobile-skill/access.md']!
      .replace('cpolar 3.3.18', 'cpolar 3.3.17')
      .replace('iroh 0.1.0-alpha.3.', 'iroh 0.1.0-alpha.30.')
    const root = await fixture(files)
    const failures = await checker.validateMobileSkill(root)
    expect(failures.some(f => f.includes('access.md / Channels at a glance (cpolar)') && f.includes('3.3.18'))).toBe(true)
    expect(failures.some(f => f.includes('access.md / Channels at a glance (iroh)') && f.includes('0.1.0-alpha.3'))).toBe(true)
  })

  it('rejects locale key mismatch and missing package.json locale export', async () => {
    const files = validFiles()
    files['packages/mobile-skill/locale/zh.json'] = JSON.stringify({ meta: { title: '技能' } }, null, 2)
    const pkg = JSON.parse(files['package.json']!)
    delete pkg.exports['./mobile-skill/locale/zh.json']
    files['package.json'] = JSON.stringify(pkg, null, 2)
    const root = await fixture(files)
    const failures = await checker.validateMobileSkill(root)
    expect(failures.some(f => f.includes('locale/zh.json') && f.includes('missing key "meta.description"'))).toBe(true)
    expect(failures.some(f => f.includes('exports["./mobile-skill/locale/zh.json"]'))).toBe(true)
  })

  it('rejects missing path or >500 char description in provider index.mjs', async () => {
    const noPathFiles = validFiles()
    noPathFiles['packages/mobile-skill/index.mjs'] = validProviderModule('Valid desc.', false)
    const noPathRoot = await fixture(noPathFiles)
    const noPathFailures = await checker.validateMobileSkill(noPathRoot)
    expect(noPathFailures.some(f => f.includes('candidate.path must resolve'))).toBe(true)
    expect(noPathFailures.some(f => f.includes('get().path must resolve'))).toBe(true)

    const longDescFiles = validFiles()
    longDescFiles['packages/mobile-skill/index.mjs'] = validProviderModule('x'.repeat(501), true)
    const longDescRoot = await fixture(longDescFiles)
    const longDescFailures = await checker.validateMobileSkill(longDescRoot)
    expect(longDescFailures.some(f => f.includes('at most 500 characters'))).toBe(true)
  })

  it('rejects unlinked files in references/ and broken same-file anchors', async () => {
    const files = validFiles()
    files['packages/mobile-skill/references/extra.md'] = '# Extra\n'
    files['packages/mobile-skill/access.md'] += '\n[BrokenSelf](#nope)\n'
    const root = await fixture(files)
    const failures = await checker.validateMobileSkill(root)
    expect(failures.some(f => f.includes('reference file not linked: packages/mobile-skill/references/extra.md'))).toBe(true)
    expect(failures.some(f => f.includes('missing local fragment: #nope'))).toBe(true)
  })

  it('rejects undocumented LOCAL_ADMIN_PREFIX route, DiagnosticReason, and REMOTE_ERROR_GUIDANCE key', async () => {
    const files = validFiles()
    files['src/plugin.ts'] += '\nconst r4 = `${LOCAL_ADMIN_PREFIX}/remote/new-route`\n'
    files['src/diagnostics.ts'] = files['src/diagnostics.ts']!
      .replace("  | 'remote-off'", "  | 'remote-off'\n  | 'new-diagnostic-reason'")
      .replace("  iroh_relay_invalid: 'Invalid relay URL.',", "  iroh_relay_invalid: 'Invalid relay URL.',\n  new_error_code: 'Something failed.',")
    const root = await fixture(files)
    const failures = await checker.validateMobileSkill(root)
    expect(failures.some(f => f.includes('undocumented route /remote/new-route'))).toBe(true)
    expect(failures.some(f => f.includes('undocumented DiagnosticReason "new-diagnostic-reason"'))).toBe(true)
    expect(failures.some(f => f.includes('undocumented REMOTE_ERROR_GUIDANCE key "new_error_code"'))).toBe(true)
  })

  it('rejects route substring collisions, wrong exports targets, duplicate H2 sections, and missing AbortSignal handling', async () => {
    const files = validFiles()
    files['src/plugin.ts'] += '\nconst r5 = `${LOCAL_ADMIN_PREFIX}/control`\nconst r6 = `${LOCAL_ADMIN_PREFIX}/remote/iroh`\n'
    files['packages/mobile-skill/references/management-api.md'] += '- `POST /remote/iroh/relay`\n'
    const pkg = JSON.parse(files['package.json']!)
    pkg.exports['./mobile-skill'] = './WRONG.mjs'
    pkg.exports['./mobile-skill/locale/zh.json'] = './NONEXISTENT.json'
    files['package.json'] = JSON.stringify(pkg, null, 2)
    files['packages/mobile-skill/references/channels.md'] += '\n## iroh\n\n### Component\n\nPinned `0.1.0-alpha.3`. Targets: `win32-x64`, `linux-x64`.\n'
    files['packages/mobile-skill/index.mjs'] = validProviderModule('Valid desc.', true)
      .replace("return { ...candidate, content: await readFile(accessUrl, { encoding: 'utf8', signal: options?.signal }) }",
        "return { name: candidate.name, path: candidate.path, content: await readFile(accessUrl, 'utf8') }")
    const root = await fixture(files)
    const failures = await checker.validateMobileSkill(root)
    expect(failures.some(f => f.includes('undocumented route /control'))).toBe(true)
    expect(failures.some(f => f.includes('undocumented route /remote/iroh'))).toBe(true)
    expect(failures.some(f => f.includes('exports["./mobile-skill"]'))).toBe(true)
    expect(failures.some(f => f.includes('exports["./mobile-skill/locale/zh.json"]'))).toBe(true)
    expect(failures.some(f => f.includes('duplicate H2 section "## iroh"'))).toBe(true)
    expect(failures.some(f => f.includes('get().resourceBase'))).toBe(true)
    expect(failures.some(f => f.includes('AbortError'))).toBe(true)
  })

  it('rejects brittle source line references while allowing symbol references and fenced examples', async () => {
    const files = validFiles()
    files['packages/mobile-skill/references/channels.md'] += [
      '',
      'Good: `src/frp.ts` (`start()`).',
      '```text',
      'src/plugin.ts:10',
      '```',
      '',
    ].join('\n')
    const okRoot = await fixture(files)
    expect(await checker.validateMobileSkill(okRoot)).toEqual([])

    files['packages/mobile-skill/references/channels.md'] += [
      '',
      'Bad inline: `src/plugin.ts:381`, bare src/frp.ts:520-525, src/plugin.ts:L42, ./src/a.ts#L10, ../../src/c.ts:10, and CJK 见 src/b.ts:9。',
      'Bad config/ext: package.json:42, cordis.patch.yml:10, scripts/deploy.sh:18, native/example.cpp:42.',
      'Bad GitHub blob: https://github.com/saya-ch/dsh-mobile/blob/main/src/plugin.ts#L42',
      '',
    ].join('\n')
    const badRoot = await fixture(files)
    const failures = await checker.validateMobileSkill(badRoot)
    for (const expected of [
      'src/plugin.ts:381',
      'src/frp.ts:520-525',
      'src/plugin.ts:L42',
      './src/a.ts#L10',
      '../../src/c.ts:10',
      'src/b.ts:9',
      'package.json:42',
      'cordis.patch.yml:10',
      'scripts/deploy.sh:18',
      'native/example.cpp:42',
      'https://github.com/saya-ch/dsh-mobile/blob/main/src/plugin.ts#L42',
    ]) {
      expect(failures.some(f => f.includes(`brittle source line reference "${expected}"`))).toBe(true)
    }
  })

  it('runs via CLI with --root', async () => {
    const root = await fixture(validFiles())
    const pass = spawnSync(process.execPath, [fileURLToPath(checkerUrl), '--root', root],
      { encoding: 'utf8', windowsHide: true, timeout: 10_000 })
    expect(pass.status).toBe(0)
    expect(pass.stdout).toContain('mobile skill matches the code it documents')
  })
})
