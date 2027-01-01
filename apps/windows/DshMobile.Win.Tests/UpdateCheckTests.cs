using System.Net;
using System.Net.Http;
using System.Text;
using Xunit;

namespace DshMobile.Win.Tests;

/// <summary>Version comparison and release selection for the "检查更新" action.</summary>
public class UpdateCheckTests
{
    // ---- tag parsing ----

    [Theory]
    [InlineData("windows-v0.1.1", "0.1.1")]
    [InlineData("windows-v0.2.0-alpha", "0.2.0-alpha")]
    [InlineData("WINDOWS-V0.3.0", "0.3.0")]
    [InlineData("windows-v 0.4.0", "0.4.0")]
    public void ParsesWindowsClientTags(string tag, string expected)
    {
        Assert.Equal(expected, UpdateCheck.ParseTagVersion(tag));
    }

    [Theory]
    [InlineData("v0.8.13")]           // plugin tag, not a client release
    [InlineData("windows-0.1.0")]     // missing the v
    [InlineData("windows-v")]         // empty version
    [InlineData("windows-v1.2.bad")]
    [InlineData("windows-v1..2")]
    [InlineData("windows-v1.2.3-")]
    [InlineData("windows-v999999999999.0.0")]
    [InlineData("")]
    [InlineData(null)]
    public void IgnoresTagsThatAreNotClientReleases(string? tag)
    {
        Assert.Null(UpdateCheck.ParseTagVersion(tag));
    }

    // ---- SemVer precedence ----

    [Theory]
    [InlineData("0.1.1", "0.1.0", true)]
    [InlineData("0.2.0", "0.1.9", true)]
    [InlineData("1.0.0", "0.9.9", true)]
    [InlineData("0.1.0", "0.1.0", false)]
    [InlineData("0.1.0", "0.1.1", false)]
    [InlineData("0.9.9", "1.0.0", false)]
    public void ComparesNumericCore(string candidate, string current, bool expected)
    {
        Assert.Equal(expected, UpdateCheck.IsNewer(candidate, current));
    }

    [Theory]
    [InlineData("0.1.1", "0.1", true)]      // shorter core pads with zeros
    [InlineData("0.1", "0.1.1", false)]
    [InlineData("0.1.0.0", "0.1.0", false)]
    public void PadsMissingCoreComponentsWithZero(string candidate, string current, bool expected)
    {
        Assert.Equal(expected, UpdateCheck.IsNewer(candidate, current));
    }

    [Theory]
    [InlineData("0.1.0", "0.1.0-alpha", true)]     // release outranks its prerelease
    [InlineData("0.1.0-alpha", "0.1.0", false)]    // prerelease never outranks the release
    [InlineData("0.1.1-alpha", "0.1.0", true)]     // higher core wins regardless
    [InlineData("0.2.0-beta", "0.2.0-alpha", true)]
    [InlineData("0.2.0-alpha", "0.2.0-beta", false)]
    [InlineData("0.2.0-alpha.2", "0.2.0-alpha.1", true)]
    [InlineData("0.2.0-alpha", "0.2.0-alpha.1", false)]
    public void OrdersPrereleasesLikeSemVer(string candidate, string current, bool expected)
    {
        Assert.Equal(expected, UpdateCheck.IsNewer(candidate, current));
    }

    [Fact]
    public void NumericPrereleaseSortsBelowAlphanumeric()
    {
        // SemVer: 1.0.0-alpha < 1.0.0-alpha.1 < 1.0.0-alpha.beta < 1.0.0-beta
        Assert.True(UpdateCheck.IsNewer("1.0.0-alpha.1", "1.0.0-alpha"));
        Assert.True(UpdateCheck.IsNewer("1.0.0-alpha.beta", "1.0.0-alpha.1"));
        Assert.True(UpdateCheck.IsNewer("1.0.0-beta", "1.0.0-alpha.beta"));
    }

    [Fact]
    public void IgnoresBuildMetadata()
    {
        Assert.False(UpdateCheck.IsNewer("0.1.0+build.7", "0.1.0+build.3"));
        Assert.True(UpdateCheck.IsNewer("0.1.1+abc", "0.1.0+def"));
    }

    [Fact]
    public void ToleratesALeadingV()
    {
        Assert.True(UpdateCheck.IsNewer("v0.2.0", "0.1.0"));
        Assert.False(UpdateCheck.IsNewer("v0.1.0", "0.1.0"));
    }

    [Fact]
    public void UnparseableCandidateIsNeverNewer()
    {
        Assert.False(UpdateCheck.IsNewer("", "0.1.0"));
        Assert.False(UpdateCheck.IsNewer(null, "0.1.0"));
    }

    // ---- release selection ----

    private const string Releases = """
        [
          {
            "tag_name": "v0.8.13",
            "draft": false,
            "prerelease": false,
            "html_url": "https://github.com/saya-ch/dsh-mobile/releases/tag/v0.8.13",
            "assets": []
          },
          {
            "tag_name": "windows-v0.1.1",
            "draft": false,
            "prerelease": true,
            "html_url": "https://github.com/saya-ch/dsh-mobile/releases/tag/windows-v0.1.1",
            "assets": [
              { "name": "dsh-mobile-windows-v0.1.1-win-x64.zip.sha256",
                "browser_download_url": "https://example/sha256" },
              { "name": "dsh-mobile-windows-v0.1.1-win-x64.zip",
                "browser_download_url": "https://example/zip" }
            ]
          },
          {
            "tag_name": "windows-v0.1.0",
            "draft": false,
            "prerelease": true,
            "html_url": "https://example/old",
            "assets": []
          }
        ]
        """;

    [Fact]
    public void PicksTheNewestClientReleaseAndPrefersTheZipAsset()
    {
        var release = UpdateCheck.SelectLatest(Releases, "0.1.0-alpha");
        Assert.NotNull(release);
        Assert.Equal("windows-v0.1.1", release!.Tag);
        Assert.Equal("0.1.1", release.Version);
        Assert.Equal("https://example/zip", release.DownloadUrl);
        Assert.True(release.Prerelease);
    }

    [Fact]
    public void PluginTagsAreNeverOfferedAsAClientUpdate()
    {
        // v0.8.13 is far "newer" numerically but belongs to the plugin track.
        var release = UpdateCheck.SelectLatest(Releases, "0.1.0-alpha");
        Assert.NotNull(release);
        Assert.Equal("windows-v0.1.1", release!.Tag);
    }

    [Fact]
    public void StableClientSkipsPrereleasesByDefault()
    {
        const string json = """
            [
              { "tag_name": "windows-v0.2.0-alpha.1", "draft": false, "prerelease": false, "assets": [] },
              { "tag_name": "windows-v0.1.10", "draft": false, "prerelease": true, "assets": [] },
              { "tag_name": "windows-v0.1.9", "draft": false, "prerelease": false, "assets": [] }
            ]
            """;
        Assert.Null(UpdateCheck.SelectLatest(json, "0.1.9"));
        var optedIn = UpdateCheck.SelectLatest(json, "0.1.9", includePrereleases: true);
        Assert.Equal("windows-v0.2.0-alpha.1", optedIn!.Tag);
    }

    [Fact]
    public void PrereleaseClientUpgradesToStableOrNewerPrerelease()
    {
        const string json = """
            [
              { "tag_name": "windows-v0.1.9", "draft": false, "prerelease": false, "assets": [] },
              { "tag_name": "windows-v0.1.9-alpha.2", "draft": false, "prerelease": true, "assets": [] }
            ]
            """;
        var release = UpdateCheck.SelectLatest(json, "0.1.8-alpha");
        Assert.Equal("windows-v0.1.9", release!.Tag);
    }

    [Fact]
    public void RejectsNonHttpsAssetsAndUntrustedHtmlUrls()
    {
        const string json = """
            [
              {
                "tag_name": "windows-v0.2.0",
                "draft": false,
                "prerelease": false,
                "html_url": "https://evil.example/releases/tag/windows-v0.2.0",
                "assets": [
                  { "name": "dsh-mobile-windows-v0.2.0-win-x64.zip",
                    "browser_download_url": "http://insecure.example/zip" },
                  { "name": "dsh-mobile-windows-v0.2.0-win-x64-setup.exe",
                    "browser_download_url": "http://insecure.example/setup.exe" },
                  { "name": "dsh-mobile-windows-v0.2.0-win-x64-setup.exe.sha256",
                    "browser_download_url": "https://example.test/setup.exe.sha256" }
                ]
              }
            ]
            """;
        var release = UpdateCheck.SelectLatest(json, "0.1.9");
        Assert.NotNull(release);
        Assert.Null(release!.SetupUrl);
        Assert.Equal("https://example.test/setup.exe.sha256", release.SetupChecksumUrl);
        Assert.Equal(UpdateCheck.ReleasesPage, release.ReleasePageUrl);
        Assert.Equal(UpdateCheck.ReleasesPage, release.DownloadUrl);
    }

    [Theory]
    [InlineData("<https://api.github.com/repos/saya-ch/dsh-mobile/releases?page=2>; rel=\"next\", <https://api.github.com/repos/saya-ch/dsh-mobile/releases?page=5>; rel=\"last\"", "https://api.github.com/repos/saya-ch/dsh-mobile/releases?page=2")]
    [InlineData("<https://evil.example/releases?page=2>; rel=\"next\"", null)]
    [InlineData("<http://api.github.com/repos/saya-ch/dsh-mobile/releases?page=2>; rel=\"next\"", null)]
    [InlineData("<https://api.github.com/repos/saya-ch/dsh-mobile/releases?page=1>; rel=\"prev\"", null)]
    [InlineData(null, null)]
    public void ParsesNextPageLinkSafely(string? header, string? expected)
    {
        UpdateCheck.TryGetNextPage(header, out var nextUrl);
        Assert.Equal(expected, nextUrl);
    }

    [Theory]
    [InlineData("https://evil.example/releases?page=2")]
    [InlineData("https://api.github.com/repos/other/repo/releases?page=2")]
    [InlineData("http://api.github.com/repos/saya-ch/dsh-mobile/releases?page=2")]
    public async Task RejectedNextPageCannotReportUpToDate(string url)
    {
        var requests = 0;
        using var client = new HttpClient(new StubHandler((_, _) =>
        {
            requests++;
            var response = new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""[{"tag_name":"windows-v0.1.9"}]"""),
            };
            response.Headers.Add("Link", $"<{url}>; rel=\"next\"");
            return Task.FromResult(response);
        }));
        var result = await UpdateCheck.FetchLatestAsync(client, "0.1.9", CancellationToken.None);
        Assert.Equal(1, requests);
        Assert.Equal(UpdateCheckStatus.InvalidPayload, result.Status);
    }

    [Theory]
    [InlineData("v0.9.99")]
    [InlineData("windows-v0.1.9")]
    [InlineData("windows-v0.1.8")]
    [InlineData("windows-v9.0.bad")]
    [InlineData("windows-v0.2.0-alpha")]
    public async Task FetchLatestAsyncPaginatesAndStopsOnceQualifyingReleaseIsFound(string firstTag)
    {
        var requests = new List<string>();
        using var client = new HttpClient(new StubHandler((request, _) =>
        {
            var url = request.RequestUri!.ToString();
            requests.Add(url);
            if (!url.Contains("page=2"))
            {
                var response = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent($$"""[{ "tag_name": "{{firstTag}}", "draft": false, "prerelease": false, "assets": [] }]""", Encoding.UTF8),
                };
                response.Headers.Add("Link", "<https://api.github.com/repos/saya-ch/dsh-mobile/releases?per_page=100&page=2>; rel=\"next\"");
                return Task.FromResult(response);
            }
            var page2 = new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""
                    [
                      { "tag_name": "windows-v0.1.10", "draft": false, "prerelease": false,
                        "html_url": "https://github.com/saya-ch/dsh-mobile/releases/tag/windows-v0.1.10",
                        "assets": [] }
                    ]
                    """, Encoding.UTF8),
            };
            page2.Headers.Add("Link", "<https://api.github.com/repos/saya-ch/dsh-mobile/releases?per_page=100&page=3>; rel=\"next\"");
            return Task.FromResult(page2);
        }));

        var result = await UpdateCheck.FetchLatestAsync(client, "0.1.9", CancellationToken.None);

        Assert.Equal(UpdateCheckStatus.UpdateAvailable, result.Status);
        Assert.Equal("windows-v0.1.10", result.Release!.Tag);
        Assert.Equal("https://github.com/saya-ch/dsh-mobile/releases/tag/windows-v0.1.10", result.Release.ReleasePageUrl);
        Assert.Equal(2, requests.Count);
    }

    [Theory]
    [InlineData(1, false)]
    [InlineData(2, true)]
    public async Task ReportsUpToDateOnlyAfterTheLastPage(int limit, bool complete)
    {
        var requests = 0;
        using var client = new HttpClient(new StubHandler((_, _) =>
        {
            var response = new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""[{"tag_name":"windows-v0.1.9"}]"""),
            };
            if (++requests == 1) response.Headers.Add("Link", $"<{UpdateCheck.ReleasesApi}&page=2>; rel=\"next\"");
            return Task.FromResult(response);
        }));
        var result = await UpdateCheck.FetchLatestAsync(client, "0.1.9", CancellationToken.None, maxPages: limit);
        Assert.Equal(limit, requests);
        Assert.Equal(complete ? UpdateCheckStatus.UpToDate : UpdateCheckStatus.Incomplete, result.Status);
        Assert.Null(result.Release);
    }

    [Fact]
    public async Task FetchLatestAsyncFlagsInvalidPayloadInsteadOfUpToDate()
    {
        using var client = new HttpClient(new StubHandler((_, _) =>
            Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("<html>captive portal</html>", Encoding.UTF8),
            })));

        var result = await UpdateCheck.FetchLatestAsync(client, "0.1.9", CancellationToken.None);

        Assert.Equal(UpdateCheckStatus.InvalidPayload, result.Status);
        Assert.Null(result.Release);
    }

    private sealed class StubHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> respond)
        : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request, CancellationToken cancellationToken) => respond(request, cancellationToken);
    }

    [Fact]
    public void UpToDateClientGetsNoUpdate()
    {
        Assert.Null(UpdateCheck.SelectLatest(Releases, "0.1.1"));
        Assert.Null(UpdateCheck.SelectLatest(Releases, "0.2.0"));
    }

    [Fact]
    public void DraftsAreNeverOffered()
    {
        const string json = """
            [
              { "tag_name": "windows-v0.9.0", "draft": true, "prerelease": false, "assets": [] }
            ]
            """;
        Assert.Null(UpdateCheck.SelectLatest(json, "0.1.0"));
    }

    [Fact]
    public void FallsBackToTheReleasePageWhenNoAssetExists()
    {
        const string json = """
            [
              { "tag_name": "windows-v0.2.0", "draft": false, "prerelease": false,
                "html_url": "https://github.com/saya-ch/dsh-mobile/releases/tag/windows-v0.2.0", "assets": [] }
            ]
            """;
        var release = UpdateCheck.SelectLatest(json, "0.1.0");
        Assert.Equal("https://github.com/saya-ch/dsh-mobile/releases/tag/windows-v0.2.0", release!.DownloadUrl);
    }

    [Fact]
    public void FallsBackToTheReleasesPageWhenThePayloadHasNoLink()
    {
        const string json = """
            [ { "tag_name": "windows-v0.2.0", "draft": false, "prerelease": false } ]
            """;
        var release = UpdateCheck.SelectLatest(json, "0.1.0");
        Assert.Equal(UpdateCheck.ReleasesPage, release!.DownloadUrl);
    }

    [Theory]
    [InlineData("")]
    [InlineData(null)]
    [InlineData("not json")]
    [InlineData("{}")]          // object, not the array the API returns
    [InlineData("[]")]
    public void UnusablePayloadsYieldNoUpdate(string? json)
    {
        Assert.Null(UpdateCheck.SelectLatest(json, "0.1.0"));
    }

    [Fact]
    public void ReleasesWithoutATagAreSkipped()
    {
        const string json = """
            [
              { "draft": false, "assets": [] },
              { "tag_name": "windows-v0.2.0", "draft": false, "prerelease": false, "assets": [] }
            ]
            """;
        var release = UpdateCheck.SelectLatest(json, "0.1.0");
        Assert.Equal("0.2.0", release!.Version);
    }

    // ---- installer assets (the update flow needs the .exe and its sidecar) ----

    private const string InstallerRelease = """
        [
          {
            "tag_name": "windows-v0.1.2",
            "draft": false,
            "prerelease": true,
            "html_url": "https://example/page",
            "assets": [
              { "name": "dsh-mobile-windows-v0.1.2-win-x64.zip",
                "browser_download_url": "https://example/zip" },
              { "name": "dsh-mobile-windows-v0.1.2-win-x64.zip.sha256",
                "browser_download_url": "https://example/zip.sha256" },
              { "name": "dsh-mobile-windows-v0.1.2-win-x64-setup.exe",
                "browser_download_url": "https://example/setup.exe" },
              { "name": "dsh-mobile-windows-v0.1.2-win-x64-setup.exe.sha256",
                "browser_download_url": "https://example/setup.exe.sha256" }
            ]
          }
        ]
        """;

    [Fact]
    public void FindsTheInstallerAndItsChecksumBesideThePortableZip()
    {
        var release = UpdateCheck.SelectLatest(InstallerRelease, "0.1.1", includePrereleases: true);

        Assert.Equal("https://example/setup.exe", release!.SetupUrl);
        Assert.Equal("https://example/setup.exe.sha256", release.SetupChecksumUrl);
        // The hand-clickable link stays the portable zip.
        Assert.Equal("https://example/zip", release.DownloadUrl);
    }

    [Fact]
    public void AReleaseWithoutAnInstallerLeavesTheSetupAssetsEmpty()
    {
        // The updater must not invent a download target, so it can fall back to the page.
        var release = UpdateCheck.SelectLatest(Releases, "0.1.0", includePrereleases: true);

        Assert.Null(release!.SetupUrl);
        Assert.Null(release.SetupChecksumUrl);
    }
}
