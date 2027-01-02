import { execFile } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const omittedTrees = new Set(['.git', '.gradle', 'node_modules', 'oh_modules', 'vendor', 'build', 'dist', 'lib'])

/** List tracked and non-ignored new Markdown files, excluding generated trees.
 * @param {string} root Repository directory.
 * @param {readonly string[]} [candidates] Explicit file names for an isolated fixture.
 * @returns {Promise<string[]>} Unique repository-relative Markdown paths.
 */
export async function listDocumentationFiles(root, candidates) {
  const names = candidates ?? (await execute('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.md'],
    { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 })).stdout.split('\0')
  return [...new Set(names.map(name => name.replaceAll('\\', '/')).filter(name =>
    name.toLowerCase().endsWith('.md') && !name.split('/').some(segment => omittedTrees.has(segment))))].sort()
}

export function decodeEntities(text) {
  return text.replace(/&(?:amp|quot|apos|lt|gt|#\d+|#x[\da-f]+);/giu, value => {
    const names = { '&amp;': '&', '&quot;': '"', '&apos;': "'", '&lt;': '<', '&gt;': '>' }
    const named = names[value.toLowerCase()]
    if (named !== undefined) return named
    const code = value[2]?.toLowerCase() === 'x' ? Number.parseInt(value.slice(3, -1), 16) : Number(value.slice(2, -1))
    return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : value
  })
}

export function stripFrontmatter(source) {
  const normalized = source.replaceAll('\r\n', '\n')
  if (!normalized.startsWith('---\n')) return normalized
  const lines = normalized.split('\n')
  let closingIdx = -1
  for (let index = 1; index < lines.length; index++) {
    if (/^---[ \t]*$/u.test(lines[index])) {
      closingIdx = index
      break
    }
  }
  if (closingIdx === -1) return normalized
  for (let index = 0; index <= closingIdx; index++) lines[index] = ''
  return lines.join('\n')
}

export function headingSlug(text) {
  return decodeEntities(text.replace(/!?\[([^\]]+)\]\([^)]*\)/gu, '$1').replace(/<[^>]+>/gu, '').replaceAll('`', ''))
    .trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}_\-\s]/gu, '').replace(/\s/gu, '-')
}

export function withoutInlineCode(text) {
  // Scope inline-code spans within each paragraph so one stray backtick cannot
  // swallow links in later paragraphs.
  return text.split(/(\n[ \t]*\n)/gu).map((chunk, index) =>
    index % 2 === 1 ? chunk : chunk.replace(/(`+)([\s\S]*?)\1(?!`)/gu, match => match.replace(/[^\n]/gu, ' ')),
  ).join('')
}

function stripInlineCodeOnLine(line) {
  return line.replace(/(`+)([^`\n]*(?:`(?!\1)[^`\n]*)*)\1(?!`)/gu, match => ' '.repeat(match.length))
}

export function visibleMarkdown(source, file = '', errors = []) {
  const lines = stripFrontmatter(source.replaceAll('\r\n', '\n')).split('\n')
  let fence
  let inComment = false
  const visible = lines.map((line, index) => {
    if (fence !== undefined) {
      const marker = /^ {0,3}(?:>\s*)?(`{3,}|~{3,})(.*)$/u.exec(line)
      if (marker?.[1]?.[0] === fence.character && marker[1].length >= fence.length && marker[2]?.trim() === '') fence = undefined
      return ''
    }
    if (!inComment) {
      const marker = /^ {0,3}(?:>\s*)?(`{3,}|~{3,})(.*)$/u.exec(line)
      if (marker !== null && (marker[1]?.[0] !== '`' || !marker[2]?.includes('`'))) {
        fence = { character: marker[1][0], length: marker[1].length, line: index + 1 }
        return ''
      }
    }
    // Strip HTML comments while respecting inline code spans on the same line,
    // so `` `<!--` `` never opens a real comment and `<!-- ``` -->` never opens a fence.
    const masked = stripInlineCodeOnLine(line)
    const chars = [...line]
    let pos = 0
    while (pos < line.length) {
      if (inComment) {
        const end = masked.indexOf('-->', pos)
        if (end < 0) {
          for (let i = pos; i < line.length; i++) chars[i] = ' '
          break
        }
        for (let i = pos; i < end + 3; i++) chars[i] = ' '
        inComment = false
        pos = end + 3
      } else {
        const start = masked.indexOf('<!--', pos)
        if (start < 0) break
        const end = masked.indexOf('-->', start + 4)
        if (end < 0) {
          for (let i = start; i < line.length; i++) chars[i] = ' '
          inComment = true
          break
        }
        for (let i = start; i < end + 3; i++) chars[i] = ' '
        pos = end + 3
      }
    }
    return chars.join('')
  }).join('\n')
  if (fence !== undefined) errors.push({ file, line: fence.line, message: 'Unclosed fenced code block' })
  return visible
}

export function collectHeadingAnchors(visible) {
  const anchors = new Set()
  const headings = []
  const usedHeadings = new Set()
  const lines = visible.split('\n')
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    const atx = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line)
    let level
    let text
    let consumedNext = false
    if (atx !== null) {
      level = atx[1].length
      text = atx[2]
    } else if (index + 1 < lines.length && line.trim() !== '') {
      const setext = /^ {0,3}(=+|-+)\s*$/u.exec(lines[index + 1])
      if (setext !== null) {
        level = setext[1][0] === '=' ? 1 : 2
        text = line
        consumedNext = true
      }
    }
    if (level !== undefined && text !== undefined) {
      const base = headingSlug(text)
      let slug = base
      for (let number = 1; usedHeadings.has(slug); number++) slug = `${base}-${number}`
      usedHeadings.add(slug)
      anchors.add(slug)
      headings.push({ level, text, slug, line: index + 1 })
      if (consumedNext) index++
    }
  }
  return { anchors, headings }
}

function inspectMarkdown(source, file, errors) {
  const visible = visibleMarkdown(source, file, errors)
  const { anchors } = collectHeadingAnchors(visible)
  const links = []
  const openTags = []
  const prose = withoutInlineCode(visible)
  const proseLines = prose.split('\n')
  const lineNumber = offset => prose.slice(0, offset).split('\n').length
  for (let index = 0; index < proseLines.length; index++) {
    const definition = /^ {0,3}\[(?!\^)[^\]]+\]:\s*(<[^>]+>|\S+)/u.exec(proseLines[index])
    if (definition !== null) links.push({ target: definition[1].replace(/^<|>$/gu, ''), line: index + 1 })
  }
  // Read destinations independently of labels, including nested image labels.
  for (const match of prose.matchAll(/\]\(\s*(<[^>]*>|(?:\\.|[^\s()\\]|\([^()]*\))+)(?:\s+["'][^\n]*?["'])?\s*\)/gu)) {
    links.push({ target: match[1].replace(/^<|>$/gu, '').replace(/\\([()])/gu, '$1'), line: lineNumber(match.index) })
  }
  for (const match of prose.matchAll(/<\/?([a-z][\w-]*)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/giu)) {
    const tag = match[1].toLowerCase()
    const markup = match[0]
    const line = lineNumber(match.index)
    for (const attribute of markup.matchAll(/\b(href|src|id|name)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/giu)) {
      const value = decodeEntities(attribute[2] ?? attribute[3] ?? attribute[4])
      if (attribute[1].toLowerCase() === 'id' || (tag === 'a' && attribute[1].toLowerCase() === 'name')) anchors.add(value)
      else if (attribute[1].toLowerCase() === 'href' || attribute[1].toLowerCase() === 'src') links.push({ target: value, line })
    }
    if (!['details', 'table', 'p', 'sub'].includes(tag) || /\/\s*>$/u.test(markup)) continue
    if (!markup.startsWith('</')) openTags.push({ tag, line })
    else if (openTags.at(-1)?.tag === tag) openTags.pop()
    else errors.push({ file, line, message: `Unexpected closing </${tag}>` })
  }
  for (const opening of openTags) errors.push({ file, line: opening.line, message: `Unclosed <${opening.tag}>` })
  return { anchors, links }
}

/** Site routes the bilingual documentation server owns. They are pages of the deployed
 * site, not paths inside the repository, so resolving them against the repository root
 * would report every link to them as a broken target.
 *
 * The set is compared exactly (after trailing-slash normalisation), never as a prefix:
 * the repository tracks a real `docs/` directory (`git ls-tree origin/main` lists `docs`),
 * so a prefix rule for `/docs/` would also let `/docs/NOPE.md` through and drop root-relative
 * link checking altogether. Anything with a file extension keeps resolving in-repo.
 *
 * Two layers build it:
 * 1. `staticSiteRoutes` below — the site's own top-level pages, which the repository's
 *    `docs/SITE_INDEX.json` does not list.
 * 2. The `url` of every `docs/SITE_INDEX.json` entry, plus its English form prefixed with
 *    `/en`, derived in `siteRoutesOf`.
 */
const staticSiteRoutes = [
  // Segments taken from the live site sitemap on 2026-12-27
  // (https://dsh-mobile.saya.work/sitemap.xml: 81 unique routes across 15 top-level
  // segments). Add a segment here when the site gains a new top-level page.
  '/', '/en/', '/agent/', '/agents/', '/apps/', '/changelog/', '/contributing/', '/contributors/',
  '/docs/', '/governance/', '/guide/', '/license/', '/native/', '/packages/', '/security/', '/third-party-notices/',
]

/** Canonical form of a route, so `/changelog/` and `/changelog` are one entry.
 * @param {string} path Root-relative URL path.
 * @returns {string} The path with its trailing slash removed, except for the site root.
 */
function routeKey(path) {
  return path.length > 1 ? path.replace(/\/+$/u, '') : path
}

/** Build the accepted site routes for one repository tree.
 * @param {string} root Repository directory.
 * @param {Array<{file: string, line: number, message: string}>} errors Collector for missing index targets.
 * @returns {Promise<Map<string, { file?: string }>>} Canonical routes; absent or empty index yields the static layer only.
 */
async function siteRoutesOf(root, errors) {
  const routes = new Map(staticSiteRoutes.map(url => [routeKey(url), {}]))
  let index
  try {
    index = JSON.parse(await readFile(resolve(root, 'docs', 'SITE_INDEX.json'), 'utf8'))
  } catch (error) {
    // A tree without the generated index (an isolated fixture) keeps the static routes.
    if (error.code === 'ENOENT') return routes
    throw new Error(`Cannot read docs/SITE_INDEX.json: ${error.code ?? error.message}`)
  }
  async function verifyIndexedFile(filePath) {
    const resolved = resolve(root, filePath)
    if (!inside(root, resolved)) {
      errors.push({ file: 'docs/SITE_INDEX.json', line: 1, message: `SITE_INDEX path missing: ${filePath}` })
      return undefined
    }
    try {
      const info = await stat(resolved)
      if (!info.isFile()) {
        errors.push({ file: 'docs/SITE_INDEX.json', line: 1, message: `SITE_INDEX path missing: ${filePath}` })
        return undefined
      }
      return filePath
    } catch {
      errors.push({ file: 'docs/SITE_INDEX.json', line: 1, message: `SITE_INDEX path missing: ${filePath}` })
      return undefined
    }
  }
  // The generator writes bare urls such as `/changelog/`; the `/en/` prefix is added when the
  // bilingual site renders the English tree, so the English form has to be derived here rather
  // than expected inside the index. An explicit `en_path: null` marks a Chinese-only page.
  // Do NOT pre-seed `seenUrls` with `staticSiteRoutes`: docs/SITE_INDEX.json intentionally
  // declares entries such as `/guide/` and `/docs/` to bind those routes to backing files for
  // fragment validation.
  const seenUrls = new Set()
  for (const entry of index?.docs ?? []) {
    const verifiedPath = typeof entry?.path === 'string' ? await verifyIndexedFile(entry.path) : undefined
    const verifiedEnPath = typeof entry?.en_path === 'string' ? await verifyIndexedFile(entry.en_path) : undefined
    if (typeof entry?.url !== 'string' || !entry.url.startsWith('/') || entry.url.startsWith('//')) continue
    const canonical = routeKey(entry.url)
    const englishCanonical = entry.en_path !== null ? routeKey(`/en${entry.url}`) : undefined
    if (seenUrls.has(canonical)) {
      errors.push({ file: 'docs/SITE_INDEX.json', line: 1, message: `Duplicate SITE_INDEX url: ${entry.url}` })
    } else {
      seenUrls.add(canonical)
    }
    if (englishCanonical !== undefined) {
      if (seenUrls.has(englishCanonical)) {
        errors.push({ file: 'docs/SITE_INDEX.json', line: 1, message: `Duplicate SITE_INDEX url: /en${entry.url}` })
      } else {
        seenUrls.add(englishCanonical)
      }
    }
    routes.set(canonical, verifiedPath !== undefined ? { file: verifiedPath } : {})
    if (englishCanonical !== undefined) {
      routes.set(englishCanonical, verifiedEnPath !== undefined ? { file: verifiedEnPath } : {})
    }
  }
  return routes
}

function localTarget(target) {
  if (/^[a-z][a-z\d+.-]*:/iu.test(target) || target.startsWith('//')) {
    const ownAsset = /^https:\/\/raw\.githubusercontent\.com\/saya-ch\/dsh-mobile\/[^/]+\/(assets\/[^?#]+)(?:\?[^#]*)?(#.*)?$/iu.exec(target)
    return ownAsset === null ? undefined : `/${ownAsset[1]}${ownAsset[2] ?? ''}`
  }
  return target
}

function inside(root, path) {
  const name = relative(root, path)
  return name !== '..' && !name.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(name)
}

/** Check local targets, Markdown headings, explicit HTML anchors and basic markup balance.
 * External URLs are not fetched; fenced examples and inline code are ignored.
 * Root-relative links that name a known site route (see `staticSiteRoutes` and `siteRoutesOf`) are not resolved in-repo.
 * @param {string} root Repository directory.
 * @param {readonly string[]} files Repository-relative Markdown paths.
 * @returns {Promise<Array<{file: string, line: number, message: string}>>} Findings; an empty list passes.
 */
export async function validateDocumentation(root, files) {
  const errors = []
  const documents = new Map()
  const siteRoutes = await siteRoutesOf(root, errors)
  async function document(file) {
    if (!documents.has(file)) {
      const source = await readFile(resolve(root, file), 'utf8')
      documents.set(file, inspectMarkdown(source, file, errors))
      if (extname(file).toLowerCase() === '.md' && (!/\r?\n$/u.test(source) || /(?:\r?\n[ \t]*){2}$/u.test(source))) {
        errors.push({ file, line: source.split('\n').length, message: 'File must end with exactly one newline' })
      }
    }
    return documents.get(file)
  }
  for (const file of files) {
    if (!inside(root, resolve(root, file))) { errors.push({ file, line: 1, message: 'Document is outside the repository' }); continue }
    let parsed
    try { parsed = await document(file) }
    catch (error) { errors.push({ file, line: 1, message: `Cannot read document: ${error.code ?? error.message}` }); continue }
    for (const link of parsed.links) {
      const target = localTarget(decodeEntities(link.target))
      if (target === undefined) continue
      let path
      let fragment
      try {
        const separator = target.indexOf('#')
        path = decodeURIComponent((separator < 0 ? target : target.slice(0, separator)).split('?')[0])
        fragment = separator < 0 ? '' : decodeURIComponent(target.slice(separator + 1))
      } catch { errors.push({ file, line: link.line, message: `Invalid local URL encoding: ${link.target}` }); continue }
      if (path.startsWith('/') && !path.startsWith('//') && siteRoutes.has(routeKey(path))) {
        if (fragment === '') continue
        const routeEntry = siteRoutes.get(routeKey(path))
        if (typeof routeEntry?.file === 'string' && extname(routeEntry.file).toLowerCase() === '.md') {
          const destination = relative(root, resolve(root, routeEntry.file)).replaceAll('\\', '/')
          try {
            const destinationDocument = await document(destination)
            if (!destinationDocument.anchors.has(fragment)) errors.push({ file, line: link.line, message: `Missing local fragment: ${link.target}` })
          } catch (error) { errors.push({ file, line: link.line, message: `Cannot read local target: ${link.target} (${error.code ?? error.message})` }) }
        }
        continue
      }
      const absolute = path === '' ? resolve(root, file) : path.startsWith('/') ? resolve(root, `.${path}`) : resolve(root, dirname(file), path)
      if (!inside(root, absolute)) { errors.push({ file, line: link.line, message: `Local target is outside the repository: ${link.target}` }); continue }
      let info
      try { info = await stat(absolute) }
      catch { errors.push({ file, line: link.line, message: `Missing local target: ${link.target}` }); continue }
      if (fragment === '' || info.isDirectory() || !['.md', '.html', '.htm', '.svg'].includes(extname(absolute).toLowerCase())) continue
      const destination = relative(root, absolute).replaceAll('\\', '/')
      try {
        const destinationDocument = await document(destination)
        if (!destinationDocument.anchors.has(fragment)) errors.push({ file, line: link.line, message: `Missing local fragment: ${link.target}` })
      } catch (error) { errors.push({ file, line: link.line, message: `Cannot read local target: ${link.target} (${error.code ?? error.message})` }) }
    }
  }
  return errors
}

async function main(args) {
  let root = repositoryRoot
  let files
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--root' && args[index + 1] !== undefined) root = resolve(args[++index])
    else if (args[index] === '--files' && args[index + 1] !== undefined) { files = args.slice(index + 1); break }
    else throw new Error(`Unsupported or incomplete option: ${args[index]}`)
  }
  const selected = await listDocumentationFiles(root, files)
  if (selected.length === 0) throw new Error('No Markdown documents selected')
  const findings = await validateDocumentation(root, selected)
  for (const finding of findings) console.error(`${finding.file}:${finding.line}: ${finding.message}`)
  if (findings.length > 0) process.exitCode = 1
  else console.log(`documentation check passed: ${selected.length} Markdown files`)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(`documentation check failed: ${error.message}`); process.exitCode = 1 })
}
