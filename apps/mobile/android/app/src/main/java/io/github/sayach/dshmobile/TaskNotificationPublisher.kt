package io.github.sayach.dshmobile

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat

/** One native task-notification implementation shared by the WebView bridge and background service. */
internal object TaskNotificationPublisher {
    /**
     * Whether a completion record can actually appear: the app may post notifications and the
     * task-notification channel, when it already exists, is not blocked at [NotificationManager.IMPORTANCE_NONE].
     *
     * `post` creates a missing channel, so "no channel yet" is not treated as blocked; a revoked
     * Android 13+ permission or a channel the user switched off makes `notify` a silent no-op, which
     * is exactly the state the page must not mistake for a delivered reminder.
     */
    fun canPost(context: Context): Boolean {
        val notificationsEnabled = NotificationManagerCompat.from(context).areNotificationsEnabled()
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        val channelBlocked = if (manager !== null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.getNotificationChannel(NativeBridgePolicy.TASK_NOTIFICATION_CHANNEL_ID)?.importance ==
                NotificationManager.IMPORTANCE_NONE
        } else {
            false
        }
        return BackgroundTaskNotification.canPost(notificationsEnabled, channelBlocked)
    }

    fun post(
        context: Context,
        title: String,
        body: String,
        tag: String,
        navigate: String,
        deviceKey: String?,
    ): Boolean {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            ?: throw IllegalStateException("notification service is unavailable")
        ensureChannel(context, manager)
        if (!canPost(context)) return false
        // The producer owns this identity: a page and the background stream may use different computers.
        val openApp = contentIntent(context, tag, navigate, deviceKey)
        val shownTitle = title.ifEmpty { body }
        val shownBody = if (title.isEmpty() || body.isEmpty()) "" else body
        val notification = NotificationCompat.Builder(context, NativeBridgePolicy.TASK_NOTIFICATION_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_task_notification)
            .setContentTitle(shownTitle)
            .setContentText(if (shownBody.isEmpty()) null else shownBody)
            .setContentIntent(openApp)
            .setAutoCancel(true)
            .setOnlyAlertOnce(true)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .build().apply { extras.putString(TaskSessionNavigation.EXTRA_DEVICE_KEY, deviceKey) }
        cancelLegacyRecord(manager, tag, deviceKey)
        manager.notify(BackgroundTaskNotification.scopedTag(tag, deviceKey), NativeBridgePolicy.TASK_NOTIFICATION_ID, notification)
        return true
    }

    /**
     * Retire an unscoped pre-upgrade record only when `notification.extras` explicitly carries
     * a matching [TaskSessionNavigation.EXTRA_DEVICE_KEY]. Older releases stored the device key
     * only inside the opaque PendingIntent, so records without that extra are left untouched
     * rather than guessing their owner.
     */
    internal fun cancelLegacyRecord(manager: NotificationManager, tag: String, deviceKey: String?) {
        if (deviceKey.isNullOrEmpty()) return
        runCatching {
            val legacy = manager.activeNotifications.firstOrNull {
                it.tag == tag && it.id == NativeBridgePolicy.TASK_NOTIFICATION_ID
            } ?: return@runCatching
            if (legacy.notification.extras.getString(TaskSessionNavigation.EXTRA_DEVICE_KEY) == deviceKey) {
                manager.cancel(tag, NativeBridgePolicy.TASK_NOTIFICATION_ID)
            }
        }
    }

    /** Both completion publishers must retain the same per-task navigation target and source computer. */
    fun contentIntent(
        context: Context,
        tag: String,
        navigate: String,
        deviceKey: String?,
    ): PendingIntent = PendingIntent.getActivity(
        context,
        NativeBridgePolicy.notificationRequestCode(tag),
        Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            // Extras do not distinguish PendingIntents. Keep same-ID tasks on two computers separate.
            val sourceDeviceKey = deviceKey?.takeIf { it.length in 1..256 }
            data = Uri.parse(NativeBridgePolicy.notificationIntentData(tag)).buildUpon()
                .appendQueryParameter("device", sourceDeviceKey.orEmpty()).build()
            if (navigate.isNotEmpty() && sourceDeviceKey != null) {
                putExtra(NativeBridgePolicy.EXTRA_NOTIFICATION_NAVIGATE, navigate)
                putExtra(TaskSessionNavigation.EXTRA_DEVICE_KEY, sourceDeviceKey)
            }
        },
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    fun ensureChannel(context: Context, manager: NotificationManager) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val id = NativeBridgePolicy.TASK_NOTIFICATION_CHANNEL_ID
        // Carry a user's "off" choice over from the retired v1 channel: upgrading
        // must not revive notifications they already blocked.
        val importance = if (manager.getNotificationChannel(id) == null &&
            manager.getNotificationChannel("dsh_task_completion")?.importance == NotificationManager.IMPORTANCE_NONE) {
            NotificationManager.IMPORTANCE_NONE
        } else NotificationManager.IMPORTANCE_DEFAULT
        ensureChannel(context, manager, id, R.string.notification_channel_tasks,
            R.string.notification_channel_tasks_description, importance)
        // Remove the retired v1 channel so the settings list shows one row per purpose.
        manager.deleteNotificationChannel("dsh_task_completion")
    }

    /** Creates [id] once, or refreshes only its localized copy; a user's importance always wins. */
    internal fun ensureChannel(
        context: Context, manager: NotificationManager, id: String,
        name: Int, description: Int, importance: Int,
        configure: NotificationChannel.() -> Unit = {},
    ) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val resources = LocalePreference.resources(context)
        val current = manager.getNotificationChannel(id)
        if (current == null) {
            manager.createNotificationChannel(NotificationChannel(id, resources.getString(name), importance).apply {
                this.description = resources.getString(description)
                configure()
            })
        } else {
            manager.createNotificationChannel(current.apply {
                this.name = resources.getString(name)
                this.description = resources.getString(description)
            })
        }
    }
}
