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
    fun theApplicationInstallsCrashReporting() {
        // Without this call nothing is reported at all, and every other test
        // in this file would still pass.
        val source = sourceText("MobileApplication.kt")
        assertTrue(source.contains("CrashReporting.install(this)"))
    }

    @Test
    fun theConfigurationDoesNotDependOnTheBuildType() {
        // A `if (BuildConfig.DEBUG)` around the hooks would register them in
        // the debug build only, and the behaviour test above would still
        // pass — these unit tests run in the debug variant, where
        // `BuildConfig.DEBUG` is true. What it would not pass is a release
        // build, and a release build is the one whose crash reports have to
        // be scrubbed. The promise made to users is the same in both builds,
        // so the configuration may not vary with the build type.
        //
        // This is a text check and it is the weaker half of this file; the
        // behaviour tests above are what prove the hook scrubs. It is here
        // because a condition on the build type is the one way to break the
        // release behaviour without breaking the behaviour test.
        val source = sourceText("CrashReporting.kt")
        assertFalse(
            "the crash-reporting configuration must not vary with the build type",
            source.contains("BuildConfig.DEBUG"),
        )
    }

    private fun sourceText(file: String): String {
        val relative = "src/main/java/io/github/sayach/dshmobile/$file"
        val paths = listOf(relative, "app/$relative", "apps/mobile/android/app/$relative")
        return generateSequence(File(requireNotNull(System.getProperty("user.dir")))) { it.parentFile }
            .flatMap { base -> paths.asSequence().map { File(base, it) } }
            .first { it.isFile }.readText()
    }
}
