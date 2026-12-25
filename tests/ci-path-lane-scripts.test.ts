import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { load } from 'js-yaml'
import { describe, expect, it } from 'vitest'
import { valueSpecifiers } from './helpers/import-graph.js'

// The invariant of this file: every file a lane really executes or reads has to
// select that lane, unless a required lane runs the very same script. A file
// that a required lane merely reads is not covered by it: reading a file is not
// the contract of the lane that validates it.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pr = { event: 'pull_request', repository: 'fork/dsh-mobile', ref: 'refs/pull/42/merge', sha: 'a'.repeat(40) }
const { classify } = await import(new URL('../scripts/ci-path-classifier.mjs', import.meta.url).href) as {
  classify: (context: typeof pr, paths: readonly string[]) => Readonly<Record<string, string>>
}

const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }

interface Step { readonly run?: string; readonly 'working-directory'?: string }
interface Job { readonly if?: string; readonly steps: readonly Step[] }

/** The repository relative path of an absolute path, or undefined outside the repository. */
function inRepository(absolute: string): string | undefined {
  const name = relative(root, absolute).replaceAll('\\', '/')
  if (name === '' || name.startsWith('..')) return undefined
  return name
}

/** The files an npm script runs, with its npm script chain expanded. */
function scriptFiles(name: string, seen = new Set<string>()): string[] {
  if (seen.has(name)) return []
  seen.add(name)
  const body = manifest.scripts[name]
  if (body === undefined) return []
  const files: string[] = []
  for (const match of body.matchAll(/\bnpm run ([A-Za-z0-9:_-]+)/gu)) files.push(...scriptFiles(match[1]!, seen))
  for (const match of body.matchAll(/\bnode (?:\.\/)?([A-Za-z0-9._/-]+\.(?:mjs|cjs|js|ts))/gu)) files.push(match[1]!)
  return files
}

/**
 * The relative specifiers a file imports as values. A type-only import is
 * erased at runtime: `import type ... from`, `export type ... from` and an
 * import whose named bindings are all `type` do not load the module.
 *
 * The extraction reads the tokens of the file, so an import that a comment, a
 * string or a template only mentions is not an import of the file.
 */
function valueSpecifiersOf(file: string): string[] {
  // A document or a data file loads no module: only a script has imports.
  if (!/\.(?:[cm]?[jt]sx?)$/u.test(file)) return []
  const source = readFileSync(resolve(root, file), 'utf8')
  return valueSpecifiers(source).filter(specifier => specifier.startsWith('.'))
}

/**
 * Value specifiers that name something other than repository source, with the
 * reason. They are listed one by one so a new unresolvable dependency has to be
 * added deliberately instead of hiding behind a rule that skips failures.
 */
const nonSourceSpecifiers: ReadonlyMap<string, string> = new Map([
  // `npm run build` generates the client bundle into the gitignored `lib/` and
  // the scripts that check or smoke the build read it afterwards; a clean
  // checkout does not have it, and its sources are `src/**`.
  ['../lib/client.js', 'generated build output'],
  ['../lib/mobile-compat.js', 'generated build output'],
  // The smoke scripts default to the DSH runtime the lane installs beside the
  // checkout; it is a dependency the lane installs, not a file this repository
  // ships.
  ['../node_modules/@deepseek-ai/dsh/lib/bin.js', 'installed dependency'],
])

/**
 * The repository file a relative specifier names. TypeScript sources import
 * each other with the emitted extension (`../src/iroh.js`), while the file on
 * disk is `src/iroh.ts`; a resolver that only checks the specifier as written
 * drops every such dependency silently.
 */
function resolveImport(from: string, specifier: string): string | undefined {
  const base = inRepository(resolve(dirname(resolve(root, from)), specifier))
  if (base === undefined) return undefined
  const candidates = [base]
  if (base.endsWith('.js')) {
    const stem = base.slice(0, -3)
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}/index.ts`)
  } else if (base.endsWith('.mjs')) {
    candidates.push(`${base.slice(0, -4)}.mts`)
  } else if (base.endsWith('.jsx')) {
    candidates.push(`${base.slice(0, -4)}.tsx`)
  } else if (!/\.[^/]+$/u.test(base)) {
    candidates.push(`${base}.ts`, `${base}.mjs`, `${base}.js`, `${base}/index.ts`)
  }
  for (const candidate of candidates) {
    const absolute = resolve(root, candidate)
    if (existsSync(absolute) && statSync(absolute).isFile()) return candidate
  }
  return undefined
}

/** The local modules a file imports at runtime. */
function importsOf(file: string): string[] {
  const found: string[] = []
  for (const specifier of valueSpecifiersOf(file)) {
    if (nonSourceSpecifiers.has(specifier)) continue
    const target = resolveImport(file, specifier)
    if (target !== undefined) found.push(target)
  }
  return found
}

/** The files a script reads, by the literal paths it names. */
function readsOf(file: string): string[] {
  const source = readFileSync(resolve(root, file), 'utf8')
  const found: string[] = []
  const literals = [...source.matchAll(/'([^'\n]{1,200})'/gu), ...source.matchAll(/"([^"\n]{1,200})"/gu)]
  for (const match of literals) {
    const literal = match[1]
    if (literal === undefined || literal.includes('\n')) continue
    for (const base of [dirname(resolve(root, file)), root]) {
      const target = inRepository(resolve(base, literal))
      if (target === undefined) continue
      const absolute = resolve(root, target)
      if (!existsSync(absolute) || !statSync(absolute).isFile()) continue
      found.push(target)
      break
    }
  }
  return found
}

/** The transitive closure of the imports of a set of files. */
function importClosure(files: Iterable<string>): Set<string> {
  const all = new Set<string>()
  const queue = [...files]
  while (queue.length > 0) {
    const file = queue.pop()!
    if (all.has(file)) continue
    const absolute = resolve(root, file)
    if (!existsSync(absolute) || !statSync(absolute).isFile()) continue
    all.add(file)
    queue.push(...importsOf(file))
  }
  return all
}

/**
 * The transitive closure of the value imports of a set of files, plus the
 * files the scripts in it read. A file that a script reads as text is not
 * loaded: its own imports are not followed.
 */
function dependencyClosure(files: Iterable<string>): Set<string> {
  const executed = importClosure(files)
  const all = new Set(executed)
  for (const file of executed) {
    // Only the repository's own scripts name the files they read. A data file
    // such as package.json names the paths of the package, not files it reads.
    if (!file.startsWith('scripts/')) continue
    for (const read of readsOf(file)) all.add(read)
  }
  return all
}

/** The repository files a job really executes. */
function jobFiles(job: Job): string[] {
  const files: string[] = []
  for (const step of job.steps) {
    const run = step.run ?? ''
    const base = resolve(root, step['working-directory'] ?? '.')
    for (const match of run.matchAll(/\bnpm run ([A-Za-z0-9:_-]+)/gu)) files.push(...scriptFiles(match[1]!))
    for (const match of run.matchAll(/\bnode (?:\.\/)?([A-Za-z0-9._/-]+\.(?:mjs|cjs|js|ts))/gu)) {
      const target = inRepository(resolve(base, match[1]!))
      if (target !== undefined) files.push(target)
    }
    for (const match of run.matchAll(/\bnpx vitest run ([A-Za-z0-9._/-]+\.test\.ts)/gu)) {
      const target = inRepository(resolve(base, match[1]!))
      if (target !== undefined) files.push(target)
    }
  }
  // The DSH contract job checks this repository out into `mobile/`.
  return [...new Set(files.map(file => (file.startsWith('mobile/') && !existsSync(resolve(root, file)) ? file.slice('mobile/'.length) : file)))]
}

const WORKFLOWS = ['ci', 'windows-client']

/** The scripts every required lane runs: they run on every pull request. */
const requiredExecuted = new Set<string>()
/** The scripts an optional lane runs, by the flag that selects the lane. */
const laneExecuted = new Map<string, Set<string>>()
/** The sources an optional lane reads, by the flag that selects the lane. */
const laneSources = new Map<string, Set<string>>()

for (const workflow of WORKFLOWS) {
  const document = load(readFileSync(resolve(root, `.github/workflows/${workflow}.yml`), 'utf8')) as { jobs: Record<string, Job> }
  for (const job of Object.values(document.jobs)) {
    const flag = /needs\.select\.outputs\['([^']+)'\]/u.exec(job.if ?? '')?.[1]
    const files = jobFiles(job)
    if (flag === undefined) {
      // A required lane runs these scripts on every pull request.
      for (const file of importClosure(files)) requiredExecuted.add(file)
      continue
    }
    const executed = laneExecuted.get(flag) ?? new Set<string>()
    const sources = laneSources.get(flag) ?? new Set<string>()
    for (const file of importClosure(files)) executed.add(file)
    for (const file of dependencyClosure(files)) if (isSource(file)) sources.add(file)
    laneExecuted.set(flag, executed)
    laneSources.set(flag, sources)
  }
}

/**
 * Whether a file is a source of the repository: a lane that reads one of them
 * compares it with something, while the licenses and the documents a lane
 * copies into a package are inputs, not contracts.
 */
function isSource(file: string): boolean {
  if (!/^(?:src|apps|native|packages|scripts)\//u.test(file)) return false
  return !/(?:^|\/)(?:LICENSE|NOTICE|COPYING)[^/]*$/u.test(file) && !file.endsWith('.md')
}

/** Every file the analysis visited: the required scripts, the lanes' scripts and their sources. */
const analysed = new Set<string>([
  ...requiredExecuted,
  ...[...laneExecuted.values()].flatMap(files => [...files]),
  ...[...laneSources.values()].flatMap(files => [...files]),
])

describe('every file a lane runs selects that lane', () => {
  it('does not follow an import that a comment only mentions', () => {
    // The gateway carries the shape of a CommonJS module in a comment. A scan
    // of the raw text reads it as an import of a module this repository does
    // not have, and the analysis then chases a file that is not there.
    expect(valueSpecifiersOf('src/gateway.ts')).not.toContain('./server')
    expect(valueSpecifiersOf('tests/qrcode-import-contract.test.ts')).not.toContain('./server')
  })

  it('resolves every relative import of the files it analyses', () => {
    // The resolver has to see every dependency it exists to follow. One
    // unresolved specifier among several resolved ones would drop that edge
    // from the closure without a word, so every value specifier is resolved on
    // its own. A type-only import is erased at runtime and is not followed.
    const unresolved: string[] = []
    for (const file of analysed) {
      for (const specifier of valueSpecifiersOf(file)) {
        if (nonSourceSpecifiers.has(specifier)) continue
        if (resolveImport(file, specifier) === undefined) unresolved.push(`${file} -> ${specifier}`)
      }
    }
    expect(unresolved).toEqual([])
  })

  it('knows the lanes, their files and the required ones', () => {
    // The analysis has to see something, or it proves nothing.
    expect(laneExecuted.size).toBeGreaterThanOrEqual(6)
    expect(requiredExecuted.size).toBeGreaterThan(0)
    // The scripts the two gaps of this change are about have to be in the
    // analysis, otherwise the invariants below cannot see them.
    expect(laneExecuted.get('needs-client-matrix')).toContain('scripts/check-packed-profile.mjs')
    // The two smokes that read a shipped guide run in this lane: the guides
    // they read select it.
    expect(laneExecuted.get('needs-client-matrix')).toContain('scripts/smoke-cpolar-config.mjs')
    expect(laneExecuted.get('needs-client-matrix')).toContain('scripts/smoke-mobile-layout-ownership.mjs')
    expect(laneSources.get('needs-windows-client')).toContain('src/iroh-component.ts')
    expect(laneSources.get('needs-iroh')).toContain('src/iroh-component.ts')
    // The pinned first-use test names its sources with the emitted `.js`
    // extension; the resolver has to find the `.ts` file behind it.
    expect(importsOf('tests/iroh-pinned-first-use.test.ts')).toEqual(expect.arrayContaining([
      'src/iroh.ts', 'src/iroh-component.ts', 'src/iroh-files.ts', 'src/private-file.ts',
    ]))
    for (const file of ['src/iroh.ts', 'src/iroh-files.ts', 'src/private-file.ts']) {
      expect(laneSources.get('needs-iroh'), file).toContain(file)
    }
    // A file a script reads as text is not loaded: its own imports stay out.
    expect(laneSources.get('needs-windows-client')).not.toContain('src/iroh-manifest.ts')
  })

  it('selects the lane of every script it runs, unless a required lane runs the same script', () => {
    const uncovered: string[] = []
    for (const [flag, files] of laneExecuted) {
      for (const file of files) {
        // A required lane runs the same script: it covers the file.
        if (requiredExecuted.has(file)) continue
        if (classify(pr, [file])[flag] !== 'true') uncovered.push(`${flag} does not select ${file}`)
      }
    }
    expect(uncovered).toEqual([])
  })

  it('selects the lane of every source it reads', () => {
    // A lane that compares a source with another one owns the contract of
    // that source: a required lane that merely reads the same file does not
    // own it.
    const uncovered: string[] = []
    for (const [flag, files] of laneSources) {
      for (const file of files) {
        // A required lane runs the same script: it covers the file.
        if (requiredExecuted.has(file)) continue
        if (classify(pr, [file])[flag] !== 'true') uncovered.push(`${flag} does not select ${file}`)
      }
    }
    expect(uncovered).toEqual([])
  })

  it('covers the checks that no required lane runs', () => {
    // `check-packed-profile.mjs` runs inside the browser boot matrix and the
    // push lanes only. The Gateway imports the module but never calls it, so
    // no required lane covers it and both lanes have to select it.
    expect(requiredExecuted.has('scripts/check-packed-profile.mjs')).toBe(false)
    expect(laneExecuted.get('needs-client-matrix')).toContain('scripts/check-packed-profile.mjs')
    expect(laneExecuted.get('needs-push')).toContain('scripts/check-packed-profile.mjs')
    // `check-client-bundle.mjs` runs in the Gateway as well, so it needs no
    // lane of its own.
    expect(requiredExecuted.has('scripts/check-client-bundle.mjs')).toBe(true)
    // The sidecar pin source is read by the required Gateway check, but that
    // check compares the skill documentation and not the three pins. Only the
    // client lane compares the three, so the lane still has to select it.
    expect(requiredExecuted.has('src/iroh-component.ts')).toBe(false)
    expect(laneSources.get('needs-windows-client')).toContain('src/iroh-component.ts')
  })
})
