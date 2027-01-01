using System.IO;
using Xunit;

namespace DshMobile.Win.Tests;

public class IrohCarrierTests
{
    [Fact]
    public void BuildStartInfo_DropsTheAmbientRelayOverride()
    {
        // An inherited DSH_IROH_RELAY_URL must not silently choose a relay for
        // the user: the relay list is saved configuration.
        Environment.SetEnvironmentVariable("DSH_IROH_RELAY_URL", "https://relay.example.com/");
        try
        {
            var info = IrohCarrier.BuildStartInfo("dsh-mobile-iroh-host-win32-x64.exe");
            Assert.DoesNotContain("DSH_IROH_RELAY_URL", info.Environment.Keys);
        }
        finally
        {
            Environment.SetEnvironmentVariable("DSH_IROH_RELAY_URL", null);
        }
    }

    [Theory]
    [InlineData("0.1.0-alpha.2", "0.1.0-alpha.3")]
    [InlineData("0.1.0-alpha.3", "0.1.0-alpha.4")]
    [InlineData("0.1.0-alpha.4", "0.1.0")]
    public void CompareVersions_PreReleaseSuffixIsNotIgnored(string older, string newer)
    {
        // A version that drops its pre-release suffix would compare equal to
        // every pre-release of the same core version, and the sidecar guard
        // would let an old build through.
        Assert.True(IrohCarrier.CompareVersions(older, newer) < 0);
        Assert.False(IrohCarrier.VersionAtLeast(older, newer));
        Assert.True(IrohCarrier.CompareVersions(newer, older) > 0);
        Assert.True(IrohCarrier.VersionAtLeast(newer, older));
    }

    [Fact]
    public void CompareVersions_NumericPreReleasePartsCompareNumerically()
    {
        Assert.True(IrohCarrier.CompareVersions("0.1.0-alpha.9", "0.1.0-alpha.10") < 0);
        Assert.True(IrohCarrier.CompareVersions("0.1.0-alpha.10", "0.1.0-alpha.9") > 0);
    }

    [Fact]
    public void SidecarSupportsRelay_PinnedBuildCanTakeARelay()
    {
        // The pinned 0.1.0-alpha.5 sidecar accepts --relay-url.
        Assert.Equal("0.1.0-alpha.5", SidecarProvisioner.Version);
        Assert.True(IrohCarrier.SidecarSupportsRelay);
    }

    [Theory]
    [InlineData("custom-only", "123456")]
    [InlineData("relay-only", null)]
    public void PhoneSimArguments_EnforcesStrictPolicyForPairAndReconnect(string policy, string? code)
    {
        var device = new SavedDevice { RelayUrls = ["https://relay.example.com/"], RelayPolicy = policy };
        foreach (var version in new[] { "0.1.0-alpha.3", "0.1.0-alpha.4" })
        {
            var error = Assert.Throws<InvalidOperationException>(() =>
                IrohCarrier.PhoneSimArguments(device, code, "identity", version));
            Assert.Contains("--relay-policy", error.Message);
        }
        var args = IrohCarrier.PhoneSimArguments(device, code, "identity", "0.1.0-alpha.5");
        Assert.Equal("phone-sim", args[0]);
        Assert.Equal(new[] { "--relay-url", device.RelayUrls[0], "--relay-policy", policy }, args.TakeLast(4));
        Assert.Equal(code is not null, args.Contains("--code"));
        device.RelayUrls = [];
        Assert.Throws<FormatException>(() => IrohCarrier.PhoneSimArguments(device, code, "identity", "0.1.0-alpha.5"));
    }

    [Fact]
    public void PhoneSimArguments_DefaultPolicyKeepsLegacyArguments()
    {
        var device = new SavedDevice();
        var args = IrohCarrier.PhoneSimArguments(device, null, "identity", SidecarProvisioner.Version);
        Assert.DoesNotContain("--relay-policy", args);
        Assert.DoesNotContain("--relay-url", args);
        device.RelayUrls = ["https://relay.example.com/"];
        args = IrohCarrier.PhoneSimArguments(device, null, "identity", SidecarProvisioner.Version);
        Assert.DoesNotContain("--relay-policy", args);
        Assert.Equal(new[] { "--relay-url", device.RelayUrls[0] }, args.TakeLast(2));
    }

    [Fact]
    public void SidecarSupportsRelay_NewerBuildCanTakeARelay()
    {
        Assert.True(IrohCarrier.SidecarSupportsRelayVersion("0.1.0-alpha.3"));
        Assert.True(IrohCarrier.SidecarSupportsRelayVersion("0.1.0-alpha.4"));
        Assert.True(IrohCarrier.SidecarSupportsRelayVersion("0.1.0"));
        Assert.False(IrohCarrier.SidecarSupportsRelayVersion("0.1.0-alpha.2"));
        Assert.False(IrohCarrier.SidecarSupportsRelayVersion("0.0.9"));
    }

    [Theory]
    [InlineData(null, false)]
    [InlineData("", false)]
    [InlineData("0.1.0-alpha.3", false)]
    [InlineData("0.1.0-alpha.4", false)]
    [InlineData("0.1.0-alpha.5", true)]
    [InlineData("0.1.0", true)]
    public void SidecarSupportsNetworkChange_GatesOnAlpha5(string? version, bool expected)
    {
        Assert.Equal(expected, IrohCarrier.SidecarSupportsNetworkChange(version));
    }

    [Fact]
    public void WriteNetworkChange_FlushesExactUtf8Line()
    {
        using var buffer = new MemoryStream();
        using var writer = new StreamWriter(buffer);
        IrohCarrier.WriteNetworkChange(writer);
        Assert.Equal("{\"version\":1,\"type\":\"network-change\"}\n"u8.ToArray(), buffer.ToArray());
    }
}
