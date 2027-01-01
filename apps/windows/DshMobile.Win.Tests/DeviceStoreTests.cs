using System.Text.Json;
using Xunit;

namespace DshMobile.Win.Tests;

public class DeviceStoreTests
{
    private static SavedDevice Direct(
        byte[] caDer, string instanceId, bool requiresCa, bool platformTrust = false,
        string host = "example.ts.net", int port = 443) => new()
    {
        Channel = "remote",
        EndpointId = instanceId,
        Name = "test",
        Hostname = host,
        Origin = UrlPairing.SerializeOrigin(host, port),
        LocalPort = port,
        InstanceId = instanceId,
        CaDerBase64 = caDer.Length == 0 ? "" : Convert.ToBase64String(caDer),
        RequiresCa = requiresCa,
        PlatformTrust = platformTrust,
    };

    [Fact]
    public void ValidPinnedRemoteDevicePassesValidation()
    {
        var (_, der, id) = TestCertificates.CreateCa();
        var device = Direct(der, id, requiresCa: true);
        device.Validate();
        Assert.True(device.HasPinnedCa);
    }

    [Fact]
    public void RequiresCaDeviceWithoutPinnedCaIsRejected()
    {
        var id = new string('a', 64);
        var device = Direct([], id, requiresCa: true, platformTrust: false);
        Assert.Throws<FormatException>(() => device.Validate());
    }

    [Fact]
    public void PlatformTrustWithRequiresCaIsRejected()
    {
        var id = new string('a', 64);
        var device = Direct([], id, requiresCa: true, platformTrust: true);
        Assert.Throws<FormatException>(() => device.Validate());
    }

    [Fact]
    public void PublicCaRemoteDeviceWithoutPinIsAllowedOnlyWithPlatformTrust()
    {
        var id = new string('a', 64);
        var allowed = Direct([], id, requiresCa: false, platformTrust: true);
        allowed.Validate();
        var rejected = Direct([], id, requiresCa: false, platformTrust: false);
        Assert.Throws<FormatException>(() => rejected.Validate());
    }

    [Fact]
    public void LegacyRecordWithSavedPinIsUpgradedToRequiresCa()
    {
        var (_, der, id) = TestCertificates.CreateCa();
        var device = Direct(der, id, requiresCa: false); // record written before RequiresCa existed
        device.Validate();
        Assert.True(device.RequiresCa);
    }

    [Fact]
    public void TamperedCaFingerprintIsRejected()
    {
        var (_, der, _) = TestCertificates.CreateCa();
        var device = Direct(der, new string('b', 64), requiresCa: true);
        Assert.Throws<FormatException>(() => device.Validate());
    }

    [Fact]
    public void OriginMismatchIsRejected()
    {
        var (_, der, id) = TestCertificates.CreateCa();
        var device = Direct(der, id, requiresCa: true);
        device.Origin = "https://attacker.example:8443";
        Assert.Throws<FormatException>(() => device.Validate());
    }

    [Fact]
    public void BadInstanceIdIsRejected()
    {
        var (_, der, _) = TestCertificates.CreateCa();
        var device = Direct(der, "not-a-hex-id", requiresCa: true);
        Assert.Throws<FormatException>(() => device.Validate());
    }

    [Fact]
    public void AdoptNewOrigin_KeepsName_ReplacesNetworkFields()
    {
        const string instance = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        var old = SavedDevice.FromUrlPairing(UrlPairing.Parse(
            $"https://old.example:3443/mobile-access/pair#instance={instance}&token={new string('A', 43)}"));
        old.Name = "我的电脑";
        old.SetDeviceToken("old-token");
        // No CA is pinned here: a record that does trust one refuses this adoption, which
        // AdoptNewOrigin_RefusesToDropAPinnedCaThatDidNotSetTheRequirementFlag covers.

        var adopted = old.AdoptNewOrigin(UrlPairing.Parse(
            $"https://new.example:8443/mobile-access/pair#instance={instance}&token={new string('B', 43)}"));

        Assert.Equal("我的电脑", adopted.Name);
        Assert.Equal("new.example", adopted.Hostname);
        Assert.Equal("https://new.example:8443", adopted.Origin);
        Assert.Equal(8443, adopted.LocalPort);
        Assert.Equal(instance, adopted.InstanceId);
        // The old token must not survive the move, and no pin is carried over.
        Assert.Equal(string.Empty, adopted.CaDerBase64);
        Assert.Equal(string.Empty, adopted.ProtectedDeviceToken);
        Assert.Equal(instance, adopted.EndpointId);
        Assert.Equal(old.PairedAt, adopted.PairedAt);
    }

    [Fact]
    public void AdoptNewOrigin_RefusesToDropThePinnedCaRequirement()
    {
        // Following a dsh1/legacy link must not move a pinned computer onto platform trust:
        // the pin is the trust anchor for the whole record.
        const string instance = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        var pinned = SavedDevice.FromUrlPairing(UrlPairing.Parse(
            $"https://old.example:3443/mobile-access/pair#instance={instance}&token={new string('A', 43)}"));
        pinned.RequiresCa = true;
        pinned.CaDerBase64 = "AA==";

        var legacyLink = UrlPairing.Parse(
            $"https://new.example:8443/mobile-access/pair#instance={instance}&token={new string('B', 43)}");
        Assert.False(legacyLink.RequiresCa);
        Assert.Throws<FormatException>(() => pinned.AdoptNewOrigin(legacyLink));
    }

    [Fact]
    public void AdoptNewOrigin_RefusesToDropAPinnedCaThatDidNotSetTheRequirementFlag()
    {
        // A LAN record paired from a legacy fragment is RequiresCa=false but its CA is pinned
        // once the bootstrap stores the fetched CA. Checking the flag alone would let this
        // record follow a dsh1 link and land on platform trust with the pin gone.
        const string instance = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        var pinned = SavedDevice.FromUrlPairing(UrlPairing.Parse(
            $"https://old.example:3443/mobile-access/pair#instance={instance}&token={new string('A', 43)}"));
        pinned.RequiresCa = false;
        pinned.CaDerBase64 = "AA==";
        Assert.True(pinned.HasPinnedCa);

        var legacyLink = UrlPairing.Parse(
            $"https://new.example:8443/mobile-access/pair#instance={instance}&token={new string('B', 43)}");
        Assert.False(legacyLink.RequiresCa);
        Assert.Throws<FormatException>(() => pinned.AdoptNewOrigin(legacyLink));
    }

    [Fact]
    public void AdoptNewOrigin_KeepsTheCaRequirementWhenTheNewLinkAsksForOne()
    {
        const string instance = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        var unpinned = SavedDevice.FromUrlPairing(UrlPairing.Parse(
            $"https://old.example:3443/mobile-access/pair#instance={instance}&token={new string('A', 43)}"));
        Assert.False(unpinned.RequiresCa);

        var dsh2 = UrlPairing.Parse(
            $"https://new.example:8443/mobile-access/pair#key=dsh2.{instance}.{new string('B', 43)}");
        Assert.True(dsh2.RequiresCa);

        var adopted = unpinned.AdoptNewOrigin(dsh2);
        Assert.True(adopted.RequiresCa);
        Assert.False(adopted.PlatformTrust);
    }

    [Fact]
    public void IrohRelayUrlsPersistAndLegacyRecordsDefaultToEmpty()
    {
        var (_, der, id) = TestCertificates.CreateCa();
        var endpoint = new string('a', 32) + new string('b', 32);
        var hostname = PairingDescriptor.DeriveHostname(endpoint);
        var device = new SavedDevice
        {
            Channel = "iroh",
            EndpointId = endpoint,
            Name = "iroh test",
            Hostname = hostname,
            Origin = $"https://{hostname}:25443",
            LocalPort = 25443,
            InstanceId = id,
            CaDerBase64 = Convert.ToBase64String(der),
            RequiresCa = true,
            RelayUrls = ["https://relay.saya.work/"],
        };
        var path = Path.Combine(Path.GetTempPath(), $"dsh-iroh-relay-{Guid.NewGuid():N}.json");
        try
        {
            File.WriteAllText(path, JsonSerializer.Serialize(new[] { device }));
            var loaded = new DeviceStore(path, _ => { });
            Assert.Equal(new[] { "https://relay.saya.work/" }, loaded.All.Single().RelayUrls);

            var legacy = JsonSerializer.Serialize(new[] { device }).Replace(",\"RelayUrls\":[\"https://relay.saya.work/\"]", "");
            Assert.DoesNotContain("RelayUrls", legacy);
            File.WriteAllText(path, legacy);
            Assert.Empty(new DeviceStore(path, _ => { }).All.Single().RelayUrls);

            device.RelayUrls = ["http://relay.saya.work/"];
            Assert.Throws<FormatException>(() => device.Validate());
            device.RelayUrls = Enumerable.Range(0, 9).Select(i => $"https://relay{i}.example.com/").ToArray();
            Assert.Throws<FormatException>(() => device.Validate());
        }
        finally
        {
            File.Delete(path);
        }
    }

    [Theory]
    [InlineData("custom-only")]
    [InlineData("relay-only")]
    public void StrictRelayPolicySurvivesReloadAndIgnoresGatewayLists(string policy)
    {
        var (_, der, id) = TestCertificates.CreateCa();
        var endpoint = new string('a', 64);
        var hostname = PairingDescriptor.DeriveHostname(endpoint);
        var device = new SavedDevice
        {
            EndpointId = endpoint,
            Hostname = hostname,
            Origin = $"https://{hostname}:25443",
            LocalPort = 25443,
            InstanceId = id,
            CaDerBase64 = Convert.ToBase64String(der),
            RelayUrls = ["https://relay.example.com/"],
            RelayPolicy = policy,
        };
        var path = Path.Combine(Path.GetTempPath(), $"dsh-iroh-policy-{Guid.NewGuid():N}.json");
        try
        {
            new DeviceStore(path, _ => { }).Upsert(device, _ => { });
            var store = new DeviceStore(path, _ => { });
            Assert.False(store.UpdateRelayUrls(endpoint, [], _ => { }));
            Assert.False(store.UpdateRelayUrls(endpoint, ["https://other.example.com/"], _ => { }));
            foreach (var saved in new[] { store.All.Single(), new DeviceStore(path, _ => { }).All.Single() })
            {
                Assert.Equal(policy, saved.RelayPolicy);
                Assert.Equal(device.RelayUrls, saved.RelayUrls);
            }

            var json = File.ReadAllText(path);
            foreach (var host in new[] { "relay.saya.work", "RELAY.SAYA.WORK.", "iroh.link", "relay.iroh.link.",
                "n0.computer", "relay.n0.computer.", "iroh.network", "relay.iroh.network." })
            {
                var url = PairingDescriptor.NormalizeRelayUrls(new[] { $"https://{host}/" }).Single();
                var official = json.Replace("https://relay.example.com/", url);
                File.WriteAllText(path, official);
                Assert.Empty(new DeviceStore(path, _ => { }).All);
                // Removing only strict mode restores the previously accepted legacy record.
                File.WriteAllText(path, official.Replace($"\"RelayPolicy\": \"{policy}\"", "\"RelayPolicy\": null"));
                Assert.Single(new DeviceStore(path, _ => { }).All);
            }
            File.WriteAllText(path, json.Replace(policy, "unknown"));
            Assert.Empty(new DeviceStore(path, _ => { }).All);
            device.RelayUrls = [];
            Assert.Throws<FormatException>(() => device.Validate());
        }
        finally
        {
            File.Delete(path);
        }
    }

    [Fact]
    public void AdoptNewOrigin_RejectsDifferentComputer()
    {
        const string instance = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        var old = SavedDevice.FromUrlPairing(UrlPairing.Parse(
            $"https://old.example:3443/mobile-access/pair#instance={instance}&token={new string('A', 43)}"));
        var other = UrlPairing.Parse(
            $"https://new.example:8443/mobile-access/pair#instance={new string('b', 64)}&token={new string('B', 43)}");
        Assert.Throws<FormatException>(() => old.AdoptNewOrigin(other));
    }

    [Fact]
    public void UpdateRelayUrls_UpdatesPersistsClearsAndIgnoresUnchangedOrNonIroh()
    {
        var (_, der, id) = TestCertificates.CreateCa();
        var endpoint = new string('c', 32) + new string('d', 32);
        var hostname = PairingDescriptor.DeriveHostname(endpoint);
        var irohDevice = new SavedDevice
        {
            Channel = "iroh",
            EndpointId = endpoint,
            Name = "iroh update test",
            Hostname = hostname,
            Origin = $"https://{hostname}:25443",
            LocalPort = 25443,
            InstanceId = id,
            CaDerBase64 = Convert.ToBase64String(der),
            RequiresCa = true,
            RelayUrls = [],
        };
        var remoteDevice = Direct(der, id, requiresCa: true);
        var path = Path.Combine(Path.GetTempPath(), $"dsh-iroh-relay-update-{Guid.NewGuid():N}.json");
        try
        {
            var store = new DeviceStore(path, _ => { });
            store.Upsert(irohDevice, _ => { });
            store.Upsert(remoteDevice, _ => { });

            // Updates and normalizes an iroh device, and persists to disk.
            Assert.True(store.UpdateRelayUrls(endpoint, ["https://RELAY.example.com"], _ => { }));
            Assert.Equal(
                new[] { "https://relay.example.com/" },
                new DeviceStore(path, _ => { }).All.Single(d => d.EndpointId == endpoint).RelayUrls);

            // Returns false when unchanged.
            Assert.False(store.UpdateRelayUrls(endpoint, ["https://relay.example.com/"], _ => { }));

            // Clears back to empty array and persists.
            Assert.True(store.UpdateRelayUrls(endpoint, [], _ => { }));
            Assert.Empty(new DeviceStore(path, _ => { }).All.Single(d => d.EndpointId == endpoint).RelayUrls);

            // Ignores non-iroh records.
            Assert.False(store.UpdateRelayUrls(id, ["https://relay.example.com/"], _ => { }));

            // Ignores unknown endpoints.
            Assert.False(store.UpdateRelayUrls(new string('f', 64), ["https://relay.example.com/"], _ => { }));

            // Throws on invalid URLs.
            Assert.Throws<FormatException>(() => store.UpdateRelayUrls(endpoint, ["http://relay.example.com/"], _ => { }));
        }
        finally
        {
            if (File.Exists(path)) File.Delete(path);
        }
    }
}
