using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using DshMobile.Win.Resources;

namespace DshMobile.Win;

/// <summary>Which step of the update the settings page is reporting.</summary>
internal enum UpdateStage
{
    Download,
    Verify,
    Launch,
}

/// <summary>One progress report: bytes so far and the total when the server declared it.</summary>
internal sealed record UpdateProgress(UpdateStage Stage, long Received, long? Total)
{
    /// <summary>Percent complete, or null when the transfer size is unknown.</summary>
    internal double? Percent => Total is { } total && total > 0
        ? Math.Clamp(Received * 100.0 / total, 0, 100)
        : null;
}

/// <summary>
/// A failed step, already phrased for the user: Chinese, and saying what to do next.
/// </summary>
/// <param name="Detail">The underlying exception text, shown under the message for support.</param>
/// <param name="Cancelled">True when the user stopped it, which is not an error.</param>
internal sealed record UpdateFailure(string Message, string? Detail = null, bool Cancelled = false);

/// <summary>A downloaded file on disk.</summary>
internal sealed record UpdateDownload(string Path, long Bytes);

internal sealed record DownloadOutcome(UpdateDownload? File, UpdateFailure? Failure)
{
    internal bool Ok => File is not null && Failure is null;
}

internal sealed record UpdateOutcome(bool Started, UpdateFailure? Failure)
{
    internal bool Ok => Started && Failure is null;
}

/// <summary>Deadlines for one transfer: the whole download and any single idle read.</summary>
/// <remarks>
/// Both exist because a 49 MB installer over a slow link is legitimate, while a stalled
/// socket is not: a fixed <see cref="HttpClient.Timeout"/> cannot tell those apart, so the
/// overall budget bounds the transfer and the stall budget bounds one read.
/// </remarks>
internal sealed record DownloadBudget(TimeSpan Overall, TimeSpan Stall)
{
    internal static DownloadBudget Default { get; } = new(TimeSpan.FromMinutes(10), TimeSpan.FromSeconds(20));
}

/// <summary>Starts the downloaded installer. Replaced in tests so no real setup ever runs.</summary>
internal delegate void InstallerLauncher(string executablePath, string arguments);

/// <summary>
/// File-level knowledge the update flow needs: names, digests, sizes and the installer's
/// own switches. Pure functions, so every rule here is unit-tested without a network.
/// </summary>
internal static class UpdatePayload
{
    /// <summary>Suffix of the installer asset published by the Windows release workflow.</summary>
    internal const string SetupSuffix = "-setup.exe";

    /// <summary>Suffix of that installer's checksum sidecar.</summary>
    internal const string ChecksumSuffix = "-setup.exe.sha256";

    /// <summary>Longest sidecar accepted before it stops looking like a checksum file.</summary>
    internal const int MaxChecksumBytes = 4096;

    /// <summary>
    /// The first SHA-256 digest found in a <c>.sha256</c> sidecar, lowercased.
    /// </summary>
    /// <remarks>
    /// The workflow writes <c>"&lt;hex&gt;  &lt;name&gt;"</c> (the <c>sha256sum</c> format), so the
    /// digest is matched anywhere in the text instead of by line shape: some tools prefix
    /// binary mode with <c>*</c>, some emit only the bare digest.
    /// </remarks>
    internal static string? ParseChecksum(string? sidecarText)
    {
        if (string.IsNullOrWhiteSpace(sidecarText)) return null;
        foreach (var token in sidecarText.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries))
        {
            var candidate = token.Trim().TrimStart('*');
            var digest = NormalizeDigest(candidate);
            if (digest is not null) return digest;
        }
        return null;
    }

    /// <summary>A digest as lowercase hex, or null when the value is not one.</summary>
    internal static string? NormalizeDigest(string? value)
    {
        if (value is null) return null;
        var trimmed = value.Trim();
        return trimmed.Length == 64 && trimmed.All(char.IsAsciiHexDigit)
            ? trimmed.ToLowerInvariant()
            : null;
    }

    /// <summary>
    /// Whether the downloaded file's digest equals the published one. An unparsable value
    /// on either side is a mismatch: the security boundary never installs on a guess.
    /// </summary>
    internal static bool Matches(string? expected, string? actual)
    {
        var left = NormalizeDigest(expected);
        var right = NormalizeDigest(actual);
        return left is not null && right is not null && string.Equals(left, right, StringComparison.Ordinal);
    }

    /// <summary>SHA-256 of a stream, as lowercase hex.</summary>
    internal static async Task<string> ComputeSha256Async(Stream stream, CancellationToken ct)
    {
        var digest = await SHA256.HashDataAsync(stream, ct).ConfigureAwait(false);
        return Convert.ToHexString(digest).ToLowerInvariant();
    }

    /// <summary>SHA-256 of a file, as lowercase hex.</summary>
    internal static async Task<string> ComputeFileSha256Async(string path, CancellationToken ct)
    {
        await using var stream = new FileStream(
            path, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, useAsync: true);
        return await ComputeSha256Async(stream, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// A file name that cannot leave the directory it is created in.
    /// </summary>
    /// <remarks>
    /// The name comes from a download URL, so it is untrusted: only the last path segment
    /// survives and only <c>[A-Za-z0-9._-]</c> characters are kept. A value that reduces to
    /// nothing (or to <c>.</c>/<c>..</c>, which is how a path escapes) falls back to
    /// <paramref name="fallback"/>.
    /// </remarks>
    internal static string SafeFileName(string? name, string fallback = "update.bin")
    {
        if (string.IsNullOrWhiteSpace(name)) return fallback;
        var leaf = name.Trim();
        var separator = leaf.LastIndexOfAny(['\\', '/', ':']);
        if (separator >= 0) leaf = leaf[(separator + 1)..];
        var cleaned = new string(leaf
            .Where(ch => char.IsAsciiLetterOrDigit(ch) || ch is '-' or '_' or '.')
            .ToArray())
            .TrimStart('.');
        return cleaned.Length == 0 ? fallback : cleaned;
    }

    /// <summary>A byte count for the progress row ("49.0 MB").</summary>
    internal static string DescribeSize(long bytes)
    {
        if (bytes < 0) return Strings.Update_SizeUnknown;
        if (bytes < 1024) return bytes.ToString(CultureInfo.InvariantCulture) + " B";
        var value = bytes / 1024.0;
        if (value < 1024) return value.ToString("0.0", CultureInfo.InvariantCulture) + " KB";
        value /= 1024.0;
        if (value < 1024) return value.ToString("0.0", CultureInfo.InvariantCulture) + " MB";
        return (value / 1024.0).ToString("0.00", CultureInfo.InvariantCulture) + " GB";
    }

    /// <summary>What the progress row says for one report.</summary>
    internal static string DescribeProgress(UpdateProgress progress) => progress.Stage switch
    {
        UpdateStage.Download when progress.Percent is { } percent && progress.Total is { } total =>
            string.Format(Strings.Update_ProgressPercent, DescribeSize(progress.Received),
                DescribeSize(total), percent.ToString("0", CultureInfo.InvariantCulture)),
        UpdateStage.Download => string.Format(Strings.Update_ProgressDownloaded, DescribeSize(progress.Received)),
        UpdateStage.Verify => Strings.Update_ProgressVerifying,
        _ => Strings.Update_ProgressLaunching,
    };

    /// <summary>
    /// The switches handed to the Inno Setup installer for an unattended upgrade.
    /// </summary>
    /// <remarks>
    /// <c>/SILENT</c> drops the wizard but keeps Inno's own installation-progress window
    /// and its error dialogs: this process exits before the files are replaced, so the
    /// installer's window is the only feedback the user has for a 49 MB extraction.
    /// <c>/VERYSILENT</c> would remove exactly that, and <c>/SUPPRESSMSGBOXES</c> would
    /// hide a real failure, so neither is used.
    /// <para>
    /// <c>/DIR</c> pins the upgrade to the folder this process runs from. Without it a
    /// portable copy would gain a second, empty installation under
    /// <c>%LocalAppData%\Programs\DshMobile</c> while the pairings in its own
    /// <c>data\</c> stayed behind with the old binary.
    /// </para>
    /// <para>
    /// <c>/NORESTARTAPPLICATIONS</c> keeps the restart deterministic: this process is
    /// already exiting, so Inno's Restart Manager would relaunch the client only in the
    /// race where it closes the process itself. <c>/NORESTART</c> never reboots the
    /// machine, <c>/SP-</c> skips the "this will install" prompt, and
    /// <c>/CLOSEAPPLICATIONS</c> lets the installer close anything still holding the
    /// files it must replace (the .iss already sets <c>CloseApplications=yes</c>).
    /// Inno's [Files] section never touches <c>data\</c>, so pairings, settings and logs
    /// survive the replacement.
    /// </para>
    /// </remarks>
    internal static string SilentInstallArguments(string installDirectory)
    {
        var directory = string.IsNullOrWhiteSpace(installDirectory)
            ? AppContext.BaseDirectory
            : installDirectory.Trim();
        // A trailing separator would escape the closing quote.
        directory = Path.TrimEndingDirectorySeparator(directory);
        return "/SILENT /SP- /NORESTART /NORESTARTAPPLICATIONS /CLOSEAPPLICATIONS " +
               "/DIR=\"" + directory + "\"";
    }

    /// <summary>Why the release lookup failed, in the user's language.</summary>
    /// <remarks>
    /// Every branch returns a phrase without a trailing full stop, because the caller's template
    /// supplies the punctuation: "检查失败：{0}。可以稍后重试…". Resource values are written that way,
    /// and the catch-all branch passes an exception message through, which may not be.
    /// </remarks>
    internal static string DescribeCheckFailure(Exception error) =>
        WithoutTerminalStop(error switch
        {
            TaskCanceledException => Strings.Update_TimeoutCheck,
            // A refused request is not the same as an unreachable network: GitHub answers 403
            // or 429 when the unauthenticated quota is spent, and the only useful advice there
            // is to wait rather than to check the connection.
            HttpRequestException { StatusCode: HttpStatusCode.Forbidden or HttpStatusCode.TooManyRequests } => Strings.Update_RateLimited,
            HttpRequestException { StatusCode: HttpStatusCode.NotFound } => Strings.Update_ReleasesMissing,
            HttpRequestException => Strings.Update_CannotReachGitHub,
            InvalidDataException => Strings.Update_InvalidResponse,
            _ => string.IsNullOrWhiteSpace(error.Message) ? Strings.Update_UnknownError : error.Message,
        });

    /// <summary>Drop a trailing full stop so the template can add its own.</summary>
    internal static string WithoutTerminalStop(string value)
    {
        var trimmed = value.TrimEnd();
        while (trimmed.Length > 0 && (trimmed[^1] == '.' || trimmed[^1] == '\u3002'))
        {
            trimmed = trimmed[..^1].TrimEnd();
        }
        return trimmed;
    }
}

/// <summary>
/// Downloads, verifies and starts the Windows client installer.
/// </summary>
/// <remarks>
/// The pipeline is download → fetch the published digest → compare → start the installer,
/// and it stops at the first failure with Chinese copy that names the next action. A
/// digest that cannot be fetched, parsed or matched deletes the download and never runs
/// it; that check is the only thing standing between the user and a tampered executable,
/// so it is not skippable and not a warning.
/// <para>
/// The launcher is a constructor dependency, so the test project can prove the last step
/// happens (or does not) without ever starting a real setup program.
/// </para>
/// </remarks>
internal sealed class UpdateInstaller
{
    internal static string DefaultTempRoot => Path.Combine(Path.GetTempPath(), "dsh-mobile-updates");

    private readonly HttpClient _client;
    private readonly InstallerLauncher _launcher;
    private readonly DownloadBudget _budget;
    private readonly string _tempRoot;

    internal UpdateInstaller(
        HttpClient client,
        InstallerLauncher? launcher = null,
        DownloadBudget? budget = null,
        string? tempRoot = null)
    {
        _client = client;
        _launcher = launcher ?? StartInstaller;
        _budget = budget ?? DownloadBudget.Default;
        _tempRoot = tempRoot ?? DefaultTempRoot;
    }

    // Startup cleanup and updates in other client instances share this root. Keep the
    // handle outside the version folders and hold it through verification and launch.
    private static FileStream LockDownloads(string tempRoot) => new(
        Path.Combine(tempRoot, ".update.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite,
        FileShare.None);

    internal static void CleanupStaleDownloads(string tempRoot, string? keepDirectoryName = null)
    {
        try
        {
            if (!Directory.Exists(tempRoot)) return;
            if (File.GetAttributes(tempRoot).HasFlag(FileAttributes.ReparsePoint)) return;
            using var downloadLock = LockDownloads(tempRoot);
            CleanupVersionFolders(tempRoot, keepDirectoryName);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            // A concurrent update owns the root, or cleanup is unavailable.
        }
    }

    private static void CleanupVersionFolders(string tempRoot, string? keepDirectoryName)
    {
        try
        {
            foreach (var entry in Directory.EnumerateDirectories(tempRoot, "v*"))
            {
                var name = Path.GetFileName(entry);
                if (name.Length < 2 || !char.IsAsciiDigit(name[1]) ||
                    string.Equals(name, keepDirectoryName, StringComparison.OrdinalIgnoreCase)) continue;
                try
                {
                    if (File.GetAttributes(entry).HasFlag(FileAttributes.ReparsePoint)) continue;
                    var setup = Path.Combine(entry, InstallerFileName(name));
                    if (!File.Exists(setup) && !File.Exists(setup + ".part")) continue;
                    Delete(setup + ".part");
                    Delete(setup);
                    Directory.Delete(entry);
                }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException)
                {
                    // Leave unrelated files and folders held by a running setup or scanner alone.
                }
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            // Never turn temp cleanup into an app or update failure.
        }
    }

    private static string InstallerFileName(string versionDirName) =>
        $"dsh-mobile-windows-{versionDirName}-win-x64-setup.exe";

    /// <summary>
    /// Launch the installer through the shell and let it outlive this process.
    /// </summary>
    /// <remarks>
    /// No <c>Verb = "runas"</c>: Inno's setup loader is marked asInvoker and requests UAC
    /// itself, so the elevation prompt still appears. More importantly, launching the setup
    /// already elevated would make Inno's <c>runasoriginaluser</c> flag on the [Run] entry
    /// ineffective — the client would come back after an upgrade running as administrator.
    /// <c>UseShellExecute</c> stays true so the shell handles the executable and Inno can
    /// request the elevation it needs. CreateNoWindow is absent: it has no effect under the
    /// shell, and the installer draws its own progress.
    /// </remarks>
    internal static void StartInstaller(string executablePath, string arguments)
    {
        var start = new ProcessStartInfo(executablePath, arguments)
        {
            UseShellExecute = true,
            WorkingDirectory = Path.GetDirectoryName(executablePath) ?? Path.GetTempPath(),
        };
        // The installer must survive this process, so the handle is dropped at once
        // instead of being waited on.
        using var process = Process.Start(start)
            ?? throw new InvalidOperationException(Strings.Update_LaunchProcessFailed);
    }

    /// <summary>
    /// Run the whole update for <paramref name="release"/>; the caller exits the process
    /// when <see cref="UpdateOutcome.Started"/> is true.
    /// </summary>
    internal async Task<UpdateOutcome> InstallAsync(
        WindowsRelease release,
        string installDirectory,
        IProgress<UpdateProgress>? progress,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(release.SetupUrl))
        {
            return Failed(new UpdateFailure(string.Format(
                Strings.Update_InstallMissingSetup, release.Version, UpdateCheck.ReleasesPage)));
        }
        if (!Uri.TryCreate(release.SetupUrl, UriKind.Absolute, out var setupUri) ||
            !string.Equals(setupUri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
        {
            return Failed(new UpdateFailure(string.Format(
                Strings.Update_InvalidSetupUrl, release.Version, UpdateCheck.ReleasesPage)));
        }
        if (!Uri.TryCreate(release.SetupChecksumUrl, UriKind.Absolute, out var checksumUri) ||
            !string.Equals(checksumUri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
        {
            return Failed(new UpdateFailure(string.Format(
                Strings.Update_ChecksumFileMissing, release.Version, UpdateCheck.ReleasesPage)));
        }

        var versionDirName = UpdatePayload.SafeFileName("v" + release.Version, "update");
        var directory = Path.Combine(_tempRoot, versionDirName);
        FileStream downloadLock;
        try
        {
            if (Directory.CreateDirectory(_tempRoot).Attributes.HasFlag(FileAttributes.ReparsePoint))
                return Failed(new UpdateFailure(string.Format(Strings.Update_TempDirFailed, directory)));
            downloadLock = LockDownloads(_tempRoot);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            return Failed(new UpdateFailure(
                string.Format(Strings.Update_TempDirFailed, directory), error.Message));
        }

        using var heldLock = downloadLock;
        try
        {
            if (Directory.CreateDirectory(directory).Attributes.HasFlag(FileAttributes.ReparsePoint))
                return Failed(new UpdateFailure(string.Format(Strings.Update_TempDirFailed, directory)));
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            return Failed(new UpdateFailure(string.Format(Strings.Update_TempDirFailed, directory), error.Message));
        }
        CleanupVersionFolders(_tempRoot, versionDirName);
        var fileName = InstallerFileName(versionDirName);
        DeleteStalePartial(Path.Combine(directory, fileName + ".part"));

        progress?.Report(new UpdateProgress(UpdateStage.Download, 0, null));
        var download = await DownloadAsync(setupUri, directory, fileName, progress, ct).ConfigureAwait(false);
        if (download.Failure is { } downloadFailure) return Failed(downloadFailure);
        var file = download.File!;

        var readyToLaunch = false;
        try
        {
            var checksum = await DownloadTextAsync(checksumUri, ct).ConfigureAwait(false);
            if (checksum.Failure is { } checksumFailure) return Failed(checksumFailure);

            progress?.Report(new UpdateProgress(UpdateStage.Verify, file.Bytes, file.Bytes));
            var verifyFailure = await VerifyAsync(file.Path, checksum.Text, ct).ConfigureAwait(false);
            if (verifyFailure is not null) return Failed(verifyFailure);

            progress?.Report(new UpdateProgress(UpdateStage.Launch, file.Bytes, file.Bytes));
            ct.ThrowIfCancellationRequested();
            readyToLaunch = true;
        }
        catch (OperationCanceledException error)
        {
            return Failed(Stopped(ct, Strings.Update_StepVerify, error));
        }
        finally
        {
            if (!readyToLaunch) Delete(file.Path);
        }

        try
        {
            _launcher(file.Path, UpdatePayload.SilentInstallArguments(installDirectory));
        }
        catch (OperationCanceledException error) when (ct.IsCancellationRequested)
        {
            Delete(file.Path);
            return Failed(Stopped(ct, Strings.Update_StepVerify, error));
        }
        catch (Exception error)
        {
            // The verified package is kept on purpose: the message tells the user to run it.
            return Failed(new UpdateFailure(
                string.Format(Strings.Update_LaunchFailed, file.Path), error.Message));
        }
        return new UpdateOutcome(true, null);
    }

    /// <summary>
    /// Compare a downloaded file with the published <c>.sha256</c> sidecar; null means it
    /// may be installed.
    /// </summary>
    internal static async Task<UpdateFailure?> VerifyAsync(string filePath, string? checksumText, CancellationToken ct)
    {
        var expected = UpdatePayload.ParseChecksum(checksumText);
        if (expected is null)
        {
            return new UpdateFailure(string.Format(
                Strings.Update_ChecksumUnparsable, UpdateCheck.ReleasesPage));
        }
        string actual;
        try
        {
            actual = await UpdatePayload.ComputeFileSha256Async(filePath, ct).ConfigureAwait(false);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            return new UpdateFailure(Strings.Update_PackageUnreadable, error.Message);
        }
        if (UpdatePayload.Matches(expected, actual)) return null;
        return new UpdateFailure(string.Format(
            Strings.Update_ChecksumMismatch, expected, actual, UpdateCheck.ReleasesPage));
    }

    /// <summary>
    /// Stream <paramref name="url"/> into <paramref name="directory"/>.
    /// </summary>
    /// <remarks>
    /// Writes <c>&lt;name&gt;.part</c> and renames on success, so an interrupted transfer
    /// can never be picked up as a complete file. A body that ends before its declared
    /// length is a failure too (<see cref="UpdateFailure"/> "下载中断"), because a truncated
    /// executable would otherwise fail the digest check one step later with a much less
    /// useful message.
    /// </remarks>
    internal async Task<DownloadOutcome> DownloadAsync(
        Uri url,
        string directory,
        string fileName,
        IProgress<UpdateProgress>? progress,
        CancellationToken ct)
    {
        var path = Path.Combine(directory, fileName);
        var partial = path + ".part";
        var ownsPartial = false;
        FileStream? target = null;
        try
        {
            Directory.CreateDirectory(directory);
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
            deadline.CancelAfter(_budget.Overall);
            using var response = await _client
                .GetAsync(url, HttpCompletionOption.ResponseHeadersRead, deadline.Token)
                .ConfigureAwait(false);
            if (!response.IsSuccessStatusCode) return new DownloadOutcome(null, HttpFailure(response.StatusCode, url));

            var total = response.Content.Headers.ContentLength;
            using var source = await response.Content.ReadAsStreamAsync(deadline.Token).ConfigureAwait(false);
            // Never truncate a pre-existing file or follow a link placed at the partial path.
            target = new FileStream(partial, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, useAsync: true);
            ownsPartial = true;

            var buffer = new byte[81920];
            long received = 0;
            while (true)
            {
                int read;
                // A fresh linked source per read so the stall budget restarts for every
                // chunk instead of covering the whole transfer.
                using (var stall = CancellationTokenSource.CreateLinkedTokenSource(deadline.Token))
                {
                    stall.CancelAfter(_budget.Stall);
                    try
                    {
                        read = await source.ReadAsync(buffer, stall.Token).ConfigureAwait(false);
                    }
                    catch (OperationCanceledException error)
                    {
                        return new DownloadOutcome(null, Stopped(ct, Strings.Update_StepDownload, error));
                    }
                }
                if (read == 0) break;
                await target.WriteAsync(buffer.AsMemory(0, read), deadline.Token).ConfigureAwait(false);
                received += read;
                progress?.Report(new UpdateProgress(UpdateStage.Download, received, total));
            }

            await target.FlushAsync(deadline.Token).ConfigureAwait(false);
            await target.DisposeAsync().ConfigureAwait(false);
            target = null;
            if (total is { } declared && received != declared)
            {
                return new DownloadOutcome(null, new UpdateFailure(string.Format(
                    Strings.Update_DownloadInterrupted,
                    UpdatePayload.DescribeSize(received),
                    UpdatePayload.DescribeSize(declared),
                    UpdateCheck.ReleasesPage)));
            }
            File.Move(partial, path, overwrite: true);
            ownsPartial = false;
            return new DownloadOutcome(new UpdateDownload(path, received), null);
        }
        catch (OperationCanceledException error)
        {
            return new DownloadOutcome(null, Stopped(ct, Strings.Update_StepDownload, error));
        }
        catch (HttpRequestException error)
        {
            return new DownloadOutcome(null, NetworkFailure(error));
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            return new DownloadOutcome(null, new UpdateFailure(string.Format(
                Strings.Update_WriteTempFailed, directory, UpdateCheck.ReleasesPage), error.Message));
        }
        finally
        {
            if (target is not null) await target.DisposeAsync().ConfigureAwait(false);
            if (ownsPartial) Delete(partial);
        }
    }

    /// <summary>Fetch a small text file (the checksum sidecar) with bounded stream reading and deadlines.</summary>
    private async Task<(string? Text, UpdateFailure? Failure)> DownloadTextAsync(Uri url, CancellationToken ct)
    {
        try
        {
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
            deadline.CancelAfter(_budget.Overall);
            using var response = await _client
                .GetAsync(url, HttpCompletionOption.ResponseHeadersRead, deadline.Token)
                .ConfigureAwait(false);
            if (!response.IsSuccessStatusCode) return (null, HttpFailure(response.StatusCode, url));
            if (response.Content.Headers.ContentLength is > UpdatePayload.MaxChecksumBytes)
                return (null, OversizedChecksum());
            using var source = await response.Content.ReadAsStreamAsync(deadline.Token).ConfigureAwait(false);
            using var memory = new MemoryStream();
            var buffer = new byte[Math.Min(4096, UpdatePayload.MaxChecksumBytes + 1)];
            var total = 0;
            while (true)
            {
                int read;
                using (var stall = CancellationTokenSource.CreateLinkedTokenSource(deadline.Token))
                {
                    stall.CancelAfter(_budget.Stall);
                    read = await source.ReadAsync(buffer, stall.Token).ConfigureAwait(false);
                }
                if (read == 0) break;
                total += read;
                if (total > UpdatePayload.MaxChecksumBytes) return (null, OversizedChecksum());
                memory.Write(buffer, 0, read);
            }
            var text = System.Text.Encoding.UTF8.GetString(memory.GetBuffer(), 0, (int)memory.Length);
            return (text, null);
        }
        catch (OperationCanceledException error)
        {
            return (null, Stopped(ct, Strings.Update_StepChecksumDownload, error));
        }
        catch (Exception error) when (error is HttpRequestException or IOException)
        {
            return (null, NetworkFailure(error));
        }
    }

    private static UpdateFailure OversizedChecksum() => new(string.Format(
        Strings.Update_ChecksumOversized, UpdateCheck.ReleasesPage));

    private static UpdateFailure HttpFailure(HttpStatusCode status, Uri url)
    {
        var code = (int)status;
        var reason = status switch
        {
            HttpStatusCode.NotFound => Strings.Update_HttpNotFound,
            HttpStatusCode.Forbidden or HttpStatusCode.TooManyRequests =>
                string.Format(Strings.Update_HttpForbidden, code),
            HttpStatusCode.Moved or HttpStatusCode.Redirect =>
                string.Format(Strings.Update_HttpRedirect, code),
            _ => string.Format(Strings.Update_HttpStatus, code),
        };
        return new UpdateFailure(
            string.Format(Strings.Update_DownloadFailed, reason, UpdateCheck.ReleasesPage), url.ToString());
    }

    private static UpdateFailure NetworkFailure(Exception error) => new(
        string.Format(Strings.Update_NetworkFailed, UpdateCheck.ReleasesPage), error.Message);

    /// <summary>Distinguishes "the user stopped it" from "the deadline expired".</summary>
    private static UpdateFailure Stopped(CancellationToken userToken, string step, Exception error) =>
        userToken.IsCancellationRequested
            ? new UpdateFailure(Strings.Update_Cancelled, Cancelled: true)
            : new UpdateFailure(
                string.Format(Strings.Update_StepTimeout, step, UpdateCheck.ReleasesPage),
                error.Message);

    private static UpdateOutcome Failed(UpdateFailure failure) => new(false, failure);

    /// <summary>
    /// Best-effort removal of a stale partial file left in the current version folder by
    /// a crashed previous run; called while holding the update lock.
    /// </summary>
    private static void DeleteStalePartial(string path)
    {
        try
        {
            if (File.Exists(path) && !File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint))
                File.Delete(path);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            // Leave a locked or inaccessible partial file alone; DownloadAsync will report it.
        }
    }

    /// <summary>
    /// Best-effort delete of a download; a file the user or an antivirus holds open must
    /// not turn a verification failure into a crash.
    /// </summary>
    private static void Delete(string path)
    {
        try
        {
            if (File.Exists(path)) File.Delete(path);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            // Nothing else to do: the file is in %TEMP% and is replaced on the next run.
        }
    }
}
