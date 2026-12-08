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

    @Test
    fun widgetLayoutsUseOnlyRemoteViewsSupportedViews() {
        val dir = layoutDir()
        val names = listOf(
            "widget_task_progress_4x1.xml",
            "widget_task_progress_4x2.xml",
            "widget_task_progress_4x4.xml",
            "widget_task_progress_loading.xml",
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
