package io.github.sayach.dshmobile

/**
 * Who may read or write the one task copy shared by SSE, polling, the island and widgets.
 *
 * [PairedDeviceRecord.key] stays stable across a re-pair and an origin rotation so a row can
 * be merged, which also means the key alone cannot prove which credential a late answer
 * belongs to. Every decision here compares the exact credential captured when the request
 * started with the row selected now, and refuses a row that is revoked or expired.
 */
internal object DeviceBindingPolicy {
    /** Whether [source] may still write: it must be the selected, usable credential. */
    fun authorizes(
        source: PairedDeviceRecord?,
        selected: PairedDeviceRecord?,
        now: Long = System.currentTimeMillis(),
    ): Boolean {
        // A caller without a captured credential keeps the legacy key check.
        val sourceKey = source?.key ?: selected?.key.orEmpty()
        if (sourceKey != selected?.key.orEmpty()) return false
        if (selected != null && !selected.isUsable(now)) return false
        if (source == null) return true
        return selected != null && selected.sameCredential(source)
    }

    /**
     * Whether an in-flight service attempt still speaks for the selected pairing.
     *
     * [attempt] is null when the bound row could not be read at all: then there is no newer
     * owner to protect unless the selection moved away from the bound key.
     */
    fun ownsBinding(
        attempt: PairedDeviceRecord?,
        boundKey: String?,
        selected: PairedDeviceRecord?,
    ): Boolean {
        if (attempt == null) return boundKey == null || selected == null || selected.key == boundKey
        if (boundKey != attempt.key) return false
        if (selected == null) return true
        return selected.sameCredential(attempt)
    }

    /**
     * Whether a live stream must be rebound.
     *
     * A re-pair keeps the row key, so the key comparison in `resumeIfEnabled` would keep a
     * stream bound to the replaced credential and silently drop its completion events.
     */
    fun streamNeedsRebind(streamed: PairedDeviceRecord?, selected: PairedDeviceRecord?): Boolean =
        streamed != null && selected != null && !streamed.sameCredential(selected)

    /** Whether a stored snapshot still belongs to the selected, usable credential. */
    fun matchesSnapshot(
        storedKey: String?,
        selected: PairedDeviceRecord?,
        now: Long = System.currentTimeMillis(),
    ): Boolean {
        if (storedKey == null) return false
        if (storedKey != selected?.key.orEmpty()) return false
        return selected == null || selected.isUsable(now)
    }
}
