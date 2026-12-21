package io.github.sayach.dshmobile

import org.junit.Assert.*
import org.junit.Test

class TaskIslandPolicyTest {
    private val task = WidgetTask("root", null, "Review", WidgetTaskState.RUNNING, "read", 2, 4, 100L, 110L)
    private fun content(tasks: List<WidgetTask> = listOf(task), generatedAt: Long = 120L) = WidgetProgress(generatedAt, tasks)

    @Test fun clocksTransportAndChildrenDoNotUndoASwipe() {
        val original = TaskIslandPolicy.fingerprint(content(), "computer")
        val heartbeat = content(listOf(task.copy(updatedAt = 999L), task.copy(sessionId = "child", parentSessionId = "root")), 1000L)
        assertEquals(original, TaskIslandPolicy.fingerprint(heartbeat, "computer"))
        assertEquals(TaskIslandPolicy.fingerprint(null), TaskIslandPolicy.fingerprint(content(emptyList())))
    }

    @Test fun rootOrderingDoesNotMakePollingANewGeneration() {
        val other = task.copy(sessionId = "other", title = "Build")
        assertEquals(TaskIslandPolicy.fingerprint(content(listOf(task, other))),
            TaskIslandPolicy.fingerprint(content(listOf(other, task))))
    }

    @Test fun meaningfulRootFieldsAndComputerChangeContentIdentity() {
        val original = TaskIslandPolicy.fingerprint(content(), "computer")
        val changes = listOf(task.copy(state = WidgetTaskState.WAITING), task.copy(title = "New title"),
            task.copy(tool = "edit"), task.copy(turn = 3), task.copy(step = 5), task.copy(startedAt = 200L))
        changes.forEach { assertNotEquals(original, TaskIslandPolicy.fingerprint(content(listOf(it)), "computer")) }
        assertNotEquals(original, TaskIslandPolicy.fingerprint(content(), "other-computer"))
    }

    @Test fun notificationFingerprintIgnoresStepAndToolButKeepsVisibleAndAttemptGenerations() {
        val original = TaskIslandPolicy.notificationFingerprint(content(), "computer")
        assertEquals(original, TaskIslandPolicy.notificationFingerprint(
            content(listOf(task.copy(tool = "edit", step = 99))), "computer"))
        val changes = listOf(task.copy(state = WidgetTaskState.WAITING), task.copy(title = "New title"),
            task.copy(turn = 3), task.copy(startedAt = 200L))
        changes.forEach { assertNotEquals(original,
            TaskIslandPolicy.notificationFingerprint(content(listOf(it)), "computer")) }
        assertNotEquals(original, TaskIslandPolicy.notificationFingerprint(content(), "other-computer"))
    }

    @Test fun idleResidencySwitchAndDismissalAreIndependent() {
        assertTrue(TaskIslandPolicy.shouldShow(true, true, 0, "A", null))
        assertFalse(TaskIslandPolicy.shouldShow(false, true, 2, "A", null))
        assertFalse(TaskIslandPolicy.shouldShow(true, true, 0, "A", "A"))
        assertTrue(TaskIslandPolicy.shouldShow(true, true, 0, "B", "A"))
        assertFalse(TaskIslandPolicy.shouldShow(true, false, 0, "A", null))
        assertFalse(TaskIslandPolicy.shouldShow(true, false, 1, "A", null))
    }
}
