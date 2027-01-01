using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;

namespace DshMobile.Win;

/// <summary>
/// Strict parser for the dsh-mobile-iroh pairing QR payload.
/// Mirrors src/iroh-pairing.ts and IrohPairingDescriptor.kt: exact flat field set with
/// optional relay array and policy, identity-derived origin, self-signed CA whose SHA-256 DER
/// fingerprint is instanceId.
/// </summary>
internal sealed record PairingDescriptor(
    string EndpointId,
    int LocalPort,
    string Hostname,
    string Origin,
    string IrohCode,
    string GatewayToken,
    X509Certificate2 Ca,
    byte[] CaDer,
    string InstanceId,
    long ExpiresAt,
    string[]? RelayUrls = null,
    string? RelayPolicy = null)
{
    internal const int MaxBytes = 2200;
    internal const int MaxCaBytes = 1536;
    internal const int MaxRelayUrls = 8;
    /// <summary>The encoded relay list has to fit the pairing descriptor.</summary>
    internal const int MaxRelayTotalBytes = 512;
    internal const long MaxLifetimeMs = 600_000L;

    private static readonly string[] Fields =
    [
        "version", "type", "endpointId", "origin", "localPort", "irohCode",
        "gatewayToken", "caCertificate", "instanceId", "expiresAt"
    ];

    internal static void ValidateRelayPolicy(string? policy, string[]? relayUrls)
    {
        if (policy is null) return;
        if (policy is not ("custom-only" or "relay-only") || relayUrls is not { Length: > 0 })
            throw new FormatException("invalid relayPolicy or missing relay URLs");
        foreach (var relay in relayUrls)
        {
            var host = new Uri(relay, UriKind.Absolute).Host.TrimEnd('.').ToLowerInvariant();
            if (host == "relay.saya.work" || new[] { "iroh.link", "n0.computer", "iroh.network" }
                .Any(domain => host == domain || host.EndsWith("." + domain, StringComparison.Ordinal)))
                throw new FormatException("strict relayPolicy requires custom relay domains");
        }
    }

    /// <summary>Canonical https origins only; preserves order, deduplicates, bounded.</summary>
    internal static string[] NormalizeRelayUrls(IEnumerable<string> values)
    {
        var list = values.ToList();
        if (list.Count > MaxRelayUrls) throw new FormatException("too many relay URLs");
        var output = new List<string>();
        foreach (var raw in list)
        {
            var text = raw.Trim();
            if (text.Length == 0) throw new FormatException("relay URL is empty");
            if (!Uri.TryCreate(text, UriKind.Absolute, out var uri) ||
                !string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase) ||
                string.IsNullOrEmpty(uri.Host) || uri.UserInfo.Length > 0 || uri.Query.Length > 0 ||
                uri.Fragment.Length > 0 || (uri.AbsolutePath.Length > 0 && uri.AbsolutePath != "/") ||
                uri.Port is < 1 or > 65535)
                throw new FormatException("relay URL must be an https origin without credentials, path, query or fragment");
            // Only relay domain names are accepted: an IP literal pins an address
            // the operator cannot rename.
            var host = RelayHost(text);
            if (IsIpLiteral(host))
                throw new FormatException("relay URL must use a domain name, not an IP address");
            var port = uri.IsDefaultPort || uri.Port == 443 ? "" : $":{uri.Port}";
            var normalized = $"https://{host.ToLowerInvariant()}{port}/";
            if (!output.Contains(normalized)) output.Add(normalized);
        }
        // The encoded relay list has to fit the pairing descriptor, so its total
        // size is bounded as well as its length.
        var totalBytes = output.Sum(url => Encoding.UTF8.GetByteCount(url));
        if (totalBytes > MaxRelayTotalBytes)
            throw new FormatException("relay URLs exceed the pairing descriptor budget");
        return output.ToArray();
    }

    /// <summary>
    /// The host as the URL spells it. The parser canonicalizes a fully qualified
    /// name by dropping its root label, and the relay list of a device has to
    /// stay byte for byte the list the plugin sent.
    /// </summary>
    private static string RelayHost(string text)
    {
        var authority = text;
        var scheme = authority.IndexOf("://", StringComparison.Ordinal);
        if (scheme >= 0) authority = authority[(scheme + 3)..];
        var end = authority.IndexOfAny(['/', '?', '#']);
        if (end >= 0) authority = authority[..end];
        var userInfo = authority.LastIndexOf('@');
        if (userInfo >= 0) authority = authority[(userInfo + 1)..];
        if (authority.StartsWith('['))
        {
            var close = authority.IndexOf(']');
            return close >= 0 ? authority[..(close + 1)] : authority;
        }
        var colon = authority.LastIndexOf(':');
        return colon >= 0 ? authority[..colon] : authority;
    }

    /// <summary>IPv4 and IPv6 literals, with or without brackets, are not relay host names.</summary>
    private static bool IsIpLiteral(string host)
    {
        var bare = host.StartsWith('[') && host.EndsWith(']') ? host[1..^1] : host;
        // A trailing dot is the root label of a fully qualified name; it must
        // not hide the address the name points at.
        bare = bare.TrimEnd('.');
        if (bare.Length == 0) return false;
        if (bare.Contains(':')) return bare.All(IsHexOrSeparator);
        // A host whose last label is only digits is an address shorthand
        // (2130706433, 0177.0.0.1), never a relay domain name.
        var lastLabel = bare[(bare.LastIndexOf('.') + 1)..];
        if (lastLabel.Length > 0 && lastLabel.All(char.IsDigit)) return true;
        // A hexadecimal last label is an address shorthand too
        // (0x7f000001, relay.example.0x7f), never a relay domain name.
        if (IsHexadecimalLabel(lastLabel)) return true;
        var parts = bare.Split('.');
        return parts.Length == 4 && parts.All(part => part.Length is > 0 and <= 3 && part.All(char.IsDigit));
    }

    /// <summary>Whether the label spells an address in hexadecimal (0x7f000001).</summary>
    private static bool IsHexadecimalLabel(string label) =>
        label.Length >= 2 && label[0] == '0' && (label[1] == 'x' || label[1] == 'X') &&
        label[2..].All(c => char.IsDigit(c) || c is >= 'a' and <= 'f' || c is >= 'A' and <= 'F');

    /// <summary>Hex digits and the separators an IPv6 literal may use.</summary>
    private static bool IsHexOrSeparator(char c) =>
        char.IsDigit(c) || c is ':' or '.' or '%' ||
        (c is >= 'a' and <= 'f') || (c is >= 'A' and <= 'F');

    private static string Hex64(string value) =>
        value.Length == 64 && value.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f')
            ? value
            : throw new FormatException("invalid 64-char lowercase hex id");

    internal static string DeriveHostname(string endpointId) =>
        $"{endpointId[..32]}.{endpointId[32..]}.iroh.localhost";

    /// <summary>Canonical base64url without padding, exactly 32 bytes.</summary>
    internal static byte[] DecodeBase64Url32(string value)
    {
        var padded = value.Replace('-', '+').Replace('_', '/');
        padded += (padded.Length % 4) switch { 2 => "==", 3 => "=", _ => "" };
        byte[] raw;
        try { raw = Convert.FromBase64String(padded); }
        catch { throw new FormatException("gatewayToken is not base64url"); }
        if (raw.Length != 32 || value != Convert.ToBase64String(raw)
                .TrimEnd('=').Replace('+', '-').Replace('/', '_'))
            throw new FormatException("gatewayToken is not canonical 32-byte base64url");
        return raw;
    }

    internal static PairingDescriptor Parse(string encoded)
    {
        if (string.IsNullOrWhiteSpace(encoded) || Encoding.UTF8.GetByteCount(encoded) > MaxBytes)
            throw new FormatException("pairing descriptor is empty or oversized");

        using var doc = JsonDocument.Parse(encoded, new JsonDocumentOptions
        {
            AllowTrailingCommas = false,
            CommentHandling = JsonCommentHandling.Disallow,
            MaxDepth = 2,
        });
        if (doc.RootElement.ValueKind != JsonValueKind.Object)
            throw new FormatException("pairing descriptor must be a flat object");

        var props = doc.RootElement.EnumerateObject().ToList();
        var hasRelay = props.Any(p => p.Name == "relay");
        var hasRelayPolicy = props.Any(p => p.Name == "relayPolicy");
        var expectedFields = hasRelay ? Fields.Append("relay").ToArray() : Fields;
        if (hasRelayPolicy) expectedFields = expectedFields.Append("relayPolicy").ToArray();
        if (props.Count != expectedFields.Length ||
            !props.Select(p => p.Name).OrderBy(n => n).SequenceEqual(expectedFields.OrderBy(n => n)) ||
            props.Any(p => p.Value.ValueKind == JsonValueKind.Object ||
                (p.Value.ValueKind == JsonValueKind.Array && p.Name != "relay")))
            throw new FormatException("pairing descriptor fields do not match the contract");

        string Str(string name) => props.Single(p => p.Name == name).Value.ValueKind == JsonValueKind.String
            ? props.Single(p => p.Name == name).Value.GetString()!
            : throw new FormatException($"{name} must be a string");
        long Int(string name)
        {
            var v = props.Single(p => p.Name == name).Value;
            if (v.ValueKind != JsonValueKind.Number || !v.TryGetInt64(out var n) || n < 0)
                throw new FormatException($"{name} must be a non-negative integer");
            return n;
        }

        if (Int("version") != 1 || Str("type") != "dsh-mobile-iroh-pairing")
            throw new FormatException("unsupported pairing descriptor version");

        var endpointId = Hex64(Str("endpointId"));
        var portLong = Int("localPort");
        if (portLong is < 1024 or > 65535) throw new FormatException("localPort out of range");
        var port = (int)portLong;
        var hostname = DeriveHostname(endpointId);
        var origin = $"https://{hostname}:{port}";
        if (Str("origin") != origin) throw new FormatException("origin does not match the endpoint identity");

        var code = Str("irohCode");
        if (code.Length != 6 || !code.All(c => c is >= '0' and <= '9'))
            throw new FormatException("irohCode must be six decimal digits");

        var token = Str("gatewayToken");
        DecodeBase64Url32(token);

        var instanceId = Hex64(Str("instanceId"));
        var now = DateTimeOffset.UtcNow;
        var nowMs = now.ToUnixTimeMilliseconds();
        var expiresAt = Int("expiresAt");
        if (expiresAt <= nowMs || expiresAt - nowMs > MaxLifetimeMs)
            throw new FormatException("pairing descriptor expired or lifetime too long");

        var caText = Str("caCertificate");
        if (caText.Length == 0 || caText.Length > 2048)
            throw new FormatException("caCertificate length out of range");
        byte[] der;
        try { der = Convert.FromBase64String(caText); }
        catch { throw new FormatException("caCertificate is not base64"); }
        if (der.Length == 0 || der.Length > MaxCaBytes || Convert.ToBase64String(der) != caText)
            throw new FormatException("caCertificate is not canonical base64 DER");
        if (Convert.ToHexString(SHA256.HashData(der)).ToLowerInvariant() != instanceId)
            throw new FormatException("CA fingerprint does not match instanceId");

        X509Certificate2 ca;
        try { ca = new X509Certificate2(der); }
        catch { throw new FormatException("caCertificate is not an X.509 certificate"); }
        if (!ca.RawData.SequenceEqual(der) || !CertificatePolicy.IsSelfSignedCa(ca))
            throw new FormatException("caCertificate must be a self-signed CA");
        if (now.UtcDateTime < ca.NotBefore.ToUniversalTime() ||
            DateTimeOffset.FromUnixTimeMilliseconds(expiresAt).UtcDateTime > ca.NotAfter.ToUniversalTime())
            throw new FormatException("CA validity does not cover the pairing window");

        string[]? relayUrls = null;
        if (hasRelay)
        {
            var relayElement = props.Single(p => p.Name == "relay").Value;
            if (relayElement.ValueKind != JsonValueKind.Array || relayElement.GetArrayLength() == 0 ||
                relayElement.GetArrayLength() > MaxRelayUrls ||
                relayElement.EnumerateArray().Any(item => item.ValueKind != JsonValueKind.String))
                throw new FormatException("relay must be a non-empty array of https URLs");
            relayUrls = NormalizeRelayUrls(relayElement.EnumerateArray().Select(item => item.GetString()!));
        }

        var relayPolicy = hasRelayPolicy ? Str("relayPolicy") : null;
        ValidateRelayPolicy(relayPolicy, relayUrls);
        return new PairingDescriptor(endpointId, port, hostname, origin, code, token, ca, der, instanceId,
            expiresAt, relayUrls, relayPolicy);
    }
}
