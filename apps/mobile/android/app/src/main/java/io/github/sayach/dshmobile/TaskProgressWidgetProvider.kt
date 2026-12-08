package io.github.sayach.dshmobile

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.os.Bundle

/**
 * Home-screen providers for the task-progress card.
 *
 * A provider is only a reader: the background event stream writes
 * [TaskProgressWidgetStore] and calls [TaskProgressWidgetUpdater.refreshAll];
 * no widget broadcast starts a service or opens a connection. The 4x2 board
 * and the 4x1 strip share one renderer and one update path.
 */
class TaskProgressWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        TaskProgressWidgetUpdater.update(context, appWidgetManager, appWidgetIds, compact = false)
    }

    override fun onAppWidgetOptionsChanged(context: Context, appWidgetManager: AppWidgetManager, appWidgetId: Int, newOptions: Bundle) {
        TaskProgressWidgetUpdater.update(context, appWidgetManager, intArrayOf(appWidgetId), compact = false)
    }
}

/** 4x1 strip: one row, the most urgent task only. */
class TaskProgressCompactWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        TaskProgressWidgetUpdater.update(context, appWidgetManager, appWidgetIds, compact = true)
    }

    override fun onAppWidgetOptionsChanged(context: Context, appWidgetManager: AppWidgetManager, appWidgetId: Int, newOptions: Bundle) {
        TaskProgressWidgetUpdater.update(context, appWidgetManager, intArrayOf(appWidgetId), compact = true)
    }
}

/** One repaint entry point for both sizes, called from the background stream. */
internal object TaskProgressWidgetUpdater {
    fun refreshAll(context: Context) {
        val manager = AppWidgetManager.getInstance(context)
        update(
            context,
            manager,
            manager.getAppWidgetIds(ComponentName(context, TaskProgressWidgetProvider::class.java)),
            compact = false,
        )
        update(
            context,
            manager,
            manager.getAppWidgetIds(ComponentName(context, TaskProgressCompactWidgetProvider::class.java)),
            compact = true,
        )
    }

    fun update(context: Context, manager: AppWidgetManager, appWidgetIds: IntArray, compact: Boolean) {
        for (appWidgetId in appWidgetIds) {
            // A widget update runs on the home screen: a failure must leave the
            // previous card in place rather than crash the host.
            runCatching {
                manager.updateAppWidget(appWidgetId, TaskProgressWidgetRenderer.render(context, appWidgetId, compact))
            }
        }
    }
}
