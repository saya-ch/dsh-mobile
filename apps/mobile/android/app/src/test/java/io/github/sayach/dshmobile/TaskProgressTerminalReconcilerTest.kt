package io.github.sayach.dshmobile

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class TaskProgressTerminalReconcilerTest {
    private fun task(id: String, state: String = "running", turn: Int = 1, parent: String? = null) = JSONObject()
        .put("sessionId", id).put("state", state).put("turn", turn)
        .put("parentSessionId", parent ?: JSONObject.NULL).put("title", id)
        .put("updatedAt", 2000L).put("startedAt", 1000L).put("tool", "bash")
    private fun snapshot(vararg tasks: JSONObject) = JSONObject().put("version", 1)
        .put("generatedAt", 2000L).put("tasks", JSONArray(tasks.toList())).toString()
    private fun states(payload: String) = TaskProgressWidgetModel.parse(payload)!!.tasks.map { it.state }

    @Test fun completionSettlesOnlyTheMatchingRootTurn() {
        val payload = snapshot(task("one"), task("two"), task("child", parent = "one"))
        val completed = TaskProgressTerminalReconciler.complete(payload, "one", 1)!!
        assertEquals(listOf(WidgetTaskState.DONE, WidgetTaskState.RUNNING, WidgetTaskState.RUNNING), states(completed))
        assertNull(TaskProgressTerminalReconciler.complete(payload, "one", 2))
        assertNull(TaskProgressTerminalReconciler.complete(payload, "child", 1))
        assertNull(TaskProgressTerminalReconciler.complete(payload, "unknown", 1))
    }

    @Test fun completionCannotRewriteFailureOrCancellation() {
        for (state in listOf("failed", "cancelled", "completed", "idle")) {
            assertNull(TaskProgressTerminalReconciler.complete(snapshot(task("one", state)), "one", 1))
        }
    }

    @Test fun delayedSnapshotCannotReopenSettledTurnButNewTurnRuns() {
        val old = snapshot(task("one", "completed"))
        assertEquals(listOf(WidgetTaskState.DONE), states(TaskProgressTerminalReconciler.merge(old, snapshot(task("one")))))
        assertEquals(listOf(WidgetTaskState.RUNNING), states(TaskProgressTerminalReconciler.merge(old, snapshot(task("one", turn = 2)))))
        assertEquals(listOf(WidgetTaskState.FAILED), states(TaskProgressTerminalReconciler.merge(old, snapshot(task("one", "failed")))))
        assertTrue(states(TaskProgressTerminalReconciler.merge(old, snapshot())).isEmpty())
    }

    @Test fun sameMillisecondRetryIsStillANewAttempt() {
        val old = snapshot(task("one", "failed").put("startedAt", 1000L).put("updatedAt", 3000L))
        // A turn/start at exactly the closed attempt's last update is a real restart.
        val retried = task("one").put("startedAt", 3000L).put("updatedAt", 3000L)
        assertEquals(listOf(WidgetTaskState.RUNNING), states(TaskProgressTerminalReconciler.merge(old, snapshot(retried))))
        // A late copy keeps the original start time and stays closed.
        val late = task("one", "failed").put("startedAt", 1000L).put("updatedAt", 4000L)
        assertEquals(listOf(WidgetTaskState.FAILED), states(TaskProgressTerminalReconciler.merge(old, snapshot(late))))
    }

    @Test fun explicitSameTurnRestartCanRunAfterATerminalAttempt() {
        val old = snapshot(task("one", "failed"))
        val restarted = task("one").put("startedAt", 3000L).put("updatedAt", 4000L)
        assertEquals(listOf(WidgetTaskState.RUNNING), states(TaskProgressTerminalReconciler.merge(old, snapshot(restarted))))
        val delayed = task("one").put("updatedAt", 4000L)
        assertEquals(listOf(WidgetTaskState.FAILED), states(TaskProgressTerminalReconciler.merge(old, snapshot(delayed))))
    }

    @Test fun completionEventCannotOverrideAFailureOrChildButANewerTurnStillDelivers() {
        fun accepts(task: JSONObject, turn: Int = 1) = BackgroundTaskNotification.acceptsCompletion(
            TaskProgressWidgetModel.parse(snapshot(task)), "one", turn,
        )
        assertFalse(accepts(task("one", "failed")))
        assertFalse(accepts(task("one", "cancelled")))
        assertFalse(accepts(task("one", "idle")))
        // The newer round still protects the snapshot from the old event...
        assertNull(TaskProgressTerminalReconciler.complete(snapshot(task("one", turn = 2)), "one", 1))
        // ...but the already-received event keeps its own per-turn record instead of being dropped.
        assertTrue(accepts(task("one", turn = 2)))
        assertFalse(accepts(task("one", parent = "root")))
        assertTrue(accepts(task("one", "completed")))
        assertTrue(accepts(task("one")))
        assertTrue(accepts(task("another", "failed")))
        assertTrue(BackgroundTaskNotification.acceptsCompletion(null, "one", 1))
    }

    @Test fun staleSuccessCannotOverwriteKnownFailureAndOtherSessionStaysActive() {
        val old = snapshot(task("one", "failed"))
        val merged = TaskProgressTerminalReconciler.merge(old, snapshot(task("one", "completed"), task("two")))
        assertEquals(listOf(WidgetTaskState.FAILED, WidgetTaskState.RUNNING), states(merged))
    }
}
