package io.github.sayach.dshmobile

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class TaskProgressStoreOrderTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val prefs = context.getSharedPreferences("dsh_mobile_task_progress_widget", Context.MODE_PRIVATE)
    private val store = TaskProgressWidgetStore(context)
    private lateinit var backup: Map<String, *>

    @Before fun before() { backup = prefs.all.toMap(); prefs.edit().clear().commit() }
    @After fun after() {
        val editor = prefs.edit().clear()
        backup.forEach { (key, value) -> when (value) {
            is String -> editor.putString(key, value)
            is Long -> editor.putLong(key, value)
            is Int -> editor.putInt(key, value)
            is Boolean -> editor.putBoolean(key, value)
        } }
        editor.commit()
    }

    private fun snapshot(generation: Long, step: Int) = JSONObject().put("version", 1).put("generatedAt", generation)
        .put("tasks", JSONArray().put(JSONObject().put("sessionId", "order-test").put("title", "Latest task")
            .put("state", "running").put("turn", 1).put("step", step).put("startedAt", 1L).put("updatedAt", generation))).toString()

    @Test fun completionAlsoAcceptsAValidRootWithOmittedParentField() {
        assertTrue(store.save(snapshot(200L, 7)))
        assertTrue(store.complete("order-test", 1))
        assertEquals(WidgetTaskState.DONE, store.load()!!.tasks.single().state)
    }

    @Test fun delayedPollCannotRewindANewerLiveSnapshot() {
        assertTrue(store.save(snapshot(200L, 7)))
        assertFalse(store.save(snapshot(100L, 2)))
        assertEquals(7, store.load()!!.tasks.single().step)
        assertTrue(store.save(snapshot(300L, 8)))
        assertEquals(8, store.load()!!.tasks.single().step)
    }

    @Test fun responseCapturedBeforeAClearCannotRefillTheCopy() {
        val source = store.capture()
        assertTrue(store.save(snapshot(200L, 7), source = source))
        store.clear()
        // The credential is unchanged, but the copy this request read is gone.
        assertFalse(store.save(snapshot(300L, 8), source = source))
        assertNull(store.load())
        // A request captured after the clear starts from the new generation.
        assertTrue(store.save(snapshot(400L, 9), source = store.capture()))
    }

    @Test fun staleComputerResponseCannotOverwriteSelectedComputer() {
        assertTrue(store.save(snapshot(200L, 7)))
        assertFalse(store.save(snapshot(300L, 9), source = store.capture(otherComputer())))
        assertEquals(7, store.load()!!.tasks.single().step)
    }

    /** A row for a computer this test never selects; key alone must not authorize the write. */
    private fun otherComputer() = PairedDeviceRecord(
        instanceId = "a".repeat(64),
        deviceId = "",
        displayName = "Other computer",
        mode = AccessMode.LAN,
        origin = GatewayOrigin.parse("https://192.0.2.10:3443")!!,
        deviceToken = "A".repeat(43),
        expiresAt = Long.MAX_VALUE,
        caCertificate = null,
        lastConnectedAt = null,
        lastReachableAt = null,
        status = PairedDeviceStatus.REACHABLE,
    )
}
