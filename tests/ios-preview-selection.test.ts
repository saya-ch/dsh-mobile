import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, onTestFinished } from 'vitest'

const script = new URL('../apps/ios/scripts/select-preview-ci.mjs', import.meta.url)
const sha = 'a'.repeat(40)
const pr = { event: 'pull_request', repository: 'fork/dsh-mobile', ref: 'refs/pull/42/merge', sha }
const push = { event: 'push', repository: 'saya-ch/dsh-mobile', ref: 'refs/heads/main', sha }
const dispatch = { ...push, event: 'workflow_dispatch', expectedSHA: sha }
const nightly = { ...push, event: 'schedule' }
const { selectCI } = await import(script.href) as {
  selectCI: (context: typeof pr & { expectedSHA?: string }, paths: string[] | null) => string
}

const app = 'apps/ios/DSHMobilePreview'
const project = `${app}.xcodeproj`
const allGroups = 'focused+enrollment+files+navigation+push'

describe('preview CI selection', () => {
  it('omits macOS only for proven unrelated changes', () => {
    expect(selectCI(pr, ['docs/a.md'])).toBe('skip')
    expect(selectCI(push, ['src/client.test.ts', 'apps/ios-other/File.swift', 'tests/ios.test.ts'])).toBe('skip')
    expect(selectCI(pr, ['src/mobile-push.ts', 'src/mobile-push-other/settings.ts'])).toBe('skip')
    expect(selectCI(pr, [])).toBe('skip')
    expect(selectCI(pr, null)).toBe('full')
    for (const path of [`${app}/New.swift`, `${app}/other/GatewayOrigin.swift`, 'apps/ios/scripts/new.mjs']) {
      expect(selectCI(pr, [`${app}/SceneDelegate.swift`, path]), path).toBe('full')
    }
  })

  it.each([
    ['focused', ['apps/ios/.gitignore', `${app}/InfoPlist.xcstrings`, `${app}/Localizable.xcstrings`,
      `${app}/DSHMobilePreview-Info.plist`, `${app}/Assets.xcassets/Contents.json`,
      `${app}/Assets.xcassets/AccentColor.colorset/Contents.json`, `${app}/Assets.xcassets/AppIcon.appiconset/Contents.json`,
      `${app}/Assets.xcassets/AppIcon.appiconset/AppIcon.png`]],
    ['focused+navigation', ['src/gateway.ts', 'src/auth-pages.ts', 'src/browser-pairing-code.ts',
      'src/client.ts', 'src/client-messages.ts', `${app}/GatewayOrigin.swift`,
      `${app}/GatewayRecovery.swift`, `${app}/GatewayNavigationPolicy.swift`, `${app}/GatewayWebNavigation.swift`,
      `${app}Tests/GatewayOriginTests.swift`, `${app}Tests/GatewayWebNavigationTests.swift`,
      `${app}Tests/GatewayRecoveryTests.swift`]],
    ['focused+enrollment+push', [`${app}/GatewayEnrollmentStore.swift`]],
    ['focused+files', [`${app}/FilePanelPresenter.swift`, `${app}/GatewayFilePanel.swift`,
      `${app}Tests/GatewayFilePanelTests.swift`]],
    ['focused+navigation+push', ['src/plugin.ts']],
    ['focused+push', [`${app}/DSHMobilePreview.entitlements`, `${app}/GatewayNotificationRouter.swift`,
      `${app}/GatewayPushBridge.swift`, `${app}Tests/GatewayNotificationRouterTests.swift`,
      `${app}Tests/GatewayPushBridgeTests.swift`, `${app}Tests/LaunchTraceTests.swift`]],
    [allGroups, [`${app}/GatewayViewController.swift`, `${app}/SceneDelegate.swift`, `${app}/AppDelegate.swift`,
      `${app}Tests/Fixtures/LoopbackHTTPSFixture.swift`, `${app}Tests/PreviewConfigurationTests.swift`,
      `${app}Tests/GatewayEnrollmentTests.swift`,
      `${project}/project.pbxproj`, `${project}/project.xcworkspace/contents.xcworkspacedata`,
      `${project}/xcshareddata/xcschemes/DSHMobilePreview.xcscheme`]],
  ] as const)('maps each reviewed path to %s', (selection, paths) => {
    for (const path of paths) {
      expect(selectCI(pr, [path]), path).toBe(selection)
      expect(selectCI(push, [path]), path).toBe(selection)
    }
  })

  it.each(['src/mobile-push/apns-delivery.ts', 'src/mobile-push/nested/new.ts'])(
    'adds push for %s without another trigger', path => {
      expect(selectCI(pr, [path])).toBe('focused+push')
      expect(selectCI(push, [path])).toBe('focused+push')
    },
  )

  it('unions groups once in canonical order regardless of diff order', () => {
    const paths = ['src/mobile-push/settings.ts', 'src/gateway.ts', 'apps/ios/.gitignore',
      `${app}/GatewayEnrollmentStore.swift`, 'src/client.ts']
    expect(selectCI(pr, paths)).toBe('focused+enrollment+navigation+push')
    expect(selectCI(pr, [...paths, `${app}/FilePanelPresenter.swift`])).toBe(allGroups)
  })

  it.each([
    '.github/workflows/ios-preview.yml', 'apps/ios/scripts/run-preview-trust-tests.mjs',
    'apps/ios/scripts/select-preview-ci.mjs', 'apps/ios/scripts/preview-tests.mjs',
    'tests/ios-preview-workflow.test.ts', 'tests/ios-preview-selection.test.ts', 'scripts/check-ios-new.mjs',
    'scripts/check-ios-notification-delegate.mjs', 'scripts/check-ios-preview-entitlements.mjs',
    'tests/ios-preview-entitlements.test.ts',
  ])('runs all focused groups on a PR and full on main for %s', path => {
    expect(selectCI(pr, [path])).toBe(allGroups)
    expect(selectCI(push, [path])).toBe('full')
  })

  it('cannot downgrade nightly or candidate runs or accept another repository or ref', () => {
    for (const context of [nightly, dispatch]) {
      expect(selectCI(context, [])).toBe('full')
      expect(selectCI(context, ['src/client.ts'])).toBe('full')
      expect(() => selectCI({ ...context, repository: pr.repository }, [])).toThrow()
      expect(() => selectCI({ ...context, ref: 'refs/heads/other' }, [])).toThrow()
    }
    for (const expectedSHA of ['', 'b'.repeat(40), sha.toUpperCase(), `${sha}\nselection=skip`]) {
      expect(() => selectCI({ ...dispatch, expectedSHA }, [])).toThrow()
    }
    for (const invalid of ['bad', sha.toUpperCase(), '0'.repeat(40)]) {
      expect(() => selectCI({ ...dispatch, sha: invalid, expectedSHA: invalid }, [])).toThrow()
    }
    expect(() => selectCI({ ...pr, ref: 'refs/heads/main' }, [])).toThrow()
    expect(() => selectCI({ ...pr, event: 'pull_request_target' }, [])).toThrow()
    expect(() => selectCI({ ...push, ref: 'refs/tags/main' }, [])).toThrow()
  })
})

// Create exact Git trees without writing unportable or invalid UTF-8 filenames to disk.
function history() {
  const cwd = mkdtempSync(join(tmpdir(), 'ios-preview-selection-'))
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' }
  const git = (args: string[], input?: string | Buffer) => execFileSync('git', args, {
    cwd, env, input, encoding: 'utf8',
  }).trim()
  git(['init', '-q', '--object-format=sha1', '-b', 'main'])
  const blob = git(['hash-object', '-w', '--stdin'], 'fixture')
  const commit = (paths: string[], ...parents: string[]) => {
    git(['read-tree', '--empty'])
    git(['update-index', '-z', '--index-info'], paths.map(path => `100644 ${blob}\t${path}\0`).join(''))
    return commitTree(git(['write-tree']), ...parents)
  }
  const commitTree = (tree: string, ...parents: string[]) => git([
    '-c', 'user.name=CI', '-c', 'user.email=ci@example.invalid', 'commit-tree', tree,
    ...parents.flatMap(parent => ['-p', parent]), '-m', 'fixture',
  ])
  const run = (context: typeof pr, payload: object | string, expectedSHA = '', entry = fileURLToPath(script)) => {
    const event = join(cwd, 'event.json')
    const output = join(cwd, 'output')
    writeFileSync(event, typeof payload === 'string' ? payload : JSON.stringify(payload))
    writeFileSync(output, '')
    const result = spawnSync(process.execPath, [entry], {
      cwd, encoding: 'utf8', env: {
        ...env, GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: output, GITHUB_REPOSITORY: context.repository,
        GITHUB_EVENT_NAME: context.event, GITHUB_REF: context.ref, GITHUB_SHA: context.sha, EXPECTED_SHA: expectedSHA,
      },
    })
    expect(result.error).toBeUndefined()
    return { status: result.status, output: readFileSync(output, 'utf8') }
  }
  function select(context: typeof pr, payload: object, expectedSHA = '') {
    git(['update-ref', 'HEAD', context.sha])
    const result = run(context, payload, expectedSHA)
    expect(result.status).toBe(0)
    return result.output
  }
  return { commit, commitTree, git, cwd, run, select, blob }
}

const pull = (base: string, head: string) => ({ pull_request: { base: { sha: base }, head: { sha: head } } })

describe('GitHub event to job output', () => {
  it('runs the dispatch gate through a symlinked scripts directory', () => {
    const { commit, git, cwd, run } = history()
    const head = commit([])
    git(['update-ref', 'HEAD', head])
    const alias = join(cwd, 'scripts')
    const target = fileURLToPath(script)
    symlinkSync(dirname(target), alias, 'junction')
    const entry = join(alias, basename(target))
    const context = { ...dispatch, sha: head }
    expect(run(context, {}, head, entry)).toEqual({ status: 0, output: 'selection=full\n' })
    expect(run(context, {}, 'wrong', entry)).toEqual({ status: 1, output: '' })
  })

  it('uses the PR merge base, includes earlier commits beyond 300 files and preserves both sides of renames', () => {
    const { commit, select } = history()
    const files = [`${app}/GatewayFilePanel.swift`]
    const common = commit(files)
    const base = commit([...files, `${app}/Unknown.swift`], common)
    const rename = commit(['docs/moved'], common)
    const docs = Array.from({ length: 305 }, (_, i) => `a/${i}.md`)
    const head = commit([...docs, 'docs/moved', 'src/client.ts'], rename)
    const merge = commit([...docs, 'docs/moved', 'src/client.ts', `${app}/Unknown.swift`], base, head)
    expect(select({ ...pr, sha: merge }, pull(base, head))).toBe('selection=focused+files+navigation\n')
    // A stale event base must not turn the base-only Unknown.swift into a PR change.
    expect(select({ ...pr, sha: merge }, pull(common, head))).toBe('selection=focused+files+navigation\n')
    expect(select({ ...pr, sha: merge }, pull(base, rename))).toBe('selection=full\n')
  })

  it.each([
    ['src/Origin.swift', 'focused+navigation'],
    [`${app}/GatewayFilePanel.swift`, 'focused+files+navigation'],
  ])('includes both the PR edit to %s and its new path after an upstream rename', (original, expected) => {
    const { commit, commitTree, git, select } = history()
    const common = commit([original])
    const base = commit([`${app}/GatewayOrigin.swift`], common)
    git(['read-tree', common])
    const edited = git(['hash-object', '-w', '--stdin'], 'PR edit')
    git(['update-index', '--cacheinfo', '100644', edited, original])
    const head = commitTree(git(['write-tree']), common)
    const merge = commitTree(git(['merge-tree', '--write-tree', base, head]), base, head)
    expect(select({ ...pr, sha: merge }, pull(base, head))).toBe(`selection=${expected}\n`)
    expect(select({ ...pr, sha: merge }, pull(common, head))).toBe(`selection=${expected}\n`)
  })

  // Keep real Git and CLI coverage without batching ten processes and their Git children in one test.
  function advancedMain() {
    const { commit, commitTree, git, select, run } = history()
    // Only ancestry matters on main; reuse its tree rather than rebuilding the index at each commit.
    const empty = git(['mktree'], '')
    const older = commitTree(empty)
    const common = commitTree(empty, older)
    const intermediate = commitTree(empty, common)
    const base = commitTree(empty, intermediate)
    const head = commit(['src/client.ts'], common)
    const merge = commitTree(git(['rev-parse', `${head}^{tree}`]), base, head)
    return { commit, select, run, older, common, intermediate, base, head, context: { ...pr, sha: merge } }
  }

  it('accepts the unique common base only on the exact checked-out merge with the correct head', () => {
    const { select, run, context, common, head, intermediate } = advancedMain()
    expect(select(context, pull(common, head))).toBe('selection=focused+navigation\n')
    expect(run({ ...pr, sha: head }, pull(common, head))).toEqual({ status: 1, output: '' })
    expect(select(context, pull(common, intermediate))).toBe('selection=full\n')
  })

  it('rejects ancestors on either side of the unique merge base as the advertised base', () => {
    const { select, context, head, older, intermediate } = advancedMain()
    for (const invalid of [older, intermediate]) expect(select(context, pull(invalid, head))).toBe('selection=full\n')
  })

  it('rejects unrelated, head and missing commits as the advertised base', () => {
    const { commit, select, context, head } = advancedMain()
    for (const invalid of [commit(['unrelated']), head, sha]) expect(select(context, pull(invalid, head))).toBe('selection=full\n')
  })

  it('requires exactly two parents on the checked-out PR merge', () => {
    const { commit, select, head, common, base, older } = advancedMain()
    expect(select({ ...pr, sha: head }, pull(common, head))).toBe('selection=full\n')
    const octopus = commit([], base, head, older)
    expect(select({ ...pr, sha: octopus }, pull(base, head))).toBe('selection=full\n')
  })

  it.each(['first', 'second'])('escalates a missing or non-commit %s parent even when the advertised base is readable', position => {
    const { commit, git, blob, cwd, run } = history()
    const base = commit([])
    const head = commit(['docs/info'], base)
    const tree = git(['rev-parse', `${head}^{tree}`])
    const identity = 'CI <ci@example.invalid> 1700000000 +0000'
    const parents = position === 'first' ? [[sha, head], [blob, head]] as const : [[base, sha], [base, tree]] as const
    for (const [first, second] of parents) {
      const merge = git(['hash-object', '-w', '-t', 'commit', '--stdin'],
        `tree ${tree}\nparent ${first}\nparent ${second}\nauthor ${identity}\ncommitter ${identity}\n\nfixture\n`)
      // Simulate a corrupt checkout: update-ref can reject bad parents before the CLI sees them.
      writeFileSync(join(cwd, '.git', 'HEAD'), `${merge}\n`)
      expect(run({ ...pr, sha: merge }, pull(base, second))).toEqual({ status: 0, output: 'selection=full\n' })
    }
  })

  it('diffs the entire push, including deletes, and compares both readable tips after a force push', () => {
    const { commit, select } = history()
    const before = commit([`${app}/GatewayEnrollmentStore.swift`])
    const first = commit([], before)
    const after = commit(['docs/new'], first)
    expect(select({ ...push, sha: after }, { before, after })).toBe('selection=focused+enrollment+push\n')
    const old = commit([`${app}/GatewayRecovery.swift`], first)
    expect(select({ ...push, sha: after }, { before: old, after, forced: true })).toBe('selection=focused+navigation\n')
  })

  it('never splits newline paths, injects job outputs or treats undecodable names as unrelated', () => {
    const { commit, commitTree, git, blob, select } = history()
    const before = commit([])
    const sub = git(['mktree', '-z'], `100644 blob ${blob}\tclient.ts\0`)
    for (const [suffix, expected] of [[Buffer.from('\nselection=full\nsrc'), 'skip'], [Buffer.of(255), 'full']] as const) {
      const tree = git(['mktree', '-z'], Buffer.concat([
        Buffer.from(`040000 tree ${sub}\tdocs`), suffix, Buffer.of(0),
      ]))
      const after = commitTree(tree, before)
      expect(select({ ...push, sha: after }, { before, after })).toBe(`selection=${expected}\n`)
    }
  })

  it('never classifies a truncated Git response as unrelated', () => {
    const { commit, select } = history()
    const before = commit([])
    const large = Array.from({ length: 5000 }, (_, i) => `docs/${i}-${'x'.repeat(210)}`)
    const after = commit(large, before)
    expect(select({ ...push, sha: after }, { before, after })).toBe('selection=full\n')
    const small = commit(['docs/new'], before)
    const largeMerge = commit(large, before, small)
    const smallMerge = commit([], before, after)
    expect(select({ ...pr, sha: largeMerge }, pull(before, small))).toBe('selection=full\n')
    expect(select({ ...pr, sha: smallMerge }, pull(before, after))).toBe('selection=full\n')
  })

  it('escalates ambiguous merge bases even with a plausible advertised ancestor', () => {
    const { commit, select } = history()
    const root = commit([])
    const left = commit(['a'], root)
    const right = commit(['b'], root)
    const base = commit(['a', 'b'], left, right)
    const head = commit(['a', 'b'], right, left)
    const merge = commit(['a', 'b'], base, head)
    expect(select({ ...pr, sha: merge }, pull(base, head))).toBe('selection=full\n')
    expect(select({ ...pr, sha: merge }, pull(left, head))).toBe('selection=full\n')
    expect(select({ ...pr, sha: merge }, pull(sha, head))).toBe('selection=full\n')
  })

  it('escalates missing, non-commit or shallow push history instead of trusting a partial diff', () => {
    const { commit, git, cwd, select } = history()
    const root = commit([])
    const base = commit(['docs/base'], root)
    const head = commit(['docs/head'], root)
    for (const before of ['0'.repeat(40), sha, 'HEAD~1', '--help', git(['rev-parse', `${root}^{tree}`])]) {
      expect(select({ ...push, sha: head }, { before, after: head })).toBe('selection=full\n')
    }
    expect(select({ ...push, sha: head }, { before: root, after: base })).toBe('selection=full\n')
    writeFileSync(join(cwd, '.git', 'shallow'), `${root}\n`)
    expect(select({ ...push, sha: head }, { before: root, after: head })).toBe('selection=full\n')
  })

  it('rejects a wrong checkout, malformed event or dispatch injection before emitting any selection', () => {
    const { commit, run, select } = history()
    const head = commit([])
    const context = { ...dispatch, sha: head }
    expect(select(context, {}, head)).toBe('selection=full\n')
    expect(select({ ...nightly, sha: head }, {})).toBe('selection=full\n')
    const rejected = { status: 1, output: '' }
    expect(run(dispatch, {}, sha)).toEqual(rejected)
    expect(run(context, '{', head)).toEqual(rejected)
    expect(run(context, {}, `${head}\nselection=skip`)).toEqual(rejected)
    expect(run({ ...context, repository: pr.repository }, {}, head)).toEqual(rejected)
  })
})
