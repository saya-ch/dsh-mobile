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
 *   and `testImplementation`, `androidTestImplementation`, `androidTestUtil`,
 *   `debugImplementation`, `compileOnly`, `annotationProcessor`, `kapt` and
 *   `ksp` never reach a published APK, so they are skipped (`androidTestUtil`
 *   drives the orchestrator's utility APK, not the published one). A
 *   configuration this check has not decided on is reported rather than
 *   assumed either way.
 *   A dependency is read from every equivalent Kotlin DSL spelling:
 *   `implementation("group:artifact:version")`,
 *   `dependencies.implementation("group:artifact:version")`,
 *   `"implementation"("group:artifact:version")` (the `String.invoke`
 *   operator) and `add("implementation", "group:artifact:version")` (with or
 *   without the `dependencies` receiver). Only the first used to be recognized,
 *   so a dependency declared any other way was passed over in silence while
 *   still packaging the artifact. A call that merely looks like a declaration
 *   outside a `dependencies { }` block — `buildList { add("rules.pro") }` — is
 *   not one, and is not reported. A declaration inside a `constraints { }`
 *   block only pins a version for another declaration in either spelling, so
 *   it is never counted.
 * - MSBuild: every `PackageReference` in the client project is copied into the
 *   portable package, so all of them are checked. Its version may be the
 *   `Version` or `VersionOverride` attribute or a `<Version>` child element.
 * A version the build resolves itself cannot be compared statically, and the
 * two formats are told apart because their dynamic markers differ. Gradle
 * resolves `${...}` and `$name` interpolation, `1.+` and `[1.0,2.0)`; NuGet
 * resolves `$(...)` properties and `1.0.*`. A Kotlin `\$` is an escape for a
 * literal dollar, not interpolation, so it never marks a version dynamic.
 * Block comments nest in Kotlin and are stripped with nesting counted, so a
 * declaration hidden inside one stays hidden; a block comment that never
 * closes is reported instead of silently hiding the rest of the file. A `+` is Gradle's dynamic marker but a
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
 * The configurations this check has decided reach the published APK.
 *
 * The published APK is the `release` variant of the default flavor, so a
 * runtime configuration of that variant is packaged.
 */
const KNOWN_SHIPPED_CONFIGURATIONS = new Set([
  'implementation',
  'releaseimplementation',
  'runtimeonly',
  'releaseruntimeonly',
  'api',
  'releaseapi',
  'corelibrarydesugaring',
])
/**
 * The configurations this check has decided never reach the published APK: they
 * are compile-time only, or belong to a test-only or debug-only variant.
 */
const KNOWN_UNSHIPPED_CONFIGURATIONS = new Set([
  'compileonly',
  'compileonlyapi',
  'annotationprocessor',
  'kapt',
  'ksp',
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
  'androidtestutil',
  'debugimplementation',
  'debugapi',
  'debugruntimeonly',
  'debugcompileonly',
  'classpath',
])
/**
 * The configurations that only a library module has.
 *
 * An application module has no `api` configuration, so a dependency declared
 * there fails the build at configuration time and cannot be a shipped
 * dependency of this product. They are skipped rather than reported: the build
 * cannot accept such a line, so there is nothing for a reader to decide on,
 * and reporting them would put a permanent false positive in the check.
 */
const LIBRARY_ONLY_CONFIGURATIONS = new Set([
  'runtimeonlyapi',
  'apiimplementation',
])
/**
 * The configurations that belong to another product form factor or to another
 * publication target: the lint publication artifact and the wear, television
 * and automotive applications. They are legitimate Gradle configurations, and
 * they are not this product's runtime classpath, so they are skipped.
 */
const OTHER_PRODUCT_CONFIGURATIONS = new Set([
  'lintpublishimplementation',
  'lintpublishapi',
  'wearappimplementation',
  'wearappapi',
  'tvimplementation',
  'tvapi',
  'automotiveimplementation',
  'automotiveapi',
])
/**
 * The configurations this check has decided are not part of this product's
 * runtime classpath, though they name a real Gradle configuration.
 */
const KNOWN_SKIPPED_CONFIGURATIONS = new Set([
  ...LIBRARY_ONLY_CONFIGURATIONS,
  ...OTHER_PRODUCT_CONFIGURATIONS,
])
/**
 * A configuration name is matched by its words, never by a substring.
 *
 * The variant and flavor prefixes of a configuration are separate words, so
 * `latestImplementation` does not carry the word `test` inside `latest`, and
 * `prereleaseImplementation` does not carry the word `release`. A substring
 * rule got both wrong, and both errors are silent: one skips a shipped
 * dependency, the other demands a credit for one that never ships.
 */
const UNSHIPPED_CONFIGURATION_WORDS = new Set([
  'test',
  'androidtest',
  'debug',
  'testfixtures',
])
/**
 * The configurations that put a dependency on a runtime classpath, decided by
 * the last word of the name.
 */
const RUNTIME_CONFIGURATION_WORDS = new Set(['implementation', 'api', 'runtimeonly'])
/**
 * The configurations that never reach a published APK, decided by the last
 * word of the name.
 */
const COMPILE_CONFIGURATION_WORDS = new Set(['compileonly', 'compileonlyapi', 'annotationprocessor'])
/**
 * The word that names the release variant, whose APK is the published one.
 */
const RELEASE_VARIANT_WORD = 'release'
/**
 * The `buildscript` classpath. A dependency there is a build tool, not a
 * shipped artifact, and this repository declares none.
 */
const BUILDSCRIPT_CLASSPATH_CONFIGURATION = 'classpath'
/**
 * The Kotlin DSL's shorthand for a dependency on the Kotlin standard library.
 * It is a dependency declaration like any other, and it is added to the
 * implementation configuration.
 */
const KOTLIN_SHORTHAND = 'kotlin'
/** A configuration name: a bare identifier. */
const CONFIGURATION_NAME = /^[A-Za-z][A-Za-z0-9]*$/u
/** A self-closing package element, or one with child elements such as `<Version>`. Single `attributes` group on purpose: duplicate named groups in the two branches need ES2025 (Node 24), while engines pins Node ^22.19.0. */
const PACKAGE_REFERENCE = /<PackageReference\b(?<attributes>[^>]*?)(?:\/>|>(?<body>[\s\S]*?)<\/PackageReference\s*>)/gu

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

/**
 * One token of a Kotlin DSL build script.
 *
 * The token stream is what the Gradle scanner reads, because a scanner that
 * only tracks a double quote cannot tell a comment from a string from a
 * character literal: a glob pattern such as `**` followed by a slash and a
 * star holds a block-comment opener that is not a comment, and a character
 * literal holding a quote does not open a string. Either mistake leaves the
 * rest of the file in the wrong lexical state, and every declaration after it
 * disappears without a word.
 * @typedef {{type: 'ident'|'string'|'char'|'number'|'punct', value: string, template: boolean, start: number, end: number}} Token
 */

/**
 * The value of a string literal, exactly as the script writes it between the
 * quotes, and whether it interpolates.
 *
 * A literal that interpolates is not a plain literal: `"$config"` is not a
 * configuration name, and `"a.b:c:$ver"` does not state a version but a
 * template the build resolves. The text is kept as written so the rest of the
 * coordinate stays comparable, and the template flag says the value is not a
 * literal.
 * @param {string} source Build script text.
 * @param {number} start The index of the opening quote.
 * @returns {{token: {type: string, value: string, template: boolean, start: number, end: number}, end: number}} The token and where it ends.
 */
function readStringLiteral(source, start) {
  let index = start + 1
  let template = false
  while (index < source.length) {
    const character = source[index]
    if (character === '\\') {
      index += 2
      continue
    }
    if (character === '"') {
      return {
        token: {
          type: 'string',
          value: source.slice(start + 1, index),
          template,
          start,
          end: index + 1,
        },
        end: index + 1,
      }
    }
    if (character === '$' && source[index + 1] !== undefined && /[A-Za-z_{]/u.test(source[index + 1])) {
      template = true
      if (source[index + 1] === '{') {
        let depth = 1
        let cursor = index + 2
        while (cursor < source.length && depth > 0) {
          if (source[cursor] === '{') depth += 1
          else if (source[cursor] === '}') depth -= 1
          cursor += 1
        }
        index = cursor
        continue
      }
      const identifier = /^[A-Za-z_][A-Za-z0-9_]*/u.exec(source.slice(index + 1))
      index += 1 + (identifier?.[0].length ?? 0)
      continue
    }
    index += 1
  }
  return {
    token: { type: 'string', value: source.slice(start + 1), template, start, end: index },
    end: index,
  }
}

/**
 * A character literal. It is its own token, so the quote it holds never
 * reaches the string state.
 * @param {string} source Build script text.
 * @param {number} start The index of the opening quote.
 * @returns {{token: {type: string, value: string, template: boolean, start: number, end: number}, end: number}} The token and where it ends.
 */
function readCharLiteral(source, start) {
  let index = start + 1
  let value = ''
  while (index < source.length) {
    const character = source[index]
    if (character === '\\') {
      value += source[index + 1] ?? ''
      index += 2
      continue
    }
    if (character === "'") {
      return { token: { type: 'char', value, template: false, start, end: index + 1 }, end: index + 1 }
    }
    if (character === '\n') break
    value += character
    index += 1
  }
  return { token: { type: 'char', value, template: false, start, end: index }, end: index }
}

/**
 * The tokens of a Kotlin DSL build script, and where an unclosed block comment
 * starts when one does.
 *
 * Comments are dropped here, where the lexical state is known, so a `/*`
 * inside a string literal is never a comment and a `//` inside a block comment
 * is never a line comment. Block comments nest in Kotlin, so the comment ends
 * at the delimiter that closes the outermost opener — not at the first
 * closing delimiter, which may close an inner comment while the outer one
 * still hides declarations. An unclosed block comment hides the rest of the
 * file; reporting its start fails closed instead of passing a file with no
 * readable declarations.
 * @param {string} source Build script text.
 * @returns {{tokens: Array<{type: string, value: string, template: boolean, start: number, end: number}>, unclosedCommentStart: number}} The tokens, and the offset of an unclosed block comment opener or -1.
 */
function kotlinTokens(source) {
  const tokens = []
  let unclosedCommentStart = -1
  let index = 0
  while (index < source.length) {
    const character = source[index]
    if (character === '/' && source[index + 1] === '/') {
      while (index < source.length && source[index] !== '\n') index += 1
      continue
    }
    if (character === '/' && source[index + 1] === '*') {
      const commentStart = index
      let depth = 1
      index += 2
      while (index < source.length && depth > 0) {
        if (source[index] === '/' && source[index + 1] === '*') {
          depth += 1
          index += 2
          continue
        }
        if (source[index] === '*' && source[index + 1] === '/') {
          depth -= 1
          index += 2
          continue
        }
        index += 1
      }
      if (depth > 0) {
        // The comment never closes: everything after its opener is comment
        // text, so no later token is readable.
        unclosedCommentStart = commentStart
        break
      }
      continue
    }
    if (character === '"') {
      if (source[index + 1] === '"' && source[index + 2] === '"') {
        const end = source.indexOf('"""', index + 3)
        const stop = end === -1 ? source.length : end
        tokens.push({ type: 'string', value: source.slice(index + 3, stop), template: false, start: index, end: stop + 3 })
        index = stop + 3
        continue
      }
      const literal = readStringLiteral(source, index)
      tokens.push(literal.token)
      index = literal.end
      continue
    }
    if (character === "'") {
      const literal = readCharLiteral(source, index)
      tokens.push(literal.token)
      index = literal.end
      continue
    }
    if (character === '`') {
      const end = source.indexOf('`', index + 1)
      const stop = end === -1 ? source.length : end
      tokens.push({ type: 'ident', value: source.slice(index + 1, stop), template: false, start: index, end: stop + 1 })
      index = stop + 1
      continue
    }
    if (/\s/u.test(character)) {
      // Whitespace is not a token. A call may be written with a space before
      // its parenthesis, and a block header may be followed by a space, so
      // the scanner must not have to see through whitespace to find them.
      index += 1
      continue
    }
    if (/[A-Za-z_]/u.test(character)) {
      const identifier = /^[A-Za-z_][A-Za-z0-9_]*/u.exec(source.slice(index))
      tokens.push({ type: 'ident', value: identifier[0], template: false, start: index, end: index + identifier[0].length })
      index += identifier[0].length
      continue
    }
    if (/[0-9]/u.test(character)) {
      const number = /^[0-9][0-9A-Za-z_.]*/u.exec(source.slice(index))
      tokens.push({ type: 'number', value: number[0], template: false, start: index, end: index + number[0].length })
      index += number[0].length
      continue
    }
    tokens.push({ type: 'punct', value: character, template: false, start: index, end: index + 1 })
    index += 1
  }
  return { tokens, unclosedCommentStart }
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
 * Gradle versions the build resolves itself: `${...}` and `$name` Kotlin
 * interpolation, `1.+` dynamic ranges and `[1.0,2.0)`/`(1.0,)` ranges cannot
 * be compared statically.
 *
 * A `\$` is Kotlin's escape for a literal dollar, not interpolation: the
 * lexer already reports `"a.b:c:\$ver"` as a non-template literal, so testing
 * the raw text for `$` would call it dynamic and skip it in silence while a
 * literal `$ver` ships in the coordinate. The escaped dollars are blanked
 * before the `$` test, so only a real interpolation marker counts as dynamic.
 * A `\\` is itself an escaped backslash, so it is blanked first: in
 * `"a.b:c:\\$ver"` the backslash is escaped and the `$ver` still interpolates.
 */
function isDynamicGradleVersion(version) {
  const withoutEscapedBackslash = version.replace(/\\\\/gu, '  ')
  const withoutEscapedDollar = withoutEscapedBackslash.replace(/\\\$/gu, ' ')
  return withoutEscapedDollar.includes('$') || version.includes('+') || /^[[(]/u.test(version)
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
 * The words of a configuration name, lowercased.
 *
 * A configuration name is written in camel case, so its parts are the words:
 * `releaseImplementation` is the word `release` and the word `implementation`.
 * @param {string} configuration The configuration name.
 * @returns {string[]} The words, lowercased.
 */
/**
 * The words of a configuration name, lowercased.
 *
 * A configuration name is written in camel case, so its parts are the words:
 * `releaseImplementation` is the word `release` and the word `implementation`.
 * @param {string} configuration The configuration name.
 * @returns {string[]} The words, lowercased.
 */
function configurationWords(configuration) {
  return configuration.replace(/([a-z0-9])([A-Z])/gu, '$1 $2').toLowerCase().split(/[^A-Za-z0-9]+/u).filter(word => word !== '')
}
/**
 * The suffix a configuration name ends with, decided on the name itself and
 * not on its words.
 *
 * Splitting into words loses a compound suffix: `releaseCompileOnly` is
 * written as three words but ends in the one suffix `compileOnly`. Matching
 * the suffix on the joined name keeps it visible.
 * @param {string} configuration The configuration name.
 * @returns {string} The lowercased suffix the name ends with, empty when none.
 */
function configurationSuffix(configuration) {
  const lower = configuration.toLowerCase()
  for (const suffix of ['compileonlyapi', 'annotationprocessor', 'compileonly', 'implementation', 'runtimeonly', 'api']) {
    if (lower.length > suffix.length && lower.endsWith(suffix)) return suffix
  }
  return ''
}

/**
 * Whether a configuration name is one this check has decided on.
 *
 * Only a decided name is read as a declaration outside a `dependencies { }`
 * block, so an unrelated call that happens to end in `Implementation` is not
 * reported as one.
 * @param {string} configuration The configuration name.
 * @returns {boolean} Whether the name is known here.
 */
function isKnownConfigurationName(configuration) {
  const lower = configuration.toLowerCase()
  return KNOWN_SHIPPED_CONFIGURATIONS.has(lower)
    || KNOWN_UNSHIPPED_CONFIGURATIONS.has(lower)
    || KNOWN_SKIPPED_CONFIGURATIONS.has(lower)
}

/**
 * Whether a name could be a Gradle configuration this check has to judge.
 *
 * A configuration adds a dependency to a classpath, so its name says what
 * classpath: it ends in a runtime suffix (`implementation`, `runtimeOnly`,
 * `api`) or a compile-time one (`compileOnly`, `annotationProcessor`), or the
 * name is `kapt` or `ksp`. Every other call in a build script —
 * `proguardFiles`, `register`, `buildList`, `platform` — is not a dependency
 * declaration and must not be reported as one.
 * @param {string} name The called name.
 * @returns {boolean} Whether the name designates a configuration.
 */
function isConfigurationName(name) {
  if (!CONFIGURATION_NAME.test(name)) return false
  const lower = name.toLowerCase()
  if (lower === 'kapt' || lower === 'ksp') return true
  return configurationSuffix(name) !== ''
}

/**
 * How a configuration treats a dependency.
 *
 * @typedef {'shipped'|'unshipped'|'undecided'} Shipping
 */

/**
 * Whether a configuration puts its dependency on a runtime classpath the
 * published APK packages.
 *
 * The last word of the name says what classpath: `implementation`, `api` and
 * `runtimeonly` are runtime classpaths. Whether that classpath reaches the
 * published APK depends on the variant: the published APK is the `release`
 * variant, so a configuration of that variant ships; a configuration of another
 * variant or flavor (`freeImplementation`) reaches only that variant's APK,
 * which is not published, so it is undecided — reported, never counted.
 *
 * A configuration that is not a runtime classpath never ships: `compileOnly`,
 * `annotationProcessor` and the test-only and debug-only variants are
 * compile-time only or never packaged.
 * @param {string} configuration The configuration name.
 * @returns {Shipping} How the configuration is treated.
 */
function configurationShips(configuration) {
  const lower = configuration.toLowerCase()
  if (lower === BUILDSCRIPT_CLASSPATH_CONFIGURATION) return 'unshipped'
  if (KNOWN_UNSHIPPED_CONFIGURATIONS.has(lower)) return 'unshipped'
  if (KNOWN_SKIPPED_CONFIGURATIONS.has(lower)) return 'unshipped'
  // A configuration this check has decided ships, before the shape rules: the
  // plain `api` is a real runtime classpath even though an application module
  // has no such configuration of its own.
  if (KNOWN_SHIPPED_CONFIGURATIONS.has(lower)) return 'shipped'
  const words = configurationWords(configuration)
  if (words.length === 0) return 'undecided'
  if (lower === 'kapt' || lower === 'ksp') return 'unshipped'
  const suffix = configurationSuffix(configuration)
  // A compile-time only configuration never reaches a published APK, whatever
  // variant prefixes it: `releaseCompileOnlyApi` is compile-time only too.
  if (suffix === 'compileonly' || suffix === 'compileonlyapi' || suffix === 'annotationprocessor') return 'unshipped'
  if (suffix === '') return 'undecided'
  // A library-module configuration named with a variant or flavor prefix. An
  // application module has no such configuration, so a name carrying the word
  // `api` — `runtimeOnlyApi`, `apiImplementation` — cannot be declared here and
  // cannot be a shipped dependency of this product.
  if (words.includes('api')) return 'unshipped'
  // A test-only or debug-only variant never reaches a published APK. The
  // words are matched whole, so `latestImplementation` is not a test
  // configuration.
  if (words.some(word => UNSHIPPED_CONFIGURATION_WORDS.has(word))) return 'unshipped'
  // The plain configuration is on every runtime classpath.
  if (words.length === 1) return 'shipped'
  // A variant- or flavor-prefixed configuration. Only the release variant's
  // APK is published.
  if (words.includes(RELEASE_VARIANT_WORD)) return 'shipped'
  return 'undecided'
}

/**
 * The calls of a build script, with the name, the arguments, the receiver and
 * the blocks each one is in.
 *
 * The blocks are found by their own header — the identifier before the opening
 * brace — not by whatever text happens to precede it. A header preceded by
 * another statement is still a header, because the Kotlin DSL separates
 * statements by newlines: `dependencies {` is a header whether it is the first
 * line of the file or the hundredth. Reading the block from the text before
 * the brace instead would lose every declaration in the block whenever
 * another statement came first.
 * @param {Array<object>} tokens The tokens.
 * @param {string} source The build script text.
 * @returns {Array<{name: string, arguments: Array<object>, receiver: string, blocks: string[], start: number, end: number}>} The calls.
 */
function gradleCalls(tokens, source) {
  const calls = []
  /** The names of the blocks each call is inside. */
  const blocks = []
  let index = 0
  while (index < tokens.length) {
    const token = tokens[index]
    if (token.type === 'punct' && token.value === '{') {
      blocks.push(blockHeaderName(tokens, index))
      index += 1
      continue
    }
    if (token.type === 'punct' && token.value === '}') {
      blocks.pop()
      index += 1
      continue
    }
    const isName = token.type === 'ident' || token.type === 'string'
    if (!isName) {
      index += 1
      continue
    }
    const next = tokens[index + 1]
    if (next === undefined || next.type !== 'punct' || next.value !== '(') {
      index += 1
      continue
    }
    // The receiver is the dotted chain before the name.
    const receiverParts = []
    let look = index - 1
    while (look >= 1 && tokens[look].type === 'punct' && tokens[look].value === '.') {
      const before = tokens[look - 1]
      if (before === undefined || before.type !== 'ident') break
      receiverParts.unshift(before.value)
      look -= 2
    }
    // The arguments, to the matching parenthesis.
    let depth = 0
    let close = index + 1
    for (; close < tokens.length; close += 1) {
      const candidate = tokens[close]
      if (candidate.type !== 'punct') continue
      if (candidate.value === '(') depth += 1
      else if (candidate.value === ')') {
        depth -= 1
        if (depth === 0) break
      }
    }
    const closed = close < tokens.length
    calls.push({
      name: token.value,
      fromString: token.type === 'string',
      template: token.template,
      arguments: tokens.slice(index + 2, closed ? close : tokens.length),
      receiver: receiverParts.join('.'),
      blocks: [...blocks],
      start: token.start,
      end: closed ? tokens[close].end : (tokens.at(-1)?.end ?? token.end),
    })
    index = closed ? close + 1 : tokens.length
  }
  return calls
}

/**
 * The name of the block that opens at a brace: the identifier before it.
 * @param {Array<object>} tokens The tokens.
 * @param {number} brace The index of the opening brace.
 * @returns {string} The block's name, empty when it has none.
 */
function blockHeaderName(tokens, brace) {
  const before = tokens[brace - 1]
  if (before === undefined || before.type !== 'ident') return ''
  return before.value
}

/**
 * The arguments of a call, each as the tokens that state it.
 *
 * A call's argument list is split at its top-level commas, so a trailing comma
 * yields no empty argument and a nested call (`platform(...)`, `project(...)`)
 * stays one argument instead of its tokens leaking into the list.
 * @param {Array<object>} tokens The call's argument tokens, without the parentheses.
 * @returns {Array<Array<object>>} The argument token groups.
 */
function callArguments(tokens) {
  const groups = []
  let current = []
  let depth = 0
  for (const token of tokens) {
    if (token.type === 'punct') {
      if (token.value === '(' || token.value === '[' || token.value === '{') depth += 1
      else if (token.value === ')' || token.value === ']' || token.value === '}') depth -= 1
      else if (token.value === ',' && depth === 0) {
        if (current.length > 0) groups.push(current)
        current = []
        continue
      }
    }
    current.push(token)
  }
  if (current.length > 0) groups.push(current)
  return groups
}

/**
 * The coordinate one argument states, when the argument is a single string
 * literal and nothing else.
 * @param {Array<object>} argument The argument's tokens.
 * @returns {{value: string, template: boolean} | null} The literal's value.
 */
function stringArgument(argument) {
  const [token] = argument
  if (token === undefined || argument.length !== 1 || token.type !== 'string') return null
  return { value: token.value, template: token.template }
}

/**
 * The name of a call, when it names a configuration this check must judge.
 *
 * The call may be a plain identifier, a backquoted identifier — the Kotlin DSL
 * writes a configuration that clashes with a keyword as `` `implementation` `` —
 * or a string literal that is invoked, which is the `String.invoke` operator.
 * A string that interpolates names no configuration this check can read.
 * @param {object} call The call.
 * @returns {string} The configuration name, empty when the call names none.
 */
function callConfigurationName(call) {
  if (call.template) return ''
  return call.name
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
 * - `kotlin("stdlib")` — the Kotlin standard library shorthand
 * Only the first used to be recognized, so a dependency declared any other way
 * was neither checked nor reported — a shipped artifact escaping the check in
 * silence.
 * @param {string} source Build script text.
 * @returns {Array<{configuration: string, notation?: string, reason: string, text: string}>} The declarations.
 */
function gradleDeclarations(source) {
  const { tokens, unclosedCommentStart } = kotlinTokens(source)
  const declarations = []
  if (unclosedCommentStart !== -1) {
    // Fail closed: the rest of the file is comment text, so a readable
    // declaration after the opener cannot be trusted to be real code.
    declarations.push({ configuration: '', reason: 'unreadable', text: source.slice(unclosedCommentStart).trim() })
  }
  for (const call of gradleCalls(tokens, source)) {
    const inDependencies = call.blocks.includes('dependencies')
    const inBuildscript = call.blocks.includes('buildscript')
    const inConstraints = call.blocks.includes('constraints')
    const onHandler = call.receiver.endsWith('dependencies')
    // A dependency declaration lives in a `dependencies { }` block or on a
    // `dependencies` receiver. A bare call elsewhere is something else.
    const inScope = inDependencies || onHandler
    const text = source.slice(call.start, call.end).trim()
    const arguments_ = callArguments(call.arguments)
    if (call.name === 'add') {
      // `DependencyHandler.add(configuration, notation)` is a dependency
      // declaration. `MutableList.add(element)` takes one argument and
      // `MutableList.add(index, element)` takes a number first; neither is a
      // dependency declaration. A two-argument call whose first argument is a
      // string that names no configuration is not one either: it is a list of
      // files, a map entry, a `buildList { add("proguard-rules.pro") }`.
      // A constraint states a version for another declaration; it does not add
      // a dependency to a classpath. This holds for the `add(...)` form exactly
      // as it does for the direct form below.
      if (inConstraints) continue
      if (!inScope) continue
      const [configurationArgument, notationArgument] = arguments_
      if (configurationArgument === undefined || notationArgument === undefined) continue
      const configuration = stringArgument(configurationArgument)
      if (configuration === null) {
        // A number first is `MutableList.add(index, element)`, not a
        // declaration. Anything else is a declaration whose configuration
        // cannot be read, and is reported rather than dropped.
        if (configurationArgument[0]?.type === 'number') continue
        declarations.push({ configuration: '', reason: 'unreadable', text })
        continue
      }
      if (!isConfigurationName(configuration.value) && !isKnownConfigurationName(configuration.value)) continue
      const notation = stringArgument(notationArgument)
      if (notation === null || arguments_.length !== 2) {
        declarations.push({ configuration: configuration.value, reason: 'unreadable', text })
        continue
      }
      declarations.push({
        configuration: configuration.value,
        notation: notation.value,
        reason: 'readable',
        text,
      })
      continue
    }
    if (call.name === KOTLIN_SHORTHAND) {
      // `kotlin("stdlib")` declares the Kotlin standard library, which is
      // packaged into the APK. Its notation is not a Maven coordinate but the
      // name of a Kotlin artifact, so it is reported rather than compared.
      if (!inScope) continue
      declarations.push({ configuration: 'implementation', reason: 'unreadable', text })
      continue
    }
    const configuration = callConfigurationName(call)
    if (configuration === '') {
      // A call on an interpolated string names no configuration this check can
      // read. Inside a dependency block it is a declaration that must be
      // reported.
      if (!inScope) continue
      declarations.push({ configuration: '', reason: 'unreadable', text })
      continue
    }
    if (!isConfigurationName(configuration) && !isKnownConfigurationName(configuration)) {
      // A call whose name is not a configuration this check knows. Inside a
      // dependency block it is a declaration only when it states Maven
      // coordinates — a custom configuration created by the build, for
      // example. Anything else inside the block is ordinary Kotlin: a `Regex`,
      // a `get()`, an `error(...)`.
      if (!inScope) continue
      const coordinates = arguments_
        .map(argument => stringArgument(argument))
        .filter(notation => notation !== null && mavenCoordinate(notation.value) !== null)
      if (coordinates.length === 0) continue
      for (const coordinate of coordinates) {
        declarations.push({ configuration: '', notation: coordinate.value, reason: 'undecided', text })
      }
      continue
    }
    // Outside a dependency context only a decided configuration is a
    // declaration; inside one, any configuration-shaped name is.
    if (!inScope && !isKnownConfigurationName(configuration)) continue
    // A constraint states a version for another declaration; it does not add
    // a dependency to a classpath.
    if (inConstraints) continue
    // The buildscript classpath holds build tools, not shipped artifacts.
    if (inBuildscript) continue
    const notations = arguments_
      .map(argument => stringArgument(argument))
      .filter(notation => notation !== null)
    if (notations.length === 0) {
      declarations.push({ configuration, reason: 'unreadable', text })
      continue
    }
    // A call that also passes an argument this check cannot read — a
    // `project(...)` dependency next to a coordinate, a version catalog entry —
    // is reported rather than half-counted.
    if (notations.length !== arguments_.length) {
      declarations.push({ configuration, reason: 'unreadable', text })
      continue
    }
    // Every coordinate the call states is a dependency.
    for (const notation of notations) {
      declarations.push({ configuration, notation: notation.value, reason: 'readable', text })
    }
  }
  return declarations
}

/**
 * Maven coordinates the Gradle build packages into the shipped App, from every
 * equivalent declaration form.
 * @param {string} source Kotlin DSL build script text.
 * @returns {Array<{coordinate: string, group: string, artifact: string, version: string, dynamic: boolean}>} Runtime declarations.
 */
export function gradleDependencies(source) {
  const dependencies = []
  for (const declaration of gradleDeclarations(source)) {
    if (configurationShips(declaration.configuration) !== 'shipped') continue
    if (declaration.reason !== 'readable' || declaration.notation === undefined) continue
    const dependency = mavenCoordinate(declaration.notation)
    if (dependency === null) continue
    dependencies.push(dependency)
  }
  return dependencies
}

/**
 * One Maven coordinate, and whether this check can state its version.
 *
 * A Gradle coordinate is `group:artifact:version`, and it may carry a
 * classifier (`group:artifact:version:classifier`) and an artifact type
 * (`group:artifact:version@aar`). The version is the third part either way;
 * the classifier and the type are not part of it, so they are stripped before
 * the version is compared. A coordinate without a version has none to compare,
 * and is reported instead of dropped.
 * @param {string} notation The coordinate text.
 * @returns {{coordinate: string, group: string, artifact: string, version: string, dynamic: boolean} | null} The dependency.
 */
function mavenCoordinate(notation) {
  // The artifact type suffix is not part of the version.
  const withoutType = notation.split('@')[0]
  const parts = withoutType.split(':')
  if (parts.length < 3) return null
  const [group, artifact, version] = parts
  if (group === '' || artifact === '' || version === '') return null
  return {
    coordinate: `${group}:${artifact}`,
    group,
    artifact,
    version,
    dynamic: isDynamicGradleVersion(version),
  }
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
  for (const declaration of gradleDeclarations(source)) {
    const ships = configurationShips(declaration.configuration)
    if (ships === 'unshipped') continue
    // A declaration whose configuration this check cannot read at all.
    if (declaration.reason === 'undecided') {
      unreadable.push({ text: declaration.text, reason: 'undecided' })
      continue
    }
    // A coordinate this check cannot state a version for is reported: the
    // declaration is readable, but there is nothing to compare.
    if (declaration.reason !== 'readable' || declaration.notation === undefined) {
      unreadable.push({ text: declaration.text, reason: 'unreadable' })
      continue
    }
    if (mavenCoordinate(declaration.notation) === null) {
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