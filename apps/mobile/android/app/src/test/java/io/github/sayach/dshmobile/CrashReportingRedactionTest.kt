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
    fun reducesAPathWhoseDirectoryContainsASpace() {
        // The rules stop at whitespace unless they are told otherwise, so each
        // used to leave the account name behind.
        assertEquals("x.js", CrashReporting.redactLocalPaths("file:///C:/Users/Alice Smith/x.js"))
        assertEquals("x.dll", CrashReporting.redactLocalPaths("\\\\host\\share\\Alice Smith\\x.dll"))
        assertEquals("photo.jpg", CrashReporting.redactLocalPaths("/sdcard/DCIM/Alice Smith/photo.jpg"))
        assertEquals("x.json", CrashReporting.redactLocalPaths("/data/data/pkg/files/Alice Smith/x.json"))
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
        // A rejected handshake quotes the URL it used, token and all. The
        // endpoint stays — it names what refused — and the query goes.
        val scrubbed = CrashReporting.redactLocalPaths("pairing failed for https://host:3080/pair?token=secret")
        assertFalse(scrubbed, scrubbed.contains("secret"))
        assertEquals("pairing failed for https://host:3080/pair", scrubbed)
    }

    @Test
    fun takesTheCredentialOutOfEveryScheme() {
        // Android quotes more than http: a document access raises a
        // `content://` URI and a socket failure names the `ws://` endpoint. The
        // drive rule used to read the `t:/` in `content://` as a drive, which
        // mangled the URL into broken text that still carried its query.
        for (input in listOf(
            "ws://host/pair?token=secret",
            "wss://host:3080/pair?token=abc#frag",
            "WSS://Host/Pair?token=ABC",
            "ftp://host/a/b.txt?token=abc",
            "content://media/external/images/media/42?token=leak",
        )) {
            val scrubbed = CrashReporting.redactLocalPaths(input)
            for (value in listOf("token=secret", "token=abc", "token=ABC", "token=leak")) {
                assertFalse(scrubbed, scrubbed.contains(value))
            }
        }
    }

    @Test
    fun takesTheCredentialOutWhenTheUrlHasBracketsOrParentheses() {
        // An IPv6 authority starts with a bracket and a path may carry either;
        // a pattern that stopped there left `?token=…` outside the match.
        for (input in listOf(
            "https://host/p(1)?token=abc",
            "https://host/p[1]?token=abc",
            "https://[::1]:8443/p?token=abc",
            "wss://[fe80::1%25eth0]:9443/p?token=abc",
        )) {
            val scrubbed = CrashReporting.redactLocalPaths(input)
            assertFalse(input, scrubbed.contains("token=abc"))
            assertFalse(input, scrubbed.contains("token=a"))
        }
    }

    @Test
    fun takesTheCredentialOutOfAFileUrlAndStillNamesTheFile() {
        // The file rule runs first and keeps the file name; the query has to be
        // cut before that, or it rides along inside the name.
        assertEquals("x.js", CrashReporting.redactLocalPaths("file:///home/alice/x.js?token=abc"))
    }

    @Test
    fun matchesTheAccountDirectoryRegardlessOfCase() {
        // A Windows path is not case-sensitive, so a lower-case `users` is the
        // same account directory and its name has to go too.
        assertEquals("x.json", CrashReporting.redactLocalPaths("c:\\users\\alice smith\\x.json"))
    }

    @Test
    fun leavesOrdinaryTextAlone() {
        assertEquals("dsh-mobile started", CrashReporting.redactLocalPaths("dsh-mobile started"))
    }
}
