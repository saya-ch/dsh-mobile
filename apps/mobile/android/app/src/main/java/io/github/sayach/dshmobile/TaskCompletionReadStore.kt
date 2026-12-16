package io.github.sayach.dshmobile

import android.content.Context
import java.security.MessageDigest
import org.json.JSONArray

/** Read receipts are independent of Host snapshots, so a late response cannot unread a turn. */
internal class TaskCompletionReadStore(context: Context) {
    private val app = context.applicationContext
    private val preferences = app.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)

    private fun activeDeviceKey(): String = BackgroundNotificationService.activeDevice(app)?.key.orEmpty()

    fun summary(progress: WidgetProgress?): WidgetSummary {
        val summary = TaskProgressWidgetModel.summary(progress)
        val deviceKey = activeDeviceKey()
        val receipts = synchronized(WRITE_LOCK) { loadReceipts() }
        return summary.copy(completed = progress?.tasks.orEmpty().count { task ->
            isSuccessfulRoot(task) && receiptToken(task, deviceKey) !in receipts
        })
    }

    fun isRead(task: WidgetTask, deviceKey: String = activeDeviceKey()): Boolean =
        isSuccessfulRoot(task) && synchronized(WRITE_LOCK) {
            receiptToken(task, deviceKey) in loadReceipts()
        }

    /** Returns true only when at least one currently cached successful root becomes read. */
    fun markRead(tasks: List<WidgetTask>, deviceKey: String = activeDeviceKey()): Boolean = synchronized(WRITE_LOCK) {
        if (deviceKey != activeDeviceKey()) return false
        val current = TaskProgressWidgetStore(app).load() ?: return false
        val successfulTurns = current.tasks.filter(::isSuccessfulRoot)
            .mapTo(HashSet()) { Triple(it.sessionId, it.turn, it.startedAt) }
        val receipts = loadReceipts()
        var changed = false
        tasks.forEach { task ->
            if (isSuccessfulRoot(task) && Triple(task.sessionId, task.turn, task.startedAt) in successfulTurns) {
                changed = receipts.add(receiptToken(task, deviceKey)) || changed
            }
        }
        if (!changed || deviceKey != activeDeviceKey()) return false
        // Keep insertion order rather than pruning against a snapshot that can omit older tasks.
        while (receipts.size > MAX_RECEIPTS) receipts.iterator().run { next(); remove() }
        val encoded = JSONArray()
        receipts.forEach { encoded.put(it) }
        // apply publishes synchronously to other store instances and persists off the UI thread.
        preferences.edit().putString(KEY_READ_RECEIPTS, encoded.toString()).apply()
        true
    }

    private fun loadReceipts(): LinkedHashSet<String> {
        val receipts = LinkedHashSet<String>()
        val raw = runCatching { preferences.getString(KEY_READ_RECEIPTS, null) }.getOrNull()
            ?: return receipts
        if (raw.length > MAX_RECEIPT_CHARS) return receipts
        val array = runCatching { JSONArray(raw) }.getOrNull() ?: return receipts
        for (index in maxOf(0, array.length() - MAX_RECEIPTS) until array.length()) {
            val token = array.opt(index) as? String ?: continue
            if (TOKEN_PATTERN.matches(token)) receipts.add(token)
        }
        return receipts
    }

    private fun receiptToken(task: WidgetTask, deviceKey: String): String {
        val digest = MessageDigest.getInstance("SHA-256")
        // startedAt distinguishes a newer retry in the same turn; clocks and titles are not identity.
        // Length framing preserves opaque identities, including separators and Unicode.
        listOf(deviceKey, task.sessionId, task.turn.toString(), task.startedAt.toString()).forEach { component ->
            val bytes = component.toByteArray(Charsets.UTF_8)
            digest.update(bytes.size.toString().toByteArray(Charsets.US_ASCII))
            digest.update(':'.code.toByte())
            digest.update(bytes)
        }
        return buildString(64) {
            digest.digest().forEach { byte ->
                append(HEX[(byte.toInt() ushr 4) and 15])
                append(HEX[byte.toInt() and 15])
            }
        }
    }

    private fun isSuccessfulRoot(task: WidgetTask): Boolean =
        task.parentSessionId == null && task.state == WidgetTaskState.DONE

    companion object {
        const val KEY_READ_RECEIPTS = "completionReadReceipts"
        private const val PREFERENCES = "dsh_mobile_task_progress_widget"
        private const val MAX_RECEIPTS = 1024
        private const val MAX_RECEIPT_CHARS = 128 * 1024
        private const val HEX = "0123456789abcdef"
        private val TOKEN_PATTERN = Regex("^[0-9a-f]{64}$")
        private val WRITE_LOCK = Any()
    }
}
