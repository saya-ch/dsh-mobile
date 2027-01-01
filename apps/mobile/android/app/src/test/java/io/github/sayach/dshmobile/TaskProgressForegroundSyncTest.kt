package io.github.sayach.dshmobile

import java.io.File
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TaskProgressForegroundSyncTest {
    @Test
    fun onlyTaskProgressSnapshotFramesAreMarkedAsReplay() {
        assertTrue(isReplaySnapshotEvent("task-progress-snapshot"))
        assertFalse(isReplaySnapshotEvent("task-progress"))
        assertFalse(isReplaySnapshotEvent("task-notify"))
        assertFalse(isReplaySnapshotEvent(""))
    }

    @Test
    fun foregroundStreamCapturesReplayBeforePostingAndPassesItToStoreSave() {
        val source = File("src/main/java/io/github/sayach/dshmobile/TaskProgressForegroundSync.kt").readText()
        val block = source
            .substringAfter(
                "if ((event == \"task-progress\" || event == \"task-progress-snapshot\") && data.isNotEmpty()) {",
                missingDelimiterValue = "",
            )
            .substringBefore("if (event == \"task-notify\"", missingDelimiterValue = "")
        val captureIndex = block.indexOf("val replay = isReplaySnapshotEvent(event)")
        val postIndex = block.indexOf("main.post {")
        assertTrue("expected replay flag capture in progress SSE handler", captureIndex >= 0)
        assertTrue("expected main.post block in progress SSE handler", postIndex > captureIndex)

        val postedCode = block.substringAfter("main.post {", missingDelimiterValue = "")
            .lineSequence()
            .filterNot { it.trimStart().startsWith("//") }
            .joinToString("\n")
        assertTrue(
            "expected posted runnable to pass replay = replay to store.save",
            postedCode.contains("store.save(payload, source = source, replay = replay)"),
        )
        assertFalse(
            "posted runnable must not read mutable event variable after reader thread resets it",
            Regex("""\bevent\b""").containsMatchIn(postedCode),
        )
    }

    @Test
    fun pollingSnapshotAlsoMarksReplayHistory() {
        val source = File("src/main/java/io/github/sayach/dshmobile/TaskProgressPolling.kt").readText()
        assertTrue(
            "expected TaskProgressWorker.refresh to pass replay = true to store.save",
            source.contains("store.save(payload, source = source, replay = true)"),
        )
    }
}
