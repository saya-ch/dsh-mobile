package io.github.sayach.dshmobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.net.Uri
import java.util.UUID
import java.util.concurrent.Executors
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/**
 * Resident task island during the app session, and independent completion records.
 *
 * Product rules:
 * - running App session, including Home: show active and completed counts, including zero;
 * - switch disabled or same content manually dismissed: suppress the island only;
 * - the first real root-task change after dismissal: show the new generation.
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
    private const val PREFERENCES = "dsh_mobile_island"
    private const val KEY_COMPLETION = "completion"
    private const val KEY_COMPLETION_STATE = "completion_state"
    private const val KEY_COMPLETION_ATTEMPT = "completion_attempt"
    private const val KEY_ENABLED = "enabled"
    private const val KEY_DISMISSED = "dismissed_content"
    private const val KEY_OBSERVED = "observed_content"
    private const val KEY_POSTED_TOKEN = "posted_token"
    private const val KEY_POSTED_CONTENT = "posted_content"
    private val mainHandler = Handler(Looper.getMainLooper())
    @Volatile private var appRunning = false
    private val eligibilityWorker = Executors.newSingleThreadExecutor()
    private var eligibilityPending = false

    /** Query OEM permission off-main, including offline idle launches and cache-expiry redraws. */
    private fun warmEligibility(context: Context) {
        if (eligibilityPending) return
        eligibilityPending = true
        eligibilityWorker.execute {
            val result = runCatching { XiaomiFocusNotification.supports(context) }
            mainHandler.post {
                eligibilityPending = false
                if (result.isSuccess) {
                    update(context)
                    BackgroundNotificationService.requestIslandRefresh()
                }
            }
        }
    }

    /** Keep the current OS record while unknown; only a fresh sampled decision may decorate it. */
    fun focusEligibility(context: Context): Boolean? = XiaomiFocusNotification.cachedEligibility().also {
        if (it == null) warmEligibility(context.applicationContext)
    }

    fun isEnabled(context: Context): Boolean = preferences(context).getBoolean(KEY_ENABLED, true)

    fun canPost(context: Context): Boolean {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return false
        val channel = if (BackgroundNotificationService.isHosting()) "dsh-mobile-service-v2" else CHANNEL_ID
        return manager.areNotificationsEnabled() && manager.getNotificationChannel(channel)?.importance != NotificationManager.IMPORTANCE_NONE
    }

    fun setEnabled(context: Context, enabled: Boolean) {
        preferences(context).edit().putBoolean(KEY_ENABLED, enabled).apply {
            // An explicit enable is a request to show the current content again.
            if (enabled) remove(KEY_DISMISSED)
            remove(KEY_POSTED_TOKEN)
            remove(KEY_POSTED_CONTENT)
        }.apply()
        if (!enabled) cancelIsland(context)
        update(context)
        BackgroundNotificationService.requestIslandRefresh()
        TaskProgressForegroundSync.refresh(context)
    }

    fun isAppRunning(): Boolean = appRunning

    fun setAppRunning(context: Context, running: Boolean) {
        appRunning = running
        rememberAppSession(context)
        update(context)
        BackgroundNotificationService.requestIslandRefresh()
    }

    /** Persist user-established residency, never infer a session from a widget alone. */
    fun rememberAppSession(context: Context) {
        // A revoked, expired, or iroh record is not a resident owner, even if it is still selected.
        val device = if (appRunning) BackgroundNotificationService.activeDevice(context)?.takeIf {
            it.iroh == null && it.status != PairedDeviceStatus.REVOKED && it.status != PairedDeviceStatus.EXPIRED &&
                it.expiresAt > System.currentTimeMillis()
        }?.key else null
        preferences(context).edit().apply {
            if (device == null) remove("resident_session_device") else putString("resident_session_device", device)
        }.apply()
    }

    /** A surviving OS island proves that a cold headless process is continuing an App session. */
    /** Terminal auth failure withdraws only the exact credential that failed. */
    fun withdrawAppSession(context: Context, captured: PairedDeviceRecord, terminalStatus: PairedDeviceStatus): Boolean {
        val store = PairedDeviceStore(context)
        val exact = store.load().firstOrNull { it.key == captured.key }?.takeIf {
            it.deviceToken == captured.deviceToken && it.deviceId == captured.deviceId &&
                it.origin == captured.origin && java.util.Arrays.equals(it.caCertificate, captured.caCertificate)
        } ?: return false
        store.update(exact.key) { it.copy(status = terminalStatus) }
        taskProgressSessionReuse.clear(captured)
        val selected = BackgroundNotificationService.activeDevice(context)
        val ownsSession = selected?.key == captured.key &&
            selected.deviceToken == captured.deviceToken &&
            preferences(context).getString("resident_session_device", null) == captured.key
        if (ownsSession) {
            appRunning = false
            preferences(context).edit().remove("resident_session_device").apply()
            cancelIsland(context)
        }
        return ownsSession
    }

    fun restoreAppSession(context: Context, serviceRestartDeviceKey: String? = null): Boolean {
        val device = BackgroundNotificationService.activeDevice(context)?.takeIf {
            it.iroh == null && it.expiresAt > System.currentTimeMillis() &&
                it.status != PairedDeviceStatus.REVOKED && it.status != PairedDeviceStatus.EXPIRED
        }
        val manager = context.getSystemService(NotificationManager::class.java)
        val residentRecord = runCatching {
            manager?.activeNotifications?.any {
                it.id == ISLAND_ID && it.tag == null &&
                    (it.notification.flags and Notification.FLAG_ONGOING_EVENT) != 0
            } == true
        }.getOrDefault(false)
        // Android may remove the hosted notification when its process dies. Only an actual
        // sticky restart of the enabled, matching service can replace that OS-record evidence.
        // The saved resident owner and dismissal policy still distinguish an explicit close.
        val restartingOwner = serviceRestartDeviceKey != null && serviceRestartDeviceKey == device?.key &&
            BackgroundNotificationService.isEnabled(context)
        val restore = ResidentIslandSessionPolicy.shouldRestore(
            preferences(context).getString("resident_session_device", null), device?.key,
            isEnabled(context), isDismissed(context, TaskProgressWidgetStore(context).load()), residentRecord || restartingOwner,
        )
        if (restore) appRunning = true
        return restore
    }

    fun contentFingerprint(context: Context, progress: WidgetProgress?): String =
        TaskIslandPolicy.fingerprint(progress, BackgroundNotificationService.activeDevice(context)?.key)

    private fun notificationFingerprint(context: Context, progress: WidgetProgress?): String =
        TaskIslandPolicy.notificationFingerprint(progress, BackgroundNotificationService.activeDevice(context)?.key)

    /** A reuse is only safe while the record that carries the token is still the active island. */
    private fun hasActiveIslandRecord(context: Context): Boolean = runCatching {
        context.getSystemService(NotificationManager::class.java)?.activeNotifications?.any {
            it.tag == null && (it.id == ISLAND_ID || it.id == BackgroundNotificationService.FOREGROUND_ID) &&
                it.notification.deleteIntent != null
        } == true
    }.getOrDefault(false)

    fun shouldShow(context: Context, progress: WidgetProgress?): Boolean {
        val prefs = preferences(context)
        val fingerprint = contentFingerprint(context, progress)
        val dismissed = prefs.getString(KEY_DISMISSED, null)
        val active = TaskProgressWidgetModel.summary(progress).let { it.running + it.waiting }
        return TaskIslandPolicy.shouldShow(
            isEnabled(context), appRunning, active, fingerprint, dismissed,
        )
    }

    /** Observe every accepted store transition before render coalescing can hide B in A → B → A. */
    fun onContentChanged(context: Context, progress: WidgetProgress?) {
        val prefs = preferences(context)
        val fingerprint = contentFingerprint(context, progress)
        val tokenFingerprint = notificationFingerprint(context, progress)
        val posted = prefs.getString(KEY_POSTED_CONTENT, null)
        val tokenGenerationChanged = posted != null && posted != tokenFingerprint
        val previous = prefs.getString(KEY_OBSERVED, null) ?: prefs.getString(KEY_POSTED_CONTENT, null)
        prefs.edit().putString(KEY_OBSERVED, fingerprint).apply {
            if (tokenGenerationChanged) remove(KEY_POSTED_TOKEN).remove(KEY_POSTED_CONTENT)
            if (previous != fingerprint) {
                remove(KEY_DISMISSED)
                // A running retry of the recorded turn is a new attempt. Remember it so a
                // legacy bare outcome (or a missing state) from the previous attempt cannot
                // suppress the retry's notification; the unread system record stays.
                val completion = prefs.getString(KEY_COMPLETION, null)
                val retried = progress?.tasks.orEmpty().firstOrNull {
                    completion != null && it.parentSessionId == null &&
                        (it.state == WidgetTaskState.RUNNING || it.state == WidgetTaskState.WAITING) &&
                        BackgroundTaskNotification.tag(it.sessionId, it.turn) == completion
                }
                if (retried != null) putLong(KEY_COMPLETION_ATTEMPT, retried.startedAt)
            }
        }.apply()
    }

    fun isDismissed(context: Context, progress: WidgetProgress?): Boolean =
        preferences(context).getString(KEY_DISMISSED, null) == contentFingerprint(context, progress)

    /** Only the notification actually swiped may suppress content; stale delete intents cannot hide a newer record. */
    fun onDismissed(context: Context, token: String, fingerprint: String) {
        val prefs = preferences(context)
        val progress = TaskProgressWidgetStore(context).load()
        if (!TaskIslandPolicy.acceptsDismissal(
                prefs.getString(KEY_POSTED_TOKEN, null), prefs.getString(KEY_POSTED_CONTENT, null),
                token, fingerprint, notificationFingerprint(context, progress), contentFingerprint(context, progress),
            )) return
        val current = contentFingerprint(context, progress)
        prefs.edit().putString(KEY_DISMISSED, current).putString(KEY_OBSERVED, current).apply()
        update(context)
        BackgroundNotificationService.requestIslandRefresh()
    }

    private fun deleteIntent(context: Context, progress: WidgetProgress?): PendingIntent {
        val fingerprint = notificationFingerprint(context, progress)
        val prefs = preferences(context)
        val token = prefs.getString(KEY_POSTED_TOKEN, null)
            .takeIf { prefs.getString(KEY_POSTED_CONTENT, null) == fingerprint && hasActiveIslandRecord(context) }
            ?: UUID.randomUUID().toString()
        preferences(context).edit().putString(KEY_POSTED_CONTENT, fingerprint)
            .putString(KEY_POSTED_TOKEN, token).apply()
        return PendingIntent.getBroadcast(
            context, ISLAND_ID,
            Intent(context, TaskIslandDismissReceiver::class.java).apply {
                action = TaskIslandDismissReceiver.ACTION_DISMISSED
                data = Uri.parse("dsh-mobile://task-island/$token")
                putExtra("token", token)
                putExtra("content", fingerprint)
            },
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }
    /** Create the silent channel; the old one is removed so settings shows one row. */
    fun ensureChannel(context: Context, manager: NotificationManager) {
        // The first APK shipped "dsh-mobile-live" with the same display name but a
        // lower importance; leaving it behind showed two identical channel rows.
        manager.deleteNotificationChannel("dsh-mobile-live")
        TaskNotificationPublisher.ensureChannel(
            context, manager, CHANNEL_ID, R.string.notification_channel_live,
            R.string.notification_channel_live_description, NotificationManager.IMPORTANCE_DEFAULT,
        ) {
            setSound(null, null)
            enableVibration(false)
        }
    }

    /** One glyph per task state, shared by the island summary and the notification lines. */
    internal fun stateGlyph(state: WidgetTaskState): String = when (state) {
        WidgetTaskState.RUNNING -> "▶"
        WidgetTaskState.WAITING -> "?"
        WidgetTaskState.FAILED -> "✕"
        WidgetTaskState.CANCELLED -> "–"
        WidgetTaskState.DONE -> "✓"
        WidgetTaskState.IDLE -> "·"
    }

    /** Xiaomi exposes camera-left A and camera-right B as separate regions. */
    internal fun islandSummaryParts(context: Context, summary: WidgetSummary): XiaomiFocusNotification.SummaryParts {
        fun compact(value: Int) = if (value > 9) "9+" else value.toString()
        val runningCount = compact(summary.running + summary.waiting)
        val completedCount = compact(summary.completed)
        val counts = LocalePreference.resources(context).getString(
            R.string.live_update_chip_counts, runningCount, completedCount,
        )
        // A follows the App mark with the in-progress count; B carries the
        // question/error indicators (when any) and the completed count at the right.
        val attention = listOfNotNull(
            if (summary.waiting > 0) "?${compact(summary.waiting)}" else null,
            if (summary.failed > 0) "✕${compact(summary.failed)}" else null,
        ).joinToString(" ")
        return XiaomiFocusNotification.SummaryParts(
            attention, counts,
            left = runningCount,
            right = if (attention.isEmpty()) "✓$completedCount" else "$attention   ✓$completedCount",
            critical = buildString {
                append('▶').append(runningCount)
                if (attention.isNotEmpty()) append("   ").append(attention)
                append("   ✓").append(completedCount)
            },
        )
    }

    /** AOSP accepts one short string; it mirrors the island's A then B order. */
    fun criticalText(context: Context, summary: WidgetSummary, connected: Boolean = true): String =
        islandSummaryParts(context, summary).critical

    /**
     * Decorate an ongoing notification for both island surfaces: the AOSP Live
     * Update fields and, on HyperOS, the focus-notification extras.
     *
     * Returns the input unchanged when neither surface applies, so callers can
     * pass the result straight to notify()/startForeground().
     */
    fun decorate(
        context: Context, notification: Notification, short: String, top: String?,
        focusEligible: Boolean = XiaomiFocusNotification.supports(context),
        summaryParts: XiaomiFocusNotification.SummaryParts? = null,
    ): Notification {
        val aosp = Build.VERSION.SDK_INT >= 36
        var result = notification
        if (aosp) {
            val platform = Notification.Builder.recoverBuilder(context, notification)
            platform.setShortCriticalText(short)
            // Keep a standard template for both publishers while preserving any
            // style the caller already chose. AOSP also accepts a missing style.
            if (notification.extras.getString(Notification.EXTRA_TEMPLATE).isNullOrEmpty()) {
                platform.setStyle(
                    Notification.BigTextStyle().bigText(notification.extras.getCharSequence(Notification.EXTRA_TEXT)),
                )
            }
            // compileSdk 36 does not expose the platform setter. Use it where
            // available and otherwise retain its documented request extra.
            val applied = runCatching {
                platform.javaClass
                    .getMethod("setRequestPromotedOngoing", Boolean::class.javaPrimitiveType)
                    .invoke(platform, true)
                true
            }.getOrDefault(false)
            if (!applied) {
                platform.addExtras(Bundle().apply { putBoolean("android.requestPromotedOngoing", true) })
            }
            // Early Android 16 requires colorization; Android 17 rejects it.
            // OEM backports do not necessarily follow the SDK level, so ask the
            // framework which shape qualifies. Clone before reusing the builder
            // because build() may share its notification/extras with the builder.
            val standard = platform.setColorized(false).build().clone()
            result = if (standard.hasPromotableCharacteristics()) {
                standard
            } else {
                val legacy = platform.setColorized(true).build()
                if (legacy.hasPromotableCharacteristics()) legacy else standard
            }
        }
        if (focusEligible) {
            val attached = XiaomiFocusNotification.attach(context, result, short, top, summaryParts)
            Log.i(LOG_TAG, "Xiaomi focus extras attached=$attached")
        }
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
            "hasPromotableStyle", "isGroupSummary", "containsCustomViews", "isColorizedRequested",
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

    /** Main-thread serialization prevents a slow poll from publishing after a switch-off or swipe. */
    fun update(context: Context) {
        val app = context.applicationContext
        if (Looper.myLooper() != Looper.getMainLooper()) {
            mainHandler.post { update(app) }
            return
        }
        val manager = app.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        // Task Island relies on the HTTPS background-events stream, which iroh does not support.
        if (BackgroundNotificationService.activeDevice(app)?.iroh != null) {
            manager.cancel(ISLAND_ID)
            return
        }
        val snapshot = TaskProgressWidgetStore(app).loadSnapshot()
        val progress = snapshot?.progress
        val summary = TaskProgressWidgetModel.summary(progress)
        val active = summary.waiting + summary.running
        ensureChannel(app, manager)
        // A completion record is not this renderer's to withdraw: it is shared with the
        // page and the background service, and a new running task must not cancel an
        // unread reminder (or a record the service has since replaced). Only the user's
        // dismissal, a newer completion and an explicit teardown remove it.
        if (active == 0) postCompletion(app, manager, progress, snapshot?.deviceKey)
        if (BackgroundNotificationService.isHosting() || !shouldShow(app, progress)) {
            manager.cancel(ISLAND_ID)
        } else {
            val focusEligible = focusEligibility(app)
            if (focusEligible == null) {
                val candidate = islandNotification(app, progress, CHANNEL_ID, TaskProgressForegroundSync.isConnected(), false)
                if (NotificationRenderIdentity.matchesBaseActive(manager, ISLAND_ID, candidate)) return
            }
            // New content and OS removal must not wait for an unavailable provider.
            postIsland(app, manager, progress, focusEligible ?: false)
        }
    }

    /** Drop only the ongoing island; the completion record stays until the user clears it. */
    fun cancelIsland(context: Context) {
        (context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager)?.cancel(ISLAND_ID)
    }

    /** Cancel both records when the device is unpaired or the stream is stopped. */
    fun cancelAll(context: Context, forget: Boolean = true) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        manager?.cancel(ISLAND_ID)
        preferences(context).getString(KEY_COMPLETION, null)?.let { tag ->
            manager?.cancel(tag, NativeBridgePolicy.TASK_NOTIFICATION_ID)
        }
        if (forget) preferences(context).edit().remove(KEY_COMPLETION).remove(KEY_COMPLETION_STATE).apply()
    }

    /** The same standard template is used by polling and by the foreground-service owner. */
    fun islandNotification(
        context: Context, progress: WidgetProgress?, channel: String, connected: Boolean = true,
        focusEligible: Boolean = XiaomiFocusNotification.supports(context),
    ): Notification {
        val resources = LocalePreference.resources(context)
        val summary = TaskCompletionReadStore(context).summary(progress)
        val counts = resources.getString(R.string.live_update_counts, summary.running + summary.waiting, summary.completed)
        val title = when {
            summary.failed > 0 && summary.waiting > 0 -> resources.getString(
                R.string.live_update_failed_waiting_title, summary.failed, summary.waiting,
            )
            summary.failed > 0 -> resources.getQuantityString(
                R.plurals.live_update_failed_title, summary.failed, summary.failed,
            )
            summary.waiting > 0 -> resources.getQuantityString(
                R.plurals.live_update_waiting_title, summary.waiting, summary.waiting,
            )
            else -> resources.getString(R.string.live_update_recent_tasks)
        }
        val status = if (summary.failed > 0)
            resources.getString(R.string.widget_task_counts_failed, summary.failed) + " · " + counts else counts
        val detail = if (connected) status else "$status · " + resources.getString(R.string.widget_task_status_disconnected)
        val recent = TaskProgressWidgetModel.recentTasks(progress, 4)
        // One line per task: state glyph, two spaces, task name.
        val lines = recent.map { task -> stateGlyph(task.state) + "  " + task.title }
            .ifEmpty { listOf(resources.getString(R.string.live_update_empty)) }
        val top = recent.firstOrNull()
        val redacted = NotificationCompat.Builder(context, channel)
            .setSmallIcon(R.drawable.ic_task_notification)
            .setContentTitle(resources.getString(R.string.live_update_recent_tasks))
            .setContentText(counts).setOngoing(true).setSilent(true).build()
        val builder = NotificationCompat.Builder(context, channel)
            .setSmallIcon(R.drawable.ic_task_notification)
            .setLargeIcon(NotificationWhale.icon(context))
            .setContentTitle(title)
            .setContentText(detail)
            .setStyle(NotificationCompat.BigTextStyle().bigText((listOf(detail) + lines).joinToString("\n")))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setShowWhen(false)
            .setColor(ContextCompat.getColor(context, R.color.app_accent))
            .setContentIntent(openApp(context, ISLAND_ID))
            .setDeleteIntent(deleteIntent(context, progress))
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(redacted)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
        // The render identity covers the actual notification fields and the same-turn
        // delete token; do not also pass the swipe-generation fingerprint here.
        return NotificationRenderIdentity.mark(
            context, decorate(
                context, builder.build(), criticalText(context, summary), top?.title, focusEligible,
                islandSummaryParts(context, summary),
            ),
        )
    }

    private fun postIsland(
        context: Context, manager: NotificationManager, progress: WidgetProgress?, focusEligible: Boolean,
    ) {
        if (!shouldShow(context, progress)) return
        val notification = islandNotification(context, progress, CHANNEL_ID, TaskProgressForegroundSync.isConnected(), focusEligible)
        if (!NotificationRenderIdentity.matchesActive(manager, ISLAND_ID, notification)) {
            manager.notify(ISLAND_ID, notification)
        }
        // A service may claim the record during a worker result; retain one ongoing owner.
        if (BackgroundNotificationService.isHosting() || !shouldShow(context, progress)) manager.cancel(ISLAND_ID)
    }

    /**
     * One completion record, kept until the user dismisses it.
     *
     * The record is keyed by the latest settled Session and turn, with its
     * terminal state tracked separately. A dismissal stays dismissed on the
     * next poll, while a corrected outcome can replace the same record.
     */
    private fun postCompletion(context: Context, manager: NotificationManager, progress: WidgetProgress?, deviceKey: String?) {
        val recent = progress?.tasks.orEmpty()
            .filter { it.parentSessionId == null }
            .filter { it.state == WidgetTaskState.DONE || it.state == WidgetTaskState.FAILED || it.state == WidgetTaskState.CANCELLED }
            .maxByOrNull { it.updatedAt }
            ?: return
        // Exactly the key the per-turn task notification uses: the persistent
        // completion record then replaces it rather than appearing beside it.
        val key = BackgroundTaskNotification.tag(recent.sessionId, recent.turn)
        val prefs = preferences(context)
        if (prefs.getString(KEY_COMPLETION, null) == key) {
            // The attempt last observed for this record: a late snapshot of an earlier
            // attempt must not replace it, and a legacy bare state belongs to the earlier one.
            val observed = prefs.getLong(KEY_COMPLETION_ATTEMPT, -1L)
            // Only an older attempt is stale. A newer terminal attempt may arrive without
            // its RUNNING snapshot (a stream gap), and must still be published.
            if (observed >= 0L && recent.startedAt < observed) return
            // An equal start/update pair is the model's fallback, not an attempt identity:
            // a repeated snapshot of the same closed turn must stay dismissed.
            val newer = observed >= 0L && recent.startedAt > observed && recent.startedAt != recent.updatedAt
            val previous = prefs.getString(KEY_COMPLETION_STATE, null)
            val token = completionToken(recent)
            if (!newer && previous == token) return
            if (!newer && observed < 0L) {
                // An older version stored only the outcome, or nothing. Keep the same
                // attempt dismissed, but let a corrected outcome replace its text.
                if (previous != null && !previous.contains(':') && previous == recent.state.name) return
                if (previous == null && recent.state == WidgetTaskState.DONE) return
            }
        }
        val title = when (recent.state) {
            WidgetTaskState.FAILED -> R.string.widget_task_notice_failed_title
            WidgetTaskState.CANCELLED -> R.string.widget_task_notice_cancelled_title
            WidgetTaskState.DONE -> R.string.widget_task_notice_done_title
            else -> return
        }
        val resources = LocalePreference.resources(context)
        // A completion is a task reminder, not island decoration: it obeys the
        // task-reminders channel, which the user can switch off independently of
        // the island channel. A blocked channel makes notify() a silent no-op, and
        // saving the dedupe keys then would suppress the record forever after it is
        // restored.
        if (!TaskNotificationPublisher.canPost(context)) return
        TaskNotificationPublisher.ensureChannel(context, manager)
        val notification = NotificationCompat.Builder(context, NativeBridgePolicy.TASK_NOTIFICATION_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_task_notification)
            .setContentTitle(resources.getString(title))
            .setContentText(recent.title)
            .setAutoCancel(true)
            .setOngoing(false)
            .setOnlyAlertOnce(true)
            .setShowWhen(true)
            .setWhen(recent.updatedAt)
            .setColor(ContextCompat.getColor(context, R.color.app_accent))
            .setContentIntent(TaskNotificationPublisher.contentIntent(
                context, key, BackgroundNotificationService.sessionRoute(recent.sessionId), deviceKey,
            ))
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .build()
        manager.notify(key, NativeBridgePolicy.TASK_NOTIFICATION_ID, notification)
        // The previous turn's record uses another tag; replace it instead of
        // leaving a stale notification beside the new one.
        val previousKey = prefs.getString(KEY_COMPLETION, null)
        if (previousKey != null && previousKey != key) {
            manager.cancel(previousKey, NativeBridgePolicy.TASK_NOTIFICATION_ID)
        }
        prefs.edit().putString(KEY_COMPLETION, key)
            .putString(KEY_COMPLETION_STATE, completionToken(recent))
            .putLong(KEY_COMPLETION_ATTEMPT, recent.startedAt).apply()
        Log.i(LOG_TAG, "completion posted for a settled task")
    }

    /**
     * Identity of one settled attempt: the state alone cannot tell a retry from a late copy.
     *
     * The model fills a missing `startedAt` from `updatedAt`, so an equal pair is not usable
     * as attempt identity: a repeated snapshot of the same closed turn must stay dismissed.
     */
    private fun completionToken(task: WidgetTask): String =
        if (task.startedAt == task.updatedAt) task.state.name
        else task.state.name + ":" + task.startedAt

    /** The notification body opens the App; the detailed task list stays an explicit action. */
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


}
