package io.github.sayach.dshmobile

import org.json.JSONObject

/** Join the independent completion and full-progress streams by Session and turn. */
internal object TaskProgressTerminalReconciler {
    private val active = setOf("running", "waiting")
    private val terminal = setOf("completed", "failed", "cancelled")

    fun complete(payload: String, sessionId: String, turn: Int): String? {
        if (sessionId.isBlank() || turn < 0 || TaskProgressWidgetModel.parse(payload) == null) return null
        val root = JSONObject(payload)
        val tasks = root.optJSONArray("tasks") ?: return null
        for (index in 0 until tasks.length()) {
            val task = tasks.optJSONObject(index) ?: continue
            if (task.optString("sessionId") != sessionId || task.optInt("turn", -1) != turn ||
                (task.has("parentSessionId") && !task.isNull("parentSessionId")) || task.optString("state") !in active) continue
            task.put("state", "completed").put("tool", JSONObject.NULL)
            return root.toString()
        }
        return null
    }

    /** A delayed full snapshot must not reopen an already settled turn. */
    fun merge(previous: String?, incoming: String): String {
        if (TaskProgressWidgetModel.parse(previous) == null) return incoming
        val oldTasks = JSONObject(previous!!).optJSONArray("tasks") ?: return incoming
        val root = JSONObject(incoming)
        val tasks = root.optJSONArray("tasks") ?: return incoming
        val settled = mutableMapOf<Pair<String, Int>, JSONObject>()
        for (index in 0 until oldTasks.length()) {
            val task = oldTasks.optJSONObject(index) ?: continue
            if (task.optString("state") in terminal) {
                settled[task.optString("sessionId") to task.optInt("turn", -1)] = task
            }
        }
        var changed = false
        for (index in 0 until tasks.length()) {
            val task = tasks.optJSONObject(index) ?: continue
            val old = settled[task.optString("sessionId") to task.optInt("turn", -1)] ?: continue
            // A real turn/start resets startedAt, including a retried same-number turn.
            // Late snapshots of the closed attempt retain its original start time.
            val oldStart = old.optLong("startedAt", 0L)
            val newStart = task.optLong("startedAt", 0L)
            // A retry can start in the same millisecond the closed attempt last updated;
            // equality is still a real turn/start, while a late copy keeps the old start.
            if (oldStart > 0L && newStart > oldStart && newStart >= old.optLong("updatedAt", 0L)) continue
            val state = task.optString("state")
            if (state in active || (state == "completed" && old.optString("state") in setOf("failed", "cancelled"))) {
                tasks.put(index, old)
                changed = true
            }
        }
        return if (changed) root.toString() else incoming
    }
}
