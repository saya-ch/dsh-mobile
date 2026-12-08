package io.github.sayach.dshmobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import androidx.core.content.ContextCompat

/**
 * Android 16 Live Update ("status chip", rendered by HyperOS as its capsule).
 *
 * Shared by the background stream and the WorkManager poller so the island
 * does not depend on which one is running. The system owns promotion; this
 * satisfies the documented eligibility conditions of
 * `Notification.hasPromotableCharacteristics()`: ongoing, a title, no custom
 * views, a colorized request, a promotable style and short critical text.
 */
internal object TaskProgressLiveUpdate {
    private const val CHANNEL_ID = "dsh-mobile-live-v2"
    private const val NOTIFICATION_ID = 7101
    private const val LOG_TAG = "DshMobileBg"

    /** Create the silent, high-enough-importance channel Live Updates need. */
    fun ensureChannel(context: Context, manager: NotificationManager) {
        manager.createNotificationChannel(
            NotificationChannel(
                CHANNEL_ID,
                LocalePreference.resources(context).getString(R.string.notification_channel_live),
                NotificationManager.IMPORTANCE_DEFAULT,
            ).apply {
                description = LocalePreference.resources(context).getString(R.string.notification_channel_live_description)
                setSound(null, null)
                enableVibration(false)
            },
        )
    }

    /** Post or refresh the promoted ongoing notification; cancel when it cannot be shown. */
    fun update(context: Context) {
        if (Build.VERSION.SDK_INT < 36) return
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        if (!manager.canPostPromotedNotifications()) {
            Log.i(LOG_TAG, "live update unavailable: the user has not allowed promoted notifications")
            manager.cancel(NOTIFICATION_ID)
            return
        }
        val progress = TaskProgressWidgetStore(context).load()
        // summary() is root-only, so a subagent never inflates the island count.
        val summary = TaskProgressWidgetModel.summary(progress)
        val active = summary.waiting + summary.running
        if (active == 0) {
            manager.cancel(NOTIFICATION_ID)
            return
        }
        val resources = LocalePreference.resources(context)
        val short = if (summary.waiting > 0) {
            resources.getString(R.string.widget_task_counts_waiting, summary.waiting)
        } else {
            resources.getString(R.string.widget_task_counts_running, summary.running)
        }
        val top = TaskProgressWidgetModel.visibleTasks(progress, 1).firstOrNull()
        val open = PendingIntent.getActivity(
            context,
            NOTIFICATION_ID,
            Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val style = Notification.ProgressStyle()
            .setProgressIndeterminate(false)
            .setStyledByProgress(true)
        if (summary.running > 0) {
            style.addProgressSegment(
                Notification.ProgressStyle.Segment(summary.running)
                    .setColor(ContextCompat.getColor(context, R.color.app_accent)),
            )
        }
        if (summary.waiting > 0) {
            style.addProgressSegment(
                Notification.ProgressStyle.Segment(summary.waiting)
                    .setColor(ContextCompat.getColor(context, R.color.widget_waiting_text)),
            )
        }
        val notification = Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_task_notification)
            .setContentTitle(top?.title ?: resources.getString(R.string.app_name))
            .setContentText(short)
            .setShortCriticalText(short)
            .setOngoing(true)
            .setColorized(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setColor(ContextCompat.getColor(context, R.color.app_accent))
            .setContentIntent(open)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setStyle(style)
            .build()
        manager.notify(NOTIFICATION_ID, notification)
        Log.i(LOG_TAG, "live update posted for $active active task(s)")
    }

    fun cancel(context: Context) {
        (context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager)?.cancel(NOTIFICATION_ID)
    }
}
