package io.github.sayach.dshmobile

import android.app.Application
import android.webkit.CookieManager

/** Owns pending platform cookie writes across Activity replacement. */
internal class MobileApplication : Application() {
    val sessionCookieInstaller = NativeSessionCookieInstaller<String, NativeSessionCookieWrite>(
        write = { _, cookie, done -> CookieManager.getInstance().setCookie(cookie.origin, cookie.value) { done(it) } },
        flush = { CookieManager.getInstance().flush() },
    )

    override fun onCreate() {
        super.onCreate()
        // Before any Activity, so a failure while opening the first screen is
        // still reported.
        CrashReporting.install(this)
        // The widget is passive: this is what keeps it fresh without a service.
        TaskProgressPolling.schedule(this)
        // Temporary differential probe (debug only): compare AOSP with HyperOS.
        if (BuildConfig.DEBUG) TaskProgressLiveUpdate.probe(this)
    }
}
