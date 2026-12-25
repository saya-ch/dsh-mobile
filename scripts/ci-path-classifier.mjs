import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// Every optional job this classifier can hold back. The two required checks are
// deliberately absent: they are unconditional by construction, so no changed
// path and no failure of this script can keep them from running.
const CLIENT_MATRIX = 'needs-client-matrix'
const PUSH = 'needs-push'
const WINDOWS_CLIENT = 'needs-windows-client'
const FUNNEL_HOST = 'needs-funnel-host'
const IROH_HOST = 'needs-iroh'
const ANDROID_IROH_NATIVE = 'needs-android-iroh-native'
const IOS_PREVIEW = 'needs-ios-preview'

const OPTIONAL = [CLIENT_MATRIX, PUSH, WINDOWS_CLIENT, FUNNEL_HOST, IROH_HOST, ANDROID_IROH_NATIVE, IOS_PREVIEW]

// Required checks: reported for every event, whatever the diff contains.
const REQUIRED = ['needs-gateway', 'needs-android']

const ALL_OPTIONAL = [...OPTIONAL]

/**
 * Path classification table, most specific rule first.
 *
 * The first matching rule decides the whole set of optional jobs for that path.
 * A path that no rule matches is not classified as "unrelated": it selects every
 * optional job, because an unknown path may change any of them.
 *
 * Each entry names the job ids of `.github/workflows/ci.yml` and
 * `.github/workflows/windows-client.yml`:
 * - CLIENT_MATRIX  -> `mobile-client-boot` (the 12 cell DSH version matrix)
 * - PUSH           -> `push-packed-rc3`, `push-contract-platforms`
 * - WINDOWS_CLIENT -> `windows-client` (`.github/workflows/windows-client.yml`)
 * - FUNNEL_HOST    -> `funnel-host`
 * - IROH_HOST      -> `iroh-host`
 * - ANDROID_IROH_NATIVE -> `android-iroh-native`
 * - IOS_PREVIEW    -> `ios-preview` (`.github/workflows/ios-preview.yml` keeps
 *                     its own selection; this flag only records the relation)
 */
const RULES = [
  // A workflow or CI tool change can change what any job does: run everything.
  [/(?:^|\/)\.github\//u, ALL_OPTIONAL],
  [/(?:^|\/)scripts\/ci-path-classifier\.mjs$/u, ALL_OPTIONAL],
  [/(?:^|\/)tests\/ci-path-classifier\.test\.ts$/u, ALL_OPTIONAL],
  // The iOS preview owns its own selection and its own fallback.
  [/(?:^|\/)apps\/ios(?:\/|$)/u, [IOS_PREVIEW]],
  // The Windows client is a separate product with its own project file.
  [/(?:^|\/)apps\/windows(?:\/|$)/u, [WINDOWS_CLIENT]],
  [/(?:^|\/)scripts\/check-windows-[^/]+\.mjs$/u, [WINDOWS_CLIENT]],
  // Two sources of the Android App are read by the plugin's own smoke tests,
  // so a change to them has to run the browser boot matrix as well.
  [/(?:^|\/)apps\/mobile\/android\/app\/src\/main\/java\/io\/github\/sayach\/dshmobile\/WebView(?:DocumentState|CompatibilityShim)\.kt$/u, [CLIENT_MATRIX, ANDROID_IROH_NATIVE]],
  // The Android App is a separate product; the native transport lane owns Rust.
  [/(?:^|\/)apps\/mobile\/android(?:\/|$)/u, [ANDROID_IROH_NATIVE]],
  [/(?:^|\/)scripts\/build-android-transport\.mjs$/u, [ANDROID_IROH_NATIVE]],
  // The packed tarball carries the release descriptor, so the lanes that
  // install the tarball have to run when it changes.
  [/^apps\/mobile\/release\.json$/u, [CLIENT_MATRIX, PUSH]],
  [/(?:^|\/)apps\/mobile(?:\/|$)/u, [CLIENT_MATRIX]],
  // The HarmonyOS shell has its own workflow and its own path filter.
  [/(?:^|\/)apps\/harmony(?:\/|$)/u, []],
  [/(?:^|\/)scripts\/build-harmony-linux\.sh$/u, []],
  // Native hosts: Go for the funnel host, Rust for the iroh host and transport.
  [/(?:^|\/)native\/funnel-host(?:\/|$)/u, [FUNNEL_HOST]],
  [/(?:^|\/)native\/iroh-(?:host|core|android-transport)(?:\/|$)/u, [IROH_HOST, ANDROID_IROH_NATIVE]],
  [/(?:^|\/)native\/Cargo\.(?:toml|lock)$/u, [IROH_HOST, ANDROID_IROH_NATIVE]],
  [/(?:^|\/)native(?:\/|$)/u, [FUNNEL_HOST, IROH_HOST, ANDROID_IROH_NATIVE]],
  [/(?:^|\/)scripts\/build-funnel-host\.mjs$/u, [FUNNEL_HOST]],
  [/(?:^|\/)scripts\/funnel-third-party-licenses\.mjs$/u, [FUNNEL_HOST]],
  [/(?:^|\/)scripts\/build-iroh-host\.mjs$/u, [IROH_HOST, ANDROID_IROH_NATIVE]],
  [/(?:^|\/)scripts\/(?:iroh-version|check-iroh-[^/]+)\.mjs$/u, [IROH_HOST, ANDROID_IROH_NATIVE]],
  // The shipped funnel binaries and their license list are reproduced by the
  // funnel host lane.
  [/(?:^|\/)packages\/funnel-[^/]+(?:\/|$)/u, [FUNNEL_HOST]],
  [/^FUNNEL_THIRD_PARTY_LICENSES\.txt$/u, [FUNNEL_HOST]],
  // The tracked binaries in bin/ are the funnel products. The iroh host writes
  // its own build output there, and that output is not tracked.
  [/(?:^|\/)bin\/dsh-mobile-funnel-[^/]+$/u, [FUNNEL_HOST]],
  [/(?:^|\/)bin\/dsh-mobile-iroh-host-[^/]+$/u, [IROH_HOST]],
  // The packed tarball carries the companion packages, so the lanes that
  // install the tarball have to run when they change.
  [/(?:^|\/)packages\/question-fixes(?:\/|$)/u, [CLIENT_MATRIX, PUSH]],
  [/(?:^|\/)packages\/mobile-skill(?:\/|$)/u, [CLIENT_MATRIX, PUSH]],
  // The other companion packages are compiled into the plugin bundle.
  [/(?:^|\/)packages(?:\/|$)/u, [CLIENT_MATRIX]],
  // The Windows sidecar pin has three sources: the plugin, the Windows client
  // and the manifest. Only the client lane compares the three, and only the
  // iroh host lane reads the pinned version, so a change to the pin source
  // has to select both of them.
  [/(?:^|\/)src\/iroh-component\.ts$/u, [CLIENT_MATRIX, PUSH, WINDOWS_CLIENT, IROH_HOST]],
  // The pinned first-use test imports the iroh sources and the modules they
  // load; only the iroh host lane sets the variable that makes it run, and
  // the Gateway skips it. The list is the value import graph of that test,
  // which tests/ci-path-lane-scripts.test.ts keeps complete.
  [/(?:^|\/)src\/(?:iroh|iroh-files|private-file|iroh-manifest|iroh-origin|iroh-pairing|iroh-relay-config|iroh-sidecar|json-file|durable-state|remote|storage|component-download|exec-file|managed-files)\.ts$/u, [CLIENT_MATRIX, PUSH, IROH_HOST]],
  // Plugin runtime and gateway sources reach the packed Mobile bundle and the
  // Web Push contract lanes.
  [/(?:^|\/)src(?:\/|$)/u, [CLIENT_MATRIX, PUSH]],
  [/(?:^|\/)scripts\/smoke-[^/]+\.mjs$/u, [CLIENT_MATRIX, PUSH]],
  // The packed-profile contract runs inside the browser boot matrix and the
  // push lanes; it is not part of `npm run verify`, so no required check
  // covers it.
  [/(?:^|\/)scripts\/check-packed-profile\.mjs$/u, [CLIENT_MATRIX, PUSH]],
  // The remaining check scripts run inside the required Gateway check, through
  // `npm run verify`. The packed profile contract above is the exception.
  [/(?:^|\/)scripts\/check-[^/]+\.mjs$/u, []],
  [/(?:^|\/)scripts\/build-caddy-component\.mjs$/u, []],
  // The dispatched DSH version list is validated by the scheduled sweep before
  // it becomes a matrix. No pull request lane runs the validator: the sweep
  // covers every version, and the validator has its own test in the required
  // Gateway check.
  [/(?:^|\/)scripts\/validate-dsh-version-list\.mjs$/u, []],
  [/(?:^|\/)scripts(?:\/|$)/u, [CLIENT_MATRIX, PUSH]],
  // The client assets are compiled into the Mobile bundle and packed with it.
  [/(?:^|\/)assets(?:\/|$)/u, [CLIENT_MATRIX, PUSH]],
  // No consumer reads the design tokens today. The rule keeps a change to
  // them on the browser boot matrix, so a future consumer is never skipped
  // silently; it costs one lane while nothing reads the tree.
  [/(?:^|\/)design-system(?:\/|$)/u, [CLIENT_MATRIX]],
  [/^screenshots\.json$/u, [CLIENT_MATRIX]],
  // The build inputs of the packed plugin.
  // The native host lanes build through the scripts of package.json, and
  // `npm run verify` does not run those native builds.
  [/^package\.json$/u, [CLIENT_MATRIX, PUSH, FUNNEL_HOST, IROH_HOST]],
  // The iroh host lane installs the lock file on Windows before it runs the
  // pinned first-use test, which `npm run verify` skips without the variable
  // the lane sets. The funnel host lane runs no install, so the lock file does
  // not select it.
  [/^package-lock\.json$/u, [CLIENT_MATRIX, PUSH, IROH_HOST]],
  // The iroh host lane runs vitest on the pinned first-use test without a
  // command line that overrides the config: its include, environment, pool and
  // timeouts decide whether and how that test runs.
  [/^vitest\.config\.ts$/u, [CLIENT_MATRIX, PUSH, IROH_HOST]],
  [/^(?:tsdown\.config\.ts|index\.mjs|cordis\.patch\.yml)$/u, [CLIENT_MATRIX, PUSH]],
  [/^\.gitattributes$/u, [CLIENT_MATRIX]],
  // The test suite and the documentation run in the required Gateway check.
  // Two of them are owned by an optional lane, so they keep that lane.
  [/(?:^|\/)tests\/cloudflared-component\.test\.ts$/u, [CLIENT_MATRIX]],
  [/(?:^|\/)tests\/iroh-pinned-first-use\.test\.ts$/u, [IROH_HOST]],
  [/(?:^|\/)tests(?:\/|$)/u, []],
  // The cpolar configuration smoke reads the shipped guide out of the packed
  // plugin and executes its YAML in a real DSH profile. A change to the guide
  // changes what that smoke checks, so it has to select the lane that runs it.
  [/(?:^|\/)docs\/CPOLAR_SUBDOMAIN(?:\.en)?\.md$/u, [CLIENT_MATRIX]],
  // The layout ownership smoke reads the shipped baseline guide and applies
  // its CSS example to the layout of the plugin.
  [/(?:^|\/)docs\/MOBILE_PLUGIN_BASELINE\.en\.md$/u, [CLIENT_MATRIX]],
  [/(?:^|\/)docs(?:\/|$)/u, []],
  [/(?:^|\/)\.agent(?:\/|$)/u, []],
  [/\.md$/u, []],
  [/^\.gitignore$/u, []],
  [/^codecov\.yml$/u, []],
  [/^LICENSE$/u, []],
]

/**
 * Classify changed paths into the set of optional jobs that has to run.
 * @param {{event: string, repository: string, ref: string, sha: string, expectedSHA?: string}} context Event context.
 * @param {readonly string[] | null} paths Changed paths, or null when they cannot be established.
 * @returns {Readonly<Record<string, string>>} Output name to 'true' or 'false'.
 */
export function classify(context, paths) {
  const { event, repository, ref, sha, expectedSHA } = context
  if (!isSHA(sha) || !repository) throw new Error('Invalid event context')
  if (event === 'pull_request') {
    if (!/^refs\/pull\/[1-9]\d*\/merge$/u.test(ref)) throw new Error('Expected a PR merge ref')
  } else {
    if (ref !== 'refs/heads/main') throw new Error('Expected main')
    if (event === 'schedule' || event === 'workflow_dispatch') {
      if (repository !== 'saya-ch/dsh-mobile') throw new Error('Expected upstream repository')
      if (event === 'workflow_dispatch' && expectedSHA !== sha) throw new Error('Candidate SHA mismatch')
      return decision(ALL_OPTIONAL)
    }
    if (event !== 'push') throw new Error('Unsupported event')
  }

  // Unknown paths, a shallow clone, a missing object or a broken diff cannot
  // establish a safe skip: run everything instead of guessing.
  if (paths === null) return decision(ALL_OPTIONAL)

  const selected = new Set()
  for (const path of paths) {
    const rule = RULES.find(([pattern]) => pattern.test(path))
    // A path outside the table is not unrelated. It may change any job.
    if (rule === undefined) return decision(ALL_OPTIONAL)
    for (const job of rule[1]) selected.add(job)
  }
  return decision(OPTIONAL.filter(job => selected.has(job)))
}

/**
 * Build the output map. The required checks are always true.
 * @param {readonly string[]} selected Optional jobs that have to run.
 * @returns {Readonly<Record<string, string>>} Output name to 'true' or 'false'.
 */
function decision(selected) {
  const outputs = {}
  for (const job of OPTIONAL) outputs[job] = selected.includes(job) ? 'true' : 'false'
  // The required checks do not read this script and stay unconditional.
  for (const job of REQUIRED) outputs[job] = 'true'
  return outputs
}

function isSHA(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/u.test(value) && value !== '0'.repeat(40)
}

function git(...args) {
  const bytes = execFileSync('git', ['--no-replace-objects', ...args], {
    maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  })
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
}

function diffPaths(before, after) {
  // `--no-renames` keeps both sides of a rename, so a moved file is judged by
  // the path it had and the path it has.
  const output = git('diff', '--no-renames', '--name-only', '-z', '--ignore-submodules=none', before, after, '--')
  if (!output) return []
  if (!output.endsWith('\0')) throw new Error('Incomplete Git diff')
  return output.slice(0, -1).split('\0')
}

function changedPaths({ event, sha }, payload) {
  if (event !== 'pull_request' && event !== 'push') return null
  try {
    if (git('rev-parse', '--is-shallow-repository').trim() !== 'false') return null
    if (event === 'pull_request') {
      const advertisedBase = payload.pull_request?.base?.sha
      if (!isSHA(advertisedBase) || !isSHA(sha)) return null
      const parents = git('show', '-s', '--format=%P', sha).trim().split(' ')
      if (parents.length !== 2 || !parents.every(isSHA)) return null
      const [base, head] = parents
      if (base === head || head !== payload.pull_request?.head?.sha) return null
      if (parents.some(parent => git('cat-file', '-t', parent).trim() !== 'commit')) return null
      // GitHub can advertise the common ancestor after main advances. Never guess among multiple bases.
      const common = git('merge-base', '--all', base, head).trim()
      if (!isSHA(common) || (advertisedBase !== base && advertisedBase !== common)) return null
      // An upstream rename can move a PR edit to a different path in the tested merge.
      return [...new Set([...diffPaths(common, head), ...diffPaths(base, sha)])]
    }
    const { before, after } = payload
    if (after !== sha || !isSHA(before) || !isSHA(after) || git('cat-file', '-t', before).trim() !== 'commit') {
      return null
    }
    return diffPaths(before, after)
  } catch {
    // Missing objects, excessive output or invalid UTF-8 cannot establish a safe skip.
    return null
  }
}

function main(env) {
  const context = {
    event: env.GITHUB_EVENT_NAME, repository: env.GITHUB_REPOSITORY, ref: env.GITHUB_REF,
    sha: env.GITHUB_SHA, expectedSHA: env.EXPECTED_SHA,
  }
  let outputs
  try {
    const payload = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Malformed event')
    if (git('rev-parse', 'HEAD').trim() !== context.sha) throw new Error('Checkout SHA mismatch')
    outputs = classify(context, changedPaths(context, payload))
  } catch (error) {
    // A selection that cannot be established runs every optional job. It never
    // turns into a skip, and it never fails the workflow that asked for it.
    console.error(`CI path selection fell back to running every job: ${error.message}`)
    outputs = decision(ALL_OPTIONAL)
  }
  appendFileSync(env.GITHUB_OUTPUT, `${Object.entries(outputs).map(([name, value]) => `${name}=${value}`).join('\n')}\n`)
  const summary = Object.entries(outputs).map(([name, value]) => `${name}=${value}`).join(' ')
  console.log(`CI path selection: ${summary}`)
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `CI path selection: \`${summary}\`\n`)
}

function isDirectEntrypoint() {
  if (typeof import.meta.main === 'boolean') return import.meta.main
  if (!process.argv[1]) return false
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isDirectEntrypoint()) {
  try {
    main(process.env)
  } catch {
    console.error('CI path selection failed. Check the event, candidate and checkout.')
    process.exitCode = 1
  }
}
