import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const docsCheckerUrl = new URL('../scripts/check-docs.mjs', import.meta.url)
const docsChecker: {
  decodeEntities: (text: string) => string
  visibleMarkdown: (source: string, file?: string, errors?: Array<{ file: string; line: number; message: string }>) => string
  withoutInlineCode: (text: string) => string
} = await import(docsCheckerUrl.href)

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

// Construct the auth-protected console host neutrally so this test never embeds it literally.
const privateConsoleHost = ['dsh', 'saya', 'work'].join('.')
const privateConsolePattern = new RegExp(`(?<![A-Za-z0-9-])${escapeRegExp(privateConsoleHost)}(?![A-Za-z0-9-])`, 'iu')

const binaryExtensions = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.svgz',
  '.pdf', '.zip', '.tgz', '.gz', '.tar', '.exe', '.dll', '.pdb',
  '.so', '.dylib', '.apk', '.aab', '.jks', '.keystore', '.woff', '.woff2', '.ttf', '.otf',
  '.mp4', '.webm', '.mp3', '.wav', '.ogg', '.bin', '.wasm', '.jar', '.class',
])

function findPrivateConsoleHosts(text: string): string[] {
  const hits: string[] = []
  for (const [index, line] of text.split(/\r?\n/u).entries()) {
    if (privateConsolePattern.test(line)) hits.push(`line ${index + 1}`)
  }
  return hits
}

function globToRegExp(glob: string): RegExp {
  let out = '^'
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!
    if (ch === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        out += '(?:.*/)?'
        i += 2
      } else {
        out += '.*'
        i += 1
      }
    } else if (ch === '*') {
      out += '[^/]*'
    } else if (ch === '?') {
      out += '[^/]'
    } else {
      out += escapeRegExp(ch)
    }
  }
  return new RegExp(`${out}$`, 'u')
}

function isPackagedPath(relPath: string, files: readonly string[]): boolean {
  const normalized = relPath.replaceAll('\\', '/')
  if (normalized === 'package.json') return true
  return files.some(entry => {
    const clean = entry.replaceAll('\\', '/').replace(/\/+$/u, '')
    if (clean === normalized) return true
    if (clean.includes('*') || clean.includes('?')) return globToRegExp(clean).test(normalized)
    return normalized.startsWith(`${clean}/`)
  })
}

function findUnpackagedDocLinks(
  docPath: string,
  markdown: string,
  root: string,
  packagedFiles: readonly string[],
): Array<{ raw: string; resolved: string }> {
  const prose = docsChecker.withoutInlineCode(docsChecker.visibleMarkdown(markdown, docPath, []))
  const targets: string[] = []
  for (const line of prose.split('\n')) {
    const def = /^ {0,3}\[(?!\^)[^\]]+\]:\s*(<[^>]+>|\S+)/u.exec(line)
    if (def?.[1] !== undefined) targets.push(def[1].replace(/^<|>$/gu, ''))
  }
  for (const match of prose.matchAll(/\]\(\s*(<[^>]+>|(?:\\.|[^\s()\\]|\([^()]*\))+)(?:\s+["'][^\n]*?["'])?\s*\)/gu)) {
    targets.push(match[1]!.replace(/^<|>$/gu, '').replace(/\\([()])/gu, '$1'))
  }
  for (const match of prose.matchAll(/<\/?[a-z][\w-]*\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/giu)) {
    for (const attr of match[0].matchAll(/\b(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/giu)) {
      const value = attr[1] ?? attr[2] ?? attr[3]
      if (value !== undefined) targets.push(value)
    }
  }
  const problems: Array<{ raw: string; resolved: string }> = []
  for (const rawTarget of targets) {
    const raw = docsChecker.decodeEntities(rawTarget)
    if (/^[a-z][a-z\d+.-]*:|^\/\/|^#|^\//iu.test(raw)) continue
    let target: string
    try {
      target = decodeURIComponent(raw.split('#')[0]!.split('?')[0]!)
    } catch {
      problems.push({ raw, resolved: '<invalid-url-encoding>' })
      continue
    }
    if (target === '') continue
    const resolved = relative(root, resolve(root, dirname(docPath), target)).replaceAll('\\', '/')
    if (!isPackagedPath(resolved, packagedFiles)) {
      problems.push({ raw, resolved })
    }
  }
  return problems
}

function parseAndroidDebugVersion(gradle: string): { versionName: string; debugBuildNumber: number } {
  const versionMatch = /^\s*versionName\s*=\s*"([^"]+)"\s*$/mu.exec(gradle)
  const debugMatch = /^\s*val\s+debugBuildNumber\s*=\s*(\d+)\s*$/mu.exec(gradle)
  if (versionMatch?.[1] === undefined || debugMatch?.[1] === undefined) {
    throw new Error('Could not parse versionName and debugBuildNumber from build.gradle.kts')
  }
  return { versionName: versionMatch[1], debugBuildNumber: Number(debugMatch[1]) }
}

function validateAndroidDebugVersionDocs(
  readmeEn: string,
  readmeZh: string,
  versionName: string,
  debugBuildNumber: number,
): string[] {
  const expected = `${versionName}-debug.${debugBuildNumber}`
  const next = `${versionName}-debug.${debugBuildNumber + 1}`
  const errors: string[] = []
  const checks = [
    { name: 'apps/mobile/README.md', text: readmeEn, currentPattern: /\bcurrently\s+`([^`]+-debug\.\d+)`/gu },
    { name: 'apps/mobile/README.zh-CN.md', text: readmeZh, currentPattern: /当前版本为\s*`([^`]+-debug\.\d+)`/gu },
  ]
  for (const { name, text, currentPattern } of checks) {
    if (!text.includes(`debugBuildNumber = ${debugBuildNumber}`)) {
      errors.push(`${name}: missing "debugBuildNumber = ${debugBuildNumber}"`)
    }
    if (!text.includes(expected)) {
      errors.push(`${name}: missing "${expected}"`)
    }
    if (!text.includes(next)) {
      errors.push(`${name}: missing next example "${next}"`)
    }
    const matches = [...text.matchAll(currentPattern)].map(match => match[1]!)
    if (matches.length === 0) {
      errors.push(`${name}: current debug version statement missing, expected "${expected}"`)
    }
    for (const found of matches) {
      if (found !== expected) {
        errors.push(`${name}: current debug version says "${found}", expected "${expected}"`)
      }
    }
  }
  return errors
}

function containsContributingToken(text: string, token: string): boolean {
  const escaped = escapeRegExp(token)
  // Generic single-word npm scripts must appear as a command (with exact script-name boundaries)
  // or code span so ordinary prose and prefixed commands like `build:funnel-host` cannot pass.
  if (token === 'test' || token === 'build' || token === 'typecheck') {
    return new RegExp(`(?:(?<![A-Za-z0-9:._/-])npm run ${escaped}(?![A-Za-z0-9:._/-])|\`${escaped}\`)`, 'u').test(text)
  }
  return new RegExp(`(?<![A-Za-z0-9_/-])${escaped}(?![A-Za-z0-9_/-]|[:.][A-Za-z0-9_/-])`, 'u').test(text)
}

function validateContributingCoverage(
  contributing: string,
  pkg: { scripts: Record<string, string> },
): string[] {
  const missing: string[] = []
  const verify = pkg.scripts.verify ?? ''
  const verifySteps = verify.split('&&').map(part => part.trim())
  const requiredTokens = new Set<string>()
  for (const step of verifySteps) {
    const npmRun = /^npm run ([a-z0-9:_-]+)$/u.exec(step)
    if (npmRun?.[1] !== undefined) {
      const name = npmRun[1]
      if (name.startsWith('check:') || name === 'typecheck' || name === 'test' || name === 'build') {
        requiredTokens.add(name)
      }
      continue
    }
    const directScript = /^node \.\/(scripts\/check-[a-z0-9._-]+\.mjs)$/u.exec(step)
    if (directScript?.[1] !== undefined) {
      requiredTokens.add(directScript[1])
    }
  }
  for (const scriptName of Object.keys(pkg.scripts)) {
    if (scriptName.startsWith('smoke:')) requiredTokens.add(scriptName)
  }
  for (const token of [...requiredTokens].sort()) {
    if (!containsContributingToken(contributing, token)) {
      missing.push(token)
    }
  }
  return missing
}

function validateCpolarSubdomainYamlQuoting(markdown: string): string[] {
  const errors: string[] = []
  const lines = markdown.replaceAll('\r\n', '\n').split('\n')
  let inYaml = false
  let fenceChar = ''
  let fenceLen = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const fence = /^ {0,3}(?:>\s*)?(`{3,}|~{3,})(.*)$/u.exec(line)
    if (!inYaml && fence !== null) {
      const firstToken = fence[2]!.trim().split(/\s+/u)[0]?.toLowerCase() ?? ''
      if (firstToken === 'yaml' || firstToken === 'yml') {
        inYaml = true
        fenceChar = fence[1]![0]!
        fenceLen = fence[1]!.length
      }
      continue
    }
    if (inYaml && fence !== null && fence[1]![0] === fenceChar && fence[1]!.length >= fenceLen && fence[2]!.trim() === '') {
      inYaml = false
      continue
    }
    if (!inYaml) continue
    const kv = /^(?:>\s*)?\s*(?:["']?cpolarSubdomain["']?)\s*:\s*(.*)$/u.exec(line)
    if (kv === null) continue
    const rawValue = kv[1]!.trim()
    // Empty or comment-only value means omitted/unset in YAML.
    if (rawValue === '' || rawValue.startsWith('#')) continue
    const isValidDoubleQuoted = /^"(?:[^"\\]|\\.)*"(?:\s+#.*)?$/u.test(rawValue)
    const isValidSingleQuoted = /^'(?:[^']|'')*'(?:\s+#.*)?$/u.test(rawValue)
    if (!isValidDoubleQuoted && !isValidSingleQuoted) {
      errors.push(`line ${i + 1}: unquoted cpolarSubdomain value "${rawValue}"`)
    }
  }
  return errors
}

function extractNumberedHeadings(markdown: string): string[] {
  const visible = docsChecker.visibleMarkdown(markdown, '', [])
  return visible
    .split('\n')
    .map(line => line.trim())
    .filter(line => /^## \d+\. .+$/u.test(line))
}

function validateGovernanceWindowsRow(governance: string, workflow: string): string[] {
  const errors: string[] = []
  if (!workflow.includes("$version -match '-'")) {
    errors.push('.github/workflows/windows-release.yml: expected $version -match \'-\' prerelease rule')
  }
  if (!/\$prereleaseFlag\s*=\s*if\s*\(\$isPrerelease\)\s*\{\s*'--prerelease'\s*\}\s*else\s*\{\s*'--prerelease=false'\s*\}/u.test(workflow)) {
    errors.push('.github/workflows/windows-release.yml: expected $isPrerelease to map to --prerelease / --prerelease=false')
  }
  for (const line of governance.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!/^\|\s*Windows client\s*\|/iu.test(trimmed)) continue
    if (/\|\s*prerelease\s+archive\s+(?:and|&)\s+installer\.?\s*\|/iu.test(trimmed)) {
      errors.push('GOVERNANCE.md: Windows client track is still labeled unconditionally as "prerelease archive and installer"')
    }
  }
  return errors
}

function validateWindowsArchitectureLanguages(
  doc: string,
  docLabel: string,
  source: string,
  pickerSource: string,
): string[] {
  const errors: string[] = []
  if (!source.includes('class InterfaceLanguages') || !/\bAll\s*=/u.test(source)) {
    errors.push('InterfaceLanguages.cs: expected InterfaceLanguages.All registry')
  }
  if (!pickerSource.includes('InterfaceLanguages.All')) {
    errors.push('MainWindow.Language.cs: expected language picker to consume InterfaceLanguages.All')
  }
  if (!doc.includes('InterfaceLanguages.All')) {
    errors.push(`${docLabel}: must document registration in InterfaceLanguages.All`)
  }
  if (/\bno code changes\b|无需修改代码/iu.test(doc)) {
    errors.push(`${docLabel}: falsely claims adding a language needs no code changes`)
  }
  return errors
}

function validateLoopbackTunnelPortDocs(markdown: string, docLabel: string, managedSetup: string): string[] {
  const errors: string[] = []
  if (!managedSetup.includes('loopbackTunnelPort') || !managedSetup.includes('listenPort')) {
    errors.push('src/managed-setup.ts: expected distinct loopbackTunnelPort and listenPort fields')
  }
  const withoutComments = markdown.replace(/<!--[\s\S]*?-->/gu, '')
  const lines = withoutComments.split(/\r?\n/u)
  let inCode = false
  let fenceChar = ''
  let fenceLen = 0
  const unsafeProse = /\b(?:change|set)\s+(?:the\s+)?computer-side\s+`?localPort`?\s*(?:to|=)\s*`?(\d+)`?|(?:把|将)电脑端\s*`?localPort`?\s*(?:改成|设为|设置为)\s*`?(\d+)`?/giu
  const negationBefore = /(?:do not|don't|never|not|不要把?|切勿把?)\s*(?:[^.;!。；！]{0,40})$/iu
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const fence = /^ {0,3}(?:>\s*)?(`{3,}|~{3,})(.*)$/u.exec(line)
    if (!inCode && fence !== null) {
      inCode = true
      fenceChar = fence[1]![0]!
      fenceLen = fence[1]!.length
      continue
    }
    if (inCode && fence !== null && fence[1]![0] === fenceChar && fence[1]!.length >= fenceLen && fence[2]!.trim() === '') {
      inCode = false
      continue
    }
    if (inCode) {
      const stripped = line.replace(/#.*$/u, '')
      const assigned = /\blocalPort\s*[:=]\s*(\d+)\b/iu.exec(stripped)
      // Reject the custom tunnel-port example (6000) while still allowing a non-default listenPort (e.g. 4443).
      if (assigned?.[1] === '6000') {
        errors.push(`${docLabel}:${i + 1}: computer-side localPort must not match custom tunnel port 6000`)
      }
      continue
    }
    for (const match of line.matchAll(unsafeProse)) {
      const port = match[1] ?? match[2]
      if (port === '3443') continue
      const prefix = line.slice(Math.max(0, match.index - 60), match.index)
      const sameClause = prefix.split(/[.;!。；！]/u).at(-1) ?? ''
      if (negationBefore.test(sameClause)) continue
      errors.push(`${docLabel}:${i + 1}: must not instruct setting computer-side localPort to ${port}`)
    }
  }
  return errors
}

describe('documentation-to-source contract checks', () => {
  it('keeps all tracked text files free of the private console host', async () => {
    const tracked = execFileSync('git', ['ls-files', '-z'], {
      cwd: repoRoot, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024,
    }).split('\0').filter(Boolean)

    const hits: string[] = []
    for (const file of tracked) {
      const dot = file.lastIndexOf('.')
      if (dot >= 0 && binaryExtensions.has(file.slice(dot).toLowerCase())) continue
      const content = await readFile(resolve(repoRoot, file), 'utf8')
      if (content.includes('\0')) continue
      const found = findPrivateConsoleHosts(content)
      if (found.length > 0) hits.push(`${file} (${found.join(', ')})`)
    }
    expect(hits).toEqual([])

    // Negative controls
    expect(findPrivateConsoleHosts('Public site: https://dsh-mobile.saya.work/en/')).toEqual([])
    expect(findPrivateConsoleHosts(`Private: https://${privateConsoleHost}/`)).toEqual(['line 1'])
    expect(findPrivateConsoleHosts(`Bare ${privateConsoleHost} reference`)).toEqual(['line 1'])
  })

  it('ensures relative links inside npm-packaged docs stay inside package.json "files"', async () => {
    // Root README*.md and apps/mobile/README*.md are intentionally excluded: GitHub-facing
    // READMEs legitimately link repo-only files such as CONTRIBUTING.md and build.gradle.kts.
    const pkg = JSON.parse(await readFile(resolve(repoRoot, 'package.json'), 'utf8')) as { files: string[] }
    const packagedDocs = pkg.files.filter(entry => entry.startsWith('docs/') && entry.endsWith('.md'))
    const violations: Array<{ doc: string; raw: string; resolved: string }> = []
    for (const doc of packagedDocs) {
      const markdown = await readFile(resolve(repoRoot, doc), 'utf8')
      for (const issue of findUnpackagedDocLinks(doc, markdown, repoRoot, pkg.files)) {
        violations.push({ doc, ...issue })
      }
    }
    expect(violations).toEqual([])

    // Negative controls (inline, reference, HTML, entity-encoded, malformed encoding, and globs)
    const sampleFiles = ['docs/README.md', 'docs/WEB_PUSH.md', 'lib/**/*.mjs']
    expect(isPackagedPath('lib/sub/foo.mjs', sampleFiles)).toBe(true)
    expect(isPackagedPath('docs/other.md', ['docs/*.md'])).toBe(true)
    expect(findUnpackagedDocLinks(
      'docs/README.md',
      [
        '[Excluded](INFISTAR.md)',
        '[Ref][c]',
        '[c]: ../CONTRIBUTING.md#select-behavior-checks',
        '<a href="../CONTRIBUTING.md&#x23;top">Link</a>',
        '[Bad](%E0%A4%A)',
      ].join('\n'),
      repoRoot,
      sampleFiles,
    )).toEqual([
      { raw: '../CONTRIBUTING.md#select-behavior-checks', resolved: 'CONTRIBUTING.md' },
      { raw: 'INFISTAR.md', resolved: 'docs/INFISTAR.md' },
      { raw: '%E0%A4%A', resolved: '<invalid-url-encoding>' },
      { raw: '../CONTRIBUTING.md#top', resolved: 'CONTRIBUTING.md' },
    ])
    expect(findUnpackagedDocLinks(
      'docs/README.md',
      '[Contributing](https://github.com/saya-ch/dsh-mobile/blob/main/CONTRIBUTING.md#select-behavior-checks)',
      repoRoot,
      sampleFiles,
    )).toEqual([])
  })

  it('keeps Android Debug version docs synced with build.gradle.kts', async () => {
    const [gradle, readmeEn, readmeZh] = await Promise.all([
      readFile(resolve(repoRoot, 'apps/mobile/android/app/build.gradle.kts'), 'utf8'),
      readFile(resolve(repoRoot, 'apps/mobile/README.md'), 'utf8'),
      readFile(resolve(repoRoot, 'apps/mobile/README.zh-CN.md'), 'utf8'),
    ])
    const { versionName, debugBuildNumber } = parseAndroidDebugVersion(gradle)
    expect(validateAndroidDebugVersionDocs(readmeEn, readmeZh, versionName, debugBuildNumber)).toEqual([])

    // Negative controls (including a stale second occurrence)
    expect(validateAndroidDebugVersionDocs(readmeEn, readmeZh, versionName, debugBuildNumber + 1).length).toBeGreaterThanOrEqual(2)
    expect(validateAndroidDebugVersionDocs(readmeEn, readmeZh, '9.9.9', debugBuildNumber).length).toBeGreaterThanOrEqual(2)
    expect(validateAndroidDebugVersionDocs(
      `${readmeEn}\ncurrently \`0.1.0-debug.1\``,
      readmeZh,
      versionName,
      debugBuildNumber,
    ).some(error => error.includes('0.1.0-debug.1'))).toBe(true)
  })

  it('documents every verify gate and smoke script in CONTRIBUTING.md', async () => {
    const [contributing, pkgRaw] = await Promise.all([
      readFile(resolve(repoRoot, 'CONTRIBUTING.md'), 'utf8'),
      readFile(resolve(repoRoot, 'package.json'), 'utf8'),
    ])
    const pkg = JSON.parse(pkgRaw) as { scripts: Record<string, string> }
    expect(validateContributingCoverage(contributing, pkg)).toEqual([])

    // Negative controls (undocumented gate, punctuation tolerance, and prose-only "test" rejection)
    expect(validateContributingCoverage(contributing, {
      scripts: {
        verify: `${pkg.scripts.verify} && npm run check:new-gate`,
        'smoke:new-check': 'node ./scripts/smoke-new-check.mjs',
      },
    })).toEqual(['check:new-gate', 'smoke:new-check'])
    expect(validateContributingCoverage('Run check:foo.', {
      scripts: { verify: 'npm run check:foo' },
    })).toEqual([])
    expect(validateContributingCoverage('Run the test suite and build the app.', {
      scripts: { verify: 'npm run test && npm run build' },
    })).toEqual(['build', 'test'])
    expect(validateContributingCoverage('Run npm run build:funnel-host for sidecars.', {
      scripts: { verify: 'npm run build' },
    })).toEqual(['build'])
  })

  it('quotes cpolarSubdomain values in YAML examples across bilingual guides', async () => {
    for (const file of ['docs/CPOLAR_SUBDOMAIN.md', 'docs/CPOLAR_SUBDOMAIN.en.md']) {
      const markdown = await readFile(resolve(repoRoot, file), 'utf8')
      expect(validateCpolarSubdomainYamlQuoting(markdown), file).toEqual([])
    }

    // Negative controls (attributes, quoted keys, blockquote fences, inline # inside quotes, comment-only)
    expect(validateCpolarSubdomainYamlQuoting('```yaml title="cordis.patch.yml"\n"cpolarSubdomain": 123456\n```\n')).toEqual([
      'line 2: unquoted cpolarSubdomain value "123456"',
    ])
    expect(validateCpolarSubdomainYamlQuoting('> ```yml\n> cpolarSubdomain: your-reserved-name\n> ```\n')).toEqual([
      'line 2: unquoted cpolarSubdomain value "your-reserved-name"',
    ])
    expect(validateCpolarSubdomainYamlQuoting('```yaml\ncpolarSubdomain: "foo #bar" # comment\n```\n')).toEqual([])
    expect(validateCpolarSubdomainYamlQuoting("```yaml\ncpolarSubdomain: '123456'\n```\n")).toEqual([])
    expect(validateCpolarSubdomainYamlQuoting('```yaml\ncpolarSubdomain: # 123456\n```\n')).toEqual([])
  })

  it('keeps numbered section headings aligned between REVIEW.md and SOURCERY.md', async () => {
    const [review, sourcery] = await Promise.all([
      readFile(resolve(repoRoot, 'REVIEW.md'), 'utf8'),
      readFile(resolve(repoRoot, 'SOURCERY.md'), 'utf8'),
    ])
    const reviewHeadings = extractNumberedHeadings(review)
    const sourceryHeadings = extractNumberedHeadings(sourcery)
    expect(reviewHeadings.length).toBeGreaterThanOrEqual(6)
    expect(sourceryHeadings).toEqual(reviewHeadings)

    // Negative control
    expect(extractNumberedHeadings('## 1. One\n## 2. Two\n')).not.toEqual(
      extractNumberedHeadings('## 1. One\n## 2. Different\n'),
    )
  })

  it('keeps GOVERNANCE.md Windows track and ARCHITECTURE*.md language registration accurate', async () => {
    const [governance, workflow, archZh, archEn, langSource, pickerSource] = await Promise.all([
      readFile(resolve(repoRoot, 'GOVERNANCE.md'), 'utf8'),
      readFile(resolve(repoRoot, '.github/workflows/windows-release.yml'), 'utf8'),
      readFile(resolve(repoRoot, 'apps/windows/ARCHITECTURE.md'), 'utf8'),
      readFile(resolve(repoRoot, 'apps/windows/ARCHITECTURE.en.md'), 'utf8'),
      readFile(resolve(repoRoot, 'apps/windows/DshMobile.Win/InterfaceLanguages.cs'), 'utf8'),
      readFile(resolve(repoRoot, 'apps/windows/DshMobile.Win/MainWindow.Language.cs'), 'utf8'),
    ])
    expect(validateGovernanceWindowsRow(governance, workflow)).toEqual([])
    expect(validateWindowsArchitectureLanguages(archZh, 'apps/windows/ARCHITECTURE.md', langSource, pickerSource)).toEqual([])
    expect(validateWindowsArchitectureLanguages(archEn, 'apps/windows/ARCHITECTURE.en.md', langSource, pickerSource)).toEqual([])

    // Negative controls
    expect(validateGovernanceWindowsRow(
      '| Windows client | `windows-v<version>` | prerelease archive & installer. | ',
      workflow,
    )).toHaveLength(1)
    expect(validateGovernanceWindowsRow(
      governance,
      workflow.replace("'--prerelease' } else { '--prerelease=false'", "'--prerelease=false' } else { '--prerelease'"),
    )).toHaveLength(1)
    expect(validateWindowsArchitectureLanguages(
      'Adding a language requires no code changes.',
      'doc',
      langSource,
      pickerSource,
    )).toHaveLength(2)
    expect(validateWindowsArchitectureLanguages(
      archEn,
      'doc',
      langSource,
      '// picker stopped using registry',
    )).toHaveLength(1)
  })

  it('keeps LOOPBACK_TUNNEL guides from telling users to point computer-side localPort at custom tunnel port 6000', async () => {
    const managedSetup = await readFile(resolve(repoRoot, 'src/managed-setup.ts'), 'utf8')
    for (const file of ['docs/LOOPBACK_TUNNEL.md', 'docs/LOOPBACK_TUNNEL.en.md']) {
      const markdown = await readFile(resolve(repoRoot, file), 'utf8')
      expect(validateLoopbackTunnelPortDocs(markdown, file, managedSetup), file).toEqual([])
    }

    // Negative controls (wrong custom port, valid non-default listenPort, contradictory same-line clause, direct negation)
    expect(validateLoopbackTunnelPortDocs('```toml\nlocalPort = 6000\n```\n', 'bad', managedSetup)).toHaveLength(1)
    expect(validateLoopbackTunnelPortDocs('```toml\nlocalPort = 4443\n```\n', 'ok', managedSetup)).toEqual([])
    expect(validateLoopbackTunnelPortDocs('Set computer-side `localPort` = `6000`.', 'bad', managedSetup)).toHaveLength(1)
    expect(validateLoopbackTunnelPortDocs('Never touch bindPort; change computer-side localPort to 6000.', 'bad', managedSetup)).toHaveLength(1)
    expect(validateLoopbackTunnelPortDocs('把电脑端 `localPort` 设为 `6000`。', 'bad', managedSetup)).toHaveLength(1)
    expect(validateLoopbackTunnelPortDocs('Do NOT set computer-side `localPort` to `6000`.', 'ok', managedSetup)).toEqual([])
    expect(validateLoopbackTunnelPortDocs('```toml\n# example: localPort = 6000\nlocalPort = 3443\n```\n', 'ok', managedSetup)).toEqual([])
  })
})
