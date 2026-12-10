using System.IO;
using System.Reflection;
using Sentry;

namespace DshMobile.Win;

/// <summary>
/// Anonymous crash reporting for the Windows client.
/// </summary>
/// <remarks>
/// Only an error's stack leaves the machine. This client holds the paired
/// computer's address, its pairing credential and the DSH session cookies it
/// injects, so the SDK is configured to collect nothing beyond the report:
/// <list type="bullet">
/// <item><description>
/// <c>SendDefaultPii</c> stays off, which keeps the IP address, the Windows user
/// name and inferred identifiers out of events.
/// </description></item>
/// <item><description>
/// <c>ConfigureDataCollection</c> is deliberately not called. In this SDK,
/// calling it opts every category it covers into collecting and stops
/// <c>SendDefaultPii</c> from governing them, so configuring it here would send
/// more than leaving it alone.
/// </description></item>
/// <item><description>
/// The request triple the integration brief names is cleared in
/// <c>BeforeSend</c>, and the query string, fragment and any URL are removed
/// too: a gateway URL carries its pairing token in the query or the fragment.
/// </description></item>
/// <item><description>
/// Sentry's own process-wide handlers are disabled. <see cref="App"/> already
/// routes the dispatcher, AppDomain and task sources into
/// <see cref="CrashGuard"/>, which is the single reporting exit; letting the SDK
/// install a second set would report every failure twice and change crash
/// behaviour this client does not own.
/// </description></item>
/// </list>
/// Initialization is best effort: a reporting client that cannot start must not
/// stop the client.
/// </remarks>
internal static class CrashReporting
{
    /// <summary>Shared with the plugin and the App; <c>Environment</c> separates them.</summary>
    private const string Dsn =
        "https://9e543dc9a0a764badc47bc825d9bb79e@o4512522079961088.ingest.us.sentry.io/4512522504765440";

    /// <summary>Report source tag; the other two clients send <c>plugin</c> and <c>android</c>.</summary>
    private const string EnvironmentName = "windows";

    /// <summary>Span data keys that describe a request rather than the operation.</summary>
    /// <remarks>
    /// Matched by prefix, because a header attribute is named
    /// <c>http.request.header.&lt;name&gt;</c> and an exact-key list would keep
    /// every one of them.
    /// </remarks>
    private static readonly string[] ScrubbedSpanKeyPrefixes =
    [
        "url", "http.url", "http.target", "http.query", "http.fragment",
        "http.request.header", "http.response.header", "http.request.body", "http.response.body",
        "db.statement",
    ];

    /// <summary>Marker written over a removed span attribute.</summary>
    private const string Filtered = "[Filtered]";

    /// <summary>
    /// The client version to report as the release.
    /// </summary>
    /// <remarks>
    /// The assembly version is pinned at <c>0.1.0.0</c> for every build of this
    /// track, so it cannot tell one release from another. The informational
    /// version carries the version the project file declares, with a build
    /// suffix; the suffix is dropped so one release stays one release in Sentry
    /// instead of splitting per commit.
    /// </remarks>
    internal static string ReleaseVersion
    {
        get
        {
            var informational = typeof(CrashReporting).Assembly
                .GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion;
            if (!string.IsNullOrWhiteSpace(informational)) return informational.Split('+')[0];
            return typeof(CrashReporting).Assembly.GetName().Version?.ToString() ?? "unknown";
        }
    }

    /// <summary>
    /// An explicit process-level opt-out, for CI and for a temporary switch that
    /// does not need a settings file. Any non-empty value except "0" or "false"
    /// disables reporting.
    /// </summary>
    internal static bool EnvironmentDisabled
    {
        get
        {
            var value = Environment.GetEnvironmentVariable("DSH_MOBILE_SENTRY_DISABLE");
            return !string.IsNullOrWhiteSpace(value)
                && !string.Equals(value, "0", StringComparison.Ordinal)
                && !string.Equals(value, "false", StringComparison.OrdinalIgnoreCase);
        }
    }

    /// <summary>Install crash reporting. Call before the first window is created.</summary>
    internal static void Install(string release, bool enabled = true, string? logPath = null)
    {
        if (!enabled) return;
        try
        {
            SentrySdk.Init(options =>
            {
                options.Dsn = Dsn;
                options.Environment = EnvironmentName;
                options.Release = release;
                // No performance sampling. A trace is not an error stack, and the
                // promise made to users is that only a failure is reported. The
                // SDK would otherwise sample the HttpClient traffic this client
                // makes to the gateway on its own.
                options.TracesSampleRate = 0.0;
                options.SendDefaultPii = false;
                // `SendDefaultPii = false` still leaves the SDK's persistent
                // anonymous installation id on the event; `Scrub` removes it.
                // Session health is aggregate usage rather than an error stack.
                options.AutoSessionTracking = false;
                // Defaults to capturing 5xx requests, which would attach the
                // URL and headers of a failed call to the gateway.
                options.CaptureFailedRequests = false;
                options.DisableAppDomainUnhandledExceptionCapture();
                options.DisableUnobservedTaskExceptionCapture();
                options.SetBeforeSend(Scrub);
                options.SetBeforeSendTransaction(ScrubTransaction);
                options.SetBeforeBreadcrumb(ScrubBreadcrumb);
            });
        }
        catch (Exception error)
        {
            // A reporting client that cannot start must not stop the client, but
            // a silent failure would make "no reports" indistinguishable from
            // "reporting never started".
            Note(logPath, "crash reporting could not start: " + error);
        }
    }

    /// <summary>Record why reporting is unavailable, without ever failing.</summary>
    private static void Note(string? logPath, string message)
    {
        if (logPath is null) return;
        try
        {
            ClientLog.Write(logPath, message);
        }
        catch
        {
            // Nothing left to try; the client keeps running without a report.
        }
    }

    /// <summary>Report one error. Never throws and never blocks the caller.</summary>
    /// <param name="error">The failure to report.</param>
    /// <param name="fatal">
    /// Whether the process ends after this. An unhandled failure must not be
    /// recorded as handled, or Sentry reports a crash as a caught exception.
    /// </param>
    internal static void Capture(Exception error, bool fatal = false)
    {
        try
        {
            _ = SentrySdk.CaptureException(error, handled: false, terminal: fatal);
        }
        catch
        {
            // Reporting is never allowed to become a second failure.
        }
    }

    /// <summary>Give the reporter a bounded chance to deliver what it holds.</summary>
    /// <remarks>
    /// A fatal path ends the process as soon as its handler returns, so without
    /// this the queued event would be lost — and a fatal failure is exactly the
    /// one worth receiving. The wait is short and bounded so an unreachable
    /// endpoint cannot keep the client from exiting.
    /// </remarks>
    internal static void Flush()
    {
        try
        {
            SentrySdk.Flush(TimeSpan.FromSeconds(2));
        }
        catch
        {
            // A failing flush must not delay or change the exit.
        }
    }

    internal static SentryEvent? Scrub(SentryEvent evt, SentryHint? hint)
    {
        ScrubRequest(evt.Request);
        evt.User = null!;
        // The default server name is the Windows machine name.
        evt.ServerName = null!;
        ScrubContexts(evt.Contexts);
        // The debug images carry `code_file` — the DLL's path on the user's own
        // machine, which contains the Windows account name — and `debug_file`,
        // the builder's PDB path baked into the PE header. Neither is removable
        // by dropping the .pdb from the package, and both are absolute paths.
        // The list is set to null rather than emptied so the payload has no
        // `debug_meta` key at all instead of an empty object.
        evt.DebugImages = null;
        // Defence in depth: with SendDefaultPii off, no request capture and
        // nothing writing Extra, these free-text fields are null or empty by
        // default — but if anything ever writes a path or a token into them,
        // the event must be washed the same way as the exception message.
        // The release attribute is not a scrub target and stays untouched.
        ScrubMessage(evt.Message);
        ScrubStringDictionary(evt.Modules);
        if (evt.Tags is not null)
        {
            foreach (var key in evt.Tags.Keys.ToArray())
            {
                if (!string.IsNullOrEmpty(evt.Tags[key])) evt.SetTag(key, ScrubFreeText(evt.Tags[key]));
            }
        }
        if (evt.Extra is not null)
        {
            foreach (var key in evt.Extra.Keys.ToArray())
            {
                if (evt.Extra[key] is string text && !string.IsNullOrEmpty(text)) evt.SetExtra(key, ScrubFreeText(text));
            }
        }
        ScrubExceptionPaths(evt);
        return evt;
    }

    internal static SentryTransaction? ScrubTransaction(SentryTransaction transaction, SentryHint hint)
    {
        ScrubRequest(transaction.Request);
        transaction.User = null!;
        ScrubContexts(transaction.Contexts);
        // Never sent (no tracing), but the hook washes them anyway.
        if (!string.IsNullOrEmpty(transaction.Name)) ScrubTransactionName(transaction, ScrubFreeText(transaction.Name));
        if (!string.IsNullOrEmpty(transaction.Description)) transaction.Description = ScrubFreeText(transaction.Description);
        foreach (var span in transaction.Spans) ScrubSpan(span);
        return transaction;
    }

    /// <summary>
    /// Reduce the local paths in the exception and its frames to file names.
    /// </summary>
    /// <remarks>
    /// A frame names the file it came from and an IO failure quotes the whole
    /// path; both carry the Windows account name on the way to the user's
    /// profile directory. The file name still identifies the frame.
    /// </remarks>
    private static void ScrubExceptionPaths(SentryEvent evt)
    {
        foreach (var exception in evt.SentryExceptions ?? (IEnumerable<Sentry.Protocol.SentryException>)Array.Empty<Sentry.Protocol.SentryException>())
        {
            // A URL first: its query string names the credential that reached the
            // endpoint, and a path scrubber leaves a query string untouched.
            if (exception.Value is { } value) exception.Value = RedactLocalPaths(RedactUrlsInText(value));
            if (!string.IsNullOrEmpty(exception.Module)) exception.Module = ScrubFreeText(exception.Module);
            ScrubObjectDictionary(exception.Mechanism?.Data);
            ScrubFrames(exception.Stacktrace?.Frames);
        }
        // An event with no managed stack still carries the current thread's, and
        // those frames are described the same way: `filename` and `abs_path`.
        foreach (var thread in evt.SentryThreads ?? (IEnumerable<SentryThread>)Array.Empty<SentryThread>())
        {
            // A thread name may carry a `DOMAIN\user` account qualifier.
            if (!string.IsNullOrEmpty(thread.Name)) thread.Name = ScrubFreeText(thread.Name);
            ScrubFrames(thread.Stacktrace?.Frames);
        }
    }

    private static void ScrubFrames(IList<SentryStackFrame>? frames)
    {
        if (frames is null) return;
        foreach (var frame in frames)
        {
            if (frame.FileName is { } fileName) frame.FileName = RedactLocalPaths(fileName);
            if (frame.AbsolutePath is { } absolute) frame.AbsolutePath = RedactLocalPaths(absolute);
            if (!string.IsNullOrEmpty(frame.Module)) frame.Module = ScrubFreeText(frame.Module);
            if (!string.IsNullOrEmpty(frame.Package)) frame.Package = ScrubFreeText(frame.Package);
            if (!string.IsNullOrEmpty(frame.ContextLine)) frame.ContextLine = ScrubFreeText(frame.ContextLine);
            ScrubStringList(frame.PreContext);
            ScrubStringList(frame.PostContext);
            ScrubStringDictionary(frame.Vars);
        }
    }

    /// <summary>
    /// Remove URL credentials and local paths from free text. Null-safe: an
    /// empty value has nothing to hide and is returned as is.
    /// </summary>
    private static string ScrubFreeText(string value) => RedactLocalPaths(RedactUrlsInText(value));

    /// <summary>
    /// Wash a transaction name in place through its non-public setter.
    /// </summary>
    /// <remarks>
    /// The SDK exposes <c>Name</c> as read-only outside itself (the setter is
    /// internal: a transaction is named when it is started), so this is the
    /// only way to wash it here. If a future SDK drops that setter, the name
    /// is left alone rather than failing the report.
    /// </remarks>
    private static void ScrubTransactionName(SentryTransaction transaction, string name)
    {
        try
        {
            typeof(SentryTransaction).GetProperty(nameof(SentryTransaction.Name))
                ?.GetSetMethod(nonPublic: true)
                ?.Invoke(transaction, new object[] { name });
        }
        catch
        {
            // A scrub that throws would become a second failure; keep the name.
        }
    }

    /// <summary>Wash a free-text message the same way as an exception value.</summary>
    private static void ScrubMessage(SentryMessage? message)
    {
        if (message is null) return;
        if (!string.IsNullOrEmpty(message.Message)) message.Message = ScrubFreeText(message.Message);
        if (!string.IsNullOrEmpty(message.Formatted)) message.Formatted = ScrubFreeText(message.Formatted);
    }

    /// <summary>Wash every string entry of a string map in place.</summary>
    private static void ScrubStringDictionary(IDictionary<string, string>? map)
    {
        if (map is null) return;
        foreach (var key in map.Keys.ToArray())
        {
            if (!string.IsNullOrEmpty(map[key])) map[key] = ScrubFreeText(map[key]);
        }
    }

    /// <summary>Wash only the string entries of a mixed map; the rest is kept.</summary>
    private static void ScrubObjectDictionary(IDictionary<string, object>? map)
    {
        if (map is null) return;
        foreach (var key in map.Keys.ToArray())
        {
            if (map[key] is string text && !string.IsNullOrEmpty(text)) map[key] = ScrubFreeText(text);
        }
    }

    /// <summary>Wash every line of a context-line list in place.</summary>
    private static void ScrubStringList(IList<string>? list)
    {
        if (list is null) return;
        for (var index = 0; index < list.Count; index++)
        {
            if (!string.IsNullOrEmpty(list[index])) list[index] = ScrubFreeText(list[index]);
        }
    }

    /// <summary>Reduce a local path to its file name.</summary>
    /// <remarks>
    /// The home-directory rule runs first and allows spaces: a Windows account
    /// name may contain one, and the general scanner below stops at whitespace,
    /// so `C:\Users\Alice Smith\…` would otherwise keep `Alice Smith\…` — the
    /// account name is exactly what this has to remove.
    /// </remarks>
    internal static string RedactLocalPaths(string value)
    {
        // A file URL first: it names a module by its absolute path, and the drive
        // rule alone would leave the `file://` prefix behind.
        var urls = FileUrl.Replace(value, match => Path.GetFileName(StripQuery(match.Value).TrimEnd('/', '\\')));
        var shares = UncPath.Replace(urls, match => Path.GetFileName(match.Value.TrimEnd('\\', '/')));
        var home = HomeDirectoryPath.Replace(shares, match =>
        {
            // With nothing below the account directory the file name *is* the
            // account name, so there is no last segment worth keeping.
            var rest = match.Groups[1].Value.TrimEnd('\\', '/');
            return rest.IndexOfAny(['\\', '/']) < 0 ? "[user]" : Path.GetFileName(match.Groups[0].Value.TrimEnd('\\', '/'));
        });
        var result = new System.Text.StringBuilder(home.Length);
        var index = 0;
        while (index < home.Length)
        {
            var start = FindPathStart(home, index);
            if (start < 0) break;
            var end = start;
            while (end < home.Length && home[end] is not '"' and not '\'')
            {
                if (char.IsWhiteSpace(home[end]))
                {
                    // A space inside a path is followed by more path: peek to
                    // the next boundary, and only keep the space when that
                    // segment still holds a separator. Without this,
                    // `D:\Alice Smith\work\x.js` stops at the blank and keeps
                    // `Alice Smith\work\x.js` — the account name is exactly
                    // what this has to remove. A space before surrounding
                    // text stops the scan instead.
                    var look = end + 1;
                    while (look < home.Length && !char.IsWhiteSpace(home[look]) && home[look] is not '"' and not '\'')
                        look++;
                    if (home[(end + 1)..look].IndexOfAny(['\\', '/']) < 0) break;
                    end++;
                    continue;
                }
                end++;
            }
            result.Append(home, index, start - index);
            result.Append(Path.GetFileName(home[start..end]));
            index = end;
        }
        result.Append(home, index, home.Length - index);
        return result.ToString();
    }

    /// <summary>Everything before the query string or fragment.</summary>
    private static string StripQuery(string value)
    {
        var cut = value.IndexOfAny(['?', '#']);
        return cut < 0 ? value : value[..cut];
    }

    /// <summary>A `file://` URL, which names a module by its absolute path.</summary>
    /// <remarks>
    /// Spaces are allowed for the same reason the home rule allows them: a
    /// directory in the path may hold one, and stopping there would leave the
    /// account name behind.
    /// </remarks>
    private static readonly System.Text.RegularExpressions.Regex FileUrl = new(
        @"file://[^\r\n'""()\[\]]*",
        System.Text.RegularExpressions.RegexOptions.Compiled | System.Text.RegularExpressions.RegexOptions.IgnoreCase);

    /// <summary>A UNC path, where a directory may contain a space.</summary>
    /// <remarks>
    /// The forward-slash form (`//server/share/…`) is equivalent and is
    /// washed the same way. The `(?&lt;!:)` guard keeps a URL scheme's `://`
    /// out: that half is washed by the URL scrubber instead.
    /// </remarks>
    private static readonly System.Text.RegularExpressions.Regex UncPath = new(
        @"(?:\\\\|(?<!:)//)[^\r\n'""()\[\]]*",
        System.Text.RegularExpressions.RegexOptions.Compiled);

    /// <summary>A path under a home directory, where the account name may contain spaces.</summary>
    /// <remarks>
    /// Matched case-insensitively: a Windows path is not case-sensitive, so
    /// `c:\users\…` is the same account directory as `C:\Users\…`. The Android
    /// roots are included because a message can quote one, and the patterns are
    /// specific enough not to catch a URL path.
    /// The root has to start at a word boundary: without it, `/srv/users/`
    /// case-matches `/Users/` and the replacement mangles a path that never
    /// held an account name.
    /// </remarks>
    private static readonly System.Text.RegularExpressions.Regex HomeDirectoryPath = new(
        @"(?<![A-Za-z0-9])(?:[A-Za-z]:[\\/]Users[\\/]|/home/|/Users/|/root/|/data/data/|/storage/emulated/|/sdcard/)([^\r\n'""()\[\]]*)",
        System.Text.RegularExpressions.RegexOptions.Compiled
        | System.Text.RegularExpressions.RegexOptions.IgnoreCase);

    /// <summary>The start of a Windows or UNC path inside the text, or -1.</summary>
    private static int FindPathStart(string value, int from)
    {
        for (var index = from; index < value.Length; index++)
        {
            // A path starts at a boundary; otherwise the tail of an identifier
            // that happens to contain `C:\` would be treated as one.
            if (index > 0 && char.IsLetterOrDigit(value[index - 1])) continue;
            // `\\server\share\…`
            if (value[index] is '\\' && index + 1 < value.Length && value[index + 1] is '\\')
                return index;
            // `//server/share/…` — the forward-slash UNC. `://` is a URL
            // scheme, not a path, so it is left to the URL scrubber.
            if (value[index] is '/' && index + 1 < value.Length && value[index + 1] is '/'
                && (index == 0 || value[index - 1] is not ':'))
                return index;
            // `C:\…` or `C:/…`
            if (char.IsLetter(value[index]) && index + 2 < value.Length
                && value[index + 1] is ':' or '|'
                && value[index + 2] is '\\' or '/')
                return index;
        }
        return -1;
    }

    /// <summary>
    /// Remove the context block that names the machine.
    /// </summary>
    /// <remarks>
    /// <c>SendDefaultPii</c> only stops the SDK from collecting these; a value
    /// set explicitly on the scope still arrives. This client never sets one,
    /// and the removal keeps a future call from shipping the Windows account
    /// name or a device name. Nothing in this client writes to the event's
    /// <c>Extra</c> bag, and the default integrations that would have are off.
    /// </remarks>
    private static void ScrubContexts(SentryContexts contexts) => contexts.Remove("device");

    /// <summary>
    /// Drop the breadcrumb trail.
    /// </summary>
    /// <remarks>
    /// A breadcrumb is context: a navigation, a click, a URL. None of it is an
    /// error's stack, and this client never adds one of its own, so the trail
    /// would only ever hold what an SDK integration collected on its behalf.
    /// Its `Data` and `Message` are both read-only, so a payload cannot be
    /// removed in place and a rebuilt breadcrumb would invent a timestamp;
    /// dropping the trail is both the strictest choice and the simplest.
    /// </remarks>
    private static Breadcrumb? ScrubBreadcrumb(Breadcrumb crumb, SentryHint hint) => null;

    private static void ScrubRequest(SentryRequest? request)
    {
        if (request is null) return;
        request.Data = null;
        request.Cookies = null;
        request.Headers?.Clear();
        request.Env?.Clear();
        request.Other?.Clear();
        request.QueryString = null;
        request.Fragment = null;
        if (request.Url is { } url) request.Url = RedactUrl(url);
    }

    private static void ScrubSpan(SentrySpan span)
    {
        if (span.Data is not null)
        {
            foreach (var key in span.Data.Keys.ToArray())
            {
                foreach (var prefix in ScrubbedSpanKeyPrefixes)
                {
                    if (!key.StartsWith(prefix, StringComparison.Ordinal)) continue;
                    span.SetData(key, Filtered);
                    break;
                }
            }
        }
        if (span.Description is { } description) span.Description = RedactUrlsInText(description);
    }

    /// <summary>
    /// Redact every URL inside a piece of text.
    /// </summary>
    /// <remarks>
    /// A span is named after its operation, so a request span reads
    /// <c>GET https://host/pair?token=…</c> rather than starting with a scheme.
    /// Only a leading scheme is matched when splitting the string, which is why
    /// this scans the whole value.
    /// </remarks>
    internal static string RedactUrlsInText(string value)
    {
        var result = new System.Text.StringBuilder(value.Length);
        var index = 0;
        while (index < value.Length)
        {
            var start = value.IndexOf("://", index, StringComparison.Ordinal);
            if (start < 0) break;
            // Walk back over the scheme characters so the match begins at them.
            var schemeStart = start;
            while (schemeStart > index && (char.IsLetterOrDigit(value[schemeStart - 1])
                   || value[schemeStart - 1] is '+' or '-' or '.')) schemeStart--;
            var end = start + 3;
            while (end < value.Length && !char.IsWhiteSpace(value[end]) && value[end] is not '"' and not '\'')
                end++;
            result.Append(value, index, schemeStart - index);
            result.Append(RedactUrl(value[schemeStart..end]));
            index = end;
        }
        result.Append(value, index, value.Length - index);
        return result.ToString();
    }

    /// <summary>
    /// Keep a URL's scheme, host and path and drop the rest.
    /// </summary>
    /// <remarks>
    /// An unparseable value is replaced rather than passed through, because a
    /// half-parsed gateway URL could still carry the token that follows it.
    /// </remarks>
    internal static string RedactUrl(string value)
    {
        // Cut the query and fragment as text. `UriBuilder` is not used: it
        // silently declines to clear the query of a scheme it does not model, so
        // an ftp URL keeps its token, URL-encoded into the path as `%3Ftoken=…`.
        var cut = value.IndexOfAny(['?', '#']);
        var body = cut < 0 ? value : value[..cut];
        // Drop the credentials, keeping the scheme and host.
        var scheme = body.IndexOf("://", StringComparison.Ordinal);
        if (scheme < 0) return "[redacted-url]";
        var authority = scheme + 3;
        // Nothing after the scheme names no endpoint, so there is nothing left
        // to keep; returning it would only look like a URL.
        if (authority >= body.Length) return "[redacted-url]";
        // The authority ends at the first slash. The credentials are cut at the
        // **last** `@` before it rather than the first: a password may itself
        // contain an `@` — `user:p@ss@host` — and cutting at the first one leaves
        // the rest of the password in the host position, which both leaks the
        // tail of the password and produces a malformed URL.
        var slash = body.IndexOf('/', authority);
        var at = body.LastIndexOf('@', slash < 0 ? body.Length - 1 : slash - 1);
        if (at >= authority) body = string.Concat(body[..authority], body[(at + 1)..]);
        return body;
    }
}
