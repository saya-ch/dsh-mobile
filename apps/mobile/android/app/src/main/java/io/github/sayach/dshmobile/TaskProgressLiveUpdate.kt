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
    private val renderQueue = TaskProgressLiveUpdateQueue(
        Executors.newSingleThreadExecutor(),
        { mainHandler.post(it) },
        onError = { Log.w(LOG_TAG, "island preparation failed", it) },
    )
    private val completionQueue = TaskProgressLiveUpdateQueue(
        Executors.newSingleThreadExecutor(), { mainHandler.post(it) },
        onError = { Log.w(LOG_TAG, "completion preparation failed", it) }, retainAll = true,
    )
    @Volatile private var completionGeneration = 0L
    // Only main accesses this map. Store sequences are process-local and must never be persisted.
    private val publishedCompletions = mutableMapOf<String, Long>()
    private var islandGeneration = 0L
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
        if (!running) cancelIsland(context)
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

    /** Record active retry edges before latest-value publish coalescing can drop a RUNNING frame. */
    internal fun recordRetryAttempt(context: Context, progress: WidgetProgress?, deviceKey: String?) {
        val prefs = preferences(context)
        val completion = prefs.getString(KEY_COMPLETION, null)
        val legacy = prefs.getString("legacy_completion", null)
        val pending = mutableListOf<Pair<String, Long>>()
        for (task in progress?.tasks.orEmpty()) {
            if (task.parentSessionId != null || task.state !in setOf(WidgetTaskState.RUNNING, WidgetTaskState.WAITING)) continue
            val base = BackgroundTaskNotification.tag(task.sessionId, task.turn)
            val key = BackgroundTaskNotification.scopedTag(base, deviceKey)
            val hasPerKey = prefs.contains("completion_state:$key")
            val recorded = hasPerKey || key == completion || base == legacy || base == completion
            if (!recorded) continue
            val observed = when {
                hasPerKey -> prefs.getLong("completion_attempt:$key", -1L)
                key == completion || base == completion -> prefs.getLong(KEY_COMPLETION_ATTEMPT, -1L)
                else -> prefs.getLong("legacy_completion_attempt", -1L)
            }
            val existing = prefs.getLong("completion_retry:$key", -1L)
            if ((observed < 0L || task.startedAt > observed) && task.startedAt > existing) {
                pending.add(key to task.startedAt)
            }
        }
        if (pending.isEmpty()) return
        prefs.edit().apply {
            pending.forEach { (key, startedAt) -> putLong("completion_retry:$key", startedAt) }
        }.apply()
    }

    /** Observe every accepted store transition before render coalescing can hide B in A → B → A. */
    fun onContentChanged(
        context: Context,
        progress: WidgetProgress?,
        deviceKey: String? = BackgroundNotificationService.activeDevice(context)?.key,
    ) {
        val prefs = preferences(context)
        val fingerprint = TaskIslandPolicy.fingerprint(progress, deviceKey)
        val tokenFingerprint = TaskIslandPolicy.notificationFingerprint(progress, deviceKey)
        val posted = prefs.getString(KEY_POSTED_CONTENT, null)
        val tokenGenerationChanged = posted != null && posted != tokenFingerprint
        val previous = prefs.getString(KEY_OBSERVED, null) ?: prefs.getString(KEY_POSTED_CONTENT, null)
        prefs.edit().putString(KEY_OBSERVED, fingerprint).apply {
            if (tokenGenerationChanged) remove(KEY_POSTED_TOKEN).remove(KEY_POSTED_CONTENT)
            if (previous != fingerprint) remove(KEY_DISMISSED)
        }.apply()
        if (previous != fingerprint) recordRetryAttempt(context, progress, deviceKey)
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

    private fun selectDeleteToken(context: Context, fingerprint: String): String {
        val prefs = preferences(context)
        return prefs.getString(KEY_POSTED_TOKEN, null)
            .takeIf { prefs.getString(KEY_POSTED_CONTENT, null) == fingerprint && hasActiveIslandRecord(context) }
            ?: UUID.randomUUID().toString()
    }

    internal fun commitDeleteToken(context: Context, fingerprint: String, token: String) {
        preferences(context).edit().putString(KEY_POSTED_CONTENT, fingerprint)
            .putString(KEY_POSTED_TOKEN, token).apply()
    }

    private fun deleteIntentForToken(context: Context, fingerprint: String, token: String): PendingIntent =
        PendingIntent.getBroadcast(
            context, ISLAND_ID,
            Intent(context, TaskIslandDismissReceiver::class.java).apply {
                action = TaskIslandDismissReceiver.ACTION_DISMISSED
                data = Uri.parse("dsh-mobile://task-island/$token")
                putExtra("token", token)
                putExtra("content", fingerprint)
            },
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

    private fun deleteIntent(context: Context, fingerprint: String): PendingIntent {
        val token = selectDeleteToken(context, fingerprint)
        commitDeleteToken(context, fingerprint, token)
        return deleteIntentForToken(context, fingerprint, token)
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

    /** Only publication, including delete-token and completion dedupe writes, runs on main. */
    fun update(context: Context) {
        val app = context.applicationContext
        if (Looper.myLooper() != Looper.getMainLooper()) {
            mainHandler.post { update(app) }
            return
        }
        val completionEpoch = completionGeneration
        completionQueue.submit {
            val store = TaskProgressWidgetStore(app)
            val snapshot = store.loadSnapshot() ?: return@submit Runnable { }
            prepareCompletions(app, snapshot.progress, snapshot.source, completionEpoch)
        }
        val generation = islandGeneration
        renderQueue.submit {
            try {
                prepareUpdate(app, generation)
            } catch (failure: Exception) {
                Log.w(LOG_TAG, "island preparation failed", failure)
                Runnable { }
            }
        }
    }

    internal data class RenderedIsland(
        val notification: Notification,
        val tokenFingerprint: String,
        val deleteToken: String,
    )

    internal data class PreparedForeground(
        val inputs: List<Any?>,
        val device: PairedDeviceRecord?,
        val usable: Boolean?,
        val active: Int,
        val summary: WidgetSummary,
        val recent: List<WidgetTask>,
        val fingerprint: String,
        val tokenFingerprint: String,
        val mismatch: Boolean,
    )

    internal fun currentRenderInputs(app: Context): List<Any?> = renderInputs(app)

    internal fun shouldShowPrepared(app: Context, active: Int, fingerprint: String): Boolean =
        TaskIslandPolicy.shouldShow(
            isEnabled(app), appRunning, active, fingerprint, preferences(app).getString(KEY_DISMISSED, null),
        )

    internal fun prepareForeground(app: Context): PreparedForeground {
        val inputs = renderInputs(app)
        val device = BackgroundNotificationService.activeDevice(app)
        val usable = device?.isUsable()
        val snapshot = TaskProgressWidgetStore(app).loadSnapshot()
        val progress = snapshot?.progress
        val key = device?.key
        val summary = TaskCompletionReadStore(app).summary(progress, key.orEmpty())
        val fingerprint = TaskIslandPolicy.fingerprint(progress, key)
        val tokenFingerprint = TaskIslandPolicy.notificationFingerprint(progress, key)
        val recent = TaskProgressWidgetModel.recentTasks(progress, 4)
        val mismatch = snapshot != null && snapshot.deviceKey != key.orEmpty()
        return PreparedForeground(
            inputs = inputs,
            device = device,
            usable = usable,
            active = summary.waiting + summary.running,
            summary = summary,
            recent = recent,
            fingerprint = fingerprint,
            tokenFingerprint = tokenFingerprint,
            mismatch = mismatch,
        )
    }

    // Compare the in-memory inputs without taking the credential or widget store locks on main.
    // A re-pair can change the encrypted record while retaining the same selected device key.
    private fun renderInputs(app: Context): List<Any?> {
        val devices = app.getSharedPreferences("dsh_mobile_devices_v1", Context.MODE_PRIVATE)
        val service = app.getSharedPreferences("dsh_mobile_background_notifications", Context.MODE_PRIVATE)
        val locale = app.getSharedPreferences(LocalePreference.PREFERENCES_NAME, Context.MODE_PRIVATE)
        val widget = app.getSharedPreferences("dsh_mobile_task_progress_widget", Context.MODE_PRIVATE)
        return listOf(
            devices.getString("payload", null), devices.getString("iv", null),
            service.getBoolean("enabled", false), service.getString("device", null),
            service.getBoolean("generic_text", false),
            locale.getString("last_device_key", null), widget.getString("device", null),
            widget.getString(TaskProgressWidgetStore.KEY_SNAPSHOT, null),
            widget.getString(TaskCompletionReadStore.KEY_READ_RECEIPTS, null),
        )
    }

    private fun prepareUpdate(app: Context, generation: Long): Runnable {
        val inputs = renderInputs(app)
        val device = BackgroundNotificationService.activeDevice(app)
        val usable = device?.isUsable()
        val snapshot = TaskProgressWidgetStore(app).loadSnapshot()
        val progress = snapshot?.progress
        val key = device?.key
        val summary = TaskCompletionReadStore(app).summary(progress, key.orEmpty())
        val fingerprint = TaskIslandPolicy.fingerprint(progress, key)
        val tokenFingerprint = TaskIslandPolicy.notificationFingerprint(progress, key)
        val recent = TaskProgressWidgetModel.recentTasks(progress, 4)
        val active = summary.waiting + summary.running

        return Runnable {
            if (inputs != renderInputs(app) || usable != device?.isUsable()) {
                // A device change, a new snapshot or a read receipt can precede its listener.
                if (generation == islandGeneration) update(app)
                return@Runnable
            }
            val manager = app.getSystemService(NotificationManager::class.java) ?: return@Runnable
            // Two independent device reads can disagree even with unchanged preferences.
            // Do not retry indefinitely on a persistent storage failure or show another device's titles.
            if (snapshot != null && snapshot.deviceKey != key.orEmpty()) {
                manager.cancel(ISLAND_ID)
                return@Runnable
            }
            if (device?.iroh != null) {
                manager.cancel(ISLAND_ID)
                return@Runnable
            }
            ensureChannel(app, manager)
            if (generation != islandGeneration) return@Runnable
            fun shouldDisplay(): Boolean = !BackgroundNotificationService.isHosting() && TaskIslandPolicy.shouldShow(
                isEnabled(app), appRunning, active, fingerprint, preferences(app).getString(KEY_DISMISSED, null),
            )
            if (!shouldDisplay()) {
                manager.cancel(ISLAND_ID)
                return@Runnable
            }
            val focusEligible = focusEligibility(app)
            val rendered = renderIsland(
                app, CHANNEL_ID, TaskProgressForegroundSync.isConnected(), focusEligible ?: false,
                summary, recent, tokenFingerprint,
            )
            if (focusEligible == null && NotificationRenderIdentity.matchesBaseActive(manager, ISLAND_ID, rendered.notification)) {
                return@Runnable
            }
            if (!NotificationRenderIdentity.matchesActive(manager, ISLAND_ID, rendered.notification)) {
                commitDeleteToken(app, rendered.tokenFingerprint, rendered.deleteToken)
                manager.notify(ISLAND_ID, rendered.notification)
            }
            if (!shouldDisplay()) manager.cancel(ISLAND_ID)
        }
    }

    /** Accepted terminal transitions are events, never latest-value island decoration. */
    internal fun onAcceptedProgress(context: Context, progress: WidgetProgress?, source: TaskProgressWidgetStore.Source) {
        if (progress?.tasks.orEmpty().none { it.parentSessionId == null && it.state in setOf(
                WidgetTaskState.DONE, WidgetTaskState.FAILED, WidgetTaskState.CANCELLED,
            ) }) return
        val app = context.applicationContext
        val epoch = completionGeneration
        val submit = Runnable { completionQueue.submit { prepareCompletions(app, progress, source, epoch) } }
        if (Looper.myLooper() == Looper.getMainLooper()) submit.run() else mainHandler.post(submit)
    }

    internal fun completionIdle(): Boolean = completionQueue.isIdle()
    internal fun currentCompletionGeneration(): Long = completionGeneration

    internal fun prepareCompletions(
        app: Context, progress: WidgetProgress?, source: TaskProgressWidgetStore.Source, epoch: Long,
    ): Runnable {
        val inputs = renderInputs(app)
        val store = TaskProgressWidgetStore(app)
        val selected = BackgroundNotificationService.activeDevice(app)
        if (source.device == null && selected != null) return Runnable { }
        if (!store.isCurrent(source) || !DeviceBindingPolicy.authorizes(source.device, selected) || selected?.iroh != null) return Runnable { }
        val current = store.load()
        val receipts = TaskCompletionReadStore(app)
        val completed = progress?.tasks.orEmpty().filter { task ->
            task.parentSessionId == null && task.state in setOf(WidgetTaskState.DONE, WidgetTaskState.FAILED, WidgetTaskState.CANCELLED) &&
                !(task.state == WidgetTaskState.DONE && (receipts.isRead(task, selected?.key.orEmpty()) ||
                    store.isHistorical(task, selected?.key.orEmpty()))) &&
                current?.tasks.orEmpty().none { TaskProgressWidgetModel.supersedesCompletion(it, task) }
        }.sortedBy { it.updatedAt }
        return Runnable {
            // Revalidate on a worker if preferences changed while this event was prepared.
            // A later snapshot alone must not discard a terminal of an earlier turn.
            if (epoch != completionGeneration) return@Runnable
            if (inputs != renderInputs(app)) {
                onAcceptedProgress(app, progress, source)
                return@Runnable
            }
            if (!store.isGenerationCurrent(source)) return@Runnable
            if (selected != null && !selected.isUsable()) return@Runnable
            val manager = app.getSystemService(NotificationManager::class.java) ?: return@Runnable
            completed.forEach {
                runCatching { postCompletion(app, manager, it, selected?.key, source.sequence) }
                    .onFailure { failure -> Log.w(LOG_TAG, "completion publication failed", failure) }
            }
        }
    }

    /** Drop only the ongoing island; the completion record stays until the user clears it. */
    fun cancelIsland(context: Context) {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            mainHandler.post { cancelIsland(context.applicationContext) }
            return
        }
        islandGeneration++
        (context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager)?.cancel(ISLAND_ID)
    }

    /** Cancel both records when the device is unpaired or the stream is stopped. */
    fun cancelAll(context: Context, forget: Boolean = true) {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            mainHandler.post { cancelAll(context.applicationContext, forget) }
            return
        }
        islandGeneration++
        completionGeneration++
        renderQueue.cancel()
        completionQueue.cancel()
        publishedCompletions.clear()
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        manager?.cancel(ISLAND_ID)
        preferences(context).getString(KEY_COMPLETION, null)?.let { tag ->
            manager?.cancel(tag, NativeBridgePolicy.TASK_NOTIFICATION_ID)
        }
        preferences(context).getString("legacy_completion", null)?.let { tag ->
            manager?.cancel(tag, NativeBridgePolicy.TASK_NOTIFICATION_ID)
        }
        preferences(context).all.keys.filter { it.startsWith("completion_state:") }.forEach {
            manager?.cancel(it.removePrefix("completion_state:"), NativeBridgePolicy.TASK_NOTIFICATION_ID)
        }
        if (forget) preferences(context).edit().apply {
            remove(KEY_COMPLETION).remove(KEY_COMPLETION_STATE).remove(KEY_COMPLETION_ATTEMPT).remove("completion_updated_at")
            remove("legacy_completion").remove("legacy_completion_state").remove("legacy_completion_attempt")
            preferences(context).all.keys.filter { it.startsWith("completion_state:") || it.startsWith("completion_attempt:") ||
                it.startsWith("completion_updated_at:") || it.startsWith("completion_retry:") }
                .forEach { remove(it) }
        }.apply()
    }

    /** The same standard template is used by polling and by the foreground-service owner. */
    fun islandNotification(
        context: Context, progress: WidgetProgress?, channel: String, connected: Boolean = true,
        focusEligible: Boolean = XiaomiFocusNotification.supports(context),
    ): Notification {
        val rendered = renderIsland(
            context, channel, connected, focusEligible,
            TaskCompletionReadStore(context).summary(progress), TaskProgressWidgetModel.recentTasks(progress, 4),
            notificationFingerprint(context, progress),
        )
        commitDeleteToken(context, rendered.tokenFingerprint, rendered.deleteToken)
        return rendered.notification
    }

    internal fun renderIsland(
        context: Context, channel: String, connected: Boolean, focusEligible: Boolean,
        summary: WidgetSummary, recent: List<WidgetTask>, tokenFingerprint: String,
    ): RenderedIsland {
        val token = selectDeleteToken(context, tokenFingerprint)
        val notification = buildIslandNotification(
            context, channel, connected, focusEligible, summary, recent, tokenFingerprint, token,
        )
        return RenderedIsland(notification, tokenFingerprint, token)
    }

    private fun buildIslandNotification(
        context: Context, channel: String, connected: Boolean, focusEligible: Boolean,
        summary: WidgetSummary, recent: List<WidgetTask>, tokenFingerprint: String, deleteToken: String,
    ): Notification {
        val resources = LocalePreference.resources(context)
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
            .setDeleteIntent(deleteIntentForToken(context, tokenFingerprint, deleteToken))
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

    /** Serialize the delivery check, notification and receipt with progress publication on main. */
    internal fun deliverBackgroundCompletion(
        context: Context, sessionId: String, turn: Int, record: PairedDeviceRecord,
        source: TaskProgressWidgetStore.Source, stillBound: () -> Boolean, post: () -> Boolean,
    ) {
        val deviceKey = record.key
        if (deviceKey.isEmpty()) return
        val app = context.applicationContext
        val epoch = completionGeneration
        val store = TaskProgressWidgetStore(app)
        fun prepare(): Runnable {
            val inputs = renderInputs(app)
            val snapshot = store.loadSnapshot()
            if (!stillBound() || !BackgroundTaskNotification.acceptsCompletion(snapshot?.progress, sessionId, turn)) {
                return Runnable { }
            }
            return Runnable {
                if (epoch != completionGeneration || !store.isGenerationCurrent(source)) return@Runnable
                if (!BackgroundNotificationService.isEnabled(app) ||
                    BackgroundNotificationService.boundDeviceKey(app) != deviceKey || !record.isUsable()
                ) return@Runnable
                if (inputs != renderInputs(app)) {
                    completionQueue.submit { prepare() }
                    return@Runnable
                }
                val baseKey = BackgroundTaskNotification.tag(sessionId, turn)
                val key = BackgroundTaskNotification.scopedTag(baseKey, deviceKey)
                val cached = snapshot?.takeIf { it.deviceKey == deviceKey }?.progress?.tasks?.firstOrNull {
                    it.sessionId == sessionId && it.turn == turn && it.parentSessionId == null
                }
                val prefs = preferences(app)
                val hasPerKey = prefs.contains("completion_state:$key")
                val latestKey = prefs.getString(KEY_COMPLETION, null)
                val recorded = hasPerKey || latestKey == key
                val previousState = when {
                    hasPerKey -> prefs.getString("completion_state:$key", null)
                    latestKey == key -> prefs.getString(KEY_COMPLETION_STATE, null)
                    else -> null
                }
                val observedAttempt = when {
                    hasPerKey -> prefs.getLong("completion_attempt:$key", -1L)
                    latestKey == key -> prefs.getLong(KEY_COMPLETION_ATTEMPT, -1L)
                    else -> -1L
                }
                val existingUpdatedAt = when {
                    hasPerKey -> prefs.getLong("completion_updated_at:$key", -1L)
                    latestKey == key -> prefs.getLong("completion_updated_at", -1L)
                    else -> -1L
                }
                val legacyBaseMatch = prefs.getString("legacy_completion", null) == baseKey
                val legacyState = if (legacyBaseMatch) prefs.getString("legacy_completion_state", null) else null
                val legacyAttempt = if (legacyBaseMatch) prefs.getLong("legacy_completion_attempt", -1L) else -1L
                val existingRetry = prefs.getLong("completion_retry:$key", -1L)
                val decision = BackgroundTaskNotification.decideBackgroundCompletionRecord(
                    deviceKey = deviceKey,
                    cached = cached,
                    recorded = recorded,
                    previousState = previousState,
                    observedAttempt = observedAttempt,
                    existingUpdatedAt = existingUpdatedAt,
                    existingRetry = existingRetry,
                    legacyBaseMatch = legacyBaseMatch,
                    legacyState = legacyState,
                    legacyAttempt = legacyAttempt,
                )
                if (decision is BackgroundTaskNotification.BackgroundCompletionRecordDecision.Write) {
                    if (!post()) return@Runnable
                    prefs.edit().apply {
                        putString("completion_state:$key", decision.token)
                        putLong("completion_attempt:$key", decision.attempt)
                        if (decision.updatedAt != null) {
                            putLong("completion_updated_at:$key", decision.updatedAt)
                        } else {
                            remove("completion_updated_at:$key")
                        }
                        if (decision.clearRetry) {
                            remove("completion_retry:$key")
                        }
                    }.apply()
                }
            }
        }
        val work = prepare()
        if (Looper.myLooper() == Looper.getMainLooper()) work.run() else mainHandler.post(work)
    }

    /** Keep one record per computer and turn. Only a new attempt or corrected outcome may replace it. */
    private fun postCompletion(
        context: Context, manager: NotificationManager, recent: WidgetTask, deviceKey: String?, sequence: Long,
    ) {
        // Exactly the key the per-turn task notification uses: the persistent
        // completion record then replaces it rather than appearing beside it.
        val baseKey = BackgroundTaskNotification.tag(recent.sessionId, recent.turn)
        val key = BackgroundTaskNotification.scopedTag(baseKey, deviceKey)
        val prefs = preferences(context)
        if (sequence < (publishedCompletions[key] ?: -1L)) return
        val latestKey = prefs.getString(KEY_COMPLETION, null)
        // Preserve the single unscoped pre-upgrade marker before another turn replaces it.
        if (latestKey != null && latestKey != key && !latestKey.contains("-device-") &&
            !prefs.contains("completion_state:$latestKey") && !prefs.contains("legacy_completion")) {
            prefs.edit().putString("legacy_completion", latestKey)
                .putString("legacy_completion_state", prefs.getString(KEY_COMPLETION_STATE, null))
                .putLong("legacy_completion_attempt", prefs.getLong(KEY_COMPLETION_ATTEMPT, -1L)).apply()
        }
        val hasPerKey = prefs.contains("completion_state:$key")
        val recorded = hasPerKey || latestKey == key
        val retry = prefs.getLong("completion_retry:$key", -1L) == recent.startedAt
        // Legacy ownership is unknown. Only suppress a matching outcome and attempt, never an older device's clock.
        if (!retry && !recorded && prefs.getString("legacy_completion", null) == baseKey) {
            val attempt = prefs.getLong("legacy_completion_attempt", -1L)
            val state = prefs.getString("legacy_completion_state", null)
            if ((attempt < 0 || attempt == recent.startedAt) &&
                (state == completionToken(recent) || state == recent.state.name ||
                    (state == null && recent.state == WidgetTaskState.DONE))) {
                publishedCompletions[key] = sequence
                return
            }
        }
        if (recorded) {
            // The attempt last observed for this record: a late snapshot of an earlier
            // attempt must not replace it, and a legacy bare state belongs to the earlier one.
            val observed = if (hasPerKey) prefs.getLong("completion_attempt:$key", -1L)
                else prefs.getLong(KEY_COMPLETION_ATTEMPT, -1L)
            // Do not let an earlier terminal copy undo a newer correction of this attempt.
            if (recent.startedAt == observed && recent.updatedAt < prefs.getLong("completion_updated_at:$key", -1L)) {
                publishedCompletions[key] = sequence
                return
            }
            // Only an older attempt is stale. A newer terminal attempt may arrive without
            // its RUNNING snapshot (a stream gap), and must still be published.
            if (observed >= 0L && recent.startedAt < observed) {
                publishedCompletions[key] = sequence
                return
            }
            // An equal start/update pair is the model's fallback, not an attempt identity:
            // a repeated snapshot of the same closed turn must stay dismissed.
            val previous = if (hasPerKey) prefs.getString("completion_state:$key", null)
                else prefs.getString(KEY_COMPLETION_STATE, null)
            // Keep a settled failure or cancellation when a same-millisecond DONE replays after the task left cache.
            if (recent.startedAt == observed && recent.updatedAt == prefs.getLong("completion_updated_at:$key", -1L) &&
                recent.state == WidgetTaskState.DONE &&
                (previous?.startsWith("FAILED") == true || previous?.startsWith("CANCELLED") == true)) {
                publishedCompletions[key] = sequence
                return
            }
            if (BackgroundTaskNotification.alreadyDelivered(
                    recent, previous, observed, prefs.getLong("completion_retry:$key", -1L),
                )) {
                publishedCompletions[key] = sequence
                return
            }
        }
        val title = when (recent.state) {
            WidgetTaskState.FAILED -> R.string.widget_task_notice_failed_title
            WidgetTaskState.CANCELLED -> R.string.widget_task_notice_cancelled_title
            WidgetTaskState.DONE -> R.string.widget_task_notice_done_title
            else -> return
        }
        val genericBody = when (recent.state) {
            WidgetTaskState.FAILED -> R.string.widget_task_notice_failed_body
            WidgetTaskState.CANCELLED -> R.string.widget_task_notice_cancelled_body
            WidgetTaskState.DONE -> R.string.background_notifications_done_body
            else -> return
        }
        val resources = LocalePreference.resources(context)
        // A completion is a task reminder, not island decoration: it obeys the
        // task-reminders channel, which the user can switch off independently of
        // the island channel. A blocked channel makes notify() a silent no-op, and
        // saving the dedupe keys then would suppress the record forever after it is
        // restored.
        TaskNotificationPublisher.ensureChannel(context, manager)
        if (!TaskNotificationPublisher.canPost(context)) return
        val notification = NotificationCompat.Builder(context, NativeBridgePolicy.TASK_NOTIFICATION_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_task_notification)
            .setContentTitle(resources.getString(title))
            .setContentText(
                BackgroundTaskNotification.progressBody(
                    recent.title,
                    resources.getString(genericBody),
                    BackgroundNotificationService.isGenericReminderText(context),
                ),
            )
            .setAutoCancel(true)
            .setOngoing(false)
            .setOnlyAlertOnce(true)
            .setShowWhen(true)
            .setWhen(recent.updatedAt)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setColor(ContextCompat.getColor(context, R.color.app_accent))
            .setContentIntent(TaskNotificationPublisher.contentIntent(
                context, baseKey, BackgroundNotificationService.sessionRoute(recent.sessionId), deviceKey,
            ))
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .build()
        notification.extras.putString(TaskSessionNavigation.EXTRA_DEVICE_KEY, deviceKey)
        TaskNotificationPublisher.cancelLegacyRecord(manager, baseKey, deviceKey)
        manager.notify(key, NativeBridgePolicy.TASK_NOTIFICATION_ID, notification)
        publishedCompletions[key] = sequence
        // Per-turn reminders remain independent: a late A must not withdraw a newer B.
        // Keep the legacy latest marker consistent when this event is at least as recent or owns it.
        prefs.edit().apply {
            val latestUpdatedAt = prefs.getLong("completion_updated_at", -1L)
            if (recent.updatedAt >= latestUpdatedAt || latestKey == key) {
                putString(KEY_COMPLETION, key)
                putString(KEY_COMPLETION_STATE, completionToken(recent))
                putLong(KEY_COMPLETION_ATTEMPT, recent.startedAt)
                putLong("completion_updated_at", maxOf(recent.updatedAt, latestUpdatedAt))
            }
            if (deviceKey.isNullOrEmpty() && prefs.getString("legacy_completion", null) == baseKey) {
                remove("legacy_completion").remove("legacy_completion_state").remove("legacy_completion_attempt")
            }
            remove("completion_retry:$key")
            putLong("completion_updated_at:$key", recent.updatedAt)
            putString("completion_state:$key", completionToken(recent))
            putLong("completion_attempt:$key", recent.startedAt)
        }.apply()
        Log.i(LOG_TAG, "completion posted for a settled task")
    }

    /**
     * Identity of one settled attempt: the state alone cannot tell a retry from a late copy.
     *
     * The model fills a missing `startedAt` from `updatedAt`, so an equal pair is not usable
     * as attempt identity: a repeated snapshot of the same closed turn must stay dismissed.
     */
    private fun completionToken(task: WidgetTask): String = BackgroundTaskNotification.completionToken(task)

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
