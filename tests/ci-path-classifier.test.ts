import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, onTestFinished } from 'vitest'

const script = new URL('../scripts/ci-path-classifier.mjs', import.meta.url)
const { classify } = await import(script.href) as {
  classify: (context: typeof pr & { expectedSHA?: string }, paths: readonly string[] | null) => Readonly<Record<string, string>>
}

const sha = 'a'.repeat(40)
const pr = { event: 'pull_request', repository: 'fork/dsh-mobile', ref: 'refs/pull/42/merge', sha }
const push = { event: 'push', repository: 'saya-ch/dsh-mobile', ref: 'refs/heads/main', sha }

const CLIENT_MATRIX = 'needs-client-matrix'
const PUSH_LANES = 'needs-push'
const WINDOWS_CLIENT = 'needs-windows-client'
const FUNNEL_HOST = 'needs-funnel-host'
const IROH_HOST = 'needs-iroh'
const ANDROID_IROH_NATIVE = 'needs-android-iroh-native'
const IOS_PREVIEW = 'needs-ios-preview'
const GATEWAY = 'needs-gateway'
const ANDROID = 'needs-android'

const OPTIONAL = [CLIENT_MATRIX, PUSH_LANES, WINDOWS_CLIENT, FUNNEL_HOST, IROH_HOST, ANDROID_IROH_NATIVE, IOS_PREVIEW]
const REQUIRED = [GATEWAY, ANDROID]

/** The optional jobs the classifier keeps for a change set. @param {readonly string[] | null} paths Changed paths. */
function selected(paths: readonly string[] | null): string[] {
  return OPTIONAL.filter(job => classify(pr, paths)[job] === 'true')
}

/** The optional jobs the classifier keeps for a change set on main. @param {readonly string[] | null} paths Changed paths. */
function selectedOnMain(paths: readonly string[] | null): string[] {
  return OPTIONAL.filter(job => classify(push, paths)[job] === 'true')
}

describe('path classification', () => {
  it('keeps every optional job for a documentation only change', () => {
    expect(selected(['docs/README.md'])).toEqual([])
    expect(selected(['README.md'])).toEqual([])
    expect(selected(['CHANGELOG.md', '.agent/skills/dsh-mobile-maintenance/SKILL.md'])).toEqual([])
    expect(selected(['.agents/skills/dsh-mobile-maintenance/SKILL.md'])).toEqual([])
    expect(selected(['LICENSE'])).toEqual([])
    expect(selectedOnMain(['docs/README.md'])).toEqual([])
  })

  it('keeps the browser boot matrix for the guides a lane smoke executes', () => {
    // The cpolar configuration smoke reads the shipped guide out of the packed
    // plugin and executes its YAML, and the layout ownership smoke applies the
    // CSS example of the shipped baseline guide. A change to either guide
    // changes what that smoke checks, so the lane that runs it has to run.
    expect(selected(['docs/CPOLAR_SUBDOMAIN.md'])).toEqual([CLIENT_MATRIX])
    expect(selected(['docs/CPOLAR_SUBDOMAIN.en.md'])).toEqual([CLIENT_MATRIX])
    expect(selected(['docs/MOBILE_PLUGIN_BASELINE.en.md'])).toEqual([CLIENT_MATRIX])
    // The rule names the guides, not the directory: the other documents are
    // documentation and no lane reads them.
    expect(selected(['docs/MOBILE_PLUGIN_BASELINE.md'])).toEqual([])
    expect(selected(['docs/README.md'])).toEqual([])
  })

  it('keeps the browser boot matrix and the push lanes for plugin sources', () => {
    expect(selected(['src/client.ts'])).toEqual([CLIENT_MATRIX, PUSH_LANES])
    expect(selected(['src/mobile-push/apns-delivery.ts'])).toEqual([CLIENT_MATRIX, PUSH_LANES])
    expect(selected(['scripts/smoke-mobile-push.mjs'])).toEqual([CLIENT_MATRIX, PUSH_LANES])
  })

  it('keeps the Windows client lane for the client product only', () => {
    expect(selected(['apps/windows/DshMobile.Win/DshMobile.Win.csproj'])).toEqual([WINDOWS_CLIENT])
    expect(selected(['scripts/check-windows-sidecar-pin.mjs'])).toEqual([WINDOWS_CLIENT])
  })

  it('keeps every lane that reads the sidecar pin source', () => {
    // The Windows build and Gateway compare the pins. The iroh host also reads the version.
    expect(selected(['src/iroh-component.ts'])).toEqual([CLIENT_MATRIX, PUSH_LANES, WINDOWS_CLIENT, IROH_HOST])
  })

  it('keeps the iroh host lane for the sources the pinned first-use test loads', () => {
    // Only the iroh host lane sets the variable that makes the pinned
    // first-use test run; the Gateway skips it. The three direct imports and
    // the modules they load keep the lanes of the plugin sources as well.
    for (const path of ['src/iroh.ts', 'src/iroh-files.ts', 'src/private-file.ts', 'src/iroh-sidecar.ts', 'src/iroh-manifest.ts', 'src/remote.ts', 'src/storage.ts']) {
      expect(selected([path]), path).toEqual([CLIENT_MATRIX, PUSH_LANES, IROH_HOST])
    }
    // The rule names the graph exactly: the pin source keeps its own rule and
    // the other iroh sources keep the plugin lanes only.
    expect(selected(['src/iroh-component.ts'])).toContain(WINDOWS_CLIENT)
    expect(selected(['src/iroh-tls.ts'])).toEqual([CLIENT_MATRIX, PUSH_LANES])
    expect(selected(['src/iroh-tls.ts'])).not.toContain(IROH_HOST)
  })

  it('keeps the native host lanes for the scripts of package.json', () => {
    // The funnel and iroh host lanes build through the scripts of package.json,
    // and `npm run verify` does not run those native builds.
    expect(selected(['package.json'])).toEqual([CLIENT_MATRIX, PUSH_LANES, FUNNEL_HOST, IROH_HOST])
  })

  it('keeps the iroh host lane for the lock file and the vitest config', () => {
    // The iroh host lane installs the lock file on Windows and runs vitest on
    // the pinned first-use test, which `npm run verify` skips. The funnel host
    // lane runs neither, so neither file selects it.
    for (const path of ['package-lock.json', 'vitest.config.ts']) {
      expect(selected([path]), path).toEqual([CLIENT_MATRIX, PUSH_LANES, IROH_HOST])
    }
    // The other build inputs stay on the plugin lanes.
    for (const path of ['tsdown.config.ts', 'index.mjs', 'cordis.patch.yml']) {
      expect(selected([path]), path).toEqual([CLIENT_MATRIX, PUSH_LANES])
    }
  })

  it('keeps the lanes that run the packed profile contract', () => {
    // The packed profile contract runs inside the browser boot matrix and the
    // push lanes only: `npm run verify` does not contain it.
    expect(selected(['scripts/check-packed-profile.mjs'])).toEqual([CLIENT_MATRIX, PUSH_LANES])
  })

  it('keeps the browser boot matrix for the Android sources the plugin smokes read', () => {
    expect(selected(['apps/mobile/android/app/src/main/java/io/github/sayach/dshmobile/WebViewCompatibilityShim.kt']))
      .toEqual([CLIENT_MATRIX, ANDROID_IROH_NATIVE])
    expect(selected(['apps/mobile/android/app/src/main/java/io/github/sayach/dshmobile/WebViewDocumentState.kt']))
      .toEqual([CLIENT_MATRIX, ANDROID_IROH_NATIVE])
  })

  it('tells the shipped funnel binaries from the iroh host output', () => {
    expect(selected(['bin/dsh-mobile-funnel-linux-x64'])).toEqual([FUNNEL_HOST])
    expect(selected(['bin/dsh-mobile-iroh-host-linux-x64'])).toEqual([IROH_HOST])
  })

  it('keeps the Android native lane for the App only', () => {
    expect(selected(['apps/mobile/android/app/build.gradle.kts'])).toEqual([ANDROID_IROH_NATIVE])
    expect(selected(['scripts/build-android-transport.mjs'])).toEqual([ANDROID_IROH_NATIVE])
  })

  it('keeps the funnel and iroh lanes for their own native hosts', () => {
    expect(selected(['native/funnel-host/main.go'])).toEqual([FUNNEL_HOST])
    expect(selected(['native/iroh-host/src/lib.rs'])).toEqual([IROH_HOST, ANDROID_IROH_NATIVE])
    expect(selected(['native/iroh-core/src/lib.rs'])).toEqual([IROH_HOST, ANDROID_IROH_NATIVE])
    expect(selected(['packages/funnel-linux-x64/dsh-mobile-funnel-linux-x64'])).toEqual([FUNNEL_HOST])
    expect(selected(['bin/dsh-mobile-iroh-host-linux-x64'])).toEqual([IROH_HOST])
  })

  it('keeps the browser boot matrix and the push lanes for a companion package', () => {
    // The companion packages travel in the packed tarball, and the push lanes
    // install that tarball.
    expect(selected(['packages/mobile-graph-follower/src/client.ts'])).toEqual([CLIENT_MATRIX, PUSH_LANES])
    expect(selected(['packages/question-fixes/package.json'])).toEqual([CLIENT_MATRIX, PUSH_LANES])
    expect(selected(['packages/mobile-skill/SKILL.md'])).toEqual([CLIENT_MATRIX, PUSH_LANES])
  })

  it('records the iOS preview relation without touching the plugin lanes', () => {
    expect(selected(['apps/ios/DSHMobilePreview/AppDelegate.swift'])).toEqual([IOS_PREVIEW])
    expect(selected(['apps/ios/README.md'])).toEqual([IOS_PREVIEW])
  })

  it('keeps every optional job for a path outside the table', () => {
    expect(selected(['.coderabbit.yaml'])).toEqual(OPTIONAL)
    for (const path of ['foo/docs/data.json', 'foo/tests/a.ts', 'foo/scripts/check-x.mjs', 'foo/guide.md', '.gitattributes']) {
      expect(selected([path]), path).toEqual(OPTIONAL)
    }
    expect(selected(['unknown/new-thing.txt'])).toEqual(OPTIONAL)
    // One unknown path is enough to make the whole change set uncertain.
    expect(selected(['docs/README.md', '.coderabbit.yaml'])).toEqual(OPTIONAL)
  })

  it('keeps every optional job when the change set cannot be established', () => {
    expect(selected(null)).toEqual(OPTIONAL)
    expect(selectedOnMain(null)).toEqual(OPTIONAL)
  })

  it('never holds back a required check', () => {
    const changeSets: (readonly string[] | null)[] = [
      null, [], ['docs/README.md'], ['src/client.ts'], ['apps/ios/AppDelegate.swift'],
      ['.coderabbit.yaml'], ['apps/windows/DshMobile.Win/Program.cs'], ['apps/mobile/android/app/build.gradle.kts'],
    ]
    for (const context of [pr, push]) {
      for (const paths of changeSets) {
        const outputs = classify(context, paths)
        for (const required of REQUIRED) expect(outputs[required], `${context.event} ${String(paths)}`).toBe('true')
      }
    }
  })

  it('rejects an event context it cannot establish', () => {
    expect(() => classify({ ...pr, ref: 'refs/heads/main' }, [])).toThrow()
    expect(() => classify({ ...pr, event: 'pull_request_target' }, [])).toThrow()
    expect(() => classify({ ...pr, sha: 'not-a-sha' }, [])).toThrow()
    expect(() => classify({ ...push, ref: 'refs/tags/main' }, [])).toThrow()
  })

  it('cannot downgrade a scheduled or dispatched run of the upstream repository', () => {
    const nightly = { ...push, event: 'schedule' }
    const dispatch = { ...push, event: 'workflow_dispatch', expectedSHA: sha }
    expect(selectedOnMain([])).toEqual([])
    expect(classify(nightly, [])).toEqual(classify(nightly, null))
    expect(classify(dispatch, [])).toEqual(classify(dispatch, null))
    expect(() => classify({ ...dispatch, expectedSHA: 'b'.repeat(40) }, [])).toThrow()
    expect(() => classify({ ...dispatch, repository: 'fork/dsh-mobile' }, [])).toThrow()
  })
})

describe('renames', () => {
  it('classifies both sides of a moved file', () => {
    expect(selected(['src/client.ts', 'src/client-renamed.ts'])).toEqual([CLIENT_MATRIX, PUSH_LANES])
    expect(selected(['docs/old.md', 'src/new-client.ts'])).toEqual([CLIENT_MATRIX, PUSH_LANES])
    // A rename out of a reviewed area keeps the heavy lanes.
    expect(selected(['src/client.ts', 'docs/client.md'])).toEqual([CLIENT_MATRIX, PUSH_LANES])
  })
})

// Create exact Git trees without writing unportable or invalid UTF-8 filenames to disk.
function history() {
  const cwd = mkdtempSync(join(tmpdir(), 'ci-path-classifier-'))
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' }
  const git = (args: string[], input?: string | Buffer) => execFileSync('git', args, {
    cwd, env, input, encoding: 'utf8',
  }).trim()
  git(['init', '-q', '--object-format=sha1', '-b', 'main'])
  const blob = git(['hash-object', '-w', '--stdin'], 'fixture')
  const commitTree = (tree: string, ...parents: string[]) => git([
    '-c', 'user.name=CI', '-c', 'user.email=ci@example.invalid', 'commit-tree', tree,
    ...parents.flatMap(parent => ['-p', parent]), '-m', 'fixture',
  ])
  const commit = (paths: string[], ...parents: string[]) => {
    git(['read-tree', '--empty'])
    git(['update-index', '-z', '--index-info'], paths.map(path => `100644 ${blob}\t${path}\0`).join(''))
    return commitTree(git(['write-tree']), ...parents)
  }
  const run = (context: typeof pr, payload: object | string) => {
    const event = join(cwd, 'event.json')
    const output = join(cwd, 'output')
    writeFileSync(event, typeof payload === 'string' ? payload : JSON.stringify(payload))
    writeFileSync(output, '')
    const result = spawnSync(process.execPath, [fileURLToPath(script)], {
      cwd, encoding: 'utf8', env: {
        ...env, GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: output, GITHUB_REPOSITORY: context.repository,
        GITHUB_EVENT_NAME: context.event, GITHUB_REF: context.ref, GITHUB_SHA: context.sha,
      },
    })
    expect(result.error).toBeUndefined()
    return { status: result.status, output: readFileSync(output, 'utf8') }
  }
  function select(context: typeof pr, payload: object) {
    git(['update-ref', 'HEAD', context.sha])
    const result = run(context, payload)
    expect(result.status).toBe(0)
    return result.output
  }
  return { commit, commitTree, git, cwd, run, select, blob }
}

const pull = (base: string, head: string) => ({ pull_request: { base: { sha: base }, head: { sha: head } } })

describe('GitHub event to job output', () => {
  it('reads the PR merge base and keeps both sides of an upstream rename', () => {
    const { commit, commitTree, git, select } = history()
    const common = commit(['docs/base.md'])
    const base = commit(['docs/base.md', 'docs/other.md'], common)
    // The pull request adds a plugin source file to the common ancestor.
    const head = commit(['docs/base.md', 'docs/other.md', 'src/client.ts'], common)
    const merge = commitTree(git(['merge-tree', '--write-tree', base, head]), base, head)
    const output = select({ ...pr, sha: merge }, pull(base, head))
    expect(output).toContain('needs-client-matrix=true')
    expect(output).toContain('needs-push=true')
    expect(output).toContain('needs-gateway=true')
  })

  it('falls back to every job when the checkout is shallow', () => {
    const { commit, git, cwd, select } = history()
    const base = commit(['docs/base.md'])
    const head = commit(['docs/head.md'], base)
    writeFileSync(join(cwd, '.git', 'shallow'), `${base}\n`)
    const output = select({ ...push, sha: head }, { before: base, after: head })
    for (const job of OPTIONAL) expect(output, job).toContain(`${job}=true`)
    expect(git(['rev-parse', '--is-shallow-repository'])).toBe('true')
  })

  it('falls back to every job on an ambiguous merge base', () => {
    const { commit, commitTree, git, select } = history()
    const root = commit([])
    const left = commit(['a'], root)
    const right = commit(['b'], root)
    const base = commit(['a', 'b'], left, right)
    const head = commit(['a', 'b'], right, left)
    const merge = commitTree(git(['merge-tree', '--write-tree', base, head]), base, head)
    const output = select({ ...pr, sha: merge }, pull(base, head))
    for (const job of OPTIONAL) expect(output, job).toContain(`${job}=true`)
  })

  it('falls back to every job on a truncated Git response', () => {
    const { commit, select } = history()
    const before = commit([])
    const large = Array.from({ length: 5000 }, (_, i) => `docs/${i}-${'x'.repeat(210)}`)
    const after = commit(large, before)
    const output = select({ ...push, sha: after }, { before, after })
    for (const job of OPTIONAL) expect(output, job).toContain(`${job}=true`)
  })

  it('diffs the whole push, including deletes', () => {
    const { commit, select } = history()
    const before = commit(['src/client.ts'])
    const after = commit([], before)
    const output = select({ ...push, sha: after }, { before, after })
    expect(output).toContain('needs-client-matrix=true')
    expect(output).toContain('needs-push=true')
    expect(output).toContain('needs-gateway=true')
  })

  it('never holds back a required check when the event cannot be read', () => {
    const { commit, run, git } = history()
    const head = commit([])
    git(['update-ref', 'HEAD', head])
    const result = run({ ...pr, sha: head }, '{')
    expect(result.status).toBe(0)
    for (const required of REQUIRED) expect(result.output, required).toContain(`${required}=true`)
  })
})
