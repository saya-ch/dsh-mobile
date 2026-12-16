package io.github.sayach.dshmobile

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.service.notification.StatusBarNotification
import android.util.Log
import androidx.core.content.ContextCompat
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.net.InetAddress
import java.net.ServerSocket
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Exercises the registered service, its real LOW channel and startForeground flags. */
@RunWith(AndroidJUnit4::class)
class ForegroundIslandTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val manager = context.getSystemService(NotificationManager::class.java)

    @Test
    fun foregroundServiceKeepsResidentIslandAndFallsBackToPlainWhenSuppressed() {
        // This is a system-policy assertion for our known API 37 AVD, not an OEM contract.
        assumeTrue(Build.VERSION.SDK_INT == 37 && Build.FINGERPRINT.startsWith("google/sdk_gphone"))
        assumeTrue(context.packageName.endsWith(".debug"))
        assumeTrue(!BackgroundNotificationService.isHosting())
        assumeTrue(manager.activeNotifications.isEmpty())
        instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        assertTrue("Enable Live Updates in the isolated AVD before this policy test", manager.canPostPromotedNotifications())
        val names = listOf("dsh_mobile_background_notifications", "dsh_mobile_task_progress_widget",
            "dsh_mobile_island", "dsh_mobile_devices_v1", LocalePreference.PREFERENCES_NAME)
        val backup = names.associateWith { context.getSharedPreferences(it, Context.MODE_PRIVATE).all.toMap() }
        val service = Intent(context, BackgroundNotificationService::class.java)
        var started = false
        var primaryFailure: Throwable? = null
        try {
            instrumentation.runOnMainSync { TaskProgressLiveUpdate.setAppRunning(context, false) }
            names.filter { it != "dsh_mobile_devices_v1" && it != LocalePreference.PREFERENCES_NAME }.forEach {
                context.getSharedPreferences(it, Context.MODE_PRIVATE).edit().clear().commit()
            }
            val language = context.getSharedPreferences(LocalePreference.PREFERENCES_NAME, Context.MODE_PRIVATE)
            val runningSummary = WidgetSummary(waiting = 0, running = 1, failed = 0, total = 1)
            val mixed = WidgetSummary(waiting = 1, running = 3, failed = 2, total = 11, completed = 5)
            val compactMixed = "▶4   ?1 ✕2   ✓5"
            for (locale in LocalePreference.ALL.filter { it != LocalePreference.SYSTEM }) {
                assertTrue(language.edit().putString(LocalePreference.KEY, locale).commit())
                assertEquals("localized active and completed labels for $locale", compactMixed,
                    TaskProgressLiveUpdate.criticalText(context, mixed))
                for ((summary, counts) in listOf(
                    WidgetSummary(0, 0, 0, 0) to ("0" to "0"),
                    runningSummary to ("1" to "0"), mixed to ("4" to "5"),
                    WidgetSummary(12, 0, 0, 24, completed = 12) to ("9+" to "9+"),
                )) {
                    fun compact(value: Int) = if (value > 9) "9+" else value.toString()
                    val attention = listOfNotNull(
                        if (summary.waiting > 0) "?${compact(summary.waiting)}" else null,
                        if (summary.failed > 0) "✕${compact(summary.failed)}" else null,
                    ).joinToString(" ").let { if (it.isEmpty()) "" else "$it   " }
                    val expected = "▶${counts.first}   " + attention + "✓${counts.second}"
                    assertEquals("both semantic counts for $locale", expected, TaskProgressLiveUpdate.criticalText(context, summary))
                    assertEquals("transport status does not replace counts for $locale", expected,
                        TaskProgressLiveUpdate.criticalText(context, summary, connected = false))
                }
            }
            assertTrue(language.edit().putString(LocalePreference.KEY, LocalePreference.CHINESE).commit())
            assertEquals("▶1   ✓0", TaskProgressLiveUpdate.criticalText(context, runningSummary))
            // Public CA copied from the trust-test fixture; no real server or credential is used.
            val ca = Base64.getDecoder().decode(PUBLIC_TEST_CA)
            val certificate = CertificateFactory.getInstance("X.509")
                .generateCertificate(ca.inputStream()) as X509Certificate
            val port = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { it.localPort }
            val record = PairedDeviceRecord(
                instanceId = PairingTrust.fingerprint(certificate), deviceId = "1".repeat(32),
                displayName = "Island production fixture", mode = AccessMode.LAN,
                origin = requireNotNull(GatewayOrigin.parse("https://127.0.0.1:$port")),
                deviceToken = "a".repeat(43), expiresAt = System.currentTimeMillis() + 60_000,
                caCertificate = ca, lastConnectedAt = null, lastReachableAt = null,
                status = PairedDeviceStatus.UNKNOWN,
            )
            val devices = PairedDeviceStore(context)
            assumeTrue(devices.load().none { it.key == record.key })
            devices.upsert(record)
            val prefs = context.getSharedPreferences("dsh_mobile_background_notifications", Context.MODE_PRIVATE)
            assertTrue(prefs.edit().putBoolean("enabled", true).putString("device", record.key).commit())
            val store = TaskProgressWidgetStore(context)
            assertTrue(store.save("""{"version":1,"generatedAt":1,"tasks":[{"sessionId":"foreground-island-qa","title":"Foreground island QA","state":"running","turn":1,"startedAt":1,"updatedAt":1}]}"""))
            instrumentation.uiAutomation.adoptShellPermissionIdentity(
                "android.permission.START_FOREGROUND_SERVICES_FROM_BACKGROUND")
            instrumentation.runOnMainSync { TaskProgressLiveUpdate.setAppRunning(context, true) }
            started = true
            ContextCompat.startForegroundService(context, service)
            await("service hosting") { BackgroundNotificationService.isHosting() }
            val active = awaitRecord("active promoted service") {
                it.id == 7100 && it.tag == null && it.notification.flags and PROMOTED != 0
            }
            assertTrue(active.notification.flags and Notification.FLAG_FOREGROUND_SERVICE != 0)
            assertTrue(active.notification.hasPromotableCharacteristics())
            assertEquals("▶1   ✓0", active.notification.extras.getCharSequence("android.shortCriticalText").toString())
            val resources = LocalePreference.resources(context)
            assertEquals(resources.getString(R.string.live_update_counts, 1, 0) + " · " +
                resources.getString(R.string.widget_task_status_disconnected),
                active.notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
            assertEquals("dsh-mobile-service-v2", active.notification.channelId)
            assertEquals(NotificationManager.IMPORTANCE_LOW,
                manager.getNotificationChannel(active.notification.channelId).importance)
            assertFalse(manager.activeNotifications.any { it.id == 7101 && it.tag == null })
            Log.i("DshForegroundIslandTest", "active realFgs=true channelImportance=2 structural=true flags=" + active.notification.flags +
                " short=" + active.notification.extras.getCharSequence("android.shortCriticalText"))
            if (InstrumentationRegistry.getArguments().getString("captureIsland") == "true") capture()

            SystemClock.sleep(300) // Initial eligibility and service ownership callbacks settle.
            val unchanged = awaitDecoratedService("stable hosted record", "▶1   ✓0")
            repeat(3) {
                val timestampOnly = org.json.JSONObject("""{"version":1,"generatedAt":1,"tasks":[{"sessionId":"foreground-island-qa","title":"Foreground island QA","state":"running","turn":1,"startedAt":1,"updatedAt":1}]}""")
                    .put("generatedAt", it + 2).apply { getJSONArray("tasks").getJSONObject(0).put("updatedAt", it + 2) }.toString()
                // Repeated accepted snapshots and the periodic/OEM refresh entry points use the same guard.
                assertTrue(store.save(timestampOnly))
                instrumentation.runOnMainSync {
                    TaskProgressLiveUpdate.update(context)
                    BackgroundNotificationService.requestIslandRefresh()
                }
                assertServiceUnchanged(unchanged, 2_100)
            }

            verifyHostedFocusExpiry()

            // Deliver the actual private broadcast and wait for its persisted acknowledgement.
            val delivered = CountDownLatch(1)
            requireNotNull(awaitDecoratedService("current swipe generation", "▶1   ✓0").notification.deleteIntent).send(context, 0, null,
                PendingIntent.OnFinished { _, _, _, _, _ -> delivered.countDown() }, Handler(Looper.getMainLooper()))
            assertTrue("deleteIntent receiver finishes asynchronously", delivered.await(5, TimeUnit.SECONDS))
            await("same content suppression") { TaskProgressLiveUpdate.isDismissed(context, store.load()) }
            manager.cancel(7100)
            awaitPlainService("dismissed island retains the mandatory service record")

            val connectedAt = nextGeneratedAt()
            assertTrue(store.save("""{"version":1,"generatedAt":$connectedAt,"tasks":[{"sessionId":"foreground-island-qa","title":"Foreground island QA","state":"running","turn":1,"startedAt":1,"updatedAt":$connectedAt}]}"""))
            instrumentation.runOnMainSync {
                TaskProgressLiveUpdate.setAppRunning(context, true)
                TaskProgressLiveUpdate.update(context)
            }
            // onStartCommand must enqueue its mandatory record and can render connecting → failed.
            // Wait for that real state transition and its trailing render before testing no-op refresh.
            val beforeRestart = awaitPlainService("suppression before reconnect")
            ContextCompat.startForegroundService(context, service)
            val quiet = awaitStablePlainFailure("reconnect failure has settled", beforeRestart.postTime)
            assertTrue(quiet.notification.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
            assertEquals(0, quiet.notification.defaults and (Notification.DEFAULT_SOUND or Notification.DEFAULT_VIBRATE))
            assertNull(quiet.notification.sound)
            repeat(2) {
                instrumentation.runOnMainSync { BackgroundNotificationService.requestIslandRefresh() }
                assertServiceUnchanged(quiet, 1_100)
            }
            assertTrue(TaskProgressLiveUpdate.isDismissed(context, store.load()))

            val waitingAt = nextGeneratedAt()
            assertTrue(store.save("""{"version":1,"generatedAt":$waitingAt,"tasks":[{"sessionId":"foreground-island-qa","title":"Foreground island QA","state":"waiting","turn":1,"startedAt":1,"updatedAt":$waitingAt}]}"""))
            awaitDecoratedService("real state change restores the island", "▶1   ?1   ✓0")
            assertFalse(TaskProgressLiveUpdate.isDismissed(context, store.load()))
            instrumentation.runOnMainSync { TaskProgressLiveUpdate.setEnabled(context, false) }
            awaitPlainService("switch off retains the mandatory service record")
            instrumentation.runOnMainSync { TaskProgressLiveUpdate.setEnabled(context, true) }
            awaitDecoratedService("switch on restores without another snapshot", "▶1   ?1   ✓0")

            val completedAt = nextGeneratedAt()
            assertTrue(store.save("""{"version":1,"generatedAt":$completedAt,"tasks":[{"sessionId":"foreground-island-qa","title":"Foreground island QA","state":"completed","turn":1,"startedAt":1,"updatedAt":$completedAt}]}"""))
            awaitDecoratedService("completed task begins unread", "▶0   ✓1")
            assertTrue(TaskCompletionReadStore(context).markRead(requireNotNull(store.load()).tasks))
            awaitDecoratedService("read receipt alone repaints the service island", "▶0   ✓0")
            assertNoStandaloneIsland()

            store.clear()
            val idle = awaitDecoratedService("idle service remains a resident zero-count island", "▶0   ✓0")
            assertTrue(idle.notification.flags and Notification.FLAG_FOREGROUND_SERVICE != 0)
            assertTrue(idle.notification.hasPromotableCharacteristics())
            assertEquals(resources.getString(R.string.live_update_counts, 0, 0) + " · " +
                resources.getString(R.string.widget_task_status_disconnected),
                idle.notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
            assertNoStandaloneIsland()
            instrumentation.runOnMainSync { TaskProgressLiveUpdate.setAppRunning(context, false) }
            awaitPlainService("actual App exit hides the island while background reminders remain hosted")
            instrumentation.runOnMainSync { TaskProgressLiveUpdate.setAppRunning(context, true) }
            awaitDecoratedService("visible App immediately restores the idle island", "▶0   ✓0")
            Log.i("DshForegroundIslandTest", "idle realFgs=true requested=true flags=" + idle.notification.flags)
        } catch (error: Throwable) {
            primaryFailure = error
            throw error
        } finally {
            val cleanupErrors = mutableListOf<Throwable>()
            fun clean(action: () -> Unit) { runCatching(action).onFailure { cleanupErrors += it } }
            clean { instrumentation.runOnMainSync { TaskProgressLiveUpdate.setAppRunning(context, false) } }
            clean {
                if (started) {
                    context.stopService(service)
                    await("service teardown") { !BackgroundNotificationService.isHosting() }
                    await("foreground record teardown") { manager.activeNotifications.none { it.id == 7100 } }
                }
            }
            clean { instrumentation.uiAutomation.dropShellPermissionIdentity() }
            // Do not restore a real device binding while a failed service could still consume it.
            if (!BackgroundNotificationService.isHosting()) {
                clean { TaskProgressLiveUpdate.cancelAll(context) }
                backup.forEach { (name, values) -> clean {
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
                    assertTrue(editor.commit())
                } }
            } else cleanupErrors += AssertionError("Service still hosted; fixture bindings retained for diagnosis")
            if (cleanupErrors.isNotEmpty()) {
                val error = primaryFailure ?: cleanupErrors.first()
                cleanupErrors.filter { it !== error }.forEach { error.addSuppressed(it) }
                if (primaryFailure == null) throw error
            }
        }
    }

    private fun verifyHostedFocusExpiry() {
        val cache = XiaomiFocusNotification::class.java.getDeclaredField("permissionCache").apply { isAccessible = true }
            .get(XiaomiFocusNotification)
        val snapshot = cache.javaClass.getDeclaredField("snapshot").apply { isAccessible = true }
        val lock = cache.javaClass.getDeclaredField("queryLock").apply { isAccessible = true }.get(cache)
        val constructor = snapshot.type.getDeclaredConstructor(Long::class.javaPrimitiveType, Boolean::class.javaPrimitiveType)
            .apply { isAccessible = true }
        val previous = snapshot.get(cache)
        fun decision(expired: Boolean) {
            snapshot.set(cache, constructor.newInstance(SystemClock.elapsedRealtime() - if (expired) 60_000L else 0L, true))
        }
        fun pending(): Boolean {
            var value = false
            instrumentation.runOnMainSync {
                value = TaskProgressLiveUpdate::class.java.getDeclaredField("eligibilityPending")
                    .apply { isAccessible = true }.getBoolean(TaskProgressLiveUpdate)
            }
            return value
        }
        try {
            decision(false)
            instrumentation.runOnMainSync { BackgroundNotificationService.requestIslandRefresh() }
            val focused = awaitRecord("fresh approved hosted focus") {
                it.id == 7100 && it.tag == null && it.notification.extras.containsKey(XiaomiFocusNotification.PARAM_KEY)
            }
            synchronized(lock) {
                decision(true)
                // Exercise direct service refresh: no TaskProgressLiveUpdate.update call warms it first.
                instrumentation.runOnMainSync { BackgroundNotificationService.requestIslandRefresh() }
                assertServiceUnchanged(focused, 1_200)
                assertTrue("hosted unknown decision starts the shared eligibility worker", pending())
                // No explicit refresh: the store listener must get past the pending OEM query.
                val pendingAt = nextGeneratedAt()
                assertTrue(TaskProgressWidgetStore(context).save("""{"version":1,"generatedAt":$pendingAt,"tasks":[{"sessionId":"foreground-island-qa","title":"Foreground island QA","state":"running","turn":1,"startedAt":1,"updatedAt":$pendingAt},{"sessionId":"foreground-pending-qa","title":"New task while OEM waits","state":"running","turn":1,"startedAt":5,"updatedAt":$pendingAt}]}"""))
                val fallback = awaitDecoratedService("real hosted snapshot bypasses pending OEM query", "▶2   ✓0")
                assertTrue(fallback.postTime > focused.postTime)
                assertFalse("real change has no stale focus grant", fallback.notification.extras.containsKey(XiaomiFocusNotification.PARAM_KEY))
                instrumentation.runOnMainSync { BackgroundNotificationService.requestIslandRefresh() }
                assertServiceUnchanged(fallback, 1_100)
                decision(false)
            }
            await("hosted eligibility callback resolves") { !pending() }
            val redecorated = awaitRecord("fresh grant decorates changed hosted content") {
                it.id == 7100 && it.tag == null && it.notification.extras.containsKey(XiaomiFocusNotification.PARAM_KEY) &&
                    it.notification.extras.getCharSequence("android.shortCriticalText")?.toString() == "▶2   ✓0"
            }
            assertServiceUnchanged(redecorated, 1_100)
        } finally {
            // Restore the fixture even when the wait fails, so a timeout cannot
            // leave the next test with this one's cache decision.
            try {
                await("hosted eligibility worker releases test cache") { !pending() }
            } finally {
                snapshot.set(cache, previous)
                val restoreAt = nextGeneratedAt()
                assertTrue(TaskProgressWidgetStore(context).save("""{"version":1,"generatedAt":$restoreAt,"tasks":[{"sessionId":"foreground-island-qa","title":"Foreground island QA","state":"running","turn":1,"startedAt":1,"updatedAt":$restoreAt}]}"""))
                instrumentation.runOnMainSync { BackgroundNotificationService.requestIslandRefresh() }
                awaitDecoratedService("restore original hosted task after pending-query fixture", "▶1   ✓0")
            }
        }
    }

    private fun awaitStablePlainFailure(reason: String, after: Long): StatusBarNotification {
        var stable: StatusBarNotification? = null
        var stableSince = 0L
        val title = LocalePreference.resources(context).getString(R.string.background_notifications_failed)
        await(reason) {
            val record = manager.activeNotifications.firstOrNull {
                it.id == 7100 && it.tag == null && it.postTime > after &&
                    it.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString() == title
            }
            val status = BackgroundNotificationService.status(context)
            if (record == null || status.optString("lastError").isEmpty() || status.optBoolean("connected")) {
                stable = null
                false
            } else {
                if (stable?.postTime != record.postTime) {
                    stable = record
                    stableSince = SystemClock.elapsedRealtime()
                }
                SystemClock.elapsedRealtime() - stableSince >= 1_200
            }
        }
        return requireNotNull(stable)
    }

    private fun assertServiceUnchanged(before: StatusBarNotification, duration: Long) {
        val deadline = SystemClock.elapsedRealtime() + duration
        do {
            val current = manager.activeNotifications.single { it.id == 7100 && it.tag == null }
            assertEquals("unchanged hosted refresh must not reach startForeground", before.postTime, current.postTime)
            SystemClock.sleep(25)
        } while (SystemClock.elapsedRealtime() < deadline)
    }

    private fun assertNoStandaloneIsland() {
        assertFalse("the service owns the only ongoing record", manager.activeNotifications.any { it.id == 7101 && it.tag == null })
    }

    private fun awaitPlainService(reason: String): StatusBarNotification = awaitRecord(reason) {
        it.id == 7100 && it.tag == null &&
            it.notification.flags and Notification.FLAG_FOREGROUND_SERVICE != 0 &&
            !it.notification.extras.getBoolean("android.requestPromotedOngoing") &&
            it.notification.extras.getCharSequence("android.shortCriticalText") == null &&
            !it.notification.extras.containsKey(XiaomiFocusNotification.PARAM_KEY) &&
            it.notification.flags and PROMOTED == 0
    }.also {
        assertTrue("background delivery stays hosted", BackgroundNotificationService.isHosting())
        assertFalse(it.notification.hasPromotableCharacteristics())
        assertNull(it.notification.deleteIntent)
        assertNoStandaloneIsland()
    }

    private fun awaitDecoratedService(reason: String, critical: String): StatusBarNotification = awaitRecord(reason) {
        it.id == 7100 && it.tag == null &&
            it.notification.flags and Notification.FLAG_FOREGROUND_SERVICE != 0 &&
            it.notification.extras.getBoolean("android.requestPromotedOngoing") &&
            it.notification.extras.getCharSequence("android.shortCriticalText")?.toString() == critical
    }.also {
        assertNotNull(it.notification.deleteIntent)
        assertNoStandaloneIsland()
    }

    private fun awaitRecord(reason: String, predicate: (StatusBarNotification) -> Boolean): StatusBarNotification {
        var found: StatusBarNotification? = null
        await(reason) { manager.activeNotifications.firstOrNull(predicate).also { found = it } != null }
        return requireNotNull(found)
    }

    /** The store rejects a rewind, and the Host stream is already past the emulator clock. */
    private fun nextGeneratedAt(): Long =
        maxOf(System.currentTimeMillis(), (TaskProgressWidgetStore(context).load()?.generatedAt ?: 0L) + 1)

    private fun await(reason: String, condition: () -> Boolean) {
        // Android may defer a new foreground-service notification by ten seconds.
        val deadline = SystemClock.elapsedRealtime() + 30_000
        while (SystemClock.elapsedRealtime() < deadline) {
            if (condition()) return
            SystemClock.sleep(25)
        }
        fail("Timed out waiting for " + reason + "; records=" + manager.activeNotifications.joinToString {
            "id=" + it.id + " flags=" + it.notification.flags + " structural=" +
                it.notification.hasPromotableCharacteristics() + " critical=" +
                it.notification.extras.getCharSequence("android.shortCriticalText")
        })
    }

    private fun capture() {
        instrumentation.uiAutomation.executeShellCommand("input keyevent KEYCODE_HOME").use { descriptor ->
            android.os.ParcelFileDescriptor.AutoCloseInputStream(descriptor).use { it.readBytes() }
        }
        SystemClock.sleep(2000) // UI animation completes after the framework promotion record.
        val bitmap = requireNotNull(instrumentation.uiAutomation.takeScreenshot())
        java.io.File(context.getExternalFilesDir(null), "foreground-island.png").outputStream().use {
            assertTrue(bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it))
        }
        bitmap.recycle()
    }

    private companion object {
        // Public in SDK 36.1+, while this project deliberately compiles with API 36.
        const val PROMOTED = 0x40000
        const val PUBLIC_TEST_CA = "MIIDWDCCAkCgAwIBAgIUI8gSHQMI56wrF34jGc1VusuTfq0wDQYJKoZIhvcNAQELBQAwRDEnMCUGA1UEAwweRFNIIE1vYmlsZSBGUlAgaW5ncmVzcyB0ZXN0IENBMRkwFwYDVQQKDBBEU0ggTW9iaWxlIFRlc3RzMB4XDTI2MDkyMzExNDMwMFoXDTM2MDkyMDExNDMwMFowRDEnMCUGA1UEAwweRFNIIE1vYmlsZSBGUlAgaW5ncmVzcyB0ZXN0IENBMRkwFwYDVQQKDBBEU0ggTW9iaWxlIFRlc3RzMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEApACzPSrfdmnnT2eBMom+NjUe6FIuLjpbGTnSRPycWgYcJyqTRg92SDpAQ1z7WM8bjAfbXeYL59INNm856+IbSfvCu6OIKrRAmKiqKs8ZnWAT1E0D8AaxvbwtlXiWr+3obQnuONgV+iMhAQAeporIdypRJz5jGdJj0X9XFtd5pU7FEWUtQQOEBTa4q5L+IQ1K3vIQB8EdXBrzwtnWSM+tZ/svKQedIK6nNLowTiY9Bv6icCrBWQCAtqmlkbI4sGZlPTYbtS4/IqeRMtG7NjnGNZz7eUs9gb4U5lR7gix1XhcJJ3CqA5iM5gwG2d5eYRCx5PcyWda5YC/+bBfkgGvTxQIDAQABo0IwQDAPBgNVHRMBAf8EBTADAQH/MA4GA1UdDwEB/wQEAwIBBjAdBgNVHQ4EFgQUTfeKcNaPoe810RoLydWC5qnvxNkwDQYJKoZIhvcNAQELBQADggEBAHunhpnS7Qi+dFc0yD/LLm1/yN+hIKoz+QjTfLQRIWesLDdYqGmtc+MC6F5EH387fXoAsube238sZuFESltqwlBry9LOIf/EWZnDTYi8C4+ZJ+Xo7/VBzdPaqiWe/g1+mTMurRfBDn2ntkfwHysgF8ipdx9EtJunnqn9KVSWOpu7tSnnqXe2/GZW4LxRN9XYqNv4vtLUH+iJdj9lh/bNAjn/sYrnTV7+BFSU7PJYx5CI1voyt4JsHJcAox7Df97/lUlTgND8qhw1koRTggI5HjxROWHK+v9hdlZn9XbpDDHf4e6uSL9/Z8eMfn9f1dgsVfnKA2koMY30nSsvmbNTGbs="
    }
}
