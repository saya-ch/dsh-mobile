#!/usr/bin/env node
/**
 * Keep the bundled skill's factual claims tied to the code that owns them.
 *
 * Usage: node scripts/check-mobile-skill.mjs [--root <dir>]
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { collectHeadingAnchors, decodeEntities, visibleMarkdown, withoutInlineCode } from './check-docs.mjs'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
let importSeq = 0

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function inside(root, target) {
  const name = relative(root, target)
  return name !== '..' && !name.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(name)
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function collectHtmlAnchors(visible) {
  const anchors = new Set()
  const prose = withoutInlineCode(visible)
  for (const match of prose.matchAll(/<\/?([a-z][\w-]*)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/giu)) {
    const tag = match[1].toLowerCase()
    for (const attribute of match[0].matchAll(/\b(id|name)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/giu)) {
      const attr = attribute[1].toLowerCase()
      if (attr === 'id' || (tag === 'a' && attr === 'name')) {
        anchors.add(decodeEntities(attribute[2] ?? attribute[3] ?? attribute[4]))
      }
    }
  }
  return anchors
}

function extractLinks(visible) {
  const prose = withoutInlineCode(visible)
  const proseLines = prose.split('\n')
  const lineNumber = offset => prose.slice(0, offset).split('\n').length
  const links = []
  for (let index = 0; index < proseLines.length; index++) {
    const definition = /^ {0,3}\[(?!\^)[^\]]+\]:\s*(<[^>]+>|\S+)/u.exec(proseLines[index])
    if (definition !== null) links.push({ target: definition[1].replace(/^<|>$/gu, ''), line: index + 1 })
  }
  for (const match of prose.matchAll(/\]\(\s*(<[^>]*>|(?:\\.|[^\s()\\]|\([^()]*\))+)(?:\s+["'][^\n]*?["'])?\s*\)/gu)) {
    links.push({ target: match[1].replace(/^<|>$/gu, '').replace(/\\([()])/gu, '$1'), line: lineNumber(match.index) })
  }
  return links
}

function isExternalUrl(target) {
  return /^[a-z][a-z\d+.-]*:/iu.test(target) || target.startsWith('//')
}

function listMarkdownRecursive(dir) {
  const results = []
  if (!existsSync(dir)) return results
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) results.push(...listMarkdownRecursive(full))
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) results.push(resolve(full))
  }
  return results.sort()
}

function parseSections(visible, failures = [], fileLabel = '') {
  const lines = visible.split('\n')
  const sections = new Map()
  let currentH2 = null
  let currentH3 = null
  for (const line of lines) {
    const h2 = /^ {0,3}##\s+(.+?)\s*#*\s*$/u.exec(line)
    if (h2 !== null) {
      const title = h2[1].trim()
      if (sections.has(title) && fileLabel !== '') {
        failures.push(`${fileLabel}: duplicate H2 section "## ${title}"`)
      }
      currentH2 = { title, lines: [], subsections: new Map() }
      sections.set(title, currentH2)
      currentH3 = null
      continue
    }
    const h3 = /^ {0,3}###\s+(.+?)\s*#*\s*$/u.exec(line)
    if (h3 !== null && currentH2 !== null) {
      const title = h3[1].trim()
      currentH3 = { title, lines: [] }
      currentH2.subsections.set(title, currentH3)
      currentH2.lines.push(line)
      continue
    }
    if (currentH2 !== null) currentH2.lines.push(line)
    if (currentH3 !== null) currentH3.lines.push(line)
  }
  return sections
}

function getSectionBody(sections, h2Title) {
  const section = sections.get(h2Title)
  return section === undefined ? undefined : section.lines.join('\n')
}

function getSubsectionBody(sections, h2Title, h3Titles) {
  const section = sections.get(h2Title)
  if (section === undefined) return undefined
  for (const title of h3Titles) {
    const sub = section.subsections.get(title)
    if (sub !== undefined) return sub.lines.join('\n')
  }
  return undefined
}

function containsVersion(body, version) {
  return new RegExp(`(?<![\\dA-Za-z.-])${escapeRegex(version)}(?![\\dA-Za-z]|[.-][\\dA-Za-z])`, 'u').test(body)
}

function containsToken(body, token) {
  return new RegExp(`(?<![\\w-])${escapeRegex(token)}(?![\\w-])`, 'u').test(body)
}

function extractTargets(body) {
  const targets = new Set()
  for (const match of body.matchAll(/`((?:win32|linux|darwin)-(?:x64|arm64))`/gu)) {
    const before = body.slice(Math.max(0, match.index - 24), match.index)
    if (/\b(?:no|without|not|except|excluding)\s+$/iu.test(before) && !/\bwhy\s+not\s+$/iu.test(before)) continue
    targets.add(match[1])
  }
  return targets
}

function collectLocaleKeys(obj, prefix, keys, failures, rel) {
  for (const [key, value] of Object.entries(obj)) {
    const pathKey = prefix === '' ? key : `${prefix}.${key}`
    if (typeof value === 'string') {
      if (value.trim().length === 0) {
        failures.push(`${rel}: locale key "${pathKey}" must be a non-empty string`)
      }
      keys.add(pathKey)
    } else if (isPlainObject(value)) {
      const subEntries = Object.keys(value)
      if (subEntries.length === 0) {
        failures.push(`${rel}: locale object "${pathKey}" must not be empty`)
      } else {
        collectLocaleKeys(value, pathKey, keys, failures, rel)
      }
    } else {
      failures.push(`${rel}: locale key "${pathKey}" must be a string or plain object`)
    }
  }
}

/**
 * Validate the bundled mobile skill against source constants, targets, locales,
 * provider runtime contract, links, and source-to-skill docs.
 * @param {string} root Repository root directory.
 * @returns {Promise<string[]>} Failure messages; empty array passes.
 */
export async function validateMobileSkill(root) {
  const resolvedRoot = resolve(root)
  const failures = []

  const read = rel => readFileSync(resolve(resolvedRoot, rel), 'utf8')
  const constant = (rel, name) => {
    const match = new RegExp(`(?:export )?const ${name} = '([^']+)'`, 'u').exec(read(rel))
    if (match?.[1] === undefined) throw new Error(`cannot read ${name} from ${rel}`)
    return match[1]
  }
  const releaseTargets = rel => {
    const targets = [...read(rel).matchAll(/platform:\s*'([^']+)',\s*arch:\s*'([^']+)'/gu)]
      .map(([, platform, arch]) => `${platform}-${arch}`)
    if (targets.length === 0) throw new Error(`${rel} declares no release targets`)
    return [...new Set(targets)].sort()
  }

  const skillDir = resolve(resolvedRoot, 'packages/mobile-skill')
  const accessPath = resolve(skillDir, 'access.md')
  const channelsPath = resolve(skillDir, 'references/channels.md')
  const managementApiPath = resolve(skillDir, 'references/management-api.md')
  const diagnosticsPath = resolve(skillDir, 'references/diagnostics.md')

  const docCache = new Map()
  function inspectDoc(absPath) {
    const key = resolve(absPath)
    if (!docCache.has(key)) {
      const rel = relative(resolvedRoot, key).replaceAll('\\', '/')
      const raw = readFileSync(key, 'utf8')
      const syntaxErrors = []
      const visible = visibleMarkdown(raw, rel, syntaxErrors)
      const { anchors, headings } = collectHeadingAnchors(visible)
      for (const id of collectHtmlAnchors(visible)) anchors.add(id)
      const links = extractLinks(visible)
      docCache.set(key, { rel, raw, visible, anchors, headings, links, syntaxErrors })
    }
    return docCache.get(key)
  }

  const channelsDoc = inspectDoc(channelsPath)
  const accessDoc = inspectDoc(accessPath)
  const channelSections = parseSections(channelsDoc.visible, failures, 'packages/mobile-skill/references/channels.md')
  const accessSections = parseSections(accessDoc.visible, failures, 'packages/mobile-skill/access.md')

  function expectVersionInBody(label, body, version) {
    if (body === undefined) {
      failures.push(`${label}: section missing`)
      return
    }
    if (!containsVersion(body, version)) {
      failures.push(`${label}: does not state exact version ${version}`)
    }
  }

  function expectExactTargets(label, body, expectedTargets) {
    if (body === undefined) {
      failures.push(`${label}: section missing`)
      return
    }
    const found = extractTargets(body)
    const expected = new Set(expectedTargets)
    for (const target of expectedTargets) {
      if (!found.has(target)) failures.push(`${label}: missing target ${target}`)
    }
    for (const target of [...found].sort()) {
      if (!expected.has(target)) failures.push(`${label}: unexpected extra target ${target}`)
    }
  }

  // Root package.json
  const rootPkg = JSON.parse(read('package.json'))
  const funnelTargets = Object.keys(rootPkg.optionalDependencies ?? {})
    .map(name => /^dsh-mobile-funnel-((?:win32|linux|darwin)-(?:x64|arm64))$/u.exec(name)?.[1])
    .filter(target => target !== undefined)
    .sort()
  if (funnelTargets.length === 0) {
    failures.push('package.json: no dsh-mobile-funnel-* targets found in optionalDependencies')
  }

  // 1. Per-section component versions & exact bidirectional platform targets in channels.md
  const cpolarVersion = constant('src/cpolar-component.ts', 'CPOLAR_VERSION')
  const cloudflaredVersion = constant('src/cloudflared-component.ts', 'CLOUDFLARED_VERSION')
  const frpVersion = constant('src/frp-component.ts', 'FRP_VERSION')
  const caddyVersion = constant('src/caddy-component.ts', 'CADDY_VERSION')
  const caddyDnsPluginVersion = constant('src/caddy-component.ts', 'CADDY_DNS_PLUGIN_VERSION')
  const irohVersion = constant('src/iroh-component.ts', 'IROH_VERSION')

  expectExactTargets(
    'Tailscale Funnel / What actually runs',
    getSubsectionBody(channelSections, 'Tailscale Funnel', ['What actually runs']),
    funnelTargets,
  )

  const cpolarBody = getSubsectionBody(channelSections, 'cpolar', ['Component'])
  expectVersionInBody('cpolar / Component', cpolarBody, cpolarVersion)
  expectExactTargets('cpolar / Component', cpolarBody, releaseTargets('src/cpolar-component.ts'))

  const cloudflaredBody = getSubsectionBody(channelSections, 'cloudflared', ['Component'])
  expectVersionInBody('cloudflared / Component', cloudflaredBody, cloudflaredVersion)
  expectExactTargets('cloudflared / Component', cloudflaredBody, releaseTargets('src/cloudflared-component.ts'))

  const frpBody = getSubsectionBody(channelSections, 'frp', ['Components', 'Component'])
  expectVersionInBody('frp / Components', frpBody, frpVersion)
  expectExactTargets('frp / Components', frpBody, releaseTargets('src/frp-component.ts'))

  const caddyBody = getSubsectionBody(channelSections, 'origin', ['Managed Caddy mode'])
  expectVersionInBody('origin / Managed Caddy mode (Caddy)', caddyBody, caddyVersion)
  expectVersionInBody('origin / Managed Caddy mode (DNS plugin)', caddyBody, caddyDnsPluginVersion)
  expectExactTargets('origin / Managed Caddy mode', caddyBody, releaseTargets('src/caddy-component.ts'))

  const irohBody = getSubsectionBody(channelSections, 'iroh', ['Component'])
  expectVersionInBody('iroh / Component', irohBody, irohVersion)
  expectExactTargets('iroh / Component', irohBody, releaseTargets('src/iroh-component.ts'))

  // 2. access.md version & reference reachability checks
  const channelsAtAGlance = getSectionBody(accessSections, 'Channels at a glance')
  for (const [label, version] of [
    ['cpolar', cpolarVersion],
    ['cloudflared', cloudflaredVersion],
    ['frp', frpVersion],
    ['iroh', irohVersion],
    ['caddy', caddyVersion],
    ['caddy DNS plugin', caddyDnsPluginVersion],
  ]) {
    expectVersionInBody(`access.md / Channels at a glance (${label})`, channelsAtAGlance, version)
  }

  const clientsSection = getSectionBody(accessSections, 'Other clients and version floors')
  const windowsVersionMatch = /<Version>([^<]+)<\/Version>/u.exec(read('apps/windows/DshMobile.Win/DshMobile.Win.csproj'))
  if (windowsVersionMatch?.[1] === undefined) throw new Error('cannot read the Windows client version')
  const androidFloor = constant('src/version.ts', 'MINIMUM_ANDROID_APP_VERSION')
  expectVersionInBody('access.md / Other clients and version floors (Windows)', clientsSection, windowsVersionMatch[1])
  expectVersionInBody('access.md / Other clients and version floors (Android floor)', clientsSection, androidFloor)

  // Dynamically check all files in packages/mobile-skill/references/**/*.md are linked from access.md
  const referencesDir = resolve(skillDir, 'references')
  const referenceFiles = listMarkdownRecursive(referencesDir)
  const accessLinkedFiles = new Set()
  for (const link of accessDoc.links) {
    const decoded = decodeEntities(link.target)
    if (isExternalUrl(decoded)) continue
    try {
      const separator = decoded.indexOf('#')
      const pathPart = decodeURIComponent((separator < 0 ? decoded : decoded.slice(0, separator)).split('?')[0])
      const resolved = pathPart === ''
        ? accessPath
        : pathPart.startsWith('/')
          ? resolve(resolvedRoot, `.${pathPart}`)
          : resolve(dirname(accessPath), pathPart)
      accessLinkedFiles.add(resolved)
    } catch {
      // Reported by link validation pass below.
    }
  }
  for (const refFile of referenceFiles) {
    if (!accessLinkedFiles.has(refFile)) {
      failures.push(`packages/mobile-skill/access.md: reference file not linked: ${relative(resolvedRoot, refFile).replaceAll('\\', '/')}`)
    }
  }

  // 3. Links, same-file anchors & brittle line-number check across all dynamically discovered .md files under packages/mobile-skill/
  const allSkillMarkdown = listMarkdownRecursive(skillDir)
  const fileLineExts = '(?:ts|tsx|mjs|cjs|js|jsx|kt|kts|cs|csproj|rs|go|swift|ets|md|json|yml|yaml|toml|sh|ps1|cpp|cc|c|h|hpp|xml|gradle|css|html)'
  const pathRoots = '(?:src|apps|packages|scripts|native|tests|docs)'
  const rootFiles = '(?:package\\.json|cordis\\.patch\\.yml|tsconfig\\.json|README(?:\\.en)?\\.md|CONTRIBUTING\\.md|GOVERNANCE\\.md|SECURITY\\.md|REVIEW\\.md|SOURCERY\\.md|CHANGELOG(?:\\.zh-CN)?\\.md)'
  const brittleLineRef = new RegExp(
    `(?<![A-Za-z0-9_./:-])((?:(?:\\.\\.?\\/)+)?(?:${pathRoots}\\/[A-Za-z0-9._/-]+\\.${fileLineExts}|${rootFiles})(?::L?\\d+(?:[:–-]\\d+)?|#L\\d+(?:[-–]L?\\d+)?))(?![A-Za-z0-9_])`
    + `|https:\\/\\/github\\.com\\/saya-ch\\/dsh-mobile\\/blob\\/[^\\s)#]+#L\\d+(?:[-–]L?\\d+)?`,
    'gu',
  )
  for (const mdFile of allSkillMarkdown) {
    const doc = inspectDoc(mdFile)
    for (const err of doc.syntaxErrors) {
      failures.push(`${doc.rel}:${err.line}: ${err.message}`)
    }
    for (const match of doc.visible.matchAll(brittleLineRef)) {
      failures.push(`${doc.rel}: brittle source line reference "${match[1] ?? match[0]}" (cite symbol, route, or config key instead)`)
    }
    for (const link of doc.links) {
      const decoded = decodeEntities(link.target)
      if (isExternalUrl(decoded)) continue
      let pathPart
      let fragment
      try {
        const separator = decoded.indexOf('#')
        pathPart = decodeURIComponent((separator < 0 ? decoded : decoded.slice(0, separator)).split('?')[0])
        fragment = separator < 0 ? '' : decodeURIComponent(decoded.slice(separator + 1))
      } catch {
        failures.push(`${doc.rel}:${link.line}: invalid local URL encoding: ${link.target}`)
        continue
      }
      const resolvedTarget = pathPart === ''
        ? resolve(mdFile)
        : pathPart.startsWith('/')
          ? resolve(resolvedRoot, `.${pathPart}`)
          : resolve(dirname(mdFile), pathPart)
      if (!inside(resolvedRoot, resolvedTarget)) {
        failures.push(`${doc.rel}:${link.line}: local target is outside the repository: ${link.target}`)
        continue
      }
      let targetStat
      try {
        targetStat = statSync(resolvedTarget)
      } catch {
        failures.push(`${doc.rel}:${link.line}: missing local target: ${link.target}`)
        continue
      }
      if (fragment !== '' && targetStat.isFile() && extname(resolvedTarget).toLowerCase() === '.md') {
        const targetDoc = inspectDoc(resolvedTarget)
        if (!targetDoc.anchors.has(fragment)) {
          failures.push(`${doc.rel}:${link.line}: missing local fragment: ${link.target}`)
        }
      }
    }
  }

  // 4. Locale JSON validity, recursive key-set parity & package.json exports parity
  const localeDir = resolve(skillDir, 'locale')
  const localeFiles = existsSync(localeDir)
    ? readdirSync(localeDir, { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
        .map(entry => entry.name)
        .sort()
    : []
  for (const required of ['en.json', 'zh.json']) {
    if (!localeFiles.includes(required)) {
      failures.push(`packages/mobile-skill/locale/${required}: missing required locale file`)
    }
  }
  const localeKeySets = new Map()
  for (const fileName of localeFiles) {
    const rel = `packages/mobile-skill/locale/${fileName}`
    let parsed
    try {
      parsed = JSON.parse(readFileSync(resolve(localeDir, fileName), 'utf8'))
    } catch (error) {
      failures.push(`${rel}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    if (!isPlainObject(parsed)) {
      failures.push(`${rel}: locale root must be a plain object`)
      continue
    }
    const keys = new Set()
    collectLocaleKeys(parsed, '', keys, failures, rel)
    localeKeySets.set(fileName, keys)
  }
  if (localeKeySets.size >= 2) {
    const referenceName = localeKeySets.has('en.json') ? 'en.json' : [...localeKeySets.keys()][0]
    const referenceKeys = localeKeySets.get(referenceName)
    for (const [fileName, keys] of localeKeySets) {
      if (fileName === referenceName) continue
      for (const key of referenceKeys) {
        if (!keys.has(key)) failures.push(`packages/mobile-skill/locale/${fileName}: missing key "${key}" (present in ${referenceName})`)
      }
      for (const key of keys) {
        if (!referenceKeys.has(key)) failures.push(`packages/mobile-skill/locale/${fileName}: extra key "${key}" (absent in ${referenceName})`)
      }
    }
  }
  const exportsMap = isPlainObject(rootPkg.exports) ? rootPkg.exports : {}
  const exportTargetOf = value => (typeof value === 'string' ? value : isPlainObject(value) && typeof value.default === 'string' ? value.default : undefined)
  const mainExportTarget = exportTargetOf(exportsMap['./mobile-skill'])
  if (mainExportTarget !== './packages/mobile-skill/index.mjs') {
    failures.push(`package.json: exports["./mobile-skill"] must point to "./packages/mobile-skill/index.mjs"`)
  }
  for (const fileName of localeFiles) {
    const exportKey = `./mobile-skill/locale/${fileName}`
    const expectedTarget = `./packages/mobile-skill/locale/${fileName}`
    if (exportTargetOf(exportsMap[exportKey]) !== expectedTarget) {
      failures.push(`package.json: exports["${exportKey}"] must point to "${expectedTarget}"`)
    }
  }

  // 5. Provider runtime contract (packages/mobile-skill/index.mjs)
  const providerPath = resolve(skillDir, 'index.mjs')
  if (!existsSync(providerPath)) {
    failures.push('packages/mobile-skill/index.mjs: missing provider entry module')
  } else {
    try {
      const mod = await import(`${pathToFileURL(providerPath).href}?t=${++importSeq}`)
      if (mod.name !== 'dsh-mobile-skill') {
        failures.push('packages/mobile-skill/index.mjs: exported name must be "dsh-mobile-skill"')
      }
      if (!Array.isArray(mod.inject) || !mod.inject.includes('skills')) {
        failures.push('packages/mobile-skill/index.mjs: exported inject must include "skills"')
      }
      if (typeof mod.apply !== 'function') {
        failures.push('packages/mobile-skill/index.mjs: missing exported apply() function')
      } else {
        let registered
        let disposed = false
        const dispose = mod.apply({
          skills: {
            registerProvider: fn => {
              registered = fn()
              return () => { disposed = true }
            },
          },
        })
        if (!registered || typeof registered.list !== 'function' || typeof registered.get !== 'function') {
          failures.push('packages/mobile-skill/index.mjs: registered provider must expose list() and get()')
        } else {
          const candidates = await registered.list()
          if (!Array.isArray(candidates) || candidates.length !== 1) {
            failures.push(`packages/mobile-skill/index.mjs: list() must return exactly 1 candidate`)
          } else {
            const candidate = candidates[0]
            if (candidate?.name !== 'dsh-mobile-access') {
              failures.push(`packages/mobile-skill/index.mjs: candidate.name must be "dsh-mobile-access"`)
            }
            if (typeof candidate?.description !== 'string' || candidate.description.trim().length === 0 || candidate.description.length > 500) {
              failures.push('packages/mobile-skill/index.mjs: candidate.description must be a non-empty string of at most 500 characters')
            }
            if (typeof candidate?.path !== 'string' || resolve(candidate.path) !== accessPath) {
              failures.push('packages/mobile-skill/index.mjs: candidate.path must resolve to packages/mobile-skill/access.md')
            }
            if (candidate?.resourceBase?.kind !== 'directory' || typeof candidate?.resourceBase?.path !== 'string' || resolve(candidate.resourceBase.path) !== skillDir) {
              failures.push('packages/mobile-skill/index.mjs: candidate.resourceBase must be { kind: "directory", path: packages/mobile-skill/ }')
            }
            const loaded = await registered.get(candidate)
            if (typeof loaded?.content !== 'string' || loaded.content.trim().length === 0) {
              failures.push('packages/mobile-skill/index.mjs: get() must return non-empty content')
            }
            if (typeof loaded?.path !== 'string' || resolve(loaded.path) !== accessPath) {
              failures.push('packages/mobile-skill/index.mjs: get().path must resolve to packages/mobile-skill/access.md')
            }
            if (loaded?.resourceBase?.kind !== 'directory' || typeof loaded?.resourceBase?.path !== 'string' || resolve(loaded.resourceBase.path) !== skillDir) {
              failures.push('packages/mobile-skill/index.mjs: get().resourceBase must be { kind: "directory", path: packages/mobile-skill/ }')
            }
            const aborted = new AbortController()
            aborted.abort()
            let abortRejected = false
            try {
              await registered.get(candidate, { signal: aborted.signal })
            } catch (error) {
              abortRejected = error?.name === 'AbortError'
            }
            if (!abortRejected) {
              failures.push('packages/mobile-skill/index.mjs: get() must reject with AbortError when given an aborted signal')
            }
          }
        }
        if (typeof dispose === 'function') {
          dispose()
          if (!disposed) failures.push('packages/mobile-skill/index.mjs: disposer did not invoke provider cleanup')
        }
      }
    } catch (error) {
      failures.push(`packages/mobile-skill/index.mjs: runtime contract check failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // 6. Source-to-skill contract sync
  const pluginPath = resolve(resolvedRoot, 'src/plugin.ts')
  if (existsSync(pluginPath) && existsSync(managementApiPath)) {
    const pluginSource = readFileSync(pluginPath, 'utf8')
    const managementVisible = inspectDoc(managementApiPath).visible
    const routes = [...new Set(
      [...pluginSource.matchAll(/`\$\{LOCAL_ADMIN_PREFIX\}\/([^`'$]+)`/gu)]
        .map(match => `/${match[1]}`)
        .filter(route => !route.endsWith('/') && route !== '/remote' && route !== '/lan'),
    )].sort()
    for (const route of routes) {
      const routePattern = new RegExp(`(?<![/\\w-])${escapeRegex(route)}(?![/\\w-])`, 'u')
      if (!routePattern.test(managementVisible)) {
        failures.push(`packages/mobile-skill/references/management-api.md: undocumented route ${route}`)
      }
    }
  }

  const diagnosticsSourcePath = resolve(resolvedRoot, 'src/diagnostics.ts')
  if (existsSync(diagnosticsSourcePath) && existsSync(diagnosticsPath)) {
    const diagSource = readFileSync(diagnosticsSourcePath, 'utf8')
    const diagnosticsVisible = inspectDoc(diagnosticsPath).visible
    const reasonBlock = /export type DiagnosticReason\s*=([\s\S]*?)(?:\r?\n\r?\n|\r?\nexport )/u.exec(diagSource)?.[1] ?? ''
    const reasons = [...new Set([...reasonBlock.matchAll(/'([^']+)'/gu)].map(match => match[1]))]
    for (const reason of reasons) {
      if (!containsToken(diagnosticsVisible, reason)) {
        failures.push(`packages/mobile-skill/references/diagnostics.md: undocumented DiagnosticReason "${reason}"`)
      }
    }
    const guidanceBlock = /const REMOTE_ERROR_GUIDANCE[\s\S]*?Object\.freeze\(\{([\s\S]*?)\}\)/u.exec(diagSource)?.[1] ?? ''
    const guidanceKeys = [...new Set([...guidanceBlock.matchAll(/^\s*([a-z0-9_]+)\s*:/gmu)].map(match => match[1]))]
    const combinedVisible = `${channelsDoc.visible}\n${diagnosticsVisible}`
    for (const key of guidanceKeys) {
      if (!containsToken(combinedVisible, key)) {
        failures.push(`packages/mobile-skill/references/{channels,diagnostics}.md: undocumented REMOTE_ERROR_GUIDANCE key "${key}"`)
      }
    }
  }

  return failures
}

async function main(args) {
  let root = repositoryRoot
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--root' && args[index + 1] !== undefined) root = resolve(args[++index])
    else throw new Error(`Unsupported or incomplete option: ${args[index]}`)
  }
  const failures = await validateMobileSkill(root)
  if (failures.length > 0) {
    console.error(`mobile skill is out of date (${failures.length} problem(s)):`)
    for (const failure of failures) console.error(`  ${failure}`)
    console.error('\nUpdate packages/mobile-skill so it describes the current code.')
    process.exitCode = 1
    return
  }
  console.log('mobile skill matches the code it documents')
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`mobile skill check failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
