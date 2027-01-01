using Xunit;

namespace DshMobile.Win.Tests;

public class IrohNetworkRecoveryStateTests
{
    private static readonly DateTimeOffset Start = DateTimeOffset.UnixEpoch;

    [Fact]
    public void AddressChangeInvalidatesProbeGenerationBeforeDebounce()
    {
        var state = new IrohNetworkRecoveryState();
        state.NetworkEvent(Start);
        var probeGeneration = state.Generation;
        Assert.True(state.CompleteDebounce(probeGeneration));
        Assert.True(state.IsCurrent(probeGeneration));
        state.NetworkEvent(Start.AddSeconds(1));
        Assert.False(state.IsCurrent(probeGeneration));
        Assert.False(state.CompleteDebounce(probeGeneration));
        Assert.True(state.CompleteDebounce(state.Generation));
    }

    [Fact]
    public void AdapterStormHasFiniteDebounceAndSingleLatestOwner()
    {
        var state = new IrohNetworkRecoveryState();
        Assert.Equal(TimeSpan.FromSeconds(2), state.NetworkEvent(Start));
        var first = state.Generation;
        for (var tick = 1; tick <= 4; tick++) state.NetworkEvent(Start.AddSeconds(tick));
        Assert.Equal(TimeSpan.Zero, state.NetworkEvent(Start.AddSeconds(5)));
        Assert.False(state.CompleteDebounce(first));
        Assert.True(state.CompleteDebounce(state.Generation));
        Assert.Equal(TimeSpan.FromSeconds(2), state.NetworkEvent(Start.AddSeconds(6)));
    }

    [Fact]
    public void OneSecondAdapterStormLetsBoundedProbeFinishThenStartsSingleRetryBudget()
    {
        var state = new IrohNetworkRecoveryState();
        for (var second = 0; second <= 5; second++)
            state.NetworkEvent(Start.AddSeconds(second));
        var probe = state.Generation;
        Assert.True(state.CompleteDebounce(probe));
        Assert.True(state.BeginProbe(probe));
        for (var second = 6; second <= 15; second++)
        {
            state.NetworkEvent(Start.AddSeconds(second));
            Assert.True(state.Probing); // The ten-second operation is not restarted.
            Assert.False(state.IsCurrent(probe)); // Its old success cannot commit.
            Assert.False(state.BeginProbe(state.Generation));
        }
        Assert.True(state.EndProbe(probe));
        Assert.False(state.EndProbe(probe)); // One coalesced follow-up, not ten.
        var budget = state.TryBeginRetryBudget()!.Value;
        for (var second = 16; second <= 30; second++)
        {
            state.NetworkEvent(Start.AddSeconds(second));
            Assert.Null(state.TryBeginRetryBudget());
        }
        state.EndRetryBudget(budget);
        Assert.False(state.TakePendingNetworkEvent());
        Assert.False(state.TakePendingNetworkEvent());
    }

    [Fact]
    public void DirectRecoveryBudgetProgressesDespiteEverySecondNetworkEvents()
    {
        var state = new IrohNetworkRecoveryState();
        state.NetworkEvent(Start);
        var oldProbe = state.Generation;
        Assert.True(state.BeginProbe(oldProbe));
        state.NetworkEvent(Start.AddSeconds(1));
        Assert.False(state.IsCurrent(oldProbe));
        Assert.True(state.EndProbe(oldProbe));
        var renewalBudget = state.TryBeginRetryBudget()!.Value;
        for (var second = 2; second <= 12; second++)
        {
            state.NetworkEvent(Start.AddSeconds(second));
            Assert.True(state.Reconnecting);
            Assert.Null(state.TryBeginRetryBudget());
        }
        state.EndRetryBudget(renewalBudget);
        Assert.False(state.Reconnecting);
        Assert.False(state.TakePendingNetworkEvent());
        state.NetworkEvent(Start.AddSeconds(13));
        Assert.True(state.CompleteDebounce(state.Generation));
        Assert.NotNull(state.TryBeginRetryBudget());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void CancelOrRevocationDropsSupersededProbeFollowUp(bool revoked)
    {
        var state = new IrohNetworkRecoveryState();
        state.NetworkEvent(Start);
        var oldProbe = state.Generation;
        Assert.True(state.BeginProbe(oldProbe));
        state.NetworkEvent(Start.AddSeconds(1));
        if (revoked) state.BlockAutomaticRecovery();
        else state.CancelPendingEvents(); // Back, disconnect or a device switch.
        Assert.False(state.IsCurrent(oldProbe));
        Assert.False(state.EndProbe(oldProbe));
        if (revoked) Assert.Null(state.TryBeginRetryBudget());
        else
        {
            var newProbe = state.Generation;
            Assert.True(state.BeginProbe(newProbe));
            Assert.False(state.EndProbe(oldProbe));
            Assert.True(state.Probing); // Late old completion cannot release new owner.
            Assert.False(state.EndProbe(newProbe));
        }
    }

    [Fact]
    public void CurrentProbeNeedsNoFollowUp()
    {
        var state = new IrohNetworkRecoveryState();
        state.NetworkEvent(Start);
        var probe = state.Generation;
        Assert.True(state.BeginProbe(probe));
        Assert.True(state.IsCurrent(probe));
        Assert.False(state.EndProbe(probe));
        Assert.False(state.Probing);
    }

    [Fact]
    public void StormCannotRestartActiveBudgetButLaterEventCanRecoverAfterExhaustion()
    {
        var state = new IrohNetworkRecoveryState();
        var budget = state.TryBeginRetryBudget();
        Assert.NotNull(budget);
        for (var i = 0; i < 100; i++)
        {
            state.NetworkEvent(Start.AddMilliseconds(i));
            Assert.Null(state.TryBeginRetryBudget());
        }
        state.EndRetryBudget(budget!.Value); // Existing bounded three-attempt loop exhausted.
        Assert.False(state.TakePendingNetworkEvent());
        Assert.False(state.TakePendingNetworkEvent()); // Exhaustion consumes in-budget events.
        state.NetworkEvent(Start.AddSeconds(20));
        Assert.True(state.CompleteDebounce(state.Generation));
        Assert.NotNull(state.TryBeginRetryBudget());
    }

    [Fact]
    public void RevocationDuringBudgetClearsPendingNetworkEvent()
    {
        var state = new IrohNetworkRecoveryState();
        var budget = state.TryBeginRetryBudget()!.Value;
        state.NetworkEvent(Start.AddSeconds(1));
        state.BlockAutomaticRecovery();
        state.EndRetryBudget(budget);
        Assert.False(state.TakePendingNetworkEvent());
    }

    [Fact]
    public void CancelAndLateBudgetCompletionCannotReleaseNewOwner()
    {
        var state = new IrohNetworkRecoveryState();
        state.NetworkEvent(Start);
        var generation = state.Generation;
        var oldBudget = state.TryBeginRetryBudget()!.Value;
        state.CancelPendingEvents();
        state.CancelRetryBudget();
        Assert.False(state.IsCurrent(generation));
        var newBudget = state.TryBeginRetryBudget()!.Value;
        state.EndRetryBudget(oldBudget);
        Assert.True(state.Reconnecting);
        Assert.Null(state.TryBeginRetryBudget());
        state.EndRetryBudget(newBudget);
        Assert.False(state.Reconnecting);
    }

    [Theory]
    [InlineData("HTTP/1.1 403 Forbidden", true)]
    [InlineData("CA fingerprint mismatch", true)]
    [InlineData("protocol_mismatch", true)]
    [InlineData("connection reset", false)]
    public void ProbeFailureFencesNetworkEventsDuringCarrierDisposal(string message, bool terminal)
    {
        var state = new IrohNetworkRecoveryState();
        var device = new SavedDevice { Channel = "iroh", Hostname = "peer.iroh.localhost" };
        state.NetworkEvent(Start);
        var generation = state.Generation;
        Assert.Equal(terminal, MainWindow.BlockTerminalIrohFailure(state, new InvalidOperationException(message), device));
        Assert.Equal(!terminal, state.IsCurrent(generation));
        state.NetworkEvent(Start.AddSeconds(1));
        Assert.Equal(!terminal, state.CompleteDebounce(state.Generation));
        Assert.Equal(!terminal, state.TryBeginRetryBudget().HasValue);
    }

    [Theory]
    [InlineData("HTTP/1.1 403 Forbidden", "")]
    [InlineData("connection reset", "device revoked by host")]
    public void ExplicitConnectionDuringDisposalOutlivesOldTerminalFailure(string message, string diagnostics)
    {
        var state = new IrohNetworkRecoveryState();
        var oldBudget = state.TryBeginRetryBudget()!.Value;
        var device = new SavedDevice { Channel = "iroh", Hostname = "peer.iroh.localhost" };
        Assert.True(MainWindow.BlockTerminalIrohFailure(state, new InvalidOperationException(message), device, diagnostics));
        Assert.True(state.Blocked);

        // The user connects again while the previous carrier is still exiting.
        state.CancelRetryBudget();
        state.ResetForExplicitConnection();
        state.EndRetryBudget(oldBudget);
        Assert.False(state.Blocked);
        state.NetworkEvent(Start);
        Assert.True(state.CompleteDebounce(state.Generation));
        Assert.NotNull(state.TryBeginRetryBudget());
    }

    [Fact]
    public void RevocationBlocksAllNetworkEventsUntilExplicitConnection()
    {
        var state = new IrohNetworkRecoveryState();
        state.NetworkEvent(Start);
        var generation = state.Generation;
        state.BlockAutomaticRecovery();
        Assert.False(state.IsCurrent(generation));
        for (var i = 0; i < 10; i++)
        {
            state.NetworkEvent(Start.AddSeconds(i));
            Assert.False(state.CompleteDebounce(state.Generation));
            Assert.Null(state.TryBeginRetryBudget());
        }
        state.ResetForExplicitConnection();
        state.NetworkEvent(Start.AddSeconds(11));
        Assert.True(state.CompleteDebounce(state.Generation));
        Assert.NotNull(state.TryBeginRetryBudget());
    }
}
