package io.github.sayach.dshmobile

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TaskProgressWidgetModelTest {
    @Test
    fun currentRootOutcomeSupersedesQueuedCorrectionEvenInTheSameMillisecond() {
        val failed = WidgetTask("session", null, "Task", WidgetTaskState.FAILED, null, 4, 0, 100, 200)
        val cancelled = failed.copy(state = WidgetTaskState.CANCELLED)
        val done = failed.copy(state = WidgetTaskState.DONE)
        assertTrue(TaskProgressWidgetModel.supersedesCompletion(cancelled, failed))
        assertTrue(TaskProgressWidgetModel.supersedesCompletion(failed, cancelled))
        assertTrue(TaskProgressWidgetModel.supersedesCompletion(failed, done))
        assertTrue(TaskProgressWidgetModel.supersedesCompletion(done.copy(startedAt = 200), failed))
        assertTrue(TaskProgressWidgetModel.supersedesCompletion(
            failed.copy(state = WidgetTaskState.RUNNING, startedAt = 200), failed))
        assertFalse(TaskProgressWidgetModel.supersedesCompletion(
            failed.copy(state = WidgetTaskState.RUNNING), failed))
        assertFalse(TaskProgressWidgetModel.supersedesCompletion(
            failed.copy(state = WidgetTaskState.IDLE), failed))
        assertFalse(TaskProgressWidgetModel.supersedesCompletion(
            cancelled.copy(startedAt = 50), failed))
        assertFalse(TaskProgressWidgetModel.supersedesCompletion(cancelled.copy(turn = 5), failed))
        assertFalse(TaskProgressWidgetModel.supersedesCompletion(cancelled.copy(parentSessionId = "parent"), failed))
        assertFalse(TaskProgressWidgetModel.supersedesCompletion(failed, failed))
    }

    private fun task(
        sessionId: String = "session-1",
        parentSessionId: String? = null,
        state: String = "running",
        title: String = "Fix login",
        tool: String? = "bash",
        turn: Int = 1,
        step: Int = 2,
        startedAt: Long = 1_000L,
        updatedAt: Long = 2_000L,
    ): JSONObject = JSONObject()
        .put("sessionId", sessionId)
        .put("parentSessionId", parentSessionId ?: JSONObject.NULL)
        .put("state", state)
        .put("title", title)
        .put("tool", tool ?: JSONObject.NULL)
        .put("turn", turn)
        .put("step", step)
        .put("startedAt", startedAt)
        .put("updatedAt", updatedAt)

    private fun snapshot(vararg tasks: JSONObject): String {
        val array = JSONArray()
        tasks.forEach { array.put(it) }
        return JSONObject()
            .put("version", 1)
            .put("generatedAt", 5_000L)
            .put("tasks", array)
            .toString()
    }

    @Test
    fun parsesAValidSnapshot() {
        val progress = TaskProgressWidgetModel.parse(snapshot(task()))!!
        assertEquals(5_000L, progress.generatedAt)
        assertEquals(1, progress.tasks.size)
        val parsed = progress.tasks.single()
        assertEquals("session-1", parsed.sessionId)
        assertEquals(WidgetTaskState.RUNNING, parsed.state)
        assertEquals("bash", parsed.tool)
        assertEquals(1, parsed.turn)
        assertEquals(2, parsed.step)
    }

    @Test
    fun rejectsMissingOversizedOrForeignPayloads() {
        assertNull(TaskProgressWidgetModel.parse(null))
        assertNull(TaskProgressWidgetModel.parse(""))
        assertNull(TaskProgressWidgetModel.parse("not json"))
        assertNull(TaskProgressWidgetModel.parse("x".repeat(TaskProgressWidgetModel.MAX_PAYLOAD_CHARS + 1)))
        val foreign = JSONObject().put("version", 2).put("tasks", JSONArray()).toString()
        assertNull(TaskProgressWidgetModel.parse(foreign))
    }

    @Test
    fun skipsMalformedTasksInsteadOfBlankingTheCard() {
        val progress = TaskProgressWidgetModel.parse(snapshot(
            JSONObject().put("sessionId", ""),
            task(sessionId = "session-2"),
        ))!!
        assertEquals(listOf("session-2"), progress.tasks.map { it.sessionId })
    }

    @Test
    fun parsesTheFullHostApiBoundForHonestAggregateCounts() {
        assertEquals(32, TaskProgressWidgetModel.MAX_PARSED_TASKS)
        val tasks = (0..32).map { index ->
            task(sessionId = "session-$index", state = "completed", updatedAt = index.toLong())
        }
        val progress = TaskProgressWidgetModel.parse(snapshot(*tasks.toTypedArray()))!!

        assertEquals(32, progress.tasks.size)
        assertEquals(32, TaskProgressWidgetModel.summary(progress).total)
        assertEquals(32, TaskProgressWidgetModel.summary(progress).completed)
        assertFalse(progress.tasks.any { it.sessionId == "session-32" })
    }

    @Test
    fun mapsUnknownStateToIdleAndDropsNonStructuralToolNames() {
        val progress = TaskProgressWidgetModel.parse(snapshot(
            task(state = "something-new", tool = "bash --token=abc"),
        ))!!
        assertEquals(WidgetTaskState.IDLE, progress.tasks.single().state)
        assertNull(progress.tasks.single().tool)
    }

    @Test
    fun boundsTitlesByCodePointAndFoldsControls() {
        val title = "\u0000" + "😀".repeat(100)
        val progress = TaskProgressWidgetModel.parse(snapshot(task(title = title)))!!
        val parsed = progress.tasks.single().title
        assertEquals(TaskProgressWidgetModel.MAX_TITLE_CHARS, parsed.codePointCount(0, parsed.length))
        assertFalse(parsed.contains('\u0000'))
    }

    @Test
    fun ordersAttentionFirstThenRecencyAndCapsRows() {
        val progress = TaskProgressWidgetModel.parse(snapshot(
            task(sessionId = "done", state = "completed", updatedAt = 9_000L),
            task(sessionId = "run-old", state = "running", updatedAt = 1_000L),
            task(sessionId = "wait", state = "waiting", updatedAt = 2_000L),
            task(sessionId = "run-new", state = "running", updatedAt = 8_000L),
        ))
        assertEquals(listOf("wait", "run-new", "run-old"), TaskProgressWidgetModel.visibleTasks(progress).map { it.sessionId })
    }

    @Test
    fun recentTasksAreRootOnlyNewestFirstAndCapped() {
        val progress = TaskProgressWidgetModel.parse(snapshot(
            task(sessionId = "old-done", state = "completed", updatedAt = 1_000L),
            task(sessionId = "new-wait", state = "waiting", updatedAt = 5_000L),
            task(sessionId = "child-newest", parentSessionId = "root", state = "completed", updatedAt = 9_000L),
            task(sessionId = "middle-failed", state = "failed", updatedAt = 3_000L),
            task(sessionId = "newest-running", state = "running", updatedAt = 8_000L),
        ))!!

        assertEquals(listOf("newest-running", "new-wait", "middle-failed"), TaskProgressWidgetModel.recentTasks(progress, 3).map { it.sessionId })
        assertEquals(listOf("newest-running"), TaskProgressWidgetModel.recentTasks(progress, 1).map { it.sessionId })
        assertTrue(TaskProgressWidgetModel.recentTasks(progress, 0).isEmpty())
    }

    @Test
    fun summaryCountsCompletedRootTasksOnly() {
        val progress = TaskProgressWidgetModel.parse(snapshot(
            task(sessionId = "running", state = "running"),
            task(sessionId = "waiting", state = "waiting"),
            task(sessionId = "failed", state = "failed"),
            task(sessionId = "done", state = "completed"),
            task(sessionId = "child-done", parentSessionId = "running", state = "completed"),
        ))!!

        assertEquals(WidgetSummary(waiting = 1, running = 1, failed = 1, total = 4, completed = 1), TaskProgressWidgetModel.summary(progress))
    }

    @Test
    fun hidesSubagentSessionsFromRowsAndSummary() {
        val progress = TaskProgressWidgetModel.parse(snapshot(
            task(sessionId = "root", state = "running"),
            task(sessionId = "child", parentSessionId = "root", state = "waiting"),
        ))!!
        assertEquals(listOf("root"), TaskProgressWidgetModel.visibleTasks(progress).map { it.sessionId })
        assertEquals(WidgetSummary(waiting = 0, running = 1, failed = 0, total = 1), TaskProgressWidgetModel.summary(progress))
    }

    @Test
    fun summarizesByAttentionKind() {
        val progress = TaskProgressWidgetModel.parse(snapshot(
            task(state = "waiting"), task(state = "running"), task(state = "running"), task(state = "failed"),
        ))
        assertEquals(WidgetSummary(waiting = 1, running = 2, failed = 1, total = 4), TaskProgressWidgetModel.summary(progress))
    }

    @Test
    fun formatsElapsedWithoutNegativeValues() {
        assertEquals("0s", TaskProgressWidgetModel.elapsedLabel(-5_000L))
        assertEquals("45s", TaskProgressWidgetModel.elapsedLabel(45_000L))
        assertEquals("12m", TaskProgressWidgetModel.elapsedLabel(12 * 60_000L))
        assertEquals("2h 5m", TaskProgressWidgetModel.elapsedLabel((2 * 60 + 5) * 60_000L))
        assertEquals("2h", TaskProgressWidgetModel.elapsedLabel(2 * 3_600_000L))
        assertEquals(0L, TaskProgressWidgetModel.elapsed(2_000L, 1_000L))
    }

    @Test
    fun stalenessCoversMissingOldAndFreshSnapshots() {
        val now = 10_000_000L
        assertTrue(TaskProgressWidgetModel.isStale(0L, now))
        assertTrue(TaskProgressWidgetModel.isStale(now - TaskProgressWidgetModel.STALE_AFTER_MS - 1, now))
        assertFalse(TaskProgressWidgetModel.isStale(now - 1_000L, now))
    }
}
