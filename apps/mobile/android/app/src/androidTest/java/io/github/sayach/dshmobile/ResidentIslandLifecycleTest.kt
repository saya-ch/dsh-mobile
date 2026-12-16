package io.github.sayach.dshmobile

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.DataInputStream
import java.io.IOException
import java.net.InetAddress
import java.security.KeyStore
import java.security.cert.X509Certificate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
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

/** Retains the real OS notification while resetting only process-owned session state. */
@RunWith(AndroidJUnit4::class)
class ResidentIslandLifecycleTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val names = listOf("dsh_mobile_island", "dsh_mobile_task_progress_widget",
        "dsh_mobile_background_notifications", "dsh_mobile_devices_v1", LocalePreference.PREFERENCES_NAME)

    @Test fun coldWidgetRefreshRetainsBothTasksAndRestartsNativeProgress() = withFixture { fixture ->
        val store = TaskProgressWidgetStore(context)
        assertTrue(store.save(snapshot(1), deviceKey = fixture.peer.key))
        // This is the residency the user established before Android reclaimed the process.
        onMain { TaskProgressLiveUpdate.setAppRunning(context, true) }
        await("initial OS island") { hasCounts(1, 0) }
        resetMemoryOnly()
        assertFalse(TaskProgressLiveUpdate.isAppRunning())
        assertFalse(TaskProgressForegroundSync.isSessionRunning())
        assertNotNull("Android retains notification 7101 across ordinary process loss", island())

        fixture.latest = snapshot(2)
        onMain {
            TaskProgressWidgetProvider().onReceive(context, Intent(context, TaskProgressWidgetProvider::class.java)
                .setAction(TaskProgressWidgetProviderBase.ACTION_REFRESH))
        }
        await("actual widget action polls and repaints both root tasks") {
            fixture.assertHealthy()
            fixture.polls.get() > 0 && TaskProgressForegroundSync.isSessionRunning() &&
                TaskProgressLiveUpdate.isAppRunning() &&
                TaskProgressWidgetModel.summary(store.load()).running == 2 && hasCounts(2, 0)
        }
        await("cold headless session reopens native SSE") {
            fixture.streams.get() > 0 && TaskProgressForegroundSync.isConnected()
        }
        val pollCount = fixture.polls.get()
        fixture.push(snapshot(2, completeFirst = true))
        await("SSE updates one completion while the other task keeps running") {
            val summary = TaskCompletionReadStore(context).summary(store.load())
            summary.running == 1 && summary.completed == 1 && hasCounts(1, 1)
        }
        assertEquals("completion needs no additional widget tap or fallback poll", pollCount, fixture.polls.get())

        // The same lifecycle callback used by the final MainActivity destruction remains terminal.
        finishSession()
        await("explicit Finish withdraws the resident island") { island() == null }
        assertNull(context.getSharedPreferences("dsh_mobile_island", Context.MODE_PRIVATE)
            .getString("resident_session_device", null))
        assertFalse("headless widget cannot reopen an explicitly finished session",
            TaskProgressForegroundSync.requestSnapshotRefresh())
    }

    @Test fun stickyServiceRestartRestoresWithoutOsRecordAndExplicitFinishBlocksRestore() = withFixture { fixture ->
        assumeTrue("hosted island decoration requires API 36", Build.VERSION.SDK_INT >= 36)
        val store = TaskProgressWidgetStore(context)
        fixture.latest = snapshot(2, completeFirst = true)
        assertTrue(store.save(fixture.latest, deviceKey = fixture.peer.key))
        onMain { TaskProgressLiveUpdate.setAppRunning(context, true) }
        instrumentation.uiAutomation.adoptShellPermissionIdentity(
            "android.permission.START_FOREGROUND_SERVICES_FROM_BACKGROUND")
        try {
            onMain { assertTrue(BackgroundNotificationService.enable(context, fixture.peer.key)) }
            await("real service hosts both cached task counts") {
                fixture.assertHealthy()
                BackgroundNotificationService.isHosting() && hostedHasCounts(1, 1) && island() == null
            }
            val service = BackgroundNotificationService::class.java.getDeclaredField("activeService")
                .apply { isAccessible = true }.get(null) as BackgroundNotificationService
            val cached = requireNotNull(store.load())
            assertEquals(setOf("resident-root-0", "resident-root-1"), cached.tasks.map { it.sessionId }.toSet())
            assertEquals(1, TaskCompletionReadStore(context).summary(cached).running)
            assertEquals(1, TaskCompletionReadStore(context).summary(cached).completed)

            // Controlled restart seam: lost RAM and missing hosted record, not actual OS death.
            resetMemoryOnly()
            onMain {
                // Ordinary cancel cannot remove an active foreground-service notification.
                service.stopForeground(Service.STOP_FOREGROUND_REMOVE)
                manager.cancel(7100)
            }
            await("hosted OS record removed before sticky callback") { hosted() == null && island() == null }
            assertFalse(TaskProgressLiveUpdate.isAppRunning())
            assertFalse(TaskProgressForegroundSync.isSessionRunning())
            onMain { assertEquals(Service.START_STICKY, service.onStartCommand(null, 0, 2)) }
            await("null-intent service restart restores cached island and native progress") {
                fixture.assertHealthy()
                TaskProgressLiveUpdate.isAppRunning() && TaskProgressForegroundSync.isSessionRunning() &&
                    BackgroundNotificationService.isHosting() && hostedHasCounts(1, 1) && island() == null
            }
            assertEquals("restart preserves both cached root tasks", cached, store.load())

            finishSession()
            await("explicit finish leaves only the quiet opted-in service") {
                !TaskProgressLiveUpdate.isAppRunning() && !TaskProgressForegroundSync.isSessionRunning() &&
                    hosted() != null && island() == null &&
                    hosted()?.notification?.extras?.getCharSequence("android.shortCriticalText") == null
            }
            resetMemoryOnly()
            onMain {
                service.stopForeground(Service.STOP_FOREGROUND_REMOVE)
                manager.cancel(7100)
            }
            await("quiet OS record removed before negative sticky callback") { hosted() == null }
            onMain { assertEquals(Service.START_STICKY, service.onStartCommand(null, 0, 3)) }
            await("sticky callback keeps explicitly finished session closed") { hosted() != null }
            assertFalse("explicit finish cannot become a resident session", TaskProgressLiveUpdate.isAppRunning())
            assertFalse(TaskProgressForegroundSync.isSessionRunning())
            assertNull(hosted()?.notification?.extras?.getCharSequence("android.shortCriticalText"))
            assertNull(island())
            assertEquals("closing residency does not discard cached tasks", cached, store.load())
        } finally {
            instrumentation.uiAutomation.dropShellPermissionIdentity()
        }
    }

    @Test fun terminalDeviceRevocationWithdrawsResidentOwnerAndBlocksColdRestore() = withFixture { fixture ->
        val store = TaskProgressWidgetStore(context)
        assertTrue(store.save(snapshot(2), deviceKey = fixture.peer.key))
        onMain { TaskProgressLiveUpdate.setAppRunning(context, true) }
        await("initial resident") { island() != null }
        onMain {
            TaskProgressWidgetProvider().onReceive(context, Intent(context, TaskProgressWidgetProvider::class.java)
                .setAction(TaskProgressWidgetProviderBase.ACTION_REFRESH))
        }
        await("restored native stream") { fixture.streams.get() > 0 && TaskProgressForegroundSync.isConnected() }

        fixture.pushDeviceRevoked()
        await("terminal revocation withdraws the live owner") {
            !TaskProgressLiveUpdate.isAppRunning() && !TaskProgressForegroundSync.isSessionRunning() && island() == null
        }
        assertEquals(PairedDeviceStatus.REVOKED,
            PairedDeviceStore(context).load().single { it.key == fixture.peer.key }.status)
        assertNull(context.getSharedPreferences("dsh_mobile_island", Context.MODE_PRIVATE)
            .getString("resident_session_device", null))

        resetMemoryOnly()
        assertFalse("known revoked pairing cannot revive after another process loss",
            TaskProgressLiveUpdate.restoreAppSession(context))
        assertFalse(TaskProgressLiveUpdate.isAppRunning())
        assertFalse(TaskProgressForegroundSync.isSessionRunning())
        assertNull(island())
    }

    @Test fun disabledOrDismissedResidentCannotBeRestoredFromStaleOsRecord() = withFixture { fixture ->
        val store = TaskProgressWidgetStore(context)
        assertTrue(store.save(snapshot(2), deviceKey = fixture.peer.key))
        onMain { TaskProgressLiveUpdate.setAppRunning(context, true) }
        await("initial resident") { island() != null }
        val oldRecord = requireNotNull(island()).notification
        onMain { TaskProgressLiveUpdate.setEnabled(context, false) }
        resetMemoryOnly()
        manager.notify(7101, oldRecord)
        assertFalse("disabled island survives neither cold restore nor stale OS record",
            TaskProgressLiveUpdate.restoreAppSession(context))

        onMain { TaskProgressLiveUpdate.setEnabled(context, true); TaskProgressLiveUpdate.setAppRunning(context, true) }
        await("reenabled resident") { island() != null }
        val prefs = context.getSharedPreferences("dsh_mobile_island", Context.MODE_PRIVATE)
        val token = requireNotNull(prefs.getString("posted_token", null))
        val content = requireNotNull(prefs.getString("posted_content", null))
        val dismissedRecord = requireNotNull(island()).notification
        onMain { TaskProgressLiveUpdate.onDismissed(context, token, content) }
        resetMemoryOnly()
        manager.notify(7101, dismissedRecord)
        assertFalse("a current manual-dismiss receipt wins over a stale OS record",
            TaskProgressLiveUpdate.restoreAppSession(context))
        assertEquals(0, fixture.polls.get())
        assertEquals(0, fixture.streams.get())
    }

    private fun withFixture(body: (NativeFixture) -> Unit) {
        assumeTrue("isolated lifecycle fixture requires no active foreground-service owner",
            !BackgroundNotificationService.isHosting())
        assumeTrue("isolated lifecycle fixture requires no existing MainActivity session",
            !TaskProgressForegroundSync.isSessionRunning())
        val backup = names.associateWith { context.getSharedPreferences(it, Context.MODE_PRIVATE).all.toMap() }
        if (Build.VERSION.SDK_INT >= 33) instrumentation.uiAutomation.grantRuntimePermission(
            context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        val fixture = NativeFixture(instrumentation.context)
        var primary: Throwable? = null
        try {
            names.filter { it != "dsh_mobile_devices_v1" }.forEach {
                check(context.getSharedPreferences(it, Context.MODE_PRIVATE).edit().clear().commit())
            }
            PairedDeviceStore(context).upsert(fixture.peer)
            context.getSharedPreferences(LocalePreference.PREFERENCES_NAME, Context.MODE_PRIVATE).edit()
                .putString("last_device_key", fixture.peer.key).putString(LocalePreference.KEY, LocalePreference.ENGLISH).commit()
            TaskProgressLiveUpdate.ensureChannel(context, manager)
            // Warm off-main so eligibility redraw cannot race the deliberate fresh-memory window.
            XiaomiFocusNotification.supports(context)
            body(fixture)
        } catch (failure: Throwable) {
            primary = failure
            throw failure
        } finally {
            val errors = mutableListOf<Throwable>()
            fun cleanup(action: () -> Unit) { runCatching(action).onFailure { errors += it } }
            val ownedService = BackgroundNotificationService::class.java.getDeclaredField("activeService")
                .apply { isAccessible = true }.get(null) as? BackgroundNotificationService
            cleanup { finishSession() }
            cleanup {
                onMain { BackgroundNotificationService.disable(context) }
                await("owned service stops before restoring pairings") { !BackgroundNotificationService.isHosting() }
                await("owned foreground record removed") { hosted() == null }
            }
            cleanup { fixture.close() }
            cleanup { ownedService?.let { service ->
                listOf("worker", "progressRenderer").forEach { name ->
                    val executor = field(service, name).get(service) as ExecutorService
                    check(executor.awaitTermination(2, TimeUnit.SECONDS)) { "owned service $name did not drain" }
                }
            } }
            if (!BackgroundNotificationService.isHosting()) backup.forEach { (name, values) -> cleanup {
                val editor = context.getSharedPreferences(name, Context.MODE_PRIVATE).edit().clear()
                values.forEach { (key, value) -> when (value) {
                    is String -> editor.putString(key, value)
                    is Long -> editor.putLong(key, value)
                    is Int -> editor.putInt(key, value)
                    is Boolean -> editor.putBoolean(key, value)
                    is Float -> editor.putFloat(key, value)
                    is Set<*> -> editor.putStringSet(key, value.filterIsInstance<String>().toSet())
                } }
                check(editor.commit())
            } }
            if (errors.isNotEmpty()) {
                val failure = primary ?: errors.first()
                errors.filter { it !== failure }.forEach(failure::addSuppressed)
                if (primary == null) throw failure
            }
        }
    }

    private fun resetMemoryOnly() = onMain {
        field(TaskProgressForegroundSync, "sessionRunning").setBoolean(null, false)
        field(TaskProgressForegroundSync, "appVisible").setBoolean(null, false)
        field(TaskProgressLiveUpdate, "appRunning").setBoolean(null, false)
        val handler = field(TaskProgressForegroundSync, "main").get(null) as Handler
        handler.removeCallbacks(field(TaskProgressForegroundSync, "pollTick").get(null) as Runnable)
    }

    private fun finishSession() = onMain {
        // Production final-Activity callback, with the fixture's empty Activity sets.
        TaskProgressForegroundSync::class.java.getDeclaredMethod("lifecycleChanged", Context::class.java,
            Boolean::class.javaPrimitiveType).apply { isAccessible = true }
            .invoke(TaskProgressForegroundSync, context, false)
        TaskProgressLiveUpdate.setAppRunning(context, false)
        TaskProgressForegroundSync.refresh(context)
    }

    private fun field(owner: Any, name: String) = owner.javaClass.getDeclaredField(name).apply { isAccessible = true }
    private fun onMain(action: () -> Unit) = instrumentation.runOnMainSync { action() }
    private fun island() = manager.activeNotifications.firstOrNull { it.id == 7101 && it.tag == null }
    private fun hosted() = manager.activeNotifications.firstOrNull { it.id == 7100 && it.tag == null }
    private fun hostedHasCounts(active: Int, completed: Int): Boolean {
        val notification = hosted()?.notification ?: return false
        val critical = LocalePreference.resources(context).getString(
            R.string.live_update_chip_counts, active.toString(), completed.toString())
        return notification.flags and Notification.FLAG_FOREGROUND_SERVICE != 0 &&
            notification.flags and Notification.FLAG_ONGOING_EVENT != 0 &&
            notification.extras.getCharSequence("android.shortCriticalText")?.toString() == critical
    }
    private fun hasCounts(active: Int, completed: Int): Boolean {
        val extras = island()?.notification?.extras ?: return false
        val resources = LocalePreference.resources(context)
        val counts = resources.getString(R.string.live_update_counts, active, completed)
        val detail = if (TaskProgressForegroundSync.isConnected()) counts
            else "$counts · " + resources.getString(R.string.widget_task_status_disconnected)
        val critical = resources.getString(R.string.live_update_chip_counts, active.toString(), completed.toString())
        return extras.getCharSequence(Notification.EXTRA_TEXT)?.toString() == detail &&
            (Build.VERSION.SDK_INT < 36 || extras.getCharSequence("android.shortCriticalText")?.toString() == critical)
    }

    private fun await(reason: String, condition: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 15_000L
        while (SystemClock.elapsedRealtime() < deadline) {
            if (condition()) return
            SystemClock.sleep(30)
        }
        fail("Timed out: $reason; OS island=" + island()?.notification?.extras)
    }

    private fun snapshot(count: Int, completeFirst: Boolean = false): String {
        val now = System.currentTimeMillis()
        val tasks = JSONArray()
        repeat(count) { index -> tasks.put(JSONObject().put("sessionId", "resident-root-$index")
            .put("state", if (completeFirst && index == 0) "completed" else "running")
            .put("title", "Resident task $index").put("turn", 1).put("step", 1)
            .put("startedAt", 1000L).put("updatedAt", now)) }
        return JSONObject().put("version", 1).put("generatedAt", now).put("tasks", tasks).toString()
    }

    /** Real pinned native renewal, task GET and SSE; no WebView or production DSH writes. */
    private class NativeFixture(assets: Context) : Closeable {
        private val closed = AtomicBoolean(false)
        private val workers = Executors.newFixedThreadPool(4)
        private val sockets = ConcurrentHashMap.newKeySet<SSLSocket>()
        private val lock = Any()
        private val server: SSLServerSocket
        private val acceptor: Thread
        private val certificate: X509Certificate
        val peer: PairedDeviceRecord
        val polls = AtomicInteger()
        val streams = AtomicInteger()
        @Volatile var latest = ""
        @Volatile private var events: BufferedOutputStream? = null
        @Volatile private var failure: Throwable? = null
        private val sessionToken = "s".repeat(43)

        init {
            val password = "dsh-mobile-test-only".toCharArray()
            val keys = KeyStore.getInstance("PKCS12").apply {
                assets.assets.open("background-live-test-server.p12").use { load(it, password) }
            }
            certificate = keys.getCertificate("background-live-test-server") as X509Certificate
            val keyManagers = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply {
                init(keys, password)
            }.keyManagers
            val tls = SSLContext.getInstance("TLS").apply { init(keyManagers, null, null) }
            server = tls.serverSocketFactory.createServerSocket(0, 8, InetAddress.getByName("127.0.0.1")) as SSLServerSocket
            val origin = requireNotNull(GatewayOrigin.parse("https://127.0.0.1:" + server.localPort))
            peer = PairedDeviceRecord(PairingTrust.fingerprint(certificate), "2".repeat(32), "Resident recovery fixture",
                AccessMode.LAN, origin, "d".repeat(43), System.currentTimeMillis() + 600_000L,
                certificate.encoded, null, null, PairedDeviceStatus.UNKNOWN)
            acceptor = Thread({
                while (!closed.get()) {
                    try {
                        val socket = server.accept() as SSLSocket
                        sockets += socket
                        workers.execute {
                            try { handle(socket) }
                            catch (error: Throwable) { if (!closed.get()) failure = error }
                        }
                    } catch (error: IOException) { if (!closed.get()) failure = error }
                }
            }, "resident-recovery-tls").apply { isDaemon = true; start() }
        }

        fun assertHealthy() { failure?.let { throw AssertionError("native fixture failed", it) } }
        fun push(payload: String) = synchronized(lock) {
            latest = payload
            requireNotNull(events).apply {
                write(("event: task-progress\ndata: " + payload + "\n\n").toByteArray(Charsets.UTF_8)); flush()
            }
        }

        fun pushDeviceRevoked() = synchronized(lock) {
            requireNotNull(events).apply {
                write("event: device-revoked\ndata: \n\n".toByteArray(Charsets.UTF_8)); flush()
            }
        }

        private fun handle(socket: SSLSocket) {
            socket.soTimeout = 5_000
            val input = BufferedInputStream(socket.inputStream)
            val request = line(input)?.split(' ') ?: throw IOException("empty request")
            val headers = mutableMapOf<String, String>()
            while (true) {
                val row = line(input) ?: throw IOException("incomplete headers")
                if (row.isEmpty()) break
                headers[row.substringBefore(':').lowercase()] = row.substringAfter(':').trim()
            }
            check(headers["origin"] == peer.origin.serialized)
            when (request[0] + " " + request[1]) {
                "POST /mobile-access/auth/native-renew" -> {
                    val body = ByteArray(requireNotNull(headers["content-length"]?.toInt()))
                    DataInputStream(input).readFully(body)
                    check(JSONObject(body.toString(Charsets.UTF_8)).getString("deviceToken") == peer.deviceToken)
                    response(socket, JSONObject().put("instanceId", peer.instanceId).put("deviceId", peer.deviceId)
                        .put("sessionToken", sessionToken).put("csrfToken", "c".repeat(43))
                        .put("sessionExpiresAt", System.currentTimeMillis() + 3_600_000L).toString())
                }
                "GET /mobile-access/tasks" -> {
                    check(headers["cookie"].orEmpty().contains("dsh_ma_session=$sessionToken"))
                    polls.incrementAndGet()
                    response(socket, latest)
                }
                "GET /mobile-access/background-events" -> synchronized(lock) {
                    check(headers["cookie"].orEmpty().contains("dsh_ma_session=$sessionToken"))
                    val output = BufferedOutputStream(socket.outputStream)
                    output.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nConnection: keep-alive\r\n\r\n".toByteArray(Charsets.US_ASCII))
                    output.flush()
                    events = output
                    streams.incrementAndGet()
                }
                else -> throw IOException("unexpected fixture route: " + request.take(2))
            }
        }

        private fun response(socket: SSLSocket, text: String) {
            val body = text.toByteArray(Charsets.UTF_8)
            val output = BufferedOutputStream(socket.outputStream)
            output.write(("HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: " +
                body.size + "\r\nConnection: close\r\n\r\n").toByteArray(Charsets.US_ASCII))
            output.write(body); output.flush(); socket.close(); sockets -= socket
        }

        private fun line(input: BufferedInputStream): String? {
            val output = ByteArrayOutputStream()
            while (output.size() < 16 * 1024) {
                val next = input.read()
                if (next < 0) return null
                if (next == 10) return output.toString("ISO-8859-1").removeSuffix("\r")
                output.write(next)
            }
            throw IOException("oversized header")
        }

        override fun close() {
            closed.set(true)
            server.close()
            sockets.forEach { runCatching { it.close() } }
            workers.shutdownNow()
            check(workers.awaitTermination(2, TimeUnit.SECONDS))
            acceptor.join(2_000L)
            check(!acceptor.isAlive)
        }
    }
}
