package io.github.sayach.dshmobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Issue #400 (Android half): the background completion record must carry plugin-authored text when
 * the announced event provides it, keep one record per Session+turn, and stay out of the way while
 * the live page owns delivery.
 *
 * These are pure-JVM assertions over [BackgroundTaskNotification]; no device, NotificationManager or
 * running Service is involved, which is why the report calls this unit/build evidence only.
 */
class BackgroundTaskNotificationTest {
    private val fallbackTitle = "Task finished"
    private val fallbackBody = "Your DSH task finished"

    @Test
    fun sameSessionAndTurnOnTwoComputersUseDifferentAndroidRecords() {
        val tag = BackgroundTaskNotification.tag("copied-session", 42)
        assertNotEquals(BackgroundTaskNotification.scopedTag(tag, "lan:computer-a"),
            BackgroundTaskNotification.scopedTag(tag, "lan:computer-b"))
        assertEquals(tag, BackgroundTaskNotification.scopedTag(tag, null))
        assertEquals(tag, BackgroundTaskNotification.scopedTag(tag, ""))
        assertEquals(BackgroundTaskNotification.scopedTag(tag, "lan:computer-a"),
            BackgroundTaskNotification.scopedTag(BackgroundTaskNotification.tag("copied-session", 42), "lan:computer-a"))
    }

    @Test
    fun titleAndBodyPreferWellFormedEventText() {
        assertEquals("Fix login flow", BackgroundTaskNotification.title("Fix login flow", fallbackTitle))
        assertEquals(
            "Replace the retry loop",
            BackgroundTaskNotification.body("Replace the retry loop", fallbackBody),
        )
    }

    @Test
    fun missingEventTextFallsBackToTheLocalizedString() {
        assertEquals(fallbackTitle, BackgroundTaskNotification.title(null, fallbackTitle))
        assertEquals(fallbackBody, BackgroundTaskNotification.body(null, fallbackBody))
        assertEquals(fallbackTitle, BackgroundTaskNotification.title("", fallbackTitle))
        assertEquals(fallbackBody, BackgroundTaskNotification.body("", fallbackBody))
        assertEquals(fallbackTitle, BackgroundTaskNotification.title("   \r\n\t ", fallbackTitle))
    }

    @Test
    fun titleAndBodyFallBackIndependently() {
        // A plugin that names the Session but sends no preview still keeps the localized body.
        assertEquals("Fix login flow", BackgroundTaskNotification.title("Fix login flow", fallbackTitle))
        assertEquals(fallbackBody, BackgroundTaskNotification.body(null, fallbackBody))
        assertEquals(fallbackTitle, BackgroundTaskNotification.title(null, fallbackTitle))
        assertEquals("Replace the retry loop", BackgroundTaskNotification.body("Replace the retry loop", fallbackBody))
    }

    @Test
    fun controlCharactersAreDroppedAndNewlinesCollapse() {
        assertEquals(
            "line one line two",
            BackgroundTaskNotification.body("line one\r\nline two\u0000\u0007", fallbackBody),
        )
        // Text made only of control characters is not usable; the fallback wins.
        assertEquals(fallbackBody, BackgroundTaskNotification.body("\u0000\u0001\u0002", fallbackBody))
    }

    @Test
    fun eventTextIsBoundedToTheRecordLimits() {
        val longTitle = "t".repeat(NativeBridgePolicy.TASK_NOTIFICATION_TITLE_CHARS + 120)
        val longBody = "b".repeat(NativeBridgePolicy.TASK_NOTIFICATION_BODY_CHARS + 120)
        assertEquals(
            NativeBridgePolicy.TASK_NOTIFICATION_TITLE_CHARS,
            BackgroundTaskNotification.title(longTitle, fallbackTitle).length,
        )
        assertEquals(
            NativeBridgePolicy.TASK_NOTIFICATION_BODY_CHARS,
            BackgroundTaskNotification.body(longBody, fallbackBody).length,
        )
    }

    @Test
    fun jsonNullMissingAndNonStringTextAreAbsent() {
        val nullTitle = JSONObject("""{"title":null}""")
        assertEquals(fallbackTitle, BackgroundTaskNotification.title(
            BackgroundTaskNotification.eventText(nullTitle, "title"), fallbackTitle,
        ))
        val absent = JSONObject("""{"body":"preview"}""")
        assertEquals(null, BackgroundTaskNotification.eventText(absent, "title"))
        assertEquals("preview", BackgroundTaskNotification.eventText(absent, "body"))
        val nonString = JSONObject("""{"title":42}""")
        assertEquals(null, BackgroundTaskNotification.eventText(nonString, "title"))
        val present = JSONObject("""{"title":"Named session","body":"First line"}""")
        assertEquals("Named session", BackgroundTaskNotification.eventText(present, "title"))
    }

    @Test
    fun tagIsStableForOneSessionAndTurn() {
        val first = BackgroundTaskNotification.tag("session-a", 1)
        val repeated = BackgroundTaskNotification.tag("session-a", 1)
        assertEquals(first, repeated)
        assertTrue(first.startsWith(BackgroundTaskNotification.TAG_PREFIX))
        assertTrue(first.length <= NativeBridgePolicy.TASK_NOTIFICATION_TAG_CHARS)
        // The key is ASCII and never carries the Session id or any other payload text.
        assertTrue(first.all { it in 'a'..'z' || it in '0'..'9' || it == '-' })
        assertFalse(first.contains("session"))
    }

    @Test
    fun tagSeparatesSessionsAndTurns() {
        val base = BackgroundTaskNotification.tag("session-a", 1)
        assertNotEquals(base, BackgroundTaskNotification.tag("session-b", 1))
        assertNotEquals(base, BackgroundTaskNotification.tag("session-a", 2))
        // An empty Session id still produces a usable, distinct key (the service drops such events).
        assertNotEquals(base, BackgroundTaskNotification.tag("", 1))
    }

    @Test
    fun backgroundTagUsesThePageNamespace() {
        // Same prefix, digest and turn shape as `taskCompletionTag` in
        // src/task-notify.ts, so a completion seen by both paths is one record.
        // Fixed cross-language vectors: sha256(JSON.stringify(id))[0..16) in hex.
        assertEquals("dsh-task-done-87a30b60acd1d5bacecf99e4e88a639e-3", BackgroundTaskNotification.tag("session-a", 3))
        // JSON.stringify keeps '/' literal; org.json escapes it unless normalized.
        assertEquals("dsh-task-done-f5effa31772a3689cb116700c569f4b7-1", BackgroundTaskNotification.tag("a/b", 1))
    }

    @Test
    fun repeatedEventForTheSameTurnWritesOneRecord() {
        val records = LinkedHashMap<Pair<String, Int>, String>()
        fun post(sessionId: String, turn: Int, text: String) {
            // Android keys a notification record by (tag, id); the publisher always uses the one
            // TASK_NOTIFICATION_ID, so this map mirrors exactly what the platform would collapse.
            records[BackgroundTaskNotification.tag(sessionId, turn) to NativeBridgePolicy.TASK_NOTIFICATION_ID] = text
        }
        post("session-a", 1, "first delivery")
        post("session-a", 1, "replacement delivery")
        assertEquals(1, records.size)
        assertEquals("replacement delivery", records.values.single())
    }

    @Test
    fun anotherTurnIsASeparateRecord() {
        val records = LinkedHashMap<Pair<String, Int>, String>()
        fun post(sessionId: String, turn: Int) {
            records[BackgroundTaskNotification.tag(sessionId, turn) to NativeBridgePolicy.TASK_NOTIFICATION_ID] = "text"
        }
        post("session-a", 1)
        post("session-a", 2)
        post("session-b", 2)
        assertEquals(3, records.size)
    }

    @Test
    fun canPostRequiresThePermissionAndAnUnblockedChannel() {
        // Both gates open: the record can appear.
        assertTrue(BackgroundTaskNotification.canPost(notificationsEnabled = true, taskChannelBlocked = false))
        // Android 13+ permission revoked: notify() is a silent no-op.
        assertFalse(BackgroundTaskNotification.canPost(notificationsEnabled = false, taskChannelBlocked = false))
        // The task-notification channel switched off at IMPORTANCE_NONE: notify() is also a no-op.
        assertFalse(BackgroundTaskNotification.canPost(notificationsEnabled = true, taskChannelBlocked = true))
        assertFalse(BackgroundTaskNotification.canPost(notificationsEnabled = false, taskChannelBlocked = true))
    }

    @Test
    fun genericOnlyOverridesEventTitleAndBodyAndProgressBody() {
        assertEquals(fallbackTitle, BackgroundTaskNotification.title("Private session", fallbackTitle, genericOnly = true))
        assertEquals(fallbackBody, BackgroundTaskNotification.body("Secret reply excerpt", fallbackBody, genericOnly = true))
        assertEquals("Private session", BackgroundTaskNotification.title("Private session", fallbackTitle, genericOnly = false))
        assertEquals("Secret reply excerpt", BackgroundTaskNotification.body("Secret reply excerpt", fallbackBody, genericOnly = false))
        assertEquals(fallbackBody, BackgroundTaskNotification.progressBody("Private session", fallbackBody, genericOnly = true))
        assertEquals("Private session", BackgroundTaskNotification.progressBody("Private session", fallbackBody, genericOnly = false))
    }

    @Test
    fun bridgeNotificationTextRedactsDoneAndPromptTagsWhenGenericOnly() {
        val doneTitle = "Task finished"
        val doneBody = "Your DSH task finished"
        val promptTitle = "Task needs input"
        val promptBody = "Your DSH task needs a response"
        assertEquals(
            "Private title" to "Secret body",
            BackgroundTaskNotification.bridgeNotificationText(
                tag = BackgroundTaskNotification.tag("s", 1),
                title = "Private title",
                body = "Secret body",
                genericDoneTitle = doneTitle,
                genericDoneBody = doneBody,
                genericPromptTitle = promptTitle,
                genericPromptBody = promptBody,
                genericOnly = false,
            ),
        )
        assertEquals(
            doneTitle to doneBody,
            BackgroundTaskNotification.bridgeNotificationText(
                tag = "dsh-task-done",
                title = "Private title",
                body = "Secret body",
                genericDoneTitle = doneTitle,
                genericDoneBody = doneBody,
                genericPromptTitle = promptTitle,
                genericPromptBody = promptBody,
                genericOnly = true,
            ),
        )
        assertEquals(
            doneTitle to doneBody,
            BackgroundTaskNotification.bridgeNotificationText(
                tag = BackgroundTaskNotification.tag("s", 2),
                title = "Private title",
                body = "Secret body",
                genericDoneTitle = doneTitle,
                genericDoneBody = doneBody,
                genericPromptTitle = promptTitle,
                genericPromptBody = promptBody,
                genericOnly = true,
            ),
        )
        assertEquals(
            promptTitle to promptBody,
            BackgroundTaskNotification.bridgeNotificationText(
                tag = "dsh-task-prompt",
                title = "Private title",
                body = "Secret body",
                genericDoneTitle = doneTitle,
                genericDoneBody = doneBody,
                genericPromptTitle = promptTitle,
                genericPromptBody = promptBody,
                genericOnly = true,
            ),
        )
    }

    @Test
    fun historicalTaskCanLeaveAndReturnWithoutBecomingANewCompletion() {
        val a = BackgroundTaskNotification.scopedTag(BackgroundTaskNotification.tag("a", 1), "lan:a") + ":100"
        val b = BackgroundTaskNotification.scopedTag(BackgroundTaskNotification.tag("a", 1), "lan:b") + ":100"
        val initial = BackgroundTaskNotification.retainReplayHistory(emptySet(), listOf(a))
        val absent = BackgroundTaskNotification.retainReplayHistory(initial, emptyList())
        assertTrue(a in absent)
        assertFalse(b in absent)
        val returned = BackgroundTaskNotification.retainReplayHistory(absent, listOf(a))
        assertEquals(setOf(a), returned)
        val bounded = BackgroundTaskNotification.retainReplayHistory(returned, listOf("new-1", "new-2"), max = 2)
        assertEquals(setOf("new-1", "new-2"), bounded)
    }

    @Test
    fun snapshotRecoversMissedCompletionsWithoutReplayingHistory() {
        val done = task()
        val previous = WidgetProgress(102L, listOf(task(WidgetTaskState.RUNNING, updatedAt = 102L)))
        assertFalse(BackgroundTaskNotification.isHistoricalReplay(done, previous))
        // Host generatedAt and task updatedAt share the Host clock; a clock step back
        // must not block a matching attempt that was already running before the gap.
        assertFalse(BackgroundTaskNotification.isHistoricalReplay(done, previous.copy(generatedAt = 500L)))
        assertFalse(BackgroundTaskNotification.isHistoricalReplay(done, WidgetProgress(102L, emptyList())))
        assertTrue(BackgroundTaskNotification.isHistoricalReplay(done, null))
        assertTrue(BackgroundTaskNotification.isHistoricalReplay(done, WidgetProgress(106L, emptyList())))
        assertFalse(BackgroundTaskNotification.isHistoricalReplay(done.copy(state = WidgetTaskState.FAILED), null))
        assertFalse(BackgroundTaskNotification.isHistoricalReplay(done.copy(state = WidgetTaskState.CANCELLED), null))
    }

    @Test
    fun snapshotAndDelayedAnnouncementShareOnlySuccessfulDelivery() {
        val done = task()
        fun announcement(state: String?) = BackgroundTaskNotification.decideBackgroundCompletionRecord(
            deviceKey = "lan:a", cached = done, recorded = state != null, previousState = state,
            observedAttempt = if (state == null) -1L else 100L, existingUpdatedAt = 105L, existingRetry = -1L,
        )
        val write = BackgroundTaskNotification.BackgroundCompletionRecordDecision.Write("DONE:100", 100L, 105L, false)
        val skip = BackgroundTaskNotification.BackgroundCompletionRecordDecision.Skip
        assertEquals(write, announcement(null))
        // A failed post leaves the receipt absent, so the next announcement can try again.
        assertEquals(write, announcement(null))
        assertEquals(skip, announcement(write.token))
        assertTrue(BackgroundTaskNotification.alreadyDelivered(done, write.token, write.attempt, -1L))
        assertFalse(BackgroundTaskNotification.alreadyDelivered(task(WidgetTaskState.FAILED), write.token, write.attempt, -1L))
        assertFalse(BackgroundTaskNotification.alreadyDelivered(task(WidgetTaskState.CANCELLED), write.token, write.attempt, -1L))
        assertFalse(BackgroundTaskNotification.alreadyDelivered(task(startedAt = 200L, updatedAt = 250L), write.token, write.attempt, -1L))
    }

    @Test
    fun onlyObservedRetryCanIdentifyAnEvictedAttempt() {
        fun announcement(retry: Long) = BackgroundTaskNotification.decideBackgroundCompletionRecord(
            deviceKey = "lan:a", cached = null, recorded = true, previousState = "DONE:100",
            observedAttempt = 100L, existingUpdatedAt = 105L, existingRetry = retry,
        )
        assertEquals(BackgroundTaskNotification.BackgroundCompletionRecordDecision.Skip, announcement(-1L))
        val delivery = BackgroundTaskNotification.BackgroundCompletionRecordDecision.Write("DONE:200", 200L, null, true)
        assertEquals(delivery, announcement(200L))
        assertTrue(BackgroundTaskNotification.alreadyDelivered(task(startedAt = 200L, updatedAt = 250L), delivery.token, 200L, -1L))
    }

    private fun task(
        state: WidgetTaskState = WidgetTaskState.DONE,
        startedAt: Long = 100L,
        updatedAt: Long = 105L,
    ) = WidgetTask(
        sessionId = "s",
        parentSessionId = null,
        title = "Task title",
        state = state,
        tool = null,
        turn = 1,
        step = 1,
        startedAt = startedAt,
        updatedAt = updatedAt,
    )

    @Test
    fun decideBackgroundCompletionRecordSkipsInvalidOrConflictingState() {
        val skip = BackgroundTaskNotification.BackgroundCompletionRecordDecision.Skip

        assertEquals(
            skip,
            BackgroundTaskNotification.decideBackgroundCompletionRecord(
                deviceKey = null,
                cached = task(),
                recorded = false,
                previousState = null,
                observedAttempt = -1L,
                existingUpdatedAt = -1L,
                existingRetry = -1L,
            ),
        )
        assertEquals(
            skip,
            BackgroundTaskNotification.decideBackgroundCompletionRecord(
                deviceKey = "",
                cached = task(),
                recorded = false,
                previousState = null,
                observedAttempt = -1L,
                existingUpdatedAt = -1L,
                existingRetry = -1L,
            ),
        )
        assertEquals(
            skip,
            BackgroundTaskNotification.decideBackgroundCompletionRecord(
                deviceKey = "lan:a",
                cached = task(state = WidgetTaskState.FAILED),
                recorded = false,
                previousState = null,
                observedAttempt = -1L,
                existingUpdatedAt = -1L,
                existingRetry = -1L,
            ),
        )
        assertEquals(
            skip,
            BackgroundTaskNotification.decideBackgroundCompletionRecord(
                deviceKey = "lan:a",
                cached = task(state = WidgetTaskState.CANCELLED),
                recorded = false,
                previousState = null,
                observedAttempt = -1L,
                existingUpdatedAt = -1L,
                existingRetry = -1L,
            ),
        )
        // Legacy single-marker FAILED/CANCELLED with hasPerKey == false (recorded == true) and cached == null.
        assertEquals(
            skip,
            BackgroundTaskNotification.decideBackgroundCompletionRecord(
                deviceKey = "lan:a",
                cached = null,
                recorded = true,
                previousState = "FAILED:100",
                observedAttempt = 100L,
                existingUpdatedAt = 105L,
                existingRetry = -1L,
            ),
        )
        assertEquals(
            skip,
            BackgroundTaskNotification.decideBackgroundCompletionRecord(
                deviceKey = "lan:a",
                cached = null,
                recorded = true,
                previousState = "CANCELLED:100",
                observedAttempt = 100L,
                existingUpdatedAt = 105L,
                existingRetry = -1L,
            ),
        )
        // Legacy base match with cached == null must not shadow the legacy marker.
        assertEquals(
            skip,
            BackgroundTaskNotification.decideBackgroundCompletionRecord(
                deviceKey = "lan:a",
                cached = null,
                recorded = false,
                previousState = null,
                observedAttempt = -1L,
                existingUpdatedAt = -1L,
                existingRetry = -1L,
                legacyBaseMatch = true,
                legacyState = "FAILED:100",
                legacyAttempt = 100L,
            ),
        )
        // Legacy base match with cached DONE for same/older attempt must not shadow FAILED/CANCELLED.
        assertEquals(
            skip,
            BackgroundTaskNotification.decideBackgroundCompletionRecord(
                deviceKey = "lan:a",
                cached = task(startedAt = 100L, updatedAt = 105L),
                recorded = false,
                previousState = null,
                observedAttempt = -1L,
                existingUpdatedAt = -1L,
                existingRetry = -1L,
                legacyBaseMatch = true,
                legacyState = "CANCELLED:100",
                legacyAttempt = 100L,
            ),
        )
        // Per-key FAILED/CANCELLED with cached == null or same/older startedAt.
        assertEquals(
            skip,
            BackgroundTaskNotification.decideBackgroundCompletionRecord(
                deviceKey = "lan:a",
                cached = task(startedAt = 100L, updatedAt = 110L),
                recorded = true,
                previousState = "FAILED:100",
                observedAttempt = 100L,
                existingUpdatedAt = 105L,
                existingRetry = -1L,
            ),
        )
        assertEquals(
            skip,
            BackgroundTaskNotification.decideBackgroundCompletionRecord(
                deviceKey = "lan:a",
                cached = task(startedAt = 90L, updatedAt = 110L),
                recorded = true,
                previousState = "CANCELLED:100",
                observedAttempt = 100L,
                existingUpdatedAt = 105L,
                existingRetry = -1L,
            ),
        )
        // Per-key DONE:100 with cached == null must not downgrade to bare DONE/-1L.
        assertEquals(
            skip,
            BackgroundTaskNotification.decideBackgroundCompletionRecord(
                deviceKey = "lan:a",
                cached = null,
                recorded = true,
                previousState = "DONE:100",
                observedAttempt = 100L,
                existingUpdatedAt = 105L,
                existingRetry = -1L,
            ),
        )
        // Older startedAt or older updatedAt on same startedAt.
        assertEquals(
            skip,
            BackgroundTaskNotification.decideBackgroundCompletionRecord(
                deviceKey = "lan:a",
                cached = task(startedAt = 99L, updatedAt = 120L),
                recorded = true,
                previousState = "DONE:100",
                observedAttempt = 100L,
                existingUpdatedAt = 105L,
                existingRetry = -1L,
            ),
        )
        assertEquals(
            skip,
            BackgroundTaskNotification.decideBackgroundCompletionRecord(
                deviceKey = "lan:a",
                cached = task(startedAt = 100L, updatedAt = 104L),
                recorded = true,
                previousState = "DONE:100",
                observedAttempt = 100L,
                existingUpdatedAt = 105L,
                existingRetry = -1L,
            ),
        )
    }

    @Test
    fun decideBackgroundCompletionRecordWritesExpectedTokenAndPreservesNewerRetry() {
        assertEquals(
            BackgroundTaskNotification.BackgroundCompletionRecordDecision.Write(
                token = "DONE",
                attempt = 100L,
                updatedAt = 100L,
                clearRetry = false,
            ),
            BackgroundTaskNotification.decideBackgroundCompletionRecord(
                deviceKey = "lan:a",
                cached = task(startedAt = 100L, updatedAt = 100L),
                recorded = false,
                previousState = null,
                observedAttempt = -1L,
                existingUpdatedAt = -1L,
                existingRetry = 200L,
            ),
        )
        assertEquals(
            BackgroundTaskNotification.BackgroundCompletionRecordDecision.Write(
                token = "DONE:100",
                attempt = 100L,
                updatedAt = 105L,
                clearRetry = true,
            ),
            BackgroundTaskNotification.decideBackgroundCompletionRecord(
                deviceKey = "lan:a",
                cached = task(startedAt = 100L, updatedAt = 105L),
                recorded = true,
                previousState = "DONE:50",
                observedAttempt = 50L,
                existingUpdatedAt = 60L,
                existingRetry = 100L,
            ),
        )
        assertEquals(
            BackgroundTaskNotification.BackgroundCompletionRecordDecision.Write(
                token = "DONE:100",
                attempt = 100L,
                updatedAt = 105L,
                clearRetry = false,
            ),
            BackgroundTaskNotification.decideBackgroundCompletionRecord(
                deviceKey = "lan:a",
                cached = task(startedAt = 100L, updatedAt = 105L),
                recorded = true,
                previousState = "FAILED:50",
                observedAttempt = 50L,
                existingUpdatedAt = 60L,
                existingRetry = 150L,
            ),
        )
        assertEquals(
            BackgroundTaskNotification.BackgroundCompletionRecordDecision.Write(
                token = "DONE",
                attempt = -1L,
                updatedAt = null,
                clearRetry = false,
            ),
            BackgroundTaskNotification.decideBackgroundCompletionRecord(
                deviceKey = "lan:a",
                cached = null,
                recorded = false,
                previousState = null,
                observedAttempt = -1L,
                existingUpdatedAt = -1L,
                existingRetry = -1L,
            ),
        )
    }
}
