package io.github.sayach.dshmobile

import java.security.MessageDigest

/** Stable content identity: transport clocks, age labels and child events never undo a swipe. */
internal object TaskIslandPolicy {
    fun fingerprint(progress: WidgetProgress?, deviceKey: String? = null): String {
        val content = buildString {
            fun field(value: Any?) {
                val text = value?.toString().orEmpty()
                append(text.length).append(':').append(text).append(';')
            }
            field(deviceKey)
            progress?.tasks.orEmpty().filter { it.parentSessionId == null }
                .sortedBy { it.sessionId }.forEach { task ->
                    field(task.sessionId)
                    field(task.title)
                    field(task.state.name)
                    field(task.tool)
                    field(task.turn)
                    field(task.step)
                    field(task.startedAt)
                }
        }
        return MessageDigest.getInstance("SHA-256").digest(content.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it.toInt() and 0xff) }
    }

    /**
     * Identity for the notification's delete token. The island does not render
     * `tool` or `step`, so they must not rotate this token on every progress event.
     * State, title, turn and attempt changes still start a new token.
     */
    fun notificationFingerprint(progress: WidgetProgress?, deviceKey: String? = null): String {
        val content = buildString {
            fun field(value: Any?) {
                val text = value?.toString().orEmpty()
                append(text.length).append(':').append(text).append(';')
            }
            field(deviceKey)
            progress?.tasks.orEmpty().filter { it.parentSessionId == null }
                .sortedBy { it.sessionId }.forEach { task ->
                    field(task.sessionId)
                    field(task.title)
                    field(task.state.name)
                    field(task.turn)
                    field(task.startedAt)
                }
        }
        return MessageDigest.getInstance("SHA-256").digest(content.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it.toInt() and 0xff) }
    }

    fun shouldShow(enabled: Boolean, resident: Boolean, active: Int, fingerprint: String, dismissed: String?): Boolean =
        enabled && resident && fingerprint != dismissed
}
