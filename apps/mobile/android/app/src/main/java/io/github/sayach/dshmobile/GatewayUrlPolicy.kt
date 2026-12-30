package io.github.sayach.dshmobile

import java.net.URI

/** A normalized HTTPS origin approved for the dedicated DSH WebView. */
@ConsistentCopyVisibility
internal data class GatewayOrigin private constructor(
    val host: String,
    val port: Int,
) {
    /** The canonical value persisted by the app and safe to share without page state. */
    val serialized: String
        get() {
            val renderedHost = if (host.contains(':')) "[$host]" else host
            val renderedPort = if (port == HTTPS_PORT) "" else ":$port"
            return "https://$renderedHost$renderedPort"
        }

    companion object {
        private const val HTTPS_PORT = 443

        /**
         * Parses a user-entered origin. Paths, queries, fragments, credentials, and
         * every scheme other than HTTPS are rejected instead of being repaired.
         */
        fun parse(rawValue: String): GatewayOrigin? {
            val uri = parseUri(rawValue.trim()) ?: return null
            if (!uri.isAbsolute || uri.isOpaque || uri.scheme?.lowercase() != "https") return null
            if (uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null) return null
            if (uri.rawPath.isNotEmpty() && uri.rawPath != "/") return null
            return fromUri(uri)
        }

        internal fun fromCandidate(uri: URI): GatewayOrigin? {
            if (!uri.isAbsolute || uri.isOpaque || uri.scheme?.lowercase() != "https") return null
            if (uri.rawUserInfo != null) return null
            return fromUri(uri)
        }

        internal fun isValidAuthority(uri: URI): Boolean {
            if (uri.rawUserInfo != null) return false
            canonicalHost(uri.host ?: return false) ?: return false
            val explicitPort = uri.port
            return explicitPort == -1 || explicitPort in 1..65535
        }

        private fun fromUri(uri: URI): GatewayOrigin? {
            if (!isValidAuthority(uri)) return null
            val canonicalHost = canonicalHost(uri.host ?: return null) ?: return null
            val explicitPort = uri.port
            return GatewayOrigin(canonicalHost, if (explicitPort == -1) HTTPS_PORT else explicitPort)
        }

        private fun canonicalHost(rawHost: String): String? {
            val unwrapped = rawHost.removePrefix("[").removeSuffix("]").lowercase()
            if (unwrapped.isEmpty() || unwrapped.any { it.code > 0x7f }) return null
            if (unwrapped.contains(':')) {
                if (unwrapped.contains('%') || unwrapped.count { it == ':' } < 2) return null
                if (!unwrapped.all { it in '0'..'9' || it in 'a'..'f' || it == ':' || it == '.' }) return null
                return unwrapped
            }
            if (unwrapped.length > 253 || unwrapped.startsWith('.') || unwrapped.endsWith('.')) return null
            val labels = unwrapped.split('.')
            if (labels.any { label ->
                    label.isEmpty() ||
                        label.length > 63 ||
                        !label.first().isLetterOrDigit() ||
                        !label.last().isLetterOrDigit() ||
                        label.any { !it.isLetterOrDigit() && it != '-' }
                }
            ) {
                return null
            }
            return unwrapped
        }

        private fun parseUri(rawValue: String): URI? = runCatching { URI(rawValue) }.getOrNull()
    }
}

/** A safe first page plus the origin that is the only persisted value. */
internal data class GatewayConnection(
    val origin: GatewayOrigin,
    val initialUrl: String,
) {
    companion object {
        private const val PAIR_PATH = "/mobile-access/pair"
        private val PAIR_FRAGMENT = Regex("^(?:instance=[a-f0-9]{64}&token=[A-Za-z0-9_-]{43}|key=dsh2\\.[a-f0-9]{64}\\.[A-Za-z0-9_-]{43})$")

        /** Accepts a bare origin or the plugin's fixed one-time pairing URL. */
        fun parse(rawValue: String): GatewayConnection? {
            GatewayOrigin.parse(rawValue)?.let { return GatewayConnection(it, it.serialized) }
            val uri = runCatching { URI(rawValue.trim()) }.getOrNull() ?: return null
            if (uri.rawUserInfo != null || uri.rawQuery != null || uri.rawPath != PAIR_PATH) return null
            val fragment = uri.rawFragment
            if (fragment != null && !PAIR_FRAGMENT.matches(fragment)) return null
            val origin = GatewayOrigin.fromCandidate(uri) ?: return null
            val initialUrl = buildString {
                append(origin.serialized)
                append(PAIR_PATH)
                if (fragment != null) append('#').append(fragment)
            }
            return GatewayConnection(origin, initialUrl)
        }
    }
}

/** Shared navigation and download decisions for the Android shell. */
internal object GatewayUrlPolicy {
    private val LEGACY_PAIR_FRAGMENT = Regex("^instance=([a-f0-9]{64})&token=([A-Za-z0-9_-]{43})$")
    /** Returns a canonical origin for persistence, or `null` for unsafe input. */
    fun normalizeOrigin(rawValue: String): String? = GatewayOrigin.parse(rawValue)?.serialized

    /** Returns whether an absolute candidate URL has the configured exact origin. */
    fun isSameOrigin(origin: GatewayOrigin, rawCandidate: String): Boolean {
        val candidate = parseCandidate(rawCandidate) ?: return false
        return GatewayOrigin.fromCandidate(candidate) == origin
    }

    /**
     * Returns whether a `blob:` URL was created by the configured gateway origin.
     *
     * DSH's interactive HTML preview puts the packed document in a same-origin Blob URL
     * (`blob:https://host:port/<uuid>`) inside a sandboxed iframe. The URL itself is opaque
     * to [isSameOrigin], but its embedded origin is still the gateway.
     */
    fun isSameOriginBlob(origin: GatewayOrigin, rawCandidate: String): Boolean {
        val candidate = parseCandidate(rawCandidate) ?: return false
        if (candidate.scheme?.lowercase() != "blob") return false
        val inner = parseCandidate(candidate.rawSchemeSpecificPart) ?: return false
        if (inner.scheme?.lowercase() != "https") return false
        return GatewayOrigin.fromCandidate(inner) == origin
    }

    /**
     * Returns whether a URL addresses the configured gateway over a secure scheme.
     *
     * Chromium reports WebSocket certificate errors to `onReceivedSslError` with a `wss:` URL while
     * the pinned origin is canonicalized as `https:`, so [isSameOrigin] rejects the very channel a
     * paired page needs and cancels its document. Only the secure scheme family may differ — host
     * and port still have to match exactly.
     */
    fun isPinnedAuthority(origin: GatewayOrigin, rawCandidate: String): Boolean {
        val candidate = parseCandidate(rawCandidate) ?: return false
        if (candidate.scheme?.lowercase() !in PINNED_SCHEMES) return false
        if (candidate.rawUserInfo != null) return false
        val port = if (candidate.port == -1) DEFAULT_HTTPS_PORT else candidate.port
        if (port != origin.port) return false
        val host = candidate.host?.lowercase()?.removePrefix("[")?.removeSuffix("]") ?: return false
        return host == origin.host
    }

    /** Returns whether a URL may be handed to a system browser. */
    fun isExternalHttps(rawCandidate: String): Boolean {
        val candidate = parseCandidate(rawCandidate) ?: return false
        return GatewayOrigin.fromCandidate(candidate) != null
    }

    /** Returns whether an external `http:` or `https:` URL may be opened in a system browser. */
    fun isExternalWebUrl(rawCandidate: String): Boolean {
        val candidate = parseCandidate(rawCandidate) ?: return false
        if (!candidate.isAbsolute || candidate.isOpaque) return false
        val scheme = candidate.scheme?.lowercase() ?: return false
        return scheme in EXTERNAL_WEB_SCHEMES && GatewayOrigin.isValidAuthority(candidate)
    }

    /** Returns whether a `mailto:` or `tel:` link may be handed to a system app. */
    fun isExternalAppLink(rawCandidate: String): Boolean {
        val candidate = parseCandidate(rawCandidate) ?: return false
        if (!candidate.isAbsolute || !candidate.isOpaque) return false
        val scheme = candidate.scheme?.lowercase() ?: return false
        if (scheme !in EXTERNAL_APP_SCHEMES) return false
        val rawTarget = candidate.rawSchemeSpecificPart ?: return false
        if (rawTarget.isBlank() || rawTarget.length > MAX_EXTERNAL_APP_LINK_CHARS) return false
        if (ENCODED_CONTROL_PATTERN.containsMatchIn(rawTarget)) return false
        val decoded = candidate.schemeSpecificPart ?: return false
        if (decoded.isBlank() || decoded.any { it.isISOControl() }) return false
        if (scheme == "mailto" && decoded.substringBefore('?').isBlank()) return false
        return candidate.toString().none { it.isISOControl() }
    }

    /** Extracts the fingerprint-bound key from the plugin's fixed Android pairing URL. */
    fun pairingKey(rawValue: String): PairingKey? {
        val connection = GatewayConnection.parse(rawValue) ?: return null
        val fragment = runCatching { URI(connection.initialUrl).fragment }.getOrNull() ?: return null
        if (fragment.startsWith("key=")) {
            return PairingKey.parse(fragment.removePrefix("key="))?.takeIf { it.requiresCa }
        }
        val match = LEGACY_PAIR_FRAGMENT.matchEntire(fragment) ?: return null
        return PairingKey(match.groupValues[1], match.groupValues[2])
    }

    /**
     * Downloads may start and redirect only within the configured exact origin.
     * Fragments and paths whose HTTP interpretation is ambiguous are rejected.
     */
    fun isAllowedDownload(origin: GatewayOrigin, rawCandidate: String): Boolean {
        val candidate = parseCandidate(rawCandidate) ?: return false
        val path = candidate.path ?: return false
        if (path.contains('\\') || path.split('/').any { it == "." || it == ".." }) return false
        val isAuthenticationControl = path == "/mobile-access" || path.startsWith("/mobile-access/")
        return candidate.rawFragment == null &&
            !isAuthenticationControl &&
            GatewayOrigin.fromCandidate(candidate) == origin
    }

    /**
     * Returns a same-origin download URL with any harmless `#fragment` stripped, or `null`
     * when the target is not an allowed same-origin HTTP download.
     */
    fun stripFragmentForSameOriginDownload(origin: GatewayOrigin, rawCandidate: String): String? {
        if (isAllowedDownload(origin, rawCandidate)) return rawCandidate
        if (!rawCandidate.contains('#')) return null
        val base = rawCandidate.substringBefore('#')
        return base.takeIf { isAllowedDownload(origin, it) }
    }

    /** Formats an external URL for display inside a native confirmation dialog. */
    fun formatExternalTargetForPrompt(rawUrl: String): String {
        val cleaned = buildString(rawUrl.length) {
            for (ch in rawUrl.trim()) {
                when {
                    ch == '\r' || ch == '\n' || ch == '\t' -> append(' ')
                    ch.isISOControl() || Character.getType(ch) == Character.FORMAT.toInt() -> Unit
                    else -> append(ch)
                }
            }
        }.replace(Regex(" {2,}"), " ").trim()
        val uri = parseCandidate(rawUrl)
        val prioritized = if (uri != null && isExternalWebUrl(rawUrl)) {
            val port = if (uri.port == -1) "" else ":${uri.port}"
            val host = uri.host ?: ""
            val originPrefix = "${uri.scheme?.lowercase()}://$host$port"
            val rest = cleaned.removePrefix(originPrefix)
            if (cleaned.startsWith(originPrefix, ignoreCase = true) && cleaned.length > MAX_PROMPT_TARGET_CHARS) {
                val budget = (MAX_PROMPT_TARGET_CHARS - originPrefix.length - 1).coerceAtLeast(0)
                if (budget == 0) originPrefix.take(MAX_PROMPT_TARGET_CHARS - 1) + "…"
                else originPrefix + rest.take(budget) + "…"
            } else {
                cleaned
            }
        } else {
            cleaned
        }
        return if (prioritized.length <= MAX_PROMPT_TARGET_CHARS) {
            prioritized
        } else {
            prioritized.take(MAX_PROMPT_TARGET_CHARS - 1) + "…"
        }
    }

    private fun parseCandidate(rawValue: String): URI? = runCatching { URI(rawValue) }.getOrNull()

    private val PINNED_SCHEMES = setOf("https", "wss")
    private val EXTERNAL_WEB_SCHEMES = setOf("https", "http")
    private val EXTERNAL_APP_SCHEMES = setOf("mailto", "tel")
    private val ENCODED_CONTROL_PATTERN = Regex("%(?:0[0-9a-fA-F]|1[0-9a-fA-F]|7[fF])")
    private const val DEFAULT_HTTPS_PORT = 443
    private const val MAX_EXTERNAL_APP_LINK_CHARS = 2_048
    private const val MAX_PROMPT_TARGET_CHARS = 160
}
