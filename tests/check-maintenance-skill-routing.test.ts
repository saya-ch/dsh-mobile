import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const checkerUrl = new URL('../scripts/check-maintenance-skill-routing.mjs', import.meta.url)
const checker: {
  validateMaintenanceSkills: (root: string) => string[]
} = await import(checkerUrl.href)

const roots: string[] = []
const prefix = 'dsh-mobile-maint-skill-test-'

afterEach(async () => {
  for (const root of roots.splice(0)) {
    if (resolve(root) === root && basename(root).startsWith(prefix) && resolve(root, '..') === resolve(tmpdir())) {
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } else throw new Error('Refusing to remove an unowned maintenance skill fixture')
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

function validFiles(): Record<string, string> {
  return {
    '.agents/skills/dsh-mobile-maintenance/SKILL.md': [
      '---',
      'name: dsh-mobile-maintenance',
      'description: Main entrypoint for maintenance.',
      '---',
      '',
      '# Maintenance',
      '',
      '- Specialist: [plugin](../dsh-mobile-plugin/SKILL.md)',
      '- First section: [guide](references/guide.md#alpha--beta)',
      '- Second section: [guide](references/guide.md#details)',
      '- External: [docs](https://example.invalid/page#not-checked)',
      '- Same file: [self](#maintenance)',
      '',
    ].join('\n'),
    '.agents/skills/dsh-mobile-plugin/SKILL.md': [
      '---',
      'name: dsh-mobile-plugin',
      'description: Specialist plugin maintenance skill.',
      '---',
      '',
      '# Plugin',
      '',
      'Start at [maintenance](../dsh-mobile-maintenance/SKILL.md).',
      'See [guide](../dsh-mobile-maintenance/references/guide.md#alpha--beta).',
      '',
    ].join('\n'),
    '.agents/skills/dsh-mobile-maintenance/references/guide.md': [
      '# Guide',
      '',
      'Short intro line 1.',
      'Short intro line 2.',
      '',
      '## Alpha & Beta',
      '',
      '### Unlinked H3 allowed',
      '',
      'Content.',
      '',
      '## Details',
      '',
      'More content.',
      '',
    ].join('\n'),
  }
}

describe('maintenance skill routing checks', () => {
  it('passes a valid minimal fixture including & slug parity, external #frag, and unlinked H3', async () => {
    const root = await fixture(validFiles())
    expect(checker.validateMaintenanceSkills(root)).toEqual([])
  })

  it('rejects missing frontmatter and broken YAML', async () => {
    const files = validFiles()
    files['.agents/skills/dsh-mobile-plugin/SKILL.md'] = '# Plugin\n\n[back](../dsh-mobile-maintenance/SKILL.md)\n'
    const missingRoot = await fixture(files)
    expect(checker.validateMaintenanceSkills(missingRoot).some(f => f.includes('missing YAML frontmatter'))).toBe(true)

    const badYamlFiles = validFiles()
    badYamlFiles['.agents/skills/dsh-mobile-plugin/SKILL.md'] = '---\nname: dsh-mobile-plugin\ndescription: [unterminated\n---\n\n[back](../dsh-mobile-maintenance/SKILL.md)\n'
    const badYamlRoot = await fixture(badYamlFiles)
    expect(checker.validateMaintenanceSkills(badYamlRoot).some(f => f.includes('invalid YAML frontmatter'))).toBe(true)
  })

  it('rejects frontmatter name mismatch and empty description', async () => {
    const mismatchFiles = validFiles()
    mismatchFiles['.agents/skills/dsh-mobile-plugin/SKILL.md'] = mismatchFiles['.agents/skills/dsh-mobile-plugin/SKILL.md']!
      .replace('name: dsh-mobile-plugin', 'name: wrong-name')
    const mismatchRoot = await fixture(mismatchFiles)
    expect(checker.validateMaintenanceSkills(mismatchRoot).some(f => f.includes('must exactly match directory'))).toBe(true)

    const emptyDescFiles = validFiles()
    emptyDescFiles['.agents/skills/dsh-mobile-plugin/SKILL.md'] = emptyDescFiles['.agents/skills/dsh-mobile-plugin/SKILL.md']!
      .replace('description: Specialist plugin maintenance skill.', 'description: "   "')
    const emptyDescRoot = await fixture(emptyDescFiles)
    expect(checker.validateMaintenanceSkills(emptyDescRoot).some(f => f.includes('non-empty string'))).toBe(true)
  })

  it('ignores commented-out, fenced, and inline-code links (they do not satisfy reachability)', async () => {
    const files = validFiles()
    files['.agents/skills/dsh-mobile-maintenance/SKILL.md'] = [
      '---',
      'name: dsh-mobile-maintenance',
      'description: Main entrypoint.',
      '---',
      '',
      '# Maintenance',
      '',
      '- Specialist: [plugin](../dsh-mobile-plugin/SKILL.md)',
      '<!-- [guide](references/guide.md#alpha--beta) -->',
      '```markdown',
      '[guide](references/guide.md#details)',
      '```',
      '`[guide](references/guide.md#details)`',
      '',
    ].join('\n')
    files['.agents/skills/dsh-mobile-plugin/SKILL.md'] = [
      '---',
      'name: dsh-mobile-plugin',
      'description: Specialist plugin maintenance skill.',
      '---',
      '',
      '# Plugin',
      '',
      'Start at [maintenance](../dsh-mobile-maintenance/SKILL.md).',
      '',
    ].join('\n')
    const root = await fixture(files)
    const failures = checker.validateMaintenanceSkills(root)
    expect(failures.some(f => f.includes('#alpha--beta') && f.includes('not reachable'))).toBe(true)
    expect(failures.some(f => f.includes('#details') && f.includes('not reachable'))).toBe(true)
  })

  it('rejects broken local links without fragment and broken same-file anchors', async () => {
    const files = validFiles()
    files['.agents/skills/dsh-mobile-maintenance/SKILL.md'] += '\n[Missing](references/nope.md)\n[SelfBroken](#does-not-exist)\n'
    const root = await fixture(files)
    const failures = checker.validateMaintenanceSkills(root)
    expect(failures.some(f => f.includes('missing local target: references/nope.md'))).toBe(true)
    expect(failures.some(f => f.includes('missing local fragment: #does-not-exist'))).toBe(true)
  })

  it('rejects orphan specialist SKILL.md and specialist missing back-link', async () => {
    const orphanFiles = validFiles()
    orphanFiles['.agents/skills/dsh-mobile-orphan/SKILL.md'] = [
      '---',
      'name: dsh-mobile-orphan',
      'description: Orphan specialist.',
      '---',
      '',
      '# Orphan',
      '',
      'Back to [maintenance](../dsh-mobile-maintenance/SKILL.md).',
      '',
    ].join('\n')
    const orphanRoot = await fixture(orphanFiles)
    expect(checker.validateMaintenanceSkills(orphanRoot).some(f => f.includes('dsh-mobile-orphan/SKILL.md') && f.includes('not linked from'))).toBe(true)

    const noBackFiles = validFiles()
    noBackFiles['.agents/skills/dsh-mobile-plugin/SKILL.md'] = [
      '---',
      'name: dsh-mobile-plugin',
      'description: Specialist plugin maintenance skill.',
      '---',
      '',
      '# Plugin',
      '',
      'No back-link here.',
      '',
    ].join('\n')
    const noBackRoot = await fixture(noBackFiles)
    expect(checker.validateMaintenanceSkills(noBackRoot).some(f => f.includes('does not link back'))).toBe(true)
  })

  it('rejects orphan reference file, unlinked H2, >10-line pre-H2 intro, and wrong-dir references spoof', async () => {
    const files = validFiles()
    files['.agents/skills/dsh-mobile-maintenance/references/orphan.md'] = '# Orphan\n\n## Lonely\n\nBody.\n'
    files['.agents/skills/dsh-mobile-maintenance/references/guide.md'] = [
      '# Guide',
      '',
      ...Array.from({ length: 11 }, (_, i) => `Intro line ${i + 1}.`),
      '',
      '## Alpha & Beta',
      '',
      'Body.',
      '',
      '## Details',
      '',
      'Body.',
      '',
      '## Extra H2',
      '',
      'Body.',
      '',
    ].join('\n')
    files['.agents/skills/other/references/guide.md'] = '# Spoof\n\n## Extra H2\n'
    files['.agents/skills/dsh-mobile-plugin/SKILL.md'] += '\n[Spoof](../other/references/guide.md#extra-h2)\n'
    const root = await fixture(files)
    const failures = checker.validateMaintenanceSkills(root)
    expect(failures.some(f => f.includes('references/orphan.md#lonely') && f.includes('not reachable'))).toBe(true)
    expect(failures.some(f => f.includes('pre-H2 intro has 11 non-empty lines'))).toBe(true)
    expect(failures.some(f => f.includes('references/guide.md#extra-h2') && f.includes('not reachable'))).toBe(true)
  })

  it('rejects pre-H1 intro lines, inline-code <!-- hiding links, nested references/sub/*.md, >1024 descriptions, and non-object YAML', async () => {
    const files = validFiles()
    files['.agents/skills/dsh-mobile-maintenance/references/guide.md'] = [
      ...Array.from({ length: 11 }, (_, i) => `Pre-H1 rule ${i + 1}.`),
      '# Guide',
      '',
      '## Alpha & Beta',
      '',
      'Body.',
      '',
      '## Details',
      '',
      'Body.',
      '',
    ].join('\n')
    files['.agents/skills/dsh-mobile-maintenance/references/sub/nested.md'] = '# Nested\n\n## Hidden\n\n[Broken](../../nope.md)\n'
    files['.agents/skills/dsh-mobile-plugin/SKILL.md'] = [
      '---',
      'name: dsh-mobile-plugin',
      `description: "${'d'.repeat(1025)}"`,
      '---',
      '',
      'Use `<!--` safely.',
      '',
      '[back](../dsh-mobile-maintenance/SKILL.md)',
      '[BrokenAfterInline](references/nope.md)',
      '<!-- end -->',
      '',
    ].join('\n')
    files['.agents/skills/dsh-mobile-extra/SKILL.md'] = '---\n- not-a-mapping\n---\n\n[back](../dsh-mobile-maintenance/SKILL.md)\n'
    const root = await fixture(files)
    const failures = checker.validateMaintenanceSkills(root)
    expect(failures.some(f => f.includes('pre-H2 intro has 11 non-empty lines'))).toBe(true)
    expect(failures.some(f => f.includes('references/sub/nested.md#hidden') && f.includes('not reachable'))).toBe(true)
    expect(failures.some(f => f.includes('references/sub/nested.md') && f.includes('missing local target'))).toBe(true)
    expect(failures.some(f => f.includes('at most 1024 characters'))).toBe(true)
    expect(failures.some(f => f.includes('missing local target') && f.includes('references/nope.md'))).toBe(true)
    expect(failures.some(f => f.includes('dsh-mobile-extra/SKILL.md') && f.includes('YAML frontmatter must be a mapping object'))).toBe(true)
  })

  it('runs via CLI with --root', async () => {
    const root = await fixture(validFiles())
    const pass = spawnSync(process.execPath, [fileURLToPath(checkerUrl), '--root', root],
      { encoding: 'utf8', windowsHide: true, timeout: 10_000 })
    expect(pass.status).toBe(0)
    expect(pass.stdout).toContain('maintenance skill routing ok')

    await writeFile(join(root, '.agents/skills/dsh-mobile-maintenance/references/guide.md'), '# Guide\n\n## Unlinked\n')
    const fail = spawnSync(process.execPath, [fileURLToPath(checkerUrl), '--root', root],
      { encoding: 'utf8', windowsHide: true, timeout: 10_000 })
    expect(fail.status).toBe(1)
    expect(fail.stderr).toContain('not reachable')
  })
})
