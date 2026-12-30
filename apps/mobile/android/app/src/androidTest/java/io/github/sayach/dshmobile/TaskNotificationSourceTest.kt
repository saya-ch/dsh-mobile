package io.github.sayach.dshmobile

import android.Manifest
import android.app.Activity
import android.app.Instrumentation
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.os.Build
import android.webkit.WebView
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ExecutorService
import java.util.concurrent.TimeUnit

/**
 * Reads actual published content PendingIntents, then dispatches their stored Intents under a
 * blocking monitor. This is extraction + dispatch, not a physical notification tap: send() bypasses
 * ActivityMonitor interception and could otherwise open a real WebView or start native renewal.
 */
@RunWith(AndroidJUnit4::class)
class TaskNotificationSourceTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val preferenceNames = listOf(
        "dsh_mobile_devices_v1", "dsh_mobile_background_notifications",
        "dsh_mobile_task_progress_widget", "dsh_mobile_island", LocalePreference.PREFERENCES_NAME,
    )
    private lateinit var backup: Map<String, Map<String, *>>
    private lateinit var deviceA: PairedDeviceRecord
    private lateinit var deviceB: PairedDeviceRecord
    private val nonce = UUID.randomUUID().toString()
    private val route = BackgroundNotificationService.sessionRoute("notification-source-$nonce")
    private val ownedTags = linkedSetOf<String>()
    private val ownedPendingIntents = linkedSetOf<PendingIntent>()

    @Before
    fun prepare() {
        assumeTrue("notification fixtures use only the isolated debug app", context.packageName.endsWith(".debug"))
        assertFalse("no real service may own fixture preferences", BackgroundNotificationService.isHosting())
        assertFalse("no MainActivity session may own fixture pairings", TaskProgressForegroundSync.isSessionRunning())
        assertFalse(TaskProgressLiveUpdate.isAppRunning())
        assumeTrue("do not disturb pre-existing notifications", manager.activeNotifications.isEmpty())
        backup = preferenceNames.associateWith {
            context.getSharedPreferences(it, Context.MODE_PRIVATE).all.toMap()
        }
        preferenceNames.forEach {
            assertTrue(context.getSharedPreferences(it, Context.MODE_PRIVATE).edit().clear().commit())
        }
        assertTrue(context.getSharedPreferences(LocalePreference.PREFERENCES_NAME, Context.MODE_PRIVATE).edit()
            .putString(LocalePreference.KEY, LocalePreference.ENGLISH).putString("launch_behavior", "DEVICE_LIST").commit())
        assertTrue(context.getSharedPreferences("dsh_mobile_island", Context.MODE_PRIVATE).edit()
            .putBoolean("enabled", false).commit())
        // Clear preferences, never PairedDeviceStore.clear(): that would destroy the backed-up key.
        assertTrue(PairedDeviceStore(context).migrateLegacy(emptyList()).isEmpty())
        deviceA = pairedDevice('a', 1L)
        deviceB = pairedDevice('b', 2L)
        select(deviceB)
        assertTrue(context.getSharedPreferences("dsh_mobile_background_notifications", Context.MODE_PRIVATE).edit()
            .putBoolean("enabled", true).putString("device", deviceA.key)
            .putBoolean("connected", true).putLong("lastEventAt", 1_700_000_000_000L).commit())
        assertEquals("last selection is B", deviceB.key, context
            .getSharedPreferences(LocalePreference.PREFERENCES_NAME, Context.MODE_PRIVATE).getString("last_device_key", null))
        assertEquals("the enabled background binding independently selects A", deviceA.key,
            BackgroundNotificationService.activeDevice(context)?.key)
        if (Build.VERSION.SDK_INT >= 33 && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) !=
            android.content.pm.PackageManager.PERMISSION_GRANTED) {
            instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        }
        TaskNotificationPublisher.ensureChannel(context, manager)
        assertTrue("the isolated app must permit real completion records", TaskNotificationPublisher.canPost(context))
        assertNoConnectionOwner()
    }

    @After
    fun restore() {
        try {
            ownedPendingIntents.forEach { it.cancel() }
            ownedTags.forEach { manager.cancel(it, NativeBridgePolicy.TASK_NOTIFICATION_ID) }
            if (::backup.isInitialized) {
                await("owned notifications are removed") {
                    manager.activeNotifications.none { it.tag in ownedTags && it.id == NativeBridgePolicy.TASK_NOTIFICATION_ID }
                }
                instrumentation.waitForIdleSync()
                assertNoConnectionOwner()
            }
        } finally {
            if (::backup.isInitialized) backup.forEach { (name, values) ->
                val edit = context.getSharedPreferences(name, Context.MODE_PRIVATE).edit().clear()
                values.forEach { (key, value) -> when (value) {
                    is String -> edit.putString(key, value)
                    is Boolean -> edit.putBoolean(key, value)
                    is Int -> edit.putInt(key, value)
                    is Long -> edit.putLong(key, value)
                    is Float -> edit.putFloat(key, value)
                    is Set<*> -> edit.putStringSet(key, value.filterIsInstance<String>().toSet())
                } }
                assertTrue("restore $name", edit.commit())
            }
        }
    }

    @Test
    fun dismissedLegacyCompletionDoesNotReturnUnderTheScopedTag() {
        val session = "legacy-dismissed-$nonce"
        val base = BackgroundTaskNotification.tag(session, 42)
        val scoped = BackgroundTaskNotification.scopedTag(base, deviceA.key)
        ownedTags += scoped
        val prefs = context.getSharedPreferences("dsh_mobile_island", Context.MODE_PRIVATE)
        assertTrue(prefs.edit().putString("completion", base).putString("completion_state", "DONE:100")
            .putLong("completion_attempt", 100L).commit())
        val store = TaskProgressWidgetStore(context)
        val task = WidgetTask(session, null, "Legacy", WidgetTaskState.DONE, null, 42, 0, 100L, 200L)
        val source = store.capture(deviceA)
        val epoch = TaskProgressLiveUpdate.currentCompletionGeneration()
        val other = task.copy(sessionId = "unrelated-$nonce", startedAt = 250L, updatedAt = 300L)
        ownedTags += BackgroundTaskNotification.scopedTag(BackgroundTaskNotification.tag(other.sessionId, 42), deviceA.key)
        val unrelated = TaskProgressLiveUpdate.prepareCompletions(context, WidgetProgress(300L, listOf(other)), source, epoch)
        instrumentation.runOnMainSync { unrelated.run() }
        assertEquals(base, prefs.getString("legacy_completion", null))
        val replay = TaskProgressLiveUpdate.prepareCompletions(context, WidgetProgress(200L, listOf(task)), source, epoch)
        instrumentation.runOnMainSync { replay.run() }
        assertFalse(prefs.contains("completion_state:$scoped"))
        assertFalse(manager.activeNotifications.any { it.tag == scoped })
        val retry = task.copy(startedAt = 300L, updatedAt = 400L)
        val publish = TaskProgressLiveUpdate.prepareCompletions(context, WidgetProgress(400L, listOf(retry)), source, epoch)
        instrumentation.runOnMainSync { publish.run() }
        assertEquals("DONE:300", prefs.getString("completion_state:$scoped", null))
        publishedPendingIntent(base)
    }

    @Test
    fun bridgeCompletionUsesCapturedBWhileBackgroundIsBoundToA() {
        withBridge(deviceB.key) { bridge ->
            val first = tag("bridge-b")
            postBridge(bridge, first)
            assertRoute(dispatchPublished(first), deviceB.key, route)
            // A later selection cannot rewrite the source captured when this WebView was created.
            select(deviceA)
            val later = tag("bridge-b-after-selection")
            postBridge(bridge, later)
            assertRoute(dispatchPublished(later), deviceB.key, route)
        }
    }

    @Test
    fun actualBackgroundCompletionKeepsExplicitAEvenWhenLastSelectionIsB() {
        val sessionId = "background-source-$nonce"
        val notificationTag = BackgroundTaskNotification.tag(sessionId, 7)
        ownedTags += BackgroundTaskNotification.scopedTag(notificationTag, deviceA.key)
        // Attach only a Context; never start the service or its renewal/SSE loop.
        val service = BackgroundNotificationService()
        val worker = executor(service, "worker")
        val renderer = executor(service, "progressRenderer")
        try {
            ContextWrapper::class.java.getDeclaredMethod("attachBaseContext", Context::class.java)
                .apply { isAccessible = true }.invoke(service, context)
            BackgroundNotificationService::class.java.getDeclaredField("running")
                .apply { isAccessible = true }
                .let { (it.get(service) as java.util.concurrent.atomic.AtomicBoolean).set(true) }
            val payload = JSONObject().put("sessionId", sessionId).put("turn", 7)
                .put("title", "Background source A").put("body", "Owned fixture completion").toString()
            val source = TaskProgressWidgetStore(context).capture(deviceA)
            BackgroundNotificationService::class.java.getDeclaredMethod("notifyTask", String::class.java,
                PairedDeviceRecord::class.java, TaskProgressWidgetStore.Source::class.java)
                .apply { isAccessible = true }.invoke(service, payload, deviceA, source)
            assertRoute(dispatchPublished(notificationTag), deviceA.key,
                BackgroundNotificationService.sessionRoute(sessionId))
            assertEquals("the completion does not change last selection", deviceB.key, context
                .getSharedPreferences(LocalePreference.PREFERENCES_NAME, Context.MODE_PRIVATE).getString("last_device_key", null))
        } finally {
            worker.shutdownNow()
            renderer.shutdownNow()
            assertTrue(worker.awaitTermination(5, TimeUnit.SECONDS))
            assertTrue(renderer.awaitTermination(5, TimeUnit.SECONDS))
        }
    }

    @Test
    fun stoppedOrRevokedBackgroundServiceRefusesDeliveryAndPreservesTimeoutError() {
        val sessionId = "background-stopped-$nonce"
        val notificationTag = BackgroundTaskNotification.tag(sessionId, 8)
        val scoped = BackgroundTaskNotification.scopedTag(notificationTag, deviceA.key)
        ownedTags += scoped
        val bgPrefs = context.getSharedPreferences("dsh_mobile_background_notifications", Context.MODE_PRIVATE)
        assertTrue(bgPrefs.edit().putString("lastError", "service:timeout").commit())
        val service = BackgroundNotificationService()
        val worker = executor(service, "worker")
        val renderer = executor(service, "progressRenderer")
        try {
            ContextWrapper::class.java.getDeclaredMethod("attachBaseContext", Context::class.java)
                .apply { isAccessible = true }.invoke(service, context)
            val notify = BackgroundNotificationService::class.java.getDeclaredMethod(
                "notifyTask", String::class.java, PairedDeviceRecord::class.java, TaskProgressWidgetStore.Source::class.java,
            ).apply { isAccessible = true }
            val runningField = BackgroundNotificationService::class.java.getDeclaredField("running")
                .apply { isAccessible = true }
            val payload = JSONObject().put("sessionId", sessionId).put("turn", 8)
                .put("title", "Stopped fixture").put("body", "Should not post").toString()
            val source = TaskProgressWidgetStore(context).capture(deviceA)

            // Service stopped (e.g. after onTimeout) with opt-in still enabled.
            (runningField.get(service) as java.util.concurrent.atomic.AtomicBoolean).set(false)
            notify.invoke(service, payload, deviceA, source)
            assertFalse("stopped service must not post notification",
                manager.activeNotifications.any { it.tag == scoped })
            assertEquals("service:timeout", bgPrefs.getString("lastError", null))

            // Service running, but the credential was revoked after capture.
            (runningField.get(service) as java.util.concurrent.atomic.AtomicBoolean).set(true)
            val revoked = deviceA.copy(status = PairedDeviceStatus.REVOKED)
            PairedDeviceStore(context).upsert(revoked)
            notify.invoke(service, payload, deviceA, source)
            assertFalse("revoked device must not post notification",
                manager.activeNotifications.any { it.tag == scoped })
            assertEquals("service:timeout", bgPrefs.getString("lastError", null))
        } finally {
            worker.shutdownNow()
            renderer.shutdownNow()
            assertTrue(worker.awaitTermination(5, TimeUnit.SECONDS))
            assertTrue(renderer.awaitTermination(5, TimeUnit.SECONDS))
        }
    }

    @Test
    fun sameTagAndRouteOnTwoComputersHaveIndependentPendingIntentsAndCannotOverwrite() {
        val sharedTag = tag("same-tag")
        post(sharedTag, deviceA.key, title = "Source A")
        val pendingA = publishedPendingIntent(sharedTag, "Source A")
        post(sharedTag, deviceB.key, title = "Source B")
        val pendingB = publishedPendingIntent(sharedTag, "Source B")
        assertEquals(pendingA, publishedPendingIntent(sharedTag, "Source A"))
        assertNotEquals("extras alone cannot distinguish PendingIntents", pendingA, pendingB)
        // Re-read A after B was created: FLAG_UPDATE_CURRENT must not have changed its extras.
        val launchA = dispatch(pendingA)
        val launchB = dispatch(pendingB)
        assertRoute(launchA, deviceA.key, route)
        assertRoute(launchB, deviceB.key, route)
        assertFalse("Android filter identity must include the computer", launchA.filterEquals(launchB))

        val newRoute = BackgroundNotificationService.sessionRoute("new-route-$nonce")
        post(sharedTag, deviceA.key, newRoute, "Source A updated")
        assertEquals("same computer and tag update their existing PendingIntent", pendingA,
            publishedPendingIntent(sharedTag, "Source A updated"))
        assertRoute(dispatch(pendingA), deviceA.key, newRoute)
        assertRoute(dispatch(pendingB), deviceB.key, route)

        val otherTag = tag("another-tag")
        post(otherTag, deviceA.key, newRoute, "Source A other task")
        val otherPending = publishedPendingIntent(otherTag, "Source A other task")
        assertNotEquals("identity also retains the task tag", pendingA, otherPending)
        assertFalse(dispatch(pendingA).filterEquals(dispatch(otherPending)))
    }

    @Test
    fun bridgeWithoutSourceOpensTheAppWithoutBorrowingTheBackgroundRoute() {
        withBridge(null) { bridge ->
            val notificationTag = tag("bridge-no-source")
            postBridge(bridge, notificationTag)
            assertNoRoute(dispatchPublished(notificationTag))
        }
    }

    @Test
    fun publisherWithoutValidSourceNeverBorrowsSelectedOrBackgroundComputer() {
        listOf<String?>(null, "", "k".repeat(257)).forEachIndexed { index, key ->
            val notificationTag = tag("invalid-source-$index")
            post(notificationTag, key)
            assertNoRoute(dispatchPublished(notificationTag))
        }
    }

    @Test
    fun backgroundStatusOnlyReportsConnectedToItsBoundComputerAndKeepsUnscopedDiagnostics() {
        // This tests the persisted diagnostic projection, without manufacturing a live connection.
        val unscoped = BackgroundNotificationService.status(context)
        val sourceA = BackgroundNotificationService.status(context, sourceDeviceKey = deviceA.key)
        val sourceB = BackgroundNotificationService.status(context, sourceDeviceKey = deviceB.key)
        val missingBridgeSource = BackgroundNotificationService.status(context, sourceDeviceKey = "")
        assertTrue(unscoped.getBoolean("enabled"))
        assertTrue("no-argument status preserves native diagnostic semantics", unscoped.getBoolean("connected"))
        assertTrue("A owns the enabled binding", sourceA.getBoolean("connected"))
        assertFalse("B must keep its page completion delivery", sourceB.getBoolean("connected"))
        assertFalse("an unknown bridge owner must keep page delivery", missingBridgeSource.getBoolean("connected"))
        assertTrue(unscoped.getBoolean("canPost"))
        assertEquals(1_700_000_000_000L, unscoped.getLong("lastEventAt"))
        for (scoped in listOf(sourceA, sourceB, missingBridgeSource)) {
            assertEquals(unscoped.keys().asSequence().toSet(), scoped.keys().asSequence().toSet())
            for (key in listOf("enabled", "canPost", "canPromote")) {
                assertEquals("platform capability remains independent of owner: $key", unscoped.get(key), scoped.get(key))
            }
        }
        assertEquals(unscoped.getLong("lastEventAt"), sourceA.getLong("lastEventAt"))
        assertTrue("another computer does not inherit A delivery timestamps", sourceB.isNull("lastEventAt"))
        assertTrue(missingBridgeSource.isNull("lastEventAt"))
        assertTrue(context.getSharedPreferences("dsh_mobile_background_notifications", Context.MODE_PRIVATE).edit()
            .putBoolean("connected", false).commit())
        assertFalse(BackgroundNotificationService.status(context).getBoolean("connected"))
        assertFalse(BackgroundNotificationService.status(context, sourceDeviceKey = deviceA.key).getBoolean("connected"))
        assertFalse(BackgroundNotificationService.status(context, sourceDeviceKey = deviceB.key).getBoolean("connected"))
    }

    private fun pairedDevice(identity: Char, lastConnectedAt: Long) = PairedDeviceRecord(
        instanceId = identity.toString().repeat(64), deviceId = identity.toString().repeat(32),
        displayName = "Notification fixture $identity", mode = AccessMode.REMOTE,
        origin = requireNotNull(GatewayOrigin.parse("https://notification-source-$identity.example.com")),
        deviceToken = "t".repeat(43), expiresAt = Long.MAX_VALUE, caCertificate = null,
        lastConnectedAt = lastConnectedAt, lastReachableAt = null, status = PairedDeviceStatus.UNKNOWN,
    ).also { PairedDeviceStore(context).upsert(it) }

    private fun select(device: PairedDeviceRecord) {
        assertTrue(context.getSharedPreferences(LocalePreference.PREFERENCES_NAME, Context.MODE_PRIVATE).edit()
            .putString("last_device_key", device.key).commit())
    }

    private fun tag(label: String) = BackgroundTaskNotification.tag("$nonce:$label", 1).also { ownedTags += it }

    private fun post(notificationTag: String, key: String?, navigate: String = route, title: String = "Source fixture") {
        ownedTags += BackgroundTaskNotification.scopedTag(notificationTag, key)
        TaskNotificationPublisher.post(context, title, "Owned fixture completion", notificationTag, navigate, deviceKey = key)
    }

    private fun postBridge(bridge: NativeBridge, notificationTag: String) {
        ownedTags += BackgroundTaskNotification.scopedTag(notificationTag, deviceB.key)
        instrumentation.runOnMainSync {
            NativeBridge::class.java.getDeclaredMethod("postTaskNotification", String::class.java, String::class.java,
                String::class.java, String::class.java, String::class.java).apply { isAccessible = true }
                .invoke(bridge, "source-request-$notificationTag", "Bridge source fixture", "Owned fixture completion", notificationTag, route)
        }
    }

    private fun withBridge(sourceKey: String?, block: (NativeBridge) -> Unit) {
        var browser: WebView? = null
        var bridge: NativeBridge? = null
        var worker: ExecutorService? = null
        try {
            instrumentation.runOnMainSync {
                browser = WebView(context)
                bridge = NativeBridge(BridgeActivity(context), requireNotNull(browser), deviceB.origin, sourceDeviceKey = sourceKey)
                worker = executor(requireNotNull(bridge), "ioExecutor")
            }
            block(requireNotNull(bridge))
        } finally {
            try {
                instrumentation.runOnMainSync {
                    try { bridge?.dispose() } finally { browser?.destroy() }
                }
            } finally {
                worker?.shutdownNow()
                worker?.let { assertTrue("bridge IO cleanup settled", it.awaitTermination(5, TimeUnit.SECONDS)) }
            }
        }
    }

    /** Supplies real app services to the bridge without creating or resuming any Activity. */
    private class BridgeActivity(context: Context) : Activity() {
        init { attachBaseContext(context) }
    }

    private fun executor(owner: Any, name: String): ExecutorService = owner.javaClass.getDeclaredField(name)
        .apply { isAccessible = true }.get(owner) as ExecutorService

    private fun publishedPendingIntent(notificationTag: String, title: String? = null): PendingIntent {
        val tags = ownedTags.filter { it == notificationTag || it.startsWith("$notificationTag-device-") }
        var result: PendingIntent? = null
        await("published notification $notificationTag") {
            val record = manager.activeNotifications.singleOrNull {
                it.tag in tags && it.id == NativeBridgePolicy.TASK_NOTIFICATION_ID &&
                    (title == null || it.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString() == title)
            }
            result = record?.notification?.contentIntent
            result != null
        }
        return requireNotNull(result).also { ownedPendingIntents += it }
    }

    private fun dispatchPublished(notificationTag: String) = dispatch(publishedPendingIntent(notificationTag))

    private fun dispatch(pendingIntent: PendingIntent): Intent {
        // Framework getIntent reads the OS-held sender record, including UPDATE_CURRENT changes.
        // Do not send(): a PendingIntent launch bypasses Instrumentation's blocking monitor.
        val automation = instrumentation.uiAutomation
        automation.adoptShellPermissionIdentity("android.permission.GET_INTENT_SENDER_INTENT")
        val stored = try {
            PendingIntent::class.java.getDeclaredMethod("getIntent").invoke(pendingIntent) as Intent
        } finally {
            automation.dropShellPermissionIdentity()
        }
        val monitor = MainLaunchMonitor()
        instrumentation.addMonitor(monitor)
        try {
            context.startActivity(Intent(stored).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            assertEquals("the actual stored Intent reached the blocking monitor", 1, monitor.intents.size)
            assertEquals(1, monitor.hits)
            instrumentation.waitForIdleSync()
            assertNoConnectionOwner()
            return monitor.intents.single()
        } finally {
            instrumentation.removeMonitor(monitor)
        }
    }

    private class MainLaunchMonitor : Instrumentation.ActivityMonitor() {
        val intents = CopyOnWriteArrayList<Intent>()
        override fun onStartActivity(intent: Intent): Instrumentation.ActivityResult {
            intents += Intent(intent)
            // Block every component, including a wrongly constructed destination.
            return Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null)
        }
    }

    private fun assertRoute(intent: Intent, key: String, navigate: String) {
        assertEquals(MainActivity::class.java.name, intent.component?.className)
        assertEquals(context.packageName, intent.component?.packageName)
        assertEquals(navigate, intent.getStringExtra(NativeBridgePolicy.EXTRA_NOTIFICATION_NAVIGATE))
        assertEquals(key, intent.getStringExtra(TaskSessionNavigation.EXTRA_DEVICE_KEY))
    }

    private fun assertNoRoute(intent: Intent) {
        assertEquals(MainActivity::class.java.name, intent.component?.className)
        assertEquals(context.packageName, intent.component?.packageName)
        assertFalse("without a source there is no task route", intent.hasExtra(NativeBridgePolicy.EXTRA_NOTIFICATION_NAVIGATE))
        assertFalse("without a source there is no borrowed computer", intent.hasExtra(TaskSessionNavigation.EXTRA_DEVICE_KEY))
    }

    private fun assertNoConnectionOwner() {
        assertFalse("fixture never starts background renewal", BackgroundNotificationService.isHosting())
        assertFalse("fixture never starts foreground renewal", TaskProgressForegroundSync.isSessionRunning())
        assertFalse(TaskProgressLiveUpdate.isAppRunning())
        instrumentation.runOnMainSync {
            assertFalse("blocking dispatch never creates MainActivity",
                listOf(Stage.PRE_ON_CREATE, Stage.CREATED, Stage.STARTED, Stage.RESUMED, Stage.PAUSED, Stage.STOPPED).any { stage ->
                    ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(stage).any { it is MainActivity }
                })
        }
    }

    private fun await(description: String, condition: () -> Boolean) =
        await(description, 5_000, onTimeout = { throw AssertionError("Timed out waiting for $description") }, condition = condition)
}
