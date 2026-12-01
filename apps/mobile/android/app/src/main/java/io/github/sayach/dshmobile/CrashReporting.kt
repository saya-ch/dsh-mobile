package io.github.sayach.dshmobile

import android.app.Application
import android.content.Context
import android.util.Log
import io.sentry.SentryOptions
import io.sentry.android.core.SentryAndroid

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
                // The same shape the plugin and the Windows client use, so one
                // release reads as one line in the project rather than the
                // SDK's own `package@name+code` form.
                options.release = "dsh-mobile-android@${BuildConfig.VERSION_NAME}"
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
                options.setBeforeBreadcrumb { _, _ ->
                    // Every breadcrumb this SDK produces carries something this
                    // client must not send: an Activity name, an orientation, a
                    // system event payload. The one category that names only what
                    // happened (`app.lifecycle`) still carries its state in the
                    // `data` bag, so a category whitelist would have kept nothing
                    // while looking like it kept something. The trail is dropped
                    // outright, which is what "only an error's stack" means.
                    null
                }
                options.setBeforeSend { event, _ ->
                    // The SDK attaches a persistent anonymous installation id to
                    // every event, and it arrives on two paths: `user.id` and
                    // `contexts.device.id`. Both survive across crashes, so they
                    // would link every failure this device ever had.
                    event.user = null
                    // The device block carries the same installation id, plus the
                    // model, chipset, screen and locale. `remove` is used rather
                    // than an empty `Device` so the payload has no `device` key
                    // at all instead of an empty object.
                    event.contexts.remove("device")
                    // An ANR event is built from a thread dump, and every native
                    // frame carries the mapped file's absolute path — the APK and
                    // the loaded libraries under `/data/app/~~<install-id>==`.
                    // The Windows client drops the same field for the same reason.
                    event.debugMeta = null
                    event.request?.let { request ->
                        request.data = null
                        request.cookies = null
                        request.headers = null
                    }
                    // An IO failure quotes the whole path, and that path carries
                    // the account name of the device's owner. The plugin and the
                    // Windows client reduce one to its file name; this one does
                    // the same so the three agree on what may leave.
                    event.exceptions?.forEach { exception ->
                        exception.value?.let { exception.value = redactLocalPaths(it) }
                    }
                    // Device fingerprints the SDK adds regardless of
                    // `setCollectAdditionalContext`: the kernel build string and
                    // the installer that shipped the App.
                    event.contexts.operatingSystem?.kernelVersion = null
                    event.tags?.remove("installerStore")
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

    /**
     * Reduce every local path in a piece of text to its file name, and take the
     * credential out of any URL.
     *
     * An IO failure quotes the whole path. On Android that is usually a path
     * under the app's own sandbox, which names no person — but a user-selected
     * file or a shared location can carry the account name, and the other two
     * clients strip it, so this one does too. The home rule runs first and
     * allows spaces, because an account name may contain one and the general
     * rules stop at whitespace.
     */
    internal fun redactLocalPaths(value: String): String =
        value
            // A `file://` URL names a module by its absolute path and still
            // identifies it by file name, so it is reduced rather than replaced.
            // It has to come before the generic URL rule, which would lose that.
            // Spaces are allowed because a directory may contain one.
            .replace(FILE_URL) { basename(stripQuery(it.value)) }
            // Any other URL keeps its endpoint but loses the query string and
            // fragment: that is where a pairing token travels, and a rejected
            // handshake quotes the whole URL.
            .replace(URL) { stripQuery(it.value) }
            .replace(HOME_PATH) { match ->
                // With nothing below the account directory the file name *is*
                // the account name, so there is no last segment worth keeping.
                val rest = match.groupValues[1].trimEnd('/', '\\')
                if (rest.contains('/') || rest.contains('\\')) basename(rest) else "[user]"
            }
            .replace(LOCAL_PATH) { basename(it.value) }

    /**
     * Everything before the query string or fragment.
     *
     * A URL is cut as text rather than parsed. The authority may be an IPv6
     * literal in brackets, and the path may carry brackets or parentheses; a
     * pattern that stopped at those would leave `?token=…` outside the match.
     */
    private fun stripQuery(url: String): String = url.substringBefore('?').substringBefore('#')

    private fun basename(path: String): String =
        path.trimEnd('/', '\\').substringAfterLast('/').substringAfterLast('\\')

    /**
     * A URL of any scheme.
     *
     * Android quotes more than http: a document access raises a
     * `content://…` URI, and a socket failure names the `ws://` endpoint. Only
     * whitespace and a quote end it — a bracket does not, because an IPv6
     * authority starts with one.
     */
    private val URL =
        Regex("""[A-Za-z][A-Za-z0-9+.\-]*://[^\s"']*""", RegexOption.IGNORE_CASE)

    /** A `file://` URL. Spaces are allowed because a directory may contain one. */
    private val FILE_URL = Regex("""file://[^\r\n"']*""", RegexOption.IGNORE_CASE)

    /**
     * A path under a home, app or shared-storage directory.
     *
     * These are the directories on Android that can carry a person's name: the
     * shared storage volume, and the app's own sandbox under `/data`. Matched
     * case-insensitively, because a Windows path is not case-sensitive and a
     * lower-case `users` is still an account directory.
     */
    private val HOME_PATH = Regex(
        """(?:[A-Za-z]:[\\/]Users[\\/]|/home/|/Users/|/root/|/data/|/storage/|/sdcard/)([^\r\n'"()\[\]]*)""",
        RegexOption.IGNORE_CASE,
    )

    /**
     * A Windows drive path or a UNC path.
     *
     * The lookbehind keeps the rule from starting mid-token: without it the
     * `s:/` inside `https://`, the `t:/` inside `content://` or the `p:/` inside
     * `ftp://` reads as a drive, and the URL is mangled into broken text that
     * still carries its query string.
     */
    private val LOCAL_PATH =
        Regex("""(?<![A-Za-z0-9])(?:[A-Za-z]:[\\/]|\\\\)[^\r\n'"()\[\]]*""")
}
