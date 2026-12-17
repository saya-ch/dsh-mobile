package io.github.sayach.dshmobile

import android.content.Context
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Typeface
import android.util.TypedValue
import android.view.ContextThemeWrapper
import android.view.View
import android.widget.FrameLayout
import android.widget.TextView
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.Locale
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Opt-in rendering evidence; only the cached widget snapshot is temporarily replaced. */
@RunWith(AndroidJUnit4::class)
class WidgetStatusCaptureTest {
    @Test fun captureLargeStatusRow() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        assumeTrue(InstrumentationRegistry.getArguments().getString("captureWidgetStatus") == "true")
        val app = instrumentation.targetContext
        check(!BackgroundNotificationService.isHosting() && !TaskProgressForegroundSync.isSessionRunning())
        val prefs = app.getSharedPreferences("dsh_mobile_task_progress_widget", Context.MODE_PRIVATE)
        val backup = prefs.all.toMap()
        val now = System.currentTimeMillis()
        val tasks = JSONArray()
        listOf(
            "running" to "整理项目文档", "waiting" to "确认远程连接方案",
            "completed" to "完成任务通知与会话跳转", "completed" to "检查构建结果", "completed" to "同步项目资料",
        ).forEachIndexed { index, (state, title) ->
            tasks.put(JSONObject().put("sessionId", "widget-design-${now}-$index")
                .put("state", state).put("title", title).put("turn", 1).put("step", 2)
                .put("startedAt", now - 120_000).put("updatedAt", now - index * 1_000L))
        }
        try {
            check(prefs.edit().putString("snapshot", JSONObject().put("version", 1).put("generatedAt", now)
                .put("tasks", tasks).toString()).putLong("savedAt", now)
                .putString("device", BackgroundNotificationService.activeDevice(app)?.key.orEmpty()).commit())
            var failure: Throwable? = null
            instrumentation.runOnMainSync {
                try {
                    for (night in listOf(false, true)) {
                        val config = Configuration(app.resources.configuration).apply {
                            setLocale(Locale.SIMPLIFIED_CHINESE)
                            fontScale = 1f
                            uiMode = (uiMode and Configuration.UI_MODE_NIGHT_MASK.inv()) or
                                if (night) Configuration.UI_MODE_NIGHT_YES else Configuration.UI_MODE_NIGHT_NO
                        }
                        val context = ContextThemeWrapper(app.createConfigurationContext(config), android.R.style.Theme_Material_Light_NoActionBar)
                        val density = context.resources.displayMetrics.density
                        fun dp(value: Float) = (value * density + 0.5f).toInt()
                        for (width in listOf(250, 360, 390)) {
                            val parent = FrameLayout(context)
                            val view = TaskProgressWidgetRenderer.render(context, 9940 + width, WidgetFormat.LARGE).apply(context, parent)
                            view.measure(View.MeasureSpec.makeMeasureSpec(dp(width.toFloat()), View.MeasureSpec.EXACTLY),
                                View.MeasureSpec.makeMeasureSpec(dp(420f), View.MeasureSpec.EXACTLY))
                            view.layout(0, 0, view.measuredWidth, view.measuredHeight)
                            val ids = listOf(R.id.widget_task_summary_active, R.id.widget_task_summary_done,
                                R.id.widget_task_summary_waiting, R.id.widget_task_summary_failed)
                            val cells = ids.map { view.findViewById<TextView>(it) }
                            check(cells.map { it.parent }.distinct().size == 1)
                            check(cells.map { it.top }.distinct().size == 1)
                            check(cells.map { it.textSize }.distinct().size == 1)
                            val baseline = TextView(context).apply {
                                text = cells.first().text
                                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                                setTypeface(typeface, Typeface.BOLD)
                                setPadding(0, dp(3f), 0, dp(3f))
                            }
                            baseline.measure(View.MeasureSpec.makeMeasureSpec(cells.first().width, View.MeasureSpec.EXACTLY),
                                View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED))
                            println("WIDGET width=$width night=$night oldHeight=${baseline.measuredHeight / density} newHeight=${cells.first().height / density} ratio=${cells.first().height.toFloat() / baseline.measuredHeight}")
                            cells.forEach { cell ->
                                val ellipsis = cell.layout?.let { layout -> (0 until layout.lineCount).sumOf { layout.getEllipsisCount(it) } } ?: 0
                                println("CELL text=${cell.text} width=${cell.width / density} fontPx=${cell.textSize} ellipsis=$ellipsis")
                                if (width >= 360) assertEquals("normal Chinese 4-column size must show its count", 0, ellipsis)
                            }
                            val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
                            view.draw(Canvas(bitmap))
                            val output = File(app.getExternalFilesDir(null), "task-ui-design").apply { mkdirs() }
                            File(output, "widget-4x4-${if (night) "night" else "day"}-$width.png").outputStream().use {
                                check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it))
                            }
                            bitmap.recycle()
                        }
                    }
                } catch (error: Throwable) { failure = error }
            }
            failure?.let { throw it }
        } finally {
            val editor = prefs.edit().clear()
            backup.forEach { (key, value) -> when (value) {
                is String -> editor.putString(key, value)
                is Boolean -> editor.putBoolean(key, value)
                is Int -> editor.putInt(key, value)
                is Long -> editor.putLong(key, value)
                is Float -> editor.putFloat(key, value)
                is Set<*> -> editor.putStringSet(key, value.filterIsInstance<String>().toSet())
            } }
            check(editor.commit())
        }
    }
}
