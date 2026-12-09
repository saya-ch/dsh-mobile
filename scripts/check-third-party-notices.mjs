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
 * - Gradle: a configuration that ends in `Implementation`, `Api` or
 *   `RuntimeOnly` adds its dependency to a runtime classpath. The published APK
 *   is the `release` variant, so `implementation`, `api` and `runtimeOnly`, and
 *   their `release`-prefixed forms, are packaged. A configuration of another
 *   variant or flavor (`freeImplementation`) reaches only that variant's APK,
 *   and `testImplementation`, `androidTestImplementation`, `debugImplementation`,
 *   `compileOnly`, `annotationProcessor`, `kapt` and `ksp` never reach a
 *   published APK, so they are skipped. A configuration this check has not
 *   decided on is reported rather than assumed either way.
 *   A dependency is read from every equivalent Kotlin DSL spelling:
 *   `implementation("group:artifact:version")`,
 *   `dependencies.implementation("group:artifact:version")`,
 *   `"implementation"("group:artifact:version")` (the `String.invoke`
 *   operator) and `add("implementation", "group:artifact:version")` (with or
 *   without the `dependencies` receiver). Only the first used to be recognized,
 *   so a dependency declared any other way was passed over in silence while
 *   still packaging the artifact. A call that merely looks like a declaration
 *   outside a `dependencies { }` block — `buildList { add("rules.pro") }` — is
 *   not one, and is not reported.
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
 * arguments, a version catalog alias, a project or platform coordinate, an
 * `add(...)` whose notation is not a literal, a NuGet reference without a
 * version — is reported rather than skipped, so a new form is seen and decided
 * on instead of quietly escaping the check.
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

/**
 * Gradle configurations whose dependencies reach a runtime classpath that the
 * published APK packages.
 *
 * `implementation`, `api` and `runtimeOnly` are on every build's runtime
 * classpath. A variant- or flavor-prefixed form of them adds the same way to
 * that variant, so the rule is the suffix, not a fixed name list: a
 * configuration whose name ends in `Implementation`, `Api` or `RuntimeOnly`
 * puts its dependency on a runtime classpath. The published APK is the
 * `release` variant, so a dependency declared in `releaseImplementation` ships
 * exactly as much as one in `implementation`; a dependency in some other
 * variant or flavor (`freeImplementation`) reaches only that variant's APK, so
 * it is not credited but is reported as undecided.
 *
 * `api` and `releaseApi` exist only in library modules; this repository scans
 * an application module, where such a declaration fails at configuration time.
 * They are listed so that such a declaration is still seen rather than silently
 * skipped: the build cannot accept such a line here, so listing it cannot
 * miscount, and omitting it would drop a library module's dependency behind the
 * same script shape.
 */
const SHIPPED_GRADLE_CONFIGURATIONS = new Set([
  'implementation',
  'api',
  'runtimeonly',
])
/**
 * Configurations this check has decided never reach a published APK: they are
 * compile-time only, or belong to a test-only or debug-only variant.
 */
const UNSHIPPED_GRADLE_CONFIGURATIONS = new Set([
  'compileonly',
  'compileonlyapi',
  'annotationprocessor',
  'kapt',
  'ksp',
  'debugimplementation',
  'debugapi',
  'debugruntimeonly',
  'debugcompileonly',
  'releasecompileonly',
  'releaseannotationprocessor',
  'testimplementation',
  'testapi',
  'testruntimeonly',
  'testcompileonly',
  'testannotationprocessor',
  'testfixturesimplementation',
  'testfixturesapi',
  'androidtestimplementation',
  'androidtestapi',
  'androidtestruntimeonly',
  'androidtestcompileonly',
  'androidtestannotationprocessor',
])
/** The suffix a configuration name ends with when it adds to a runtime classpath. */
const SHIPPED_CONFIGURATION_SUFFIX = /(?:implementation|api|runtimeonly)$/iu
/** The suffix a compile-time only configuration name ends with. */
const COMPILE_CONFIGURATION_SUFFIX = /(?:compileonly|annotationprocessor)$/iu
/** The suffix a release-variant runtime configuration name ends with. */
const RELEASE_RUNTIME_SUFFIX = /(?:implementation|runtimeonly|api)$/iu
/** A configuration name that designates the release variant, which is the APK that ships. */
const RELEASE_CONFIGURATION = /release/iu
/** A configuration name of a test-only or debug-only variant. */
const UNSHIPPED_CONFIGURATION_FAMILY = /(?:test|debug)/iu
/** A configuration name: a bare identifier. */
const CONFIGURATION_NAME = /^[A-Za-z][A-Za-z0-9]*$/u
/** One string literal, and nothing else, as a call's whole argument. */
const SINGLE_STRING_ARGUMENT = /^\s*"(?<value>[^"]*)"\s*$/u
/** An integer literal, the index argument of `MutableList.add(index, element)`. */
const INTEGER_LITERAL = /^\s*\d+[LlUu]*\s*$/u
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

/**
 * A line comment ends at the newline, but a `//` inside a string literal is
 * not one. A `//` that does start a comment is blanked out, keeping the
 * newline, so line numbers and the text of other statements survive.
 * @param {string} source Build script text.
 * @returns {string} The text without its line comments.
 */
function withoutGradleLineComments(source) {
  let result = ''
  let index = 0
  let inString = false
  while (index < source.length) {
    const character = source[index]
    if (inString) {
      result += character
      if (character === '\\') {
        result += source[index + 1] ?? ''
        index += 2
        continue
      }
      if (character === '"') inString = false
      index += 1
      continue
    }
    if (character === '"') {
      inString = true
      result += character
      index += 1
      continue
    }
    if (character === '/' && source[index + 1] === '/') {
      while (index < source.length && source[index] !== '\n') {
        result += ' '
        index += 1
      }
      continue
    }
    result += character
    index += 1
  }
  return result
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
 * Split a build script into the statements that could each be a dependency
 * declaration.
 *
 * A line can hold more than one declaration — `implementation("a:b:1.0.0");
 * implementation("a:c:2.0.0")` — and a declaration can be buried behind other
 * syntax on its line — `if (true) { implementation("a:b:1.0.0") }`. Reading
 * one line as one declaration therefore loses declarations, and that is how a
 * shipped dependency escapes the check in silence. Each `;` and each `{`/`}`
 * boundary starts a fresh statement.
 *
 * The statements inside a `dependencies { }` block are marked, because that
 * block is where a dependency declaration lives. A call elsewhere in the script
 * that merely looks like one — `buildList { add("proguard-rules.pro") }` — is
 * not a dependency declaration, and treating it as one would turn a working
 * build script red.
 * @param {string} source Build script text, comments already removed.
 * @returns {Array<{text: string, inDependencies: boolean}>} The statements.
 */
function gradleStatements(source) {
  const statements = []
  /** The enclosing blocks, each remembering whether it was a dependencies block. */
  const blocks = []
  let start = 0
  let inString = false
  let inDependencies = false
  const emit = (end, dependencyContext) => {
    const text = source.slice(start, end)
    if (text.trim() !== '') statements.push({ text, inDependencies: dependencyContext })
    start = end + 1
  }
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]
    if (inString) {
      if (character === '\\') index += 1
      else if (character === '"') inString = false
      continue
    }
    if (character === '"') {
      inString = true
      continue
    }
    if (character === '{') {
      const header = source.slice(start, index)
      const opensDependencies = /^\s*(?:[A-Za-z][A-Za-z0-9]*\.)?dependencies\s*$/u.test(header)
      emit(index, inDependencies)
      blocks.push(inDependencies)
      inDependencies = inDependencies || opensDependencies
      continue
    }
    if (character === '}') {
      emit(index, inDependencies)
      inDependencies = blocks.pop() ?? false
      continue
    }
    if (character === ';') {
      emit(index, inDependencies)
      continue
    }
  }
  emit(source.length, inDependencies)
  return statements
}

/**
 * The arguments of one call, from its opening parenthesis to its matching
 * closing one, and whether that closing one was found.
 * @param {string} source Build script text.
 * @param {number} open The index of the opening parenthesis.
 * @returns {{arguments: string, closed: boolean, end: number}} The argument text and where the call ends.
 */
function gradleCallArguments(source, open) {
  let depth = 0
  let inString = false
  for (let index = open; index < source.length; index += 1) {
    const character = source[index]
    if (inString) {
      if (character === '\\') index += 1
      else if (character === '"') inString = false
      continue
    }
    if (character === '"') {
      inString = true
      continue
    }
    if (character === '(') depth += 1
    else if (character === ')') {
      depth -= 1
      if (depth === 0) return { arguments: source.slice(open + 1, index), closed: true, end: index + 1 }
    }
  }
  return { arguments: source.slice(open + 1), closed: false, end: source.length }
}

/**
 * Split a call's arguments at the top level, so a configuration name and a
 * dependency notation can be told apart.
 * @param {string} arguments The call's argument text.
 * @returns {string[]} The arguments, in order.
 */
function splitCallArguments(argumentsText) {
  const parts = []
  let depth = 0
  let inString = false
  let start = 0
  for (let index = 0; index < argumentsText.length; index += 1) {
    const character = argumentsText[index]
    if (inString) {
      if (character === '\\') index += 1
      else if (character === '"') inString = false
      continue
    }
    if (character === '"') {
      inString = true
      continue
    }
    if (character === '(' || character === '[' || character === '{') depth += 1
    else if (character === ')' || character === ']' || character === '}') depth -= 1
    else if (character === ',' && depth === 0) {
      parts.push(argumentsText.slice(start, index))
      start = index + 1
    }
  }
  parts.push(argumentsText.slice(start))
  return parts
}

/**
 * The configuration a dependency declaration targets, and whether that
 * configuration puts the dependency on a runtime classpath the published APK
 * packages.
 *
 * A configuration name ends in `Implementation`, `Api` or `RuntimeOnly` when it
 * adds to a runtime classpath. Which of those reaches the published APK
 * depends on the variant: the published APK is the `release` variant, so a
 * `release`-prefixed runtime configuration ships, and a configuration of some
 * other variant or flavor (`freeImplementation`, `paidImplementation`) reaches
 * only that variant's APK, which is not the one that is published.
 * @param {string} configuration The configuration name.
 * @returns {'shipped' | 'unshipped' | 'undecided'} How the configuration is treated.
 */
function configurationShips(configuration) {
  const lower = configuration.toLowerCase()
  if (UNSHIPPED_GRADLE_CONFIGURATIONS.has(lower)) return 'unshipped'
  if (COMPILE_CONFIGURATION_SUFFIX.test(lower)) return 'unshipped'
  if (UNSHIPPED_CONFIGURATION_FAMILY.test(lower)) return 'unshipped'
  if (!SHIPPED_CONFIGURATION_SUFFIX.test(lower)) return 'undecided'
  if (SHIPPED_GRADLE_CONFIGURATIONS.has(lower)) return 'shipped'
  // A variant- or flavor-prefixed runtime configuration. Only the release
  // variant's APK is published, so a `release`-prefixed one ships and one of
  // any other variant or flavor reaches only that variant's APK.
  if (RELEASE_CONFIGURATION.test(lower) && RELEASE_RUNTIME_SUFFIX.test(lower)) return 'shipped'
  return 'undecided'
}

/**
 * Whether a name could be a Gradle configuration this check has to judge.
 *
 * A configuration adds a dependency to a classpath, so its name says what
 * classpath: it ends in `Implementation`, `Api`, `RuntimeOnly`,
 * `CompileOnly` or `AnnotationProcessor`, or it is one of the Kotlin-specific
 * ones (`kapt`, `ksp`). Every other call in a build script — `proguardFiles`,
 * `register`, `buildList`, `platform` — is not a dependency declaration and
 * must not be reported as one. The comparison ignores case, because the
 * `String.invoke` spelling writes the configuration name as a literal.
 * @param {string} name The called name.
 * @returns {boolean} Whether the name designates a configuration.
 */
function isConfigurationName(name) {
  if (!CONFIGURATION_NAME.test(name)) return false
  if (name === 'kapt' || name === 'ksp') return true
  return /(?:implementation|api|runtimeonly|compileonly|annotationprocessor)$/iu.test(name)
}

/**
 * Whether a configuration name is one this check has already decided on.
 *
 * Outside a dependency block a call is only read as a declaration when its
 * name is known here, so an unrelated call that happens to end in
 * `Implementation` elsewhere in the script is not reported.
 * @param {string} name The called name.
 * @returns {boolean} Whether the name is a decided configuration.
 */
function isKnownConfigurationName(name) {
  const lower = name.toLowerCase()
  return SHIPPED_GRADLE_CONFIGURATIONS.has(lower)
    || UNSHIPPED_GRADLE_CONFIGURATIONS.has(lower)
    || lower === 'kapt'
    || lower === 'ksp'
}

/**
 * The identifier chain that a call is invoked on, for a call whose name starts
 * at `index`: `packaging.jniLibs.keepDebugSymbols` for
 * `packaging.jniLibs.keepDebugSymbols.add(...)`.
 * @param {string} code The statement text.
 * @param {number} index The index of the called name.
 * @returns {string} The receiver chain, empty when the call has no receiver.
 */
function gradleReceiver(code, index) {
  let cursor = index - 1
  while (cursor >= 0 && /\s/u.test(code[cursor])) cursor -= 1
  if (cursor < 0 || code[cursor] !== '.') return ''
  const chain = []
  cursor -= 1
  while (cursor >= 0) {
    while (cursor >= 0 && /\s/u.test(code[cursor])) cursor -= 1
    const end = cursor + 1
    while (cursor >= 0 && /[A-Za-z0-9_]/u.test(code[cursor])) cursor -= 1
    if (end === cursor + 1) break
    chain.unshift(code.slice(cursor + 1, end))
    while (cursor >= 0 && /\s/u.test(code[cursor])) cursor -= 1
    if (cursor >= 0 && code[cursor] === '.') cursor -= 1
    else break
  }
  return chain.join('.')
}

/**
 * The text of one call, from its name to its closing parenthesis, so a
 * declaration is reported with its own source text and not with the whole
 * statement it shares a line with.
 * @param {string} code The statement text.
 * @param {number} open The index of the opening parenthesis.
 * @param {number} nameStart The index of the called name.
 * @returns {string} The call's text.
 */
function gradleCallText(code, open, nameStart) {
  const { end } = gradleCallArguments(code, open)
  return code.slice(nameStart, end).trim()
}

/**
 * One dependency declaration found in the build script.
 *
 * The Kotlin DSL declares a dependency in several equivalent spellings, and
 * all of them put the artifact on a runtime classpath:
 * - `implementation("group:artifact:version")`
 * - `dependencies.implementation("group:artifact:version")`
 * - `"implementation"("group:artifact:version")` — the `String.invoke` operator
 * - `add("implementation", "group:artifact:version")` and
 *   `dependencies.add("implementation", "group:artifact:version")`
 * Only the first was recognized, so a dependency declared any other way was
 * neither checked nor reported — a shipped artifact escaping the check in
 * silence.
 *
 * A declaration whose notation is not a string literal is `unreadable` rather
 * than skipped, so it is reported: a version catalog alias, a `platform(...)`
 * notation, a project coordinate and a multi-line argument list all land there.
 * @param {string} source Build script text, comments already removed.
 * @returns {Array<{configuration: string, notation?: string, reason: string, text: string}>} The declarations.
 */
function gradleDeclarations(source) {
  const declarations = []
  for (const statement of gradleStatements(source)) {
    const code = statement.text
    // The calls in this statement, outside its string literals.
    for (const call of gradleCallSites(code)) {
      const { name, open, receiver, start } = call
      // A dependency declaration lives in a `dependencies { }` block, or is
      // invoked on a `dependencies` receiver. A bare `add(...)` elsewhere is
      // some other object's `add`, not `DependencyHandler.add`.
      const dependencyReceiver = receiver.endsWith('dependencies')
      const inScope = statement.inDependencies || dependencyReceiver
      if (name === 'add') {
        // `DependencyHandler.add(configuration, notation)` is a dependency
        // declaration. `MutableList.add(element)` takes one argument and
        // `MutableList.add(index, element)` takes a number first; neither is a
        // dependency declaration, so neither is reported. A two-argument call
        // whose first argument is a string that names no configuration — a
        // `buildList { add("proguard-rules.pro") }` element, a map entry — is
        // not one either.
        const { arguments: argumentText, closed } = gradleCallArguments(code, open)
        const parts = splitCallArguments(argumentText)
        if (parts.length !== 2) continue
        if (INTEGER_LITERAL.test(parts[0])) continue
        const configuration = SINGLE_STRING_ARGUMENT.exec(parts[0])?.groups.value
        if (configuration === undefined) {
          // The configuration is not a literal. Inside a dependency block this
          // is a dependency declaration whose configuration cannot be read.
          if (!inScope) continue
          declarations.push({
            configuration: '',
            notation: undefined,
            reason: 'unreadable',
            text: gradleCallText(code, open, start),
          })
          continue
        }
        const namesAConfiguration = isConfigurationName(configuration) || isKnownConfigurationName(configuration)
        // Outside a dependency context only a call that names a configuration
        // is a dependency declaration; a two-argument `add` of two unrelated
        // strings — a map entry, a list of files — is not.
        if (!namesAConfiguration && !inScope) continue
        const notation = SINGLE_STRING_ARGUMENT.exec(parts[1])?.groups.value
        declarations.push({
          configuration,
          notation,
          reason: notation === undefined || !closed ? 'unreadable' : 'readable',
          text: gradleCallText(code, open, start),
        })
        continue
      }
      if (!isConfigurationName(name)) continue
      // Outside a dependency context only a known configuration is a
      // declaration; inside one, any configuration-shaped name is.
      if (!inScope && !isKnownConfigurationName(name)) continue
      const { arguments: argumentText, closed } = gradleCallArguments(code, open)
      const notation = SINGLE_STRING_ARGUMENT.exec(splitCallArguments(argumentText)[0])?.groups.value
      declarations.push({
        configuration: name,
        notation,
        reason: notation === undefined || !closed ? 'unreadable' : 'readable',
        text: gradleCallText(code, open, start),
      })
    }
  }
  return declarations
}

/**
 * The calls in a statement, with the name, the opening parenthesis, the
 * receiver each one is invoked on and where its name starts. A string literal
 * that names a configuration is a call too: `"implementation"("group:artifact:version")`
 * invokes the `String.invoke` operator on the configuration name.
 * @param {string} code The statement text.
 * @returns {Array<{name: string, open: number, receiver: string, start: number}>} The calls.
 */
function gradleCallSites(code) {
  const calls = []
  let index = 0
  while (index < code.length) {
    const character = code[index]
    if (character === '"') {
      // A string literal. When it names a configuration and is immediately
      // invoked, it is a dependency declaration.
      const literal = /^"(?<value>[^"\\]*)"/u.exec(code.slice(index))
      if (literal === null) {
        index += 1
        continue
      }
      const after = index + literal[0].length
      const spacing = /^\s*/u.exec(code.slice(after))?.[0] ?? ''
      if (code[after + spacing.length] === '(') {
        const open = after + spacing.length
        calls.push({ name: literal.groups.value, open, receiver: gradleReceiver(code, index), start: index })
      }
      index = after
      continue
    }
    if (/[A-Za-z_]/u.test(character)) {
      const name = /^[A-Za-z][A-Za-z0-9_]*/u.exec(code.slice(index))?.[0]
      if (name === undefined) {
        index += 1
        continue
      }
      const after = index + name.length
      const spacing = /^\s*/u.exec(code.slice(after))?.[0] ?? ''
      if (code[after + spacing.length] === '(') {
        calls.push({ name, open: after + spacing.length, receiver: gradleReceiver(code, index), start: index })
      }
      index = after
      continue
    }
    index += 1
  }
  return calls
}

/**
 * Maven coordinates the Gradle build packages into the shipped App, from every
 * equivalent declaration form.
 * @param {string} source Kotlin DSL build script text.
 * @returns {Array<{coordinate: string, group: string, artifact: string, version: string, dynamic: boolean}>} Runtime declarations.
 */
export function gradleDependencies(source) {
  const dependencies = []
  for (const declaration of gradleDeclarations(withoutGradleLineComments(withoutGradleComments(source)))) {
    if (configurationShips(declaration.configuration) !== 'shipped') continue
    if (declaration.reason !== 'readable' || declaration.notation === undefined) continue
    const parts = declaration.notation.split(':')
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
 * Shipped Gradle declarations this check cannot read: named arguments, version
 * catalogs (`libs.foo.bar`), project or platform coordinates, multi-line
 * argument lists, and a notation that is not a string literal. Reporting them is
 * the point — a form this check cannot read must be seen and decided on, never
 * passed over in silence.
 *
 * A declaration whose configuration this check has not decided on is reported
 * too: a variant configuration (`freeImplementation`) reaches only that
 * variant's APK, and a `...Api` configuration does not exist in an application
 * module. Neither is silently ignored.
 * @param {string} source Kotlin DSL build script text.
 * @returns {string[]} The trimmed source lines that could not be parsed.
 */
export function unreadableGradleDeclarations(source) {
  return unreadableGradleDeclarationsWithReason(source).map(entry => entry.text)
}

/**
 * The same declarations, each with the reason it was reported, so the CLI can
 * say what is wrong instead of repeating one catch-all sentence.
 * @param {string} source Kotlin DSL build script text.
 * @returns {Array<{text: string, reason: string}>} The reported declarations.
 */
export function unreadableGradleDeclarationsWithReason(source) {
  const unreadable = []
  for (const declaration of gradleDeclarations(withoutGradleLineComments(withoutGradleComments(source)))) {
    const ships = configurationShips(declaration.configuration)
    if (ships === 'unshipped') continue
    if (declaration.reason !== 'readable' || declaration.notation === undefined) {
      unreadable.push({ text: declaration.text, reason: 'unreadable' })
      continue
    }
    // A readable notation in a configuration this check has not decided on is
    // reported as undecided rather than counted or dropped.
    if (ships === 'undecided') unreadable.push({ text: declaration.text, reason: 'undecided' })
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

  for (const entry of unreadableGradleDeclarationsWithReason(gradle)) {
    const reason = entry.reason === 'undecided'
      ? 'this Android dependency is declared in a configuration this check cannot decide on'
      : 'cannot statically read this Android dependency declaration'
    problems.push(`${reason}: ${entry.text}`)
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
