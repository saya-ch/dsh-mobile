#!/usr/bin/env node
/**
 * Assert that the maintenance skill graph and reference sections are valid and reachable.
 *
 * Checks:
 * - Every `.agents/skills/<dir>/SKILL.md` has valid YAML frontmatter with `name` matching
 *   its parent directory name and a non-empty `description` (<= 1024 chars).
 * - Every local link (with or without `#fragment`, including same-file `#anchor` links)
 *   in every `SKILL.md` and `dsh-mobile-maintenance/references/*.md` resolves inside the
 *   repository, exists on disk, and matches a heading or explicit HTML anchor when a
 *   fragment targets a `.md` file.
 * - Every specialist `SKILL.md` is linked from `dsh-mobile-maintenance/SKILL.md` and links
 *   back to it by exact resolved path.
 * - Every `references/*.md` has at least one `##` (H2) heading, a pre-H2 intro of at most
 *   10 non-empty lines (excluding blank lines and HTML comments), and every `##` heading is
 *   linked by exact resolved path + `#<slug>` from at least one `SKILL.md`.
 */
import { load as parseYaml } from 'js-yaml'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectHeadingAnchors, decodeEntities, visibleMarkdown, withoutInlineCode } from './check-docs.mjs'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ENTRY_SKILL_NAME = 'dsh-mobile-maintenance'

function inside(root, target) {
  const name = relative(root, target)
  return name !== '..' && !name.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(name)
}

function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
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

function parseFrontmatter(source) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(source)
  if (match === null) return { error: 'missing YAML frontmatter' }
  let parsed
  try {
    parsed = parseYaml(match[1])
  } catch (error) {
    return { error: `invalid YAML frontmatter: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { error: 'YAML frontmatter must be a mapping object' }
  }
  return { data: parsed }
}

/**
 * Validate the maintenance skill graph and references under `<root>/.agents/skills`.
 * @param {string} root Repository root directory.
 * @returns {string[]} Failure messages; empty array passes.
 */
export function validateMaintenanceSkills(root) {
  const resolvedRoot = resolve(root)
  const skillsRoot = join(resolvedRoot, '.agents', 'skills')
  const entrySkill = resolve(join(skillsRoot, ENTRY_SKILL_NAME, 'SKILL.md'))
  const referencesRoot = resolve(join(skillsRoot, ENTRY_SKILL_NAME, 'references'))
  const failures = []

  if (!isDirectory(skillsRoot)) {
    return [`skills directory missing: ${relative(resolvedRoot, skillsRoot).replaceAll('\\', '/')}`]
  }
  if (!isFile(entrySkill)) {
    failures.push(`entry skill missing: ${relative(resolvedRoot, entrySkill).replaceAll('\\', '/')}`)
  }

  const skillFiles = readdirSync(skillsRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => resolve(join(skillsRoot, entry.name, 'SKILL.md')))
    .filter(isFile)
    .sort()

  if (skillFiles.length === 0) {
    failures.push('no SKILL.md entry points found under .agents/skills')
    return failures
  }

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

  const entryOutbound = new Set()
  const backLinksToEntry = new Set()
  const linkedRefSections = new Set()

  function validateFileLinks(absPath, isSkill) {
    const doc = inspectDoc(absPath)
    for (const err of doc.syntaxErrors) {
      failures.push(`${doc.rel}:${err.line}: ${err.message}`)
    }
    for (const link of doc.links) {
      const decodedTarget = decodeEntities(link.target)
      if (isExternalUrl(decodedTarget)) continue
      let pathPart
      let fragment
      try {
        const separator = decodedTarget.indexOf('#')
        pathPart = decodeURIComponent((separator < 0 ? decodedTarget : decodedTarget.slice(0, separator)).split('?')[0])
        fragment = separator < 0 ? '' : decodeURIComponent(decodedTarget.slice(separator + 1))
      } catch {
        failures.push(`${doc.rel}:${link.line}: invalid local URL encoding: ${link.target}`)
        continue
      }
      const resolvedTarget = pathPart === ''
        ? resolve(absPath)
        : pathPart.startsWith('/')
          ? resolve(resolvedRoot, `.${pathPart}`)
          : resolve(dirname(absPath), pathPart)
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
      if (isSkill) {
        if (resolve(absPath) === entrySkill) entryOutbound.add(resolvedTarget)
        if (resolvedTarget === entrySkill) backLinksToEntry.add(resolve(absPath))
        if (inside(referencesRoot, resolvedTarget) && targetStat.isFile() && fragment !== '') {
          linkedRefSections.add(`${resolvedTarget}#${fragment}`)
        }
      }
      if (fragment !== '' && targetStat.isFile() && extname(resolvedTarget).toLowerCase() === '.md') {
        const targetDoc = inspectDoc(resolvedTarget)
        if (!targetDoc.anchors.has(fragment)) {
          failures.push(`${doc.rel}:${link.line}: missing local fragment: ${link.target}`)
        }
      }
    }
  }

  for (const skillFile of skillFiles) {
    const doc = inspectDoc(skillFile)
    const dirName = basename(dirname(skillFile))
    const fm = parseFrontmatter(doc.raw)
    if (fm.error !== undefined) {
      failures.push(`${doc.rel}: ${fm.error}`)
    } else {
      if (typeof fm.data.name !== 'string' || fm.data.name !== dirName) {
        failures.push(`${doc.rel}: frontmatter name must exactly match directory "${dirName}"`)
      }
      if (typeof fm.data.description !== 'string' || fm.data.description.trim().length === 0 || fm.data.description.length > 1024) {
        failures.push(`${doc.rel}: frontmatter description must be a non-empty string of at most 1024 characters`)
      }
    }
    validateFileLinks(skillFile, true)
  }

  // Skill graph reachability (exact resolved paths).
  if (isFile(entrySkill)) {
    for (const skillFile of skillFiles) {
      if (skillFile === entrySkill) continue
      const rel = relative(resolvedRoot, skillFile).replaceAll('\\', '/')
      if (!entryOutbound.has(skillFile)) {
        failures.push(`${rel}: specialist skill is not linked from ${relative(resolvedRoot, entrySkill).replaceAll('\\', '/')}`)
      }
      if (!backLinksToEntry.has(skillFile)) {
        failures.push(`${rel}: specialist skill does not link back to ${relative(resolvedRoot, entrySkill).replaceAll('\\', '/')}`)
      }
    }
  }

  // Reference files and H2 reachability (recursive scan).
  function listMarkdownRecursive(dir, found = []) {
    if (!isDirectory(dir)) return found
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(join(dir, entry.name))
      if (entry.isDirectory()) listMarkdownRecursive(full, found)
      else if (entry.isFile() && entry.name.endsWith('.md')) found.push(full)
    }
    return found.sort()
  }
  const referenceFiles = listMarkdownRecursive(referencesRoot)

  for (const refFile of referenceFiles) {
    const doc = inspectDoc(refFile)
    validateFileLinks(refFile, false)
    const h2Headings = doc.headings.filter(h => h.level === 2)
    if (h2Headings.length === 0) {
      failures.push(`${doc.rel}: reference file must contain at least one ## (H2) heading`)
      continue
    }
    const firstH1 = doc.headings.find(h => h.level === 1)
    const firstH2 = h2Headings[0]
    const visibleLines = doc.visible.split('\n')
    const h1LineIndex = firstH1 !== undefined && firstH1.line < firstH2.line ? firstH1.line - 1 : -1
    const endIndex = firstH2.line - 1
    let introLines = 0
    for (let index = 0; index < endIndex; index++) {
      if (index === h1LineIndex) continue
      if (visibleLines[index].trim().length > 0) introLines++
    }
    if (introLines > 10) {
      failures.push(`${doc.rel}: pre-H2 intro has ${introLines} non-empty lines (maximum is 10)`)
    }
    for (const h2 of h2Headings) {
      const key = `${refFile}#${h2.slug}`
      if (!linkedRefSections.has(key)) {
        failures.push(`${doc.rel}#${h2.slug}: section "## ${h2.text}" is not reachable from any SKILL.md`)
      }
    }
  }

  return failures
}

function main(args) {
  let root = repositoryRoot
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--root' && args[index + 1] !== undefined) root = resolve(args[++index])
    else throw new Error(`Unsupported or incomplete option: ${args[index]}`)
  }
  const failures = validateMaintenanceSkills(root)
  if (failures.length > 0) {
    console.error(`maintenance skill routing check failed: ${failures.length} problem(s)`)
    for (const failure of failures) console.error(`  ${failure}`)
    process.exitCode = 1
    return
  }
  const skillsRoot = join(root, '.agents', 'skills')
  const referencesRoot = join(skillsRoot, ENTRY_SKILL_NAME, 'references')
  const skillCount = readdirSync(skillsRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && isFile(join(skillsRoot, entry.name, 'SKILL.md'))).length
  const refCount = isDirectory(referencesRoot)
    ? readdirSync(referencesRoot, { withFileTypes: true }).filter(entry => entry.isFile() && entry.name.endsWith('.md')).length
    : 0
  console.log(`maintenance skill routing ok: ${skillCount} skills, ${refCount} references, every H2 reachable`)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(`maintenance skill routing check failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
