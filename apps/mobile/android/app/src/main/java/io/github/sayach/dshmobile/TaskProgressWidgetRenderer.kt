package io.github.sayach.dshmobile

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.view.View
import android.widget.RemoteViews
import androidx.core.content.ContextCompat
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** Home-screen sizes share one renderer; only the layout and row budget differ. */
enum class WidgetFormat { BOARD, LARGE, STRIP }

/**
 * Renders the 4x2 board, the 4x4 board and the 4x1 strip from the stored
 * snapshot and the background service status.
 *
 * RemoteViews only: no Compose, no Glance, no API above the App's minSdk. Every
 * decision is a lookup, so an interrupted or empty store still yields a valid
 * card instead of an exception on the home screen. Tapping a row reuses the
 * notification route (`/?dsh-session=...`) so both entry points land on the
 * same Session view.
 */
internal object TaskProgressWidgetRenderer {
    private const val BOARD_ROWS = 3
    private const val LARGE_ROWS = 6

    private val ROW_IDS = intArrayOf(
        R.id.widget_task_row_0, R.id.widget_task_row_1, R.id.widget_task_row_2,
        R.id.widget_task_row_3, R.id.widget_task_row_4, R.id.widget_task_row_5,
    )
    private val ICON_IDS = intArrayOf(
        R.id.widget_task_row_icon_0, R.id.widget_task_row_icon_1, R.id.widget_task_row_icon_2,
        R.id.widget_task_row_icon_3, R.id.widget_task_row_icon_4, R.id.widget_task_row_icon_5,
    )
    private val TITLE_IDS = intArrayOf(
        R.id.widget_task_row_title_0, R.id.widget_task_row_title_1, R.id.widget_task_row_title_2,
        R.id.widget_task_row_title_3, R.id.widget_task_row_title_4, R.id.widget_task_row_title_5,
    )
    private val STATE_IDS = intArrayOf(
        R.id.widget_task_row_state_0, R.id.widget_task_row_state_1, R.id.widget_task_row_state_2,
        R.id.widget_task_row_state_3, R.id.widget_task_row_state_4, R.id.widget_task_row_state_5,
    )
    private val TIME_IDS = intArrayOf(
        R.id.widget_task_row_time_0, R.id.widget_task_row_time_1, R.id.widget_task_row_time_2,
        R.id.widget_task_row_time_3, R.id.widget_task_row_time_4, R.id.widget_task_row_time_5,
    )

    private class Facts(
        val progress: WidgetProgress?,
        val savedAt: Long,
        val now: Long,
        val enabled: Boolean,
        val connected: Boolean,
    )

    private fun facts(context: Context): Facts {
        val store = TaskProgressWidgetStore(context)
        val status = runCatching { BackgroundNotificationService.status(context) }.getOrNull()
        val sessionRunning = runCatching { TaskProgressForegroundSync.isSessionRunning() }.getOrDefault(false)
        val foregroundEnabled = sessionRunning
        val foregroundConnected = runCatching { TaskProgressForegroundSync.isConnected() }.getOrDefault(false)
        return Facts(
            progress = store.load(),
            savedAt = store.savedAt(),
            now = System.currentTimeMillis(),
            enabled = status?.optBoolean("enabled") == true || foregroundEnabled,
            connected = status?.optBoolean("connected") == true || foregroundConnected,
        )
    }

    fun render(context: Context, appWidgetId: Int, format: WidgetFormat = WidgetFormat.BOARD): RemoteViews =
        if (format == WidgetFormat.STRIP) renderStrip(context, appWidgetId) else renderBoard(context, appWidgetId, format)

    private fun renderBoard(context: Context, appWidgetId: Int, format: WidgetFormat): RemoteViews {
        val large = format == WidgetFormat.LARGE
        val views = RemoteViews(
            context.packageName,
            if (large) R.layout.widget_task_progress_4x4 else R.layout.widget_task_progress_4x2,
        )
        val facts = facts(context)

        val statusLabel: Int
        val statusColor: Int
        when {
            facts.connected -> { statusLabel = R.string.widget_task_status_connected; statusColor = R.color.app_success }
            facts.enabled -> { statusLabel = R.string.widget_task_status_disconnected; statusColor = R.color.app_error }
            else -> { statusLabel = R.string.widget_task_status_off; statusColor = R.color.app_secondary }
        }
        views.setTextViewText(R.id.widget_task_header_status, context.getString(statusLabel))
        views.setTextColor(R.id.widget_task_header_status, ContextCompat.getColor(context, statusColor))
        val summary = TaskCompletionReadStore(context).summary(facts.progress)
        views.setTextViewText(
            R.id.widget_task_summary_active,
            context.getString(
                if (large) R.string.widget_task_large_counts_active else R.string.widget_task_counts_active,
                summary.running + summary.waiting,
            ),
        )
        views.setTextViewText(
            if (large) R.id.widget_task_summary_done else R.id.widget_task_header_counts,
            context.getString(
                if (large) R.string.widget_task_large_counts_done else R.string.widget_task_counts_done,
                summary.completed,
            ),
        )
        if (large) {
            // The larger board also shows the waiting and failed subsets as detail.
            views.setTextViewText(R.id.widget_task_summary_waiting, context.getString(R.string.widget_task_large_counts_waiting, summary.waiting))
            views.setTextViewText(R.id.widget_task_summary_failed, context.getString(R.string.widget_task_large_counts_failed, summary.failed))
            views.setContentDescription(R.id.widget_task_summary_active, context.getString(R.string.widget_task_counts_active, summary.running + summary.waiting))
            views.setContentDescription(R.id.widget_task_summary_done, context.getString(R.string.task_list_completed) + " " + summary.completed)
            views.setContentDescription(R.id.widget_task_summary_waiting, context.getString(R.string.widget_task_counts_waiting, summary.waiting))
            views.setContentDescription(R.id.widget_task_summary_failed, context.getString(R.string.widget_task_counts_failed, summary.failed))
        }

        val tasks = TaskProgressWidgetModel.recentTasks(facts.progress, if (large) LARGE_ROWS else BOARD_ROWS)
        views.setViewVisibility(R.id.widget_task_rows, if (tasks.isEmpty()) View.GONE else View.VISIBLE)
        views.setViewVisibility(R.id.widget_task_empty, if (tasks.isEmpty()) View.VISIBLE else View.GONE)
        for (index in 0 until (if (large) LARGE_ROWS else BOARD_ROWS)) {
            val task = tasks.getOrNull(index)
            if (task == null) {
                views.setViewVisibility(ROW_IDS[index], View.GONE)
                continue
            }
            views.setViewVisibility(ROW_IDS[index], View.VISIBLE)
            views.setInt(ROW_IDS[index], "setBackgroundResource", rowBackground(task.state))
            views.setInt(STATE_IDS[index], "setBackgroundResource", chipBackground(task.state))
            views.setImageViewResource(ICON_IDS[index], stateIcon(task.state))
            views.setTextViewText(TITLE_IDS[index], task.title)
            views.setTextViewText(STATE_IDS[index], stateText(context, task))
            views.setTextColor(STATE_IDS[index], ContextCompat.getColor(context, stateColor(task.state)))
            views.setTextViewText(TIME_IDS[index], TaskProgressWidgetModel.elapsedLabel(elapsedOf(task, facts.now)))
            views.setOnClickPendingIntent(
                ROW_IDS[index],
                openSession(context, appWidgetId, index, task.sessionId) ?: openApp(context, appWidgetId),
            )
        }

        views.setTextViewText(R.id.widget_task_footer, footer(context, facts.savedAt, facts.now))
        views.setOnClickPendingIntent(R.id.widget_task_root, openApp(context, appWidgetId))
        views.setOnClickPendingIntent(R.id.widget_task_refresh, refreshIntent(context, appWidgetId))
        return views
    }

    private fun renderStrip(context: Context, appWidgetId: Int): RemoteViews {
        val views = RemoteViews(context.packageName, R.layout.widget_task_progress_4x1)
        val facts = facts(context)
        val task = TaskProgressWidgetModel.recentTasks(facts.progress, 1).firstOrNull()

        val summary = TaskCompletionReadStore(context).summary(facts.progress)
        views.setTextViewText(
            R.id.widget_task_summary_active,
            context.getString(R.string.widget_task_counts_active, summary.running + summary.waiting),
        )
        views.setTextViewText(
            R.id.widget_task_summary_done,
            context.getString(R.string.widget_task_counts_done, summary.completed),
        )
        views.setTextViewText(
            R.id.widget_task_compact_title,
            task?.title ?: context.getString(R.string.widget_task_counts_empty),
        )
        if (task == null) {
            views.setTextViewText(R.id.widget_task_compact_state, context.getString(connectionLabel(facts)))
            views.setTextColor(
                R.id.widget_task_compact_state,
                ContextCompat.getColor(context, if (facts.connected) R.color.app_success else R.color.app_secondary),
            )
            views.setInt(R.id.widget_task_compact_state, "setBackgroundResource", android.R.color.transparent)
            views.setViewVisibility(R.id.widget_task_compact_time, View.GONE)
            views.setOnClickPendingIntent(R.id.widget_task_compact_root, openApp(context, appWidgetId))
        } else {
            views.setTextViewText(R.id.widget_task_compact_state, stateText(context, task))
            views.setTextColor(R.id.widget_task_compact_state, ContextCompat.getColor(context, stateColor(task.state)))
            views.setInt(R.id.widget_task_compact_state, "setBackgroundResource", chipBackground(task.state))
            views.setTextViewText(
                R.id.widget_task_compact_time,
                TaskProgressWidgetModel.elapsedLabel(elapsedOf(task, facts.now)),
            )
            views.setViewVisibility(R.id.widget_task_compact_time, View.VISIBLE)
            views.setOnClickPendingIntent(
                R.id.widget_task_compact_root,
                openSession(context, appWidgetId, 0, task.sessionId) ?: openApp(context, appWidgetId),
            )
        }
        views.setOnClickPendingIntent(R.id.widget_task_refresh, refreshIntent(context, appWidgetId))
        return views
    }

    /** Tapping refresh runs the same one-shot worker the 15-minute schedule uses. */
    private fun refreshIntent(context: Context, appWidgetId: Int): PendingIntent =
        PendingIntent.getBroadcast(
            context,
            appWidgetId,
            Intent(context, TaskProgressWidgetProvider::class.java)
                .setAction(TaskProgressWidgetProviderBase.ACTION_REFRESH),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

    private fun connectionLabel(facts: Facts): Int = when {
        facts.connected -> R.string.widget_task_status_connected
        facts.enabled -> R.string.widget_task_status_disconnected
        else -> R.string.widget_task_status_off
    }

    /** State plus the tool that is running, bounded so the chip cannot crowd out the title. */
    private fun stateText(context: Context, task: WidgetTask): String {
        val label = context.getString(stateLabel(task.state))
        val tool = task.tool?.take(16)
        return if (tool != null && (task.state == WidgetTaskState.RUNNING || task.state == WidgetTaskState.WAITING)) {
            "$label · $tool"
        } else {
            label
        }
    }

    private fun elapsedOf(task: WidgetTask, now: Long): Long =
        if (task.state == WidgetTaskState.RUNNING || task.state == WidgetTaskState.WAITING) {
            TaskProgressWidgetModel.elapsed(task.startedAt, now)
        } else {
            TaskProgressWidgetModel.elapsed(task.updatedAt, now)
        }

    private fun footer(context: Context, savedAt: Long, now: Long): String {
        if (savedAt <= 0L) return context.getString(R.string.widget_task_footer_waiting)
        val time = SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(savedAt))
        return if (TaskProgressWidgetModel.isStale(savedAt, now)) {
            context.getString(R.string.widget_task_footer_stale, time)
        } else {
            context.getString(R.string.widget_task_footer_updated, time)
        }
    }

    private fun stateLabel(state: WidgetTaskState): Int = when (state) {
        WidgetTaskState.WAITING -> R.string.widget_task_state_waiting
        WidgetTaskState.RUNNING -> R.string.widget_task_state_running
        WidgetTaskState.FAILED -> R.string.widget_task_state_failed
        WidgetTaskState.CANCELLED -> R.string.widget_task_state_cancelled
        WidgetTaskState.DONE -> R.string.widget_task_state_done
        WidgetTaskState.IDLE -> R.string.widget_task_state_idle
    }

    private fun stateColor(state: WidgetTaskState): Int = when (state) {
        WidgetTaskState.WAITING -> R.color.widget_waiting_text
        WidgetTaskState.RUNNING -> R.color.app_accent
        WidgetTaskState.FAILED -> R.color.app_error
        WidgetTaskState.DONE -> R.color.app_success
        WidgetTaskState.CANCELLED, WidgetTaskState.IDLE -> R.color.app_secondary
    }

    private fun rowBackground(state: WidgetTaskState): Int = when (state) {
        WidgetTaskState.WAITING -> R.drawable.widget_task_row_attention
        WidgetTaskState.FAILED -> R.drawable.widget_task_row_failed
        WidgetTaskState.RUNNING -> R.drawable.widget_task_row_running
        else -> android.R.color.transparent
    }

    private fun chipBackground(state: WidgetTaskState): Int = when (state) {
        WidgetTaskState.WAITING -> R.drawable.widget_task_row_attention
        WidgetTaskState.FAILED -> R.drawable.widget_task_row_failed
        WidgetTaskState.RUNNING -> R.drawable.widget_task_row_running
        else -> android.R.color.transparent
    }

    private fun stateIcon(state: WidgetTaskState): Int = when (state) {
        WidgetTaskState.WAITING -> R.drawable.ic_task_notification
        WidgetTaskState.RUNNING -> R.drawable.ic_bolt
        WidgetTaskState.FAILED -> R.drawable.ic_task_notification
        WidgetTaskState.CANCELLED -> R.drawable.ic_refresh
        WidgetTaskState.DONE -> R.drawable.ic_sync
        WidgetTaskState.IDLE -> R.drawable.ic_cloud
    }

    /** The same `/?dsh-session=...` route the task notification uses. */
    private fun openSession(context: Context, appWidgetId: Int, slot: Int, sessionId: String): PendingIntent? {
        val navigate = runCatching { BackgroundNotificationService.sessionRoute(sessionId) }.getOrNull()
        if (navigate.isNullOrEmpty()) return null
        val tag = "widget-${appWidgetId}-${slot}"
        return PendingIntent.getActivity(
            context,
            NativeBridgePolicy.notificationRequestCode(tag),
            Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
                // PendingIntent identity ignores extras: the tag-derived data URI keeps
                // two rows (or two widget instances) from overwriting each other.
                data = Uri.parse(NativeBridgePolicy.notificationIntentData(tag))
                putExtra(NativeBridgePolicy.EXTRA_NOTIFICATION_NAVIGATE, navigate)
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun openApp(context: Context, appWidgetId: Int): PendingIntent =
        PendingIntent.getActivity(
            context,
            appWidgetId,
            Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
}
