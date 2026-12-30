package io.github.sayach.dshmobile

import androidx.webkit.URLUtilCompat
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.URI
import java.net.URLDecoder
import java.util.Base64
import java.util.Locale

private const val BINARY_DOWNLOAD_MIME_TYPE = "application/octet-stream"
private val DOWNLOAD_MIME_TYPE = Regex("^[a-z0-9!#$&^_.+-]{1,96}/[a-z0-9!#$&^_.+-]{1,96}$")
private val SAFE_EXTENSION = Regex("^[a-z0-9]{1,16}$")

/** How a `DownloadListener` request should be handled by the Android shell. */
internal enum class DownloadDisposition {
    SAME_ORIGIN_HTTP,
    SAME_ORIGIN_BLOB,
    DATA_URL,
    CONFIRM_EXTERNAL_BROWSER,
    BLOCK,
}

internal fun classifyDownload(origin: GatewayOrigin, rawUrl: String): DownloadDisposition = when {
    GatewayUrlPolicy.stripFragmentForSameOriginDownload(origin, rawUrl) != null ->
        DownloadDisposition.SAME_ORIGIN_HTTP
    GatewayUrlPolicy.isSameOriginBlob(origin, rawUrl) ->
        DownloadDisposition.SAME_ORIGIN_BLOB
    rawUrl.startsWith("data:", ignoreCase = true) ->
        DownloadDisposition.DATA_URL
    GatewayUrlPolicy.isExternalWebUrl(rawUrl) && !GatewayUrlPolicy.isSameOrigin(origin, rawUrl) ->
        DownloadDisposition.CONFIRM_EXTERNAL_BROWSER
    else ->
        DownloadDisposition.BLOCK
}

/** Bounded decoded payload for an RFC 2397 `data:` URL download. */
internal data class DecodedDataUrl(val mimeType: String, val bytes: ByteArray) {
    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is DecodedDataUrl) return false
        return mimeType == other.mimeType && bytes.contentEquals(other.bytes)
    }

    override fun hashCode(): Int = 31 * mimeType.hashCode() + bytes.contentHashCode()
}

/** Parses and decodes an RFC 2397 `data:` URL within `maxBytes`, returning `null` if malformed or oversized. */
internal fun decodeDataUrlDownload(
    rawUrl: String,
    maxBytes: Long = MAX_DOWNLOAD_BYTES,
): DecodedDataUrl? {
    if (maxBytes < 0 || !rawUrl.startsWith("data:", ignoreCase = true)) return null
    val endIndex = rawUrl.indexOf('#').let { if (it >= 0) it else rawUrl.length }
    val commaIndex = rawUrl.indexOf(',')
    if (commaIndex < 0 || commaIndex >= endIndex) return null
    val header = rawUrl.substring(5, commaIndex)
    val tokens = if (header.isEmpty()) emptyList() else header.split(';')
    val isBase64 = tokens.isNotEmpty() && tokens.last().trim().equals("base64", ignoreCase = true)
    val mediaTokens = if (isBase64) tokens.dropLast(1) else tokens
    val rawMime = mediaTokens.firstOrNull()?.trim().orEmpty()
    val mimeType = when {
        rawMime.isEmpty() -> "text/plain"
        else -> rawMime.lowercase(Locale.ROOT).takeIf { DOWNLOAD_MIME_TYPE.matches(it) }
            ?: BINARY_DOWNLOAD_MIME_TYPE
    }
    val bytes = if (isBase64) {
        val maxEncodedLength = ((maxBytes.coerceAtMost(Int.MAX_VALUE.toLong()) + 2L) / 3L) * 4L + 4L
        val payloadLength = endIndex - (commaIndex + 1)
        val cleaned = StringBuilder(minOf(payloadLength.toLong(), maxEncodedLength).toInt())
        for (index in (commaIndex + 1) until endIndex) {
            val ch = rawUrl[index]
            if (ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n') continue
            if (cleaned.length.toLong() >= maxEncodedLength) return null
            cleaned.append(ch)
        }
        val decoded = try {
            Base64.getDecoder().decode(cleaned.toString())
        } catch (_: IllegalArgumentException) {
            return null
        }
        if (decoded.size.toLong() > maxBytes) return null
        decoded
    } else {
        decodePercentEncodedUtf8(rawUrl, commaIndex + 1, endIndex, maxBytes) ?: return null
    }
    return DecodedDataUrl(mimeType, bytes)
}

private fun decodePercentEncodedUtf8(
    source: String,
    startIndex: Int,
    endIndex: Int,
    maxBytes: Long,
): ByteArray? {
    val out = ByteArrayOutputStream(minOf(endIndex - startIndex, 4_096))
    var index = startIndex
    while (index < endIndex) {
        val ch = source[index]
        if (ch == '%') {
            if (index + 2 >= endIndex) return null
            val hi = hexDigit(source[index + 1])
            val lo = hexDigit(source[index + 2])
            if (hi < 0 || lo < 0) return null
            if (out.size().toLong() >= maxBytes) return null
            out.write((hi shl 4) or lo)
            index += 3
        } else {
            val codePoint = if (Character.isHighSurrogate(ch) &&
                index + 1 < endIndex &&
                Character.isLowSurrogate(source[index + 1])
            ) {
                Character.toCodePoint(ch, source[index + 1]).also { index += 2 }
            } else {
                index += 1
                if (Character.isSurrogate(ch)) 0xFFFD else ch.code
            }
            if (!writeUtf8CodePoint(out, codePoint, maxBytes)) return null
        }
    }
    return out.toByteArray()
}

private fun writeUtf8CodePoint(out: ByteArrayOutputStream, codePoint: Int, maxBytes: Long): Boolean {
    val needed = when {
        codePoint <= 0x7F -> 1
        codePoint <= 0x7FF -> 2
        codePoint <= 0xFFFF -> 3
        else -> 4
    }
    if (out.size().toLong() + needed.toLong() > maxBytes) return false
    when (needed) {
        1 -> out.write(codePoint)
        2 -> {
            out.write(0xC0 or (codePoint shr 6))
            out.write(0x80 or (codePoint and 0x3F))
        }
        3 -> {
            out.write(0xE0 or (codePoint shr 12))
            out.write(0x80 or ((codePoint shr 6) and 0x3F))
            out.write(0x80 or (codePoint and 0x3F))
        }
        else -> {
            out.write(0xF0 or (codePoint shr 18))
            out.write(0x80 or ((codePoint shr 12) and 0x3F))
            out.write(0x80 or ((codePoint shr 6) and 0x3F))
            out.write(0x80 or (codePoint and 0x3F))
        }
    }
    return true
}

private fun hexDigit(ch: Char): Int = when (ch) {
    in '0'..'9' -> ch - '0'
    in 'a'..'f' -> 10 + (ch - 'a')
    in 'A'..'F' -> 10 + (ch - 'A')
    else -> -1
}

/** Picks a safe fallback filename for `blob:` and `data:` downloads without guessing from the URL body. */
internal fun defaultDownloadFilename(
    reportedMimeType: String?,
    contentDisposition: String?,
    extensionFromMimeType: (String) -> String?,
): String {
    downloadFilenameFromContentDisposition(contentDisposition)?.let { return it }
    val normalizedMime = reportedMimeType?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT)
        ?.takeIf { DOWNLOAD_MIME_TYPE.matches(it) }
    val ext = normalizedMime?.let { extensionFromMimeType(it) }?.trim()?.lowercase(Locale.ROOT)
        ?.removePrefix(".")
        ?.takeIf { SAFE_EXTENSION.matches(it) }
    return if (ext != null) "download.$ext" else "download.bin"
}

/** Reads RFC 6266 filenames independently of the Android system's URLUtil version. */
internal fun downloadFilenameFromContentDisposition(contentDisposition: String?): String? {
    val disposition = contentDisposition?.trim() ?: return null
    // An unsupported inline preview can reach DownloadListener too. At this point the
    // user is saving the response, so retain its filename rather than rejecting inline.
    val parameters = disposition.indexOf(';')
    val downloadDisposition = if (parameters >= 0 && disposition.substring(0, parameters).trim().equals("inline", true)) {
        "attachment" + disposition.substring(parameters)
    } else disposition
    return URLUtilCompat.getFilenameFromContentDisposition(downloadDisposition)?.takeIf { it.isNotBlank() }
}

/** Resolves a download name after the caller has checked the URL's exact Origin. */
internal fun downloadFilename(url: String, contentDisposition: String?): String {
    return downloadFilenameFromContentDisposition(contentDisposition)
        ?: workspaceDownloadFilename(url)
        ?: URLUtilCompat.guessFileName(url, null, null)
}

/** DSH's HTTP file URL carries the real name in `path`, while its URL basename is just `file`. */
internal fun workspaceDownloadFilename(url: String): String? = runCatching {
    val uri = URI(url)
    if (uri.rawPath != "/api/file") return null
    val pathParameter = uri.rawQuery?.split('&')?.firstOrNull { it.substringBefore('=') == "path" }
        ?: return null
    val path = URLDecoder.decode(pathParameter.substringAfter('=', ""), "UTF-8")
    path.replace('\\', '/').substringAfterLast('/').takeIf { it.isNotBlank() && it != "." && it != ".." }
}.getOrNull()

/** A generic response type must not make the document picker replace an APK's extension. */
internal fun downloadMimeType(
    filename: String,
    reportedMimeType: String?,
    mimeTypeFromExtension: (String) -> String?,
): String {
    fun normalized(value: String?): String? = value?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT)
        ?.takeIf { DOWNLOAD_MIME_TYPE.matches(it) }

    val reported = normalized(reportedMimeType) ?: BINARY_DOWNLOAD_MIME_TYPE
    if (reported != BINARY_DOWNLOAD_MIME_TYPE) return reported
    val extension = filename.substringAfterLast('.', "").lowercase(Locale.ROOT)
    return normalized(mimeTypeFromExtension(extension)) ?: reported
}

internal const val MAX_DOWNLOAD_BYTES = 256L * 1024 * 1024
internal const val STALE_DOWNLOAD_AGE_MS = 24L * 60 * 60 * 1000
private const val DOWNLOAD_PREFIX = "dsh-download-"
private const val DOWNLOAD_SUFFIX = ".tmp"

/** Copies a download without allowing the response to exceed the mobile storage budget. */
internal fun copyDownloadAtMost(
    input: InputStream,
    output: OutputStream,
    maxBytes: Long = MAX_DOWNLOAD_BYTES,
): Long {
    require(maxBytes >= 0) { "maxBytes must not be negative" }
    val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
    var copied = 0L
    while (true) {
        val count = input.read(buffer)
        if (count < 0) return copied
        if (count == 0) {
            val next = input.read()
            if (next < 0) return copied
            if (copied >= maxBytes) throw IOException("Download exceeds the mobile size limit")
            output.write(next)
            copied += 1
            continue
        }
        if (copied > maxBytes - count) throw IOException("Download exceeds the mobile size limit")
        output.write(buffer, 0, count)
        copied += count
    }
}

/** Removes abandoned download staging files after they can no longer belong to a live Activity. */
internal fun cleanupStaleDownloadFiles(
    cacheDirectory: File,
    now: Long = System.currentTimeMillis(),
    staleAgeMs: Long = STALE_DOWNLOAD_AGE_MS,
) {
    if (staleAgeMs < 0) return
    val staleBefore = now - staleAgeMs
    cacheDirectory.listFiles()?.forEach { file ->
        if (file.isFile
            && file.name.startsWith(DOWNLOAD_PREFIX)
            && file.name.endsWith(DOWNLOAD_SUFFIX)
            && file.lastModified() <= staleBefore) {
            file.delete()
        }
    }
}
