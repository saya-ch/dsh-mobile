using System.IO;
using System.Net.Http;
using System.Security.Cryptography;

namespace DshMobile.Win;

/// <summary>
/// Acquires and verifies the official iroh sidecar. The 14.4 MiB / 15.2 MB executable is NOT
/// stored in this repository: it is obtained from the pinned upstream release (the
/// exact URL, byte count and SHA-256 live in <c>src/iroh-component.ts</c>, mirrored
/// in <c>sidecar/manifest.json</c>) and re-verified before every launch. A verified
/// copy in the DSH plugin's private component directory is reused when available,
/// matching the plugin's own installer behavior.
/// </summary>
internal readonly record struct SidecarDownloadProgress(long ReceivedBytes, long TotalBytes, bool Verifying = false)
{
    internal double? Percent => TotalBytes > 0
        ? Math.Clamp(ReceivedBytes * 100.0 / TotalBytes, 0.0, 100.0)
        : null;
}

internal static class SidecarProvisioner
{
    internal const string FileName = "dsh-mobile-iroh-host-win32-x64.exe";
    internal const string Version = "0.1.0-alpha.3";
    internal const string DownloadUrl =
        "https://unpkg.com/dsh-mobile-iroh@" + Version + "/native/" + FileName;
    internal const long ExpectedBytes = 15151616;
    internal const string ExpectedSha256 =
        "86ce7750b8f7b952f2b2b7eecb7c613e9377a0e334da2df545ce9e0191df4a8b";

    internal static string CachePath(string dataRoot) =>
        Path.Combine(dataRoot, "components", "iroh", Version, FileName);

    /// <summary>Byte count AND SHA-256 must both match the upstream pin.</summary>
    internal static bool Verify(string path) => Verify(path, ExpectedBytes, ExpectedSha256);

    internal static bool Verify(string path, long expectedBytes, string expectedSha256)
    {
        try
        {
            var info = new FileInfo(path);
            if (!info.Exists || info.Length != expectedBytes) return false;
            using var stream = File.OpenRead(path);
            return Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant() == expectedSha256;
        }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    /// <summary>Read-only reuse of the copy installed by the DSH Mobile plugin.</summary>
    private static string InstalledCopy() => InstalledCopy(
        Environment.GetEnvironmentVariable("DSH_HOME"),
        Environment.GetFolderPath(Environment.SpecialFolder.UserProfile));

    /// <summary>
    /// Honor a rooted <c>DSH_HOME</c> override when present; otherwise fall back to
    /// <c>UserProfile\.dsh</c>. Matches the plugin's own component directory layout.
    /// </summary>
    internal static string InstalledCopy(string? dshHome, string userProfile)
    {
        var trimmed = dshHome?.Trim();
        var home = !string.IsNullOrEmpty(trimmed) && Path.IsPathRooted(trimmed)
            ? trimmed
            : Path.Combine(userProfile, ".dsh");
        return Path.Combine(home, "mobile-access", "components", "iroh", Version, FileName);
    }

    private sealed class TruncatedDownloadException(string message) : IOException(message);

    /// <summary>
    /// Returns a path that has just passed verification. A corrupt cache is deleted,
    /// never launched. Downloads are staged in a temporary file and only atomically
    /// promoted after verification, so a partial write cannot become the executable.
    /// </summary>
    internal static async Task<string> EnsureAsync(
        string dataRoot,
        Action<string> log,
        CancellationToken cancellationToken,
        IProgress<SidecarDownloadProgress>? progress = null)
    {
        var target = CachePath(dataRoot);
        if (Verify(target))
        {
            log("iroh sidecar verified (cached)");
            return target;
        }
        try { if (File.Exists(target)) File.Delete(target); }
        catch (Exception error) { log("could not remove corrupt sidecar cache: " + error.Message); }
        Directory.CreateDirectory(Path.GetDirectoryName(target)!);

        var installed = InstalledCopy();
        if (Verify(installed))
        {
            try
            {
                File.Copy(installed, target, overwrite: true);
                if (Verify(target))
                {
                    log("iroh sidecar verified (reused the DSH plugin's installed copy)");
                    return target;
                }
            }
            catch (Exception error) { log("could not reuse installed sidecar: " + error.Message); }
        }

        log($"downloading pinned iroh sidecar {Version} ({ExpectedBytes} bytes)");
        await DownloadAndVerifyAsync(target, log, cancellationToken, progress: progress);
        if (!Verify(target)) throw new InvalidOperationException("iroh sidecar is not the pinned artifact");
        log("iroh sidecar downloaded and verified");
        return target;
    }

    /// <summary>
    /// Download into a staging file and verify size and SHA-256 before moving into place.
    /// Retries once on mid-stream truncation or transient I/O / HTTP failures; oversized
    /// bodies and SHA-256 mismatches fail closed immediately without retrying.
    /// </summary>
    internal static async Task DownloadAndVerifyAsync(
        string target,
        Action<string> log,
        CancellationToken cancellationToken,
        HttpMessageHandler? handler = null,
        string downloadUrl = DownloadUrl,
        long expectedBytes = ExpectedBytes,
        string expectedSha256 = ExpectedSha256,
        IProgress<SidecarDownloadProgress>? progress = null)
    {
        const int maxAttempts = 2;
        var staged = target + ".download";
        using var client = handler is null
            ? new HttpClient { Timeout = TimeSpan.FromMinutes(5) }
            : new HttpClient(handler, disposeHandler: false) { Timeout = TimeSpan.FromMinutes(5) };

        for (var attempt = 1; attempt <= maxAttempts; attempt++)
        {
            try
            {
                using var response = await client.GetAsync(
                    downloadUrl, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
                response.EnsureSuccessStatusCode();
                if (response.Content.Headers.ContentLength is long contentLength && contentLength > expectedBytes)
                    throw new InvalidOperationException(
                        $"iroh sidecar download failed size verification (expected {expectedBytes} bytes, server reported {contentLength})");

                progress?.Report(new SidecarDownloadProgress(0, expectedBytes, false));

                long totalBytes = 0;
                long lastReported = 0;
                await using (var source = await response.Content.ReadAsStreamAsync(cancellationToken))
                await using (var file = new FileStream(staged, FileMode.Create, FileAccess.Write, FileShare.None))
                {
                    var buffer = new byte[81920];
                    int read;
                    while ((read = await source.ReadAsync(buffer, cancellationToken)) > 0)
                    {
                        totalBytes += read;
                        if (totalBytes > expectedBytes)
                            throw new InvalidOperationException(
                                $"iroh sidecar download failed size verification (exceeded {expectedBytes} bytes)");
                        await file.WriteAsync(buffer.AsMemory(0, read), cancellationToken);
                        if (totalBytes - lastReported >= 65536 || totalBytes >= expectedBytes)
                        {
                            lastReported = totalBytes;
                            progress?.Report(new SidecarDownloadProgress(totalBytes, expectedBytes, false));
                        }
                    }
                }

                if (totalBytes < expectedBytes)
                    throw new TruncatedDownloadException(
                        $"iroh sidecar download failed size verification (expected {expectedBytes} bytes, got {totalBytes})");

                progress?.Report(new SidecarDownloadProgress(totalBytes, expectedBytes, Verifying: true));

                if (!Verify(staged, expectedBytes, expectedSha256))
                    throw new InvalidOperationException("iroh sidecar download failed SHA-256/size verification");

                File.Move(staged, target, overwrite: true);
                return;
            }
            catch (Exception error) when (
                attempt < maxAttempts &&
                !cancellationToken.IsCancellationRequested &&
                error is TruncatedDownloadException or IOException or HttpRequestException)
            {
                log($"iroh sidecar download attempt {attempt}/{maxAttempts} failed ({error.Message}); retrying");
                DeleteStaged(staged);
            }
            catch
            {
                DeleteStaged(staged);
                throw;
            }
        }
    }

    private static void DeleteStaged(string staged)
    {
        try { if (File.Exists(staged)) File.Delete(staged); }
        catch { /* best-effort cleanup */ }
    }
}
