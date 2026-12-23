// AAPT2 refuses to compile a <string> whose text holds a bare apostrophe: the
// resource compiler stops with "unescaped apostrophe in string". The legal
// spellings are a backslash escape (') or the XML entity (&apos;), or a
// string whose whole body is wrapped in double quotes.
//
// This check reads every locale of the Android app resources and fails when a
// string body would not survive AAPT2, so the hard compile failure is caught
// by `npm run check:android-strings` instead of by a Gradle build.
import { readFile, readdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const resDir = resolve(root, 'apps/mobile/android/app/src/main/res')

function fail(message) {
  throw new Error(message)
}

// The apostrophe rule applies to the text of a resource, never to the
// attributes of its tag and never to nested markup.
const stringElement = /<string\b([^>]*)>/gu
const pluralsElement = /<plurals\b([^>]*)>/gu
const pluralItem = /<item\b([^>]*)>/gu
const attribute = /\bname="([^"]*)"/u
const quantity = /\bquantity="([^"]*)"/u

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length
}

function resourceName(attributes) {
  return attribute.exec(attributes)?.[1] ?? quantity.exec(attributes)?.[1] ?? '(unnamed)'
}

// Nested markup contributes its own text nodes; only those are resource text.
function textNodes(body) {
  const withoutMarkup = body.replace(/<[^>]*>/gu, '')
  if (withoutMarkup.trim() === '' && body.includes('<')) return []
  return [withoutMarkup]
}

function unescapedApostrophes(text) {
  const found = []
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== "'") continue
    // \' is the escape AAPT2 expects. A run of backslashes is read one pair at
    // a time, so only an odd number of them escapes the apostrophe: \\' ends
    // with a literal backslash and a bare apostrophe.
    // &apos; never reaches this scan because the source still spells the
    // entity out.
    let backslashes = 0
    while (index - backslashes - 1 >= 0 && text[index - backslashes - 1] === '\\') backslashes += 1
    if (backslashes % 2 === 1) continue
    found.push(index)
  }
  return found
}

function checkText(text) {
  const trimmed = text.trim()
  // A body wrapped in double quotes is the documented AAPT2 form that keeps
  // apostrophes legal.
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) return []
  return unescapedApostrophes(text)
}

async function checkResourceFile(file) {
  const relative = `apps/mobile/android/app/src/main/res/${file}`
  const source = await readFile(resolve(resDir, file), 'utf8')
  const failures = []

  for (const match of source.matchAll(stringElement)) {
    const attributes = match[1]
    const bodyStart = match.index + match[0].length
    // A self-closing tag has no body. The start tags are matched one by one
    // for that reason: a pattern that paired a start tag with a later closing
    // tag would swallow the body of the next string.
    if (attributes.trimEnd().endsWith('/')) continue
    const end = source.indexOf('</string>', bodyStart)
    if (end < 0) continue
    const body = source.slice(bodyStart, end)
    for (const node of textNodes(body)) {
      for (const offset of checkText(node)) {
        failures.push(`${relative}:${lineOf(source, bodyStart + offset)} <string name="${resourceName(attributes)}"> has an unescaped apostrophe`)
      }
    }
  }

  for (const plurals of source.matchAll(pluralsElement)) {
    const attributes = plurals[1]
    const bodyStart = plurals.index + plurals[0].length
    const end = source.indexOf('</plurals>', bodyStart)
    if (end < 0) continue
    const body = source.slice(bodyStart, end)
    for (const item of body.matchAll(pluralItem)) {
      const itemAttributes = item[1]
      const itemStart = item.index + item[0].length
      if (itemAttributes.trimEnd().endsWith('/')) continue
      const itemEnd = body.indexOf('</item>', itemStart)
      if (itemEnd < 0) continue
      const itemBody = body.slice(itemStart, itemEnd)
      for (const node of textNodes(itemBody)) {
        for (const offset of checkText(node)) {
          failures.push(`${relative}:${lineOf(source, bodyStart + itemStart + offset)} <item name="${resourceName(itemAttributes)}"> has an unescaped apostrophe`)
        }
      }
    }
  }

  return failures
}

async function main() {
  const entries = await readdir(resDir, { withFileTypes: true })
  const files = entries
    .filter(entry => entry.isDirectory() && entry.name.startsWith('values'))
    .map(entry => `${entry.name}/strings.xml`)
    .sort()

  const failures = []
  const scanned = []
  for (const file of files) {
    try {
      failures.push(...await checkResourceFile(file))
      scanned.push(file)
    } catch (error) {
      if (error && error.code === 'ENOENT') continue
      throw error
    }
  }

  if (failures.length > 0) {
    fail(`unescaped apostrophes in Android string resources:\n${failures.map(line => `  ${line}`).join('\n')}`)
  }
  console.log(`android string escapes ok: ${scanned.length} resource files scanned`)
}

main().catch((error) => {
  console.error(`android string escape check failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
