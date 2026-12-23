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

    private static string DescriptorJson(object? relay = null, string? extraKey = null)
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

    [Fact]
    public void Parse_KeepsOldTenFieldDescriptorValid()
    {
        var parsed = PairingDescriptor.Parse(DescriptorJson());
        Assert.Null(parsed.RelayUrls);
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
}
