import { describe, expect, it } from 'vitest'

const checker: {
  auditNotices: (input: {
    manifest: { dependencies?: Record<string, string>, files?: readonly string[] }
    notices: string
    gradle: string
    csproj: string
  }) => { problems: string[], checked: { npm: number, android: number, windows: number } }
  gradleDependencies: (source: string) => Array<{ coordinate: string, group: string, artifact: string, version: string, dynamic: boolean }>
  unreadableGradleDeclarations: (source: string) => string[]
  packageReferences: (source: string) => Array<{ name: string, version: string, dynamic: boolean }>
  unreadablePackageReferences: (source: string) => string[]
} = await import(new URL('../scripts/check-third-party-notices.mjs', import.meta.url).href)

const manifest = {
  dependencies: { '@noble/hashes': '2.4.0' },
  files: ['THIRD_PARTY_NOTICES.md', 'FUNNEL_THIRD_PARTY_LICENSES.txt'],
}

/** One npm paragraph plus one Android paragraph and one Windows paragraph, in the notices' own style. */
function notices(sentryAndroid: string, sentryDotNet: string): string {
  return [
    'The npm package declares direct runtime dependencies on [@noble/hashes](https://github.com/paulmillr/noble-hashes) `2.4.0`.',
    '',
    `The Android App runtime contains [Sentry Android](https://github.com/getsentry/sentry-java) \`sentry-android-core\` \`${sentryAndroid}\`.`,
    '',
    `The Windows client references [Sentry for .NET](https://github.com/getsentry/sentry-dotnet) \`${sentryDotNet}\` (MIT License).`,
  ].join('\r\n')
}

function gradle(...declarations: string[]): string {
  return ['dependencies {', ...declarations.map(line => `    ${line}`), '}'].join('\r\n')
}

function csproj(...references: string[]): string {
  return ['<Project Sdk="Microsoft.NET.Sdk">', '  <ItemGroup>', ...references.map(line => `    ${line}`), '  </ItemGroup>', '</Project>'].join('\r\n')
}

describe('third-party notices check for native dependency pins', () => {
  it('passes when every shipped pin is stated as inline code in its own paragraph', () => {
    const result = checker.auditNotices({
      manifest,
      notices: notices('8.67.0', '7.1.0'),
      gradle: gradle('implementation("io.sentry:sentry-android-core:8.67.0")'),
      csproj: csproj('<PackageReference Include="Sentry" Version="7.1.0" />'),
    })
    expect(result.problems).toEqual([])
    expect(result.checked).toEqual({ npm: 1, android: 1, windows: 1 })
  })

  it('fails a drifted Gradle pin and names the artifact that drifted', () => {
    const result = checker.auditNotices({
      manifest,
      notices: notices('8.66.0', '7.1.0'),
      gradle: gradle('implementation("io.sentry:sentry-android-core:8.67.0")'),
      csproj: csproj(),
    })
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain('io.sentry:sentry-android-core')
    expect(result.problems[0]).toContain('8.67.0')
  })

  it('fails a drifted Windows package pin', () => {
    const result = checker.auditNotices({
      manifest,
      notices: notices('8.67.0', '7.0.0'),
      gradle: gradle(),
      csproj: csproj('<PackageReference Include="Sentry" Version="7.1.0" />'),
    })
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain('Sentry')
    expect(result.problems[0]).toContain('7.1.0')
  })

  it('fails a shipped dependency the notices never name', () => {
    const result = checker.auditNotices({
      manifest,
      notices: notices('8.67.0', '7.1.0'),
      gradle: gradle('implementation("androidx.webkit:webkit:1.18.0")'),
      csproj: csproj(),
    })
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain('androidx.webkit:webkit')
  })

  it('does not require a notices entry for test-only dependencies', () => {
    const result = checker.auditNotices({
      manifest,
      notices: notices('8.67.0', '7.1.0'),
      gradle: gradle(
        'implementation("io.sentry:sentry-android-core:8.67.0")',
        'testImplementation("junit:junit:4.13.2")',
        'androidTestImplementation("org.json:json:20260814")',
        'compileOnly("com.example:only-at-compile-time:1.0.0")',
      ),
      csproj: csproj('<PackageReference Include="Sentry" Version="7.1.0" />'),
    })
    expect(result.problems).toEqual([])
    expect(result.checked.android).toBe(1)
  })

  it('accepts a build-time version without crashing on the interpolation', () => {
    const source = gradle('implementation("org.rustls:rustls-platform-verifier:${shim.groupValues[1]}")')
    expect(checker.gradleDependencies(source)).toEqual([
      { coordinate: 'org.rustls:rustls-platform-verifier', group: 'org.rustls', artifact: 'rustls-platform-verifier', version: '${shim.groupValues[1]}', dynamic: true },
    ])
    expect(checker.auditNotices({ manifest, notices: notices('8.67.0', '7.1.0'), gradle: source, csproj: csproj() }).problems).toEqual([])
  })

  it('reads the shipped configurations and every MSBuild package reference', () => {
    expect(checker.gradleDependencies(gradle(
      'implementation("a.b:c:1.0.0")',
      'api("a.b:d:2.0.0")',
      'runtimeOnly("a.b:e:3.0.0")',
      'debugImplementation("a.b:f:4.0.0")',
      'testImplementation("a.b:g:5.0.0")',
    )).map(dependency => dependency.artifact)).toEqual(['c', 'd', 'e'])
    expect(checker.packageReferences(csproj(
      '<PackageReference Include="Microsoft.Web.WebView2" Version="1.0.3124.44" />',
      '<PackageReference Version="7.1.0" Include="Sentry" />',
    ))).toEqual([
      { name: 'Microsoft.Web.WebView2', version: '1.0.3124.44', dynamic: false },
      { name: 'Sentry', version: '7.1.0', dynamic: false },
    ])
  })

  it('treats a NuGet SemVer 2 build-metadata version as an exact pin, not a dynamic one', () => {
    // `+` is Gradle's dynamic-range marker but SemVer 2 build metadata for NuGet:
    // skipping it would silently stop checking that package.
    const [reference] = checker.packageReferences(csproj('<PackageReference Include="Sentry" Version="7.1.0+build.5" />'))
    expect(reference).toEqual({ name: 'Sentry', version: '7.1.0+build.5', dynamic: false })
    const result = checker.auditNotices({
      manifest,
      notices: notices('8.67.0', '7.1.0'),
      gradle: gradle(),
      csproj: csproj('<PackageReference Include="Sentry" Version="7.1.0+build.5" />'),
    })
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain('7.1.0+build.5')
  })

  it('still treats Gradle dynamic ranges as dynamic', () => {
    expect(checker.gradleDependencies(gradle(
      'implementation("a.b:c:1.+")',
      'implementation("a.b:d:[1.0,2.0)")',
      'implementation("a.b:e:${resolvedVersion}")',
    )).map(dependency => dependency.dynamic)).toEqual([true, true, true])
    expect(checker.auditNotices({
      manifest,
      notices: notices('8.67.0', '7.1.0'),
      gradle: gradle('implementation("a.b:c:1.+")', 'implementation("a.b:d:[1.0,2.0)")'),
      csproj: csproj(),
    }).problems).toEqual([])
  })

  it('reports a shipped declaration whose version it cannot read instead of passing it silently', () => {
    const source = gradle(
      'implementation(group = "a.b", name = "c", version = "1.0.0")',
      'implementation(libs.some.catalog)',
      'testImplementation(libs.other.catalog)',
    )
    expect(checker.gradleDependencies(source)).toEqual([])
    expect(checker.unreadableGradleDeclarations(source)).toEqual([
      'implementation(group = "a.b", name = "c", version = "1.0.0")',
      'implementation(libs.some.catalog)',
    ])
    const result = checker.auditNotices({ manifest, notices: notices('8.67.0', '7.1.0'), gradle: source, csproj: csproj() })
    expect(result.problems).toHaveLength(2)
    for (const problem of result.problems) expect(problem).toContain('cannot statically read this Android dependency declaration')
  })

  it('reads an add("configuration", notation) declaration instead of skipping it', () => {
    // `add(...)` packages the artifact exactly like the direct form. It used to be
    // skipped because only `configuration("...")` was recognized, so the artifact
    // shipped uncredited and unmentioned by the check.
    const source = gradle(
      'add("implementation", "androidx.webkit:webkit:1.18.0")',
      'add("releaseImplementation", "com.google.zxing:core:3.5.4")',
    )
    expect(checker.gradleDependencies(source)).toEqual([
      { coordinate: 'androidx.webkit:webkit', group: 'androidx.webkit', artifact: 'webkit', version: '1.18.0', dynamic: false },
      { coordinate: 'com.google.zxing:core', group: 'com.google.zxing', artifact: 'core', version: '3.5.4', dynamic: false },
    ])
    expect(checker.unreadableGradleDeclarations(source)).toEqual([])
    const result = checker.auditNotices({
      manifest,
      notices: notices('8.67.0', '7.1.0'),
      gradle: source,
      csproj: csproj(),
    })
    expect(result.problems).toEqual([
      expect.stringContaining('androidx.webkit:webkit'),
      expect.stringContaining('com.google.zxing:core'),
    ])
    expect(result.checked.android).toBe(2)
    // A version the build resolves itself is dynamic in the `add(...)` form too.
    expect(checker.gradleDependencies(gradle('add("implementation", "a.b:c:${resolvedVersion}")'))[0]).toMatchObject({ dynamic: true })
  })

  it('reports an add(...) declaration it cannot read instead of dropping it silently', () => {
    const source = gradle(
      'add("implementation", libs.some.catalog)',
      'add("implementation", platform("a.b:c:1.0.0"))',
      'add(configurationName, "a.b:c:1.0.0")',
      'add("implementationn", "a.b:typo:1.0.0")',
      'add("testImplementation", "junit:junit:4.13.2")',
    )
    // The typo names no configuration this check knows, so it is reported
    // rather than assumed unshipped.
    expect(checker.gradleDependencies(source)).toEqual([])
    expect(checker.unreadableGradleDeclarations(source)).toEqual([
      'add("implementation", libs.some.catalog)',
      'add("implementation", platform("a.b:c:1.0.0"))',
      'add(configurationName, "a.b:c:1.0.0")',
      'add("implementationn", "a.b:typo:1.0.0")',
    ])
    const result = checker.auditNotices({ manifest, notices: notices('8.67.0', '7.1.0'), gradle: source, csproj: csproj() })
    expect(result.problems).toHaveLength(4)
    for (const problem of result.problems) {
      expect(problem).toMatch(/cannot statically read this Android dependency declaration|declared in a configuration this check cannot decide on/u)
    }
  })

  it('reads every equivalent Kotlin DSL spelling of a dependency declaration', () => {
    // These are the same API and the same packaging. Only the first spelling
    // used to be recognized, so the others escaped the check in silence.
    const spellings = [
      'implementation("androidx.webkit:webkit:1.18.0")',
      'dependencies.implementation("androidx.webkit:webkit:1.18.0")',
      '"implementation"("androidx.webkit:webkit:1.18.0")',
      'add("implementation", "androidx.webkit:webkit:1.18.0")',
      'dependencies.add("implementation", "androidx.webkit:webkit:1.18.0")',
    ]
    for (const spelling of spellings) {
      const source = gradle(spelling)
      expect(checker.gradleDependencies(source).map(dependency => dependency.coordinate), spelling).toEqual(['androidx.webkit:webkit'])
      expect(checker.unreadableGradleDeclarations(source), spelling).toEqual([])
      const result = checker.auditNotices({ manifest, notices: notices('8.67.0', '7.1.0'), gradle: source, csproj: csproj() })
      expect(result.problems, spelling).toEqual([expect.stringContaining('androidx.webkit:webkit')])
      expect(result.checked.android, spelling).toBe(1)
    }
  })

  it('reads a declaration that shares a line with other syntax or with another declaration', () => {
    // One line as one declaration loses declarations: the second one here used
    // to be the only one read.
    const sameLine = gradle('implementation("a.b:c:1.0.0"); implementation("a.b:d:2.0.0")')
    expect(checker.gradleDependencies(sameLine).map(dependency => dependency.coordinate)).toEqual(['a.b:c', 'a.b:d'])
    expect(checker.unreadableGradleDeclarations(sameLine)).toEqual([])
    // A declaration behind other syntax on its line used to be invisible too.
    const nested = gradle('if (true) { implementation("a.b:c:1.0.0") }')
    expect(checker.gradleDependencies(nested).map(dependency => dependency.coordinate)).toEqual(['a.b:c'])
    expect(checker.unreadableGradleDeclarations(nested)).toEqual([])
  })

  it('reports a dependency declared in a variant that is not the published one', () => {
    // `freeImplementation` reaches the free flavor's APK, not the release APK
    // that is published. It must not be counted as shipped, and it must not
    // vanish either.
    const source = gradle('freeImplementation("a.b:c:1.0.0")')
    expect(checker.gradleDependencies(source)).toEqual([])
    expect(checker.unreadableGradleDeclarations(source)).toEqual(['freeImplementation("a.b:c:1.0.0")'])
    const result = checker.auditNotices({ manifest, notices: notices('8.67.0', '7.1.0'), gradle: source, csproj: csproj() })
    expect(result.problems).toEqual([expect.stringContaining('declared in a configuration this check cannot decide on')])
  })

  it('does not report a call that only looks like a dependency declaration', () => {
    // `MutableList.add(element)` and `MutableList.add(index, element)` are not
    // dependency declarations. Reporting them would turn a working build
    // script red, which is worse than the gap this check closes.
    const source = [
      'val extraProguard = buildList {',
      '    add("proguard-rules.pro")',
      '}',
      'add("proguard-android-optimize.txt")',
      'add(0, "first")',
      'packaging.jniLibs.keepDebugSymbols.add("**/libdsh_mobile_iroh_android_transport.so")',
    ].join('\n')
    expect(checker.gradleDependencies(source)).toEqual([])
    expect(checker.unreadableGradleDeclarations(source)).toEqual([])
    const result = checker.auditNotices({ manifest, notices: notices('8.67.0', '7.1.0'), gradle: source, csproj: csproj() })
    expect(result.problems).toEqual([])
    expect(result.checked.android).toBe(0)
  })

  it('reads a dependency declared with a dependencies receiver outside a dependencies block', () => {
    // `dependencies.add(...)` names the handler, so it is a declaration wherever
    // it appears. A bare `add(...)` that names no configuration is some other
    // object's `add` and is not one.
    const source = 'dependencies.add("implementation", "androidx.webkit:webkit:1.18.0")'
    expect(checker.gradleDependencies(source).map(dependency => dependency.coordinate)).toEqual(['androidx.webkit:webkit'])
    expect(checker.unreadableGradleDeclarations(source)).toEqual([])
    const other = 'add("proguard-rules.pro", "second")'
    expect(checker.gradleDependencies(other)).toEqual([])
    expect(checker.unreadableGradleDeclarations(other)).toEqual([])
  })

  it('counts a release-variant configuration as shipped and still skips test, debug and compile-only ones', () => {
    // `releaseImplementation`/`releaseApi`/`releaseRuntimeOnly` add to the release
    // variant, which is the APK that is published; the other variant-only and
    // compile-time configurations do not reach it.
    const source = gradle(
      'releaseImplementation("io.sentry:sentry-android-core:8.67.0")',
      'releaseApi("a.b:release-api:2.0.0")',
      'releaseRuntimeOnly("a.b:release-runtime:3.0.0")',
      'releaseCompileOnly("a.b:release-compile-only:4.0.0")',
      'debugImplementation("a.b:debug-only:5.0.0")',
      'testImplementation("a.b:test-only:6.0.0")',
    )
    expect(checker.gradleDependencies(source).map(dependency => dependency.coordinate)).toEqual([
      'io.sentry:sentry-android-core',
      'a.b:release-api',
      'a.b:release-runtime',
    ])
    expect(checker.unreadableGradleDeclarations(source)).toEqual([])
    const credited = checker.auditNotices({
      manifest,
      notices: notices('8.67.0', '7.1.0'),
      gradle: gradle('releaseImplementation("io.sentry:sentry-android-core:8.67.0")'),
      csproj: csproj(),
    })
    expect(credited.problems).toEqual([])
    expect(credited.checked.android).toBe(1)
    const drifted = checker.auditNotices({
      manifest,
      notices: notices('8.66.0', '7.1.0'),
      gradle: gradle('releaseImplementation("io.sentry:sentry-android-core:8.67.0")'),
      csproj: csproj(),
    })
    expect(drifted.problems).toEqual([expect.stringContaining('io.sentry:sentry-android-core 8.67.0')])
  })

  it('accepts a version stated inside the same inline-code span as the artifact', () => {
    const paired = [
      'The npm package declares direct runtime dependencies on [@noble/hashes](https://github.com/paulmillr/noble-hashes) `2.4.0`.',
      '',
      'The Android App runtime contains `sentry-android-core 8.67.0` for crash reporting.',
      '',
      'The Windows client references [Sentry for .NET](https://github.com/getsentry/sentry-dotnet) `Sentry 7.1.0` (MIT License).',
    ].join('\r\n')
    const result = checker.auditNotices({
      manifest,
      notices: paired,
      gradle: gradle('implementation("io.sentry:sentry-android-core:8.67.0")'),
      csproj: csproj('<PackageReference Include="Sentry" Version="7.1.0" />'),
    })
    expect(result.problems).toEqual([])
  })

  it('does not let a shared label credit a dependency its paragraph never names', () => {
    // `core` is both zxing's artifact and the last segment of `androidx.core`,
    // and both pins read 3.5.4 here: only the paragraph's own name may credit it.
    const result = checker.auditNotices({
      manifest,
      notices: [
        'The npm package declares direct runtime dependencies on [@noble/hashes](https://github.com/paulmillr/noble-hashes) `2.4.0`.',
        '',
        'The Android App runtime contains [AndroidX Core](https://developer.android.com/jetpack/androidx/releases/core) `3.5.4`.',
      ].join('\r\n'),
      gradle: gradle(
        'implementation("androidx.core:core-ktx:3.5.4")',
        'implementation("com.google.zxing:core:3.5.4")',
      ),
      csproj: csproj(),
    })
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain('com.google.zxing:core')
  })

  it('still credits a library the notices name the way its upstream project does', () => {
    const named = [
      'The npm package declares direct runtime dependencies on [@noble/hashes](https://github.com/paulmillr/noble-hashes) `2.4.0`.',
      '',
      'The Android App runtime contains [AndroidX Core](https://developer.android.com/jetpack/androidx/releases/core) `1.15.0`, [AndroidX WebKit](https://developer.android.com/jetpack/androidx/releases/webkit) `1.18.0`, [ZXing Core](https://github.com/zxing/zxing) `3.5.4` and `sentry-android-core` `8.67.0`.',
    ].join('\r\n')
    const result = checker.auditNotices({
      manifest,
      notices: named,
      gradle: gradle(
        'implementation("androidx.core:core-ktx:1.15.0")',
        'implementation("androidx.webkit:webkit:1.18.0")',
        'implementation("com.google.zxing:core:3.5.4")',
        'implementation("io.sentry:sentry-android-core:8.67.0")',
      ),
      csproj: csproj(),
    })
    expect(result.problems).toEqual([])
  })

  it('does not let a version that another library already lists credit a bumped pin', () => {
    // The Android paragraph states four libraries' versions in one block. A bump
    // to a version that already appears there for another library must fail, or
    // every such bump would pass silently.
    const shared = [
      'The npm package declares direct runtime dependencies on [@noble/hashes](https://github.com/paulmillr/noble-hashes) `2.4.0`.',
      '',
      'The Android App runtime contains [AndroidX Core](https://developer.android.com/jetpack/androidx/releases/core) `1.15.0`, [AndroidX WebKit](https://developer.android.com/jetpack/androidx/releases/webkit) `1.18.0`, [ZXing Core](https://github.com/zxing/zxing) `3.5.4` and `sentry-android-core` `8.67.0`.',
    ].join('\r\n')
    const drifted: ReadonlyArray<readonly [string, string]> = [
      ['com.google.zxing:core', '1.18.0'],
      ['androidx.core:core-ktx', '1.18.0'],
      ['androidx.webkit:webkit', '3.5.4'],
      ['io.sentry:sentry-android-core', '1.15.0'],
    ]
    for (const [coordinate, version] of drifted) {
      const result = checker.auditNotices({
        manifest,
        notices: shared,
        gradle: gradle(
          'implementation("androidx.core:core-ktx:1.15.0")',
          'implementation("androidx.webkit:webkit:1.18.0")',
          'implementation("com.google.zxing:core:3.5.4")',
          'implementation("io.sentry:sentry-android-core:8.67.0")',
          `implementation("${coordinate}:${version}")`,
        ),
        csproj: csproj(),
      })
      expect(result.problems, coordinate).toEqual([expect.stringContaining(coordinate)])
      expect(result.problems[0]).toContain(version)
    }
  })

  it('does not let a Windows package take the version another package lists in the same paragraph', () => {
    const both = [
      'The npm package declares direct runtime dependencies on [@noble/hashes](https://github.com/paulmillr/noble-hashes) `2.4.0`.',
      '',
      'The Windows client references [Microsoft.Web.WebView2](https://www.nuget.org/packages/Microsoft.Web.WebView2) `1.0.3124.44` and [Sentry for .NET](https://github.com/getsentry/sentry-dotnet) `7.1.0` (MIT License).',
    ].join('\r\n')
    const result = checker.auditNotices({
      manifest,
      notices: both,
      gradle: gradle(),
      csproj: csproj(
        '<PackageReference Include="Microsoft.Web.WebView2" Version="7.1.0" />',
        '<PackageReference Include="Sentry" Version="7.1.0" />',
      ),
    })
    expect(result.problems).toEqual([expect.stringContaining('Microsoft.Web.WebView2')])
  })

  it('requires the version as a whole inline-code token, not a substring', () => {
    const cases = [
      ['`8.67.0.0`', '8.67.0'],
      ['`8.67`', '8.67.0'],
      ['`8.67.0-beta`', '8.67.0'],
    ]
    for (const [stated, pinned] of cases) {
      const result = checker.auditNotices({
        manifest,
        notices: [
          'The npm package declares direct runtime dependencies on [@noble/hashes](https://github.com/paulmillr/noble-hashes) `2.4.0`.',
          '',
          `The Android App runtime contains \`sentry-android-core\` ${stated}.`,
        ].join('\r\n'),
        gradle: gradle(`implementation("io.sentry:sentry-android-core:${pinned}")`),
        csproj: csproj(),
      })
      expect(result.problems, `${stated} must not satisfy ${pinned}`).toHaveLength(1)
      expect(result.problems[0]).toContain('io.sentry:sentry-android-core')
    }
  })

  it('reads a package version stated as a <Version> child element or a VersionOverride attribute', () => {
    const element = '<PackageReference Include="Sentry"><Version>7.1.0</Version></PackageReference>'
    const override = '<PackageReference Include="Sentry" VersionOverride="7.1.0" />'
    expect(checker.packageReferences(csproj(element))).toEqual([{ name: 'Sentry', version: '7.1.0', dynamic: false }])
    expect(checker.packageReferences(csproj(override))).toEqual([{ name: 'Sentry', version: '7.1.0', dynamic: false }])
    expect(checker.unreadablePackageReferences(csproj(element, override))).toEqual([])
    for (const reference of [element, override]) {
      const result = checker.auditNotices({
        manifest,
        notices: notices('8.67.0', '7.1.0'),
        gradle: gradle(),
        csproj: csproj(reference.replace('7.1.0', '9.9.9')),
      })
      expect(result.problems).toHaveLength(1)
      expect(result.problems[0]).toContain('Sentry 9.9.9')
    }
  })

  it('reports a package reference whose version it cannot read instead of counting one package less', () => {
    // A reference left for Central Package Management states no version here, so
    // this check cannot compare it; skipping it would make the client look checked.
    const source = csproj('<PackageReference Include="Sentry" />')
    expect(checker.packageReferences(source)).toEqual([])
    expect(checker.unreadablePackageReferences(source)).toEqual(['<PackageReference Include="Sentry" />'])
    // An `Update` element only overrides a package declared elsewhere.
    expect(checker.unreadablePackageReferences(csproj('<PackageReference Update="Sentry" VersionOverride="7.1.0" />'))).toEqual([])
    const result = checker.auditNotices({ manifest, notices: notices('8.67.0', '7.1.0'), gradle: gradle(), csproj: source })
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain('cannot statically read the version')
    expect(result.problems[0]).toContain('Sentry')
  })

  it('ignores a commented-out declaration instead of demanding a credit for it', () => {
    const commented = [
      'dependencies {',
      '    implementation("io.sentry:sentry-android-core:8.67.0")',
      '    /*',
      '    implementation("com.example:hidden:1.0.0")',
      '    */',
      '    // implementation("com.example:also-hidden:2.0.0")',
      '}',
    ].join('\r\n')
    expect(checker.gradleDependencies(commented).map(dependency => dependency.coordinate)).toEqual(['io.sentry:sentry-android-core'])
    expect(checker.unreadableGradleDeclarations(commented)).toEqual([])
    const project = csproj('<!-- <PackageReference Include="Hidden" Version="1.0.0" /> -->', '<PackageReference Include="Sentry" Version="7.1.0" />')
    expect(checker.packageReferences(project)).toEqual([{ name: 'Sentry', version: '7.1.0', dynamic: false }])
  })
})
