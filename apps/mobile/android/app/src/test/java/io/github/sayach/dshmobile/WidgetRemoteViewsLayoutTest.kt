package io.github.sayach.dshmobile

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Element

/**
 * RemoteViews inflates only a fixed view allow-list; anything else fails when
 * the widget is added to a home screen, not at build time. This test reads the
 * widget layouts and rejects an unsupported element before it reaches a device
 * (a plain `View` accent bar was exactly such a failure).
 */
class WidgetRemoteViewsLayoutTest {
    private val supported = setOf(
        "FrameLayout", "LinearLayout", "RelativeLayout", "GridLayout",
        "AdapterViewFlipper", "ListView", "GridView", "StackView", "ViewFlipper",
        "TextView", "Button", "ImageView", "ImageButton", "ProgressBar",
        "Chronometer", "AnalogClock",
    )

    private fun layoutDir(): File = listOf(
        File("src/main/res/layout"),
        File("apps/mobile/android/app/src/main/res/layout"),
    ).firstOrNull { it.isDirectory } ?: error("widget layout directory not found from ${File(".").absolutePath}")

    private fun ids(layout: File): Set<String> {
        val document = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(layout)
        val nodes = document.getElementsByTagName("*")
        return (0 until nodes.length).mapNotNull { index ->
            val id = (nodes.item(index) as Element).getAttribute("android:id")
            id.substringAfterLast('/').takeIf { it.isNotEmpty() }
        }.toSet()
    }

    @Test
    fun eachWidgetSizeDeclaresItsSummaryAndRecentTaskRows() {
        val dir = layoutDir()
        val strip = ids(File(dir, "widget_task_progress_4x1.xml"))
        val board = ids(File(dir, "widget_task_progress_4x2.xml"))
        val large = ids(File(dir, "widget_task_progress_4x4.xml"))

        assertTrue(strip.containsAll(setOf("widget_task_summary_active", "widget_task_summary_done", "widget_task_compact_title")))
        assertTrue(board.containsAll(setOf("widget_task_header_counts", "widget_task_rows")))
        assertTrue(large.containsAll(setOf(
            "widget_task_summary_active", "widget_task_summary_done", "widget_task_summary_waiting", "widget_task_summary_failed",
            "widget_task_rows",
        )))
        // The board layouts add this one row layout per task instead of repeating rows.
        val row = ids(File(dir, "widget_task_row.xml"))
        assertTrue(row.containsAll(setOf(
            "widget_task_row", "widget_task_row_icon", "widget_task_row_title", "widget_task_row_state", "widget_task_row_time",
        )))
    }

    @Test
    fun widgetLayoutsUseOnlyRemoteViewsSupportedViews() {
        val dir = layoutDir()
        val names = listOf(
            "widget_task_progress_4x1.xml",
            "widget_task_progress_4x2.xml",
            "widget_task_progress_4x4.xml",
            "widget_task_progress_loading.xml",
            "widget_task_row.xml",
        )
        val factory = DocumentBuilderFactory.newInstance()
        for (name in names) {
            val document = factory.newDocumentBuilder().parse(File(dir, name))
            val nodes = document.getElementsByTagName("*")
            for (index in 0 until nodes.length) {
                val tag = (nodes.item(index) as Element).tagName
                assertTrue("$name uses <$tag>, which RemoteViews cannot inflate", tag in supported)
            }
        }
    }
}
