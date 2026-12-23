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
}
