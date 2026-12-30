package io.github.sayach.dshmobile

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.nio.file.Files

class DownloadPolicyTest {
    @Test
    fun keepsTheRealApkNameFromTheDshFileQueryWhenTheHeaderIsMissing() {
        val url = "https://gateway.example.test/api/file?sessionId=test&path=%2Fsleepy%2FSleepy%20%E8%AF%BE%E7%A8%8B%E8%A1%A8_1.0.57-ysu.6%2Bv1.0.6.apk"
        val filename = downloadFilename(url, null)
        assertEquals("Sleepy 课程表_1.0.57-ysu.6+v1.0.6.apk", filename)
        assertEquals("application/vnd.android.package-archive", downloadMimeType(filename, "application/octet-stream") {
            if (it == "apk") "application/vnd.android.package-archive" else null
        })
        assertEquals("header.apk", downloadFilename(url, "attachment; filename=\"header.apk\""))
        assertEquals("release.apk", workspaceDownloadFilename("https://gateway.example.test/api/file?path=C%3A%5Cbuild%5Crelease.apk"))
    }

    @Test
    fun ignoresFileQueryHintsOutsideTheDshFileRouteAndRejectsBadEncoding() {
        assertNull(workspaceDownloadFilename("https://gateway.example.test/download?path=%2Fprivate%2Ffile.apk"))
        assertNull(workspaceDownloadFilename("https://gateway.example.test/api/file?path=bad%ZZ.apk"))
        assertNull(workspaceDownloadFilename("https://gateway.example.test/api/file?path=%2Fdirectory%2F"))
        assertNull(workspaceDownloadFilename("https://gateway.example.test/api/file?path=.."))
        assertNull(workspaceDownloadFilename("https://gateway.example.test/api/file?other=file.apk"))
    }

    @Test
    fun keepsChineseApkFilenameFromAnInlinePreviewResponse() {
        val disposition = "inline; filename*=UTF-8''Sleepy%20%E8%AF%BE%E7%A8%8B%E8%A1%A8_1.0.57-ysu.6%2Bv1.0.6.apk"
        val filename = downloadFilenameFromContentDisposition(disposition)

        assertEquals("Sleepy 课程表_1.0.57-ysu.6+v1.0.6.apk", filename)
        assertEquals("application/vnd.android.package-archive", downloadMimeType(requireNotNull(filename), "application/octet-stream") {
            if (it == "apk") "application/vnd.android.package-archive" else null
        })
    }

    @Test
    fun prefersExtendedFilenameOverTheAsciiFallback() {
        assertEquals("课程表.apk", downloadFilenameFromContentDisposition(
            "attachment; filename=\"fallback.apk\"; filename*=UTF-8'zh-CN'%E8%AF%BE%E7%A8%8B%E8%A1%A8.apk",
        ))
    }

    @Test
    fun retainsQuotedFilenamesAndIgnoresDispositionCase() {
        assertEquals("Sleepy; table+release.apk", downloadFilenameFromContentDisposition(
            " INLINE ; filename=\"Sleepy; table+release.apk\"",
        ))
    }

    @Test
    fun fallsBackFromMalformedExtendedFilenameWithoutCrashing() {
        assertEquals("fallback.apk", downloadFilenameFromContentDisposition(
            "attachment; filename=\"fallback.apk\"; filename*=UTF-8''bad%ZZ.apk",
        ))
        assertNull(downloadFilenameFromContentDisposition("attachment; filename*=invalid''name.apk"))
        assertNull(downloadFilenameFromContentDisposition("attachment; filename=\"\""))
        assertNull(downloadFilenameFromContentDisposition(null))
    }

    @Test
    fun infersMissingOrGenericMimeTypesFromTheFilenameExtension() {
        for (reported in listOf(null, "", "invalid", " APPLICATION/OCTET-STREAM ; charset=binary")) {
            assertEquals("application/vnd.android.package-archive", downloadMimeType("release.APK", reported) {
                assertEquals("apk", it)
                "application/vnd.android.package-archive"
            })
        }
        assertEquals("application/zip", downloadMimeType("files.zip", null) { "application/zip" })
    }

    @Test
    fun preservesSpecificResponseMimeTypesAndUnknownFileExtensions() {
        assertEquals("application/pdf", downloadMimeType("file.apk", " Application/PDF; charset=binary") {
            error("A specific response MIME type must not be guessed again")
        })
        assertEquals("application/octet-stream", downloadMimeType("file.unknown", null) { null })
        assertEquals("application/octet-stream", downloadMimeType("file.unknown", null) { "invalid\r\nheader" })
    }

    @Test
    fun copiesResponsesWithinTheLimit() {
        val output = ByteArrayOutputStream()

        assertEquals(4, copyDownloadAtMost(ByteArrayInputStream(byteArrayOf(1, 2, 3, 4)), output, 4))
        assertArrayEquals(byteArrayOf(1, 2, 3, 4), output.toByteArray())
    }

    @Test
    fun rejectsResponsesOverTheLimitBeforeWritingTheOverflowingChunk() {
        val output = ByteArrayOutputStream()

        assertThrows(IOException::class.java) {
            copyDownloadAtMost(ByteArrayInputStream(ByteArray(DEFAULT_BUFFER_SIZE + 1)), output, DEFAULT_BUFFER_SIZE.toLong())
        }
        assertEquals(DEFAULT_BUFFER_SIZE, output.size())
    }

    @Test
    fun removesOnlyStaleDownloadStagingFiles() {
        val directory = Files.createTempDirectory("dsh-download-policy").toFile()
        try {
            val stale = directory.resolve("dsh-download-stale.tmp").apply { writeText("stale") }
            val fresh = directory.resolve("dsh-download-fresh.tmp").apply { writeText("fresh") }
            val unrelated = directory.resolve("other.tmp").apply { writeText("other") }
            stale.setLastModified(1_000)
            fresh.setLastModified(9_000)
            unrelated.setLastModified(1_000)

            cleanupStaleDownloadFiles(directory, now = 10_000, staleAgeMs = 5_000)

            assertFalse(stale.exists())
            assertTrue(fresh.exists())
            assertTrue(unrelated.exists())
        } finally {
            directory.deleteRecursively()
        }
    }

    @Test
    fun classifiesSameOriginBlobDataAndExternalDownloadsSeparately() {
        val origin = GatewayOrigin.parse("https://trusted.example:3443")!!
        assertEquals(
            DownloadDisposition.SAME_ORIGIN_HTTP,
            classifyDownload(origin, "https://trusted.example:3443/api/file?path=a.txt#top"),
        )
        assertEquals(
            DownloadDisposition.SAME_ORIGIN_BLOB,
            classifyDownload(origin, "blob:https://trusted.example:3443/1234-5678"),
        )
        assertEquals(
            DownloadDisposition.DATA_URL,
            classifyDownload(origin, "data:text/plain;charset=utf-8,hello"),
        )
        assertEquals(
            DownloadDisposition.CONFIRM_EXTERNAL_BROWSER,
            classifyDownload(origin, "https://cdn.example.org/archive.zip"),
        )
        assertEquals(
            DownloadDisposition.CONFIRM_EXTERNAL_BROWSER,
            classifyDownload(origin, "http://192.168.1.9:8080/build.apk"),
        )
        assertEquals(
            DownloadDisposition.BLOCK,
            classifyDownload(origin, "blob:https://other.example:3443/1234"),
        )
        assertEquals(
            DownloadDisposition.BLOCK,
            classifyDownload(origin, "blob:null/1234"),
        )
        assertEquals(
            DownloadDisposition.BLOCK,
            classifyDownload(origin, "https://trusted.example:3443/mobile-access/auth/renew"),
        )
        assertEquals(
            DownloadDisposition.BLOCK,
            classifyDownload(origin, "javascript:alert(1)"),
        )
        assertEquals(
            DownloadDisposition.BLOCK,
            classifyDownload(origin, "file:///sdcard/secret.txt"),
        )
        assertEquals(
            DownloadDisposition.BLOCK,
            classifyDownload(origin, "https://user:pass@cdn.example.org/a.zip"),
        )
    }

    @Test
    fun decodesBase64AndPercentEncodedDataUrlsAndPreservesPlusSigns() {
        val base64 = decodeDataUrlDownload("data:text/markdown;charset=utf-8;base64,IyBIaQ==")
        assertEquals("text/markdown", base64?.mimeType)
        assertEquals("# Hi", base64?.bytes?.toString(Charsets.UTF_8))

        val plain = decodeDataUrlDownload("data:text/plain,a+b%20c%21😀中文#ignored")
        assertEquals("text/plain", plain?.mimeType)
        assertEquals("a+b c!😀中文", plain?.bytes?.toString(Charsets.UTF_8))

        val base64WithFragment = decodeDataUrlDownload("data:text/plain;base64,SGVs\r\nbG8=#section")
        assertEquals("text/plain", base64WithFragment?.mimeType)
        assertEquals("Hello", base64WithFragment?.bytes?.toString(Charsets.UTF_8))

        val defaultMime = decodeDataUrlDownload("data:,ok")
        assertEquals("text/plain", defaultMime?.mimeType)
        assertEquals("ok", defaultMime?.bytes?.toString(Charsets.UTF_8))

        val invalidMime = decodeDataUrlDownload("data:bad mime;base64,YQ==")
        assertEquals("application/octet-stream", invalidMime?.mimeType)
        assertEquals("a", invalidMime?.bytes?.toString(Charsets.UTF_8))

        val wildcardMime = decodeDataUrlDownload("data:text/*;base64,YQ==")
        assertEquals("application/octet-stream", wildcardMime?.mimeType)

        val overlongMime = decodeDataUrlDownload("data:text/${"a".repeat(97)};base64,YQ==")
        assertEquals("application/octet-stream", overlongMime?.mimeType)

        val emptyBase64 = decodeDataUrlDownload("data:application/octet-stream;base64,")
        assertEquals(0, emptyBase64?.bytes?.size)
    }

    @Test
    fun rejectsMalformedOrOversizedDataUrls() {
        assertNull(decodeDataUrlDownload("https://trusted.example/file.txt"))
        assertNull(decodeDataUrlDownload("data:text/plain"))
        assertNull(decodeDataUrlDownload("data:text/plain#after,comma"))
        assertEquals("hello", decodeDataUrlDownload("data:text/plain,hello#after,comma")?.bytes?.toString(Charsets.UTF_8))
        assertNull(decodeDataUrlDownload("data:text/plain;base64,***not-base64***"))
        assertNull(decodeDataUrlDownload("data:text/plain,bad%ZZ"))
        assertNull(decodeDataUrlDownload("data:text/plain,abc%", maxBytes = 10))
        assertNull(decodeDataUrlDownload("data:text/plain,12345", maxBytes = 4))
        assertNull(decodeDataUrlDownload("data:application/octet-stream;base64,MTIzNDU=", maxBytes = 4))
        assertNull(decodeDataUrlDownload("data:application/octet-stream;base64," + "A".repeat(200), maxBytes = 4))
    }

    @Test
    fun picksSafeDefaultDownloadFilenameForBlobAndDataUrls() {
        assertEquals(
            "report.csv",
            defaultDownloadFilename("text/csv", "attachment; filename=\"report.csv\"") { "csv" },
        )
        assertEquals(
            "download.png",
            defaultDownloadFilename("image/png; charset=binary", null) { if (it == "image/png") "png" else null },
        )
        assertEquals(
            "download.bin",
            defaultDownloadFilename("application/x-unknown", null) { null },
        )
        assertEquals(
            "download.bin",
            defaultDownloadFilename("text/plain", null) { "../evil" },
        )
    }
}
