package io.github.sayach.dshmobile

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import androidx.core.content.ContextCompat
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.core.app.ActivityScenario
import androidx.lifecycle.Lifecycle
import androidx.test.platform.app.InstrumentationRegistry
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.DataInputStream
import java.io.IOException
import java.net.InetAddress
import java.security.KeyStore
import java.security.PrivateKey
import java.security.cert.X509Certificate
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.SSLSocket
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Drives the registered background service through a real pinned HTTPS renewal and SSE stream. */
@RunWith(AndroidJUnit4::class)
class BackgroundLiveProgressTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val manager = context.getSystemService(NotificationManager::class.java)

    @Test
    fun backgroundEventsRefreshHostedIslandWithoutWebView() = withHostedFixture { fixture, store ->
        awaitConnected(fixture)
        awaitSnapshotAndNotification(store, "running", 1, 0, "1 active, 0 unread completed", "▶1   ✓0")

        fixture.pushSnapshot(snapshot("waiting"))
        awaitSnapshotAndNotification(store, "waiting", 0, 1, "1 active, 0 unread completed", "▶1   ?1   ✓0")
        saveWaitingScreenshot()

        fixture.pushSnapshot(snapshot("running", taskCount = 2))
        awaitSnapshotAndNotification(store, "running", 2, 0, "2 active, 0 unread completed", "▶2   ✓0")

        fixture.pushSnapshot(snapshot("idle", taskCount = 2))
        await("idle cache and foreground record") {
            val progress = store.load()
            val record = foregroundRecord()
            progress?.tasks?.none { it.state == WidgetTaskState.RUNNING || it.state == WidgetTaskState.WAITING } == true &&
                record != null && record.notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString() ==
                    "0 active, 0 unread completed" && record.notification.extras.getCharSequence(SHORT_CRITICAL_TEXT).toString() == "▶0   ✓0" &&
                BackgroundNotificationService.isHosting()
        }
        fixture.assertHealthy()
        assertEquals("one native renewal", 1, fixture.renewCount.get())
        assertEquals("the HTTPS fixture serves only the background SSE route", listOf("/mobile-access/background-events"), fixture.eventPaths.toList())
    }

    /**
     * Baseline-APK regression: while authenticated SSE remains open and silent, simulate
     * the polling writer with a validated store save. A hosted service must repaint without
     * another event. This method intentionally calls no new store-listener API.
     */
    @Test
    fun storedSnapshotRefreshesHostedIslandWithoutNewStreamEvent() = withHostedFixture { fixture, store ->
        awaitConnected(fixture)
        awaitSnapshotAndNotification(store, "running", 1, 0, "1 active, 0 unread completed", "▶1   ✓0")
        val eventCount = fixture.progressEventCount.get()
        val heartbeatCount = fixture.heartbeatCount.get()
        fixture.awaitHeartbeatAfter(heartbeatCount)
        assertEquals("the stream is open and silent", eventCount, fixture.progressEventCount.get())

        assertTrue("polling snapshot passes the production model validator", store.save(snapshot("waiting")))
        await("polling snapshot reaches cache") {
            val summary = TaskProgressWidgetModel.summary(store.load())
            summary.waiting == 1 && summary.running == 0
        }
        awaitNotification("1 active, 0 unread completed", "▶1   ?1   ✓0", state = "waiting")
        fixture.awaitHeartbeatAfter(heartbeatCount + 1)
        assertEquals("refresh did not need an SSE progress event", eventCount, fixture.progressEventCount.get())
        fixture.assertHealthy()
    }

    @Test
    fun completionEventSettlesOnlyItsRootAndDelayedSnapshotsCannotReopenIt() = withHostedFixture { fixture, store ->
        awaitConnected(fixture)
        awaitSnapshotAndNotification(store, "running", 1, 0, "1 active, 0 unread completed", "▶1   ✓0")
        val running = requireNotNull(store.load())
        fixture.pushCompletion("background-live-session-1", 1)
        await("completion announcement settles running cache and foreground island") {
            store.load()?.tasks?.singleOrNull()?.state == WidgetTaskState.DONE &&
                hasNotification("0 active, 1 unread completed", "▶0   ✓1")
        }
        val stale = JSONObject(snapshot("running"))
        stale.getJSONArray("tasks").getJSONObject(0).put("startedAt", running.tasks.single().startedAt)
        fixture.pushSnapshot(stale.toString())
        val before = fixture.heartbeatCount.get()
        fixture.awaitHeartbeatAfter(before)
        assertEquals(WidgetTaskState.DONE, store.load()?.tasks?.singleOrNull()?.state)
        assertEquals(0, TaskProgressWidgetModel.summary(store.load()).running)
    }

    @Test
    fun stoppedAppIgnoresServiceProgressAndKeepsOnlyPlainMandatoryForegroundRecord() = withHostedFixture { fixture, store ->
        awaitConnected(fixture)
        awaitSnapshotAndNotification(store, "running", 1, 0, "1 active, 0 unread completed", "▶1   ✓0")
        val before = requireNotNull(store.load())
        instrumentation.runOnMainSync { TaskProgressLiveUpdate.setAppRunning(context, false) }
        await("stopped App leaves only the plain mandatory service record") {
            val notification = foregroundRecord()?.notification
            notification != null && notification.flags and Notification.FLAG_FOREGROUND_SERVICE != 0 &&
                !notification.extras.getBoolean("android.requestPromotedOngoing") &&
                notification.extras.getCharSequence(SHORT_CRITICAL_TEXT) == null &&
                manager.activeNotifications.none { it.id == 7101 && it.tag == null }
        }
        val heartbeats = fixture.heartbeatCount.get()
        fixture.pushSnapshot(snapshot("waiting", taskCount = 2))
        fixture.awaitHeartbeatAfter(heartbeats + 1)
        val after = requireNotNull(store.load())
        assertEquals("background service progress cannot refresh the passive widget cache", before.generatedAt, after.generatedAt)
        assertEquals(1, TaskProgressWidgetModel.summary(after).running)
        assertEquals(0, TaskProgressWidgetModel.summary(after).waiting)
        assertTrue("completion reminders retain their independently opted-in stream", BackgroundNotificationService.isHosting())
        fixture.pushCompletion("background-live-session-1", 1)
        val completionTag = BackgroundTaskNotification.tag("background-live-session-1", 1)
        await("Home still receives the independently opted-in completion reminder") {
            manager.activeNotifications.any { it.tag == completionTag &&
                it.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString() == "Task finished" }
        }
        assertFalse(manager.activeNotifications.any { it.id == 7101 && it.tag == null })
    }

    @Test
    fun delayedSuccessDoesNotOverwriteAFailedBackgroundNotification() = withHostedFixture { fixture, store ->
        awaitConnected(fixture)
        fixture.pushSnapshot(snapshot("failed"))
        val tag = BackgroundTaskNotification.tag("background-live-session-1", 1)
        fun title() = manager.activeNotifications.singleOrNull { it.tag == tag }
            ?.notification?.extras?.getCharSequence(Notification.EXTRA_TITLE)?.toString()
        await("failed notification from task-progress") { title() == "Task failed" }
        fixture.pushCompletion("background-live-session-1", 1)
        fixture.awaitHeartbeatAfter(fixture.heartbeatCount.get())
        assertEquals(WidgetTaskState.FAILED, store.load()?.tasks?.singleOrNull()?.state)
        assertEquals("Task failed", title())
    }

    @Test
    fun appSessionKeepsIslandAndAutomaticUpdatesAtHomeUntilActualExit() {
        assumeTrue("use the isolated debug package", context.packageName.endsWith(".debug"))
        assumeTrue("no service owns the session fixture", !BackgroundNotificationService.isHosting())
        if (Build.VERSION.SDK_INT >= 33) {
            instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        }
        val names = listOf(BACKGROUND_PREFERENCES, TASK_PROGRESS_PREFERENCES, ISLAND_PREFERENCES,
            "dsh_mobile_devices_v1", LocalePreference.PREFERENCES_NAME)
        val backup = names.associateWith { context.getSharedPreferences(it, Context.MODE_PRIVATE).all.toMap() }
        var scenario: ActivityScenario<MainActivity>? = null
        var fixture: NativeSseFixture? = null
        var primaryFailure: Throwable? = null
        try {
            names.forEach { assertTrue(context.getSharedPreferences(it, Context.MODE_PRIVATE).edit().clear().commit()) }
            assertTrue(context.getSharedPreferences(LocalePreference.PREFERENCES_NAME, Context.MODE_PRIVATE).edit()
                .putString(LocalePreference.KEY, LocalePreference.ENGLISH).commit())
            // Mark the empty paired store migrated so launch cannot import legacy real pairings.
            assertTrue(PairedDeviceStore(context).migrateLegacy(emptyList()).isEmpty())
            scenario = ActivityScenario.launch(MainActivity::class.java)
            await("Activity creation immediately publishes the idle island") {
                standaloneHasCounts(0, 0)
            }
            fixture = NativeSseFixture(instrumentation.context, polling = true, heartbeat = true)
            val peer = fixture.deviceRecord()
            PairedDeviceStore(context).upsert(peer)
            assertTrue(context.getSharedPreferences(LocalePreference.PREFERENCES_NAME, Context.MODE_PRIVATE).edit()
                .putString("last_device_key", peer.key).commit())
            val live = requireNotNull(fixture)
            await("app-session native renewal and authenticated SSE") {
                live.assertHealthy()
                live.eventConnected.count == 0L && TaskProgressForegroundSync.isConnected()
            }
            val store = TaskProgressWidgetStore(context)
            live.pushSnapshot(snapshot("running"))
            await("foreground app stream updates both counts") {
                TaskProgressWidgetModel.summary(store.load()).running == 1 && standaloneHasCounts(1, 0)
            }
            val connectionsBeforeRecreation = live.eventConnectionCount.get()
            requireNotNull(scenario).recreate()
            await("Activity recreation retains the current running session and island") {
                TaskProgressForegroundSync.isSessionRunning() && standaloneHasCounts(1, 0)
            }
            live.awaitHeartbeatAfter(live.heartbeatCount.get())
            assertEquals("configuration recreation does not replace the live stream",
                connectionsBeforeRecreation, live.eventConnectionCount.get())
            instrumentation.uiAutomation.executeShellCommand("input keyevent KEYCODE_HOME").use { descriptor ->
                ParcelFileDescriptor.AutoCloseInputStream(descriptor).use { it.readBytes() }
            }
            await("MainActivity is stopped at Home") { requireNotNull(scenario).state == Lifecycle.State.CREATED }
            await("Home retains the running session, native SSE and resident island") {
                !TaskProgressForegroundSync.isAppVisible() && TaskProgressForegroundSync.isSessionRunning() &&
                    TaskProgressLiveUpdate.isAppRunning() && TaskProgressForegroundSync.isConnected() &&
                    standaloneHasCounts(1, 0)
            }
            live.pushSnapshot(snapshot("waiting", taskCount = 2))
            await("background task changes update the retained island without manual refresh") {
                live.assertHealthy()
                TaskProgressWidgetModel.summary(store.load()).waiting == 2 && standaloneHasCounts(2, 0, waiting = 2)
            }
            val manualPollCount = live.snapshotRequestCount.get()
            context.sendBroadcast(Intent(context, TaskProgressWidgetProvider::class.java)
                .setAction(TaskProgressWidgetProviderBase.ACTION_REFRESH))
            await("widget refresh does not withdraw the background island") {
                live.snapshotRequestCount.get() > manualPollCount && standaloneHasCounts(2, 0, waiting = 2)
            }
            val pollCount = live.snapshotRequestCount.get()
            val fallbackStarted = SystemClock.elapsedRealtime()
            live.setSnapshotForPolling(snapshot("completed", taskCount = 2))
            // Keep SSE silent: a real 60s timer, not a test-injected fast clock, must fetch this.
            await("60-second background-session fallback fetches settled counts without a stream event", timeoutMs = 70_000L) {
                live.snapshotRequestCount.get() > pollCount &&
                TaskProgressWidgetModel.summary(store.load()).completed == 2 && standaloneHasCounts(0, 2)
            }
            android.util.Log.i("DshMobileCadence", "background silent-stream fallback observed after ${SystemClock.elapsedRealtime() - fallbackStarted}ms")
            requireNotNull(scenario).close()
            scenario = null
            await("actually closing the final Activity ends the stream and island") {
                !TaskProgressForegroundSync.isSessionRunning() && !TaskProgressLiveUpdate.isAppRunning() &&
                    !TaskProgressForegroundSync.isConnected() &&
                    manager.activeNotifications.none { it.id == 7101 && it.tag == null }
            }
            TaskProgressWorker.refresh(context)
            instrumentation.runOnMainSync { }
            instrumentation.waitForIdleSync()
            assertFalse("a widget refresh cannot create an island after actual App exit",
                manager.activeNotifications.any { it.id == 7101 && it.tag == null })
            assertFalse("no background-reminder opt-in is manufactured", BackgroundNotificationService.isEnabled(context))
            assertFalse("app-session delivery does not start the foreground service", BackgroundNotificationService.isHosting())
            assertFalse(manager.activeNotifications.any { it.id == FOREGROUND_ID && it.tag == null })
            assertTrue(live.eventPaths.isNotEmpty())
            assertTrue(live.eventPaths.all { it == "/mobile-access/background-events" })
            live.assertHealthy()
        } catch (failure: Throwable) {
            primaryFailure = failure
            throw failure
        } finally {
            val errors = mutableListOf<Throwable>()
            fun cleanup(action: () -> Unit) { runCatching(action).onFailure { errors += it } }
            // Destroying the real Activity owns stream cancellation; close TLS before restoring bindings.
            cleanup { scenario?.close() }
            cleanup { instrumentation.runOnMainSync {
                val monitor = androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry.getInstance()
                listOf(
                    androidx.test.runner.lifecycle.Stage.RESUMED, androidx.test.runner.lifecycle.Stage.PAUSED,
                    androidx.test.runner.lifecycle.Stage.STARTED, androidx.test.runner.lifecycle.Stage.STOPPED,
                    androidx.test.runner.lifecycle.Stage.CREATED,
                ).flatMap { monitor.getActivitiesInStage(it) }.distinct()
                    .filterIsInstance<MainActivity>().forEach { it.finish() }
            } }
            cleanup {
                instrumentation.runOnMainSync {
                    TaskProgressLiveUpdate.setAppRunning(context, false)
                    TaskProgressForegroundSync.refresh(context)
                    TaskProgressLiveUpdate.cancelAll(context)
                }
                await("app-session stream cancellation") { !TaskProgressForegroundSync.isConnected() }
            }
            cleanup { fixture?.close() }
            backup.forEach { (name, values) -> cleanup {
                val editor = context.getSharedPreferences(name, Context.MODE_PRIVATE).edit().clear()
                values.forEach { (key, value) -> when (value) {
                    is String -> editor.putString(key, value)
                    is Long -> editor.putLong(key, value)
                    is Int -> editor.putInt(key, value)
                    is Boolean -> editor.putBoolean(key, value)
                    is Float -> editor.putFloat(key, value)
                    is Set<*> -> editor.putStringSet(key, value.filterIsInstance<String>().toSet())
                } }
                assertTrue(editor.commit())
            } }
            if (errors.isNotEmpty()) {
                val primary = primaryFailure ?: errors.first()
                errors.filter { it !== primary }.forEach(primary::addSuppressed)
                if (primaryFailure == null) throw primary
            }
        }
    }

    private fun standaloneHasCounts(active: Int, completed: Int, waiting: Int = 0): Boolean {
        val notification = manager.activeNotifications.singleOrNull { it.id == 7101 && it.tag == null }?.notification ?: return false
        val resources = LocalePreference.resources(context)
        val counts = resources.getString(R.string.live_update_counts, active, completed)
        val critical = "▶$active" + (if (waiting > 0) "   ?$waiting" else "") + "   ✓$completed"
        return notification.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()?.startsWith(counts) == true &&
            (Build.VERSION.SDK_INT < 36 || notification.extras.getCharSequence(SHORT_CRITICAL_TEXT)?.toString() == critical)
    }

    private fun withHostedFixture(body: (NativeSseFixture, TaskProgressWidgetStore) -> Unit) {
        assumeTrue("system policy is covered on the API 37 Google AVD", Build.VERSION.SDK_INT == 37 && Build.FINGERPRINT.startsWith("google/sdk_gphone"))
        assumeTrue("use the isolated debug package", context.packageName.endsWith(".debug"))
        assumeTrue("a prior test already hosts the registered service", !BackgroundNotificationService.isHosting())
        assumeTrue("clean stale foreground record before this fixture", manager.activeNotifications.none { it.id == FOREGROUND_ID })
        instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        assumeTrue("enable Android Live Updates on the isolated AVD", manager.canPostPromotedNotifications())

        val preferenceNames = listOf(
            BACKGROUND_PREFERENCES, TASK_PROGRESS_PREFERENCES, ISLAND_PREFERENCES,
            "dsh_mobile_devices_v1", LocalePreference.PREFERENCES_NAME,
        )
        val backup = preferenceNames.associateWith { context.getSharedPreferences(it, Context.MODE_PRIVATE).all.toMap() }
        val service = Intent(context, BackgroundNotificationService::class.java)
        var fixture: NativeSseFixture? = null
        var started = false
        var adoptedShellPermission = false
        var primaryFailure: Throwable? = null
        try {
            preferenceNames.filter { it != "dsh_mobile_devices_v1" }.forEach { name ->
                assertTrue("clear isolated fixture preference " + name,
                    context.getSharedPreferences(name, Context.MODE_PRIVATE).edit().clear().commit())
            }
            instrumentation.runOnMainSync { TaskProgressLiveUpdate.setAppRunning(context, false) }
            context.getSharedPreferences(LocalePreference.PREFERENCES_NAME, Context.MODE_PRIVATE)
                .edit().putString(LocalePreference.KEY, LocalePreference.ENGLISH).commit()

            // Test assets belong to the instrumentation APK, not targetContext.
            fixture = NativeSseFixture(instrumentation.context, heartbeat = true)
            val peer = fixture.deviceRecord()
            val devices = PairedDeviceStore(context)
            assumeTrue("disposable TLS identity is not already paired", devices.load().none { it.key == peer.key })
            devices.upsert(peer)
            val store = TaskProgressWidgetStore(context)
            assertTrue(context.getSharedPreferences(BACKGROUND_PREFERENCES, Context.MODE_PRIVATE).edit()
                .putBoolean("enabled", true).putString("device", peer.key).commit())
            instrumentation.runOnMainSync { TaskProgressLiveUpdate.setAppRunning(context, true) }
            assertTrue("seed a validated running snapshot", store.save(snapshot("running"), deviceKey = peer.key))
            assertNotNull("seed binds to the selected fixture computer", store.load())

            // Exercise the service stream while the visible-App flag is explicitly controlled.
            // Real Activity visibility and Home teardown are covered by the separate session test.
            instrumentation.uiAutomation.adoptShellPermissionIdentity("android.permission.START_FOREGROUND_SERVICES_FROM_BACKGROUND")
            adoptedShellPermission = true
            started = true
            ContextCompat.startForegroundService(context, service)
            body(requireNotNull(fixture), store)
        } catch (failure: Throwable) {
            primaryFailure = failure
            throw failure
        } finally {
            val cleanupErrors = mutableListOf<Throwable>()
            fun cleanup(action: () -> Unit) { runCatching(action).onFailure { cleanupErrors += it } }
            cleanup { instrumentation.runOnMainSync { TaskProgressLiveUpdate.setAppRunning(context, false) } }
            cleanup {
                if (started) {
                    context.stopService(service)
                    await("service stop") { !BackgroundNotificationService.isHosting() }
                    await("foreground record removal") { manager.activeNotifications.none { it.id == FOREGROUND_ID } }
                    TaskProgressLiveUpdate.cancelAll(context)
                }
            }
            if (adoptedShellPermission) cleanup { instrumentation.uiAutomation.dropShellPermissionIdentity() }
            if (!BackgroundNotificationService.isHosting()) {
                backup.forEach { (name, values) -> cleanup {
                    val editor = context.getSharedPreferences(name, Context.MODE_PRIVATE).edit().clear()
                    values.forEach { (key, value) ->
                        when (value) {
                            is String -> editor.putString(key, value)
                            is Long -> editor.putLong(key, value)
                            is Int -> editor.putInt(key, value)
                            is Boolean -> editor.putBoolean(key, value)
                            is Float -> editor.putFloat(key, value)
                            is Set<*> -> editor.putStringSet(key, value.filterIsInstance<String>().toSet())
                        }
                    }
                    assertTrue("restore fixture preference " + name, editor.commit())
                } }
            } else {
                cleanupErrors += AssertionError("service remains hosted; paired fixture preferences retained")
            }
            cleanup { fixture?.close() }
            if (cleanupErrors.isNotEmpty()) {
                val primary = primaryFailure ?: cleanupErrors.first()
                cleanupErrors.filter { it !== primary }.forEach(primary::addSuppressed)
                if (primaryFailure == null) throw primary
            }
        }
    }

    private fun awaitConnected(fixture: NativeSseFixture) {
        await("native renewal and background-events SSE") {
            fixture.assertHealthy()
            fixture.eventConnected.count == 0L &&
                context.getSharedPreferences(BACKGROUND_PREFERENCES, Context.MODE_PRIVATE).getBoolean("connected", false) &&
                BackgroundNotificationService.isHosting()
        }
        assertEquals("native renewal count", 1, fixture.renewCount.get())
        assertEquals("fixture receives only the SSE endpoint", listOf("/mobile-access/background-events"), fixture.eventPaths.toList())
    }

    private fun awaitSnapshotAndNotification(
        store: TaskProgressWidgetStore,
        state: String,
        running: Int,
        waiting: Int,
        text: String,
        critical: String,
    ) {
        await(state + " cache and foreground notification") {
            val summary = TaskProgressWidgetModel.summary(store.load())
            summary.running == running && summary.waiting == waiting && hasNotification(text, critical) &&
                notificationShowsState(state)
        }
        assertTrue("registered service remains hosted", BackgroundNotificationService.isHosting())
    }

    private fun awaitNotification(text: String, critical: String, state: String) {
        await("foreground notification update " + state) { hasNotification(text, critical) && notificationShowsState(state) }
    }

    private fun notificationShowsState(state: String): Boolean {
        // The ongoing record draws one line per task: state glyph, two spaces, task name.
        val glyph = when (state) {
            "waiting" -> "?"
            "running" -> "▶"
            "completed" -> "✓"
            "failed" -> "✕"
            "cancelled" -> "–"
            else -> "·"
        }
        val line = glyph + "  Native background task"
        return foregroundRecord()?.notification?.extras?.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()?.contains(line) == true
    }

    private fun foregroundRecord() = manager.activeNotifications.firstOrNull { it.id == FOREGROUND_ID && it.tag == null }

    private fun hasNotification(text: String, critical: String): Boolean {
        val notification = foregroundRecord()?.notification ?: return false
        return notification.flags and Notification.FLAG_FOREGROUND_SERVICE != 0 &&
            notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString() == text &&
            notification.extras.getCharSequence(SHORT_CRITICAL_TEXT).toString() == critical
    }

    private fun saveWaitingScreenshot() {
        await("system promotion for the live waiting record") {
            foregroundRecord()?.notification?.flags?.and(0x00040000) != 0 &&
                hasNotification("1 active, 0 unread completed", "▶1   ?1   ✓0") && notificationShowsState("waiting")
        }
        // The notification manager acknowledges before SystemUI draws its animation.
        SystemClock.sleep(1_000)
        val bitmap = instrumentation.uiAutomation.takeScreenshot() ?: return
        try {
            val output = java.io.File(context.getExternalFilesDir(null), "live-progress-waiting.png")
            output.outputStream().use { assertTrue(bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it)) }
        } finally {
            bitmap.recycle()
        }
    }

    private fun await(reason: String, timeoutMs: Long = TIMEOUT_MS, condition: () -> Boolean) =
        await(reason, timeoutMs, 40, onTimeout = {
            val records = manager.activeNotifications.joinToString {
                "id=" + it.id + " text=" + it.notification.extras.getCharSequence(Notification.EXTRA_TEXT) +
                    " critical=" + it.notification.extras.getCharSequence(SHORT_CRITICAL_TEXT)
            }
            fail("Timed out waiting for " + reason + "; hosting=" + BackgroundNotificationService.isHosting() + " records=" + records)
        }, condition = condition)

    private companion object {
        const val FOREGROUND_ID = 7100
        const val SHORT_CRITICAL_TEXT = "android.shortCriticalText"
        const val BACKGROUND_PREFERENCES = "dsh_mobile_background_notifications"
        const val TASK_PROGRESS_PREFERENCES = "dsh_mobile_task_progress_widget"
        const val ISLAND_PREFERENCES = "dsh_mobile_island"
        const val KEYSTORE_ASSET = "background-live-test-server.p12"
        const val KEY_ALIAS = "background-live-test-server"
        const val KEYSTORE_PASSWORD = "dsh-mobile-test-only"
        const val TIMEOUT_MS = 30_000L
        private val TASK_STARTED_AT = System.currentTimeMillis()
        private val SNAPSHOT_CLOCK = AtomicLong(TASK_STARTED_AT)

        fun snapshot(state: String, taskCount: Int = 1): String {
            val now = SNAPSHOT_CLOCK.updateAndGet { maxOf(it + 1, System.currentTimeMillis()) }
            val tasks = JSONArray()
            repeat(taskCount) { index ->
                tasks.put(JSONObject().put("sessionId", "background-live-session-" + (index + 1))
                    .put("parentSessionId", JSONObject.NULL).put("title", "Native background task").put("state", state)
                    .put("turn", 1).put("step", 1).put("startedAt", TASK_STARTED_AT).put("updatedAt", now))
            }
            return JSONObject().put("version", 1).put("generatedAt", now).put("tasks", tasks).toString()
        }
    }
}
