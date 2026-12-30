package io.github.sayach.dshmobile

import org.json.JSONObject

/**
 * Pure model for the 4x2 task-progress widget.
 *
 * The Host sends one bounded snapshot (see the plugin's
 * `docs/TASK_PROGRESS_API.md`). Everything here is deliberately defensive:
 * the widget must render a useful card from a truncated, stale or hostile
 * payload without ever throwing on the home screen. No field is free text
 * from the agent: the title is bounded, the tool name is validated, and the
 * state is a closed enum.
 */
internal enum class WidgetTaskState { WAITING, RUNNING, FAILED, CANCELLED, DONE, IDLE }

internal data class WidgetTask(
    val sessionId: String,
    /** Set only for a subagent Session, which the widget and its summary hide. */
    val parentSessionId: String?,
    val title: String,
    val state: WidgetTaskState,
    val tool: String?,
    val turn: Int,
    val step: Int,
    val startedAt: Long,
    val updatedAt: Long,
)

internal data class WidgetProgress(
    val generatedAt: Long,
    val tasks: List<WidgetTask>,
)

internal data class WidgetSummary(
    val waiting: Int,
    val running: Int,
    val failed: Int,
    val total: Int,
    val completed: Int = 0,
)

internal object TaskProgressWidgetModel {
    /** A later snapshot can correct the outcome without advancing the task's clock. */
    fun supersedesCompletion(current: WidgetTask, queued: WidgetTask): Boolean {
        if (current.parentSessionId != null || current.sessionId != queued.sessionId || current.turn != queued.turn) return false
        if (current.startedAt != queued.startedAt) return current.startedAt > queued.startedAt
        return current.state != queued.state && current.state in setOf(
            WidgetTaskState.DONE, WidgetTaskState.FAILED, WidgetTaskState.CANCELLED,
        )
    }

    /** Rows the 4x2 card can show without shrinking text below a readable size. */
    const val MAX_ROWS = 3
    /** Parse every session the Host API can return so aggregate counts stay accurate. */
    const val MAX_PARSED_TASKS = 32
    const val MAX_PAYLOAD_CHARS = 64 * 1024
    const val MAX_SESSION_ID_CHARS = 128
    const val MAX_TITLE_CHARS = 48
    const val MAX_TOOL_CHARS = 64
    /** A snapshot older than this is shown dimmed with its age. */
    const val STALE_AFTER_MS = 10 * 60_000L

    private val TOOL_PATTERN = Regex("^[A-Za-z0-9_.:-]+$")
    private val STATE_ORDER = mapOf(
        WidgetTaskState.WAITING to 0,
        WidgetTaskState.RUNNING to 1,
        WidgetTaskState.FAILED to 2,
        WidgetTaskState.CANCELLED to 3,
        WidgetTaskState.DONE to 4,
        WidgetTaskState.IDLE to 5,
    )

    /**
     * Parse the Host snapshot. Returns null for a missing, oversized or
     * structurally invalid payload; individual malformed tasks are skipped so
     * one bad row cannot blank the whole widget.
     */
    fun parse(raw: String?): WidgetProgress? {
        if (raw == null || raw.isEmpty() || raw.length > MAX_PAYLOAD_CHARS) return null
        return try {
            val root = JSONObject(raw)
            if (root.optInt("version", 0) != 1) return null
            val generatedAt = root.optLong("generatedAt", 0L).coerceAtLeast(0L)
            val array = root.optJSONArray("tasks") ?: return WidgetProgress(generatedAt, emptyList())
            val count = minOf(array.length(), MAX_PARSED_TASKS)
            val tasks = ArrayList<WidgetTask>(count)
            for (index in 0 until count) {
                val item = array.optJSONObject(index) ?: continue
                val sessionId = item.optString("sessionId", "").trim()
                if (sessionId.isEmpty() || sessionId.length > MAX_SESSION_ID_CHARS) continue
                val state = stateOf(if (item.isNull("state")) null else item.optString("state", ""))
                val updatedAt = item.optLong("updatedAt", 0L).coerceAtLeast(0L)
                val startedAt = item.optLong("startedAt", 0L).coerceAtLeast(0L)
                tasks += WidgetTask(
                    sessionId = sessionId,
                    parentSessionId = if (item.isNull("parentSessionId")) null else bounded(
                        item.optString("parentSessionId", ""), MAX_SESSION_ID_CHARS,
                    ),
                    title = bounded(if (item.isNull("title")) null else item.optString("title", ""), MAX_TITLE_CHARS)
                        ?: sessionId.take(8),
                    state = state,
                    tool = toolName(if (item.isNull("tool")) null else item.optString("tool", "")),
                    turn = item.optInt("turn", 0).coerceAtLeast(0),
                    step = item.optInt("step", 0).coerceAtLeast(0),
                    startedAt = if (startedAt > 0L) startedAt else updatedAt,
                    updatedAt = updatedAt,
                )
            }
            WidgetProgress(generatedAt, tasks)
        } catch (_: Exception) {
            null
        }
    }

    fun stateOf(raw: String?): WidgetTaskState = when (raw) {
        "waiting" -> WidgetTaskState.WAITING
        "running" -> WidgetTaskState.RUNNING
        "failed" -> WidgetTaskState.FAILED
        "cancelled" -> WidgetTaskState.CANCELLED
        "completed" -> WidgetTaskState.DONE
        else -> WidgetTaskState.IDLE
    }

    fun summary(progress: WidgetProgress?): WidgetSummary {
        // Subagents are part of a root task: counting them would double-report
        // one run and let a child crowd out its parent on the card.
        val tasks = progress?.tasks.orEmpty().filter { it.parentSessionId == null }
        return WidgetSummary(
            waiting = tasks.count { it.state == WidgetTaskState.WAITING },
            running = tasks.count { it.state == WidgetTaskState.RUNNING },
            failed = tasks.count { it.state == WidgetTaskState.FAILED },
            total = tasks.size,
            completed = tasks.count { it.state == WidgetTaskState.DONE },
        )
    }

    /** Attention first, then recency; the API order is a hint, not a contract. */
    fun visibleTasks(progress: WidgetProgress?, max: Int = MAX_ROWS): List<WidgetTask> =
        progress?.tasks.orEmpty().filter { it.parentSessionId == null }
            .sortedWith(compareBy<WidgetTask> { STATE_ORDER[it.state] ?: Int.MAX_VALUE }.thenByDescending { it.updatedAt })
            .take(max.coerceAtLeast(0))

    /** Most recently updated root sessions, regardless of state. */
    fun recentTasks(progress: WidgetProgress?, max: Int): List<WidgetTask> =
        progress?.tasks.orEmpty().filter { it.parentSessionId == null }
            .sortedByDescending { it.updatedAt }
            .take(max.coerceAtLeast(0))

    /** Non-negative elapsed milliseconds, safe for a clock that moved backwards. */
    fun elapsed(startedAt: Long, now: Long): Long = (now - startedAt).coerceAtLeast(0L)

    /** Compact, locale-neutral duration: `45s`, `12m`, `2h 5m`. */
    fun elapsedLabel(milliseconds: Long): String {
        val seconds = milliseconds.coerceAtLeast(0L) / 1_000L
        return when {
            seconds < 60L -> "${seconds}s"
            seconds < 3_600L -> "${seconds / 60L}m"
            else -> {
                val hours = seconds / 3_600L
                val minutes = (seconds % 3_600L) / 60L
                if (minutes == 0L) "${hours}h" else "${hours}h ${minutes}m"
            }
        }
    }

    /** True when the card must say the numbers are no longer current. */
    fun isStale(savedAt: Long, now: Long, maxAgeMs: Long = STALE_AFTER_MS): Boolean =
        savedAt <= 0L || now - savedAt > maxAgeMs

    /** Whole-value normalization by code point; control characters never survive. */
    fun bounded(value: String?, max: Int): String? {
        if (value == null) return null
        val builder = StringBuilder()
        var index = 0
        while (index < value.length) {
            val codePoint = value.codePointAt(index)
            index += Character.charCount(codePoint)
            builder.appendCodePoint(if (Character.isISOControl(codePoint)) ' '.code else codePoint)
        }
        val collapsed = builder.toString().replace(Regex("\\s+"), " ").trim()
        if (collapsed.isEmpty()) return null
        val out = StringBuilder()
        var count = 0
        var cursor = 0
        while (cursor < collapsed.length && count < max) {
            val codePoint = collapsed.codePointAt(cursor)
            out.appendCodePoint(codePoint)
            cursor += Character.charCount(codePoint)
            count++
        }
        return out.toString()
    }

    private fun toolName(value: String?): String? {
        val trimmed = value?.trim() ?: return null
        return trimmed.takeIf { it.length <= MAX_TOOL_CHARS && TOOL_PATTERN.matches(it) }
    }
}
