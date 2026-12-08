package io.github.sayach.dshmobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Looper
import android.provider.Settings
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject

/**
 * Ongoing "island" notification for active tasks.
 *
 * Two independent surfaces are targeted with one notification:
 *
 * - **Android 16 Live Updates** (the AOSP status chip) through
 *   `setShortCriticalText` / `setRequestPromotedOngoing` / `setColorized`.
 * - **Xiaomi HyperIsland / focus notification** through the documented
 *   `miui.focus.param` extra (param_v2 JSON). The OS decides whether the app is
 *   allowed to show it; the permission is queried, never assumed.
 *
 * The notification is posted only when at least one surface is available, so
 * polling mode does not leave a permanent plain notification behind.
 */
internal object TaskProgressLiveUpdate {
    private const val CHANNEL_ID = "dsh-mobile-live-v2"
    private const val NOTIFICATION_ID = 7101
    private const val LOG_TAG = "DshMobileBg"
    private const val FOCUS_PARAM = "miui.focus.param"
    private const val FOCUS_PICS = "miui.focus.pics"
    private const val FOCUS_PROTOCOL_SETTING = "notification_focus_protocol"
    private const val FOCUS_PROVIDER = "content://miui.statusbar.notification.public"
    private const val FOCUS_PIC_TEXT = "miui.focus.pic_imageText"

    /** Create the silent channel; the old one is removed so settings shows one row. */
    fun ensureChannel(context: Context, manager: NotificationManager) {
        // The first APK shipped "dsh-mobile-live" with the same display name but a
        // lower importance; leaving it behind showed two identical channel rows.
        manager.deleteNotificationChannel("dsh-mobile-live")
        val resources = LocalePreference.resources(context)
        manager.createNotificationChannel(
            NotificationChannel(
                CHANNEL_ID,
                resources.getString(R.string.notification_channel_live),
                NotificationManager.IMPORTANCE_DEFAULT,
            ).apply {
                description = resources.getString(R.string.notification_channel_live_description)
                setSound(null, null)
                enableVibration(false)
            },
        )
    }

    /** Post or refresh the island notification; cancel it when no surface applies. */
    fun update(context: Context) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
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
        // canPostPromotedNotifications() is API 36; the focus path exists on OS2+.
        val canPromote = Build.VERSION.SDK_INT >= 36 && manager.canPostPromotedNotifications()
        val xiaomi = xiaomiFocusSupported(context)
        if (!canPromote && !xiaomi) {
            Log.i(LOG_TAG, "island unavailable: no Live Update permission and no Xiaomi focus permission")
            manager.cancel(NOTIFICATION_ID)
            return
        }
        val open = PendingIntent.getActivity(
            context,
            NOTIFICATION_ID,
            Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val builder = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_task_notification)
            .setContentTitle(top?.title ?: resources.getString(R.string.app_name))
            .setContentText(short)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setShowWhen(false)
            .setColor(ContextCompat.getColor(context, R.color.app_accent))
            .setContentIntent(open)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setProgress(active, summary.running, false)
        if (canPromote) {
            // hasPromotableCharacteristics(): ongoing + title + colorized +
            // a promotable (or absent) style.
            builder
                .setShortCriticalText(short)
                .setRequestPromotedOngoing(true)
                .setColorized(true)
        }
        val notification = builder.build()
        if (xiaomi) attachFocusExtras(context, notification, short, top?.title)
        manager.notify(NOTIFICATION_ID, notification)
        Log.i(LOG_TAG, "island posted for $active active task(s) (aosp=$canPromote xiaomi=$xiaomi)")
    }

    fun cancel(context: Context) {
        (context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager)?.cancel(NOTIFICATION_ID)
    }

    /**
     * Whether HyperOS will accept a focus notification from this app.
     *
     * The permission query is a binder call, so it is skipped on the UI thread.
     * Protocol 3 is the first version with island templates; lower versions only
     * know the older focus notification.
     */
    private fun xiaomiFocusSupported(context: Context): Boolean {
        if (Looper.myLooper() == Looper.getMainLooper()) return false
        val protocol = runCatching {
            Settings.System.getInt(context.contentResolver, FOCUS_PROTOCOL_SETTING, 0)
        }.getOrDefault(0)
        if (protocol < 3) return false
        return runCatching {
            val extras = Bundle().apply { putString("package", context.packageName) }
            context.contentResolver.call(Uri.parse(FOCUS_PROVIDER), "canShowFocus", null, extras)
                ?.getBoolean("canShowFocus", false) == true
        }.getOrDefault(false)
    }

    /** Add the documented `miui.focus.param` payload and its icon bundle. */
    private fun attachFocusExtras(context: Context, notification: Notification, short: String, top: String?): Boolean =
        runCatching {
            val pictures = Bundle()
            pictures.putParcelable(FOCUS_PIC_TEXT, Icon.createWithResource(context, R.drawable.ic_task_notification))
            notification.extras.putBundle(FOCUS_PICS, pictures)
            notification.extras.putString(FOCUS_PARAM, islandParams(context, short, top))
            true
        }.getOrDefault(false)

    /** `param_v2` following Xiaomi's published island template example. */
    private fun islandParams(context: Context, short: String, top: String?): String {
        val picInfo = JSONObject().put("type", 1).put("pic", FOCUS_PIC_TEXT)
        val textInfo = JSONObject()
            .put("frontTitle", context.getString(R.string.app_name))
            .put("title", short)
            .put("content", top ?: short)
            .put("useHighLight", false)
        val bigIslandArea = JSONObject()
            .put("imageTextInfoLeft", JSONObject().put("type", 1).put("picInfo", picInfo).put("textInfo", textInfo))
            .put("picInfo", picInfo)
        val paramIsland = JSONObject()
            .put("islandProperty", 1)
            .put("bigIslandArea", bigIslandArea)
            .put("smallIslandArea", JSONObject().put("picInfo", picInfo))
            .put("shareData", JSONObject().put("title", context.getString(R.string.app_name)))
        val baseInfo = JSONObject()
            .put("title", top ?: short)
            .put("content", short)
            .put("colorTitle", "#2563EB")
            .put("type", 2)
        val paramV2 = JSONObject()
            .put("protocol", 1)
            .put("business", "dsh-mobile")
            .put("enableFloat", false)
            .put("updatable", true)
            .put("ticker", short)
            .put("aodTitle", short)
            .put("param_island", paramIsland)
            .put("baseInfo", baseInfo)
        return JSONObject().put("param_v2", paramV2).toString()
    }
}
