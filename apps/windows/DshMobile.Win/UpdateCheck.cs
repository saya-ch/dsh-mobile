using System.Net.Http;
using System.Net.Http.Headers;
using System.Text.Json;

namespace DshMobile.Win;

/// <summary>
/// A Windows client release published on GitHub.
/// </summary>
/// <remarks>
/// <paramref name="DownloadUrl"/> is the page a user can always open (it prefers the
/// portable zip for older releases). <paramref name="SetupUrl"/> and
/// <paramref name="SetupChecksumUrl"/> are the installer and its SHA-256 sidecar: they are
/// null for a release that only published the portable zip, and the update row falls back
/// to the release page in that case instead of running something it cannot verify.
/// <paramref name="ReleasePageUrl"/> always resolves to a safe HTTPS GitHub releases page
/// for manual inspection or download.
/// </remarks>
internal sealed record WindowsRelease(
    string Tag,
    string Version,
    string DownloadUrl,
    bool Prerelease,
    string? SetupUrl = null,
    string? SetupChecksumUrl = null,
    string ReleasePageUrl = UpdateCheck.ReleasesPage);

/// <summary>Outcome of fetching and evaluating the GitHub Releases feed.</summary>
internal enum UpdateCheckStatus
{
    UpToDate,
    UpdateAvailable,
    InvalidPayload,
    Incomplete,
}

/// <summary>Result of checking for a newer Windows client release.</summary>
internal sealed record UpdateCheckResult(UpdateCheckStatus Status, WindowsRelease? Release = null);

/// <summary>
/// Compares release versions and picks the newest <c>windows-v*</c> GitHub release.
/// </summary>
/// <remarks>
/// The Windows client has its own release track (<c>.github/workflows/windows-release.yml</c>
/// publishes <c>windows-v&lt;version&gt;</c> tags), so the plugin's tags must never be
/// offered as a client update. Versions follow the project's own
/// <c>&lt;Version&gt;</c> value, which is SemVer-shaped (<c>0.1.0-alpha</c>): build
/// metadata after '+' is ignored, and a prerelease sorts below its release.
/// </remarks>
internal static class UpdateCheck
{
    internal const string ReleasesApi = "https://api.github.com/repos/saya-ch/dsh-mobile/releases?per_page=100";

    internal const string TagPrefix = "windows-v";

    internal const string ReleasesPage = "https://github.com/saya-ch/dsh-mobile/releases";

    internal const int MaxReleasePages = 5;

    private const string ReleasePagePrefix = "https://github.com/saya-ch/dsh-mobile/releases/";

    /// <summary>Extract the version from a release tag, or null when it is not ours.</summary>
    internal static string? ParseTagVersion(string? tag)
    {
        if (string.IsNullOrWhiteSpace(tag)) return null;
        var trimmed = tag.Trim();
        if (!trimmed.StartsWith(TagPrefix, StringComparison.OrdinalIgnoreCase)) return null;
        var version = trimmed[TagPrefix.Length..].Trim();
        return ParseVersion(version).Core.Length == 0 ? null : version;
    }

    /// <summary>Whether <paramref name="version"/> carries a SemVer prerelease suffix.</summary>
    internal static bool IsPrereleaseVersion(string? version) => ParseVersion(version).Prerelease.Length > 0;

    /// <summary>Split into numeric core and prerelease identifiers.</summary>
    internal static (int[] Core, string[] Prerelease) ParseVersion(string? version)
    {
        if (string.IsNullOrWhiteSpace(version)) return ([], []);
        var text = version.Trim().TrimStart('v', 'V');
        if (!System.Text.RegularExpressions.Regex.IsMatch(text,
            @"\A[0-9]+(?:\.[0-9]+){1,3}(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?\z"))
            return ([], []);
        var plus = text.IndexOf('+');
        if (plus >= 0) text = text[..plus];
        var dash = text.IndexOf('-');
        var coreText = dash >= 0 ? text[..dash] : text;
        var preText = dash >= 0 ? text[(dash + 1)..] : string.Empty;
        var parts = coreText.Split('.');
        var core = new int[parts.Length];
        for (var i = 0; i < parts.Length; i++)
        {
            if (!int.TryParse(parts[i], out core[i])) return ([], []);
        }
        var prerelease = preText.Length == 0
            ? []
            : preText.Split('.', StringSplitOptions.RemoveEmptyEntries);
        return (core, prerelease);
    }

    /// <summary>
    /// SemVer precedence: <paramref name="candidate"/> &gt; <paramref name="current"/>.
    /// </summary>
    internal static bool IsNewer(string? candidate, string? current)
    {
        var (candidateCore, candidatePre) = ParseVersion(candidate);
        var (currentCore, currentPre) = ParseVersion(current);
        if (candidateCore.Length == 0) return false;
        if (currentCore.Length == 0) return true;
        var length = Math.Max(candidateCore.Length, currentCore.Length);
        for (var index = 0; index < length; index++)
        {
            var left = index < candidateCore.Length ? candidateCore[index] : 0;
            var right = index < currentCore.Length ? currentCore[index] : 0;
            if (left != right) return left > right;
        }
        // Same numeric core: a release outranks any prerelease of that core.
        if (candidatePre.Length == 0 && currentPre.Length > 0) return true;
        if (candidatePre.Length > 0 && currentPre.Length == 0) return false;
        for (var index = 0; index < Math.Max(candidatePre.Length, currentPre.Length); index++)
        {
            if (index >= candidatePre.Length) return false;
            if (index >= currentPre.Length) return true;
            var left = candidatePre[index];
            var right = currentPre[index];
            var leftNumeric = int.TryParse(left, out var leftValue);
            var rightNumeric = int.TryParse(right, out var rightValue);
            if (leftNumeric && rightNumeric)
            {
                if (leftValue != rightValue) return leftValue > rightValue;
                continue;
            }
            // Numeric identifiers always have lower precedence than alphanumeric ones.
            if (leftNumeric != rightNumeric) return !leftNumeric;
            var comparison = string.Compare(left, right, StringComparison.Ordinal);
            if (comparison != 0) return comparison > 0;
        }
        return false;
    }

    /// <summary>
    /// Parse a GitHub RFC 5988 <c>Link</c> header and return the <c>rel="next"</c> URL when
    /// it points to <c>https://api.github.com/</c>.
    /// </summary>
    internal static bool TryGetNextPage(string? linkHeader, out string? nextUrl)
    {
        nextUrl = null;
        if (string.IsNullOrWhiteSpace(linkHeader)) return true;
        foreach (var part in linkHeader.Split(','))
        {
            var segments = part.Split(';', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
            if (segments.Length < 2) continue;
            var urlToken = segments[0];

            var isNext = false;
            for (var index = 1; index < segments.Length; index++)
            {
                if (string.Equals(segments[index], "rel=\"next\"", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(segments[index], "rel=next", StringComparison.OrdinalIgnoreCase))
                {
                    isNext = true;
                    break;
                }
            }
            if (!isNext) continue;
            if (!urlToken.StartsWith('<') || !urlToken.EndsWith('>')) return false;
            var candidate = urlToken[1..^1].Trim();
            if (Uri.TryCreate(candidate, UriKind.Absolute, out var uri) &&
                string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase) &&
                string.Equals(uri.Host, "api.github.com", StringComparison.OrdinalIgnoreCase) &&
                uri.IsDefaultPort && uri.UserInfo.Length == 0 &&
                uri.AbsolutePath == "/repos/saya-ch/dsh-mobile/releases")
            {
                nextUrl = uri.ToString();
                return true;
            }
            return false;
        }
        return true;
    }

    /// <summary>
    /// Restrict the human-facing release page URL to this repository's HTTPS Releases tree.
    /// </summary>
    internal static string ValidateReleasePageUrl(string? htmlUrl)
    {
        if (string.IsNullOrWhiteSpace(htmlUrl)) return ReleasesPage;
        var trimmed = htmlUrl.Trim();
        if (!Uri.TryCreate(trimmed, UriKind.Absolute, out var uri) ||
            !string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
        {
            return ReleasesPage;
        }
        var normalized = uri.ToString();
        return normalized.Equals(ReleasesPage, StringComparison.OrdinalIgnoreCase) ||
               normalized.StartsWith(ReleasePagePrefix, StringComparison.OrdinalIgnoreCase)
            ? normalized
            : ReleasesPage;
    }

    /// <summary>
    /// Parse one page of the GitHub Releases JSON array into candidate Windows releases.
    /// Returns false when the payload is empty, malformed JSON, or not a JSON array.
    /// </summary>
    internal static bool TryParsePage(string? releasesJson, out List<WindowsRelease> releases)
    {
        releases = [];
        if (string.IsNullOrWhiteSpace(releasesJson)) return false;
        try
        {
            using var document = JsonDocument.Parse(releasesJson);
            if (document.RootElement.ValueKind != JsonValueKind.Array) return false;
            foreach (var release in document.RootElement.EnumerateArray())
            {
                if (release.ValueKind != JsonValueKind.Object) continue;
                // A draft is not published, so it must never be offered.
                if (release.TryGetProperty("draft", out var draft) && draft.ValueKind == JsonValueKind.True)
                    continue;
                if (!release.TryGetProperty("tag_name", out var tagElement) ||
                    tagElement.ValueKind != JsonValueKind.String)
                    continue;
                var tag = tagElement.GetString() ?? string.Empty;
                var version = ParseTagVersion(tag);
                if (version is null) continue;
                var prerelease = (release.TryGetProperty("prerelease", out var pre) &&
                                  pre.ValueKind == JsonValueKind.True) ||
                                 IsPrereleaseVersion(version);
                var links = CollectAssets(release);
                var pageUrl = PageUrl(release);
                var releasePageUrl = ValidateReleasePageUrl(pageUrl);
                var url = links.Zip ?? links.Setup ?? releasePageUrl;
                releases.Add(new WindowsRelease(tag, version, url, prerelease, links.Setup, links.Checksum, releasePageUrl));
            }
            return true;
        }
        catch (JsonException)
        {
            return false;
        }
    }

    /// <summary>
    /// Pick the newest published <c>windows-v*</c> release newer than
    /// <paramref name="currentVersion"/>. Returns null when the client is up to date,
    /// when the payload is unusable, or when no qualifying client release exists yet.
    /// </summary>
    internal static WindowsRelease? SelectLatest(
        string? releasesJson,
        string? currentVersion,
        bool? includePrereleases = null)
    {
        if (!TryParsePage(releasesJson, out var releases)) return null;
        return SelectBestCandidate(releases, currentVersion, includePrereleases ?? IsPrereleaseVersion(currentVersion));
    }

    /// <summary>
    /// Fetch up to <paramref name="maxPages"/> pages from the GitHub Releases API, stopping
    /// once a page offers a newer client. A current or older tag cannot rule out a later page.
    /// </summary>
    internal static async Task<UpdateCheckResult> FetchLatestAsync(
        HttpClient client,
        string? currentVersion,
        CancellationToken ct,
        bool? includePrereleases = null,
        int maxPages = MaxReleasePages)
    {
        var allowPrereleases = includePrereleases ?? IsPrereleaseVersion(currentVersion);
        var nextUrl = ReleasesApi;
        var limit = Math.Clamp(maxPages, 1, MaxReleasePages);

        for (var page = 0; page < limit && !string.IsNullOrEmpty(nextUrl); page++)
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, nextUrl);
            request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/vnd.github+json"));
            using var response = await client.SendAsync(request, HttpCompletionOption.ResponseContentRead, ct)
                .ConfigureAwait(false);
            response.EnsureSuccessStatusCode();
            var json = await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
            if (!TryParsePage(json, out var pageReleases))
            {
                return new UpdateCheckResult(UpdateCheckStatus.InvalidPayload);
            }

            var best = SelectBestCandidate(pageReleases, currentVersion, allowPrereleases);
            if (best is not null) return new UpdateCheckResult(UpdateCheckStatus.UpdateAvailable, best);

            var links = response.Headers.TryGetValues("Link", out var linkValues) ? string.Join(", ", linkValues) : null;
            if (!TryGetNextPage(links, out nextUrl)) return new UpdateCheckResult(UpdateCheckStatus.InvalidPayload);
        }

        return new UpdateCheckResult(nextUrl is null ? UpdateCheckStatus.UpToDate : UpdateCheckStatus.Incomplete);
    }

    private static WindowsRelease? SelectBestCandidate(
        IEnumerable<WindowsRelease> candidates,
        string? currentVersion,
        bool allowPrereleases)
    {
        WindowsRelease? best = null;
        foreach (var candidate in candidates)
        {
            if (!allowPrereleases && candidate.Prerelease) continue;
            if (best is null || IsNewer(candidate.Version, best.Version)) best = candidate;
        }
        if (best is null || !IsNewer(best.Version, currentVersion)) return null;
        return best;
    }

    /// <summary>Download URLs of the assets the updater can use, when the release has them.</summary>
    private readonly record struct Assets(string? Zip, string? Setup, string? Checksum);

    /// <summary>
    /// Collect the portable zip, the installer and the installer's checksum sidecar.
    /// Non-HTTPS asset URLs are ignored so a malformed or tampered entry cannot downgrade transport.
    /// </summary>
    private static Assets CollectAssets(JsonElement release)
    {
        if (!release.TryGetProperty("assets", out var assets) ||
            assets.ValueKind != JsonValueKind.Array) return default;
        string? zip = null, setup = null, checksum = null;
        foreach (var asset in assets.EnumerateArray())
        {
            if (asset.ValueKind != JsonValueKind.Object) continue;
            if (!asset.TryGetProperty("name", out var nameElement) ||
                nameElement.ValueKind != JsonValueKind.String) continue;
            if (!asset.TryGetProperty("browser_download_url", out var urlElement) ||
                urlElement.ValueKind != JsonValueKind.String) continue;
            var name = nameElement.GetString() ?? string.Empty;
            var url = urlElement.GetString();
            if (!IsHttpsUrl(url)) continue;
            if (name.EndsWith(".exe.sha256", StringComparison.OrdinalIgnoreCase)) checksum ??= url;
            else if (name.EndsWith(".zip", StringComparison.OrdinalIgnoreCase)) zip ??= url;
            else if (name.EndsWith("-setup.exe", StringComparison.OrdinalIgnoreCase)) setup ??= url;
        }
        return new Assets(zip, setup, checksum);
    }

    private static bool IsHttpsUrl(string? value) =>
        !string.IsNullOrWhiteSpace(value) &&
        Uri.TryCreate(value.Trim(), UriKind.Absolute, out var uri) &&
        string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase);

    private static string? PageUrl(JsonElement release) =>
        release.TryGetProperty("html_url", out var element) &&
        element.ValueKind == JsonValueKind.String
            ? element.GetString() : null;
}
