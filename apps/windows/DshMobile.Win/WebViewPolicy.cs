using System.IO;

namespace DshMobile.Win;

/// <summary>
/// Same-origin decisions for the WebView2 surface, mirroring Android's
/// SecureWebViewClient/GatewayUrlPolicy: only the exact paired gateway
/// authority (host and port) is trusted for navigation, downloads and the
/// microphone. Kept free of WebView2 types so it stays unit-testable.
/// </summary>
internal static class WebViewPolicy
{
    private static bool HasExplicitUserInfo(string raw)
    {
        var schemeEnd = raw.IndexOf("://", StringComparison.Ordinal);
        if (schemeEnd < 0)
            return raw.Contains('\\');
        var authorityStart = schemeEnd + 3;
        var authorityEnd = raw.Length;
        foreach (var delimiter in new[] { '/', '?', '#' })
        {
            var idx = raw.IndexOf(delimiter, authorityStart);
            if (idx >= 0 && idx < authorityEnd) authorityEnd = idx;
        }
        var authority = raw[authorityStart..authorityEnd];
        return authority.Contains('@') || authority.Contains('\\');
    }

    internal static bool IsSameGatewayOrigin(string? raw, string? gatewayOrigin)
    {
        if (string.IsNullOrWhiteSpace(raw) || string.IsNullOrWhiteSpace(gatewayOrigin))
            return false;
        if (HasExplicitUserInfo(raw) || HasExplicitUserInfo(gatewayOrigin))
            return false;
        if (!Uri.TryCreate(raw, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps)
            return false;
        if (!Uri.TryCreate(gatewayOrigin, UriKind.Absolute, out var expected) ||
            expected.Scheme != Uri.UriSchemeHttps)
            return false;
        return string.Equals(uri.GetLeftPart(UriPartial.Authority),
            expected.GetLeftPart(UriPartial.Authority), StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// Downloads may originate either from the exact paired HTTPS gateway origin
    /// or from a strict single-segment same-origin <c>blob:https://host[:port]/id</c>
    /// object URL minted by that page.
    /// </summary>
    internal static bool IsAllowedDownload(string? rawUri, string? expectedOrigin)
    {
        if (string.IsNullOrWhiteSpace(rawUri) || string.IsNullOrWhiteSpace(expectedOrigin))
            return false;
        if (IsSameGatewayOrigin(rawUri, expectedOrigin))
            return true;
        if (!rawUri.StartsWith("blob:", StringComparison.OrdinalIgnoreCase))
            return false;

        var innerRaw = rawUri[5..];
        if (!innerRaw.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
            return false;
        foreach (var ch in innerRaw)
        {
            if (char.IsWhiteSpace(ch) || char.IsControl(ch))
                return false;
        }
        if (innerRaw.IndexOfAny(['@', '\\', '?', '#']) >= 0)
            return false;
        if (innerRaw.Contains("..", StringComparison.Ordinal) ||
            innerRaw.Contains("%2e%2e", StringComparison.OrdinalIgnoreCase) ||
            innerRaw.Contains("%2f", StringComparison.OrdinalIgnoreCase) ||
            innerRaw.Contains("%5c", StringComparison.OrdinalIgnoreCase))
            return false;

        var slash = innerRaw.IndexOf('/', 8);
        if (slash <= 8 || slash >= innerRaw.Length - 1)
            return false;
        var id = innerRaw[(slash + 1)..];
        if (id.Contains('/') || id is "." or "..")
            return false;

        var innerOrigin = innerRaw[..slash];
        return IsSameGatewayOrigin(innerOrigin, expectedOrigin);
    }

    /// <summary>
    /// Prefer WebView2's validated suggested file name (which preserves the
    /// anchor's <c>download</c> attribute or Content-Disposition header), falling
    /// back to the HTTPS URL basename and using <c>"download"</c> instead of a
    /// raw object-URL UUID for <c>blob:</c> downloads.
    /// </summary>
    internal static string SuggestedDownloadFileName(string? resultFilePath, string? rawUri)
    {
        if (TryExtractSafeFileName(resultFilePath, out var fromResult))
            return fromResult;
        if (rawUri is not null && rawUri.StartsWith("blob:", StringComparison.OrdinalIgnoreCase))
            return "download";
        if (Uri.TryCreate(rawUri, UriKind.Absolute, out var uri) && uri.Scheme == Uri.UriSchemeHttps)
        {
            var localPath = uri.LocalPath.TrimEnd('/');
            if (TryExtractSafeFileName(localPath, out var fromUri))
                return fromUri;
        }
        return "download";
    }

    private static bool TryExtractSafeFileName(string? candidate, out string fileName)
    {
        fileName = string.Empty;
        if (string.IsNullOrWhiteSpace(candidate))
            return false;
        if (candidate.EndsWith('/') || candidate.EndsWith('\\'))
            return false;
        var lastSeparator = candidate.LastIndexOfAny(['/', '\\']);
        var name = lastSeparator >= 0 ? candidate[(lastSeparator + 1)..] : candidate;
        if (string.IsNullOrWhiteSpace(name) || name is "." or "..")
            return false;
        if (name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0)
            return false;
        foreach (var ch in name)
        {
            if (char.IsControl(ch))
                return false;
        }
        fileName = name;
        return true;
    }
}
