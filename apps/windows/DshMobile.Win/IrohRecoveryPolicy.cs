using System.IO;

namespace DshMobile.Win;

/// <summary>
/// Pure recovery policy for iroh connections: retry delays, transient failure
/// classification, auto-reconnect gating and terminal auth failure detection.
/// </summary>
internal static class IrohRecoveryPolicy
{
    internal static readonly TimeSpan[] ConnectRetryDelays =
        [TimeSpan.FromMilliseconds(1500), TimeSpan.FromSeconds(3)];

    internal static readonly TimeSpan[] AutoReconnectDelays =
    [
        TimeSpan.FromSeconds(1),
        TimeSpan.FromSeconds(3),
        TimeSpan.FromSeconds(6),
        TimeSpan.FromSeconds(12),
        TimeSpan.FromSeconds(20),
    ];

    internal static readonly TimeSpan NetworkResumeDebounce = TimeSpan.FromSeconds(2);
    internal static readonly TimeSpan ResumeHealthProbeTimeout = TimeSpan.FromSeconds(10);

    internal static bool IsRevokedCarrierDiagnostic(string diagnostics) =>
        !string.IsNullOrEmpty(diagnostics) &&
        diagnostics.Contains("device revoked by host", StringComparison.OrdinalIgnoreCase);

    internal static bool IsTransientConnectFailure(string diagnostics, Exception error)
    {
        if (IsRevokedCarrierDiagnostic(diagnostics)) return false;
        if (!string.IsNullOrEmpty(diagnostics) &&
            diagnostics.Contains("pair", StringComparison.OrdinalIgnoreCase)) return false;
        if (error is TimeoutException) return true;
        return error is IOException &&
               !string.IsNullOrEmpty(diagnostics) &&
               (diagnostics.Contains("host connection timed out", StringComparison.OrdinalIgnoreCase) ||
                diagnostics.Contains("No addressing information available", StringComparison.OrdinalIgnoreCase));
    }

    internal static bool ShouldAutoReconnectAfterDrop(
        bool isIroh,
        bool userCancelled,
        bool isRevoked,
        bool hasUsableCredential,
        bool browserVisible) =>
        isIroh && !userCancelled && !isRevoked && hasUsableCredential && browserVisible;

    internal static bool IsTerminalAuthFailure(Exception error, SavedDevice device) =>
        error is GatewayAuth.ProbeRejectedException ||
        ConnectionDiagnosis.Diagnose(
            error, string.Empty, new ConnectionTarget(device.Channel, device.Hostname)).Kind
            is ConnectionFailureKind.CredentialExpired
            or ConnectionFailureKind.CaMismatch
            or ConnectionFailureKind.ProtocolMismatch;
}
