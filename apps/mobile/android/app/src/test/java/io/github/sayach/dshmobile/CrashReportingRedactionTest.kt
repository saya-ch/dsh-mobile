package io.github.sayach.dshmobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * What the crash report is allowed to contain.
 *
 * These run on the JVM rather than a device, so they cover the redaction rules
 * only — the rules that decide whether an account name or a pairing token
 * leaves the phone.
 */
class CrashReportingRedactionTest {
    @Test
    fun reducesALocalPathToItsFileName() {
        assertEquals(
            "devices.json",
            CrashReporting.redactLocalPaths("/data/data/io.github.sayach.dshmobile/files/devices.json"),
        )
        assertEquals("base.apk", CrashReporting.redactLocalPaths("/data/app/~~abc==/base.apk"))
    }

    @Test
    fun reducesAPathWhoseAccountNameContainsASpace() {
        // The general rules stop at whitespace, so the home rule has to run
        // first; otherwise the account name is exactly what survives.
        val scrubbed = CrashReporting.redactLocalPaths("C:\\Users\\Alice Smith\\AppData\\Roaming\\devices.json")
        assertEquals("devices.json", scrubbed)

        val shared = CrashReporting.redactLocalPaths("/storage/emulated/0/Download/My Photos/holiday.jpg")
        assertEquals("holiday.jpg", shared)
    }

    @Test
    fun reducesEverySharedStorageRoot() {
        // `/sdcard` is the same volume as `/storage`, reached by another name.
        assertEquals("holiday.jpg", CrashReporting.redactLocalPaths("/sdcard/Download/My Photos/holiday.jpg"))
        assertEquals("a.jpg", CrashReporting.redactLocalPaths("/sdcard/DCIM/Camera/a.jpg"))
    }

    @Test
    fun reducesAFileUrlWithoutManglingIt() {
        // The drive rule would read the `e:/` inside `file://` as a drive.
        assertEquals("thing.js", CrashReporting.redactLocalPaths("file:///data/data/io.github.sayach.dshmobile/files/thing.js"))
    }

    @Test
    fun keepsTheTextAroundAPath() {
        assertEquals(
            "Could not open 'x.json'.",
            CrashReporting.redactLocalPaths("Could not open '/data/user/0/files/x.json'."),
        )
    }

    @Test
    fun takesTheCredentialOutOfAUrl() {
        // A rejected handshake quotes the URL it used, token and all.
        val scrubbed = CrashReporting.redactLocalPaths("pairing failed for https://host:3080/pair?token=secret")
        assertFalse(scrubbed, scrubbed.contains("secret"))
        assertTrue(scrubbed, scrubbed.contains("[redacted-url]"))
    }

    @Test
    fun leavesOrdinaryTextAlone() {
        assertEquals("dsh-mobile started", CrashReporting.redactLocalPaths("dsh-mobile started"))
    }
}
