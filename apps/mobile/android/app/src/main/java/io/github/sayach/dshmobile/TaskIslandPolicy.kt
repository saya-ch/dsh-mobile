package io.github.sayach.dshmobile

import java.security.MessageDigest

/**
 * Stable island identity for swipe dismissal and delete-token scope.
 *
 * `tool` and `step` advance on every task-progress event but are not rendered by
 * the island, so they must not make an unchanged notification look new. Transport
 * clocks, age labels and child events are excluded for the same reason. A new
 * turn or attempt still starts a new generation.
 */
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
