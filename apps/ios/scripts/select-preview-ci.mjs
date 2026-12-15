import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const app = 'apps/ios/DSHMobilePreview'
const project = `${app}.xcodeproj`
const groups = ['enrollment', 'files', 'navigation', 'push']
const reviewed = new Map([
  ['apps/ios/.gitignore', []],
  [`${app}/DSHMobilePreview-Info.plist`, []],
  [`${app}/InfoPlist.xcstrings`, []],
  [`${app}/Localizable.xcstrings`, []],
  [`${app}/Assets.xcassets/Contents.json`, []],
  [`${app}/Assets.xcassets/AccentColor.colorset/Contents.json`, []],
  [`${app}/Assets.xcassets/AppIcon.appiconset/Contents.json`, []],
  [`${app}/Assets.xcassets/AppIcon.appiconset/AppIcon.png`, []],
  [`${app}/GatewayEnrollmentStore.swift`, ['enrollment', 'push']],
  [`${app}/FilePanelPresenter.swift`, ['files']],
  [`${app}/GatewayFilePanel.swift`, ['files']],
  [`${app}Tests/GatewayFilePanelTests.swift`, ['files']],
  [`${app}/GatewayNavigationPolicy.swift`, ['navigation']],
  [`${app}/GatewayOrigin.swift`, ['navigation']],
  [`${app}/GatewayRecovery.swift`, ['navigation']],
  [`${app}/GatewayWebNavigation.swift`, ['navigation']],
  [`${app}Tests/GatewayOriginTests.swift`, ['navigation']],
  [`${app}Tests/GatewayRecoveryTests.swift`, ['navigation']],
  [`${app}Tests/GatewayWebNavigationTests.swift`, ['navigation']],
  ['src/gateway.ts', ['navigation']],
  ['src/auth-pages.ts', ['navigation']],
  ['src/browser-pairing-code.ts', ['navigation']],
  ['src/client.ts', ['navigation']],
  ['src/client-messages.ts', ['navigation']],
  ['src/plugin.ts', ['navigation', 'push']],
  [`${app}/DSHMobilePreview.entitlements`, ['push']],
  [`${app}/GatewayNotificationRouter.swift`, ['push']],
  [`${app}/GatewayPushBridge.swift`, ['push']],
  [`${app}Tests/GatewayNotificationRouterTests.swift`, ['push']],
  [`${app}Tests/GatewayPushBridgeTests.swift`, ['push']],
  [`${app}Tests/LaunchTraceTests.swift`, ['push']],
  [`${app}/GatewayViewController.swift`, groups],
  [`${app}/AppDelegate.swift`, groups],
  [`${app}/SceneDelegate.swift`, groups],
  [`${app}Tests/Fixtures/LoopbackHTTPSFixture.swift`, groups],
  // Owns PreviewStateFixture and the shared hosted condition timeout.
  [`${app}Tests/GatewayEnrollmentTests.swift`, groups],
  [`${app}Tests/PreviewConfigurationTests.swift`, groups],
  [`${project}/project.pbxproj`, groups],
  [`${project}/project.xcworkspace/contents.xcworkspacedata`, groups],
  [`${project}/xcshareddata/xcschemes/DSHMobilePreview.xcscheme`, groups],
])

function isGate(path) {
  return path === '.github/workflows/ios-preview.yml' ||
    path === 'apps/ios/scripts/select-preview-ci.mjs' ||
    path === 'apps/ios/scripts/preview-tests.mjs' ||
    path === 'apps/ios/scripts/run-preview-trust-tests.mjs' ||
    path.startsWith('tests/ios-preview-') || path.startsWith('scripts/check-ios-')
}

function isSHA(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) && value !== '0'.repeat(40)
}

export function selectCI({ event, repository, ref, sha, expectedSHA }, paths) {
  if (!isSHA(sha) || !repository) throw new Error('Invalid event context')
  if (event === 'pull_request') {
    if (!/^refs\/pull\/[1-9]\d*\/merge$/.test(ref)) throw new Error('Expected a PR merge ref')
  } else {
    if (ref !== 'refs/heads/main') throw new Error('Expected main')
    if (event === 'schedule' || event === 'workflow_dispatch') {
      if (repository !== 'saya-ch/dsh-mobile') throw new Error('Expected upstream repository')
      if (event === 'workflow_dispatch' && expectedSHA !== sha) throw new Error('Candidate SHA mismatch')
      return 'full'
    }
    if (event !== 'push') throw new Error('Unsupported event')
  }

  if (paths === null) return 'full'
  const selected = new Set()
  let focused = false
  for (const path of paths) {
    const gate = isGate(path)
    if (gate && event === 'push') return 'full'
    const additions = gate ? groups : reviewed.get(path) ?? (path.startsWith('src/mobile-push/') ? ['push'] : undefined)
    if (!additions) {
      if (path.startsWith('apps/ios/') || path === 'apps/ios') return 'full'
      continue
    }
    focused = true
    for (const group of additions) selected.add(group)
  }
  return focused ? ['focused', ...groups.filter(group => selected.has(group))].join('+') : 'skip'
}

function git(...args) {
  const bytes = execFileSync('git', ['--no-replace-objects', ...args], {
    maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  })
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
}

function diffPaths(before, after) {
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
  if (git('rev-parse', 'HEAD').trim() !== context.sha) throw new Error('Checkout SHA mismatch')
  const payload = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Malformed event')
  const selection = selectCI(context, changedPaths(context, payload))
  appendFileSync(env.GITHUB_OUTPUT, `selection=${selection}\n`)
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
    console.error('iOS preview CI selection failed. Check the event, candidate and checkout.')
    process.exitCode = 1
  }
}
