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
}
