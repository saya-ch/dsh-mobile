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
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject

/**
 * Ongoing "island" notification for active tasks, and its completion record.
 *
 * Product rules:
 * - a task is active: keep the island notification;
 * - every task has ended: keep one dismissible completion notification;
 * - the user dismissed it: stay silent until new activity.
 *
 * Two island surfaces are targeted with the same notification:
 * - **Android 16 Live Updates** through `setShortCriticalText` /
 *   `setRequestPromotedOngoing` / `setColorized`;
 * - **Xiaomi HyperIsland / focus notification** through the documented
 *   `miui.focus.param` extra (`param_v2` JSON).
 * The Xiaomi permission is queried, never assumed; the OS decides the rest.
 */
internal object TaskProgressLiveUpdate {
    private const val CHANNEL_ID = "dsh-mobile-live-v2"
    private const val ISLAND_ID = 7101
    private const val LOG_TAG = "DshMobileBg"
    private const val FOCUS_PARAM = "miui.focus.param"
    private const val FOCUS_PICS = "miui.focus.pics"
    private const val FOCUS_PROTOCOL_SETTING = "notification_focus_protocol"
    private const val FOCUS_PROVIDER = "content://miui.statusbar.notification.public"
    private const val FOCUS_PIC_TEXT = "miui.focus.pic_imageText"
    private const val PREFERENCES = "dsh_mobile_island"
    private const val KEY_COMPLETION = "completion"
    /** The permission query is a binder call; one minute of caching is plenty. */
    private const val FOCUS_CACHE_MS = 60_000L

    private var focusCheckedAt = 0L
    private var focusAllowed = false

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

    /**
     * Decorate an ongoing notification for both island surfaces: the AOSP Live
     * Update fields and, on HyperOS, the focus-notification extras.
     *
     * Returns the input unchanged when neither surface applies, so callers can
     * pass the result straight to notify()/startForeground().
     */
    fun decorate(context: Context, notification: Notification, short: String, top: String?): Notification {
        val aosp = Build.VERSION.SDK_INT >= 36
        var result = notification
        if (aosp) {
            val platform = Notification.Builder.recoverBuilder(context, notification)
            platform.setColorized(true)
            platform.setShortCriticalText(short)
            // Android 17 exposes setRequestPromotedOngoing(); its implementation
            // may read a builder field rather than the extra, so prefer the
            // setter by reflection (compileSdk 36 does not declare it) and keep
            // the documented extra as the Android 16.0 fallback.
            val applied = runCatching {
                platform.javaClass
                    .getMethod("setRequestPromotedOngoing", Boolean::class.javaPrimitiveType)
                    .invoke(platform, true)
                true
            }.getOrDefault(false)
            if (!applied) {
                platform.addExtras(Bundle().apply { putBoolean("android.requestPromotedOngoing", true) })
            }
            result = platform.build()
        }
        if (xiaomiFocusSupported(context)) attachFocusExtras(context, result, short, top)
        return result
    }

    /**
     * Debug-only differential probe: report which notification shape the current
     * framework considers promotable. Never called from a release build.
     */
    fun probe(context: Context) {
        if (Build.VERSION.SDK_INT < 36) return
        fun card(configure: NotificationCompat.Builder.() -> Unit): Notification =
            NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_task_notification)
                .setContentTitle("Probe")
                .setContentText("1 running")
                .apply(configure)
                .build()
        fun report(name: String, notification: Notification) {
            val decorated = decorate(context, notification, "1 running", "Probe")
            Log.i(LOG_TAG, "probe $name promotable=${decorated.hasPromotableCharacteristics()}")
        }
        val base = card { setOngoing(true) }
        val decoratedBase = decorate(context, base, "1 running", "Probe")
        val conditions = listOf(
            "isRequestPromotedOngoing", "isOngoingEvent", "hasTitle",
            "hasPromotableStyle", "isGroupSummary", "containsCustomViews",
        ).joinToString(" ") { name ->
            val value = runCatching { decoratedBase.javaClass.getMethod(name).invoke(decoratedBase) }
                .getOrElse { "err:${it.javaClass.simpleName}" }
            "$name=$value"
        }
        Log.i(LOG_TAG, "probe conditions: $conditions promotable=${decoratedBase.hasPromotableCharacteristics()}")
        report("ongoing", base)
        report("ongoing+bigtext", card {
            setOngoing(true)
            setStyle(NotificationCompat.BigTextStyle().bigText("1 running"))
        })
        report("ongoing+progress", card {
            setOngoing(true)
            setProgress(3, 1, false)
        })
        report("ongoing+silent", card {
            setOngoing(true)
            setSilent(true)
        })
        report("not-ongoing", card { })
    }

    /** Recompute both records from the stored snapshot. */
    fun update(context: Context) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        val progress = TaskProgressWidgetStore(context).load()
        // summary() is root-only, so a subagent never inflates the island count.
        val summary = TaskProgressWidgetModel.summary(progress)
        val active = summary.waiting + summary.running
        if (active == 0) {
            manager.cancel(ISLAND_ID)
            postCompletion(context, manager, progress)
            return
        }
        preferences(context).getString(KEY_COMPLETION, null)?.let { tag ->
            manager.cancel(tag, NativeBridgePolicy.TASK_NOTIFICATION_ID)
        }
        preferences(context).edit().remove(KEY_COMPLETION).apply()
        postIsland(context, manager, progress, summary, active)
    }

    /** Drop only the ongoing island; the completion record stays until the user clears it. */
    fun cancelIsland(context: Context) {
        (context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager)?.cancel(ISLAND_ID)
    }

    /** Cancel both records when the device is unpaired or the stream is stopped. */
    fun cancelAll(context: Context) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        manager?.cancel(ISLAND_ID)
        preferences(context).getString(KEY_COMPLETION, null)?.let { tag ->
            manager?.cancel(tag, NativeBridgePolicy.TASK_NOTIFICATION_ID)
        }
        preferences(context).edit().remove(KEY_COMPLETION).apply()
    }

    private fun postIsland(
        context: Context,
        manager: NotificationManager,
        progress: WidgetProgress?,
        summary: WidgetSummary,
        active: Int,
    ) {
        val resources = LocalePreference.resources(context)
        val short = if (summary.waiting > 0) {
            resources.getString(R.string.widget_task_counts_waiting, summary.waiting)
        } else {
            resources.getString(R.string.widget_task_counts_running, summary.running)
        }
        val top = TaskProgressWidgetModel.visibleTasks(progress, 1).firstOrNull()
        // canPostPromotedNotifications() is API 36; the focus path exists on OS2+.
        val aosp = Build.VERSION.SDK_INT >= 36
        val canPromote = aosp && manager.canPostPromotedNotifications()
        val xiaomi = xiaomiFocusSupported(context)
        if (!canPromote && !xiaomi) {
            Log.i(LOG_TAG, "island unavailable: no Live Update permission and no Xiaomi focus permission")
            manager.cancel(ISLAND_ID)
            return
        }
        val open = openApp(context, ISLAND_ID)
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
            // An explicit BigTextStyle is as important as the text: HyperOS's
            // hasPromotableStyle() does not accept the null style that AOSP's
            // implementation allows, while BigTextStyle is on both lists.
            .setStyle(NotificationCompat.BigTextStyle().bigText(short))
        val notification = decorate(context, builder.build(), short, top?.title)
        Log.i(LOG_TAG, "island record promotable=${aosp && notification.hasPromotableCharacteristics()}")
        manager.notify(ISLAND_ID, notification)
        Log.i(
            LOG_TAG,
            "island posted for $active active task(s) (aosp=$canPromote xiaomi=$xiaomi)",
        )
    }

    /**
     * One completion record, kept until the user dismisses it.
     *
     * The record is keyed by the latest settled Session and update time: a
     * dismissal leaves the key in place, so the next poll does not resurrect
     * it. New activity clears the key.
     */
    private fun postCompletion(context: Context, manager: NotificationManager, progress: WidgetProgress?) {
        val recent = progress?.tasks.orEmpty()
            .filter { it.state == WidgetTaskState.DONE || it.state == WidgetTaskState.FAILED || it.state == WidgetTaskState.CANCELLED }
            .maxByOrNull { it.updatedAt }
            ?: return
        // Exactly the key the per-turn task notification uses: the persistent
        // completion record then replaces it rather than appearing beside it.
        val key = BackgroundTaskNotification.tag(recent.sessionId, recent.turn)
        val prefs = preferences(context)
        if (prefs.getString(KEY_COMPLETION, null) == key) return
        val resources = LocalePreference.resources(context)
        val notification = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_task_notification)
            .setContentTitle(resources.getString(R.string.widget_task_notice_done_title))
            .setContentText(recent.title)
            .setAutoCancel(true)
            .setOngoing(false)
            .setOnlyAlertOnce(true)
            .setShowWhen(true)
            .setWhen(recent.updatedAt)
            .setColor(ContextCompat.getColor(context, R.color.app_accent))
            .setContentIntent(openApp(context, NativeBridgePolicy.TASK_NOTIFICATION_ID))
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .build()
        manager.notify(key, NativeBridgePolicy.TASK_NOTIFICATION_ID, notification)
        prefs.edit().putString(KEY_COMPLETION, key).apply()
        Log.i(LOG_TAG, "completion posted for a settled task")
    }

    private fun openApp(context: Context, requestCode: Int): PendingIntent =
        PendingIntent.getActivity(
            context,
            requestCode,
            Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

    private fun preferences(context: Context) =
        context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)

    /**
     * Whether HyperOS will accept a focus notification from this app.
     *
     * The permission query is a binder call, so it is skipped on the UI thread
     * and cached for a minute. Protocol 3 is the first version with island
     * templates; lower versions only know the older focus notification.
     */
    private fun xiaomiFocusSupported(context: Context): Boolean {
        if (Looper.myLooper() == Looper.getMainLooper()) return false
        val now = SystemClock.elapsedRealtime()
        if (now - focusCheckedAt < FOCUS_CACHE_MS) return focusAllowed
        val protocol = runCatching {
            Settings.System.getInt(context.contentResolver, FOCUS_PROTOCOL_SETTING, 0)
        }.getOrDefault(0)
        focusAllowed = protocol >= 3 && runCatching {
            val extras = Bundle().apply { putString("package", context.packageName) }
            context.contentResolver.call(Uri.parse(FOCUS_PROVIDER), "canShowFocus", null, extras)
                ?.getBoolean("canShowFocus", false) == true
        }.getOrDefault(false)
        focusCheckedAt = now
        return focusAllowed
    }

    /** Add the documented `miui.focus.param` payload and its icon bundle. */
    private fun attachFocusExtras(context: Context, notification: Notification, short: String, top: String?): Boolean =
        runCatching {
            val pictures = Bundle()
            pictures.putParcelable(FOCUS_PIC_TEXT, Icon.createWithResource(context, R.drawable.ic_task_notification))
            notification.extras.putBundle(FOCUS_PICS, pictures)
            notification.extras.putString(FOCUS_PARAM, islandParams(context, short, top))
            // Experimental: SystemUI reads these flags from the notification.
            // The public doc does not require them; this build tests whether
            // they are what turns PARAMS into a displayed focus notification.
            notification.extras.putBoolean("miui.focus.isFocus", true)
            notification.extras.putBoolean("miui.focus.isPromoted", true)
            true
        }.getOrDefault(false)

    /**
     * Island payload modeled on the system clock timer's working focus notification.
     *
     * Kept intentionally generic: business identity, one image-text block, a
     * small-island icon and a bounded timeout. Template-specific blocks
     * (timer/action) are omitted rather than faked.
     */
    private fun islandParams(context: Context, short: String, top: String?): String {
        val picInfo = JSONObject().put("type", 1).put("pic", FOCUS_PIC_TEXT)
        val textInfo = JSONObject()
            .put("frontTitle", context.getString(R.string.app_name))
            .put("title", short)
            .put("content", top ?: short)
            .put("useHighLight", false)
        val bigIslandArea = JSONObject()
            .put("imageTextInfoLeft", JSONObject().put("type", 1).put("picInfo", picInfo).put("textInfo", textInfo))
        val paramIsland = JSONObject()
            .put("islandProperty", 1)
            .put("islandOrder", true)
            .put("bigIslandArea", bigIslandArea)
            .put("smallIslandArea", JSONObject().put("picInfo", picInfo))
            .put("islandTimeout", 3600)
        val paramV2 = JSONObject()
            .put("protocol", 1)
            .put("business", "dsh-mobile")
            .put("enableFloat", false)
            .put("updatable", true)
            .put("aodTitle", short)
            .put("aodPic", FOCUS_PIC_TEXT)
            .put("islandFirstFloat", false)
            .put("param_island", paramIsland)
        return JSONObject()
            .put("protocol", 1)
            .put("scene", "status")
            .put("ticker", short)
            .put("content", top ?: short)
            .put("param_v2", paramV2)
            .toString()
    }
}
