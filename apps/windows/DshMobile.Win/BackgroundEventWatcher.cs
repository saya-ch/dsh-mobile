using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Threading;

using DshMobile.Win.Resources;

namespace DshMobile.Win;

/// <summary>
/// One SSE event: the plugin sends `event: task-notify` with a JSON body
/// {sessionId, turn, title?, body?}, plus `event: device-revoked`.
/// Heartbeats (`: heartbeat`), `retry:` and unknown events are ignored.
/// </summary>
internal sealed record SseNotification(string Event, string Data);

/// <summary>Incremental SSE frame parser: blank line dispatches one event.</summary>
internal sealed class SseParser
{
    private string? _event;
    private readonly StringBuilder _data = new();
    private bool _hasData;

    internal SseNotification? FeedLine(string line)
    {
        if (line.Length == 0)
        {
            var notification = Dispatch();
            Reset();
            return notification;
        }
        if (line.StartsWith(':')) return null; // comment / heartbeat
        var colon = line.IndexOf(':');
        if (colon < 0) return null;
        var field = line[..colon].Trim();
        var value = line[(colon + 1)..].TrimStart();
        if (field == "event") _event = value;
        else if (field == "data")
        {
            if (_hasData) _data.Append('\n');
            _data.Append(value);
            _hasData = true;
        }
        return null;
    }

    private SseNotification? Dispatch()
    {
        if (!_hasData || string.IsNullOrEmpty(_event)) return null;
        return new SseNotification(_event, _data.ToString());
    }

    private void Reset()
    {
        _event = null;
        _data.Clear();
        _hasData = false;
    }
}

/// <summary>
/// Subscribes to GET /mobile-access/background-events while a computer is
/// connected and surfaces task completions as desktop notifications, the
/// same stream the Android dataSync service consumes. Revocation stops the
/// watcher permanently; transport failures back off and retry, renewing the
/// session once on an auth rejection before giving up.
/// </summary>
internal sealed class BackgroundEventWatcher : IDisposable
{
    internal event Action<string?, string?>? TaskNotified;
    internal event Action<string>? Revoked;

    /// <summary>Maximum silence between SSE lines (3× the gateway 15s heartbeat).</summary>
    internal TimeSpan HeartbeatReadTimeout { get; init; } = TimeSpan.FromSeconds(45);

    private readonly SavedDevice _device;
    private readonly Func<CancellationToken, Task<NativeSession>> _renewAsync;
    private readonly Action<string> _log;
    private readonly Func<SavedDevice, string, CancellationToken, Task<Stream>> _openStreamAsync;
    private CancellationTokenSource? _cts;
    private Task? _loop;

    internal BackgroundEventWatcher(
        SavedDevice device,
        Func<CancellationToken, Task<NativeSession>> renewAsync,
        Action<string> log,
        Func<SavedDevice, string, CancellationToken, Task<Stream>>? openStreamAsync = null)
    {
        _device = device;
        _renewAsync = renewAsync;
        _log = log;
        _openStreamAsync = openStreamAsync ?? (async (target, token, ct) =>
            await GatewayAuth.OpenEventStreamAsync(target, token, ct));
    }

    internal void Start(string sessionToken)
    {
        if (_cts is not null) return;
        var cts = new CancellationTokenSource();
        _cts = cts;
        _loop = RunAsync(sessionToken, cts);
    }

    internal void Stop()
    {
        var cts = _cts;
        _cts = null;
        _loop = null;
        try { cts?.Cancel(); } catch { /* already stopping or disposed */ }
    }

    public void Dispose() => Stop();

    private async Task RunAsync(string sessionToken, CancellationTokenSource cts)
    {
        var ct = cts.Token;
        try
        {
            var token = sessionToken;
            var backoff = TimeSpan.FromSeconds(5);
            var renewed = false;
            while (!ct.IsCancellationRequested)
            {
                try
                {
                    using var ssl = await _openStreamAsync(_device, token, ct);
                    backoff = TimeSpan.FromSeconds(5);
                    renewed = false;
                    _log("background event stream opened");
                    using var reader = new StreamReader(ssl, Encoding.UTF8);
                    var parser = new SseParser();
                    var timedOut = false;
                    while (!ct.IsCancellationRequested)
                    {
                        string? line;
                        using (var readTimeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct))
                        {
                            readTimeoutCts.CancelAfter(HeartbeatReadTimeout);
                            try
                            {
                                line = await reader.ReadLineAsync(readTimeoutCts.Token);
                            }
                            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
                            {
                                _log($"background event stream heartbeat timed out after {HeartbeatReadTimeout.TotalSeconds:n1}s; reconnecting");
                                timedOut = true;
                                break;
                            }
                        }
                        if (line is null) break; // server closed the stream
                        var notification = parser.FeedLine(line);
                        if (notification is not null) Dispatch(notification);
                    }
                    if (!timedOut)
                        _log("background event stream closed by the server");
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    return;
                }
                catch (Exception error)
                {
                    if (ct.IsCancellationRequested) return;
                    if (IsTerminalRejection(error))
                    {
                        _log("background events rejected permanently: " + error.Message);
                        Revoked?.Invoke(error.Message);
                        return;
                    }
                    if (!renewed && IsAuthRejection(error))
                    {
                        renewed = true;
                        try
                        {
                            var session = await _renewAsync(ct);
                            ct.ThrowIfCancellationRequested();
                            token = session.SessionToken;
                            _log("background events session renewed");
                            continue;
                        }
                        catch (Exception renewError)
                        {
                            if (ct.IsCancellationRequested) return;
                            _log("background events renew failed: " + renewError.Message);
                            if (IsTerminalRejection(renewError) || IsAuthRejection(renewError))
                            {
                                Revoked?.Invoke(renewError.Message);
                                return;
                            }
                            // A failed renewal over an unavailable network is not revocation.
                            renewed = false;
                        }
                    }
                    _log($"background events error, retrying in {backoff.TotalSeconds:n0}s: {error.Message}");
                    try { await Task.Delay(backoff, ct); } catch { return; }
                    if (backoff < TimeSpan.FromSeconds(30)) backoff *= 2;
                }
            }
        }
        finally
        {
            cts.Dispose();
        }
    }

    private void Dispatch(SseNotification notification)
    {
        if (notification.Event == "device-revoked")
        {
            _log("device revoked by the computer");
            Revoked?.Invoke(Strings.Notify_RevokedByComputer);
            return;
        }
        if (notification.Event != "task-notify") return;
        try
        {
            using var doc = System.Text.Json.JsonDocument.Parse(notification.Data);
            var root = doc.RootElement;
            string? title = root.TryGetProperty("title", out var t) ? t.GetString() : null;
            string? body = root.TryGetProperty("body", out var b) ? b.GetString() : null;
            _log($"task-notify turn received (title={(title is null ? "no" : "yes")})");
            TaskNotified?.Invoke(title, body);
        }
        catch (Exception error)
        {
            _log("ignoring malformed task-notify: " + error.Message);
        }
    }

    private static bool IsTerminalRejection(Exception error) =>
        error.Message.Contains("device_revoked", StringComparison.Ordinal) ||
        error is GatewayAuth.ProbeRejectedException ||
        error.Message.Contains("device_expired", StringComparison.Ordinal) ||
        error.Message.Contains("device credential", StringComparison.OrdinalIgnoreCase) ||
        // Matching token, not UI copy: it recognises the credential failure the gateway
        // reports in prose. It stays a literal on purpose (see Resources/README.md).
        error.Message.Contains("设备凭据", StringComparison.Ordinal);

    private static readonly Regex AuthStatusPattern = new(
        @"\bHTTP(?:/\d+(?:\.\d+)?)?\s+(?:401|403)\b|\bstatus(?:\s+code)?\s*[:=]?\s*(?:401|403)\b",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    internal static bool IsAuthRejection(Exception error) =>
        error.Message.Contains("authentication_failed", StringComparison.Ordinal) ||
        AuthStatusPattern.IsMatch(error.Message);
}

/// <summary>
/// Binds queued UI work and renewal to one watcher lifetime, not just an endpoint id.
/// All ownership checks run on the dispatcher that owns the window and WebView2.
/// </summary>
internal sealed class WatcherSessionBinding(
    SavedDevice device, Dispatcher dispatcher, Func<bool> isCurrent)
{
    internal void Post(Action action) => dispatcher.BeginInvoke(new Action(() =>
    {
        if (isCurrent()) action();
    }));

    internal Task<NativeSession> RenewAsync(
        Func<SavedDevice, string, CancellationToken, Task<NativeSession>> renew,
        Action<SavedDevice, NativeSession> commit,
        CancellationToken ct) =>
        RenewAsync(renew, (target, session, _) => commit(target, session), ct);

    internal async Task<NativeSession> RenewAsync(
        Func<SavedDevice, string, CancellationToken, Task<NativeSession>> renew,
        Action<SavedDevice, NativeSession, RelayUpdateSnapshot> commit,
        CancellationToken ct)
    {
        var (token, snapshot) = await dispatcher.InvokeAsync(() =>
        {
            RequireCurrent(ct);
            var credential = device.GetDeviceToken()
                ?? throw new InvalidOperationException(Strings.Connect_CredentialUnavailable);
            return (credential, RelayUpdateSnapshot.Capture(device));
        });
        var session = await renew(device, token, ct).ConfigureAwait(false);
        await dispatcher.InvokeAsync(() =>
        {
            // A response may already be complete when cancellation arrives. Network
            // cancellation alone cannot protect cookies or relay metadata at commit.
            RequireCurrent(ct);
            commit(device, session, snapshot);
        });
        return session;
    }

    private void RequireCurrent(CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (!isCurrent()) throw new OperationCanceledException(ct);
    }
}
