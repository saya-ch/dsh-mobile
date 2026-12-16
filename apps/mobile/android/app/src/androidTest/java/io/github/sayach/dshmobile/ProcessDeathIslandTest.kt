package io.github.sayach.dshmobile

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Process
import android.os.SystemClock
import android.util.AtomicFile
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import java.io.File
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Opt-in setup for an externally controlled process-death acceptance check. The controller
 * records the live PID and OS notification, kills that PID with run-as, then sends the real
 * widget refresh broadcast and observes the new PID and OS record without instrumentation.
 * Starting another instrumentation run force-stops the target and invalidates retained-record
 * evidence, so only cleanup uses a second invocation. No Activity or real gateway is opened.
 *
 * -e processDeathPhase primeStandalone|primeHosted|primeDeferredHosted|cleanup
 * Add -e processDeathHold true only when killing during the first instrumentation invocation.
 * primeDeferredHosted enables the service preference but leaves standalone 7101 for the host
 * to start the actual registered service after runner teardown, outside instrumentation.
 * Prime retains a private, durable preferences backup and its synthetic fixture until cleanup.
 * The hold gives the controller 120 seconds to kill the primed process before runner teardown.
 * A closed loopback endpoint keeps the fixture valid across process death without a TLS server
 * whose lifetime is accidentally tied to the process under test. This checks residency/count
 * recovery, not successful network reconnection or model execution.
 */
@RunWith(AndroidJUnit4::class)
class ProcessDeathIslandTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val backupFile get() = AtomicFile(File(context.filesDir, "process-death-island-fixture.json"))
    private val names = listOf("dsh_mobile_devices_v1", "dsh_mobile_background_notifications",
        "dsh_mobile_task_progress_widget", "dsh_mobile_island", LocalePreference.PREFERENCES_NAME)

    @Test fun externalProcessDeath() {
        val phase = InstrumentationRegistry.getArguments().getString("processDeathPhase")
        assumeTrue("requires explicit external-kill phase", phase != null)
        check(context.packageName.endsWith(".debug")) { "fixture is restricted to the debug package" }
        when (phase) {
            "primeStandalone" -> prime(hosted = false)
            "primeHosted" -> prime(hosted = true)
            "primeDeferredHosted" -> prime(hosted = false, deferredService = true)
            "cleanup" -> cleanup(readBackup())
            else -> error("Unknown processDeathPhase")
        }
    }

    private fun prime(hosted: Boolean, deferredService: Boolean = false) {
        assumeTrue("requires Android Live Updates", Build.VERSION.SDK_INT >= 36)
        check(!backupFile.baseFile.exists()) { "unfinished fixture exists: run phase cleanup first" }
        assertNoMainActivity()
        assertFalse("do not replace an active service", BackgroundNotificationService.isHosting())
        assertFalse("do not replace an active session", TaskProgressForegroundSync.isSessionRunning())
        assertFalse(TaskProgressLiveUpdate.isAppRunning())
        assumeTrue("do not replace existing OS records", manager.activeNotifications.isEmpty())
        assertTrue("enable notifications in the isolated device first", manager.areNotificationsEnabled())
        if (Build.VERSION.SDK_INT >= 36) assertTrue("enable Live Updates first", manager.canPostPromotedNotifications())
        val nonce = UUID.randomUUID().toString().replace("-", "")
        val state = JSONObject().put("version", 1).put("hosted", hosted).put("nonce", nonce)
            .put("primePid", Process.myPid()).put("package", context.packageName)
        val prefs = JSONObject()
        for (name in names) {
            val entries = JSONObject()
            context.getSharedPreferences(name, Context.MODE_PRIVATE).all.forEach { (key, value) ->
                entries.put(key, encode(value))
            }
            prefs.put(name, entries)
        }
        state.put("preferences", prefs)
        writeBackup(state) // Durable before the first mutation, including setup failures.
        try {
            names.forEach { name ->
                check(context.getSharedPreferences(name, Context.MODE_PRIVATE).edit().clear().commit())
            }
            val keys = java.security.KeyStore.getInstance("PKCS12").apply {
                instrumentation.context.assets.open("background-live-test-server.p12").use {
                    load(it, "dsh-mobile-test-only".toCharArray())
                }
            }
            val certificate = keys.getCertificate("background-live-test-server") as java.security.cert.X509Certificate
            val device = PairedDeviceRecord(
                instanceId = PairingTrust.fingerprint(certificate), deviceId = nonce, displayName = "Process death fixture",
                mode = AccessMode.LAN,
                origin = requireNotNull(GatewayOrigin.parse("https://127.0.0.1:1")),
                deviceToken = "a".repeat(43), expiresAt = System.currentTimeMillis() + 7_200_000L,
                caCertificate = certificate.encoded, lastConnectedAt = null, lastReachableAt = null,
                status = PairedDeviceStatus.UNKNOWN,
            )
            PairedDeviceStore(context).upsert(device)
            check(PairedDeviceStore(context).load().single().key == device.key)
            state.put("deviceKey", device.key)
            writeBackup(state)
            check(context.getSharedPreferences(LocalePreference.PREFERENCES_NAME, Context.MODE_PRIVATE).edit()
                .putString("last_device_key", device.key).putString(LocalePreference.KEY, LocalePreference.ENGLISH).commit())
            if (Build.VERSION.SDK_INT >= 33) instrumentation.uiAutomation.grantRuntimePermission(
                context.packageName, Manifest.permission.POST_NOTIFICATIONS)
            val now = System.currentTimeMillis()
            val tasks = JSONArray().put(task(nonce + "-running", "running", now))
                .put(task(nonce + "-done", "completed", now))
            check(TaskProgressWidgetStore(context).save(JSONObject().put("version", 1)
                .put("generatedAt", now).put("tasks", tasks).toString(), deviceKey = device.key))
            if (deferredService) {
                check(context.getSharedPreferences("dsh_mobile_background_notifications", Context.MODE_PRIVATE).edit()
                    .putBoolean("enabled", true).putString("device", device.key).commit())
            }
            // Avoid a late permission decision racing the controller's retained-record observation.
            XiaomiFocusNotification.supports(context)
            onMain { TaskProgressLiveUpdate.setAppRunning(context, true) }
            if (hosted) {
                instrumentation.uiAutomation.adoptShellPermissionIdentity(
                    "android.permission.START_FOREGROUND_SERVICES_FROM_BACKGROUND")
                try {
                    check(BackgroundNotificationService.enable(context, device.key))
                    await("actual foreground service starts") { BackgroundNotificationService.isHosting() }
                } finally { instrumentation.uiAutomation.dropShellPermissionIdentity() }
            }
            await("primed resident counts") { hasCounts(if (hosted) 7100 else 7101) }
            assertCache(state)
            assertNoMainActivity()
            // Flush apply() writes (resident marker, snapshot, posted token) before kill -9.
            names.forEach { check(context.getSharedPreferences(it, Context.MODE_PRIVATE).edit().commit()) }
            state.put("primed", true)
            writeBackup(state)
            report("primed", state)
            if (InstrumentationRegistry.getArguments().getString("processDeathHold") == "true") {
                java.util.concurrent.CountDownLatch(1).await(120, java.util.concurrent.TimeUnit.SECONDS)
                error("Controller did not terminate the primed process within 120 seconds")
            }
        } catch (failure: Throwable) {
            try { cleanup(state) } catch (cleanupFailure: Throwable) { failure.addSuppressed(cleanupFailure) }
            throw failure
        }
    }

    private fun assertCache(state: JSONObject) {
        val snapshot = requireNotNull(TaskProgressWidgetStore(context).loadSnapshot())
        assertEquals(state.getString("deviceKey"), snapshot.deviceKey)
        assertEquals(2, snapshot.progress.tasks.size)
        val summary = TaskCompletionReadStore(context).summary(snapshot.progress)
        assertEquals(1, summary.running)
        assertEquals(1, summary.completed)
    }

    private fun hasCounts(id: Int): Boolean {
        val record = manager.activeNotifications.firstOrNull { it.id == id && it.tag == null }?.notification ?: return false
        val expected = LocalePreference.resources(context).getString(R.string.live_update_counts, 1, 1)
        return record.flags and Notification.FLAG_ONGOING_EVENT != 0 &&
            (id != 7100 || record.flags and Notification.FLAG_FOREGROUND_SERVICE != 0) &&
            record.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()?.startsWith(expected) == true
    }

    private fun cleanup(state: JSONObject) {
        check(state.getInt("version") == 1 && state.getString("package") == context.packageName)
        assertNoMainActivity()
        onMain {
            // Same owner transition as final Activity destruction; no fake MainActivity is needed.
            TaskProgressForegroundSync::class.java.getDeclaredMethod("lifecycleChanged", Context::class.java,
                Boolean::class.javaPrimitiveType).apply { isAccessible = true }
                .invoke(TaskProgressForegroundSync, context, false)
            TaskProgressLiveUpdate.setAppRunning(context, false)
            BackgroundNotificationService.disable(context)
        }
        await("owned service stops before restoring credentials") { !BackgroundNotificationService.isHosting() }
        manager.cancel(7100)
        manager.cancel(7101)
        instrumentation.waitForIdleSync()
        val prefs = state.getJSONObject("preferences")
        for (name in names) {
            val entries = prefs.getJSONObject(name)
            val edit = context.getSharedPreferences(name, Context.MODE_PRIVATE).edit().clear()
            entries.keys().forEach { key ->
                val entry = entries.getJSONObject(key)
                when (entry.getString("type")) {
                    "string" -> edit.putString(key, entry.getString("value"))
                    "boolean" -> edit.putBoolean(key, entry.getBoolean("value"))
                    "int" -> edit.putInt(key, entry.getInt("value"))
                    "long" -> edit.putLong(key, entry.getLong("value"))
                    "float" -> edit.putFloat(key, entry.getDouble("value").toFloat())
                    "set" -> {
                        val values = entry.getJSONArray("value")
                        edit.putStringSet(key, (0 until values.length()).map { values.getString(it) }.toSet())
                    }
                    else -> error("Unsupported backed-up preference")
                }
            }
            check(edit.commit()) { "could not restore fixture preferences" }
        }
        instrumentation.waitForIdleSync()
        backupFile.delete() // Only the fixed, private fixture file, after full successful restoration.
    }

    private fun task(id: String, state: String, now: Long) = JSONObject().put("sessionId", id)
        .put("title", "Process death fixture").put("parentSessionId", JSONObject.NULL)
        .put("state", state).put("turn", 1).put("step", 1).put("startedAt", now).put("updatedAt", now)

    private fun encode(value: Any?): JSONObject = JSONObject().apply {
        when (value) {
            is String -> put("type", "string").put("value", value)
            is Boolean -> put("type", "boolean").put("value", value)
            is Int -> put("type", "int").put("value", value)
            is Long -> put("type", "long").put("value", value)
            is Float -> put("type", "float").put("value", value.toDouble())
            is Set<*> -> put("type", "set").put("value", JSONArray(value.filterIsInstance<String>()))
            else -> error("Unsupported preference type")
        }
    }

    private fun writeBackup(state: JSONObject) {
        val file = backupFile
        val stream = file.startWrite()
        try {
            stream.write(state.toString().toByteArray(Charsets.UTF_8))
            stream.fd.sync()
            file.finishWrite(stream)
        } catch (error: Throwable) { file.failWrite(stream); throw error }
    }

    private fun readBackup(): JSONObject = JSONObject(backupFile.openRead().bufferedReader().use { it.readText() }).also {
        check(it.getInt("version") == 1 && it.getString("package") == context.packageName)
    }

    private fun assertNoMainActivity() = onMain {
        assertFalse("test must never launch MainActivity",
            listOf(Stage.PRE_ON_CREATE, Stage.CREATED, Stage.STARTED, Stage.RESUMED, Stage.PAUSED, Stage.STOPPED).any {
                ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(it).any { activity -> activity is MainActivity }
            })
    }

    private fun report(stage: String, state: JSONObject) = instrumentation.sendStatus(0, Bundle().apply {
        putString("processDeathStage", stage)
        putInt("primePid", state.getInt("primePid"))
        putInt("currentPid", Process.myPid())
        putBoolean("hosted", state.getBoolean("hosted"))
        putBoolean("appRunning", TaskProgressLiveUpdate.isAppRunning())
        putBoolean("sessionRunning", TaskProgressForegroundSync.isSessionRunning())
        putBoolean("serviceHosting", BackgroundNotificationService.isHosting())
        putString("records", manager.activeNotifications.joinToString { "id=" + it.id + ",flags=" + it.notification.flags })
    })

    private fun onMain(action: () -> Unit) = instrumentation.runOnMainSync(action)
    private fun await(reason: String, condition: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 30_000L
        while (SystemClock.elapsedRealtime() < deadline) {
            if (condition()) return
            SystemClock.sleep(25L)
        }
        fail("Timed out: " + reason)
    }
}
