using System.IO;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

using DshMobile.Win.Resources;

namespace DshMobile.Win;

/// <summary>
/// One paired computer. One-time secrets (irohCode, gatewayToken) are never persisted.
/// The long-lived deviceToken is sealed with Windows DPAPI for the current user before
/// it reaches disk, so the portable folder stays copyable without exposing credentials.
/// The CA is pinned to instanceId again on every load, so a tampered store cannot
/// introduce a new trust anchor.
/// </summary>
internal sealed class SavedDevice
{
    private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("DshMobile.Win/device-token/v1");
    private X509Certificate2? _ca;

    public string EndpointId { get; set; } = string.Empty;
    /// <summary>"iroh" (sidecar transport) or "lan"/"remote" (direct HTTPS transport).
    /// Direct devices use the CA instance id as EndpointId, which keeps the store key stable.</summary>
    public string Channel { get; set; } = "iroh";
    public string Name { get; set; } = string.Empty;
    public string Hostname { get; set; } = string.Empty;
    public string Origin { get; set; } = string.Empty;
    public int LocalPort { get; set; }
    public string InstanceId { get; set; } = string.Empty;
    public string CaDerBase64 { get; set; } = string.Empty;
    /// <summary>Direct-only: a public-CA remote key whose gateway answered 404 for
    /// ca.cer runs on platform trust instead of a pinned pairing CA.</summary>
    public bool PlatformTrust { get; set; }
    /// <summary>
    /// Persisted from the pairing link (PairingKey.requiresCa). dsh2 = true: a 404
    /// from ca.cer is a hard identity mismatch, never a platform-trust downgrade.
    /// iroh descriptors also always carry their pinned CA.
    /// </summary>
    public bool RequiresCa { get; set; }
    public string DeviceId { get; set; } = string.Empty;
    public string ProtectedDeviceToken { get; set; } = string.Empty;
    public long DeviceExpiresAt { get; set; }
    public long PairedAt { get; set; }

    /// <summary>Optional relay origins from the pairing descriptor; empty keeps n0 relays.</summary>
    public string[] RelayUrls { get; set; } = [];

    /// <summary>Only explicit pairing can select a strict relay policy.</summary>
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? RelayPolicy { get; init; }

    /// <summary>
    /// Manual position in the device list; lower comes first. Zero means "not arranged
    /// yet" - every record written before this field existed - so those rows keep the
    /// previous newest-first order and an upgrade needs no migration write.
    /// </summary>
    public int SortOrder { get; set; }

    /// <summary>When this computer was last opened from this client; 0 means never.</summary>
    public long LastConnectedAt { get; set; }

    [JsonIgnore]
    internal X509Certificate2 Ca => _ca ??= new X509Certificate2(Convert.FromBase64String(CaDerBase64));

    [JsonIgnore]
    internal bool CanReconnect =>
        !string.IsNullOrEmpty(ProtectedDeviceToken) &&
        !string.IsNullOrEmpty(DeviceId) &&
        DeviceExpiresAt > DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 30_000L;

    [JsonIgnore]
    internal string ShortId => EndpointId.Length >= 12 ? EndpointId[..12] : EndpointId;

    [JsonIgnore]
    internal bool HasPinnedCa => CaDerBase64.Length > 0;

    internal static SavedDevice FromDescriptor(PairingDescriptor descriptor) => new()
    {
        Channel = nameof(AccessChannel.Iroh).ToLowerInvariant(),
        EndpointId = descriptor.EndpointId,
        Name = string.Format(Strings.DeviceList_DefaultComputerName, descriptor.EndpointId[..8]),
        Hostname = descriptor.Hostname,
        Origin = descriptor.Origin,
        LocalPort = descriptor.LocalPort,
        InstanceId = descriptor.InstanceId,
        CaDerBase64 = Convert.ToBase64String(descriptor.CaDer),
        RequiresCa = true, // the descriptor's CA is mandatory, never downgradeable
        RelayUrls = descriptor.RelayUrls ?? [],
        RelayPolicy = descriptor.RelayPolicy,
        PairedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
    };

    internal static SavedDevice FromUrlPairing(UrlPairing link) => new()
    {
        Channel = link.Mode.ToString().ToLowerInvariant(),
        EndpointId = link.InstanceId,
        Name = string.Format(Strings.DeviceList_DefaultComputerName, link.InstanceId[..8]),
        Hostname = link.Hostname,
        Origin = link.Origin,
        LocalPort = link.Port,
        InstanceId = link.InstanceId,
        CaDerBase64 = string.Empty, // filled after the ca.cer bootstrap
        RequiresCa = link.RequiresCa,
        PairedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
    };

    /// <summary>
    /// Follows a moved gateway (e.g. a rotated cpolar address): the new link
    /// must carry the same instanceId, otherwise it is a different computer.
    /// Keeps the user-visible name; network fields, the CA pin and the old
    /// device token are replaced, so the adopted record must complete a fresh
    /// native-pair with the new link's one-time token.
    /// </summary>
    internal SavedDevice AdoptNewOrigin(UrlPairing link)
    {
        if (link.InstanceId != InstanceId)
            throw new FormatException(Strings.Pairing_NotSameComputer);
        // A record that already trusts a pinned CA must never adopt a link that drops that
        // requirement, or following a dsh1/legacy link would move it onto platform trust and
        // discard the pin. The test is on the actual anchor, not only on RequiresCa: a LAN
        // record paired from a legacy fragment is RequiresCa=false while its CA is pinned
        // (the bootstrap stores the fetched CA), so checking RequiresCa alone would miss it.
        if ((RequiresCa || HasPinnedCa) && !link.RequiresCa)
            throw new FormatException(Strings.Pairing_CaDowngradeRejected);
        return new SavedDevice
        {
            Channel = link.Mode.ToString().ToLowerInvariant(),
            EndpointId = link.InstanceId,
            Name = Name,
            Hostname = link.Hostname,
            Origin = link.Origin,
            LocalPort = link.Port,
            InstanceId = link.InstanceId,
            CaDerBase64 = string.Empty, // re-bootstrap from the new origin
            PlatformTrust = false,
            RequiresCa = RequiresCa || link.RequiresCa,
            PairedAt = PairedAt,
        };
    }

    internal void SetDeviceToken(string token) =>
        ProtectedDeviceToken = Convert.ToBase64String(ProtectedData.Protect(
            Encoding.UTF8.GetBytes(token), Entropy, DataProtectionScope.CurrentUser));

    internal string? GetDeviceToken()
    {
        if (string.IsNullOrEmpty(ProtectedDeviceToken)) return null;
        try
        {
            return Encoding.UTF8.GetString(ProtectedData.Unprotect(
                Convert.FromBase64String(ProtectedDeviceToken), Entropy, DataProtectionScope.CurrentUser));
        }
        // An unusable record must read as "no credential", because every caller turns
        // null into "paste the current link again". Catching only CryptographicException
        // let a hand-edited or truncated token escape as a FormatException from
        // Convert.FromBase64String and surface as an unhandled-exception dialog.
        catch (Exception error) when (error is CryptographicException or FormatException or ArgumentException)
        {
            return null;
        }
    }

    /// <summary>Re-verify every persisted trust field before the record may be used.</summary>
    internal void Validate()
    {
        if (Channel is not ("iroh" or "lan" or "remote"))
            throw new FormatException("bad channel");
        // Records written before RequiresCa existed: a remote device that already
        // carries a pinned CA must keep requiring one (PairingTrust.preserveRemotePin).
        if (Channel == "remote" && CaDerBase64.Length > 0) RequiresCa = true;
        if (PlatformTrust && (Channel != "remote" || RequiresCa || CaDerBase64.Length > 0))
            throw new FormatException("platform trust conflicts with the pairing CA requirement");
        if (InstanceId.Length != 64 || !InstanceId.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f'))
            throw new FormatException("bad instanceId");
        if (LocalPort is < 1 or > 65535) throw new FormatException("bad localPort");
        if (Channel == "iroh")
        {
            if (EndpointId.Length != 64 || !EndpointId.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f'))
                throw new FormatException("bad endpointId");
            if (LocalPort is < 1024 or > 65535) throw new FormatException("bad localPort");
            if (Hostname != PairingDescriptor.DeriveHostname(EndpointId) ||
                Origin != $"https://{Hostname}:{LocalPort}")
                throw new FormatException("origin does not match the endpoint identity");
            if (RelayUrls is null || RelayUrls.Length > PairingDescriptor.MaxRelayUrls ||
                !RelayUrls.SequenceEqual(PairingDescriptor.NormalizeRelayUrls(RelayUrls)))
                throw new FormatException("bad relay URLs");
            PairingDescriptor.ValidateRelayPolicy(RelayPolicy, RelayUrls);
        }
        else
        {
            if (RelayPolicy is not null) throw new FormatException("relayPolicy requires iroh");
            if (EndpointId != InstanceId) throw new FormatException("direct device key must be the instance id");
            if (Hostname.Length == 0 || Hostname.Any(c => c > 0x7f))
                throw new FormatException("bad direct hostname");
            if (Origin != UrlPairing.SerializeOrigin(Hostname, LocalPort))
                throw new FormatException("origin does not match the direct hostname");
        }

        if (CaDerBase64.Length == 0)
        {
            // Only a public-CA remote key (dsh1 / legacy) paired without a CA may run
            // on platform trust. A dsh2 key (RequiresCa) must never be stored without
            // its pin, even if an attacker edited devices.json.
            if (Channel != "remote" || !PlatformTrust || RequiresCa)
                throw new FormatException("missing pinned CA");
            return;
        }
        var der = Convert.FromBase64String(CaDerBase64);
        if (der.Length is 0 or > PairingDescriptor.MaxCaBytes ||
            Convert.ToBase64String(der) != CaDerBase64)
            throw new FormatException("bad CA encoding");
        if (Convert.ToHexString(SHA256.HashData(der)).ToLowerInvariant() != InstanceId)
            throw new FormatException("CA fingerprint does not match instanceId");
        if (!CertificatePolicy.IsSelfSignedCa(Ca)) throw new FormatException("CA is not self-signed");
    }
}

/// <summary>Immutable request-time pairing and relay state; never logged.</summary>
internal sealed record RelayUpdateSnapshot(
    string EndpointId, string InstanceId, string DeviceId, string ProtectedDeviceToken,
    string CaDerBase64, string? RelayPolicy, string[] RelayUrls)
{
    internal static RelayUpdateSnapshot Capture(SavedDevice device) => new(
        device.EndpointId, device.InstanceId, device.DeviceId, device.ProtectedDeviceToken,
        device.CaDerBase64, device.RelayPolicy, [.. device.RelayUrls]);

    internal bool Matches(SavedDevice device) =>
        EndpointId == device.EndpointId && InstanceId == device.InstanceId &&
        DeviceId == device.DeviceId && ProtectedDeviceToken == device.ProtectedDeviceToken &&
        CaDerBase64 == device.CaDerBase64 && RelayPolicy == device.RelayPolicy &&
        RelayUrls.SequenceEqual(device.RelayUrls);
}

/// <summary>Atomic, tolerant store for the paired-computer list.</summary>
internal sealed class DeviceStore
{
    private readonly string _path;
    private readonly object _gate = new();
    private readonly List<SavedDevice> _items = [];

    internal DeviceStore(string path, Action<string> log)
    {
        _path = path;
        try
        {
            if (!File.Exists(path)) return;
            using var doc = JsonDocument.Parse(File.ReadAllText(path));
            foreach (var element in doc.RootElement.EnumerateArray())
            {
                try
                {
                    var device = element.Deserialize<SavedDevice>()
                        ?? throw new FormatException("empty record");
                    device.Validate();
                    _items.Add(device);
                }
                catch (Exception error) { log("ignored invalid saved device: " + error.Message); }
            }
            log($"loaded {_items.Count} saved device(s)");
        }
        catch (Exception error) { log("device store unreadable, starting empty: " + error.Message); }
    }

    /// <summary>
    /// The saved computers in display order: <c>SortOrder</c> first, then newest-paired.
    /// A store whose records all predate <c>SortOrder</c> therefore lists exactly as the
    /// previous release did.
    /// </summary>
    internal IReadOnlyList<SavedDevice> All
    {
        get { lock (_gate) return DeviceOrder.Order(_items); }
    }

    internal void Upsert(SavedDevice device, Action<string> log)
    {
        lock (_gate)
        {
            var index = _items.FindIndex(d => d.EndpointId == device.EndpointId);
            if (index >= 0)
            {
                device.Name = _items[index].Name;      // keep a user-visible name across renewals
                device.SortOrder = _items[index].SortOrder;
                device.LastConnectedAt = _items[index].LastConnectedAt;
                _items[index] = device;
            }
            else
            {
                // Appends below the existing rows instead of jumping to the front.
                device.SortOrder = DeviceOrder.NextSortOrder(_items);
                _items.Add(device);
            }
            Save(log);
        }
    }

    /// <summary>Record that this client opened the computer, for the "last connected" line.</summary>
    internal void MarkConnected(string endpointId, long atUnixMilliseconds, Action<string> log)
    {
        lock (_gate)
        {
            var device = _items.FirstOrDefault(d => d.EndpointId == endpointId);
            if (device is null || device.LastConnectedAt >= atUnixMilliseconds) return;
            device.LastConnectedAt = atUnixMilliseconds;
            Save(log);
        }
    }

    /// <summary>
    /// Move one row one position towards the front. Returns true when the list changed,
    /// so the caller only rebuilds and repaints on a real move.
    /// </summary>
    internal bool MoveUp(string endpointId, Action<string> log)
    {
        lock (_gate)
        {
            var ordered = DeviceOrder.Order(_items);
            if (!DeviceOrder.MoveUp(ordered, endpointId)) return false;
            // SortOrder now carries the whole arrangement, so write it back per record.
            foreach (var row in ordered) _items.First(d => d.EndpointId == row.EndpointId).SortOrder = row.SortOrder;
            Save(log);
            return true;
        }
    }

    /// <summary>Move one row to the front; false when it is already first.</summary>
    internal bool MoveToTop(string endpointId, Action<string> log)
    {
        lock (_gate)
        {
            var ordered = DeviceOrder.Order(_items);
            if (!DeviceOrder.MoveToTop(ordered, endpointId)) return false;
            foreach (var row in ordered) _items.First(d => d.EndpointId == row.EndpointId).SortOrder = row.SortOrder;
            Save(log);
            return true;
        }
    }

    /// <summary>
    /// Put a removed record back, keeping its name, its <c>SortOrder</c> and its
    /// <c>LastConnectedAt</c>, so <see cref="All"/> shows it where it was before.
    /// </summary>
    /// <remarks>
    /// Deliberately not <see cref="Upsert"/>: that keeps the *stored* record's order and
    /// assigns a new one for an unknown endpoint, which would move the restored row to
    /// the bottom. This is the undo path, so the record goes back exactly as it was.
    /// </remarks>
    internal void Restore(SavedDevice device, Action<string> log)
    {
        lock (_gate)
        {
            if (_items.Any(d => d.EndpointId == device.EndpointId)) return;
            _items.Add(device);
            Save(log);
        }
    }

    internal void Remove(string endpointId, Action<string> log)
    {
        lock (_gate)
        {
            _items.RemoveAll(d => d.EndpointId == endpointId);
            Save(log);
        }
    }

    internal void Rename(string endpointId, string name, Action<string> log)
    {
        lock (_gate)
        {
            var device = _items.FirstOrDefault(d => d.EndpointId == endpointId);
            if (device is null) return;
            device.Name = name;
            Save(log);
        }
    }

    /// <summary>
    /// Update persisted relay URLs for an existing iroh device. Returns true when
    /// the stored list actually changed and was written to disk.
    /// </summary>
    internal bool UpdateRelayUrls(
        string endpointId, string[] relayUrls, Action<string> log, string? policy = null,
        RelayUpdateSnapshot? expected = null)
    {
        lock (_gate)
        {
            var device = _items.FirstOrDefault(d => d.EndpointId == endpointId && d.Channel == "iroh");
            if (device is null || (expected is not null && !expected.Matches(device))) return false;
            // Absence is the legacy mixed policy. A gateway may rotate URLs, never
            // change the policy selected by the user's explicit pairing.
            if (device.RelayPolicy is null ? policy is not (null or "mixed") : policy != device.RelayPolicy)
                return false;
            var normalized = PairingDescriptor.NormalizeRelayUrls(relayUrls);
            if (device.RelayPolicy is not null)
            {
                try { PairingDescriptor.ValidateRelayPolicy(device.RelayPolicy, normalized); }
                catch (FormatException error)
                {
                    log("ignored invalid strict irohRelay update: " + error.Message);
                    return false;
                }
            }
            if (device.RelayUrls.SequenceEqual(normalized)) return false;
            var previous = device.RelayUrls;
            device.RelayUrls = normalized;
            if (Save(log)) return true;
            device.RelayUrls = previous;
            return false;
        }
    }

    private bool Save(Action<string> log)
    {
        try
        {
            var directory = Path.GetDirectoryName(_path);
            if (!string.IsNullOrEmpty(directory)) Directory.CreateDirectory(directory);
            var json = JsonSerializer.Serialize(_items, new JsonSerializerOptions { WriteIndented = true });
            var temporary = _path + ".tmp";
            File.WriteAllText(temporary, json, new UTF8Encoding(false));
            File.Move(temporary, _path, overwrite: true);
            return true;
        }
        catch (Exception error)
        {
            log("device store save failed: " + error.Message);
            return false;
        }
    }
}
