package io.github.sayach.dshmobile

import io.sentry.Hint
import io.sentry.SentryEvent
import io.sentry.android.core.SentryAndroidOptions
import io.sentry.protocol.Request
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The crash-reporting configuration, exercised through the real SDK.
 *
 * `install` calls `SentryAndroid.init`, which needs a device, but the options
 * it hands to the SDK are built by `configureOptions`, and the SDK stores a
 * hook in a plain field: a second registration silently replaces the first.
 * So these tests build the options, read the hook back and run it — a change
 * that stops scrubbing, adds a second unsanitised hook or raises the sampling
 * rate all fail here rather than passing a text search.
 *
 * Three things cannot be reached from a JVM test and are pinned structurally
 * instead: that `install` wires the configuration, that `MobileApplication`
 * calls `install`, and that neither depends on the build type. The structural
 * checks are the weaker half of this file; their known blind spots are written
 * next to them.
 */
class CrashReportingWiringTest {
    private val options: SentryAndroidOptions by lazy {
        SentryAndroidOptions().also { CrashReporting.configureOptions(it) }
    }

    @Test
    fun theRegisteredEventHookActuallyScrubs() {
        // The hook the SDK will call, taken from the options the SDK will use.
        val beforeSend = options.beforeSend
        assertNotNull("no event hook was registered", beforeSend)

        val event = SentryEvent().apply {
            serverName = "pixel-7"
            request = Request().apply { url = "https://host:3080/pair?token=secret" }
        }

        val scrubbed = beforeSend!!.execute(event, Hint())

        assertNotNull(scrubbed)
        assertNull(scrubbed!!.serverName)
        assertEquals("https://host:3080/pair", scrubbed.request?.url)
    }

    @Test
    fun theRegisteredTransactionHookDropsEveryTransaction() {
        // Whatever the sampling rate is set to, a transaction must not leave:
        // it is named after the request it measured, so its name alone carries
        // the pairing token.
        val beforeSendTransaction = options.beforeSendTransaction
        assertNotNull("no transaction hook was registered", beforeSendTransaction)

        assertNull(
            beforeSendTransaction!!.execute(
                io.sentry.protocol.SentryTransaction(
                    "GET https://host:3080/pair?token=secret",
                    0.0,
                    1.0,
                    emptyList(),
                    emptyMap(),
                    io.sentry.protocol.TransactionInfo("url"),
                ),
                Hint(),
            ),
        )
    }

    @Test
    fun performanceSamplingStaysOff() {
        // The hook is the guard; this is the setting it guards. Both have to
        // stay for the report to remain an error stack and nothing else.
        assertEquals(0.0, options.tracesSampleRate!!, 0.0)
    }

    @Test
    fun everyHookIsRegisteredExactlyOnceAndInsideTheConfiguration() {
        // `SentryOptions.setBeforeSend` is a plain field assignment, so a
        // second registration — wherever it is written — replaces the scrub
        // and the event leaves unsanitised. `theRegisteredEventHookActuallyScrubs`
        // catches a duplicate *inside* `configureOptions`; this catches one
        // written anywhere else in the file, which the behaviour test cannot
        // see because it only calls `configureOptions`.
        val source = sourceText("CrashReporting.kt")
        val body = bodyOf(source, "internal fun configureOptions(")

        assertEquals(1, source.countOf("options.setBeforeSend {"))
        assertEquals(1, source.countOf("options.setBeforeSendTransaction {"))
        assertTrue(body.contains("options.setBeforeSend {"))
        assertTrue(body.contains("options.setBeforeSendTransaction {"))
    }

    @Test
    fun theConfigurationIsStraightLine() {
        // Every setting has to be applied on every launch. A branch inside
        // `configureOptions` is how one of them stops being applied in one
        // build — the shape the build-type test below is looking for, before
        // it even has to name the condition.
        val body = bodyOf(sourceText("CrashReporting.kt"), "internal fun configureOptions(")
        // The release string is the one legitimate use of a generated field:
        // it names the version, not the build type.
        val withoutRelease = body.replace("BuildConfig.VERSION_NAME", "")
        for (token in listOf("if (", "when (", "?:", "&&", "||", "BuildConfig")) {
            assertFalse(
                "configureOptions must apply every setting unconditionally; found \"$token\"",
                withoutRelease.contains(token),
            )
        }
    }

    @Test
    fun theConfigurationDoesNotDependOnTheBuildType() {
        // A `if (BuildConfig.DEBUG)` around the hooks would register them in
        // the debug build only, and the behaviour tests above would still
        // pass — these unit tests run in the debug variant, where
        // `BuildConfig.DEBUG` is true. What it would not pass is a release
        // build, and a release build is the one whose crash reports have to
        // be scrubbed.
        //
        // The check names the common spellings of "this is a debug build",
        // because there is more than one: AGP's `BuildConfig` also carries
        // `BUILD_TYPE`, and the debug flag is also reachable from
        // `ApplicationInfo.FLAG_DEBUGGABLE`, from a helper such as
        // `isDebugBuild()`, or from `BuildConfig` in any other field.
        //
        // Known blind spots, so the next reader does not over-trust this:
        // - a condition whose name is spelled some other way entirely (for
        //   example a boolean read from a generated field this list does not
        //   name) would pass this check;
        // - a condition on a numeric literal (`flags and 2`) would pass this
        //   check — but it would still need a branch in one of the two bodies,
        //   which `theConfigurationIsStraightLine` and
        //   `theApplicationInstallsCrashReporting` reject;
        // - a condition decided in another file and passed in as an argument
        //   would change the `install(this)` call site, which
        //   `theApplicationInstallsCrashReporting` pins.
        // The behaviour tests are what prove the hook scrubs; this test only
        // narrows the ways the release build can differ.
        val source = sourceText("CrashReporting.kt")
        // `options.release` names the version, and that is the only generated
        // field this file may read.
        val withoutRelease = source.replace("BuildConfig.VERSION_NAME", "")
        for (token in listOf(
            "buildconfig",
            "build_type",
            "debuggable",
            "applicationinfo",
            "isdebugbuild",
        )) {
            assertFalse(
                "the crash-reporting configuration must not vary with the build type; found \"$token\"",
                withoutRelease.lowercase().contains(token),
            )
        }
    }

    @Test
    fun theApplicationInstallsCrashReporting() {
        // Without this call nothing is reported at all, and every other test
        // in this file would still pass. The call also has to be
        // unconditional: a guard here turns reporting off in the build that
        // needs it, and the guard would live outside the file the build-type
        // test above reads.
        val source = sourceText("MobileApplication.kt")
        val onCreate = bodyOf(source, "override fun onCreate()")
        assertTrue(onCreate.contains("CrashReporting.install(this)"))
        val lowered = onCreate.lowercase()
        for (token in listOf("if (", "when (", "?:", "&&", "||", "buildconfig", "debuggable", "applicationinfo")) {
            assertFalse(
                "install must be called unconditionally in onCreate; found \"$token\"",
                lowered.contains(token),
            )
        }
    }

    @Test
    fun theProguardUuidChainLinksTheBuildFileToTheManifest() {
        // A release stack is obfuscated, and only the R8 mapping uploaded
        // under this build's UUID makes it readable again. The UUID travels
        // build file → manifest placeholder → SDK, and every link has to name
        // the same placeholder, or the event carries an empty UUID while the
        // mapping upload matches nothing.
        //
        // This is a link-existence test, not an end-to-end deobfuscation
        // proof: it cannot show that the uploaded mapping was built from the
        // same inputs, that the variant file named the right variant, or that
        // a release stack resolves. Those are release-pipeline facts no JVM
        // test can reach; what fails here is a rename on one side of the chain
        // that would silently break the other.
        val gradle = projectFileText(
            "build.gradle.kts",
            "app/build.gradle.kts",
            "apps/mobile/android/app/build.gradle.kts",
        )
        val manifest = projectFileText(
            "src/main/AndroidManifest.xml",
            "app/src/main/AndroidManifest.xml",
            "apps/mobile/android/app/src/main/AndroidManifest.xml",
        )
        // The placeholder the build fills and the manifest reads.
        assertTrue(gradle.contains("manifestPlaceholders[\"sentryProguardUuid\"]"))
        assertTrue(manifest.contains("android:value=\"\${sentryProguardUuid}\""))
        // The meta-data name the SDK reads, as `CrashReporting.kt` documents.
        assertTrue(manifest.contains("android:name=\"io.sentry.proguard-uuid\""))
        assertTrue(sourceText("CrashReporting.kt").contains("io.sentry.proguard-uuid"))
        // The UUID file is named after the variant being built, so the two
        // packages of a release do not share one mapping.
        assertTrue(gradle.contains("sentry-proguard-uuid-\${proguardUuidVariant.get()}.txt"))
        assertTrue(gradle.contains("providers.gradleProperty(\"sentryProguardVariant\")"))
    }

    /**
     * The body of the first function after [signature], braces included.
     *
     * Braces inside string templates are balanced, so counting braces finds
     * the end of the body without a parser.
     */
    private fun bodyOf(source: String, signature: String): String {
        val start = source.indexOf(signature)
        assertTrue("$signature not found", start >= 0)
        val open = source.indexOf('{', start)
        assertTrue("$signature has no body", open >= 0)
        var depth = 0
        for (index in open until source.length) {
            when (source[index]) {
                '{' -> depth++
                '}' -> {
                    depth--
                    if (depth == 0) return source.substring(open, index + 1)
                }
            }
        }
        error("unbalanced braces after $signature")
    }

    private fun String.countOf(needle: String): Int = split(needle).size - 1

    private fun sourceText(file: String): String {
        val relative = "src/main/java/io/github/sayach/dshmobile/$file"
        return projectFileText(relative, "app/$relative", "apps/mobile/android/app/$relative")
    }

    /**
     * The same climb `sourceText` does, for files that do not live under
     * `src/main/java/...`: the first candidate that exists wins, so the test
     * runs wherever Gradle sets `user.dir` for the module.
     */
    private fun projectFileText(vararg candidates: String): String =
        generateSequence(File(requireNotNull(System.getProperty("user.dir")))) { it.parentFile }
            .flatMap { base -> candidates.asSequence().map { File(base, it) } }
            .first { it.isFile }.readText()
}
