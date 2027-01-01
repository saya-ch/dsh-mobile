using System.Security.Cryptography;
using System.Text.Json;
using Xunit;

namespace DshMobile.Win.Tests;

public class PairingDescriptorTests
{
    [Fact]
    public void DecodeBase64Url32_AcceptsCanonicalToken()
    {
        var raw = new byte[32];
        RandomNumberGenerator.Fill(raw);
        var token = Convert.ToBase64String(raw).TrimEnd('=').Replace('+', '-').Replace('/', '_');
        Assert.Equal(raw, PairingDescriptor.DecodeBase64Url32(token));
    }

    [Fact]
    public void DecodeBase64Url32_RejectsNonCanonicalOrWrongSize()
    {
        Assert.Throws<FormatException>(() => PairingDescriptor.DecodeBase64Url32(new string('A', 43) + "A"));
        Assert.Throws<FormatException>(() => PairingDescriptor.DecodeBase64Url32(new string('A', 20)));
        Assert.Throws<FormatException>(() => PairingDescriptor.DecodeBase64Url32("not base64!!"));
    }

    [Fact]
    public void DeriveHostname_SplitsEndpointIdIntoTwoLabels()
    {
        var endpoint = new string('a', 32) + new string('b', 32);
        Assert.Equal($"{new string('a', 32)}.{new string('b', 32)}.iroh.localhost",
            PairingDescriptor.DeriveHostname(endpoint));
    }

    [Fact]
    public void Parse_RejectsOversizedPayload()
    {
        Assert.Throws<FormatException>(() => PairingDescriptor.Parse(new string('x', 3000)));
    }

    private static string DescriptorJson(object? relay = null, string? extraKey = null, object? relayPolicy = null)
    {
        var (_, der, instanceId) = TestCertificates.CreateCa();
        var endpoint = new string('a', 32) + new string('b', 32);
        var port = 25443;
        var fields = new Dictionary<string, object?>
        {
            ["version"] = 1,
            ["type"] = "dsh-mobile-iroh-pairing",
            ["endpointId"] = endpoint,
            ["origin"] = $"https://{endpoint[..32]}.{endpoint[32..]}.iroh.localhost:{port}",
            ["localPort"] = port,
            ["irohCode"] = "123456",
            ["gatewayToken"] = new string('A', 43),
            ["caCertificate"] = Convert.ToBase64String(der),
            ["instanceId"] = instanceId,
            ["expiresAt"] = DateTimeOffset.UtcNow.AddSeconds(60).ToUnixTimeMilliseconds(),
        };
        if (relay is not null) fields["relay"] = relay;
        if (extraKey is not null) fields[extraKey] = 1;
        if (relayPolicy is not null) fields["relayPolicy"] = relayPolicy;
        return JsonSerializer.Serialize(fields);
    }

    [Fact]
    public void Parse_AcceptsOptionalRelayNormalizesAndDeduplicates()
    {
        var parsed = PairingDescriptor.Parse(DescriptorJson(
            new[] { "https://Relay.Saya.Work:443/", "https://relay.saya.work/", "https://relay.example.com:8443/" }));
        Assert.Equal(new[] { "https://relay.saya.work/", "https://relay.example.com:8443/" }, parsed.RelayUrls);
        var device = SavedDevice.FromDescriptor(parsed);
        Assert.Equal(parsed.RelayUrls, device.RelayUrls);
        device.Validate();
    }

    [Theory]
    [InlineData("custom-only")]
    [InlineData("relay-only")]
    public void Parse_StrictRelayPolicyRequiresRelaysAndSurvivesPairing(string policy)
    {
        var parsed = PairingDescriptor.Parse(DescriptorJson(new[] { "https://relay.example.com/" }, relayPolicy: policy));
        Assert.Equal(policy, parsed.RelayPolicy);
        var device = SavedDevice.FromDescriptor(parsed);
        Assert.Equal(policy, device.RelayPolicy);
        device.Validate();
        Assert.Throws<FormatException>(() => PairingDescriptor.Parse(DescriptorJson(relayPolicy: policy)));
        Assert.Throws<FormatException>(() => PairingDescriptor.Parse(DescriptorJson(Array.Empty<string>(), relayPolicy: policy)));
    }

    [Theory]
    [InlineData("relay.saya.work")]
    [InlineData("RELAY.SAYA.WORK.")]
    [InlineData("iroh.link")]
    [InlineData("eu.relay.n0.iroh.link.")]
    [InlineData("n0.computer")]
    [InlineData("relay.n0.computer.")]
    [InlineData("iroh.network")]
    [InlineData("relay.iroh.network.")]
    public void Parse_StrictPolicyRejectsOfficialRelaysButLegacyStillAccepts(string host)
    {
        var relays = new[] { $"https://{host}:8443/" };
        foreach (var policy in new[] { "custom-only", "relay-only" })
            Assert.Throws<FormatException>(() => PairingDescriptor.Parse(DescriptorJson(relays, relayPolicy: policy)));
        Assert.Null(PairingDescriptor.Parse(DescriptorJson(relays)).RelayPolicy);
    }

    [Theory]
    [InlineData("relay.saya.work.example.com")]
    [InlineData("notiroh.link")]
    [InlineData("iroh.link.example.com")]
    [InlineData("n0.computer.example.com")]
    [InlineData("iroh.network.example.com")]
    public void Parse_StrictPolicyAcceptsCustomDomainLookalikes(string host)
    {
        foreach (var policy in new[] { "custom-only", "relay-only" })
            Assert.Equal(policy, PairingDescriptor.Parse(DescriptorJson(new[] { $"https://{host}/" }, relayPolicy: policy)).RelayPolicy);
    }

    [Theory]
    [InlineData("")]
    [InlineData("default")]
    [InlineData("RELAY-ONLY")]
    [InlineData("custom-only ")]
    [InlineData(1)]
    public void Parse_RejectsUnknownRelayPolicy(object policy)
    {
        var json = DescriptorJson(new[] { "https://relay.example.com/" }, relayPolicy: policy);
        Assert.Throws<FormatException>(() => PairingDescriptor.Parse(json));
    }

    [Fact]
    public void Parse_KeepsOldTenFieldDescriptorValid()
    {
        var parsed = PairingDescriptor.Parse(DescriptorJson());
        Assert.Null(parsed.RelayUrls);
        Assert.Null(parsed.RelayPolicy);
        var device = SavedDevice.FromDescriptor(parsed);
        Assert.Empty(device.RelayUrls);
        device.Validate();
    }

    [Fact]
    public void Parse_RejectsInvalidRelayValuesAndUnknownFields()
    {
        foreach (var relay in new object[]
        {
            Array.Empty<string>(),
            new[] { "http://relay.saya.work/" },
            new[] { "https://user@relay.saya.work/" },
            new[] { "https://relay.saya.work/path" },
            new[] { "https://relay.saya.work/?q=1" },
            new[] { "not-a-url" },
            Enumerable.Range(0, 9).Select(i => $"https://relay{i}.example.com/").ToArray(),
            new object[] { "https://relay.saya.work/", 1 },
            "https://relay.saya.work/",
        })
        {
            Assert.Throws<FormatException>(() => PairingDescriptor.Parse(DescriptorJson(relay)));
        }
        Assert.Throws<FormatException>(() => PairingDescriptor.Parse(DescriptorJson(null, "unknown")));
    }

    [Fact]
    public void NormalizeRelayUrls_RejectsTooManyAndNonHttps()
    {
        Assert.Equal(new[] { "https://relay.saya.work/" }, PairingDescriptor.NormalizeRelayUrls(new[] { "https://relay.saya.work/" }));
        Assert.Throws<FormatException>(() => PairingDescriptor.NormalizeRelayUrls(["http://relay.saya.work/"]));
        Assert.Throws<FormatException>(() => PairingDescriptor.NormalizeRelayUrls(
            Enumerable.Range(0, 9).Select(i => $"https://relay{i}.example.com/")));
    }

    [Fact]
    public void NormalizeRelayUrls_RejectsAddressSpellingsAndBoundsTheList()
    {
        // An address is not a relay host name, in any of its spellings.
        foreach (var relay in new[]
        {
            "https://192.0.2.7/",
            "https://203.0.113.9:7842/",
            "https://[2001:db8::1]/",
            "https://[::1]:7842/",
            "https://2130706433/",
            "https://0177.0.0.1/",
            "https://relay.example.123/",
        })
        {
            Assert.Throws<FormatException>(() => PairingDescriptor.NormalizeRelayUrls(new[] { relay }));
        }
        // A relay with a port is still a domain name.
        Assert.Equal(new[] { "https://relay.example.com:8443/" },
            PairingDescriptor.NormalizeRelayUrls(new[] { "https://relay.example.com:8443/" }));
        // The encoded list has to fit the pairing descriptor.
        var longName = (int index) => $"https://relay-{index}-{new string('n', 60)}.example.com/";
        Assert.Equal(5, PairingDescriptor.NormalizeRelayUrls(Enumerable.Range(0, 5).Select(longName)).Length);
        Assert.Throws<FormatException>(() => PairingDescriptor.NormalizeRelayUrls(Enumerable.Range(0, 6).Select(longName)));
    }

    [Fact]
    public void NormalizeRelayUrls_FollowsTheSharedRelayHostPolicy()
    {
        // The plugin, the sidecar, the Android app and the Windows client share
        // one policy: an address is never a relay host name, in any spelling.
        foreach (var relay in new[]
        {
            "https://2130706433./",
            "https://0177.0.0.1./",
            "https://1./",
            "https://relay.example.123./",
            "https://0x7f000001/",
            "https://0xdeadbeef/",
            "https://0x1ffffffff/",
            "https://relay.example.0x7f/",
            "https://1.2.3.4.5/",
            // A truncated hexadecimal address and a port that names no
            // transport are refused as well.
            "https://0x/",
            "https://relay.example.0x/",
            "https://relay.example.com:0/",
        })
        {
            Assert.Throws<FormatException>(() => PairingDescriptor.NormalizeRelayUrls(new[] { relay }));
        }
        // A name that only looks like an address stays a name.
        Assert.Equal(
            new[] { "https://0xzz/", "https://0xzz.example.com/", "https://relay.example.com./" },
            PairingDescriptor.NormalizeRelayUrls(new[]
            {
                "https://0xzz/", "https://0xzz.example.com/", "https://relay.example.com./",
            }));
    }
}
