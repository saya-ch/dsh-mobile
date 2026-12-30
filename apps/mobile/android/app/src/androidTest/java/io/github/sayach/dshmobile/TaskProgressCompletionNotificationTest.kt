package io.github.sayach.dshmobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.os.Build
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** Reads the real published records; the Gradle owner runs this on an isolated emulator. */
@RunWith(AndroidJUnit4::class)
class TaskProgressCompletionNotificationTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val stores = listOf("dsh_mobile_task_progress_widget", "dsh_mobile_island", LocalePreference.PREFERENCES_NAME,
        "dsh_mobile_devices_v1", "dsh_mobile_background_notifications")
    private lateinit var backup: Map<String, Map<String, *>>
    private var snapshotClock = System.currentTimeMillis()

    @Before
    fun prepare() {
        org.junit.Assume.assumeTrue(context.packageName.endsWith(".debug"))
        org.junit.Assume.assumeFalse(BackgroundNotificationService.isHosting() || TaskProgressForegroundSync.isSessionRunning())
        org.junit.Assume.assumeTrue(manager.activeNotifications.isEmpty())
        backup = stores.associateWith { context.getSharedPreferences(it, Context.MODE_PRIVATE).all.toMap() }
        if (Build.VERSION.SDK_INT >= 33 && context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) !=
            android.content.pm.PackageManager.PERMISSION_GRANTED) {
            instrumentation.uiAutomation.grantRuntimePermission(
                context.packageName, android.Manifest.permission.POST_NOTIFICATIONS,
            )
        }
        stores.forEach { context.getSharedPreferences(it, Context.MODE_PRIVATE).edit().clear().commit() }
        instrumentation.runOnMainSync { TaskProgressLiveUpdate.cancelAll(context) }
        manager.cancelAll()
        TaskProgressLiveUpdate.ensureChannel(context, manager)
        language(LocalePreference.ENGLISH)
    }

    @After
    fun restore() {
        if (!::backup.isInitialized) return
        instrumentation.runOnMainSync { TaskProgressLiveUpdate.cancelAll(context) }
        manager.cancelAll()
        backup.forEach { (name, values) ->
            val editor = context.getSharedPreferences(name, Context.MODE_PRIVATE).edit().clear()
            values.forEach { (key, value) ->
                when (value) {
                    is String -> editor.putString(key, value)
                    is Long -> editor.putLong(key, value)
                    is Int -> editor.putInt(key, value)
                    is Boolean -> editor.putBoolean(key, value)
                    is Float -> editor.putFloat(key, value)
                    is Set<*> -> editor.putStringSet(key, value.filterIsInstance<String>().toSet())
                }
            }
            editor.commit()
        }
    }

    @Test
    fun terminalNotificationsUseOutcomeTitlesInEveryInterfaceLanguage() {
        val titles = listOf(
            listOf("en", "Task finished", "Task failed", "Task cancelled"),
            listOf("zh", "任务完成", "任务失败", "任务已取消"),
            listOf("it", "Attività completata", "Attività non riuscita", "Attività annullata"),
            listOf("ja", "タスク完了", "タスク失敗", "タスクをキャンセルしました"),
            listOf("ko", "작업 완료", "작업 실패", "작업 취소됨"),
            listOf("es", "Tarea finalizada", "La tarea falló", "Tarea cancelada"),
            listOf("fr", "Tâche terminée", "Échec de la tâche", "Tâche annulée"),
            listOf("de", "Aufgabe abgeschlossen", "Aufgabe fehlgeschlagen", "Aufgabe abgebrochen"),
        )
        titles.forEach { localized ->
            language(localized[0])
            listOf("completed", "failed", "cancelled").forEachIndexed { index, state ->
                TaskProgressLiveUpdate.cancelAll(context)
                TaskProgressWidgetStore(context).clear()
                val session = "terminal-qa-${localized[0]}-$state"
                post(state, session, updatedAt = System.currentTimeMillis())
                val record = awaitRecord(session)
                val actualTitle = record.notification.extras.getCharSequence(Notification.EXTRA_TITLE).toString()
                assertEquals("${localized[0]} / $state", localized[index + 1], actualTitle)
                assertEquals("Terminal QA", record.notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
                assertFalse(record.notification.flags and Notification.FLAG_ONGOING_EVENT != 0)
                if (state != "completed") assertNotEquals(localized[1], actualTitle)
            }
        }
    }

    @Test
    fun aPreparedTerminalSurvivesTheNextRunningTurnAndIslandCancellation() {
        val store = TaskProgressWidgetStore(context)
        val source = store.capture()
        val task = WidgetTask("prepared-terminal", null, "Prepared A", WidgetTaskState.DONE,
            null, 42, 0, 100L, 200L)
        val progress = WidgetProgress(200L, listOf(task))
        val tag = BackgroundTaskNotification.scopedTag(BackgroundTaskNotification.tag(task.sessionId, task.turn), source.device?.key)
        // Preparation is deliberately held before main publication: no sleeps or queue races.
        val epoch = TaskProgressLiveUpdate.currentCompletionGeneration()
        val publish = TaskProgressLiveUpdate.prepareCompletions(context, progress, source, epoch)
        val next = JSONObject().put("version", 1).put("generatedAt", ++snapshotClock)
            .put("tasks", JSONArray().put(JSONObject().put("sessionId", "next-running")
                .put("title", "B").put("state", "running").put("turn", 43).put("startedAt", 300L).put("updatedAt", 300L)))
        assertTrue(store.save(next.toString()))
        instrumentation.runOnMainSync { TaskProgressLiveUpdate.cancelIsland(context); publish.run() }
        awaitRecord(task.sessionId)
        manager.cancel(tag, NativeBridgePolicy.TASK_NOTIFICATION_ID)
        awaitAbsent(tag)
        val repeat = TaskProgressLiveUpdate.prepareCompletions(context, progress, source, epoch)
        instrumentation.runOnMainSync { repeat.run() }
        awaitCompletionIdle()
        assertFalse("the settled attempt remains dismissed", manager.activeNotifications.any { it.tag == tag })
    }

    @Test
    fun aPreparedSuccessCannotOverwriteTheAcceptedFailureOfItsAttempt() {
        val store = TaskProgressWidgetStore(context)
        post("completed", "corrected-prepared", 200L)
        awaitRecord("corrected-prepared")
        val source = store.capture()
        val progress = requireNotNull(store.load())
        val publish = TaskProgressLiveUpdate.prepareCompletions(context, progress, source,
            TaskProgressLiveUpdate.currentCompletionGeneration())
        post("failed", "corrected-prepared", 200L)
        instrumentation.runOnMainSync { publish.run() }
        awaitCompletionIdle()
        assertEquals("Task failed", awaitRecord("corrected-prepared").notification.extras
            .getCharSequence(Notification.EXTRA_TITLE).toString())
    }

    @Test
    fun sameMillisecondCancellationWinsOverAnEarlierPreparedFailure() {
        val store = TaskProgressWidgetStore(context)
        val session = "same-clock-correction"
        post("failed", session, 200L)
        val old = TaskProgressLiveUpdate.prepareCompletions(context, store.load(), store.capture(),
            TaskProgressLiveUpdate.currentCompletionGeneration())
        post("cancelled", session, 200L)
        instrumentation.runOnMainSync { old.run() }
        awaitCompletionIdle()
        val tag = BackgroundTaskNotification.tag(session, 42)
        val prefs = context.getSharedPreferences("dsh_mobile_island", Context.MODE_PRIVATE)
        assertEquals("CANCELLED", prefs.getString("completion_state:$tag", null))
        awaitRecord(session, "Task cancelled")
    }

    @Test
    fun removedTaskCannotReplayAnOlderOutcomeAfterSameClockCorrection() {
        val store = TaskProgressWidgetStore(context)
        val session = "removed-after-correction"
        post("completed", session, 200L)
        val old = TaskProgressLiveUpdate.prepareCompletions(context, store.load(), store.capture(),
            TaskProgressLiveUpdate.currentCompletionGeneration())
        post("failed", session, 200L)
        assertTrue(store.save(JSONObject().put("version", 1).put("generatedAt", ++snapshotClock)
            .put("tasks", JSONArray()).toString()))
        instrumentation.runOnMainSync { old.run() }
        awaitCompletionIdle()
        val tag = BackgroundTaskNotification.tag(session, 42)
        val prefs = context.getSharedPreferences("dsh_mobile_island", Context.MODE_PRIVATE)
        assertEquals("FAILED", prefs.getString("completion_state:$tag", null))
        awaitRecord(session, "Task failed")
    }

    @Test
    fun aReadReceiptArrivingAfterPreparationSuppressesTheTerminal() {
        val store = TaskProgressWidgetStore(context)
        post("completed", "read-after-prepare", 200L)
        val source = store.capture()
        val progress = requireNotNull(store.load())
        val publish = TaskProgressLiveUpdate.prepareCompletions(context, progress, source,
            TaskProgressLiveUpdate.currentCompletionGeneration())
        val tag = BackgroundTaskNotification.tag("read-after-prepare", 42)
        awaitRecord("read-after-prepare") // Same identity is demonstrably postable before the read.
        manager.cancel(tag, NativeBridgePolicy.TASK_NOTIFICATION_ID)
        assertTrue(TaskCompletionReadStore(context).markRead(progress.tasks))
        instrumentation.runOnMainSync { publish.run() }
        awaitCompletionIdle()
        assertFalse(manager.activeNotifications.any { it.tag == tag })
    }

    @Test
    fun aPreparedEarlierAttemptCannotPostOverASameTurnRetry() {
        val store = TaskProgressWidgetStore(context)
        post("completed", "retry-after-prepare", 200L)
        val progress = requireNotNull(store.load())
        val publish = TaskProgressLiveUpdate.prepareCompletions(context, progress, store.capture(),
            TaskProgressLiveUpdate.currentCompletionGeneration())
        val tag = BackgroundTaskNotification.tag("retry-after-prepare", 42)
        awaitRecord("retry-after-prepare")
        manager.cancel(tag, NativeBridgePolicy.TASK_NOTIFICATION_ID)
        val raw = JSONObject().put("version", 1).put("generatedAt", ++snapshotClock)
            .put("tasks", JSONArray().put(JSONObject().put("sessionId", "retry-after-prepare")
                .put("state", "running").put("turn", 42).put("startedAt", 300L).put("updatedAt", 300L)))
        assertTrue(store.save(raw.toString()))
        instrumentation.runOnMainSync { publish.run() }
        awaitCompletionIdle()
        assertFalse(manager.activeNotifications.any { it.tag == tag })
    }

    @Test
    fun repeatedMultipleTerminalsRemainDismissedAndLateAPreservesNewerB() {
        val store = TaskProgressWidgetStore(context)
        val source = store.capture()
        val epoch = TaskProgressLiveUpdate.currentCompletionGeneration()
        val a = WidgetTask("multiple-a", null, "A", WidgetTaskState.DONE, null, 42, 0, 100L, 200L)
        val b = WidgetTask("multiple-b", null, "B", WidgetTaskState.DONE, null, 42, 0, 300L, 400L)
        val preparedA = TaskProgressLiveUpdate.prepareCompletions(context, WidgetProgress(200L, listOf(a)), source, epoch)
        val preparedB = TaskProgressLiveUpdate.prepareCompletions(context, WidgetProgress(400L, listOf(b)), source, epoch)
        instrumentation.runOnMainSync { preparedB.run(); preparedA.run() }
        awaitRecord(a.sessionId); awaitRecord(b.sessionId)
        val tagA = BackgroundTaskNotification.tag(a.sessionId, 42)
        val tagB = BackgroundTaskNotification.tag(b.sessionId, 42)
        assertEquals(tagB, context.getSharedPreferences("dsh_mobile_island", Context.MODE_PRIVATE).getString("completion", null))
        manager.cancel(tagA, NativeBridgePolicy.TASK_NOTIFICATION_ID)
        manager.cancel(tagB, NativeBridgePolicy.TASK_NOTIFICATION_ID)
        awaitAbsent(tagA)
        awaitAbsent(tagB)
        val repeated = TaskProgressLiveUpdate.prepareCompletions(context, WidgetProgress(500L, listOf(a, b)), source, epoch)
        instrumentation.runOnMainSync { repeated.run() }
        awaitCompletionIdle()
        assertFalse(manager.activeNotifications.any { it.tag == tagA || it.tag == tagB })
    }

    @Test
    fun clearingTheStoreInvalidatesAPreparedTerminalWithoutPosting() {
        val store = TaskProgressWidgetStore(context)
        val source = store.capture()
        val task = WidgetTask("cleared-terminal", null, "A", WidgetTaskState.DONE, null, 42, 0, 100L, 200L)
        val publish = TaskProgressLiveUpdate.prepareCompletions(context, WidgetProgress(200L, listOf(task)),
            source, TaskProgressLiveUpdate.currentCompletionGeneration())
        store.clear()
        instrumentation.runOnMainSync { publish.run() }
        awaitCompletionIdle()
        assertFalse(manager.activeNotifications.any { it.tag == BackgroundTaskNotification.tag(task.sessionId, 42) })
    }

    @Test
    fun sameTurnFailureCorrectsAnAlreadyPostedSuccessRecord() {
        val session = "terminal-corrected-qa"
        val now = System.currentTimeMillis()
        post("completed", session, updatedAt = now)
        assertEquals("Task finished", awaitRecord(session).notification.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        post("failed", session, updatedAt = now + 1_000L)
        val record = awaitRecord(session, "Task failed")
        assertEquals("Task failed", record.notification.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        assertEquals(1, manager.activeNotifications.count { it.tag == BackgroundTaskNotification.tag(session, 42) })
    }

    @Test
    fun clockStepBackRetryDoesNotResurrectAfterDismissal() {
        val store = TaskProgressWidgetStore(context)
        val session = "clock-step-back"
        val tag = BackgroundTaskNotification.tag(session, 42)
        fun saveAndPublish(state: String, startedAt: Long, updatedAt: Long) {
            snapshotClock += 1L
            val raw = JSONObject().put("version", 1).put("generatedAt", snapshotClock)
                .put("tasks", JSONArray().put(JSONObject()
                    .put("sessionId", session).put("title", "Terminal QA")
                    .put("state", state).put("turn", 42)
                    .put("startedAt", startedAt).put("updatedAt", updatedAt)))
                .toString()
            assertTrue(store.save(raw))
            awaitCompletionIdle()
        }
        saveAndPublish("completed", startedAt = 400L, updatedAt = 1_000L)
        awaitRecord(session)
        // A retried attempt finishes with an older wall clock than the global latest marker.
        saveAndPublish("completed", startedAt = 500L, updatedAt = 600L)
        awaitRecord(session)
        manager.cancel(tag, NativeBridgePolicy.TASK_NOTIFICATION_ID)
        awaitAbsent(tag)
        saveAndPublish("completed", startedAt = 500L, updatedAt = 600L)
        assertFalse("dismissed clock-step-back retry must not resurrect",
            manager.activeNotifications.any { it.tag == tag })
    }

    @Test
    fun delayedRunningForAlreadySettledAttemptDoesNotResurrectDismissedCompletion() {
        val store = TaskProgressWidgetStore(context)
        val session = "delayed-running-settled"
        val tag = BackgroundTaskNotification.tag(session, 42)
        val prefs = context.getSharedPreferences("dsh_mobile_island", Context.MODE_PRIVATE)
        fun saveTask(state: String, startedAt: Long, updatedAt: Long) {
            snapshotClock += 1L
            val raw = JSONObject().put("version", 1).put("generatedAt", snapshotClock)
                .put("tasks", JSONArray().put(JSONObject()
                    .put("sessionId", session).put("title", "Terminal QA")
                    .put("state", state).put("turn", 42)
                    .put("startedAt", startedAt).put("updatedAt", updatedAt)))
                .toString()
            assertTrue(store.save(raw))
            awaitCompletionIdle()
        }
        saveTask("completed", startedAt = 100L, updatedAt = 200L)
        awaitRecord(session)
        manager.cancel(tag, NativeBridgePolicy.TASK_NOTIFICATION_ID)
        awaitAbsent(tag)
        store.clear()
        saveTask("running", startedAt = 100L, updatedAt = 150L)
        assertFalse("stale running must not arm completion_retry", prefs.contains("completion_retry:$tag"))
        saveTask("completed", startedAt = 100L, updatedAt = 200L)
        assertFalse("dismissed attempt must stay suppressed after stale running",
            manager.activeNotifications.any { it.tag == tag })
    }

    @Test
    fun dismissedTerminalRecordIsNotResurrectedByRepeatedSnapshots() {
        listOf("completed", "failed", "cancelled").forEach { state ->
            val session = "terminal-dismissed-qa-$state"
            val now = System.currentTimeMillis()
            post(state, session, updatedAt = now)
            val tag = awaitRecord(session).tag
            manager.cancel(tag, NativeBridgePolicy.TASK_NOTIFICATION_ID)
            awaitAbsent(tag)
            post(state, session, updatedAt = now + 1_000L)
            assertFalse(manager.activeNotifications.any { it.tag == tag })
        }
    }

    @Test
    fun completionObeysTheTaskRemindersChannelNotTheIslandChannel() {
        val session = "terminal-channel-qa"
        val tag = BackgroundTaskNotification.tag(session, 42)
        val id = NativeBridgePolicy.TASK_NOTIFICATION_CHANNEL_ID
        TaskNotificationPublisher.ensureChannel(context, manager)
        try {
            // The island channel stays enabled in @Before; only the reminders channel is off.
            manager.deleteNotificationChannel(id)
            manager.createNotificationChannel(
                NotificationChannel(id, "blocked by test", NotificationManager.IMPORTANCE_NONE),
            )
            post("completed", session, updatedAt = System.currentTimeMillis())
            assertFalse("a blocked task-reminders channel suppresses the completion",
                manager.activeNotifications.any { it.tag == tag })
        } finally {
            manager.deleteNotificationChannel(id)
            TaskNotificationPublisher.ensureChannel(context, manager)
        }
    }

    @Test
    fun legacyBlockedTaskChannelIsCheckedAfterMigrationBeforeRememberingDelivery() {
        if (Build.VERSION.SDK_INT < 26) return
        val id = NativeBridgePolicy.TASK_NOTIFICATION_CHANNEL_ID
        manager.deleteNotificationChannel(id)
        manager.createNotificationChannel(NotificationChannel("dsh_task_completion", "Legacy", NotificationManager.IMPORTANCE_NONE))
        try {
            post("completed", "legacy-blocked")
            awaitCompletionIdle()
            assertEquals(NotificationManager.IMPORTANCE_NONE, manager.getNotificationChannel(id).importance)
            assertFalse(manager.activeNotifications.any { it.tag == BackgroundTaskNotification.tag("legacy-blocked", 42) })
            assertNull(context.getSharedPreferences("dsh_mobile_island", Context.MODE_PRIVATE).getString("completion", null))
        } finally {
            manager.deleteNotificationChannel("dsh_task_completion")
        }
    }

    @Test
    fun idleAndUnknownSnapshotsDoNotPostCompletion() {
        listOf("idle", "unknown", "").forEach { state ->
            post(state, "terminal-idle-qa")
            assertTrue(manager.activeNotifications.isEmpty())
        }
    }

    private fun language(value: String) {
        context.getSharedPreferences(LocalePreference.PREFERENCES_NAME, Context.MODE_PRIVATE)
            .edit().putString(LocalePreference.KEY, value).commit()
    }

    private fun post(state: String, session: String, updatedAt: Long = System.currentTimeMillis()) {
        snapshotClock = maxOf(snapshotClock + 1L, updatedAt)
        val raw = JSONObject().put("version", 1).put("generatedAt", snapshotClock)
            .put("tasks", JSONArray().put(JSONObject()
                .put("sessionId", session).put("title", "Terminal QA")
                .put("state", state).put("turn", 42).put("updatedAt", updatedAt)))
            .toString()
        assertTrue(TaskProgressWidgetStore(context).save(raw))
        // Run on main so the publish decision is complete before the assertions,
        // not merely queued behind them.
        instrumentation.runOnMainSync { TaskProgressLiveUpdate.update(context) }
        // Exercise the real NotificationManager without crossing its per-package enqueue rate limit.
        awaitCompletionIdle()
    }

    private fun awaitRecord(session: String, title: String? = null): android.service.notification.StatusBarNotification {
        val tag = BackgroundTaskNotification.tag(session, 42)
        val deadline = android.os.SystemClock.elapsedRealtime() + 5_000L
        do {
            val record = manager.activeNotifications.singleOrNull {
                it.tag == tag && it.id == NativeBridgePolicy.TASK_NOTIFICATION_ID
            }
            if (record != null && (title == null || record.notification.extras
                    .getCharSequence(Notification.EXTRA_TITLE).toString() == title)) return record
            android.os.SystemClock.sleep(25L)
        } while (android.os.SystemClock.elapsedRealtime() < deadline)
        throw AssertionError("Expected terminal notification was not published")
    }

    private fun awaitCompletionIdle() {
        val deadline = android.os.SystemClock.elapsedRealtime() + 5_000L
        do {
            var idle = false
            instrumentation.runOnMainSync { idle = TaskProgressLiveUpdate.completionIdle() }
            if (idle) return
            android.os.SystemClock.sleep(10L)
        } while (android.os.SystemClock.elapsedRealtime() < deadline)
        throw AssertionError("Completion preparation did not drain")
    }

    private fun awaitAbsent(tag: String) {
        val deadline = android.os.SystemClock.elapsedRealtime() + 5_000L
        do {
            if (manager.activeNotifications.none { it.tag == tag }) return
            android.os.SystemClock.sleep(25L)
        } while (android.os.SystemClock.elapsedRealtime() < deadline)
        throw AssertionError("Dismissed terminal notification is still present")
    }
}
