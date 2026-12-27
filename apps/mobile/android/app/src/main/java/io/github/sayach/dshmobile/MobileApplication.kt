package io.github.sayach.dshmobile

import android.app.Application
import android.os.Handler
import android.os.Looper
import android.webkit.CookieManager
import java.util.concurrent.Executors

/** Owns pending platform cookie writes across Activity replacement. */
internal class MobileApplication : Application() {
    private val cookieFlushExecutor = Executors.newSingleThreadExecutor { task ->
        Thread(task, "dsh-cookie-flush").apply { isDaemon = true }
    }
    private val mainHandler = Handler(Looper.getMainLooper())

    /** `CookieManager.flush` blocks on disk I/O, so it must not run on the UI thread. */
    fun flushCookiesAsync(finished: (Throwable?) -> Unit = {}) {
        cookieFlushExecutor.execute {
            val failure = try { CookieManager.getInstance().flush(); null } catch (error: Exception) { error }
            mainHandler.post { finished(failure) }
        }
    }

    val sessionCookieInstaller = NativeSessionCookieInstaller<String, NativeSessionCookieWrite>(
        write = { _, cookie, done -> CookieManager.getInstance().setCookie(cookie.origin, cookie.value) { done(it) } },
        flush = { CookieManager.getInstance().flush() },
        runFlush = { _, finished -> flushCookiesAsync(finished) },
    )

    override fun onCreate() {
        super.onCreate()
        // Before any Activity, so a failure while opening the first screen is
        // still reported.
        CrashReporting.install(this)
        TaskProgressForegroundSync.install(this)
        // The widget is passive: this is what keeps it fresh without a service.
        TaskProgressPolling.schedule(this)

    }
}
