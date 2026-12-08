package io.github.sayach.dshmobile

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Bundle

/**
 * Home-screen providers for the task-progress cards.
 *
 * A provider is only a reader: the background event stream writes
 * [TaskProgressWidgetStore] and calls [TaskProgressWidgetUpdater.refreshAll];
 * no widget broadcast starts a service or opens a connection. The three sizes
 * share one renderer and one update path.
 */
abstract class TaskProgressWidgetProviderBase : AppWidgetProvider() {
    protected abstract val format: WidgetFormat

    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        TaskProgressWidgetUpdater.update(context, appWidgetManager, appWidgetIds, format)
    }

    override fun onAppWidgetOptionsChanged(context: Context, appWidgetManager: AppWidgetManager, appWidgetId: Int, newOptions: Bundle) {
        TaskProgressWidgetUpdater.update(context, appWidgetManager, intArrayOf(appWidgetId), format)
    }

    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == ACTION_REFRESH) {
            TaskProgressPolling.refreshNow(context)
            return
        }
        super.onReceive(context, intent)
    }

    companion object {
        /** Sent by the refresh affordance; handled here so no extra receiver is declared. */
        const val ACTION_REFRESH = "io.github.sayach.dshmobile.action.REFRESH_TASK_PROGRESS"
    }
}

/** 4x2 board. */
class TaskProgressWidgetProvider : TaskProgressWidgetProviderBase() {
    override val format = WidgetFormat.BOARD
}

/** 4x4 board: the same rows with a larger budget. */
class TaskProgressLargeWidgetProvider : TaskProgressWidgetProviderBase() {
    override val format = WidgetFormat.LARGE
}

/** 4x1 strip: one row, the most urgent task only. */
class TaskProgressCompactWidgetProvider : TaskProgressWidgetProviderBase() {
    override val format = WidgetFormat.STRIP
}

/** One repaint entry point for every size, called from the background stream. */
internal object TaskProgressWidgetUpdater {
    private class Target(val provider: Class<*>, val format: WidgetFormat)

    private val TARGETS = listOf(
        Target(TaskProgressWidgetProvider::class.java, WidgetFormat.BOARD),
        Target(TaskProgressLargeWidgetProvider::class.java, WidgetFormat.LARGE),
        Target(TaskProgressCompactWidgetProvider::class.java, WidgetFormat.STRIP),
    )

    fun refreshAll(context: Context) {
        val manager = AppWidgetManager.getInstance(context)
        for (target in TARGETS) {
            update(context, manager, manager.getAppWidgetIds(ComponentName(context, target.provider)), target.format)
        }
    }

    fun update(context: Context, manager: AppWidgetManager, appWidgetIds: IntArray, format: WidgetFormat) {
        for (appWidgetId in appWidgetIds) {
            // A widget update runs on the home screen: a failure must leave the
            // previous card in place rather than crash the host.
            runCatching {
                manager.updateAppWidget(appWidgetId, TaskProgressWidgetRenderer.render(context, appWidgetId, format))
            }
        }
    }
}
