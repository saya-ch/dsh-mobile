package io.github.sayach.dshmobile

import android.app.Application
import android.webkit.CookieManager
import com.xiaomi.mipush.sdk.MiPushClient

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
        // MiPush registers only in the main process and only when the build
        // carries credentials from the Xiaomi console; otherwise it is inert.
        if (Application.getProcessName() == packageName &&
            BuildConfig.MIPUSH_APP_ID.isNotEmpty() && BuildConfig.MIPUSH_APP_KEY.isNotEmpty()
        ) {
            MiPushClient.registerPush(this, BuildConfig.MIPUSH_APP_ID, BuildConfig.MIPUSH_APP_KEY)
        }
    }
}
