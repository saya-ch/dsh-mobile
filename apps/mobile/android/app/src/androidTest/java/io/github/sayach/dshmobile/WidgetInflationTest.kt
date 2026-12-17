package io.github.sayach.dshmobile

import android.content.Context
import android.widget.FrameLayout
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Runtime check that every widget size actually inflates on a device.
 *
 * The static layout test already rejects views outside RemoteViews's allow-list;
 * this applies the real RemoteViews through the framework, which also catches a
 * bad resource reference or an illegal method call that only fails at bind time.
 */
@RunWith(AndroidJUnit4::class)
class WidgetInflationTest {
    private fun snapshot(generatedAt: Long = 1_000L): String {
        val tasks = JSONArray()
            .put(
                JSONObject()
                    .put("sessionId", "root")
                    .put("state", "running")
                    .put("title", "Build the widget")
                    .put("tool", "bash")
                    .put("turn", 2)
                    .put("step", 1)
                    .put("startedAt", 900L)
                    .put("updatedAt", 1_000L),
            )
            .put(
                JSONObject()
                    .put("sessionId", "child")
                    .put("parentSessionId", "root")
                    .put("state", "waiting")
                    .put("title", "Child task")
                    .put("turn", 1)
                    .put("step", 0)
                    .put("startedAt", 800L)
                    .put("updatedAt", 950L),
            )
        return JSONObject().put("version", 1).put("generatedAt", generatedAt).put("tasks", tasks).toString()
    }

    @Test
    fun everyFormatInflates() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val store = TaskProgressWidgetStore(context)
        // The renderer reads the shared store, so keep the device's own snapshot
        // intact: back the whole preference file up and restore it afterwards.
        val preferences = context.getSharedPreferences("dsh_mobile_task_progress_widget", Context.MODE_PRIVATE)
        val previous: Map<String, Any?> = preferences.all
        try {
            // A fresh generatedAt wins the store's rewind check on an already used device.
            assertTrue("fixture snapshot is accepted", store.save(snapshot(System.currentTimeMillis())))
            var failure: Throwable? = null
            instrumentation.runOnMainSync {
                try {
                    val parent = FrameLayout(context)
                    for (format in WidgetFormat.entries) {
                        TaskProgressWidgetRenderer.render(context, format.ordinal + 1, format).apply(context, parent)
                    }
                } catch (error: Throwable) {
                    failure = error
                }
            }
            failure?.let { throw AssertionError("widget inflation failed", it) }
        } finally {
            val restore = preferences.edit().clear()
            previous.forEach { (key, value) ->
                when (value) {
                    is String -> restore.putString(key, value)
                    is Long -> restore.putLong(key, value)
                    is Boolean -> restore.putBoolean(key, value)
                    is Int -> restore.putInt(key, value)
                }
            }
            restore.commit()
        }
    }
}
