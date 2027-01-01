package io.github.sayach.dshmobile

import android.app.Activity
import android.app.Application
import android.content.Context
import android.content.SharedPreferences
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import java.io.BufferedReader
import java.io.IOException
import java.net.HttpURLConnection
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.atomic.AtomicBoolean
import org.json.JSONObject

/** Running App session progress via SSE plus a 60s snapshot fallback, including Home. */
internal object TaskProgressForegroundSync {
    private val main = Handler(Looper.getMainLooper())
    private val workers = Executors.newFixedThreadPool(2)
    private var application: Application? = null
    private val activities = mutableSetOf<MainActivity>()
    private val startedActivities = mutableSetOf<MainActivity>()
    private val reconcileRecreation = Runnable { application?.let { lifecycleChanged(it) } }
    @Volatile private var appVisible = false
    @Volatile private var sessionRunning = false
    @Volatile private var pollGeneration = 0
    private var pollInFlight = false
    private var manualRefreshPending = false
    private val pollWorker = Executors.newSingleThreadExecutor()
    internal const val FOREGROUND_REFRESH_MS = 15_000L
    private val pollTick: Runnable = object : Runnable {
        override fun run() {
            val app = application ?: return
            if (!sessionRunning) return
            if (BackgroundNotificationService.activeDevice(app)?.iroh != null) {
                lifecycleChanged(app)
                if (sessionRunning) main.postDelayed(this, FOREGROUND_REFRESH_MS)
                return
            }
            render()
            if (!pollInFlight) {
                val generation = pollGeneration
                pollInFlight = true
                pollWorker.execute {
                    try {
                        TaskProgressWorker.refresh(app) { sessionRunning && generation == pollGeneration }
                    } finally { main.post {
                        pollInFlight = false
                        if (manualRefreshPending && sessionRunning) {
                            manualRefreshPending = false
                            main.removeCallbacks(pollTick)
                            main.post(pollTick)
                        }
                    } }
                }
            }
            main.postDelayed(this, FOREGROUND_REFRESH_MS)
        }
    }
    private var renderQueued = false
    @Volatile private var current: Subscription? = null
    @Volatile private var connected = false
    private lateinit var store: TaskProgressWidgetStore

    private class Subscription(val device: PairedDeviceRecord) {
        val key: String get() = device.key
        @Volatile var cancelled = false
        @Volatile var connection: HttpURLConnection? = null
        var future: Future<*>? = null
        fun cancel() { cancelled = true; connection?.disconnect(); future?.cancel(true) }
    }

    private val progressListener = SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
        if (key == TaskProgressWidgetStore.KEY_SNAPSHOT || key == TaskCompletionReadStore.KEY_READ_RECEIPTS || key == null) render()
    }
    /**
     * SharedPreferences runs this listener inside commit() while
     * AndroidCredentialPreferences holds its preferences monitor. Never take
     * TaskProgressWidgetStore.WRITE_LOCK from that callback: a worker holding
     * the store lock reads device preferences and the two threads deadlock.
     * Deferring to the main queue also lets repeated key writes coalesce.
     */
    private val choiceRefresh = TaskProgressChoiceRefresh(
        post = { main.post(it) },
        refresh = {
            application?.let {
                // A device change can make the current session usable or unusable while an
                // Activity stays open. Without one, refresh() must not start a new session.
                if (activities.isNotEmpty()) lifecycleChanged(it) else refresh(it)
            }
        },
    )
    private val choiceListener = SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
        choiceRefresh.onPreferenceChanged(key)
    }

    fun install(app: Application) {
        if (application != null) return
        application = app
        store = TaskProgressWidgetStore(app)
        store.addChangeListener(progressListener)
        app.getSharedPreferences(LocalePreference.PREFERENCES_NAME, Context.MODE_PRIVATE)
            .registerOnSharedPreferenceChangeListener(choiceListener)
        app.getSharedPreferences("dsh_mobile_background_notifications", Context.MODE_PRIVATE)
            .registerOnSharedPreferenceChangeListener(choiceListener)
        app.getSharedPreferences("dsh_mobile_devices_v1", Context.MODE_PRIVATE)
            .registerOnSharedPreferenceChangeListener(choiceListener)
        app.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
            override fun onActivityCreated(activity: Activity, state: Bundle?) {
                if (activity is MainActivity) {
                    main.removeCallbacks(reconcileRecreation)
                    activities += activity
                }
            }
            override fun onActivityStarted(activity: Activity) {
                if (activity is MainActivity) {
                    activities += activity
                    startedActivities += activity
                    lifecycleChanged(app)
                }
            }
            override fun onActivityResumed(activity: Activity) {
                if (activity is MainActivity) { TaskProgressLiveUpdate.update(app); refresh(app) }
            }
            override fun onActivityStopped(activity: Activity) {
                if (activity is MainActivity) {
                    startedActivities -= activity
                    lifecycleChanged(app)
                }
            }
            override fun onActivityDestroyed(activity: Activity) {
                if (activity is MainActivity) {
                    activities -= activity
                    startedActivities -= activity
                    // Recreation briefly has no Activity; it does not end the App session.
                    lifecycleChanged(app, keepSession = activity.isChangingConfigurations)
                    if (activity.isChangingConfigurations && activities.isEmpty()) {
                        // Do not retain a headless session forever if Android never
                        // creates the expected configuration replacement.
                        main.removeCallbacks(reconcileRecreation)
                        main.postDelayed(reconcileRecreation, 5_000L)
                    }
                }
            }
            override fun onActivityPaused(activity: Activity) = Unit
            override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) = Unit
        })
        restoreResidentSession(app)
    }

    /** Called only by the registered service when Android recreates it with a null Intent. */
    fun restoreAfterServiceRestart(app: Context, deviceKey: String): Boolean =
        restoreResidentSession(app, deviceKey)

    /** A widget/service process restart must not turn lost RAM flags into an explicit close. */
    private fun restoreResidentSession(app: Context, serviceRestartDeviceKey: String? = null): Boolean {
        if (sessionRunning) return true
        if (!TaskProgressLiveUpdate.restoreAppSession(app, serviceRestartDeviceKey)) return false
        sessionRunning = true
        manualRefreshPending = false
        pollGeneration++
        main.removeCallbacks(pollTick)
        main.post(pollTick)
        refresh(app)
        return true
    }

    private fun lifecycleChanged(app: Context, keepSession: Boolean = false) {
        appVisible = startedActivities.isNotEmpty()
        // Home stops visibility but leaves the Activity and App session alive.
        // Only the final Activity destruction ends this owner; a headless widget
        // worker cannot start a new session and create an island on its own.
        // A revoked or expired record must not restart the session on Home.
        val selected = BackgroundNotificationService.activeDevice(app)
        val irohSelected = selected?.iroh != null
        val unusable = selected != null && (selected.status == PairedDeviceStatus.REVOKED ||
            selected.status == PairedDeviceStatus.EXPIRED || selected.expiresAt <= System.currentTimeMillis())
        val running = (activities.isNotEmpty() || (keepSession && sessionRunning)) && !unusable && !irohSelected
        if (sessionRunning != running) {
            sessionRunning = running
            manualRefreshPending = false
            pollGeneration++
            main.removeCallbacks(pollTick)
            TaskProgressLiveUpdate.setAppRunning(app, running)
            if (running) main.post(pollTick) else refreshWidgetOnce(app)
        } else if (irohSelected) {
            TaskProgressLiveUpdate.cancelIsland(app)
        }
        refresh(app)
    }

    /** One repaint after the session ends; it must not restart polling or the island. */
    private fun refreshWidgetOnce(app: Context) {
        main.post { runCatching { TaskProgressWidgetUpdater.refreshAll(app) } }
    }

    fun isConnected(): Boolean = connected
    fun isSessionRunning(): Boolean = sessionRunning
    fun isAppVisible(): Boolean = appVisible

    /** A widget tap can use the live session immediately, even while Home is visible. */
    fun requestSnapshotRefresh(): Boolean {
        val app = application ?: return false
        // Recovery already schedules its first bounded fetch; do not queue a duplicate.
        if (!sessionRunning) return restoreResidentSession(app)
        main.post {
            if (!sessionRunning) return@post
            if (pollInFlight) manualRefreshPending = true
            else {
                main.removeCallbacks(pollTick)
                main.post(pollTick)
            }
        }
        return true
    }

    fun refresh(context: Context) {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            main.post { refresh(context.applicationContext) }
            return
        }
        val app = application ?: return
        // Pairing may be selected after MainActivity started; keep its intent computer-scoped.
        if (sessionRunning && activities.isNotEmpty()) TaskProgressLiveUpdate.rememberAppSession(app)
        val device = if (sessionRunning && !BackgroundNotificationService.isHosting()) {
            BackgroundNotificationService.activeDevice(app)?.takeIf {
                it.iroh == null && it.status != PairedDeviceStatus.REVOKED &&
                    it.status != PairedDeviceStatus.EXPIRED && it.expiresAt > System.currentTimeMillis()
            }
        } else null
        if (device == null && current == null) return
        if (device != null && current?.device?.let { sameTransport(it, device) } == true) return
        current?.cancel()
        current = null
        connected = false
        render()
        if (device == null) return
        val subscription = Subscription(device)
        current = subscription
        subscription.future = workers.submit { run(app, device, subscription) }
    }

    private fun sameTransport(a: PairedDeviceRecord, b: PairedDeviceRecord): Boolean =
        a.key == b.key && a.origin == b.origin && a.deviceToken == b.deviceToken &&
            a.deviceId == b.deviceId && java.util.Arrays.equals(a.caCertificate, b.caCertificate)

    private fun valid(subscription: Subscription): Boolean =
        current === subscription && !subscription.cancelled && !Thread.currentThread().isInterrupted

    private fun run(app: Context, device: PairedDeviceRecord, subscription: Subscription) {
        var failures = 0
        var authRetries = 0
        while (valid(subscription)) {
            // One attempt's authority: a teardown during it advances the generation.
            val source = store.capture(device)
            var session: NativeSession? = null
            try {
                val currentSession = taskProgressSessionReuse.session(device, TASK_PROGRESS_STREAM_SESSION_MARGIN_MS)
                session = currentSession
                if (!valid(subscription)) return
                val connection = open(device, currentSession)
                authRetries = 0
                subscription.connection = connection
                if (!valid(subscription)) { connection.disconnect(); return }
                setConnected(subscription, true)
                failures = 0
                connection.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
                    var event = ""
                    val data = StringBuilder()
                    while (valid(subscription)) {
                        val line = readBoundedLine(reader) ?: break
                        when {
                            line.isEmpty() -> {
                                if ((event == "task-progress" || event == "task-progress-snapshot") && data.isNotEmpty()) {
                                    val payload = data.toString()
                                    val replay = isReplaySnapshotEvent(event)
                                    main.post {
                                        if (current !== subscription || subscription.cancelled) return@post
                                        if (!store.isCurrent(source)) { restartStaleSubscription(); return@post }
                                        if (BackgroundNotificationService.activeDevice(app)?.key == device.key) {
                                            store.save(payload, source = source, replay = replay)
                                        }
                                    }
                                }
                                if (event == "task-notify" && data.isNotEmpty()) {
                                    val payload = data.toString()
                                    main.post {
                                        if (current !== subscription || subscription.cancelled) return@post
                                        if (!store.isCurrent(source)) { restartStaleSubscription(); return@post }
                                        runCatching {
                                            val completion = JSONObject(payload)
                                            val id = completion.optString("sessionId").trim()
                                            val turn = completion.optInt("turn", 0).coerceAtLeast(0)
                                            if (id.isNotEmpty() && BackgroundTaskNotification.acceptsCompletion(store.load(), id, turn)) {
                                                store.complete(id, turn, source = source)
                                            }
                                        }
                                    }
                                }
                                if (event == "device-revoked") {
                                    revoke(subscription, device, PairedDeviceStatus.REVOKED)
                                    return
                                }
                                event = ""; data.clear()
                            }
                            line.startsWith("event:") -> event = line.substringAfter(':').trim()
                            line.startsWith("data:") -> {
                                if (data.isNotEmpty()) data.append('\n')
                                if (data.length + line.length > TaskProgressWidgetModel.MAX_PAYLOAD_CHARS) throw IOException("progress too large")
                                data.append(line.substringAfter(':').removePrefix(" "))
                            }
                        }
                    }
                }
            } catch (_: NativeSessionRejectedException) {
                session?.let { taskProgressSessionReuse.invalidate(it) }
                if (authRetries == 0 && valid(subscription)) {
                    authRetries = 1
                    continue
                }
                authRetries = 0
                failures++
            } catch (failure: NativeAuthFailure) {
                if (failure.kind == NativeAuthFailureKind.DEVICE_REVOKED ||
                    failure.kind == NativeAuthFailureKind.DEVICE_EXPIRED ||
                    failure.kind == NativeAuthFailureKind.PAIRING_EXPIRED) {
                    revoke(
                        subscription, device,
                        if (failure.kind == NativeAuthFailureKind.DEVICE_REVOKED) PairedDeviceStatus.REVOKED
                        else PairedDeviceStatus.EXPIRED,
                    )
                    return
                }
                failures++
            } catch (_: Exception) {
                failures++
            } finally {
                subscription.connection?.disconnect()
                subscription.connection = null
                setConnected(subscription, false)
            }
            if (!valid(subscription)) return
            try { Thread.sleep(minOf(15_000L, 1_000L shl failures.coerceAtMost(4))) }
            catch (_: InterruptedException) { return }
        }
    }

    /**
     * Replace a connection whose captured copy generation was cleared.
     *
     * The old callbacks stay bound to their generation: once the subscription is replaced
     * they fail the identity check instead of recapturing the new one.
     */
    private fun restartStaleSubscription() {
        val app = application ?: return
        if (!sessionRunning) return
        val subscription = current ?: return
        current = null
        subscription.cancel()
        connected = false
        render()
        refresh(app)
    }

    private fun setConnected(subscription: Subscription, value: Boolean) {
        main.post {
            if (current !== subscription || subscription.cancelled || (value && !sessionRunning)) return@post
            connected = value
            render()
        }
    }

    private fun revoke(
        subscription: Subscription, device: PairedDeviceRecord, terminalStatus: PairedDeviceStatus,
    ) {
        main.post {
            if (current === subscription) {
                current = null
                subscription.cancel()
                connected = false
                val app = application ?: return@post
                if (TaskProgressLiveUpdate.withdrawAppSession(app, device, terminalStatus)) {
                    sessionRunning = false
                    manualRefreshPending = false
                    pollGeneration++
                    main.removeCallbacks(pollTick)
                    store.clear()
                    refreshWidgetOnce(app)
                }
                render()
            }
        }
    }

    private fun open(device: PairedDeviceRecord, session: NativeSession): HttpURLConnection {
        val connection = LocalTransport.open(device.origin, "/mobile-access/background-events")
        device.caCertificate?.let { connection.sslSocketFactory = PinnedTls.socketFactory(it) }
        connection.requestMethod = "GET"
        connection.connectTimeout = 15_000
        connection.readTimeout = 45_000
        connection.instanceFollowRedirects = false
        connection.setRequestProperty("Accept", "text/event-stream")
        connection.setRequestProperty("Cache-Control", "no-cache")
        connection.setRequestProperty("Origin", device.origin.serialized)
        connection.setRequestProperty("Sec-Fetch-Site", "same-origin")
        connection.setRequestProperty("Cookie", "dsh_ma_session=${session.sessionToken}; __Host-dsh_ma_session=${session.sessionToken}")
        try {
            connection.connect()
            val status = connection.responseCode
            if (status == HttpURLConnection.HTTP_UNAUTHORIZED) throw NativeSessionRejectedException()
            if (status != HttpURLConnection.HTTP_OK ||
                !connection.contentType.orEmpty().substringBefore(';').trim().equals("text/event-stream", true)) {
                throw IOException("progress stream rejected")
            }
            return connection
        } catch (failure: Exception) { connection.disconnect(); throw failure }
    }

    private fun readBoundedLine(reader: BufferedReader): String? {
        val line = StringBuilder()
        while (true) {
            val char = reader.read()
            if (char == -1) return line.toString().takeIf { it.isNotEmpty() }
            if (char == 10) return line.toString().removeSuffix("\r")
            if (line.length >= TaskProgressWidgetModel.MAX_PAYLOAD_CHARS) throw IOException("progress line too large")
            line.append(char.toChar())
        }
    }

    private fun render() {
        main.post {
            if (!sessionRunning) return@post
            if (renderQueued) return@post
            renderQueued = true
            main.post {
                renderQueued = false
                val app = application ?: return@post
                if (!sessionRunning) return@post
                runCatching { TaskProgressLiveUpdate.update(app) }
                runCatching { TaskProgressWidgetUpdater.refreshAll(app) }
            }
        }
    }
}

/** Returns true only for reconnect snapshot SSE frames that carry retained history. */
internal fun isReplaySnapshotEvent(event: String): Boolean = event == "task-progress-snapshot"

/** Defers preference-change work out of the synchronous SharedPreferences callback. */
internal class TaskProgressChoiceRefresh(
    private val post: (Runnable) -> Unit,
    private val refresh: () -> Unit,
) {
    private val pending = AtomicBoolean(false)

    fun onPreferenceChanged(key: String?) {
        if (key != null && key !in CHOICE_KEYS) return
        if (!pending.compareAndSet(false, true)) return
        post(Runnable {
            pending.set(false)
            refresh()
        })
    }

    private companion object {
        val CHOICE_KEYS = setOf("last_device_key", "enabled", "device", "payload")
    }
}
