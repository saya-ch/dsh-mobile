package io.github.sayach.dshmobile

import android.Manifest
import android.accessibilityservice.AccessibilityService
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.service.notification.StatusBarNotification
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.URI
import org.json.JSONObject
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Opt-in, retained debug fixture for the explicitly authorized emulator and this LAN computer.
 * Run AFTER the general instrumentation regression, whose fixtures back up/restore preferences.
 * The host owns the short pairing window and real synthetic Sessions; this fixture never creates
 * Sessions, submits prompts, revokes phones, clears pairings, or supplies a synthetic snapshot.
 *
 * Stage the one-time appPairUrl through adb shell stdin into SECRET_FILE, never an argument or log.
 * Required runner arguments: liveDsh=true and liveSessionId=<running real Session ID>.
 * Select bootstrapDebugPairingAndLaunchMainActivity with liveBootstrapOnly=true to retain only
 * pairing/startup evidence. Both methods deliberately retain the labelled encrypted debug row.
 */
@RunWith(AndroidJUnit4::class)
class LiveDshIslandTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val arguments = InstrumentationRegistry.getArguments()
    private val manager = context.getSystemService(NotificationManager::class.java)

    @Test
    fun liveGatewaySnapshotSurvivesHomeAndWidgetRefresh() {
        requireOptIn()
        assumeTrue("select the bootstrap method separately", arguments.getString("liveBootstrapOnly") != "true")
        val sessionId = requiredSessionId()
        val device = pairAndActivateDebugFixture()
        val store = TaskProgressWidgetStore(context)
        launchMainActivity(device, sessionId)
        await("real native stream and designated running Session") {
            TaskProgressForegroundSync.isConnected() && containsRunningSession(store, sessionId)
        }
        await("resident notification before Home") { residentRecord() != null }
        val before = checkpoint("before-home", store, sessionId)

        assertTrue("UiAutomation performs Home", instrumentation.uiAutomation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_HOME))
        await("MainActivity is backgrounded while its App session remains running") {
            !TaskProgressForegroundSync.isAppVisible() && TaskProgressForegroundSync.isSessionRunning()
        }
        assertTrue("the live App session keeps its stream after Home", TaskProgressForegroundSync.isConnected())
        val home = checkpoint("after-home", store, sessionId)
        assertTrue("Home retains the same resident notification record", home.key == before.key)

        val savedBeforeRefresh = store.savedAt()
        context.sendBroadcast(Intent(context, TaskProgressWidgetProvider::class.java).apply {
            action = TaskProgressWidgetProviderBase.ACTION_REFRESH
        })
        await("registered widget refresh saves a fresh real snapshot after Home") {
            store.savedAt() > savedBeforeRefresh && containsRunningSession(store, sessionId)
        }
        val refreshed = checkpoint("after-widget-refresh", store, sessionId)
        assertTrue("widget refresh retains the resident notification record", refreshed.key == before.key)
        assertTrue("notification posting time cannot rewind", refreshed.postTime >= before.postTime)
        assertTrue("refresh keeps the real native stream connected", TaskProgressForegroundSync.isConnected())
    }

    @Test
    fun bootstrapDebugPairingAndLaunchMainActivity() {
        requireOptIn()
        assumeTrue("bootstrap is a separately selected debug fixture", arguments.getString("liveBootstrapOnly") == "true")
        val sessionId = requiredSessionId()
        val device = pairAndActivateDebugFixture()
        launchMainActivity(device, sessionId)
        await("native stream connects to the explicitly paired computer") { TaskProgressForegroundSync.isConnected() }
        // Intentionally no teardown: the operator can inspect the native normally connected App.
        instrumentation.sendStatus(0, Bundle().apply { putString("liveDshFixture", "debug pairing retained; native MainActivity launched; stream connected") })
    }

    private fun requireOptIn() {
        assumeTrue("live DSH fixture requires explicit liveDsh=true", arguments.getString("liveDsh") == "true")
        assumeTrue("live pairing is restricted to the isolated debug App", context.packageName.endsWith(".debug"))
        assumeTrue("live pairing is restricted to the authorized Android emulator", Build.FINGERPRINT.startsWith("google/sdk_gphone"))
        assertTrue("run after general regression with no background-reminder service", !BackgroundNotificationService.isHosting())
        if (Build.VERSION.SDK_INT >= 33) {
            instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        }
        assertTrue("notifications must be enabled on the isolated emulator", manager.areNotificationsEnabled())
    }

    private fun requiredSessionId(): String {
        val id = arguments.getString("liveSessionId").orEmpty().trim()
        assertTrue("liveSessionId must identify an existing running synthetic Session", id.isNotEmpty() && id.length <= TaskProgressWidgetModel.MAX_SESSION_ID_CHARS)
        assertTrue("liveSessionId must be accepted by native task navigation", runCatching {
            NativeBridgePolicy.sanitizeNotificationNavigate(BackgroundNotificationService.sessionRoute(id)).isNotEmpty()
        }.getOrDefault(false))
        return id
    }

    private fun pairAndActivateDebugFixture(): PairedDeviceRecord {
        // Delete the secret in finally BEFORE parsing, assertions, TLS, or pairing can fail.
        val raw = consumePairingUrl()
        val connection = GatewayConnection.parse(raw) ?: throw AssertionError("invalid one-time app pairing URL")
        assertTrue("pairing URL must target the authorized LAN computer", connection.origin.serialized == LAN_ORIGIN)
        val fragment = URI(connection.initialUrl).rawFragment.orEmpty()
        val key = if (fragment.startsWith("key=")) PairingKey.parse(fragment.removePrefix("key="))
            else GatewayUrlPolicy.pairingKey(connection.initialUrl)
        if (key == null) throw AssertionError("one-time app pairing URL has no valid fingerprint-bound key")
        val devices = PairedDeviceStore(context)
        sanitized("encrypted device-store preflight") { devices.requireReadable() }
        val existing = devices.load().firstOrNull { it.key == "lan:${key.instanceId}" }
        assertTrue("never replace another saved phone/computer pairing", existing == null ||
            (existing.displayName == DEBUG_FIXTURE_LABEL && existing.origin == connection.origin))
        val trust = sanitized("fingerprint-bound LAN CA bootstrap") {
            PairingTrust.selectTrustAnchor(AccessMode.LAN, key) { NativeAuthClient.fetchPairingCa(connection.origin) }
        } ?: throw AssertionError("LAN CA does not match the supplied computer identity")
        val ca = trust.first ?: throw AssertionError("LAN pairing requires its validated CA")
        val session = sanitized(if (existing == null) "native debug pairing" else "retained debug pairing renewal") {
            if (existing == null) NativeAuthClient.pair(connection.origin, key.token, ca, key.instanceId)
            else NativeAuthClient.renew(connection.origin, existing.deviceToken, ca, key.instanceId)
        }
        val token = session.deviceToken ?: existing?.deviceToken ?: throw AssertionError("native pairing omitted device credential")
        val expiresAt = session.deviceExpiresAt ?: existing?.expiresAt ?: throw AssertionError("native pairing omitted device expiry")
        val now = System.currentTimeMillis()
        val record = PairedDeviceRecord(
            instanceId = session.instanceId, deviceId = session.deviceId, displayName = DEBUG_FIXTURE_LABEL,
            mode = AccessMode.LAN, origin = connection.origin, deviceToken = token, expiresAt = expiresAt,
            caCertificate = ca, lastConnectedAt = now, lastReachableAt = now,
            status = PairedDeviceStatus.REACHABLE, installationId = session.installationId ?: existing?.installationId,
        )
        sanitized("encrypted debug pairing persistence") {
            // The production migration API sets the marker without importing old credential slots.
            devices.migrateLegacy(emptyList())
            devices.upsert(record)
        }
        assertTrue("encrypted fixture row can be loaded", devices.load().any {
            it.key == record.key && it.displayName == DEBUG_FIXTURE_LABEL && it.deviceId == record.deviceId
        })
        assertTrue("save native normal-connect preferences", context.getSharedPreferences(LocalePreference.PREFERENCES_NAME, Context.MODE_PRIVATE).edit()
            .putString("last_device_key", record.key).putString("last_access_mode", AccessMode.LAN.name)
            .putString("gateway_origin", record.origin.serialized).putLong("last_connected_lan", now)
            .putString("launch_behavior", LaunchBehavior.DIRECT_DSH.name).putBoolean("picture_in_picture", false)
            .putBoolean("notification_permission_requested", true).remove("last_document_url").commit())
        // Keep this check on MainActivity's native session stream, rather than the opt-in service.
        assertTrue("select foreground native session ownership", context.getSharedPreferences("dsh_mobile_background_notifications", Context.MODE_PRIVATE).edit()
            .putBoolean("enabled", false).commit())
        assertTrue("widget store is bound to the paired computer", BackgroundNotificationService.activeDevice(context)?.key == record.key)
        TaskProgressWidgetStore(context).clear()
        instrumentation.runOnMainSync { TaskProgressLiveUpdate.setEnabled(context, true) }
        // Repeated opt-in runs may retain the same connected subscription; explicitly request
        // a fresh bounded snapshot after clearing the fixture store.
        TaskProgressForegroundSync.requestSnapshotRefresh()
        return record
    }

    private fun consumePairingUrl(): String {
        val bytes = try {
            shellBytes("cat $SECRET_FILE", MAX_SECRET_BYTES)
        } finally {
            // Shell identity can remove the stdin-staged Download file without storage permissions.
            // UiAutomation may return its descriptor before the shell side effect is visible.
            shellBytes("rm -f $SECRET_FILE", 256)
            SystemClock.sleep(500)
            // Host-side verification follows the run; UiAutomation may not return shell stdout
            // consistently even when the removal has completed.
            shellBytes("test ! -e $SECRET_FILE", 256)
        }
        return try {
            assertTrue("one-time pairing input is present and bounded", bytes.isNotEmpty() && bytes.size <= MAX_SECRET_BYTES)
            bytes.toString(Charsets.UTF_8).trim()
        } finally { bytes.fill(0) }
    }

    private fun shellBytes(command: String, maxBytes: Int): ByteArray = sanitized("isolated emulator secret-file operation") {
        ParcelFileDescriptor.AutoCloseInputStream(instrumentation.uiAutomation.executeShellCommand(command)).use {
            it.readAtMost(maxBytes)
        }
    }

    /** Bounded read that stays on API 29: InputStream.readNBytes(Int) is API 33. */
    private fun InputStream.readAtMost(maxBytes: Int): ByteArray {
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(minOf(8192, maxBytes + 1))
        while (out.size() < maxBytes + 1) {
            val read = read(buffer, 0, minOf(buffer.size, maxBytes + 1 - out.size()))
            if (read < 0) break
            out.write(buffer, 0, read)
        }
        return out.toByteArray()
    }

    private fun launchMainActivity(device: PairedDeviceRecord, sessionId: String) {
        val intent = TaskSessionNavigation.intent(context, sessionId, device.key)
            ?: throw AssertionError("native task navigation rejected the saved debug computer")
        val activity = sanitized("native MainActivity launch") { instrumentation.startActivitySync(intent) }
        assertTrue("production MainActivity is the launch target", activity is MainActivity)
        val route = BackgroundNotificationService.sessionRoute(sessionId)
        await("normal native renewal loads the designated Session document") {
            var loaded = false
            instrumentation.runOnMainSync {
                val browser = findWebView(activity.window.decorView)
                // The client consumes the routing query with history.replaceState; originalUrl
                // still proves which authenticated document native MainActivity requested.
                loaded = listOf(browser?.originalUrl, browser?.url).filterNotNull().any { url ->
                    GatewayUrlPolicy.isSameOrigin(device.origin, url) && runCatching {
                        val actual = URI(url)
                        val expected = URI(route)
                        actual.rawPath == expected.rawPath && actual.rawQuery == expected.rawQuery
                    }.getOrDefault(false)
                }
            }
            loaded
        }
    }

    private fun findWebView(view: View): WebView? {
        if (view is WebView) return view
        if (view is ViewGroup) for (index in 0 until view.childCount) {
            findWebView(view.getChildAt(index))?.let { return it }
        }
        return null
    }

    private fun containsRunningSession(store: TaskProgressWidgetStore, sessionId: String): Boolean =
        store.load()?.tasks?.any { it.sessionId == sessionId && it.parentSessionId == null &&
            (it.state == WidgetTaskState.RUNNING || it.state == WidgetTaskState.WAITING)
        } == true

    private fun residentRecord(): StatusBarNotification? = manager.activeNotifications.firstOrNull {
        it.id == ISLAND_ID && it.tag == null && it.notification.flags and Notification.FLAG_ONGOING_EVENT != 0
    }

    private fun checkpoint(stage: String, store: TaskProgressWidgetStore, sessionId: String): StatusBarNotification {
        assertTrue("designated real root task remains running at $stage", containsRunningSession(store, sessionId))
        val progress = store.load() ?: throw AssertionError("live progress snapshot missing at $stage")
        val notification = residentRecord() ?: throw AssertionError("resident island missing at $stage")
        val title = notification.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()
        val expectedTitle = LocalePreference.resources(context).getString(R.string.live_update_recent_tasks)
        // Only this known resource title is emitted; never dump task text, URLs, records or extras.
        assertTrue("resident notification uses the production title at $stage", title == expectedTitle)
        val roots = progress.tasks.filter { it.parentSessionId == null }
        val result = JSONObject().put("stage", stage).put("total", roots.size)
            .put("running", roots.count { it.state == WidgetTaskState.RUNNING })
            .put("waiting", roots.count { it.state == WidgetTaskState.WAITING })
            .put("failed", roots.count { it.state == WidgetTaskState.FAILED })
            .put("done", roots.count { it.state == WidgetTaskState.DONE })
            .put("cancelled", roots.count { it.state == WidgetTaskState.CANCELLED })
            .put("idle", roots.count { it.state == WidgetTaskState.IDLE })
            .put("title", expectedTitle).put("postTime", notification.postTime)
            .put("generatedAt", progress.generatedAt).put("savedAt", store.savedAt())
            .put("connected", TaskProgressForegroundSync.isConnected())
            .put("visible", TaskProgressForegroundSync.isAppVisible()).put("resident", true)
        instrumentation.sendStatus(0, Bundle().apply { putString("liveDshCheckpoint", result.toString()) })
        return notification
    }

    private fun await(label: String, predicate: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 45_000L
        while (SystemClock.elapsedRealtime() < deadline) {
            if (predicate()) return
            SystemClock.sleep(100)
        }
        val snapshot = TaskProgressWidgetStore(context).load()
        val roots = snapshot?.tasks.orEmpty().filter { it.parentSessionId == null }
        val target = roots.firstOrNull { it.sessionId == arguments.getString("liveSessionId").orEmpty() }
        instrumentation.sendStatus(0, Bundle().apply {
            putString("liveDshTimeout", "label=$label connected=${TaskProgressForegroundSync.isConnected()} count=${roots.size} target=${target != null} state=${target?.state}")
        })
        throw AssertionError("Timed out waiting for $label")
    }

    private inline fun <T> sanitized(stage: String, action: () -> T): T = try {
        action()
    } catch (failure: NativeAuthFailure) {
        throw AssertionError("$stage failed (${failure.kind.name})")
    } catch (_: Exception) {
        // Do not attach causes: platform exceptions may contain a raw URL or credential response.
        throw AssertionError("$stage failed")
    }

    private companion object {
        // /data/local/tmp is owned by the shell identity used for both staging and consumption.
        // Download is MediaProvider-owned on this emulator, so the instrumentation shell cannot
        // reliably prove deletion there even though it can read the one-time secret.
        const val SECRET_FILE = "/data/local/tmp/dsh-debug-pair.txt"
        const val LAN_ORIGIN = "https://192.168.100.100:3443"
        const val DEBUG_FIXTURE_LABEL = "Live DSH island debug fixture"
        const val ISLAND_ID = 7101
        const val MAX_SECRET_BYTES = 8_192
    }
}
