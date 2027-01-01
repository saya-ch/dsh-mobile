namespace DshMobile.Win;

/// <summary>Owns the startup delay and release request on the window's dispatcher.</summary>
internal sealed class UpdateCheckSession
{
    private CancellationTokenSource? _active;
    private bool _startupPending = true;
    private bool _closed;

    internal WindowsRelease? Release { get; private set; }
    internal WindowsRelease? InstallableRelease => Release is { SetupUrl: not null, SetupChecksumUrl: not null }
        ? Release : null;
    internal string ManualPage => UpdateCheck.ValidateReleasePageUrl(Release?.ReleasePageUrl);

    internal void Close()
    {
        _closed = true;
        _active?.Cancel();
    }

    internal async Task RunAsync(bool silent, Func<CancellationToken, Task<UpdateCheckResult>> fetch,
        Action<Exception?> apply, TimeSpan startupDelay)
    {
        if (_closed || (silent && !_startupPending)) return;
        _startupPending = false;
        _active?.Cancel();
        using var request = new CancellationTokenSource();
        _active = request;
        var token = request.Token;
        try
        {
            if (silent) await Task.Delay(startupDelay, token);
            if (token.IsCancellationRequested) return;
            var result = await fetch(token);
            if (token.IsCancellationRequested) return;
            Release = result.Release;
        }
        catch (Exception error)
        {
            if (token.IsCancellationRequested) return;
            Release = null;
            apply(error);
            return;
        }
        finally
        {
            if (ReferenceEquals(_active, request)) _active = null;
        }
        apply(null);
    }
}
