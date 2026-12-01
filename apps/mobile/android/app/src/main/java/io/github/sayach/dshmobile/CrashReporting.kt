package io.github.sayach.dshmobile

import android.app.Application
import android.content.Context
import android.util.Log
import io.sentry.SentryOptions
import io.sentry.android.core.SentryAndroid
import io.sentry.protocol.Device

/**
 * Anonymous crash reporting for the App.
 *
 * Only an error's stack leaves the device. This client holds pairing tokens, a
 * paired computer's addresses and the user's DSH sessions, so the SDK is set up
 * to collect nothing beyond the report itself:
 *
 * - `isSendDefaultPii = false` keeps the IP address, the OS user name and any
 *   inferred identifier out of events.
 * - `isAttachScreenshot` and `isAttachViewHierarchy` are switched off explicitly
 *   rather than relied on to default off; either one would transmit the screen
 *   or the whole view tree, which is user content.
 * - `maxRequestBodySize` is `NONE` so no HTTP body can be attached.
 * - `dataCollection` is deliberately left unset. In this SDK line, setting any
 *   one of its fields makes every omitted field fall back to a default that
 *   collects, so configuring it here would collect more than leaving it alone.
 *
 * The aggregate `io.sentry:sentry-android` artifact is not used: it also brings
 * in Session Replay, which records the screen, and the NDK module, which would
 * add native libraries to the compatibility APK.
 *
 * Reporting must never stop the App from starting, so a failed initialization
 * leaves crash handling as it was.
 */
internal object CrashReporting {
    /** Shared with the plugin and the Windows client; `environment` separates them. */
    private const val DSN = "https://9e543dc9a0a764badc47bc825d9bb79e@o4512522079961088.ingest.us.sentry.io/4512522504765440"

    /** Report source tag; the other two clients send `plugin` and `windows`. */
    private const val ENVIRONMENT = "android"
    private const val PREFERENCES = "crash_reporting"
    private const val ENABLED_KEY = "enabled"
    private const val TAG = "CrashReporting"

    /**
     * Breadcrumb categories that only name what happened.
     *
     * Anything else — navigation, system events, network changes, exceptions —
     * carries a URL, a title or the failure's own text, which is the material
     * this client must not send.
     */
    private val KEPT_BREADCRUMB_CATEGORIES = setOf(
        "app.lifecycle",
        "app.component",
    )

    /** Whether anonymous crash reporting is on. On by default, as before the switch existed. */
    internal fun isEnabled(context: Context): Boolean =
        context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).getBoolean(ENABLED_KEY, true)

    /**
     * Turn anonymous crash reporting on or off for future launches.
     *
     * The change takes effect on the next launch: the SDK is installed during
     * application startup, before a settings screen can exist.
     */
    internal fun setEnabled(context: Context, enabled: Boolean) {
        context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
            .edit().putBoolean(ENABLED_KEY, enabled).apply()
    }

    /** Install crash reporting before any other startup work. */
    fun install(application: Application) {
        if (!isEnabled(application)) return
        try {
            SentryAndroid.init(application) { options ->
                options.dsn = DSN
                options.environment = ENVIRONMENT
                // No performance sampling. A trace is not an error stack, and
                // the promise made to users is that only a failure is reported;
                // leaving a rate above zero would let the SDK sample Activity
                // transitions and other transactions on its own.
                options.tracesSampleRate = 0.0
                // Deprecated in favour of `dataCollection`, but still the only
                // switch that applies while `dataCollection` is unset, which is
                // exactly the state chosen above.
                @Suppress("DEPRECATION")
                options.isSendDefaultPii = false
                options.isAttachScreenshot = false
                options.isAttachViewHierarchy = false
                options.maxRequestBodySize = SentryOptions.RequestSize.NONE
                // The SDK enables interaction breadcrumbs by default. They record
                // what the user touched, which is the one thing this client must
                // not send, so the default is turned off rather than trusted.
                // These are setters rather than properties: the Kotlin property
                // names collide with private fields on the Java classes.
                options.setEnableUserInteractionBreadcrumbs(false)
                options.setEnableActivityLifecycleBreadcrumbs(false)
                // Activity lifecycle tracing produces performance transactions
                // rather than an error stack, which is more than this client
                // reports; the brief asks for errors only.
                options.setEnableAutoActivityLifecycleTracing(false)
                // Device context describes the phone rather than the failure:
                // battery, storage, memory, orientation and whether it is
                // rooted. None of it is needed to read a stack.
                options.setCollectAdditionalContext(false)
                options.setEnableRootCheck(false)
                // The SDK otherwise fills `server_name` from the device hostname,
                // which is the same machine name the Windows client strips.
                options.isAttachServerName = false
                // Session health is aggregate usage rather than an error stack;
                // the integration brief limits reporting to errors.
                options.isEnableAutoSessionTracking = false
                options.setBeforeBreadcrumb { breadcrumb, _ ->
                    // A breadcrumb's data is a view id, a URL or the user's own
                    // text; none of it can be reviewed before it leaves the
                    // device, so anything carrying a payload is dropped. The
                    // message is free text too — an `exception` breadcrumb
                    // carries the failure's own text — so only the lifecycle and
                    // component breadcrumbs that name what happened survive.
                    val category = breadcrumb.category ?: ""
                    if (!breadcrumb.data.isNullOrEmpty()) return@setBeforeBreadcrumb null
                    if (category !in KEPT_BREADCRUMB_CATEGORIES) return@setBeforeBreadcrumb null
                    breadcrumb
                }
                options.setBeforeSend { event, _ ->
                    // The SDK attaches a persistent anonymous installation id to
                    // every event, and it arrives on two paths: `user.id` and
                    // `contexts.device.id`. Both survive across crashes, so they
                    // would link every failure this device ever had.
                    event.user = null
                    // The device block carries the same installation id, plus the
                    // model, chipset, screen and locale. Replacing it with an
                    // empty one is the only way to drop it: the SDK exposes a
                    // setter that rejects null and no remove.
                    event.contexts.setDevice(Device())
                    event.request?.let { request ->
                        request.data = null
                        request.cookies = null
                        request.headers = null
                    }
                    event
                }
            }
        } catch (error: Throwable) {
            // A reporting client that cannot start must not stop the App, but a
            // silent failure would make "no reports" indistinguishable from
            // "reporting never started".
            Log.e(TAG, "crash reporting could not start; the App continues without it", error)
        }
    }
}
