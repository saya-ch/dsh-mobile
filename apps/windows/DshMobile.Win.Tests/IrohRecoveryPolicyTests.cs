using System.IO;
using Xunit;

namespace DshMobile.Win.Tests;

public class IrohRecoveryPolicyTests
{
    private static SavedDevice IrohDevice() => new()
    {
        Channel = "iroh",
        EndpointId = new string('a', 64),
        Hostname = PairingDescriptor.DeriveHostname(new string('a', 64)),
    };

    [Fact]
    public void DelayArraysAndTimeoutsMatchContract()
    {
        Assert.Equal(
            [TimeSpan.FromMilliseconds(1500), TimeSpan.FromSeconds(3)],
            IrohRecoveryPolicy.ConnectRetryDelays);
        Assert.Equal(
            [
                TimeSpan.FromSeconds(1),
                TimeSpan.FromSeconds(3),
                TimeSpan.FromSeconds(6),
                TimeSpan.FromSeconds(12),
                TimeSpan.FromSeconds(20),
            ],
            IrohRecoveryPolicy.AutoReconnectDelays);
        Assert.Equal(TimeSpan.FromSeconds(2), IrohRecoveryPolicy.NetworkResumeDebounce);
        Assert.Equal(TimeSpan.FromSeconds(10), IrohRecoveryPolicy.ResumeHealthProbeTimeout);
    }

    [Theory]
    [InlineData("device revoked by host", true)]
    [InlineData("ERROR: Device Revoked By Host during keepalive", true)]
    [InlineData("host connection timed out", false)]
    [InlineData("", false)]
    public void IsRevokedCarrierDiagnostic_MatchesCaseInsensitive(string diagnostics, bool expected)
    {
        Assert.Equal(expected, IrohRecoveryPolicy.IsRevokedCarrierDiagnostic(diagnostics));
    }

    [Fact]
    public void IsTransientConnectFailure_ClassifiesErrorsCorrectly()
    {
        Assert.True(IrohRecoveryPolicy.IsTransientConnectFailure("", new TimeoutException("timed out")));
        Assert.True(IrohRecoveryPolicy.IsTransientConnectFailure(
            "host connection timed out", new IOException("eof")));
        Assert.True(IrohRecoveryPolicy.IsTransientConnectFailure(
            "No addressing information available for endpoint", new IOException("eof")));

        // Revoked and pairing failures are never transient.
        Assert.False(IrohRecoveryPolicy.IsTransientConnectFailure(
            "device revoked by host", new TimeoutException("timed out")));
        Assert.False(IrohRecoveryPolicy.IsTransientConnectFailure(
            "device revoked by host", new IOException("host connection timed out")));
        Assert.False(IrohRecoveryPolicy.IsTransientConnectFailure(
            "pair rejected", new TimeoutException("timed out")));
        Assert.False(IrohRecoveryPolicy.IsTransientConnectFailure(
            "pair rejected", new IOException("host connection timed out")));

        // Generic IO or unrelated exceptions are not transient.
        Assert.False(IrohRecoveryPolicy.IsTransientConnectFailure(
            "unexpected shutdown", new IOException("eof")));
        Assert.False(IrohRecoveryPolicy.IsTransientConnectFailure(
            "host connection timed out", new InvalidOperationException("bad state")));
    }

    [Fact]
    public void ShouldAutoReconnectAfterDrop_RequiresAllConditions()
    {
        Assert.True(IrohRecoveryPolicy.ShouldAutoReconnectAfterDrop(
            isIroh: true, userCancelled: false, isRevoked: false,
            hasUsableCredential: true, browserVisible: true));

        Assert.False(IrohRecoveryPolicy.ShouldAutoReconnectAfterDrop(
            isIroh: false, userCancelled: false, isRevoked: false,
            hasUsableCredential: true, browserVisible: true));
        Assert.False(IrohRecoveryPolicy.ShouldAutoReconnectAfterDrop(
            isIroh: true, userCancelled: true, isRevoked: false,
            hasUsableCredential: true, browserVisible: true));
        Assert.False(IrohRecoveryPolicy.ShouldAutoReconnectAfterDrop(
            isIroh: true, userCancelled: false, isRevoked: true,
            hasUsableCredential: true, browserVisible: true));
        Assert.False(IrohRecoveryPolicy.ShouldAutoReconnectAfterDrop(
            isIroh: true, userCancelled: false, isRevoked: false,
            hasUsableCredential: false, browserVisible: true));
        Assert.False(IrohRecoveryPolicy.ShouldAutoReconnectAfterDrop(
            isIroh: true, userCancelled: false, isRevoked: false,
            hasUsableCredential: true, browserVisible: false));
    }

    [Fact]
    public void IsTerminalAuthFailure_DetectsAuthPinAndProtocolErrors()
    {
        var device = IrohDevice();
        Assert.True(IrohRecoveryPolicy.IsTerminalAuthFailure(
            new GatewayAuth.ProbeRejectedException("HTTP/1.1 401 Unauthorized"), device));
        Assert.True(IrohRecoveryPolicy.IsTerminalAuthFailure(
            new InvalidOperationException("HTTP/1.1 401 Unauthorized"), device));
        Assert.True(IrohRecoveryPolicy.IsTerminalAuthFailure(
            new InvalidOperationException("device_revoked"), device));
        Assert.True(IrohRecoveryPolicy.IsTerminalAuthFailure(
            new InvalidOperationException("CA fingerprint mismatch"), device));
        Assert.True(IrohRecoveryPolicy.IsTerminalAuthFailure(
            new InvalidOperationException("protocol_mismatch"), device));

        Assert.False(IrohRecoveryPolicy.IsTerminalAuthFailure(
            new TimeoutException("timed out"), device));
        Assert.False(IrohRecoveryPolicy.IsTerminalAuthFailure(
            new IOException("connection reset"), device));
        Assert.True(IrohRecoveryPolicy.IsTerminalAuthFailure(
            new IOException("HTTP 403 device_revoked"), IrohDevice()));
        Assert.True(IrohRecoveryPolicy.IsTerminalAuthFailure(
            new IOException("HTTP 403 forbidden"), IrohDevice()));
        Assert.False(IrohRecoveryPolicy.IsTerminalAuthFailure(
            new IOException("HTTP 502 bad gateway"), IrohDevice()));
        Assert.False(IrohRecoveryPolicy.IsTerminalAuthFailure(
            new IOException("HTTP 503 service unavailable"), IrohDevice()));
    }
}
