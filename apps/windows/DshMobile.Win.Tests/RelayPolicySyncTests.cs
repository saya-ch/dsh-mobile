using System.Text;
using System.Text.Json;
using Xunit;

namespace DshMobile.Win.Tests;

public class RelayPolicySyncTests
{
    private static string Session(string extension, bool pair = false)
    {
        var future = DateTimeOffset.UtcNow.AddHours(1).ToUnixTimeMilliseconds();
        return "{\"instanceId\":\"id\",\"deviceId\":\"device\",\"sessionToken\":\"session\",\"csrfToken\":\"csrf\",\"sessionExpiresAt\":" + future +
            (pair ? ",\"deviceToken\":\"credential\",\"deviceExpiresAt\":" + future : "") + extension + "}";
    }

    [Fact]
    public void BuildPostRequestHeadSendsBackwardCompatibleRelaySyncHeaders()
    {
        var device = new SavedDevice
        {
            Channel = "iroh",
            Hostname = "peer.iroh.localhost",
            Origin = "https://peer.iroh.localhost:25443",
            LocalPort = 25443,
        };
        var head = GatewayAuth.BuildPostRequestHead(device, "/mobile-access/auth/native-probe", 42);
        Assert.Contains("X-DSH-Mobile-Iroh-Relay: 1\r\n", head);
        Assert.Contains("X-DSH-Mobile-Iroh-Relay-Policy: 1\r\n", head);
        Assert.DoesNotContain("X-DSH-Mobile-Iroh-Relay: 2\r\n", head);
    }

    [Theory]
    [InlineData("mixed", "[]")]
    [InlineData("custom-only", "[\"https://custom.example/\"]")]
    [InlineData("relay-only", "[\"https://custom.example/\"]")]
    public void AuthAndProbeAcceptPolicyAlongsideCanonicalList(string policy, string urls)
    {
        var extension = $",\"irohRelay\":{urls},\"irohRelayPolicy\":\"{policy}\"";
        foreach (var pair in new[] { false, true })
        {
            var session = GatewayAuth.ParseSession(Session(extension, pair), "id", pair);
            Assert.Equal(policy, session.IrohRelayPolicy);
            Assert.Equal("device", session.DeviceId);
            Assert.Equal("session", session.SessionToken);
            if (pair) Assert.Equal("credential", session.DeviceToken);
        }
        var raw = Encoding.UTF8.GetBytes("HTTP/1.1 200 OK\r\n\r\n{\"instanceId\":\"id\"" + extension + "}");
        Assert.Equal(policy, GatewayAuth.ParseProbeResponseDetails(raw).IrohRelayPolicy);
    }

    [Theory]
    [InlineData(",\"irohRelayPolicy\":\"mixed\"")]
    [InlineData(",\"irohRelay\":[],\"irohRelayPolicy\":\"unknown\"")]
    [InlineData(",\"irohRelay\":[],\"irohRelayPolicy\":null")]
    [InlineData(",\"irohRelay\":[],\"irohRelayPolicy\":\"custom-only\"")]
    [InlineData(",\"irohRelay\":[\"https://relay.iroh.link/\"],\"irohRelayPolicy\":\"relay-only\"")]
    [InlineData(",\"irohRelay\":[],\"irohRelay\":[\"https://custom.example/\"],\"irohRelayPolicy\":\"custom-only\"")]
    [InlineData(",\"irohRelay\":[],\"irohRelayPolicy\":\"mixed\",\"irohRelayPolicy\":\"mixed\"")]
    public void AuthAndProbeRejectInvalidPolicy(string extension)
    {
        Assert.Throws<InvalidOperationException>(() => GatewayAuth.ParseSession(Session(extension), "id", false));
        var raw = Encoding.UTF8.GetBytes("HTTP/1.1 200 OK\r\n\r\n{\"instanceId\":\"id\"" + extension + "}");
        Assert.Throws<InvalidOperationException>(() => GatewayAuth.ParseProbeResponseDetails(raw));
    }

    [Fact]
    public void LegacyAuthAndProbeHaveNoPolicy()
    {
        Assert.Null(GatewayAuth.ParseSession(Session(",\"irohRelay\":[]"), "id", false).IrohRelayPolicy);
        Assert.Null(GatewayAuth.ParseProbeResponseDetails(Encoding.UTF8.GetBytes(
            "HTTP/1.1 200 OK\r\n\r\n{\"instanceId\":\"id\",\"irohRelay\":[]}")).IrohRelayPolicy);
    }

    [Theory]
    [InlineData("custom-only")]
    [InlineData("relay-only")]
    public void SamePolicyRotationPersistsWithoutChangingPairingOrAuthorization(string policy)
    {
        var (_, der, id) = TestCertificates.CreateCa();
        var endpoint = new string('c', 64);
        var host = PairingDescriptor.DeriveHostname(endpoint);
        var device = new SavedDevice
        {
            EndpointId = endpoint, Hostname = host, Origin = $"https://{host}:25443", LocalPort = 25443,
            InstanceId = id, CaDerBase64 = Convert.ToBase64String(der), RequiresCa = true,
            Name = "kept name", RelayPolicy = policy, RelayUrls = ["https://old.example/"],
            DeviceId = "kept-id", DeviceExpiresAt = DateTimeOffset.UtcNow.AddDays(1).ToUnixTimeMilliseconds(),
            PairedAt = 123, LastConnectedAt = 456,
        };
        device.SetDeviceToken("kept-token");
        var path = Path.Combine(Path.GetTempPath(), $"dsh-policy-sync-{Guid.NewGuid():N}.json");
        try
        {
            var store = new DeviceStore(path, _ => { });
            store.Upsert(device, _ => { });
            var before = File.ReadAllText(path);
            // Legacy response and any automatic policy transition remain frozen.
            foreach (var mismatch in new string?[] { null, "mixed", "unknown", policy == "relay-only" ? "custom-only" : "relay-only" })
                Assert.False(store.UpdateRelayUrls(endpoint, ["https://new.example/"], _ => { }, mismatch));
            foreach (var rejected in new[] { Array.Empty<string>(), new[] { "https://relay.iroh.link/" }, new[] { "https://RELAY.SAYA.WORK./" } })
                Assert.False(store.UpdateRelayUrls(endpoint, rejected, _ => { }, policy));
            Assert.Equal(before, File.ReadAllText(path));
            Assert.True(store.UpdateRelayUrls(endpoint, ["https://NEW.example"], _ => { }, policy));
            Assert.False(store.UpdateRelayUrls(endpoint, ["https://new.example/"], _ => { }, policy));
            var saved = new DeviceStore(path, _ => { }).All.Single();
            Assert.Equal(new[] { "https://new.example/" }, saved.RelayUrls);
            Assert.Equal(policy, saved.RelayPolicy);
            Assert.Equal(device.EndpointId, saved.EndpointId);
            Assert.Equal(device.InstanceId, saved.InstanceId);
            Assert.Equal(device.CaDerBase64, saved.CaDerBase64);
            Assert.Equal(device.Origin, saved.Origin);
            Assert.Equal(device.DeviceId, saved.DeviceId);
            Assert.Equal(device.DeviceExpiresAt, saved.DeviceExpiresAt);
            Assert.Equal("kept-token", saved.GetDeviceToken());
            Assert.Equal(device.PairedAt, saved.PairedAt);
            Assert.Equal(device.SortOrder, saved.SortOrder);
            Assert.Equal(device.LastConnectedAt, saved.LastConnectedAt);
            Assert.Equal(device.Name, saved.Name);
        }
        finally { File.Delete(path); }
    }

    [Theory]
    [InlineData("credential")]
    [InlineData("device-id")]
    [InlineData("instance-id")]
    [InlineData("ca")]
    [InlineData("relay-list")]
    [InlineData("policy")]
    public void RequestSnapshotRejectsOldProbeAfterPairingOrNodeStateChanges(string changed)
    {
        var path = Path.Combine(Path.GetTempPath(), $"dsh-policy-late-{Guid.NewGuid():N}.json");
        try
        {
            var device = new SavedDevice
            {
                EndpointId = "endpoint", InstanceId = "original-instance", DeviceId = "original-device",
                ProtectedDeviceToken = "original-protected-token", CaDerBase64 = "original-ca",
                RelayPolicy = "custom-only", RelayUrls = ["https://original.example/"],
            };
            var snapshot = RelayUpdateSnapshot.Capture(device);
            var store = new DeviceStore(path, _ => { });
            store.Upsert(device, _ => { });
            var replacement = JsonSerializer.Deserialize<SavedDevice>(JsonSerializer.Serialize(device))!;
            switch (changed)
            {
                case "credential": replacement.ProtectedDeviceToken = "new-protected-token"; break;
                case "device-id": replacement.DeviceId = "new-device"; break;
                case "instance-id": replacement.InstanceId = "new-instance"; break;
                case "ca": replacement.CaDerBase64 = "new-ca"; break;
                case "relay-list": replacement.RelayUrls = ["https://newer.example/"]; break;
                case "policy":
                    replacement = JsonSerializer.Deserialize<SavedDevice>(JsonSerializer.Serialize(replacement)
                        .Replace("custom-only", "relay-only"))!;
                    break;
            }
            store.Upsert(replacement, _ => { });
            var before = File.ReadAllText(path);
            Assert.False(store.UpdateRelayUrls(device.EndpointId, ["https://late.example/"], _ => { },
                replacement.RelayPolicy, snapshot));
            Assert.Equal(replacement.RelayUrls, store.All.Single().RelayUrls);
            Assert.Equal(before, File.ReadAllText(path));
            // The identical result belongs to a new request and may now be committed.
            Assert.True(store.UpdateRelayUrls(device.EndpointId, ["https://late.example/"], _ => { },
                replacement.RelayPolicy, RelayUpdateSnapshot.Capture(replacement)));
            Assert.Equal(new[] { "https://late.example/" }, replacement.RelayUrls);
        }
        finally { File.Delete(path); }
    }

    [Theory]
    [InlineData(null)]
    [InlineData("custom-only")]
    [InlineData("relay-only")]
    public void FailedWriteRollsBackAcceptedListAndKeepsPersistedPairing(string? policy)
    {
        var (_, der, id) = TestCertificates.CreateCa();
        var endpoint = new string('d', 64);
        var host = PairingDescriptor.DeriveHostname(endpoint);
        var device = new SavedDevice
        {
            EndpointId = endpoint, Hostname = host, Origin = $"https://{host}:25443", LocalPort = 25443,
            InstanceId = id, CaDerBase64 = Convert.ToBase64String(der), RequiresCa = true,
            RelayPolicy = policy, RelayUrls = ["https://old.example/"], DeviceId = "kept-device",
        };
        device.SetDeviceToken("kept-token");
        var path = Path.Combine(Path.GetTempPath(), $"dsh-policy-failed-save-{Guid.NewGuid():N}.json");
        var logs = new List<string>();
        try
        {
            var store = new DeviceStore(path, logs.Add);
            store.Upsert(device, logs.Add);
            var before = File.ReadAllText(path);
            // An owned directory occupying the temporary-file path deterministically
            // rejects writes without modifying any user profile or permissions.
            Directory.CreateDirectory(path + ".tmp");
            Assert.False(store.UpdateRelayUrls(endpoint, ["https://new.example/"], logs.Add, policy));
            Assert.Equal(new[] { "https://old.example/" }, device.RelayUrls);
            Assert.Equal(new[] { "https://old.example/" }, store.All.Single().RelayUrls);
            Assert.Equal(before, File.ReadAllText(path));
            var loaded = new DeviceStore(path, logs.Add).All.Single();
            Assert.Equal(device.RelayUrls, loaded.RelayUrls);
            Assert.Equal(policy, loaded.RelayPolicy);
            Assert.Equal("kept-device", loaded.DeviceId);
            Assert.Equal("kept-token", loaded.GetDeviceToken());
            Assert.Contains(logs, message => message.StartsWith("device store save failed:"));
            // Removing only the write obstruction restores the successful control.
            Directory.Delete(path + ".tmp");
            Assert.True(store.UpdateRelayUrls(endpoint, ["https://new.example/"], logs.Add, policy));
            Assert.Equal(new[] { "https://new.example/" }, new DeviceStore(path, logs.Add).All.Single().RelayUrls);
        }
        finally
        {
            if (Directory.Exists(path + ".tmp")) Directory.Delete(path + ".tmp");
            File.Delete(path);
        }
    }

    [Fact]
    public void MixedSyncAcceptsLegacyAndMixedButNeverSelectsStrictPolicy()
    {
        var path = Path.Combine(Path.GetTempPath(), $"dsh-mixed-sync-{Guid.NewGuid():N}.json");
        try
        {
            var device = new SavedDevice { EndpointId = "endpoint" };
            var store = new DeviceStore(path, _ => { });
            store.Upsert(device, _ => { });
            Assert.True(store.UpdateRelayUrls(device.EndpointId, ["https://new.example/"], _ => { }));
            Assert.False(store.UpdateRelayUrls(device.EndpointId, ["https://other.example/"], _ => { }, "custom-only"));
            Assert.False(store.UpdateRelayUrls(device.EndpointId, ["https://other.example/"], _ => { }, "relay-only"));
            Assert.False(store.UpdateRelayUrls(device.EndpointId, [], _ => { }, "unknown"));
            Assert.True(store.UpdateRelayUrls(device.EndpointId, [], _ => { }, "mixed"));
            Assert.Null(device.RelayPolicy);
            Assert.Empty(device.RelayUrls);
        }
        finally { File.Delete(path); }
    }
}
