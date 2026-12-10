package io.github.sayach.dshmobile

import io.sentry.SentryEvent
import io.sentry.SpanContext
import io.sentry.protocol.DebugImage
import io.sentry.protocol.DebugMeta
import io.sentry.protocol.Mechanism
import io.sentry.protocol.Message
import io.sentry.protocol.OperatingSystem
import io.sentry.protocol.Request
import io.sentry.protocol.SentryException
import io.sentry.protocol.SentryStackFrame
import io.sentry.protocol.SentryStackTrace
import io.sentry.protocol.SentryThread
import io.sentry.protocol.SentryTransaction
import io.sentry.protocol.TransactionInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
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

    @Test
    fun takesTheCredentialOutOfAUrlThatCarriesUserInfo() {
        // The authority is the other place a credential travels: `user:pass@`
        // has to go with the query string, and the endpoint that failed stays
        // readable. The Windows client strips both in its `RedactUrl`.
        assertEquals(
            "pairing failed for https://host:3080/pair",
            CrashReporting.redactLocalPaths("pairing failed for https://user:pass@host:3080/pair?token=secret#frag"),
        )
    }

    @Test
    fun dropsTheQueryFragmentAndCredentialsFromAUrl() {
        // The same two shapes the Windows client's `RedactUrl` tests cover.
        assertEquals(
            "https://host:3080/pair",
            CrashReporting.redactUrl("https://host:3080/pair?token=abc#key=dsh2.secret"),
        )
        assertEquals("https://host/path", CrashReporting.redactUrl("https://user:pass@host/path?q=1"))
        // Each cut is pinned on its own, because a cut weakened to `?` alone would keep the
        // fragment, and the pairing key travels in the fragment as well as in the query.
        assertEquals("https://host:3080/pair", CrashReporting.redactUrl("https://host:3080/pair#key=dsh2.secret"))
        assertEquals("https://host:3080/pair", CrashReporting.redactUrl("https://host:3080/pair?token=abc"))
        // An `@` after the first slash belongs to the path; stripping it would rewrite a
        // path the endpoint needs in order to say which call failed.
        assertEquals("https://host/a@b", CrashReporting.redactUrl("https://host/a@b"))
    }

    @Test
    fun dropsTheWholeCredentialWhenThePasswordItselfContainsAnAtSign() {
        // Cutting at the *first* `@` leaves the rest of the password in the host
        // position — `https://user:p@ss@host` became `https://ss@host`, which
        // both leaks the tail of the password and produces a malformed URL.
        // The credentials end at the last `@` of the authority.
        assertEquals(
            "https://host:3080/pair",
            CrashReporting.redactUrl("https://user:p@ss@host:3080/pair?token=dsh2.secret"),
        )
        assertEquals(
            "pairing failed for https://host:3080/pair",
            CrashReporting.redactLocalPaths("pairing failed for https://user:p@ss@host:3080/pair?token=dsh2.secret"),
        )
        // The password's own `@` must not be mistaken for the separator when
        // the URL has no path.
        assertEquals("https://host", CrashReporting.redactUrl("https://user:p@ss@host?q=1"))
    }

    @Test
    fun scrubsTheMappedFilePathOfANativeFrame() {
        // A native frame never carries a file name: the SDK puts the mapped
        // file's *full path* in `package`. On Android that path is
        // `/data/app/~~<install-id>==/…`, and that hash is generated per
        // installation, so sending it links every event this device ever
        // produced — exactly what clearing `user.id` and `device.id` is for.
        // This App ships a Rust/JNI library, so an ANR in an iroh thread
        // lands in this field.
        val nativeFrame = SentryStackFrame().apply {
            function = "iroh_ffi_call"
            `package` = "/data/app/~~8XkL2mQq0==/io.github.sayach.dshmobile-XyZ==/lib/arm64/libiroh.so"
            platform = "native"
            instructionAddr = "0x1a2b3c"
            addrMode = "rel:6E3F1C2D-0A1B-3C4D-5E6F-708192A3B4C5"
        }
        val thread = SentryThread().apply {
            stacktrace = SentryStackTrace(listOf(nativeFrame))
        }
        val event = SentryEvent().apply { threads = listOf(thread) }

        CrashReporting.scrubEvent(event)

        assertEquals("libiroh.so", nativeFrame.`package`)
        assertFalse(nativeFrame.`package`!!.contains("8XkL2mQq0"))
        assertFalse(nativeFrame.`package`!!.contains("/data/app"))
    }

    @Test
    fun reducesAPathInTheModuleFieldToo() {
        // `module` holds a class name on a Java frame and is null on a native one,
        // so in practice this field never carries a path today. It is scrubbed
        // anyway as a guard for the frame the SDK may fill differently tomorrow,
        // and this test is what keeps that guard from being deleted or weakened
        // into "clear it" or "take the last dotted segment".
        val frame = SentryStackFrame().apply {
            filename = "/data/app/~~8XkL2mQq0==/io.github.sayach.dshmobile-XyZ==/base.apk!/Foo.kt"
            module = "/data/app/~~8XkL2mQq0==/io.github.sayach.dshmobile-XyZ==/lib/arm64/libiroh.so"
        }
        val event = SentryEvent().apply {
            threads = listOf(SentryThread().apply { stacktrace = SentryStackTrace(listOf(frame)) })
        }

        CrashReporting.scrubEvent(event)

        assertEquals("libiroh.so", frame.module)
        assertFalse(frame.module!!.contains("8XkL2mQq0"))
    }

    @Test
    fun leavesANonPathNameAloneInEveryFrameField() {
        // The scrub reduces *paths*. A dotted identifier is not one, and the
        // rule that reduces a path must not rewrite it: `java.lang` is a package
        // name the reader needs, and taking its last dotted segment would turn
        // it into `lang`.
        for (name in listOf("java.lang", "java.base", "com.example.Foo", "io.github.sayach.dshmobile.MainActivity")) {
            assertEquals(name, CrashReporting.redactLocalPaths(name))
        }
        val frame = SentryStackFrame().apply {
            filename = "MainActivity.kt"
            module = "com.example.Foo"
            `package` = "com.example"
        }
        val event = SentryEvent().apply {
            threads = listOf(SentryThread().apply { stacktrace = SentryStackTrace(listOf(frame)) })
        }

        CrashReporting.scrubEvent(event)

        assertEquals("com.example.Foo", frame.module)
        assertEquals("com.example", frame.`package`)
        assertEquals("MainActivity.kt", frame.filename)
    }

    @Test
    fun keepsTheMappingUuidAndReducesTheNativeImagesPathToItsFileName() {
        // The release pipeline uploads the R8 mapping under a UUID and the SDK
        // reports that UUID as a proguard debug image. Without it a release
        // stack is unreadable obfuscated names, so the image's identity stays.
        //
        // A native (elf) image is the other kind: its `code_file` is the
        // loaded library's absolute path under a per-installation hash. That
        // path is reduced to the file name rather than dropped, because
        // `code_file` is a required field of a native debug image — an image
        // without it is a protocol violation the server flags — and because
        // the file name is the same information the frame scrub keeps for the
        // frame's `package`.
        val proguard = DebugImage().apply {
            type = "proguard"
            uuid = "8f0c1f0e-0e3a-4a1b-9d4e-6c2b1f0a7d55"
        }
        val elf = DebugImage().apply {
            type = "elf"
            debugId = "6E3F1C2D-0A1B-3C4D-5E6F-708192A3B4C5"
            codeFile = "/data/app/~~8XkL2mQq0==/io.github.sayach.dshmobile-XyZ==/lib/arm64/libiroh.so"
            codeId = "6E3F1C2D0A1B3C4D5E6F708192A3B4C5"
            debugFile = "/home/builder/out/libiroh.so.debug"
        }
        val debugMeta = DebugMeta().apply { images = listOf(proguard, elf) }
        val event = SentryEvent().apply { this.debugMeta = debugMeta }

        CrashReporting.scrubEvent(event)

        // The identity that resolves the stack survives, on both images.
        assertEquals("8f0c1f0e-0e3a-4a1b-9d4e-6c2b1f0a7d55", proguard.uuid)
        assertEquals("proguard", proguard.type)
        assertEquals("6E3F1C2D-0A1B-3C4D-5E6F-708192A3B4C5", elf.debugId)
        assertEquals("6E3F1C2D0A1B3C4D5E6F708192A3B4C5", elf.codeId)
        // The proguard image named no path to begin with, and it is not touched.
        assertNull(proguard.codeFile)
        assertNull(proguard.debugFile)
        // The native image keeps the field — it is required — and loses the path.
        assertEquals("libiroh.so", elf.codeFile)
        assertFalse(elf.codeFile!!.contains("/data/app"))
        assertFalse(elf.codeFile!!.contains("8XkL2mQq0"))
        // `debug_file` is a path too, and it is reduced the same way.
        assertEquals("libiroh.so.debug", elf.debugFile)
        // The block itself is still there, so the server can match the UUID.
        assertEquals(2, event.debugMeta!!.images!!.size)
    }

    @Test
    fun keepsANativeImageCodeFileThatIsAlreadyAFileName() {
        // The reduction must not invent a change when there is no path: a
        // required field that the server has to read stays exactly as it was.
        val elf = DebugImage().apply {
            type = "elf"
            codeFile = "libiroh.so"
        }
        val event = SentryEvent().apply { debugMeta = DebugMeta().apply { images = listOf(elf) } }

        CrashReporting.scrubEvent(event)

        assertEquals("libiroh.so", elf.codeFile)
    }

    @Test
    fun removesTheDeviceFingerprintsTheSdkAddsAnyway() {
        // `setCollectAdditionalContext` does not stop these. The kernel string and the
        // ROM build live in the operating-system context, and the ROM build names a
        // device model — `RMX5061_…` is one. The installer and the side-load flag
        // arrive as tags as well, so removing only the context fields would leave the
        // same facts in the event.
        val event = SentryEvent().apply {
            contexts.setOperatingSystem(OperatingSystem().apply {
                name = "Android"
                version = "15"
                kernelVersion = "5.15.104-android14-11-g"
                build = "RMX5061_15.0.1.424(EX01)"
            })
            tags = mapOf(
                "installerStore" to "com.android.vending",
                "isSideLoaded" to "false",
                "release" to "dsh-mobile-android@0.8.8",
            )
        }

        CrashReporting.scrubEvent(event)

        val os = event.contexts.operatingSystem!!
        assertNull(os.kernelVersion)
        assertNull(os.build)
        assertEquals("Android", os.name)
        assertEquals("15", os.version)
        assertNull(event.tags!!["installerStore"])
        assertNull(event.tags!!["isSideLoaded"])
        // A tag that says nothing about the device stays.
        assertEquals("dsh-mobile-android@0.8.8", event.tags!!["release"])
    }

    @Test
    fun replacesAUrlThatCannotBeReducedToAnEndpoint() {
        // A half-parsed gateway URL could still carry the token that follows it,
        // so nothing is passed through as-is.
        assertEquals("[redacted-url]", CrashReporting.redactUrl("https://"))
        assertEquals("[redacted-url]", CrashReporting.redactUrl("no scheme here"))
    }

    @Test
    fun scrubsTheRequestTheSdkWouldAttach() {
        // The request triple the promise names, plus the query string, fragment
        // and URL the SDK would otherwise send verbatim.
        val request = Request().apply {
            url = "https://host:3080/pair?token=secret#key=dsh2.secret"
            queryString = "token=secret"
            fragment = "key=dsh2.secret"
            data = "token=secret"
            cookies = "session=secret"
            headers = mapOf("Authorization" to "Bearer secret")
            envs = mapOf("REMOTE_ADDR" to "192.168.1.9")
            others = mapOf("pairing" to "secret")
        }
        val event = SentryEvent().apply { this.request = request }

        CrashReporting.scrubEvent(event)

        assertEquals("https://host:3080/pair", request.url)
        assertNull(request.queryString)
        assertNull(request.fragment)
        assertNull(request.data)
        assertNull(request.cookies)
        assertNull(request.headers)
        assertNull(request.envs)
        assertNull(request.others)
    }

    @Test
    fun scrubsTheThreadStackAnAnrEventCarries() {
        // An ANR is a thread dump: its frames hang off `threads`, not off an
        // exception, and each quotes the absolute path it was loaded from. The
        // Windows client scrubs both lists (`ScrubExceptionPaths`).
        val exceptionFrame = SentryStackFrame().apply {
            filename = "/data/data/io.github.sayach.dshmobile/files/exception.kt"
            absPath = "/data/data/io.github.sayach.dshmobile/files/exception.kt"
        }
        val threadFrame = SentryStackFrame().apply {
            filename = "/data/user/0/io.github.sayach.dshmobile/files/thread.kt"
            absPath = "/data/user/0/io.github.sayach.dshmobile/files/thread.kt"
        }
        val exception = SentryException().apply {
            value = "failed opening /data/data/io.github.sayach.dshmobile/files/exception.kt"
            stacktrace = SentryStackTrace(listOf(exceptionFrame))
        }
        val thread = SentryThread().apply {
            stacktrace = SentryStackTrace(listOf(threadFrame))
        }
        val event = SentryEvent().apply {
            exceptions = listOf(exception)
            threads = listOf(thread)
        }

        CrashReporting.scrubEvent(event)

        assertEquals("exception.kt", exceptionFrame.filename)
        assertEquals("exception.kt", exceptionFrame.absPath)
        assertEquals("thread.kt", threadFrame.filename)
        assertEquals("thread.kt", threadFrame.absPath)
        assertEquals("failed opening exception.kt", exception.value)
    }

    @Test
    fun clearsTheServerNameEvenWhenTheScopeSetOne() {
        // `isAttachServerName = false` only stops the SDK from filling the
        // field; a value set on the scope still arrives, so the event scrub
        // has to clear it.
        val event = SentryEvent().apply { serverName = "pixel-7" }

        assertNull(CrashReporting.scrubEvent(event).serverName)
    }

    @Test
    fun scrubsEveryFreeTextSlotThatUsedToReachTheWireVerbatim() {
        // The slots `scrubEvent` used to leave alone, each proven to reach the
        // wire verbatim by serialising an event with the real SDK jar
        // (`sentry-8.67.0` + `JsonSerializer`): the message that quotes the
        // failure, the transaction that names the request, the request verb
        // line, the thread and frame texts, the mechanism and trace bags, and
        // the extras. The SDK never fills these with a gateway URL on its own,
        // so this is defence in depth rather than a fix for a default leak —
        // but an unscrubbed slot is where the next integration would put one.
        // (`java.lang` identity needs no new test: it is already pinned by
        // `leavesANonPathNameAloneInEveryFrameField`.)
        val tokenUrl = "https://host:3080/pair?token=dsh2.secret"
        val installPath = "/data/data/io.github.sayach.dshmobile/files/devices.json"
        val event = SentryEvent().apply {
            message = Message().apply {
                formatted = "pairing failed for $tokenUrl"
                message = "pairing failed for %s"
                params = listOf(tokenUrl, "plain")
            }
            transaction = "GET $tokenUrl"
            request = Request().apply {
                method = "GET $tokenUrl"
                apiTarget = tokenUrl
            }
            contexts.setOperatingSystem(OperatingSystem().apply {
                name = "Android"
                rawDescription = "Android 15 ($tokenUrl)"
            })
            // Explicit `setTrace`: the `trace = …` property form does not
            // resolve against this SDK line even though the setter exists.
            contexts.setTrace(SpanContext("http.client").apply {
                description = "GET $tokenUrl"
                setData("url", tokenUrl)
                setData("retries", 3)
            })
            setExtra("endpoint", tokenUrl)
            setExtra("attempts", 3)
            exceptions = listOf(SentryException().apply {
                value = "boom"
                mechanism = Mechanism().apply {
                    type = "generic"
                    data = mapOf("url" to tokenUrl, "code" to 7)
                }
            })
            threads = listOf(SentryThread().apply {
                name = "worker $installPath"
                stacktrace = SentryStackTrace(listOf(SentryStackFrame().apply {
                    function = "open $installPath"
                    rawFunction = "open $installPath"
                    symbol = tokenUrl
                    contextLine = "fetch $tokenUrl failed"
                    vars = mapOf("path" to installPath, "fd" to 9)
                }))
            })
        }

        CrashReporting.scrubEvent(event)

        // The token and the per-installation path survive nowhere…
        val texts = listOfNotNull(
            event.message?.formatted,
            event.message?.message,
            event.message?.params?.joinToString(" "),
            event.transaction,
            event.request?.method,
            event.request?.apiTarget,
            event.contexts.trace?.description,
            event.contexts.trace?.data?.get("url") as? String,
            event.getExtra("endpoint") as? String,
            event.threads?.firstOrNull()?.name,
            event.threads?.firstOrNull()?.stacktrace?.frames?.firstOrNull()?.function,
            event.threads?.firstOrNull()?.stacktrace?.frames?.firstOrNull()?.rawFunction,
            event.threads?.firstOrNull()?.stacktrace?.frames?.firstOrNull()?.symbol,
            event.threads?.firstOrNull()?.stacktrace?.frames?.firstOrNull()?.contextLine,
            event.threads?.firstOrNull()?.stacktrace?.frames?.firstOrNull()?.vars?.get("path") as? String,
            event.exceptions?.firstOrNull()?.mechanism?.data?.get("url") as? String,
        )
        for (text in texts) {
            assertFalse(text, text.contains("dsh2.secret"))
            assertFalse(text, text.contains("token="))
            assertFalse(text, text.contains("sayach"))
        }
        // …while the shape around them is preserved.
        assertEquals("pairing failed for https://host:3080/pair", event.message?.formatted)
        assertEquals("pairing failed for %s", event.message?.message)
        assertEquals(listOf("https://host:3080/pair", "plain"), event.message?.params)
        assertEquals("GET https://host:3080/pair", event.transaction)
        // The verb survives: only the URL-looking token is cut.
        assertEquals("GET https://host:3080/pair", event.request?.method)
        assertEquals("https://host:3080/pair", event.request?.apiTarget)
        assertNull(event.contexts.operatingSystem?.rawDescription)
        assertEquals("Android", event.contexts.operatingSystem?.name)
        assertEquals("GET https://host:3080/pair", event.contexts.trace?.description)
        assertEquals("https://host:3080/pair", event.contexts.trace?.data?.get("url"))
        assertEquals("https://host:3080/pair", event.getExtra("endpoint"))
        assertEquals("worker devices.json", event.threads?.firstOrNull()?.name)
        val frame = event.threads?.firstOrNull()?.stacktrace?.frames?.firstOrNull()!!
        assertEquals("open devices.json", frame.function)
        assertEquals("open devices.json", frame.rawFunction)
        assertEquals("https://host:3080/pair", frame.symbol)
        assertEquals("fetch https://host:3080/pair failed", frame.contextLine)
        assertEquals("devices.json", frame.vars?.get("path"))
        // Non-String structures travel as they are.
        assertEquals(3, event.contexts.trace?.data?.get("retries"))
        assertEquals(3, event.getExtra("attempts"))
        assertEquals(7, event.exceptions?.firstOrNull()?.mechanism?.data?.get("code"))
        assertEquals(9, frame.vars?.get("fd"))
    }

    @Test
    fun scrubEventToleratesAnEventWithNothingSet() {
        // Every new slot is nullable, and a crash may carry none of them; the
        // scrub must not throw on what is absent.
        CrashReporting.scrubEvent(SentryEvent())
        val event = SentryEvent().apply {
            exceptions = listOf(SentryException())
            threads = listOf(SentryThread())
        }
        CrashReporting.scrubEvent(event)
    }

    @Test
    fun leavesSystemPathsWithoutAnAccountNameAlone() {
        // `/system`, `/apex`, `/vendor` and `/product` name the OS image, not
        // a person: they carry no account name and no per-installation id, so
        // they are sent as they are. This test locks that in — if a future
        // rule starts reducing them, it does so deliberately rather than by
        // accident.
        for (path in listOf(
            "/system/fonts/NotoSans.ttf",
            "/apex/com.android.runtime/lib64/libc.so",
            "/vendor/lib64/hw/camera.qcom.so",
            "/product/overlay/NavigationBar/Overlay.apk",
        )) {
            assertEquals(path, CrashReporting.redactLocalPaths(path))
        }
    }

    @Test
    fun dropsEveryPerformanceTransactionInsteadOfTrustingTheSampleRate() {
        // The guard behind `tracesSampleRate = 0.0`: a transaction is named
        // after the request it measured, so even its name carries the pairing
        // token. Nothing of it may leave, whatever the rate is set to.
        val transaction = SentryTransaction(
            "GET https://host:3080/pair?token=secret",
            0.0,
            1.0,
            emptyList(),
            emptyMap(),
            TransactionInfo("url"),
        )

        assertNull(CrashReporting.scrubTransaction(transaction))
    }
}
