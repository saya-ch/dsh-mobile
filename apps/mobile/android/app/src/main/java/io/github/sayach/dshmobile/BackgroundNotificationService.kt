package io.github.sayach.dshmobile

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.res.Resources
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.io.BufferedReader
import java.io.IOException
import java.net.HttpURLConnection
import java.util.Base64
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Opt-in foreground delivery for Host task events when the WebView page is
 * suspended. It uses the paired device credential through the native renewal
 * endpoint and the gateway's background-only SSE route.
 */
internal class BackgroundNotificationService : Service() {
    private val running = AtomicBoolean(false)
    // Every accepted start rebinds the service; an attempt started before it must not
    // clear the state the newer binding owns.
    @Volatile private var bindingGeneration = 0
    private val worker = Executors.newSingleThreadExecutor()
    @Volatile private var connection: HttpURLConnection? = null
    // The credential the current stream was opened with; compared before keeping a binding.
    @Volatile private var streamedRecord: PairedDeviceRecord? = null
    private val progressStore by lazy { TaskProgressWidgetStore(this) }
    private val mainHandler = Handler(Looper.getMainLooper())
    // The stream worker blocks in readLine(); permission checks need a separate worker.
    private val progressRenderer = Executors.newSingleThreadExecutor()
    private val foregroundQueue = TaskProgressLiveUpdateQueue(
        progressRenderer,
        { mainHandler.post(it) },
        onError = { Log.w(LOG_TAG, "foreground notification preparation failed", it) },
    )
    private val renderPending = AtomicBoolean(false)
    private val renderProgress = Runnable {
        renderPending.set(false)
        if (running.get() && hosting) {
            if (TaskProgressLiveUpdate.isAppRunning()) runCatching { TaskProgressWidgetUpdater.refreshAll(this) }
            runCatching { updateLiveUpdate() }.onFailure {
                recordFailure("progress:render-failed")
                Log.w(LOG_TAG, "background progress render failed", it)
            }
        }
    }
    // Keep a strong reference; SharedPreferences delivers callbacks on the main thread.
    private val progressListener = SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
        if (key == TaskProgressWidgetStore.KEY_SNAPSHOT || key == TaskCompletionReadStore.KEY_READ_RECEIPTS || key == null) requestProgressRender()
    }

    private fun requestProgressRender() {
        if (!running.get() || !hosting || !renderPending.compareAndSet(false, true)) return
        runCatching {
            progressRenderer.execute {
                if (!running.get() || !hosting) {
                    renderPending.set(false)
                    return@execute
                }
                // Read the latest store on main; its render starts the shared eligibility worker.
                // A slow OEM provider must never block real snapshot/receipt updates here.
                if (running.get() && hosting) mainHandler.post(renderProgress)
                else renderPending.set(false)
            }
        }.onFailure { renderPending.set(false) }
    }

    private fun withActiveService(action: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            if (running.get() && hosting) action()
        } else {
            mainHandler.post { if (running.get() && hosting) action() }
        }
    }

    override fun onCreate() {
        super.onCreate()
        ensureChannel()
        progressStore.addChangeListener(progressListener)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP || !isEnabled(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        val key = intent?.getStringExtra(EXTRA_DEVICE_KEY)
            ?: preferences().getString(KEY_DEVICE, null)
        if (key.isNullOrEmpty()) {
            setEnabled(this, false)
            stopSelf()
            return START_NOT_STICKY
        }
        preferences().edit().putString(KEY_DEVICE, key).apply()
        bindingGeneration++
        val foreground = runCatching { startForeground(FOREGROUND_ID, quietServiceNotification()) }
        if (foreground.isFailure) {
            // A background-start restriction lands here. The opt-in stays so the next launch
            // retries; `lastError` carries the stage the way a revoked device does (#442).
            preferences().edit().putBoolean(KEY_CONNECTED, false).putString(KEY_LAST_ERROR, "start:rejected").apply()
            stopSelf()
            return START_NOT_STICKY
        }
        hosting = true
        activeService = this
        if (intent == null) TaskProgressForegroundSync.restoreAfterServiceRestart(this, key)
        TaskProgressLiveUpdate.cancelIsland(this)
        TaskProgressForegroundSync.refresh(this)
        val alreadyRunning = running.getAndSet(true)
        markConnecting()
        requestProgressRender()
        if (!alreadyRunning) worker.execute { runLoop() }
        else connection?.disconnect()
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        hosting = false
        activeService = null
        running.set(false)
        streamedRecord = null
        progressStore.removeChangeListener(progressListener)
        foregroundQueue.cancel()
        progressRenderer.shutdownNow()
        mainHandler.removeCallbacksAndMessages(null)
        renderPending.set(false)
        preferences().edit().putBoolean(KEY_CONNECTED, false).apply()
        connection?.disconnect()
        connection = null
        worker.shutdownNow()
        TaskProgressForegroundSync.refresh(this)
        TaskProgressLiveUpdate.update(this)
        super.onDestroy()
    }

    /**
     * Bounded foreground service types reach this callback once their platform time budget is
     * spent: Android 14 (API 34) for `shortService`, Android 15+ (API 35) for `dataSync`.
     *
     * The callbacks are overridden rather than delegated because the platform default raises an
     * exception for a timed-out service. Declaring them is safe below their API level: an override
     * that the runtime superclass does not know is simply never invoked.
     */
    override fun onTimeout(startId: Int) {
        handleForegroundTimeout()
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        handleForegroundTimeout()
    }

    /**
     * Stop the timed-out stream. Only a reason that cannot heal on its own withdraws the
     * persisted opt-in; a platform time budget refills, so this keeps the opt-in and reports
     * `service:timeout` instead. Otherwise an app upgrade or a long-lived stream would
     * silently discard a choice the user made explicitly (#442).
     */
    private fun handleForegroundTimeout() {
        running.set(false)
        connection?.disconnect()
        connection = null
        // Terminal diagnostics must survive the active-service render guard.
        preferences().edit().putBoolean(KEY_CONNECTED, false).putString(KEY_LAST_ERROR, "service:timeout").apply()
        stopForeground(STOP_FOREGROUND_REMOVE)
        withdrawOptInUnless(BackgroundStopReason.FOREGROUND_TIMEOUT)
        stopSelf()
    }

    /** Withdraw the persisted opt-in only when [reason] cannot heal on its own. */
    private fun withdrawOptInUnless(reason: BackgroundStopReason) {
        if (!BackgroundOptInPolicy.keepsOptIn(reason)) setEnabled(this, false)
    }

    private fun runLoop() {
        var failedAttempts = 0
        var authRetries = 0
        var authRetryGeneration = bindingGeneration
        var lastFailure = "stream:closed"
        while (running.get()) {
            var stage = "renew"
            var stopReason: BackgroundStopReason? = null
            var attempt: PairedDeviceRecord? = null
            var usedSession: NativeSession? = null
            val generation = bindingGeneration
            if (generation != authRetryGeneration) {
                authRetryGeneration = generation
                authRetries = 0
            }
            try {
                val record = readDevice()
                attempt = record
                if (record == null) {
                    markDisconnected("device:missing")
                    if (ownsBinding(null)) withdrawOptInUnless(BackgroundStopReason.DEVICE_MISSING)
                    break
                }
                if (record.iroh != null) {
                    markDisconnected("device:iroh-unsupported")
                    if (ownsBinding(record)) withdrawOptInUnless(BackgroundStopReason.DEVICE_IROH_UNSUPPORTED)
                    break
                }
                stage = "renew"
                // Captured before the network read: a teardown during it rejects the answer.
                val source = progressStore.capture(record)
                val session = taskProgressSessionReuse.session(record, TASK_PROGRESS_STREAM_SESSION_MARGIN_MS)
                usedSession = session
                // A rebind can replace this credential while the renewal is in flight;
                // the late answer must not open a stream for the previous pairing.
                if (generation != bindingGeneration || !ownsBinding(record)) continue
                stage = "stream"
                connection = openEventStream(record, session)
                authRetries = 0
                streamedRecord = record
                failedAttempts = 0
                markConnected()
                stage = "stream:read"
                readEvents(connection!!, record, source)
                lastFailure = "stream:closed"
            } catch (_: NativeSessionRejectedException) {
                usedSession?.let { taskProgressSessionReuse.invalidate(it) }
                if (authRetries == 0 && running.get()) {
                    authRetries = 1
                    continue
                }
                authRetries = 0
                lastFailure = "$stage:session_rejected"
                failedAttempts = (failedAttempts + 1).coerceAtMost(6)
            } catch (failure: NativeAuthFailure) {
                lastFailure = "renew:${failure.kind.name.lowercase()}"
                stopReason = when (failure.kind) {
                    NativeAuthFailureKind.DEVICE_REVOKED -> BackgroundStopReason.DEVICE_REVOKED
                    NativeAuthFailureKind.DEVICE_EXPIRED -> BackgroundStopReason.DEVICE_EXPIRED
                    NativeAuthFailureKind.PAIRING_EXPIRED -> BackgroundStopReason.PAIRING_EXPIRED
                    // Anything else may heal: retry with backoff instead of withdrawing.
                    else -> null
                }
                if (stopReason == null) failedAttempts = (failedAttempts + 1).coerceAtMost(6)
            } catch (_: Exception) {
                lastFailure = "$stage:failed"
                failedAttempts = (failedAttempts + 1).coerceAtMost(6)
            } finally {
                connection?.disconnect()
                connection = null
            }
            if (!running.get()) break
            Log.w(LOG_TAG, "background attempt ended: $lastFailure")
            if (generation == bindingGeneration && ownsBinding(attempt)) markDisconnected(lastFailure)
            val unrecoverable = stopReason
            if (unrecoverable != null) {
                // A late answer for a replaced credential must not clear the opt-in or
                // the copy and notifications that the newer binding owns. The same
                // exact-credential rule the foreground session applies.
                if (generation == bindingGeneration && ownsBinding(attempt)) {
                    attempt?.let { taskProgressSessionReuse.clear(it) }
                    withdrawOptInUnless(unrecoverable)
                    break
                }
            }
            try {
                Thread.sleep(minOf(30_000L, 1_000L shl failedAttempts))
            } catch (_: InterruptedException) {
                // Teardown interrupts this backoff; leaving the exception uncaught would reach the
                // process-wide handler and kill the app from a worker thread.
                break
            }
        }
        running.set(false)
        mainHandler.post { foregroundQueue.cancel() }
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    /** Persist the diagnostic status read by `notification.background.get`. */
    private fun markConnecting() = withActiveService {
        preferences().edit().putBoolean(KEY_CONNECTED, false).remove(KEY_LAST_ERROR).apply()
        requestProgressRender()
    }

    private fun markConnected() = withActiveService {
        preferences().edit().putBoolean(KEY_CONNECTED, true).remove(KEY_LAST_ERROR).apply()
        Log.i(LOG_TAG, "background stream connected")
        requestProgressRender()
    }

    private fun markDisconnected(reason: String) = withActiveService {
        preferences().edit().putBoolean(KEY_CONNECTED, false).putString(KEY_LAST_ERROR, reason).apply()
        requestProgressRender()
    }

    private fun markEventDelivered(deviceKey: String) {
        // The delivery time belongs to the computer it came from; another binding
        // must not inherit it just because it is selected now.
        preferences().edit()
            .putLong(KEY_LAST_EVENT_AT, System.currentTimeMillis())
            .putString(KEY_LAST_EVENT_DEVICE, deviceKey)
            .remove(KEY_LAST_ERROR)
            .apply()
        Log.i(LOG_TAG, "background task event delivered")
    }

    private fun recordFailure(reason: String) {
        preferences().edit().putString(KEY_LAST_ERROR, reason).apply()
    }

    private var lastForegroundPostedAt = 0L
    private val pendingForegroundRefresh = Runnable { refreshForegroundNotification() }

    private fun refreshForegroundNotification() {
        if (!running.get() || !hosting) return
        if (Looper.myLooper() != Looper.getMainLooper()) {
            mainHandler.post { refreshForegroundNotification() }
            return
        }
        // Android drops excessive updates, including the final terminal state. Read
        // the latest store at the trailing post instead of losing that last update.
        val remaining = lastForegroundPostedAt + 1_000L - android.os.SystemClock.elapsedRealtime()
        mainHandler.removeCallbacks(pendingForegroundRefresh)
        if (remaining > 0L) {
            mainHandler.postDelayed(pendingForegroundRefresh, remaining)
            return
        }
        val generation = bindingGeneration
        foregroundQueue.submit {
            val prepared = TaskProgressLiveUpdate.prepareForeground(applicationContext)
            Runnable {
                if (!running.get() || !hosting || generation != bindingGeneration) return@Runnable
                if (prepared.inputs != TaskProgressLiveUpdate.currentRenderInputs(applicationContext) ||
                    prepared.usable != prepared.device?.isUsable()
                ) {
                    refreshForegroundNotification()
                    return@Runnable
                }
                runCatching {
                    // An FGS-owned notification is updated by starting the foreground
                    // again; a plain notify() with the same id is ignored on this ROM.
                    // Unknown eligibility retains only identical content. Real changes publish an
                    // AOSP fallback immediately; suppressed islands keep the mandatory quiet record.
                    val manager = getSystemService(NotificationManager::class.java)
                    val shouldShow = !prepared.mismatch && prepared.device?.iroh == null &&
                        TaskProgressLiveUpdate.shouldShowPrepared(this, prepared.active, prepared.fingerprint)
                    val focusEligible = if (shouldShow) TaskProgressLiveUpdate.focusEligibility(this) else false
                    val rendered = if (shouldShow) {
                        val connected = preferences().getBoolean(KEY_CONNECTED, false)
                        TaskProgressLiveUpdate.renderIsland(
                            this, CHANNEL_ID, connected, focusEligible ?: false,
                            prepared.summary, prepared.recent, prepared.tokenFingerprint,
                        )
                    } else null
                    val notification = rendered?.notification ?: quietServiceNotification()
                    if (focusEligible == null && manager != null &&
                        NotificationRenderIdentity.matchesBaseActive(manager, FOREGROUND_ID, notification)) return@Runnable
                    if (manager != null && NotificationRenderIdentity.matchesActive(manager, FOREGROUND_ID, notification)) return@Runnable
                    if (rendered != null) {
                        TaskProgressLiveUpdate.commitDeleteToken(this, rendered.tokenFingerprint, rendered.deleteToken)
                    }
                    Log.i(
                        LOG_TAG,
                        "posting fg: vis=${notification.visibility} " +
                            "colorized=${notification.extras?.getBoolean("android.colorized")} " +
                            "promoted=${notification.extras?.getBoolean("android.requestPromotedOngoing")}",
                    )
                    startForeground(FOREGROUND_ID, notification)
                    lastForegroundPostedAt = android.os.SystemClock.elapsedRealtime()
                }.onFailure {
                    recordFailure("foreground:update-failed")
                    Log.i(LOG_TAG, "fg update failed: ${it.javaClass.simpleName}: ${it.message}")
                }
            }
        }
    }

    private fun readDevice(): PairedDeviceRecord? {
        val key = preferences().getString(KEY_DEVICE, null) ?: return null
        return PairedDeviceStore(applicationContext).load().firstOrNull { it.key == key }
    }

    /**
     * Whether an in-flight attempt still speaks for the selected pairing.
     *
     * The stable row key merges a re-pair and an origin rotation, so it cannot prove
     * which credential a late renewal answer belongs to; compare the exact record,
     * exactly as the foreground session does before withdrawing its island.
     */
    private fun ownsBinding(record: PairedDeviceRecord?): Boolean = DeviceBindingPolicy.ownsBinding(
        record,
        preferences().getString(KEY_DEVICE, null),
        activeDevice(this),
    )

    private fun preferences() = getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)

    private fun openEventStream(record: PairedDeviceRecord, session: NativeSession): HttpURLConnection {
        val connection = LocalTransport.open(record.origin, BACKGROUND_EVENT_PATH)
        try {
            record.caCertificate?.let { connection.sslSocketFactory = PinnedTls.socketFactory(it) }
            connection.requestMethod = "GET"
            connection.connectTimeout = 15_000
            connection.readTimeout = 45_000
            connection.instanceFollowRedirects = false
            connection.setRequestProperty("Accept", "text/event-stream")
            connection.setRequestProperty("Cache-Control", "no-cache")
            connection.setRequestProperty("Origin", record.origin.serialized)
            connection.setRequestProperty("Sec-Fetch-Site", "same-origin")
            connection.setRequestProperty(
                "Cookie",
                "dsh_ma_session=${session.sessionToken}; " +
                    "__Host-dsh_ma_session=${session.sessionToken}",
            )
            connection.connect()
            val status = connection.responseCode
            if (status == HttpURLConnection.HTTP_UNAUTHORIZED) throw NativeSessionRejectedException()
            if (status != HttpURLConnection.HTTP_OK) {
                throw IOException("background event stream rejected")
            }
            if (!connection.contentType.orEmpty().substringBefore(';').trim()
                    .equals("text/event-stream", ignoreCase = true)) {
                throw IOException("background event stream returned the wrong content type")
            }
            return connection
        } catch (failure: Exception) {
            connection.disconnect()
            throw failure
        }
    }

    private fun readEvents(connection: HttpURLConnection, record: PairedDeviceRecord, source: TaskProgressWidgetStore.Source) {
        connection.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
            var event = ""
            val data = StringBuilder()
            while (running.get()) {
                val line = reader.readLine() ?: return
                if (!running.get()) return
                when {
                    line.isBlank() -> {
                        if (event == "task-notify" && data.isNotEmpty()) notifyTask(data.toString(), record, source)
                        if ((event == "task-progress" || event == "task-progress-snapshot") && data.isNotEmpty()) {
                            // Home-screen bookkeeping must never break the stream that
                            // delivers it: a failed parse or widget update is dropped.
                            runCatching {
                                // The store listener redraws the widget and FGS record for
                                // both SSE and polling; neither path depends on the WebView.
                                progressStore.save(data.toString(), source = source, replay = event == "task-progress-snapshot")
                            }
                        }
                        if (event == "device-revoked" && data.isNotEmpty()) {
                            // The revoke frame is authoritative only for the credential
                            // that received it; a rebound service keeps the new state.
                            if (!ownsBinding(record)) return
                            setEnabled(this, false)
                            throw IOException("device revoked")
                        }
                        event = ""
                        data.clear()
                    }
                    line.startsWith("event:") -> event = line.substringAfter(':').trim()
                    line.startsWith("data:") -> {
                        if (data.isNotEmpty()) data.append('\n')
                        data.append(line.substringAfter(':').removePrefix(" "))
                    }
                }
            }
        }
    }

    private fun canDeliverTask(record: PairedDeviceRecord, source: TaskProgressWidgetStore.Source): Boolean {
        if (!running.get() || !isEnabled(this) || !ownsBinding(record) || !progressStore.isCurrent(source)) return false
        val selected = activeDevice(this) ?: return false
        return record.sameCredential(selected) && selected.isUsable()
    }

    private fun notifyTask(payload: String, record: PairedDeviceRecord, source: TaskProgressWidgetStore.Source) {
        if (!canDeliverTask(record, source)) return
        try {
            val event = JSONObject(payload)
            val sessionId = event.optString("sessionId", "").trim()
            if (sessionId.isEmpty()) return
            val turn = event.optInt("turn", 0).coerceAtLeast(0)
            if (!BackgroundTaskNotification.acceptsCompletion(progressStore.load(), sessionId, turn)) {
                Log.i(LOG_TAG, "ignored completion conflicting with cached task outcome")
                return
            }
            // Completion delivery can precede (or outlive) the progress stream.
            // Join by identity even when alerts are disabled; never settle another turn.
            if (!canDeliverTask(record, source)) return
            progressStore.complete(sessionId, turn, source = source)
            TaskProgressLiveUpdate.deliverBackgroundCompletion(this, sessionId, turn, record, source,
                stillBound = { canDeliverTask(record, source) },
            ) {
                if (!running.get() || !hosting) return@deliverBackgroundCompletion false
                if (!TaskNotificationPublisher.canPost(this)) {
                    recordFailure("notify:blocked")
                    return@deliverBackgroundCompletion false
                }
                try {
                    val genericOnly = isGenericReminderText(this)
                    val posted = TaskNotificationPublisher.post(
                        this,
                        BackgroundTaskNotification.title(
                            BackgroundTaskNotification.eventText(event, "title"),
                            localeResources.getString(R.string.background_notifications_done_title),
                            genericOnly,
                        ),
                        BackgroundTaskNotification.body(
                            BackgroundTaskNotification.eventText(event, "body"),
                            localeResources.getString(R.string.background_notifications_done_body),
                            genericOnly,
                        ),
                        BackgroundTaskNotification.tag(sessionId, turn),
                        sessionRoute(sessionId),
                        record.key,
                    )
                    if (posted) markEventDelivered(record.key)
                    else recordFailure("notify:blocked")
                    posted
                } catch (_: Exception) {
                    recordFailure("notify:failed")
                    false
                }
            }
        } catch (_: Exception) {
            // The stream can still be connected while the notification channel or payload is
            // unusable; keep that distinction visible instead of dropping the event silently.
            // Only the failure stage is logged: never the event text, Session id or credential.
            Log.w(LOG_TAG, "background task notification could not be delivered")
            if (running.get() && ownsBinding(record)) recordFailure("notify:failed")
        }
    }

    /**
     * Strings in the chosen interface language.
     *
     * Read per call rather than cached: the user can change the language while the service is
     * running, and the next notification should already use it. Reading the preference is a
     * cheap SharedPreferences lookup.
     */
    private val localeResources: Resources
        get() = LocalePreference.resources(this)

    private fun quietServiceNotification(): android.app.Notification {
        val prefs = preferences()
        val connected = prefs.getBoolean(KEY_CONNECTED, false)
        val failed = prefs.getString(KEY_LAST_ERROR, null) != null
        val title = when {
            connected -> localeResources.getString(R.string.background_notifications_running)
            failed -> localeResources.getString(R.string.background_notifications_failed)
            else -> localeResources.getString(R.string.background_notifications_connecting)
        }
        val text = if (connected) localeResources.getString(R.string.background_notifications_running_text)
            else localeResources.getString(R.string.background_notifications_connecting_text)
        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_task_notification)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(PendingIntent.getActivity(
                this,
                FOREGROUND_ID,
                Intent(this, MainActivity::class.java).apply {
                    flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
                },
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            ))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setShowWhen(false)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
        // Android still requires the service record. Turning off or swiping the island
        // removes promotion, not the independently opted-in background delivery.
        return NotificationRenderIdentity.mark(
            this, builder.setVisibility(NotificationCompat.VISIBILITY_SECRET).build(),
        )
    }

    /**
     * Refresh task notifications from the shared snapshot. The foreground service
     * owns the ongoing record while hosted; the common publisher handles completion
     * and dismissal. Android and HyperOS retain control over promotion and display.
     */
    private fun updateLiveUpdate() {
        if (!running.get() || !hosting) return
        if (Looper.myLooper() != Looper.getMainLooper()) {
            requestProgressRender()
            return
        }
        // Both polling and streaming use the same ownership and completion
        // rules. While hosted, only the foreground-service record is ongoing.
        TaskProgressLiveUpdate.update(this)
        if (hosting) refreshForegroundNotification()
    }
    private fun ensureChannel() {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        TaskNotificationPublisher.ensureChannel(this, manager, CHANNEL_ID,
            R.string.notification_channel_background, R.string.notification_channel_background_description,
            NotificationManager.IMPORTANCE_LOW)
        TaskNotificationPublisher.ensureChannel(this, manager)
        TaskProgressLiveUpdate.ensureChannel(this, manager)
    }

    companion object {
        /**
         * Whether this process currently hosts the service. `connected` is false during a
         * reconnect backoff, so it cannot answer "is the service already running?" and a
         * resume-time retry would otherwise force a restart on every resume.
         */
        @Volatile private var hosting = false
        @Volatile private var activeService: BackgroundNotificationService? = null

        fun requestIslandRefresh() {
            activeService?.let { service ->
                // Visibility/toggle changes must not wait for an OEM permission query or SSE event.
                if (Looper.myLooper() == Looper.getMainLooper()) service.refreshForegroundNotification()
                else service.mainHandler.post { service.refreshForegroundNotification() }
            }
        }

        /** Current ownership, including reconnects; a saved opt-in is not a running service. */
        fun isHosting(): Boolean = hosting

        private const val ACTION_START = "io.github.sayach.dshmobile.BACKGROUND_NOTIFY_START"
        private const val ACTION_STOP = "io.github.sayach.dshmobile.BACKGROUND_NOTIFY_STOP"
        private const val EXTRA_DEVICE_KEY = "deviceKey"
        private const val CHANNEL_ID = "dsh-mobile-service-v2"
        internal const val FOREGROUND_ID = 7100
        private const val PREFERENCES = "dsh_mobile_background_notifications"
        private const val KEY_ENABLED = "enabled"
        private const val KEY_DEVICE = "device"
        private const val KEY_CONNECTED = "connected"
        private const val KEY_LAST_EVENT_AT = "lastEventAt"
        private const val KEY_LAST_EVENT_DEVICE = "lastEventDevice"
        private const val KEY_LAST_ERROR = "lastError"
        private const val KEY_GENERIC_TEXT = "generic_text"
        private const val BACKGROUND_EVENT_PATH = "/mobile-access/background-events"
        private const val LOG_TAG = "DshMobileBg"

        fun isEnabled(context: Context): Boolean = context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
            .getBoolean(KEY_ENABLED, false)

        fun isGenericReminderText(context: Context): Boolean =
            context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
                .getBoolean(KEY_GENERIC_TEXT, false)

        fun setGenericReminderText(context: Context, enabled: Boolean) {
            context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).edit()
                .putBoolean(KEY_GENERIC_TEXT, enabled)
                .apply()
        }

        fun isConnectedFor(context: Context, deviceKey: String?): Boolean {
            if (deviceKey.isNullOrEmpty()) return false
            val prefs = context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
            return prefs.getBoolean(KEY_CONNECTED, false) && prefs.getString(KEY_DEVICE, null) == deviceKey
        }

        fun boundDeviceKey(context: Context): String? =
            context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).getString(KEY_DEVICE, null)

        /**
         * The opt-in plus bounded connection diagnostics exposed by `notification.background.get`.
         * Timestamps are epoch milliseconds and `lastError` is a stage code such as
         * `renew:pairing_expired` or `stream:failed`; it never contains credentials or addresses.
         * `canPost` is the OS-level answer (permission and task channel), not just stream health, so
         * the page only yields delivery when a record can actually appear.
         */
        /**
         * The paired computer the polling worker should read.
         *
         * Prefer the device the background stream was bound to; otherwise the
         * most recently connected row, so polling works even if the user never
         * enabled background reminders.
         */
        fun activeDevice(context: Context): PairedDeviceRecord? = runCatching {
            val rows = PairedDeviceStore(context).load()
            val bound = context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
                .takeIf { it.getBoolean(KEY_ENABLED, false) }?.getString(KEY_DEVICE, null)
                ?: context.getSharedPreferences(LocalePreference.PREFERENCES_NAME, Context.MODE_PRIVATE)
                    .getString("last_device_key", null)
            rows.firstOrNull { it.key == bound } ?: rows.maxByOrNull { it.lastConnectedAt ?: 0L }
        }.getOrNull()

        fun status(context: Context, sourceDeviceKey: String? = null): JSONObject {
            val prefs = context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            // A connected stream for another computer cannot deliver this page's completions.
            val matchesSource = sourceDeviceKey == null ||
                (sourceDeviceKey.isNotEmpty() && sourceDeviceKey == prefs.getString(KEY_DEVICE, null))
            return JSONObject()
                .put("enabled", prefs.getBoolean(KEY_ENABLED, false))
                .put("connected", matchesSource && prefs.getBoolean(KEY_CONNECTED, false))
                .put("canPost", TaskNotificationPublisher.canPost(context))
                // Whether the OS would accept a Live Update from this app at all.
                // Android 16+ only; older releases answer false.
                .put("canPromote", Build.VERSION.SDK_INT >= 36 && manager?.canPostPromotedNotifications() == true)
                .put(
                    "lastEventAt",
                    // A record written before the per-device marker belongs to the bound device.
                    if (matchesSource && prefs.getString(KEY_LAST_EVENT_DEVICE, prefs.getString(KEY_DEVICE, null)) ==
                        prefs.getString(KEY_DEVICE, null) && prefs.contains(KEY_LAST_EVENT_AT)) {
                        prefs.getLong(KEY_LAST_EVENT_AT, 0)
                    } else JSONObject.NULL,
                )
                .put("lastError", if (matchesSource) prefs.getString(KEY_LAST_ERROR, null) ?: JSONObject.NULL else JSONObject.NULL)
        }

        /** Persist a bounded diagnostic reason without starting or stopping the service. */
        fun recordStatusError(context: Context, reason: String) {
            context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).edit()
                .putBoolean(KEY_CONNECTED, false)
                .putString(KEY_LAST_ERROR, reason)
                .apply()
        }

        /**
         * Opt in and start the foreground stream. The persisted opt-in and device binding are
         * written before the start because [onStartCommand] refuses to run without them.
         *
         * A rejected start (a background-start restriction, for example) keeps the opt-in: the
         * reason is temporary, and discarding the user's choice would mean an app upgrade or a
         * background restriction silently turned the feature off (#442). `connected` and
         * `lastError` carry the "not running right now" fact instead.
         */
        fun enable(context: Context, deviceKey: String): Boolean {
            if (deviceKey.isEmpty()) return false
            val device = runCatching {
                PairedDeviceStore(context.applicationContext).load().firstOrNull { it.key == deviceKey }
            }.getOrNull() ?: return false
            if (device.iroh != null) return false
            val persisted = runCatching {
                context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).edit()
                    .putBoolean(KEY_ENABLED, true)
                    .putString(KEY_DEVICE, deviceKey)
                    .commit()
            }.getOrDefault(false)
            if (!persisted) {
                // The opt-in never reached disk, so there is nothing to honor later.
                clearEnabled(context)
                return false
            }
            val intent = Intent(context, BackgroundNotificationService::class.java)
                .setAction(ACTION_START)
                .putExtra(EXTRA_DEVICE_KEY, deviceKey)
            // A rejected start (a background-start restriction, for example) keeps the opt-in
            // and reports the stage; the next launch retries it. The call still reports success
            // because the opt-in is what this call owns: reporting failure here while the flag
            // says enabled left the switch drawn off over a persisted "on" choice. `connected`
            // and `lastError` are what say the service is not running yet.
            val started = runCatching { context.startForegroundService(intent) }.getOrNull() != null
            if (!started) recordStatusError(context, "start:rejected")
            return true
        }

        fun disable(context: Context) {
            setEnabled(context, false)
            context.stopService(Intent(context, BackgroundNotificationService::class.java))
        }

        /**
         * Re-arm the stream the user opted into. Idempotent: a healthy stream already bound to
         * [deviceKey] is left alone, so this is safe to call on every resume.
         */
        fun resumeIfEnabled(context: Context, deviceKey: String) {
            val prefs = context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
            if (!prefs.getBoolean(KEY_ENABLED, false)) return
            val bound = prefs.getString(KEY_DEVICE, null)
            val device = runCatching {
                PairedDeviceStore(context.applicationContext).load().firstOrNull { it.key == deviceKey }
            }.getOrNull()
            // An opt-in kept through a temporary stop is retried here rather than waiting for the
            // next package launch. A stream this process is already serving is left alone: a
            // reconnect in progress reports connected=false, so ask the live flag instead.
            if (bound == deviceKey && hosting) {
                // A re-pair keeps the row key but replaces the credential; the live stream would
                // keep the old one and its completion events would fail the exact check.
                if (!DeviceBindingPolicy.streamNeedsRebind(activeService?.streamedRecord, device)) return
                runCatching { context.stopService(Intent(context, BackgroundNotificationService::class.java)) }
            } else if (bound != deviceKey) {
                // The active paired computer changed while the opt-in was on. Rebind a service
                // that is still enabled instead of leaving it retrying the previous Origin.
                if (deviceKey.isEmpty() || device == null) {
                    clearEnabled(context)
                    recordStatusError(context, "device:missing")
                    return
                }
                if (device.iroh != null) {
                    clearEnabled(context)
                    recordStatusError(context, "device:iroh-unsupported")
                    return
                }
                runCatching { context.stopService(Intent(context, BackgroundNotificationService::class.java)) }
            }
            // enable() records its own outcome; a failed start keeps the opt-in for the next
            // launch instead of withdrawing the user's choice (#442).
            enable(context, deviceKey)
        }

        private fun setEnabled(context: Context, enabled: Boolean) {
            context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).edit()
                .putBoolean(KEY_ENABLED, enabled)
                .apply()
            // Turning reminders off is not unpairing: keep the completion dedupe
            // state, or the next poll would repost a notification the user cleared.
            if (!enabled) clearWidgetSnapshot(context, forgetCompletion = false)
        }

        /** Withdraw the opt-in flag and its device binding so no reader can report an enabled service. */
        private fun clearEnabled(context: Context) {
            context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).edit()
                .putBoolean(KEY_ENABLED, false)
                .putBoolean(KEY_CONNECTED, false)
                .remove(KEY_DEVICE)
                .apply()
            clearWidgetSnapshot(context)
        }

        /** Forget the last snapshot so an unpaired phone keeps no task titles. */
        private fun clearWidgetSnapshot(context: Context, forgetCompletion: Boolean = true) {
            runCatching {
                TaskProgressWidgetStore(context).clear(forgetHistory = forgetCompletion)
                TaskProgressWidgetUpdater.refreshAll(context)
                TaskProgressLiveUpdate.cancelAll(context, forget = forgetCompletion)
            }
        }

        fun sessionRoute(sessionId: String): String {
            val encoded = Base64.getUrlEncoder().withoutPadding()
                .encodeToString(sessionId.toByteArray(Charsets.UTF_8))
            val route = "/?dsh-session=$encoded"
            return if (route.length <= NativeBridgePolicy.NOTIFICATION_NAVIGATE_CHARS) route else ""
        }
    }
}
