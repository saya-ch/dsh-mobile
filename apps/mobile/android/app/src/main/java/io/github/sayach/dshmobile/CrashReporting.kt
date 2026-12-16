package io.github.sayach.dshmobile

import android.app.Application
import android.content.Context
import android.util.Log
import io.sentry.SentryEvent
import io.sentry.SentryOptions
import io.sentry.android.core.SentryAndroid
import io.sentry.android.core.SentryAndroidOptions
import io.sentry.protocol.DebugMeta
import io.sentry.protocol.SentryStackFrame
import io.sentry.protocol.SentryTransaction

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

    /** Marker written over a URL that cannot be reduced to an endpoint. */
    private const val REDACTED_URL = "[redacted-url]"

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
            SentryAndroid.init(application) { options -> configureOptions(options) }
        } catch (error: Throwable) {
            // A reporting client that cannot start must not stop the App, but a
            // silent failure would make "no reports" indistinguishable from
            // "reporting never started".
            Log.e(TAG, "crash reporting could not start; the App continues without it", error)
        }
    }

    /**
     * Every setting this client makes on the SDK.
     *
     * It is a function of its own so the JVM tests can build the options, read
     * the hooks back and run them: `SentryOptions` stores a hook in a plain
     * field, so a second registration would silently replace the first, and
     * nothing in the SDK's configuration alone would show that.
     */
    internal fun configureOptions(options: SentryAndroidOptions) {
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
        // which is the same machine name the Windows client strips. The
        // switch only stops the SDK from collecting it; a value set
        // explicitly on the scope still arrives, so `scrubEvent` clears
        // the field as well.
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
        options.setBeforeSend { event, _ -> scrubEvent(event) }
        // No transaction may reach the wire, whatever the sampling rate
        // above is set to. A transaction is named after the request it
        // measured and its spans are described by the same URL, so a
        // rate above zero without span scrubbing would send a gateway
        // URL — pairing token included — to Sentry. The Windows client
        // scrubs each transaction field by field (`CrashReporting.cs`,
        // `ScrubTransaction`); this SDK's `SentrySpan` is immutable apart
        // from its data map, so the same scrub would have to rebuild
        // every span, and it would be dead code while nothing is
        // sampled. Dropping the transaction keeps the promise enforced
        // by construction rather than by the rate.
        options.setBeforeSendTransaction { transaction, _ -> scrubTransaction(transaction) }
    }

    /**
     * The one place an event is reduced before it leaves the device.
     *
     * Kept out of the `BeforeSend` hook so the JVM tests can exercise it: every
     * rule below decides whether an account name, a machine name or a pairing
     * token leaves the phone, and none of that is visible from the SDK's
     * configuration alone. The Windows client applies the same rules in
     * `CrashReporting.cs` `Scrub`.
     */
    internal fun scrubEvent(event: SentryEvent): SentryEvent {
        // The SDK attaches a persistent anonymous installation id to every
        // event, and it arrives on two paths: `user.id` and `contexts.device.id`.
        // Both survive across crashes, so they would link every failure this
        // device ever had.
        event.user = null
        // `isAttachServerName` stops the SDK from filling this from the device
        // host name, but a value set explicitly on the scope would still arrive.
        // Clearing the field is what "the server name is not sent" means, and it
        // is what the Windows client does (`CrashReporting.cs` `Scrub`).
        event.serverName = null
        // `message.formatted` quotes the same IO failure the exception value
        // does, and `params` carry its arguments, so a gateway URL quoted in
        // either would travel with the pairing token intact. Both get the same
        // path-and-URL rule the exception value uses — one rule for one kind
        // of information. `redactLocalPaths` already passes every URL it finds
        // through `redactUrl`, so a single call is the "paths + URLs"
        // composition: a whole-string `redactUrl` here would replace plain
        // text with `[redacted-url]` instead of scrubbing it.
        event.message?.let { message ->
            message.formatted?.let { message.formatted = redactLocalPaths(it) }
            // The unformatted template names no URL today, but it is the same
            // free-text slot on the same wire object, so it gets the same rule
            // rather than becoming the one slot filled differently tomorrow.
            message.message?.let { message.message = redactLocalPaths(it) }
            message.params?.let { params -> message.params = params.map { redactLocalPaths(it) } }
        }
        // The transaction name is a route or an operation, but the SDK fills
        // it from the request when it knows one — `GET https://host/pair?...`
        // — so it gets the same rule. A plain route or operation name carries
        // neither a path nor a URL and passes through unchanged.
        event.transaction?.let { event.transaction = redactLocalPaths(it) }
        // The device block carries the same installation id, plus the model,
        // chipset, screen and locale. `remove` is used rather than an empty
        // `Device` so the payload has no `device` key at all instead of an
        // empty object.
        event.contexts.remove("device")
        // `debug_meta` holds the mapping images. It is NOT dropped wholesale:
        // the proguard image carries the UUID the release's R8 mapping was
        // uploaded under, and without it a release stack reads as obfuscated
        // names that nobody can resolve. The UUID is not personal data — it
        // identifies a build, not a person — so it stays. What is reduced is
        // the path: a native image's `code_file` is the loaded library's
        // absolute path under `/data/app/~~<install-id>==`, and that install
        // id is a random per-installation hash, which is exactly the link
        // between two events that clearing `user.id` and `device.id` is meant
        // to break. `scrubDebugMeta` reduces it to the file name and keeps the
        // image; the proguard image names no path and is left as built.
        scrubDebugMeta(event.debugMeta)
        event.request?.let { request ->
            request.data = null
            request.cookies = null
            request.headers = null
            // The two bags the SDK can also fill; the Windows client clears
            // them with the rest of the request (`CrashReporting.cs`
            // `ScrubRequest`).
            request.envs = null
            request.others = null
            // The query string and the fragment are where a gateway URL carries
            // its pairing token, and the authority is where it carries a
            // `user:pass@` credential. The endpoint stays: it names what failed.
            request.queryString = null
            request.fragment = null
            request.url?.let { request.url = redactUrl(it) }
            // `method` is usually a bare verb, but a client may record
            // `GET https://host/pair?token=…` here, and `apiTarget` names the
            // endpoint the same way `url` does. Only the URL-looking tokens
            // are cut: a whole-string `redactUrl` would replace a bare `GET`
            // with `[redacted-url]`, and the verb is what says which call
            // failed.
            request.method?.let { request.method = scrubUrlTokens(it) }
            request.apiTarget?.let { request.apiTarget = scrubUrlTokens(it) }
        }
        // An IO failure quotes the whole path, and that path carries the account
        // name of the device's owner. The plugin and the Windows client reduce
        // one to its file name; this one does the same so the three agree on
        // what may leave. A URL inside the message loses its query, fragment and
        // credentials on the same pass.
        event.exceptions?.forEach { exception ->
            exception.value?.let { exception.value = redactLocalPaths(it) }
            // `mechanism.data` is a free-form bag describing the failure —
            // handler names, signal numbers, but also quoted paths or URLs.
            // Only the String values are scrubbed, with the same path-and-URL
            // rule; numbers, booleans and nested structures are not text and
            // travel as they are. The map is replaced rather than mutated so
            // an immutable map cannot throw.
            exception.mechanism?.let { mechanism ->
                mechanism.data?.let { data ->
                    mechanism.data = data.mapValues { (_, value) ->
                        if (value is String) redactLocalPaths(value) else value
                    }
                }
            }
            // A crash stack names its source file the same way an ANR thread
            // dump does, and the Windows client scrubs both
            // (`CrashReporting.cs` `ScrubExceptionPaths`).
            scrubFrames(exception.stacktrace?.frames)
        }
        // An ANR event carries the failing thread and its dump here rather than
        // in `exceptions`; without this the one event that is nothing but frames
        // would keep their absolute paths.
        event.threads?.forEach { thread ->
            // An ANR names its threads, and a thread spawned for a download or
            // a pairing attempt may carry the file or the URL it works on in
            // that name. A plain `main` or `RenderThread` carries neither and
            // passes through unchanged.
            thread.name?.let { thread.name = redactLocalPaths(it) }
            scrubFrames(thread.stacktrace?.frames)
        }
        // Device fingerprints the SDK adds regardless of
        // `setCollectAdditionalContext`: the kernel build string, the ROM build
        // (`RMX5061_15.0.1.424(EX01)` names a device model), the installer that
        // shipped the App, and whether it was side-loaded. The last two also
        // arrive as tags, which is why both the context and the tag go.
        event.contexts.operatingSystem?.kernelVersion = null
        event.contexts.operatingSystem?.build = null
        // `raw_description` is the same device fingerprint in the vendor's own
        // words (`Android 15 (RMX5061_…)`). The structured `name` and `version`
        // above stay, because they say what ran without naming the device.
        event.contexts.operatingSystem?.rawDescription = null
        // The trace context describes the request the failing span belonged
        // to. `description` names its endpoint the way `request.url` does, and
        // `data` is a free-form bag like `mechanism.data`. The description is
        // cut token-wise so an operation name without a URL survives; each
        // String data value gets the path-and-URL rule, and anything else
        // travels as it is.
        event.contexts.trace?.let { trace ->
            trace.description?.let { trace.description = scrubUrlTokens(it) }
            trace.data?.entries?.toList()?.forEach { (key, value) ->
                if (value is String) trace.setData(key, redactLocalPaths(value))
            }
        }
        // Free-form extras the SDK or the App attached. String values quote
        // whatever was formatted into them — paths, URLs — so they get the
        // same rule; anything else is not text and travels as it is. The live
        // map is written through `setExtra` over a snapshot, so iteration
        // cannot throw.
        event.extras?.entries?.toList()?.forEach { (key, value) ->
            if (value is String) event.setExtra(key, redactLocalPaths(value))
        }
        event.tags?.remove("installerStore")
        event.tags?.remove("isSideLoaded")
        return event
    }

    /**
     * Reduce the paths a stack frame quotes to file names.
     *
     * Three fields can name a path, and the SDK fills a different one
     * depending on the frame:
     *
     * - `filename` and `abs_path` are set for a managed frame and for the
     *   Java frame of a thread dump.
     * - `package` is set for a **native** frame and holds the mapped file's
     *   full path — `/data/app/~~<install-id>==/…/lib/arm64/libiroh.so` — which
     *   is a per-installation random hash. This App ships a Rust/JNI library,
     *   so an ANR caught in an iroh thread lands in exactly this field.
     * - `module` is a class or library name and names no path, but it is
     *   reduced as well so one rule covers every field the SDK may fill.
     *
     * The Windows client scrubs the first two (`CrashReporting.cs`
     * `ScrubFrames`); it has no native frame, so it has no `package` to
     * scrub.
     */
    private fun scrubFrames(frames: List<SentryStackFrame>?) {
        if (frames == null) return
        for (frame in frames) {
            frame.filename?.let { frame.filename = redactLocalPaths(it) }
            frame.absPath?.let { frame.absPath = redactLocalPaths(it) }
            // The mapped file's path, reduced to its file name so the frame
            // still says which library it is in.
            frame.`package`?.let { frame.`package` = redactLocalPaths(it) }
            frame.module?.let { frame.module = redactLocalPaths(it) }
            // The remaining text slots quote what the frame ran: the function
            // and symbol names the SDK resolved, and the source line itself.
            // A dotted identifier (`java.lang`, `onCreate`) carries no path
            // and passes through unchanged; a quoted path or URL is reduced
            // with the same rule as the file name above.
            frame.function?.let { frame.function = redactLocalPaths(it) }
            frame.rawFunction?.let { frame.rawFunction = redactLocalPaths(it) }
            frame.symbol?.let { frame.symbol = redactLocalPaths(it) }
            frame.contextLine?.let { frame.contextLine = redactLocalPaths(it) }
            // Locals the runtime captured. Only String values are scrubbed; a
            // number or a nested structure is not a path and travels as it is.
            frame.vars?.let { vars ->
                frame.vars = vars.mapValues { (_, value) ->
                    if (value is String) redactLocalPaths(value) else value
                }
            }
        }
    }

    /**
     * Reduce the paths the mapping images name, and keep each image's identity.
     *
     * An event from this client can carry two kinds of image, and they need
     * different treatment:
     *
     * - The **proguard** image is built by the SDK from the manifest's
     *   `io.sentry.proguard-uuid` and holds only `type` and `uuid`:
     *   `ApplicationExitInfoEventProcessor.createProguardDebugImage` sets
     *   nothing else, and `DebugMeta.buildDebugMeta` copies it in. It names no
     *   path, so there is nothing here to reduce, and it is left exactly as
     *   the SDK built it. **This function is not what keeps the UUID.** The
     *   UUID survives because `scrubEvent` no longer drops `debug_meta` as a
     *   whole; dropping the block was what lost the mapping.
     * - The **elf** image is built from an ANR thread dump
     *   (`ThreadDumpParser`), and its `code_file` is the mapped library's
     *   full path — `/data/app/~~<install-id>==/…/lib/arm64/libiroh.so`. That
     *   hash is random per installation, so it is the same cross-event link
     *   that clearing `user.id` and `device.id` exists to break.
     *
     * The path is reduced to its file name rather than dropped. `code_file`
     * is a required field of a native debug image, so clearing it would leave
     * an image the server flags as missing an attribute; the file name still
     * says which library the image is, and the `debug_id` / `code_id` used to
     * match it are untouched. This is the same rule `scrubFrames` applies to
     * a native frame's `package`, which names the same file — one rule for
     * one kind of information, on both paths.
     *
     * `debug_file` is reduced the same way. The SDK does not fill it on
     * Android, but a value written there by a future integration would be the
     * build machine's symbol path, and reducing it costs nothing.
     *
     * The Windows client drops its debug images outright
     * (`CrashReporting.cs` `Scrub`). That is right there and wrong here: its
     * `code_file` is a DLL path on the user's own machine, its `debug_file` is
     * the builder's PDB path, and it ships no mapping whose UUID must survive.
     */
    private fun scrubDebugMeta(debugMeta: DebugMeta?) {
        val images = debugMeta?.images ?: return
        for (image in images) {
            image.codeFile?.let { image.codeFile = redactLocalPaths(it) }
            image.debugFile?.let { image.debugFile = redactLocalPaths(it) }
        }
    }

    /**
     * Drop a performance transaction instead of sanitising it.
     *
     * This is the guard that keeps "only an error's stack leaves the device" an
     * invariant rather than a property of `tracesSampleRate`. A transaction is
     * named after the request it measured, and each span is described by the
     * same URL, so a raised rate would send a gateway URL and its pairing token
     * unless every span were rebuilt; the SDK's `SentrySpan` offers no setter
     * for a description or for a single data key, so the Windows client's
     * per-span scrub (`CrashReporting.cs` `ScrubSpan`) cannot be applied in
     * place. No transaction is sampled today, so this drops nothing in normal
     * operation — it only makes a future sampling change unable to leak.
     */
    internal fun scrubTransaction(
        @Suppress("UNUSED_PARAMETER") transaction: SentryTransaction?,
    ): SentryTransaction? = null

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
            // Any other URL keeps its endpoint but loses the query string, the
            // fragment and any `user:pass@` credential: that is where a pairing
            // token travels, and a rejected handshake quotes the whole URL.
            .replace(URL) { redactUrl(it.value) }
            .replace(HOME_PATH) { match ->
                // With nothing below the account directory the file name *is*
                // the account name, so there is no last segment worth keeping.
                val rest = match.groupValues[1].trimEnd('/', '\\')
                if (rest.contains('/') || rest.contains('\\')) basename(rest) else "[user]"
            }
            .replace(LOCAL_PATH) { basename(it.value) }

    /**
     * Keep a URL's scheme, host and path and drop everything after them.
     *
     * The Windows client does exactly this (`CrashReporting.cs` `RedactUrl`):
     * the query string and the fragment carry the pairing token, and the
     * authority can carry a `user:pass@` credential. A value that cannot be
     * cut down to an endpoint is replaced rather than passed through, because
     * a half-parsed gateway URL could still carry the token that follows it.
     *
     * The credentials are cut at the **last** `@` in the authority rather than
     * the first. A password may itself contain an `@` — `user:p@ss@host` — and
     * cutting at the first one leaves the rest of the password in the host
     * position, which both leaks the tail of the password and produces a
     * malformed URL. Both this client and the Windows client
     * (`CrashReporting.cs` `RedactUrl`) cut at the last one, so the two agree
     * on where the credentials end.
     */
    internal fun redactUrl(url: String): String {
        // Cut the query and fragment as text. The URL is not parsed: the
        // authority may be an IPv6 literal in brackets, and the path may carry
        // brackets or parentheses, which a parser would stop at.
        val body = stripQuery(url)
        val scheme = body.indexOf("://")
        // Nothing before the scheme names no endpoint; nothing after it names
        // none either. Returning either would only look like a URL.
        if (scheme < 0) return REDACTED_URL
        val authority = scheme + 3
        if (authority >= body.length) return REDACTED_URL
        // The authority ends at the first slash. An `@` after it belongs to
        // the path, not to the authority.
        val slash = body.indexOf('/', authority)
        val authorityEnd = if (slash < 0) body.length else slash
        // The last `@` inside the authority separates the credentials from the
        // host, whatever the credentials contain.
        val at = body.lastIndexOf('@', authorityEnd - 1)
        return if (at >= authority) {
            body.substring(0, authority) + body.substring(at + 1)
        } else {
            body
        }
    }

    /**
     * Everything before the query string or fragment.
     *
     * A URL is cut as text rather than parsed. The authority may be an IPv6
     * literal in brackets, and the path may carry brackets or parentheses; a
     * pattern that stopped at those would leave `?token=…` outside the match.
     */
    /**
     * Cut the URL out of a slot that also carries non-URL text.
     *
     * `request.method` is usually a bare verb (`GET`), `apiTarget` a route,
     * and a trace description an operation name — none of which `redactUrl`
     * may see whole, because it replaces anything without a scheme with
     * `[redacted-url]`. Only whitespace-separated tokens that look like URLs
     * (contain `://`) are cut, so the verb survives and the token does not.
     */
    private fun scrubUrlTokens(value: String): String =
        value.split(' ').map { token -> if (token.contains("://")) redactUrl(token) else token }
            .joinToString(" ")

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
