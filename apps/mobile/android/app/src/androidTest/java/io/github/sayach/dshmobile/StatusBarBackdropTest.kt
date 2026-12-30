package io.github.sayach.dshmobile

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.view.ViewGroup
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

@RunWith(AndroidJUnit4::class)
class StatusBarBackdropTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val base = Color.rgb(100, 150, 200)
    private val sidebar = Color.rgb(20, 40, 60)
    private val scrim = Color.rgb(50, 75, 100)

    @Test fun drawerChangesReachNativeBridgeWithoutChangingPageColor() {
        assumeTrue("consumer fixtures use the isolated debug package", context.packageName.endsWith(".debug"))
        assertFalse(BackgroundNotificationService.isHosting())
        assertFalse(TaskProgressForegroundSync.isSessionRunning())
        // Keep the debug profile intact and prevent cold-start recovery from connecting to a Host.
        val preferences = context.getSharedPreferences(LocalePreference.PREFERENCES_NAME, Context.MODE_PRIVATE)
        assertFalse(preferences.contains("gateway_origin") || preferences.contains("remote_gateway_origin"))
        assertEquals(CredentialRead.Absent, PairedDeviceStore(context).read())
        assertNull(TaskProgressWidgetStore(context).load())

        val origin = requireNotNull(GatewayOrigin.parse("https://status-bar.invalid"))
        val events = LinkedBlockingQueue<Pair<Int, StatusBarDrawer?>>()
        val scenario = ActivityScenario.launch(MainActivity::class.java)
        var browser: WebView? = null
        var bridge: NativeBridge? = null
        try {
            scenario.onActivity { activity ->
                val view = WebView(activity)
                browser = view
                view.settings.javaScriptEnabled = true
                view.settings.blockNetworkLoads = true
                val matchParent = ViewGroup.LayoutParams.MATCH_PARENT
                activity.addContentView(view, ViewGroup.LayoutParams(matchParent, matchParent))
                val native = NativeBridge(activity, view, origin)
                bridge = native
                native.onPageBackgroundColor = { color, drawer -> events.add(color to drawer) }
                view.webViewClient = object : WebViewClient() {
                    override fun onPageFinished(view: WebView, url: String) {
                        if (GatewayUrlPolicy.isSameOrigin(origin, url)) native.injectPage()
                    }
                }
                assertTrue(native.install())
                view.loadDataWithBaseURL(origin.serialized + "/", PAGE, "text/html", "UTF-8", origin.serialized + "/")
            }

            fun next(state: String, mutation: String? = null): StatusBarDrawer? {
                if (mutation != null) scenario.onActivity { requireNotNull(browser).evaluateJavascript(mutation, null) }
                val event = checkNotNull(events.poll(10, TimeUnit.SECONDS)) { "No page.background for $state" }
                assertEquals(state, base, event.first)
                return event.second
            }

            assertNull(next("initial"))
            val open = requireNotNull(next("sidebar", "document.querySelector('aside').dataset.open = 'true'"))
            assertEquals(sidebar, open.color)
            assertEquals(0.5f, open.fraction, 0.001f)
            assertEquals(scrim, open.scrimColor)
            assertNull(next("closed", "document.querySelector('aside').dataset.open = 'false'"))
            val legacy = requireNotNull(next("drawer", "document.querySelector('.dshm-drawer').dataset.open = 'true'"))
            assertEquals(Color.rgb(80, 60, 40), legacy.color)
            assertEquals(0.25f, legacy.fraction, 0.001f)
            assertEquals(scrim, legacy.scrimColor)
            assertNull(next("wide", "document.querySelector('.dshm-shell').dataset.dshmWide = '1'"))
            val reopened = requireNotNull(next("reopened", "document.querySelector('.dshm-shell').dataset.dshmWide = '0'"))
            assertEquals(Color.rgb(80, 60, 40), reopened.color)
            assertEquals(0.25f, reopened.fraction, 0.001f)
            assertNull(next("removed", "document.querySelector('.dshm-drawer').remove()"))
        } finally {
            try {
                scenario.onActivity {
                    bridge?.dispose()
                    browser?.let { view ->
                        (view.parent as? ViewGroup)?.removeView(view)
                        view.destroy()
                    }
                }
            } finally {
                scenario.close()
            }
        }
    }

    @Test fun backdropDrawsBothSurfacesAndClearsTheSplitOnClose() {
        instrumentation.runOnMainSync {
            val backdrop = StatusBarBackdrop(context)
            backdrop.layout(0, 0, 100, 8)
            val bitmap = Bitmap.createBitmap(100, 8, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(bitmap)
            backdrop.update(base, StatusBarDrawer(sidebar, 0.25f, scrim))
            backdrop.draw(canvas)
            assertEquals(sidebar, bitmap.getPixel(24, 4))
            assertEquals(scrim, bitmap.getPixel(25, 4))
            backdrop.setHorizontalInsets(10, 10)
            backdrop.update(base, StatusBarDrawer(sidebar, 0.25f, scrim))
            backdrop.draw(canvas)
            assertEquals(sidebar, bitmap.getPixel(5, 4))
            assertEquals(sidebar, bitmap.getPixel(29, 4))
            assertEquals(scrim, bitmap.getPixel(30, 4))
            backdrop.update(base, StatusBarDrawer(sidebar, 1f, scrim))
            backdrop.draw(canvas)
            assertEquals(sidebar, bitmap.getPixel(95, 4))
            backdrop.setHorizontalInsets(0, 0)
            backdrop.update(base, null)
            backdrop.draw(canvas)
            assertEquals(base, bitmap.getPixel(24, 4))
            assertEquals(base, bitmap.getPixel(25, 4))
            assertEquals(base, bitmap.getPixel(95, 4))
        }
    }

    private companion object {
        val PAGE = """
            <!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
            <style>
              body { margin: 0; background: rgb(100, 150, 200); }
              .dshm-scrim { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.5); }
              [data-open=false] { display: none; }
              [data-dsh-mobile-sidebar-root] { width: 50vw; height: 100vh; background: rgb(20, 40, 60); }
              .dshm-drawer { width: 25vw; height: 100vh; background: rgb(80, 60, 40); }
            </style>
            <main class="dshm-shell" data-dshm-wide="0">
              <div class="dshm-scrim" data-open="true"></div>
              <aside data-dsh-mobile-sidebar data-open="false"><div data-dsh-mobile-sidebar-root></div></aside>
              <div class="dshm-drawer" data-open="false"></div>
            </main>
        """.trimIndent()
    }
}
