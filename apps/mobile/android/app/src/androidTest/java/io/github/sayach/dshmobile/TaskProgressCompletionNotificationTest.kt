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
    private val stores = listOf("dsh_mobile_task_progress_widget", "dsh_mobile_island", LocalePreference.PREFERENCES_NAME)
    private lateinit var backup: Map<String, Map<String, *>>
    private var snapshotClock = System.currentTimeMillis()

    @Before
    fun prepare() {
        backup = stores.associateWith { context.getSharedPreferences(it, Context.MODE_PRIVATE).all.toMap() }
        if (Build.VERSION.SDK_INT >= 33) {
            instrumentation.uiAutomation.grantRuntimePermission(
                context.packageName, android.Manifest.permission.POST_NOTIFICATIONS,
            )
        }
        stores.forEach { context.getSharedPreferences(it, Context.MODE_PRIVATE).edit().clear().commit() }
        manager.cancelAll()
        TaskProgressLiveUpdate.ensureChannel(context, manager)
        language(LocalePreference.ENGLISH)
    }

    @After
    fun restore() {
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
        android.os.SystemClock.sleep(350L)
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

    private fun awaitAbsent(tag: String) {
        val deadline = android.os.SystemClock.elapsedRealtime() + 5_000L
        do {
            if (manager.activeNotifications.none { it.tag == tag }) return
            android.os.SystemClock.sleep(25L)
        } while (android.os.SystemClock.elapsedRealtime() < deadline)
        throw AssertionError("Dismissed terminal notification is still present")
    }
}
