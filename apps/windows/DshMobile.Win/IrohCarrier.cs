using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.Json;

namespace DshMobile.Win;

/// <summary>
/// Runs the pinned dsh-mobile-iroh-host-win32-x64.exe "phone-sim" subcommand as the
/// Windows client transport. It is already an authenticated iroh Endpoint + Pair/Hello
/// handshake + loopback byte proxy (ALPN dsh-mobile-iroh/0), so no Rust build is needed.
/// Saved relay URLs are passed as --relay-url; with none the sidecar keeps the stock n0
/// discovery and relay defaults. The local listener carries raw TLS bytes; TLS still
/// ends at the remote Gateway. All state lives in an explicitly supplied data directory.
/// </summary>
internal sealed class IrohCarrier : IDisposable
{
    private readonly string _exePath;
    private Process? _process;
    private bool _disposed;
    private string? _sidecarVersion;
    private readonly object _stdinLock = new();
    private readonly TaskCompletionSource<string> _ready =
        new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly StringBuilder _diagnostics = new();
    private readonly object _diagnosticsLock = new();

    /// <summary>Last stderr lines, used to translate sidecar failures into actionable hints.</summary>
    internal string Diagnostics { get { lock (_diagnosticsLock) return _diagnostics.ToString(); } }

    /// <summary>True when the sidecar process has already exited or has no active handle.</summary>
    internal bool HasExited
    {
        get
        {
            var process = _process;
            if (process is null) return true;
            try { return process.HasExited; }
            catch (InvalidOperationException) { return true; }
        }
    }

    internal event Action<string>? Log;
    internal event Action<string>? Failed;

    internal string? ProxyOrigin { get; private set; }

    internal IrohCarrier(string exePath)
    {
        if (!File.Exists(exePath)) throw new FileNotFoundException("iroh sidecar not found", exePath);
        _exePath = exePath;
    }

    /// <summary>
    /// The first sidecar release that understands --relay-url. Older pinned
    /// builds reject the flag, so a relay selection waits for a newer component.
    /// </summary>
    internal const string RelayCapableVersion = "0.1.0-alpha.3";
    internal const string RelayPolicyCapableVersion = "0.1.0-alpha.5";
    internal const string NetworkChangeLine = "{\"version\":1,\"type\":\"network-change\"}\n";

    /// <summary>Whether the given sidecar build understands stdin network-change hints.</summary>
    internal static bool SidecarSupportsNetworkChange(string? version) =>
        !string.IsNullOrEmpty(version) && VersionAtLeast(version, RelayPolicyCapableVersion);

    internal static void WriteNetworkChange(TextWriter stdin)
    {
        stdin.Write(NetworkChangeLine);
        stdin.Flush();
    }

    /// <summary>
    /// Send a best-effort stdin network-change hint to phone-sim. Returns false
    /// cleanly on older sidecars (prior to 0.1.0-alpha.5) or an exited process.
    /// </summary>
    internal bool TryNotifyNetworkChange()
    {
        lock (_stdinLock)
        {
            var process = _process;
            if (_disposed || process is null || !SidecarSupportsNetworkChange(_sidecarVersion)) return false;
            try
            {
                if (process.HasExited) return false;
                WriteNetworkChange(process.StandardInput);
                return true;
            }
            catch
            {
                return false;
            }
        }
    }

    /// <summary>True when the pinned sidecar can be told about a relay origin.</summary>
    internal static bool SidecarSupportsRelay =>
        SidecarSupportsRelayVersion(SidecarProvisioner.Version);

    /// <summary>Whether the given sidecar build understands --relay-url.</summary>
    internal static bool SidecarSupportsRelayVersion(string version) =>
        VersionAtLeast(version, RelayCapableVersion);

    /// <summary>
    /// Compare two dotted versions the way the plugin does, pre-release suffix
    /// included: a release outranks its pre-releases, so 0.1.0 is newer than
    /// 0.1.0-alpha.4, and pre-release parts are compared in order with numeric
    /// parts compared numerically.
    /// </summary>
    internal static bool VersionAtLeast(string version, string minimum) =>
        CompareVersions(version, minimum) >= 0;

    /// <summary>Compare two versions; negative, zero or positive like a comparer.</summary>
    internal static int CompareVersions(string left, string right)
    {
        var a = ParseVersion(left);
        var b = ParseVersion(right);
        for (var index = 0; index < 3; index++)
        {
            var difference = CorePart(a.Core, index) - CorePart(b.Core, index);
            if (difference != 0) return difference;
        }
        // A version without a pre-release suffix is the newer one.
        if (a.Pre.Length == 0 || b.Pre.Length == 0)
        {
            if (a.Pre.Length == b.Pre.Length) return 0;
            return a.Pre.Length == 0 ? 1 : -1;
        }
        for (var index = 0; index < Math.Max(a.Pre.Length, b.Pre.Length); index++)
        {
            if (index >= a.Pre.Length) return -1;
            if (index >= b.Pre.Length) return 1;
            var leftPart = a.Pre[index];
            var rightPart = b.Pre[index];
            if (leftPart == rightPart) continue;
            var leftNumeric = IsNumeric(leftPart);
            var rightNumeric = IsNumeric(rightPart);
            if (leftNumeric && rightNumeric) return CompareNumeric(leftPart, rightPart);
            // A numeric part has a lower precedence than an alphanumeric one.
            if (leftNumeric) return -1;
            if (rightNumeric) return 1;
            return string.CompareOrdinal(leftPart, rightPart) < 0 ? -1 : 1;
        }
        return 0;
    }

    private readonly record struct VersionParts(int[] Core, string[] Pre);

    private static VersionParts ParseVersion(string value)
    {
        var text = value.Trim();
        if (text.StartsWith("v", StringComparison.Ordinal)) text = text[1..];
        var parts = text.Split('-');
        var core = parts[0].Split('.').Select(CoreNumber).ToArray();
        var pre = string.Join("-", parts.Skip(1)).Split('.').Where(part => part.Length > 0).ToArray();
        return new VersionParts(core, pre);
    }

    private static int CorePart(int[] core, int index) => index < core.Length ? core[index] : 0;

    private static int CoreNumber(string part)
    {
        var digits = 0;
        while (digits < part.Length && char.IsDigit(part[digits])) digits++;
        if (digits == 0) return 0;
        return int.TryParse(part[..digits], out var number) ? number : 0;
    }

    private static bool IsNumeric(string part) =>
        part.Length > 0 && part.All(char.IsDigit);

    /// <summary>Compare two digit strings numerically, without an integer overflow.</summary>
    private static int CompareNumeric(string left, string right)
    {
        var a = left.TrimStart('0');
        var b = right.TrimStart('0');
        if (a.Length != b.Length) return a.Length > b.Length ? 1 : -1;
        return string.CompareOrdinal(a, b);
    }

    /// <summary>
    /// Build the sidecar start info.
    ///
    /// The ambient DSH_IROH_RELAY_URL is dropped: the relay list is saved
    /// configuration, and an inherited environment variable must not silently
    /// choose a relay for the user.
    /// </summary>
    internal static ProcessStartInfo BuildStartInfo(string exePath)
    {
        var psi = new ProcessStartInfo
        {
            FileName = exePath,
            WorkingDirectory = Path.GetDirectoryName(exePath)!,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        psi.Environment.Remove("DSH_IROH_RELAY_URL");
        return psi;
    }

    /// <summary>
    /// With a pairingCode the sidecar sends Wire::Pair (first-time pairing). Without it
    /// the sidecar sends Wire::Hello, which the Host accepts for an already-paired
    /// device without any pairing window. Both paths enforce the paired relay policy.
    /// </summary>
    internal async Task StartAsync(SavedDevice device, string? pairingCode, string dataDir, CancellationToken ct)
    {
        // Last line of defence: never launch a binary whose bytes do not match the
        // pinned upstream artifact, even if a caller bypassed SidecarProvisioner.
        if (!SidecarProvisioner.Verify(_exePath))
            throw new InvalidOperationException("iroh sidecar failed SHA-256 pin verification; refusing to launch");
        var psi = BuildStartInfo(_exePath);
        _sidecarVersion = SidecarProvisioner.Version;
        foreach (var arg in PhoneSimArguments(device, pairingCode, dataDir, _sidecarVersion))
            psi.ArgumentList.Add(arg);

        var process = Process.Start(psi) ?? throw new InvalidOperationException("failed to start iroh sidecar");
        var alreadyDisposed = false;
        lock (_stdinLock)
        {
            if (_disposed)
                alreadyDisposed = true;
            else
                _process = process;
        }
        if (alreadyDisposed)
        {
            KillAndDisposeProcess(process);
            throw new ObjectDisposedException(nameof(IrohCarrier));
        }
        process.EnableRaisingEvents = true;
        process.Exited += (_, _) =>
        {
            var reason = $"iroh sidecar exited (code {process.ExitCode})";
            _ready.TrySetException(new IOException(reason));
            Failed?.Invoke(reason);
        };
        _ = Task.Run(() => PumpStdout(process), CancellationToken.None);
        _ = Task.Run(() => PumpStderr(process), CancellationToken.None);

        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(45));
        var expired = Task.Delay(Timeout.InfiniteTimeSpan, timeout.Token);
        var finished = await Task.WhenAny(_ready.Task, expired).ConfigureAwait(false);
        if (finished != _ready.Task)
            throw new TimeoutException("iroh connection did not become ready within 45s");
        ProxyOrigin = await _ready.Task.ConfigureAwait(false);
    }

    internal static List<string> PhoneSimArguments(
        SavedDevice device, string? pairingCode, string dataDir, string sidecarVersion)
    {
        PairingDescriptor.ValidateRelayPolicy(device.RelayPolicy, device.RelayUrls);
        if (device.RelayPolicy is not null && !VersionAtLeast(sidecarVersion, RelayPolicyCapableVersion))
            throw new InvalidOperationException(
                $"iroh relay selection needs a newer sidecar for --relay-policy ({RelayPolicyCapableVersion} or later)");
        if ((device.RelayUrls ?? []).Length > 0 && !SidecarSupportsRelayVersion(sidecarVersion))
            throw new InvalidOperationException(
                $"iroh relay selection needs a newer sidecar than {sidecarVersion}; update the iroh component before using a relay");
        var args = new List<string>
        {
            "phone-sim",
            "--data-dir", dataDir,
            "--peer", device.EndpointId,
            "--name", "DeepSeek Harness Windows",
            "--proxy-listen", $"127.0.0.1:{device.LocalPort}",
        };
        if (!string.IsNullOrEmpty(pairingCode))
        {
            args.Add("--code");
            args.Add(pairingCode);
        }
        foreach (var relay in device.RelayUrls ?? [])
        {
            args.Add("--relay-url");
            args.Add(relay);
        }
        if (device.RelayPolicy is not null)
        {
            args.Add("--relay-policy");
            args.Add(device.RelayPolicy);
        }
        return args;
    }

    private async Task PumpStdout(Process process)
    {
        try
        {
            while (await process.StandardOutput.ReadLineAsync() is { } line)
            {
                if (string.IsNullOrWhiteSpace(line)) continue;
                Log?.Invoke("iroh: " + line);
                using var doc = JsonDocument.Parse(line);
                var root = doc.RootElement;
                if (root.TryGetProperty("version", out var version) && version.GetInt32() != 1) continue;
                if (!root.TryGetProperty("type", out var type) || type.GetString() != "proxy-ready") continue;
                if (root.TryGetProperty("origin", out var origin) && origin.GetString() is { } value)
                    _ready.TrySetResult(value);
            }
        }
        catch (Exception error) { _ready.TrySetException(error); }
    }

    private async Task PumpStderr(Process process)
    {
        try
        {
            while (await process.StandardError.ReadLineAsync() is { } line)
            {
                if (string.IsNullOrWhiteSpace(line)) continue;
                lock (_diagnosticsLock)
                {
                    if (_diagnostics.Length < 4000) _diagnostics.AppendLine(line);
                }
                Log?.Invoke("iroh: " + line);
            }
        }
        catch { /* process exited */ }
    }

    public void Dispose()
    {
        Process? process;
        lock (_stdinLock)
        {
            _disposed = true;
            process = _process;
            _process = null;
        }
        if (process is null) return;
        KillAndDisposeProcess(process);
    }

    private static void KillAndDisposeProcess(Process process)
    {
        try
        {
            if (!process.HasExited)
            {
                // phone-sim has no stdin shutdown command; Ctrl+C is unavailable on Windows
                // child processes. Killing is terminal and closes every proxy child.
                process.Kill(entireProcessTree: true);
                process.WaitForExit(3000);
            }
        }
        catch { /* already gone */ }
        finally { process.Dispose(); }
    }
}
