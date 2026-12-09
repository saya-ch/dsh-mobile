/**
 * Keep the hand-maintained direct-dependency credit list honest.
 *
 * `THIRD_PARTY_NOTICES.md` is edited by hand, so a dependency added, removed,
 * re-ranged or re-pinned in a manifest can silently drift out of the published
 * notices. This check fails closed when a declared direct dependency is not
 * credited, when its declared range or pinned version is not stated in its own
 * credit clause, or when a notices file is no longer part of the npm package.
 *
 * Three manifests are read because the three products pin independently: the
 * plugin's `package.json` (npm ranges), the Android App's Gradle build (Maven
 * coordinates) and the Windows client's project file (NuGet packages). The
 * Android and Windows pins went unguarded until `sentry-android-core` moved to
 * 8.67.0 while the notices still described 8.66.0.
 *
 * Only dependencies that ship inside the distributed product must be credited,
 * and that is decided by the declaration itself, never by a name allowlist:
 * - Gradle: `implementation`, `api` and `runtimeOnly` are on every build's
 *   runtime classpath, so each one is packaged. `testImplementation`,
 *   `androidTestImplementation`, `debugImplementation`, `compileOnly`,
 *   `annotationProcessor`, `kapt` and `ksp` never reach a published APK, so
 *   they are skipped.
 * - MSBuild: every `PackageReference` in the client project is copied into the
 *   portable package, so all of them are checked. Its version may be the
 *   `Version` or `VersionOverride` attribute or a `<Version>` child element.
 * A version the build resolves itself cannot be compared statically, and the
 * two formats are told apart because their dynamic markers differ. Gradle
 * resolves `${...}` interpolation, `1.+` and `[1.0,2.0)`; NuGet resolves
 * `$(...)` properties and `1.0.*`. A `+` is Gradle's dynamic marker but a
 * SemVer 2 exact version's build metadata for NuGet, so treating it as dynamic
 * there would silently stop checking that package. Those versions stay pinned by
 * the check that owns them — `org.rustls:rustls-platform-verifier` comes from
 * the Android shim entry in `native/Cargo.lock`.
 * A shipped declaration whose version this check cannot read — Gradle named
 * arguments, a version catalog alias, a project or platform coordinate, a NuGet
 * reference without a version — is reported rather than skipped, so a new form
 * is seen and decided on instead of quietly escaping the check.
 *
 * A shipped dependency is credited when one paragraph names it and states its
 * pinned version in the code span that follows that name, which is how the
 * notices are written: `[ZXing Core](url) `3.5.4``, and `[Sentry Android](url)
 * `sentry-android-core` `8.67.0`` where the artifact repeats the name. The name
 * may be the full coordinate, the artifact, the group as a phrase
 * (`androidx.core` matches `AndroidX Core`), or the group's last segment when it
 * is long enough to be a name, because the notices describe libraries the way
 * their upstream project does. A label is dropped when another shipped
 * dependency also answers to it, because one library's paragraph then credits
 * the other. Binding the version to the name matters as much: the Android
 * paragraph states eight libraries' versions in one block, so a bump to whatever
 * version another library already lists there would otherwise pass silently.
 * The version must be a whole inline-code token, so `8.67.0.0` cannot satisfy
 * `8.67.0` and `8.67` cannot satisfy `8.67.0`.
 *
 * Read-only: it never rewrites the notice, the manifests or the package files.
 */
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REQUIRED_PACKAGE_FILES = Object.freeze(['THIRD_PARTY_NOTICES.md', 'FUNNEL_THIRD_PARTY_LICENSES.txt'])
const ANDROID_BUILD_FILE = 'apps/mobile/android/app/build.gradle.kts'
const WINDOWS_PROJECT_FILE = 'apps/windows/DshMobile.Win/DshMobile.Win.csproj'

/** Gradle configurations whose dependencies are packaged into every published APK. */
const SHIPPED_GRADLE_CONFIGURATIONS = new Set(['implementation', 'api', 'runtimeOnly'])
/** The configuration a line invokes, so an unreadable argument list can still be reported. */
const GRADLE_CALL = /^\s*(?<configuration>[A-Za-z][\w.]*)\s*\(/u
/** `configuration("group:artifact:version")`; `//` comments are removed before matching. */
const GRADLE_DECLARATION = /^\s*(?<configuration>[A-Za-z][\w.]*)\s*\(\s*"(?<coordinate>[^"]+)"\s*\)/u
/** A self-closing package element, or one with child elements such as `<Version>`. */
const PACKAGE_REFERENCE = /<PackageReference\b(?<attributes>[^>]*?)\/>|<PackageReference\b(?<attributes>[^>]*?)>(?<body>[\s\S]*?)<\/PackageReference\s*>/gu

/** Collapse inline-code markers and whitespace so one declared range compares as a token. */
function normalize(text) {
  return text.replaceAll('`', '').replace(/\s+/gu, ' ').trim()
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/** Blank out a comment while keeping every newline, so line numbers and other text survive. */
function blankComments(source, pattern) {
  return source.replace(pattern, match => match.replace(/[^\n]/gu, ' '))
}

/** Gradle allows block comments; a commented-out dependency must not be read as declared. */
function withoutGradleComments(source) {
  return blankComments(source, /\/\*[\s\S]*?\*\//gu)
}

/** XML comments can contain a reference the project does not actually declare. */
function withoutXmlComments(source) {
  return blankComments(source, /<!--[\s\S]*?-->/gu)
}

/**
 * One blank-line separated paragraph of the notices: its raw prose and the
 * inline-code spans it contains, in document order. A credit and its version
 * must share a paragraph, and the spans are kept with their positions because
 * the version only counts in the span that follows its own name. Matching runs
 * on the raw text so a span's offset is comparable with a name occurrence's.
 */
function noticeBlocks(markdown) {
  return markdown
    .split(/\r?\n[ \t]*\r?\n/u)
    .map(raw => ({
      raw,
      spans: [...raw.matchAll(/`([^`\n]+)`/gu)].map(span => {
        const content = normalize(span[1])
        return {
          start: span.index ?? 0,
          end: (span.index ?? 0) + span[0].length,
          content,
          tokens: content.split(/[\s,;()[\]]+/u).filter(token => token !== ''),
        }
      }),
    }))
    .filter(block => normalize(block.raw) !== '')
}

/**
 * The pattern that finds one credit name. `flexible` reads dots, underscores,
 * hyphens and colons as the separator runs prose uses, so `androidx.core`
 * matches `AndroidX Core` and `sentry-android-core` matches `Sentry Android
 * core`; package names are matched literally, because a name such as
 * `@noble/hashes` is already written the way the notices spell it.
 */
function labelPattern(label, flexible) {
  const boundary = String.raw`(?<![\p{L}\p{N}_@/.-])`
  const end = String.raw`(?![\p{L}\p{N}_@/.-])`
  if (!flexible) return new RegExp(`${boundary}${escapeRegExp(label)}${end}`, 'giu')
  const parts = label.split(/[._\-:]+/u).filter(part => part !== '').map(escapeRegExp)
  if (parts.length === 0) return null
  return new RegExp(`${boundary}${parts.join('[._\\-:\\s]+')}${end}`, 'giu')
}

/** Whether one inline-code span is exactly a name of this dependency. */
function namesWholeSpan(span, labels) {
  return labels.some(label => {
    const pattern = labelPattern(label, true)
    return pattern !== null && new RegExp(`^(?:${pattern.source})$`, 'iu').test(span.content)
  })
}

/**
 * Labels that may credit one Maven dependency, after removing every label it
 * shares with a different shipped dependency.
 *
 * A label identifies a library only when it identifies exactly one of them.
 * `core` is the artifact of `com.google.zxing:core` and the last group segment
 * of `androidx.core:core-ktx`, so a notices sentence about "AndroidX Core"
 * would otherwise credit ZXing as well. Removing shared labels is judged across
 * the shipped set actually present in the build, so a label that is distinctive
 * today becomes ambiguous the moment another dependency adopts it — exactly when
 * the drift risk appears. What remains is still readable prose: the notices call
 * `androidx.core:core-ktx` "AndroidX Core" and `com.google.zxing:core` "ZXing
 * Core", matched by the group phrase and by ZXing's own last group segment.
 * Only the last group segment is a candidate, not every segment: `google` names
 * a company, not this library.
 * @param {{coordinate: string, group: string, artifact: string}} dependency One shipped dependency.
 * @param {ReadonlyArray<{coordinate: string, group: string, artifact: string}>} siblings Every shipped dependency.
 * @returns {string[]} Labels unique to this dependency.
 */
function creditLabels(dependency, siblings) {
  const labelsFor = entry => {
    const last = entry.group.split('.').at(-1)
    // A three-character segment is a vendor prefix such as `com`, not a name a
    // sentence would use for this library.
    return [...new Set([entry.coordinate, entry.artifact, entry.group,
      ...(last !== undefined && last.length >= 4 ? [last] : [])])]
  }
  const shared = new Set(siblings
    .filter(entry => entry.coordinate !== dependency.coordinate)
    .flatMap(labelsFor)
    .map(label => label.toLowerCase()))
  const own = labelsFor(dependency)
  return own.filter((label, index) => (index === 0 || !shared.has(label.toLowerCase())))
}

/**
 * Whether one paragraph credits `version` for `labels`.
 *
 * The version must be stated in the code span that follows the name, or in the
 * same span when the notices pair them (`sentry-android-core 8.67.0`). A span
 * that only repeats the dependency's own name (`Sentry Android` followed by
 * `sentry-android-core` and then its version) continues the same credit; any
 * other span belongs to a different library and ends it. Matching the span's
 * position rather than the paragraph's tokens is what stops a version that
 * another library already lists in the same paragraph from crediting this one.
 */
function creditsPinnedVersion(block, labels, version) {
  for (const label of labels) {
    const pattern = labelPattern(label, true)
    if (pattern === null) continue
    for (const occurrence of block.raw.matchAll(pattern)) {
      if (occurrence[0] === '') continue
      const start = occurrence.index ?? 0
      const end = start + occurrence[0].length
      const containing = block.spans.findIndex(span => span.start <= start && end <= span.end)
      let index = containing >= 0 ? containing : block.spans.findIndex(span => span.start >= end)
      while (index >= 0 && index < block.spans.length) {
        const span = block.spans[index]
        if (span.tokens.includes(version)) return true
        // The anchor inside the span, and a span repeating this library's own
        // name, are still this credit; anything else starts another library's.
        if (index !== containing && !namesWholeSpan(span, labels)) break
        index += 1
      }
    }
  }
  return false
}

/**
 * Gradle versions the build resolves itself: `${...}` interpolation, `1.+`
 * dynamic ranges and `[1.0,2.0)`/`(1.0,)` ranges cannot be compared statically.
 */
function isDynamicGradleVersion(version) {
  return version.includes('${') || version.includes('$(') || version.includes('+') || /^[[(]/u.test(version)
}

/**
 * NuGet versions the project file resolves itself: `$(...)` properties and
 * floating versions such as `1.0.*`. A `+` is deliberately not dynamic here —
 * `1.0.0+build.5` is a SemVer 2 exact version with build metadata, and treating
 * it as dynamic would silently stop checking that package.
 */
function isDynamicNuGetVersion(version) {
  return version.includes('$(') || version.includes('*') || /^[[(]/u.test(version)
}

/**
 * Maven coordinates the Gradle build packages into the shipped App.
 * @param {string} source Kotlin DSL build script text.
 * @returns {Array<{coordinate: string, group: string, artifact: string, version: string, dynamic: boolean}>} Runtime declarations.
 */
export function gradleDependencies(source) {
  const dependencies = []
  for (const rawLine of withoutGradleComments(source).split(/\r?\n/u)) {
    const declaration = GRADLE_DECLARATION.exec(rawLine.replace(/\/\/.*$/u, ''))
    if (declaration === null || !SHIPPED_GRADLE_CONFIGURATIONS.has(declaration.groups.configuration)) continue
    const parts = declaration.groups.coordinate.split(':')
    // `platform(...)`/`files(...)` coordinates carry no version, so there is nothing to compare.
    if (parts.length !== 3) continue
    const [group, artifact, version] = parts
    dependencies.push({
      coordinate: `${group}:${artifact}`,
      group,
      artifact,
      version,
      dynamic: isDynamicGradleVersion(version),
    })
  }
  return dependencies
}

/**
 * Shipped Gradle declarations whose version cannot be read from the line: named
 * arguments, version catalogs (`libs.foo.bar`), project or platform coordinates
 * and multi-line argument lists. Reporting them is the point — a form this check
 * cannot read must be seen and decided on, never passed over in silence.
 * @param {string} source Kotlin DSL build script text.
 * @returns {string[]} The trimmed source lines that could not be parsed.
 */
export function unreadableGradleDeclarations(source) {
  const unreadable = []
  for (const rawLine of withoutGradleComments(source).split(/\r?\n/u)) {
    const code = rawLine.replace(/\/\/.*$/u, '')
    const call = GRADLE_CALL.exec(code)
    if (call === null || !SHIPPED_GRADLE_CONFIGURATIONS.has(call.groups.configuration)) continue
    const declaration = GRADLE_DECLARATION.exec(code)
    if (declaration === null || declaration.groups.coordinate.split(':').length !== 3) unreadable.push(rawLine.trim())
  }
  return unreadable
}

/** The version a package element states, from its attributes or its `<Version>` child. */
function packageVersion(attributes, body = '') {
  return /\bVersion\s*=\s*"([^"]+)"/u.exec(attributes)?.[1]
    ?? /\bVersionOverride\s*=\s*"([^"]+)"/u.exec(attributes)?.[1]
    ?? /<Version>\s*([^<]+?)\s*<\/Version>/u.exec(body)?.[1]
}

/**
 * NuGet packages the Windows client project copies into the portable package.
 * @param {string} source Project file text.
 * @returns {Array<{name: string, version: string, dynamic: boolean}>} Package references.
 */
export function packageReferences(source) {
  const references = []
  for (const element of withoutXmlComments(source).matchAll(PACKAGE_REFERENCE)) {
    const include = /\bInclude\s*=\s*"([^"]+)"/u.exec(element.groups.attributes ?? '')?.[1]
    const version = packageVersion(element.groups.attributes ?? '', element.groups.body ?? '')
    if (include === undefined || version === undefined) continue
    references.push({ name: include, version, dynamic: isDynamicNuGetVersion(version) })
  }
  return references
}

/**
 * Package references whose version is not readable from the project file, such
 * as a reference left for Central Package Management (`Directory.Packages.props`)
 * or a malformed element. They are reported instead of skipped: a Windows client
 * whose whole package list became unreadable would otherwise pass as if it had
 * nothing to check. A `PackageReference` that only carries `Update` overrides a
 * package declared elsewhere and is not a declaration of its own.
 * @param {string} source Project file text.
 * @returns {string[]} The trimmed elements that could not be read.
 */
export function unreadablePackageReferences(source) {
  const unreadable = []
  for (const element of withoutXmlComments(source).matchAll(PACKAGE_REFERENCE)) {
    if (/\bInclude\s*=/u.test(element.groups.attributes ?? '') === false) continue
    if (packageVersion(element.groups.attributes ?? '', element.groups.body ?? '') === undefined) {
      unreadable.push(element[0].replace(/\s+/gu, ' ').trim())
    }
  }
  return unreadable
}

/**
 * Compare injected manifest texts against the notices and report every drift.
 * Separated from `main` so tests can exercise the rules without the repository.
 * @param {{manifest: {dependencies?: Record<string, string>, files?: readonly string[]}, notices: string, gradle: string, csproj: string}} input Manifest objects and file texts.
 * @returns {{problems: string[], checked: {npm: number, android: number, windows: number}}} Findings and counts.
 */
export function auditNotices({ manifest, notices, gradle, csproj }) {
  const blocks = noticeBlocks(notices)
  const dependencies = manifest.dependencies ?? {}
  const problems = []
  const checked = { npm: Object.keys(dependencies).length, android: 0, windows: 0 }

  for (const [name, range] of Object.entries(dependencies)) {
    if (!blocks.some(block => creditsPinnedVersion(block, [name], range))) {
      problems.push(`THIRD_PARTY_NOTICES.md does not state ${name} ${range} in its own credit clause`)
    }
  }

  const shipped = gradleDependencies(gradle)
  for (const dependency of shipped) {
    if (dependency.dynamic) continue
    checked.android += 1
    const labels = creditLabels(dependency, shipped)
    if (!blocks.some(block => creditsPinnedVersion(block, labels, dependency.version))) {
      problems.push(`THIRD_PARTY_NOTICES.md does not state ${dependency.coordinate} ${dependency.version} in its own credit clause`)
    }
  }

  for (const rawLine of unreadableGradleDeclarations(gradle)) {
    problems.push(`cannot statically read the version of this shipped Android dependency: ${rawLine}`)
  }

  for (const reference of packageReferences(csproj)) {
    if (reference.dynamic) continue
    checked.windows += 1
    if (!blocks.some(block => creditsPinnedVersion(block, [reference.name], reference.version))) {
      problems.push(`THIRD_PARTY_NOTICES.md does not state ${reference.name} ${reference.version} in its own credit clause`)
    }
  }

  for (const element of unreadablePackageReferences(csproj)) {
    problems.push(`cannot statically read the version of this shipped Windows package: ${element}`)
  }

  const packageFiles = Array.isArray(manifest.files) ? manifest.files : []
  for (const required of REQUIRED_PACKAGE_FILES) {
    if (!packageFiles.includes(required)) problems.push(`package.json files must include ${required}`)
  }

  return { problems, checked }
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

async function main() {
  const [manifest, notices, gradle, csproj] = await Promise.all([
    readJson(resolve(repositoryRoot, 'package.json')),
    readFile(resolve(repositoryRoot, 'THIRD_PARTY_NOTICES.md'), 'utf8'),
    readFile(resolve(repositoryRoot, ANDROID_BUILD_FILE), 'utf8'),
    readFile(resolve(repositoryRoot, WINDOWS_PROJECT_FILE), 'utf8'),
  ])
  const { problems, checked } = auditNotices({ manifest, notices, gradle, csproj })

  if (problems.length > 0) {
    for (const problem of problems) console.error(`third-party notices: ${problem}`)
    process.exitCode = 1
    return
  }
  console.log(`third-party notices ok: ${String(checked.npm)} dependencies, ${String(checked.android)} Android artifacts, ${String(checked.windows)} Windows packages`)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`Third-party notices check failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
