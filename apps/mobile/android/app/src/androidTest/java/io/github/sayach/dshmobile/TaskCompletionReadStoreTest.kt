package io.github.sayach.dshmobile

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** Exercises Android's real SharedPreferences; run only in the isolated instrumentation app. */
@RunWith(AndroidJUnit4::class)
class TaskCompletionReadStoreTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val preferences = context.getSharedPreferences(WIDGET_PREFERENCES, Context.MODE_PRIVATE)
    private val preferenceNames = listOf(
        WIDGET_PREFERENCES, "dsh_mobile_background_notifications", LocalePreference.PREFERENCES_NAME,
        "dsh_mobile_devices_v1",
    )
    private lateinit var backup: Map<String, Map<String, *>>

    @Before
    fun prepare() {
        backup = preferenceNames.associateWith { name ->
            context.getSharedPreferences(name, Context.MODE_PRIVATE).all.mapValues { (_, value) ->
                if (value is Set<*>) value.toSet() else value
            }
        }
        preferenceNames.forEach { name ->
            assertTrue(context.getSharedPreferences(name, Context.MODE_PRIVATE).edit().clear().commit())
        }
    }

    @After
    fun restore() {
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
            assertTrue(editor.commit())
        }
    }

    @Test
    fun tenCompletionsStayReadThroughFreshStoreWithoutChangingHostSnapshot() {
        val completions = (1..10).map { task("completed-$it") }
        val others = listOf(
            task("waiting", WidgetTaskState.WAITING), task("running", WidgetTaskState.RUNNING),
            task("failed", WidgetTaskState.FAILED), task("cancelled", WidgetTaskState.CANCELLED),
            task("idle", WidgetTaskState.IDLE), task("child").copy(parentSessionId = "completed-1"),
        )
        val progress = cache(completions + others)
        val store = TaskCompletionReadStore(context)
        val expected = WidgetSummary(waiting = 1, running = 1, failed = 1, total = 15, completed = 10)
        assertEquals(expected, store.summary(progress))
        val hostValues = preferences.all.toMap()
        assertTrue(store.markRead(progress.tasks))
        // Empty commit waits for the preceding apply's on-disk persistence before recreating the store.
        assertTrue(preferences.edit().commit())
        val fresh = TaskCompletionReadStore(context)
        assertEquals(expected.copy(completed = 0), fresh.summary(TaskProgressWidgetStore(context).load()))
        completions.forEach { assertTrue(fresh.isRead(it)) }
        others.forEach { assertFalse(fresh.isRead(it)) }
        assertEquals(hostValues, preferences.all.filterKeys { it != TaskCompletionReadStore.KEY_READ_RECEIPTS })
        assertEquals(10, receipts().length())
        val savedReceipts = preferences.getString(TaskCompletionReadStore.KEY_READ_RECEIPTS, null)
        assertFalse(fresh.markRead(completions))
        assertEquals(savedReceipts, preferences.getString(TaskCompletionReadStore.KEY_READ_RECEIPTS, null))
    }

    @Test
    fun repeatedSameTurnSnapshotsAndRenamesNeverResetAReceipt() {
        val original = task("stable-session")
        cache(listOf(original))
        assertTrue(TaskCompletionReadStore(context).markRead(listOf(original)))
        val receipt = preferences.getString(TaskCompletionReadStore.KEY_READ_RECEIPTS, null)
        listOf(900L, 50L, 2_000L).forEachIndexed { index, clock ->
            val repeated = original.copy(title = "Renamed $index", step = index + 2, updatedAt = clock)
            val progress = cache(listOf(repeated), generatedAt = clock)
            val fresh = TaskCompletionReadStore(context)
            assertEquals(0, fresh.summary(progress).completed)
            assertTrue(fresh.isRead(repeated))
            assertFalse(fresh.markRead(listOf(repeated)))
        }
        assertEquals(receipt, preferences.getString(TaskCompletionReadStore.KEY_READ_RECEIPTS, null))
    }

    @Test
    fun aNewTurnIsUnreadAndAnOldTurnCannotMarkItRead() {
        val original = task("next-turn")
        cache(listOf(original))
        val store = TaskCompletionReadStore(context)
        assertTrue(store.markRead(listOf(original)))
        val next = original.copy(turn = original.turn + 1, updatedAt = 500L)
        val progress = cache(listOf(next))
        assertEquals(1, store.summary(progress).completed)
        assertFalse(store.isRead(next))
        assertFalse(store.markRead(listOf(original)))
        assertEquals(1, store.summary(progress).completed)
        assertTrue(store.markRead(listOf(next)))
        assertEquals(0, TaskCompletionReadStore(context).summary(progress).completed)
    }

    @Test
    fun aGenuinelyNewerRetryInTheSameTurnIsUnread() {
        val original = task("retry")
        cache(listOf(original))
        val store = TaskCompletionReadStore(context)
        assertTrue(store.markRead(listOf(original)))
        val retry = original.copy(startedAt = original.startedAt + 1_000L, updatedAt = 2_000L)
        val progress = cache(listOf(retry))
        assertEquals(original.turn, retry.turn)
        assertEquals(1, store.summary(progress).completed)
        assertFalse(store.isRead(retry))
        assertFalse(store.markRead(listOf(original)))
        assertTrue(store.markRead(listOf(retry)))
        assertEquals(0, TaskCompletionReadStore(context).summary(progress).completed)
    }

    @Test
    fun selectiveReadingPreservesOtherUnreadSuccessesAndReceiptsAcrossOmittedSnapshots() {
        val tasks = (1..10).map { task("selective-$it") }
        val store = TaskCompletionReadStore(context)
        val progress = cache(tasks)
        assertTrue(store.markRead(tasks.take(3)))
        assertEquals(7, store.summary(progress).completed)
        tasks.take(3).forEach { assertTrue(store.isRead(it)) }
        tasks.drop(3).forEach { assertFalse(store.isRead(it)) }
        val omitted = cache(tasks.drop(3))
        assertEquals(7, store.summary(omitted).completed)
        assertTrue(store.markRead(tasks.drop(3).take(1)))
        assertEquals(6, store.summary(cache(tasks)).completed)
        assertTrue(TaskCompletionReadStore(context).isRead(tasks.first()))
    }

    @Test
    fun onlyStillPresentSuccessfulRootsCanAcquireReceipts() {
        val invalid = listOf(
            task("failed", WidgetTaskState.FAILED), task("cancelled", WidgetTaskState.CANCELLED),
            task("running", WidgetTaskState.RUNNING), task("waiting", WidgetTaskState.WAITING),
            task("idle", WidgetTaskState.IDLE), task("child").copy(parentSessionId = "root"),
        )
        cache(invalid)
        val store = TaskCompletionReadStore(context)
        assertFalse(store.markRead(invalid))
        assertFalse(store.markRead(invalid.map { it.copy(state = WidgetTaskState.DONE, parentSessionId = null) }))
        assertFalse(store.markRead(listOf(task("absent"))))
        assertFalse(store.markRead(emptyList()))
        assertFalse(preferences.contains(TaskCompletionReadStore.KEY_READ_RECEIPTS))
        invalid.forEach { assertFalse(store.isRead(it)) }
        val removed = task("removed")
        cache(listOf(removed))
        cache(emptyList())
        assertFalse(store.markRead(listOf(removed)))
        preferences.edit().remove(TaskProgressWidgetStore.KEY_SNAPSHOT).commit()
        assertFalse(store.markRead(listOf(removed)))
        assertEquals(WidgetSummary(0, 0, 0, 0, 0), store.summary(null))
    }

    @Test
    fun staleDeviceSourcesAreRejectedAndIdenticalTasksHaveIndependentDeviceReceipts() {
        val first = device('a')
        val second = device('b')
        PairedDeviceStore(context).upsert(first)
        PairedDeviceStore(context).upsert(second)
        select(first)
        val task = task("shared-session")
        val store = TaskCompletionReadStore(context)
        cache(listOf(task))
        assertTrue(store.markRead(listOf(task), first.key))
        assertTrue(store.isRead(task, first.key))
        select(second)
        // The cached snapshot is still bound to the first device, so it is not eligible.
        assertFalse(store.markRead(listOf(task), second.key))
        val secondProgress = cache(listOf(task))
        val before = preferences.getString(TaskCompletionReadStore.KEY_READ_RECEIPTS, null)
        assertFalse(store.markRead(listOf(task), first.key))
        assertEquals(before, preferences.getString(TaskCompletionReadStore.KEY_READ_RECEIPTS, null))
        assertFalse(store.isRead(task))
        assertEquals(1, store.summary(secondProgress).completed)
        assertTrue(store.markRead(listOf(task), second.key))
        assertEquals(2, receipts().length())
        select(first)
        assertEquals(0, TaskCompletionReadStore(context).summary(cache(listOf(task))).completed)
    }

    @Test
    fun receiptHistoryIsBoundedAndStoresOnlyOpaqueTokens() {
        val tasks = (0..1024).map { task("private-session-$it").copy(title = "Private task title $it") }
        val store = TaskCompletionReadStore(context)
        tasks.chunked(TaskProgressWidgetModel.MAX_PARSED_TASKS).forEach { chunk ->
            cache(chunk)
            assertTrue(store.markRead(chunk))
        }
        val encoded = preferences.getString(TaskCompletionReadStore.KEY_READ_RECEIPTS, null)!!
        val receipts = JSONArray(encoded)
        assertEquals(1024, receipts.length())
        for (index in 0 until receipts.length()) assertTrue(Regex("^[0-9a-f]{64}$").matches(receipts.getString(index)))
        assertFalse(encoded.contains("private-session"))
        assertFalse(encoded.contains("Private task title"))
        assertTrue(encoded.length < 128 * 1024)
        assertFalse(store.isRead(tasks.first()))
        assertTrue(store.isRead(tasks[1]))
        assertTrue(TaskCompletionReadStore(context).isRead(tasks.last()))
    }

    @Test
    fun independentStoreWritersPreserveBothReceipts() {
        val tasks = listOf(task("concurrent-a"), task("concurrent-b"))
        val progress = cache(tasks)
        val start = CountDownLatch(1)
        val executor = Executors.newFixedThreadPool(2)
        try {
            val results = tasks.map { task ->
                executor.submit<Boolean> {
                    check(start.await(5, TimeUnit.SECONDS))
                    TaskCompletionReadStore(context).markRead(listOf(task))
                }
            }
            start.countDown()
            results.forEach { assertTrue(it.get(10, TimeUnit.SECONDS)) }
            assertEquals(0, TaskCompletionReadStore(context).summary(progress).completed)
            assertEquals(2, receipts().length())
        } finally {
            start.countDown()
            executor.shutdownNow()
            assertTrue(executor.awaitTermination(5, TimeUnit.SECONDS))
        }
    }

    @Test
    fun malformedReceiptStorageDoesNotHideNewCompletions() {
        val task = task("corrupt-receipts")
        val progress = cache(listOf(task))
        preferences.edit().putString(TaskCompletionReadStore.KEY_READ_RECEIPTS, "not JSON").commit()
        val store = TaskCompletionReadStore(context)
        assertEquals(1, store.summary(progress).completed)
        assertFalse(store.isRead(task))
        assertTrue(store.markRead(listOf(task)))
        assertEquals(1, receipts().length())
        assertEquals(0, TaskCompletionReadStore(context).summary(progress).completed)
    }

    private fun task(id: String, state: WidgetTaskState = WidgetTaskState.DONE) = WidgetTask(
        sessionId = id, parentSessionId = null, title = "Task $id", state = state, tool = null,
        turn = 1, step = 1, startedAt = 100L, updatedAt = 200L,
    )

    /** Seed real stored Host data without invoking service/notification publishers. */
    private fun cache(tasks: List<WidgetTask>, generatedAt: Long = 300L): WidgetProgress {
        val array = JSONArray()
        tasks.forEach { task ->
            array.put(JSONObject().put("sessionId", task.sessionId)
                .put("parentSessionId", task.parentSessionId ?: JSONObject.NULL).put("title", task.title)
                .put("state", when (task.state) {
                    WidgetTaskState.DONE -> "completed"
                    else -> task.state.name.lowercase()
                }).put("tool", task.tool ?: JSONObject.NULL).put("turn", task.turn).put("step", task.step)
                .put("startedAt", task.startedAt).put("updatedAt", task.updatedAt))
        }
        val payload = JSONObject().put("version", 1).put("generatedAt", generatedAt).put("tasks", array).toString()
        val selected = BackgroundNotificationService.activeDevice(context)?.key.orEmpty()
        assertTrue(preferences.edit().putString(TaskProgressWidgetStore.KEY_SNAPSHOT, payload)
            .putLong("savedAt", 123L).putString("device", selected).commit())
        return requireNotNull(TaskProgressWidgetStore(context).load())
    }

    private fun receipts(): JSONArray = JSONArray(preferences.getString(TaskCompletionReadStore.KEY_READ_RECEIPTS, "[]"))

    private fun device(identity: Char) = PairedDeviceRecord(
        instanceId = identity.toString().repeat(64), deviceId = identity.toString().repeat(32),
        displayName = "Receipt fixture $identity", mode = AccessMode.REMOTE,
        origin = requireNotNull(GatewayOrigin.parse("https://receipt-$identity.example.com")),
        deviceToken = "t".repeat(43), expiresAt = Long.MAX_VALUE, caCertificate = null,
        lastConnectedAt = 1L, lastReachableAt = null, status = PairedDeviceStatus.UNKNOWN,
    )

    private fun select(device: PairedDeviceRecord) {
        assertTrue(context.getSharedPreferences(LocalePreference.PREFERENCES_NAME, Context.MODE_PRIVATE).edit()
            .putString("last_device_key", device.key).commit())
        assertEquals(device.key, BackgroundNotificationService.activeDevice(context)?.key)
    }

    private companion object {
        const val WIDGET_PREFERENCES = "dsh_mobile_task_progress_widget"
    }
}
