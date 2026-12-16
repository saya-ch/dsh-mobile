package io.github.sayach.dshmobile

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.webkit.ValueCallback
import android.webkit.WebView
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.junit.After
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** Exercises MainActivity's consumer, keeping Host renewal and network outside this fixture. */
@RunWith(AndroidJUnit4::class)
class MainActivityTaskNavigationTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val preferenceNames = listOf("dsh_mobile_task_progress_widget", "dsh_mobile_island",
        "dsh_mobile_devices_v1", "dsh_mobile_background_notifications", LocalePreference.PREFERENCES_NAME)
    private lateinit var backup: Map<String, Map<String, *>>
    private var scenario: ActivityScenario<MainActivity>? = null

    @Before fun prepare() {
        assumeTrue("consumer fixtures use the isolated debug package", context.packageName.endsWith(".debug"))
        assertFalse("a running background service must not own these preferences", BackgroundNotificationService.isHosting())
        assertFalse("no pre-existing MainActivity session", TaskProgressForegroundSync.isSessionRunning())
        backup = preferenceNames.associateWith {
            context.getSharedPreferences(it, Context.MODE_PRIVATE).all.toMap()
        }
        preferenceNames.forEach {
            assertTrue(context.getSharedPreferences(it, Context.MODE_PRIVATE).edit().clear().commit())
        }
        assertTrue(context.getSharedPreferences(LocalePreference.PREFERENCES_NAME, Context.MODE_PRIVATE).edit()
            .putString(LocalePreference.KEY, LocalePreference.ENGLISH)
            .putString("launch_behavior", "DEVICE_LIST").commit())
        assertTrue(context.getSharedPreferences("dsh_mobile_island", Context.MODE_PRIVATE).edit()
            .putBoolean("enabled", false).commit())
        // Launch must never import or renew a user's legacy pairings.
        assertTrue(PairedDeviceStore(context).migrateLegacy(emptyList()).isEmpty())
    }

    @After fun restore() {
        try {
            scenario?.close()
            instrumentation.waitForIdleSync()
            if (::backup.isInitialized) assertFalse("the owned Activity session ended before restoring pairings",
                TaskProgressForegroundSync.isSessionRunning())
        } finally {
            scenario = null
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
                assertTrue(edit.commit())
            }
        }
    }

    @Test fun warmAbaCallbacksOnlyNewestRequestMayFallbackAndPendingSurvivesRecreation() {
        scenario = ActivityScenario.launch(MainActivity::class.java)
        var original: MainActivity? = null
        scenario!!.onActivity { activity ->
            original = activity
            val browser = installDeferredBrowser(activity)
            dispatch(activity, ROUTE_A)
            dispatch(activity, ROUTE_B)
            dispatch(activity, ROUTE_A)
            assertEquals("each actual onNewIntent asks the live document to handle its route", 3, browser.evaluations.size)
            assertEquals(listOf(ROUTE_A, ROUTE_B, ROUTE_A), browser.evaluations.map { evaluation ->
                // Parse the actual JS argument so JSON's optional slash escaping is immaterial.
                JSONArray("[" + evaluation.script.substringAfterLast("(").removeSuffix(")") + "]").getString(0)
            })
            assertTrue(browser.loadedUrls.isEmpty())

            browser.evaluations[0].callback.onReceiveValue("false")
            assertTrue("first A must not reload even though the latest route is also A", browser.loadedUrls.isEmpty())
            assertEquals("stale A must not clear the current A request", ROUTE_A, field(activity, "pendingNotificationNavigate"))
            browser.evaluations[1].callback.onReceiveValue("false")
            assertTrue("stale B must not reload", browser.loadedUrls.isEmpty())
            assertEquals(ROUTE_A, field(activity, "pendingNotificationNavigate"))

            browser.evaluations[2].callback.onReceiveValue("false")
            assertEquals("only the newest unhandled request may navigate", listOf(ORIGIN + ROUTE_A), browser.loadedUrls)
            assertEquals("fallback destination is retained until the requested document loads",
                ROUTE_A, field(activity, "pendingNotificationNavigate"))
            assertNull(field(activity, "pendingNotificationDeviceKey"))
            assertLaunchExtrasConsumed(activity)
        }
        scenario!!.recreate()
        scenario!!.onActivity { activity ->
            assertNotSame(original, activity)
            assertNull("the controlled fallback never completed a document", field(activity, "webView"))
            assertEquals("in-flight fallback survives recreation", ROUTE_A, field(activity, "pendingNotificationNavigate"))
            assertNull(field(activity, "pendingNotificationDeviceKey"))
            assertLaunchExtrasConsumed(activity)
        }
    }

    @Test fun handledNewestWarmRequestRetainsDocumentAndOlderCallbackCannotReloadIt() {
        scenario = ActivityScenario.launch(MainActivity::class.java)
        scenario!!.onActivity { activity ->
            val browser = installDeferredBrowser(activity)
            dispatch(activity, ROUTE_A)
            dispatch(activity, ROUTE_B)
            browser.evaluations[1].callback.onReceiveValue("true")
            assertTrue("a handled route keeps the live document", browser.loadedUrls.isEmpty())
            assertNull(field(activity, "pendingNotificationNavigate"))
            browser.evaluations[0].callback.onReceiveValue("false")
            assertTrue("late refusal cannot replace the handled destination", browser.loadedUrls.isEmpty())
            assertNull(field(activity, "pendingNotificationNavigate"))
            assertLaunchExtrasConsumed(activity)
        }
    }

    @Test fun committedTaskDocumentConsumesAfterFrontendRemovesQueryAndWithoutConnectionAttempt() {
        scenario = ActivityScenario.launch(MainActivity::class.java)
        scenario!!.onActivity { activity ->
            val browser = installDeferredBrowser(activity)
            val client = installControlledClient(activity, browser)
            dispatch(activity, ROUTE_A)
            browser.evaluations.single().callback.onReceiveValue("false")
            assertNull("warm fallback has no connection attempt", field(activity, "loadingConnectionAttempt"))
            client.onPageStarted(browser, ORIGIN + ROUTE_A, null)
            browser.currentUrl = ORIGIN + "/"
            client.onPageCommitVisible(browser, ORIGIN + ROUTE_A)
            assertEquals("raw commit starts the independent readiness probe", 2, browser.evaluations.size)
            assertEquals(ROUTE_A, field(activity, "pendingNotificationNavigate"))
            browser.evaluations.last().callback.onReceiveValue("true")
            assertNull("accepted captured document consumes the request despite query removal",
                field(activity, "pendingNotificationNavigate"))
            assertLaunchExtrasConsumed(activity)
        }
    }

    @Test fun supersededDocumentProbeCannotConsumeNewestAbaRequest() {
        scenario = ActivityScenario.launch(MainActivity::class.java)
        scenario!!.onActivity { activity ->
            val browser = installDeferredBrowser(activity)
            val client = installControlledClient(activity, browser)
            dispatch(activity, ROUTE_A)
            browser.evaluations.last().callback.onReceiveValue("false")
            client.onPageStarted(browser, ORIGIN + ROUTE_A, null)
            browser.currentUrl = ORIGIN + "/"
            client.onPageCommitVisible(browser, ORIGIN + ROUTE_A)
            val oldProbe = browser.evaluations.last()
            dispatch(activity, ROUTE_B)
            dispatch(activity, ROUTE_A)
            oldProbe.callback.onReceiveValue("true")
            assertEquals("old accepted-document result cannot clear the newest A", ROUTE_A,
                field(activity, "pendingNotificationNavigate"))
            browser.evaluations.last().callback.onReceiveValue("false")
            client.onPageStarted(browser, ORIGIN + ROUTE_A, null)
            browser.currentUrl = ORIGIN + "/"
            client.onPageCommitVisible(browser, ORIGIN + ROUTE_A)
            browser.evaluations.last().callback.onReceiveValue("true")
            assertNull(field(activity, "pendingNotificationNavigate"))
        }
    }

    @Test fun rejectedColdSourceIsConsumedAndDoesNotReplayOnRecreation() {
        val missingSource = "remote:" + "f".repeat(64)
        scenario = ActivityScenario.launch(navigationIntent(ROUTE_A, missingSource))
        var original: MainActivity? = null
        scenario!!.onActivity { activity ->
            original = activity
            assertNull("a missing source cannot create a browser", field(activity, "webView"))
            assertNull(field(activity, "pendingNotificationNavigate"))
            assertNull(field(activity, "pendingNotificationDeviceKey"))
            assertTrue("the rejected source returns to native setup", field(activity, "showingSetup") as Boolean)
            assertTrue("the initial rejection consumed a navigation generation",
                (field(activity, "notificationNavigationGeneration") as Long) > 0)
            assertLaunchExtrasConsumed(activity)
        }
        scenario!!.recreate()
        scenario!!.onActivity { activity ->
            assertNotSame(original, activity)
            assertNull(field(activity, "webView"))
            assertNull(field(activity, "pendingNotificationNavigate"))
            assertNull(field(activity, "pendingNotificationDeviceKey"))
            assertTrue(field(activity, "showingSetup") as Boolean)
            assertEquals("recreation must not process the rejected launch again", 0L,
                field(activity, "notificationNavigationGeneration"))
            assertLaunchExtrasConsumed(activity)
        }
    }

    @Test fun unhandledPendingRouteSurvivesRecreationAfterLaunchExtrasAreConsumed() {
        scenario = ActivityScenario.launch(navigationIntent(ROUTE_A))
        var original: MainActivity? = null
        scenario!!.onActivity { activity ->
            original = activity
            assertNull("no paired computer means there is no document to consume the route", field(activity, "webView"))
            assertEquals(ROUTE_A, field(activity, "pendingNotificationNavigate"))
            assertLaunchExtrasConsumed(activity)
            val state = Bundle()
            instrumentation.callActivityOnSaveInstanceState(activity, state)
            assertEquals("pending navigation is saved independently of the consumed launch intent", ROUTE_A,
                state.getString("pending_notification_navigate"))
        }
        scenario!!.recreate()
        scenario!!.onActivity { activity ->
            assertNotSame(original, activity)
            assertNull(field(activity, "webView"))
            assertEquals("the saved request remains available for the eventual browser handoff", ROUTE_A,
                field(activity, "pendingNotificationNavigate"))
            assertNull(field(activity, "pendingNotificationDeviceKey"))
            assertLaunchExtrasConsumed(activity)
        }
    }

    private fun dispatch(activity: MainActivity, route: String) {
        // ActivityScenario matches lifecycle events by the launch Intent's filter fields.
        // onNewIntent replaces Activity.intent, so keep that identity for close/recreate.
        val intent = Intent(activity.intent).apply {
            putExtra(NativeBridgePolicy.EXTRA_NOTIFICATION_NAVIGATE, route)
        }
        instrumentation.callActivityOnNewIntent(activity, intent)
        assertLaunchExtrasConsumed(activity)
    }

    private fun navigationIntent(route: String, source: String? = null) = Intent(context, MainActivity::class.java).apply {
        putExtra(NativeBridgePolicy.EXTRA_NOTIFICATION_NAVIGATE, route)
        if (source != null) putExtra(TaskSessionNavigation.EXTRA_DEVICE_KEY, source)
    }

    private fun assertLaunchExtrasConsumed(activity: MainActivity) {
        assertFalse(activity.intent.hasExtra(NativeBridgePolicy.EXTRA_NOTIFICATION_NAVIGATE))
        assertFalse(activity.intent.hasExtra(TaskSessionNavigation.EXTRA_DEVICE_KEY))
    }

    private fun installDeferredBrowser(activity: MainActivity): DeferredBrowser {
        assertNull(field(activity, "webView"))
        val browser = DeferredBrowser(activity)
        setField(activity, "webView", browser)
        setField(activity, "gatewayOrigin", requireNotNull(GatewayOrigin.parse(ORIGIN)))
        return browser
    }

    private fun installControlledClient(activity: MainActivity, browser: DeferredBrowser): SecureWebViewClient {
        val origin = requireNotNull(GatewayOrigin.parse(ORIGIN))
        val client = SecureWebViewClient(
            origin = origin,
            caCertificate = null,
            openExternal = {},
            onBlocked = {},
            onFailure = {},
            onRendererGone = {},
            onTopLevelUrlChanged = { url ->
                val installed = field(activity, "secureWebViewClient") as SecureWebViewClient
                MainActivity::class.java.getDeclaredMethod("captureNotificationDocument", WebView::class.java,
                    GatewayOrigin::class.java, String::class.java, Int::class.javaPrimitiveType).apply { isAccessible = true }
                    .invoke(activity, browser, origin, url, installed.currentDocumentGeneration)
            },
            onLoaded = {},
            onBeforeTopLevelNavigation = {},
            onDocumentCommitVisible = { url, generation ->
                MainActivity::class.java.getDeclaredMethod("inspectNotificationDocument", WebView::class.java,
                    Int::class.javaPrimitiveType, String::class.java).apply { isAccessible = true }
                    .invoke(activity, browser, generation, url)
            },
        )
        setField(activity, "secureWebViewClient", client)
        return client
    }

    /** Only async document responses and fallback loads are controlled; MainActivity owns their decisions. */
    private class DeferredBrowser(context: Context) : WebView(context) {
        data class Evaluation(val script: String, val callback: ValueCallback<String>)
        val evaluations = mutableListOf<Evaluation>()
        val loadedUrls = mutableListOf<String>()
        var currentUrl: String? = null
        override fun getUrl(): String? = currentUrl
        override fun evaluateJavascript(script: String, resultCallback: ValueCallback<String>?) {
            evaluations += Evaluation(script, requireNotNull(resultCallback))
        }
        override fun loadUrl(url: String) { loadedUrls += url; currentUrl = url }
    }

    private fun field(activity: MainActivity, name: String): Any? =
        MainActivity::class.java.getDeclaredField(name).apply { isAccessible = true }.get(activity)

    private fun setField(activity: MainActivity, name: String, value: Any?) {
        MainActivity::class.java.getDeclaredField(name).apply { isAccessible = true }.set(activity, value)
    }

    private companion object {
        const val ORIGIN = "https://task-navigation.example.com"
        const val ROUTE_A = "/?dsh-session=QQ"
        const val ROUTE_B = "/?dsh-session=Qg"
    }
}
