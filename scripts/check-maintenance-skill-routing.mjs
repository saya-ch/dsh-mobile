#!/usr/bin/env node
/**
 * Assert that every maintenance-skill reference section is reachable from a skill.
 *
 * The specialist skills route an Agent to a reference, and a reference to a section
 * by anchor. A section that no skill links to is still readable, but nothing tells
 * the Agent that it is the one it needs, so it silently goes unread. This gate
 * fails when that happens, or when a renamed heading breaks an anchor.
 *
 * It checks two things:
 * - every anchor a skill links to exists in the target file;
 * - every second- and third-level heading in the reference documents has a skill
 *   that links to it by anchor.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const skillsRoot = join(root, '.agent', 'skills')
const referencesRoot = join(skillsRoot, 'dsh-mobile-maintenance', 'references')

/** The heading slug GitHub and the skills use: lowercase, punctuation dropped, spaces to dashes. */
function slug(text) {
  return text
    .replace(/[!?`*]/gu, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}_\s-]/gu, '')
    .replace(/\s+/gu, '-')
}

function headings(text) {
  const found = new Set()
  for (const match of text.matchAll(/^#{1,6}\s+(.+?)\s*$/gmu)) {
    found.add(slug(match[1]))
  }
  return found
}

const failures = []
const skillFiles = readdirSync(skillsRoot, { withFileTypes: true })
  .filter(entry => entry.isDirectory())
  .map(entry => join(skillsRoot, entry.name, 'SKILL.md'))
  .filter(path => {
    try {
      return statSync(path).isFile()
    } catch {
      return false
    }
  })

if (skillFiles.length === 0) failures.push('no skill entry points found under .agent/skills')

const links = []
for (const path of skillFiles) {
  const skillDirectory = dirname(path)
  const text = readFileSync(path, 'utf8')
  for (const match of text.matchAll(/\]\(([^)]+)\)/gu)) {
    links.push({ skill: relative(skillsRoot, path).split('\\').join('/'), link: match[1], base: skillDirectory })
  }
}

// Every anchor a skill points at must exist, and its target must be a file.
for (const { skill, link, base } of links) {
  if (!link.includes('#')) continue
  const [target, fragment] = link.split('#', 1)[0] ? link.split('#') : ['', '']
  if (target === '') continue
  const resolved = resolve(base, target)
  let content
  try {
    content = readFileSync(resolved, 'utf8')
  } catch {
    failures.push(`${skill}: ${link} does not resolve to a readable file`)
    continue
  }
  if (!headings(content).has(fragment)) {
    failures.push(`${skill}: ${link} has no heading anchor named "${fragment}"`)
  }
}

// Every reference section must be linked from a skill by anchor, or it goes unread.
const referenced = new Set()
for (const { link } of links) {
  const [target, fragment] = link.includes('#') ? link.split('#') : [link, '']
  if (!target.includes('references/') || fragment === '') continue
  referenced.add(`${target.split('/').pop()}#${fragment}`)
}

const referenceFiles = readdirSync(referencesRoot)
  .filter(name => name.endsWith('.md'))
  .sort()
for (const name of referenceFiles) {
  const text = readFileSync(join(referencesRoot, name), 'utf8')
  for (const match of text.matchAll(/^#{2,3}\s+(.+?)\s*$/gmu)) {
    const key = `${name}#${slug(match[1])}`
    if (!referenced.has(key)) {
      failures.push(`${key} is not reachable from any skill; link it by anchor so a maintainer Agent reads it`)
    }
  }
}

if (failures.length > 0) {
  console.error(`maintenance skill routing check failed: ${failures.length} problem(s)`)
  for (const failure of failures) console.error(`  ${failure}`)
  process.exit(1)
}
console.log(`maintenance skill routing ok: ${skillFiles.length} skills, ${referenceFiles.length} references, every section reachable`)
