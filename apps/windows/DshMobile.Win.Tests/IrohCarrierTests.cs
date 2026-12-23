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
    public void SidecarSupportsRelay_PinnedBuildCannotTakeARelay()
    {
        // The pinned sidecar predates --relay-url, so a saved relay list must
        // be refused instead of failing later with an unknown-argument error.
        Assert.Equal("0.1.0-alpha.2", SidecarProvisioner.Version);
        Assert.False(IrohCarrier.SidecarSupportsRelay);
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
}
