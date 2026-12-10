using Xunit;

namespace DshMobile.Win.Tests;

/// <summary>
/// The path and URL scrubbing every event passes through.
/// </summary>
/// <remarks>
/// These are the functions that decide what may leave the machine, so they are
/// worth testing directly rather than only through a captured event: a change
/// that stops reducing a path to a file name would leak the account name of
/// whoever ran the client, and nothing else in the suite would notice.
/// </remarks>
public sealed class CrashReportingRedactionTests
{
    [Theory]
    [InlineData(@"C:\Users\alice\AppData\Roaming\dsh-mobile\sessions\a.json", "a.json")]
    [InlineData(@"C:/Users/alice/work/plugin.js", "plugin.js")]
    [InlineData(@"\\server\share\folder\thing.dll", "thing.dll")]
    [InlineData("index.mjs", "index.mjs")]
    public void ReducesALocalPathToItsFileName(string input, string expected)
    {
        Assert.Equal(expected, CrashReporting.RedactLocalPaths(input));
    }

    [Theory]
    [InlineData(@"C:\Users\Alice Smith\AppData\Roaming\dsh-mobile\devices.json", "devices.json")]
    [InlineData(@"C:\Users\Alice Smith\work\a b\thing.js", "thing.js")]
    [InlineData("/home/Alice Smith/work/thing.js", "thing.js")]
    public void ReducesAPathWhoseAccountNameContainsASpace(string input, string expected)
    {
        // The general scanner stops at whitespace, so without the home-directory
        // rule the account name — the thing this has to remove — would survive.
        Assert.Equal(expected, CrashReporting.RedactLocalPaths(input));
    }

    [Fact]
    public void RemovesTheAccountNameFromAMessageThatQuotesAPath()
    {
        var message = @"Could not find a part of the path 'C:\Users\Alice Smith\x.json'.";

        var scrubbed = CrashReporting.RedactLocalPaths(message);
        Assert.DoesNotContain("Alice Smith", scrubbed);
        Assert.Contains("x.json", scrubbed);
    }

    [Fact]
    public void KeepsTheTextAroundAPath()
    {
        var message = @"Could not find a part of the path 'C:\Users\bob\sessions\x.json'.";

        Assert.Equal("Could not find a part of the path 'x.json'.", CrashReporting.RedactLocalPaths(message));
    }

    [Fact]
    public void RedactsAUrlThatFollowsAnOperation()
    {
        // A request span is named after its operation, so the token sits after
        // `GET ` rather than at the start of the string.
        Assert.Equal(
            "GET https://host:3080/pair",
            CrashReporting.RedactUrlsInText("GET https://host:3080/pair?token=abc#frag"));
    }

    [Fact]
    public void RedactsEveryUrlInTheText()
    {
        Assert.Equal(
            "from https://a/x to https://b/y",
            CrashReporting.RedactUrlsInText("from https://a/x?t=1 to https://b/y#z"));
    }

    [Fact]
    public void LeavesTextWithoutAUrlAlone()
    {
        Assert.Equal("dsh-mobile started", CrashReporting.RedactUrlsInText("dsh-mobile started"));
    }

    [Theory]
    [InlineData("https://host:3080/pair?token=abc#key=dsh2.secret", "https://host:3080/pair")]
    [InlineData("https://user:pass@host/path?q=1", "https://host/path")]
    // A password may itself contain an `@`. Cutting at the first one would leave the
    // tail of it in the host position, which leaks that tail and produces a malformed
    // URL; the cut is at the last `@` of the authority instead.
    [InlineData("https://user:p@ss@host:3080/pair?token=dsh2.secret", "https://host:3080/pair")]
    // An `@` after the first slash belongs to the path, not to the authority.
    [InlineData("https://host/a@b", "https://host/a@b")]
    public void DropsTheQueryFragmentAndCredentialsFromAUrl(string input, string expected)
    {
        Assert.Equal(expected, CrashReporting.RedactUrl(input));
    }

    [Fact]
    public void ReplacesAnUnparseableUrlRatherThanPassingItThrough()
    {
        // A half-parsed gateway URL could still carry the token that follows it.
        Assert.Equal("[redacted-url]", CrashReporting.RedactUrl("https://"));
    }

    [Fact]
    public void ReportsTheReleaseWithoutItsBuildSuffix()
    {
        // One release must stay one release in Sentry rather than splitting per
        // commit, and the tag the release track uses carries no suffix.
        Assert.DoesNotContain("+", CrashReporting.ReleaseVersion);
        Assert.Matches(@"^\d+\.\d+\.\d+(-[a-z\d.]+)?$", CrashReporting.ReleaseVersion);
    }

    [Fact]
    public void ScrubsBothTheExceptionAndTheThreadStack()
    {
        // An event with no managed stack still carries the current thread's, and
        // those frames quote the same absolute paths.
        var fileName = @"C:\Users\alice\src\thing.cs";
        var frame = new SentryStackFrame { FileName = fileName, AbsolutePath = fileName };
        var threadFrame = new SentryStackFrame { FileName = fileName, AbsolutePath = fileName };
        var sentryException = new Sentry.Protocol.SentryException
        {
            Value = @"failed opening C:\Users\alice\src\thing.cs",
            Stacktrace = new SentryStackTrace { Frames = new[] { frame } },
        };
        var evt = new SentryEvent
        {
            SentryThreads = new[]
            {
                new SentryThread { Stacktrace = new SentryStackTrace { Frames = new[] { threadFrame } } },
            },
            SentryExceptions = new[] { sentryException },
        };

        var scrubbed = CrashReporting.Scrub(evt, null);

        Assert.NotNull(scrubbed);
        Assert.Equal("thing.cs", frame.FileName);
        Assert.Equal("thing.cs", threadFrame.FileName);
        Assert.DoesNotContain("alice", sentryException.Value);
        Assert.Null(scrubbed!.DebugImages);
        // Assigning null to `User` stores a fresh empty one rather than null, so
        // the fields are what have to be checked.
        Assert.Null(scrubbed.User?.Id);
        Assert.Null(scrubbed.User?.Email);
        Assert.Null(scrubbed.ServerName);
    }

    [Fact]
    public void TakesTheCredentialOutOfAUrlInTheExceptionMessage()
    {
        // A rejected handshake quotes the URL it used, token and all, and the
        // message is the exception's `Value`.
        var sentryException = new Sentry.Protocol.SentryException
        {
            Value = "pairing failed for https://host:3080/pair?token=secret#frag",
        };
        var evt = new SentryEvent { SentryExceptions = new[] { sentryException } };

        CrashReporting.Scrub(evt, null);

        Assert.DoesNotContain("secret", sentryException.Value);
        Assert.DoesNotContain("token", sentryException.Value);
        Assert.Contains("https://host:3080/pair", sentryException.Value);
    }

    [Fact]
    public void ReducesAFileUrlToItsFileName()
    {
        // The drive rule alone would leave the `file://` prefix behind.
        Assert.Equal(
            "thing.js",
            CrashReporting.RedactLocalPaths("file:///data/data/io.github.sayach.dshmobile/files/thing.js"));
    }

    [Fact]
    public void ReducesAPathWhoseDirectoryContainsASpace()
    {
        // The file rules stop at whitespace like the others, so each used to
        // leave the account name behind.
        Assert.Equal("x.js", CrashReporting.RedactLocalPaths("file:///C:/Users/Alice Smith/x.js"));
        Assert.Equal("x.dll", CrashReporting.RedactLocalPaths(@"\\host\share\Alice Smith\x.dll"));
        Assert.Equal("photo.jpg", CrashReporting.RedactLocalPaths("/sdcard/DCIM/Alice Smith/photo.jpg"));
        Assert.Equal("x.json", CrashReporting.RedactLocalPaths("/data/data/pkg/files/Alice Smith/x.json"));
    }

    [Theory]
    [InlineData("ftp://host/p?token=abc")]
    [InlineData("FTP://HOST/P?token=abc")]
    [InlineData("ftp://host?token=abc")]
    [InlineData("https://host/p(1)?token=abc")]
    [InlineData("https://[::1]:8443/p?token=abc")]
    public void CutsTheQueryFromEveryScheme(string input)
    {
        // `UriBuilder` declines to clear the query of a scheme it does not
        // model, so an ftp URL kept its token, URL-encoded into the path.
        var scrubbed = CrashReporting.RedactUrlsInText(input);
        Assert.DoesNotContain("token", scrubbed);
    }

    [Fact]
    public void CutsTheQueryOutOfAFileUrlBeforeTakingTheFileName()
    {
        Assert.Equal("x.js", CrashReporting.RedactLocalPaths("file:///home/alice/x.js?token=abc"));
    }

    [Fact]
    public void MatchesTheAccountDirectoryRegardlessOfCase()
    {
        // A Windows path is not case-sensitive, so a lower-case `users` is the
        // same account directory and its name has to go too.
        Assert.Equal("x.json", CrashReporting.RedactLocalPaths(@"c:\users\alice smith\x.json"));
    }

    [Fact]
    public void KeepsTheTextAroundASchemeThatIsNotAPath()
    {
        // `ws://host/pair` used to be read as a drive `s:/`, which mangled the
        // URL into broken text that still carried its query string.
        var sentryException = new Sentry.Protocol.SentryException
        {
            Value = "socket failed for wss://host:3080/pair?token=abc#frag",
        };
        var evt = new SentryEvent { SentryExceptions = new[] { sentryException } };

        CrashReporting.Scrub(evt, null);

        Assert.DoesNotContain("token=abc", sentryException.Value);
        Assert.Contains("wss://host:3080/pair", sentryException.Value);
    }

    [Theory]
    [InlineData(@"D:\Alice Smith\work\x.js", "x.js")]
    [InlineData(@"C:\Program Files\App\x.exe", "x.exe")]
    [InlineData("//server/share/dir/x.js", "x.js")]
    public void ReducesANonHomePathWithSpacesOrForwardSlashesToItsFileName(string input, string expected)
    {
        // The generic scanner used to stop at the first blank, so a non-home
        // path only lost up to the drive letter: `D:\Alice Smith\…` kept
        // `Alice Smith\…` (the account name is exactly what has to go), and a
        // forward-slash UNC was not recognized at all. Only clearing FileName
        // leaves these red.
        Assert.Equal(expected, CrashReporting.RedactLocalPaths(input));
    }

    [Fact]
    public void DoesNotTreatSrvUsersAsAHomeDirectory()
    {
        // `/srv/users/` only matches `/Users/` case-insensitively; the
        // `users` here is part of `srv`, not an account directory, so the
        // whole segment has to survive untouched.
        const string input = "/srv/users/x.js";
        Assert.Equal(input, CrashReporting.RedactLocalPaths(input));
    }

    [Fact]
    public void ScrubsFreeTextFieldsBeyondFileName()
    {
        // Defence in depth: with SendDefaultPii off, no request capture and
        // nothing writing Extra, these fields are null/empty by default and a
        // leak was never observed in a real event. Once something writes a
        // path or a token here, BeforeSend has to wash it the same way.
        // Clearing only FileName/AbsolutePath leaves this red.
        var exception = new Sentry.Protocol.SentryException
        {
            Module = @"D:\Alice Smith\work\x.dll",
            Mechanism = new Sentry.Protocol.Mechanism(),
        };
        exception.Mechanism.Data["path"] = @"D:\Alice Smith\work\x.dll";
        var frame = new SentryStackFrame
        {
            Module = @"D:\Alice Smith\work\x.dll",
            Package = @"C:\Program Files\App\x.exe",
            ContextLine = "open https://host/pair?token=secret",
            FileName = @"D:\Alice Smith\work\x.cs",
        };
        frame.PreContext.Add(@"D:\Alice Smith\work\pre.cs");
        frame.PostContext.Add(@"C:\Program Files\App\post.cs");
        frame.Vars["path"] = @"D:\Alice Smith\work\x.js";
        exception.Stacktrace = new SentryStackTrace { Frames = new[] { frame } };
        var thread = new SentryThread { Name = "worker https://host/pair?token=secret" };
        var evt = new SentryEvent
        {
            Release = "0.1.5",
            Message = new SentryMessage { Message = "open https://host/pair?token=secret" },
            SentryThreads = new[] { thread },
            SentryExceptions = new[] { exception },
        };
        evt.SetTag("note", @"log at C:\Program Files\App\x.log");
        evt.SetExtra("detail", @"dump //server/share/dir/x.dmp");
        evt.SetExtra("count", 7);
        evt.Modules["local"] = @"D:\Alice Smith\work\x.dll";

        var scrubbed = CrashReporting.Scrub(evt, null);

        Assert.NotNull(scrubbed);
        Assert.DoesNotContain("secret", evt.Message!.Message);
        Assert.Contains("https://host/pair", evt.Message.Message);
        Assert.DoesNotContain("secret", thread.Name);
        Assert.DoesNotContain("Alice Smith", exception.Module);
        Assert.DoesNotContain("Alice Smith", (string)exception.Mechanism!.Data["path"]!);
        Assert.DoesNotContain("Alice Smith", frame.Module);
        Assert.DoesNotContain("Program Files", frame.Package);
        Assert.DoesNotContain("secret", frame.ContextLine);
        Assert.DoesNotContain("Alice Smith", frame.PreContext[0]);
        Assert.DoesNotContain("Program Files", frame.PostContext[0]);
        Assert.DoesNotContain("Alice Smith", frame.Vars["path"]);
        Assert.DoesNotContain("Program Files", evt.Tags["note"]);
        Assert.DoesNotContain("share", (string)evt.Extra["detail"]!);
        Assert.Equal("x.dll", exception.Module);
        Assert.Equal("x.dll", (string)exception.Mechanism.Data["path"]!);
        Assert.Equal("x.js", frame.Vars["path"]);
        // The release attribute and non-string extras are not scrub targets.
        Assert.Equal("0.1.5", evt.Release);
        Assert.Equal(7, evt.Extra["count"]);
    }

    [Fact]
    public void ScrubsTransactionNameAndDescription()
    {
        // Transactions never leave this client (no tracing), but the
        // before-send hook washes them anyway; clearing only spans leaves
        // this red.
        var transaction = new SentryTransaction("open https://host/pair?token=secret", "op")
        {
            Description = @"from D:\Alice Smith\work\x.js",
        };

        CrashReporting.ScrubTransaction(transaction, new SentryHint());

        Assert.DoesNotContain("secret", transaction.Name);
        Assert.Contains("https://host/pair", transaction.Name);
        Assert.DoesNotContain("Alice Smith", transaction.Description);
    }
}
