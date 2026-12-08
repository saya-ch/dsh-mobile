package io.github.sayach.dshmobile

import java.net.URI

/**
 * Which WebView URL may be restored on the next cold start.
 *
 * The App always loaded the bare origin, so the DSH page had to recover the
 * open project from its own storage; an intermittent failure there showed the
 * workspace without the project. Remembering the last successfully loaded
 * document URL makes the destination explicit and restart-independent.
 *
 * Only the root DSH shell (path `/` or empty) is eligible: login, pairing and
 * extension pages must never be replayed. A query that could carry a credential
 * is rejected wholesale rather than partially rewritten.
 */
internal object LastDocumentUrlPolicy {
    private val CREDENTIAL_QUERY = Regex("(?i)(?:^|&)(?:token|code|secret|password|passwd|key|pair)=")

    /** The URL to restore, or null when there is nothing safe to replay. */
    fun restorable(origin: GatewayOrigin, saved: String?): String? {
        if (saved.isNullOrEmpty() || !isDshDocumentUrl(origin, saved)) return null
        val query = runCatching { URI(saved).rawQuery }.getOrNull()
        if (query != null && CREDENTIAL_QUERY.containsMatchIn(query)) return null
        return saved
    }

    /** The URL worth persisting after a successful load, or null. */
    fun saveable(origin: GatewayOrigin, url: String?): String? = restorable(origin, url)
}
