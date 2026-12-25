using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using Xunit;

namespace DshMobile.Win.Tests;

public class SidecarProvisionerTests
{
    private sealed class StubHandler(Func<int, CancellationToken, Task<HttpResponseMessage>> respond)
        : HttpMessageHandler
    {
        public int Attempts { get; private set; }

        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Attempts++;
            return respond(Attempts, cancellationToken);
        }
    }

    private sealed class FailingReadStream(byte[] initialChunk) : Stream
    {
        private bool _sent;
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (!_sent)
            {
                _sent = true;
                initialChunk.CopyTo(buffer);
                return ValueTask.FromResult(initialChunk.Length);
            }
            return ValueTask.FromException<int>(new IOException("simulated mid-stream reset"));
        }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }

    private static (string Dir, string Target) NewTempTarget()
    {
        var dir = Path.Combine(Path.GetTempPath(), "dshm-sidecar-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        return (dir, Path.Combine(dir, SidecarProvisioner.FileName));
    }

    private static string Sha256Hex(byte[] bytes) =>
        Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();

    [Fact]
    public void PinConstantsAreWellFormed()
    {
        Assert.Equal(64, SidecarProvisioner.ExpectedSha256.Length);
        Assert.All(SidecarProvisioner.ExpectedSha256, c => Assert.Contains(c, "0123456789abcdef"));
        Assert.StartsWith("https://unpkg.com/dsh-mobile-iroh@", SidecarProvisioner.DownloadUrl);
        Assert.EndsWith(SidecarProvisioner.FileName, SidecarProvisioner.DownloadUrl);
        Assert.True(SidecarProvisioner.ExpectedBytes > 0);
    }

    [Fact]
    public void Verify_RejectsWrongSizeOrHash()
    {
        var path = Path.Combine(Path.GetTempPath(), "dshm-pin-" + Guid.NewGuid().ToString("N") + ".bin");
        try
        {
            File.WriteAllBytes(path, new byte[1024]);
            Assert.False(SidecarProvisioner.Verify(path));
            File.WriteAllBytes(path, new byte[(int)SidecarProvisioner.ExpectedBytes]);
            Assert.False(SidecarProvisioner.Verify(path)); // right size, wrong hash
        }
        finally { if (File.Exists(path)) File.Delete(path); }
    }

    [Fact]
    public void Verify_RejectsMissingFile()
    {
        Assert.False(SidecarProvisioner.Verify(
            Path.Combine(Path.GetTempPath(), "dshm-missing-" + Guid.NewGuid().ToString("N"))));
    }

    [Fact]
    public void CachePathIsVersionScopedUnderDataRoot()
    {
        var path = SidecarProvisioner.CachePath(@"D:\portable\data");
        Assert.Contains(SidecarProvisioner.Version, path);
        Assert.EndsWith(SidecarProvisioner.FileName, path);
    }

    [Fact]
    public void InstalledCopy_UsesRootedDshHomeAndFallsBackToUserProfile()
    {
        var userProfile = @"C:\Users\tester";
        var fallback = Path.Combine(userProfile, ".dsh", "mobile-access", "components", "iroh",
            SidecarProvisioner.Version, SidecarProvisioner.FileName);

        Assert.Equal(fallback, SidecarProvisioner.InstalledCopy(null, userProfile));
        Assert.Equal(fallback, SidecarProvisioner.InstalledCopy("", userProfile));
        Assert.Equal(fallback, SidecarProvisioner.InstalledCopy("   ", userProfile));
        Assert.Equal(fallback, SidecarProvisioner.InstalledCopy("relative\\dsh", userProfile));

        var customHome = @"D:\custom-dsh-home";
        var expected = Path.Combine(customHome, "mobile-access", "components", "iroh",
            SidecarProvisioner.Version, SidecarProvisioner.FileName);
        Assert.Equal(expected, SidecarProvisioner.InstalledCopy(customHome, userProfile));
        Assert.Equal(expected, SidecarProvisioner.InstalledCopy("  " + customHome + "  ", userProfile));
    }

    [Fact]
    public async Task DownloadAndVerify_RetriesOnceOnTruncationAndSucceeds()
    {
        var (dir, target) = NewTempTarget();
        try
        {
            var payload = Enumerable.Range(0, 256).Select(i => (byte)i).ToArray();
            var hash = Sha256Hex(payload);
            var handler = new StubHandler((attempt, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new ByteArrayContent(attempt == 1 ? payload[..100] : payload),
            }));

            await SidecarProvisioner.DownloadAndVerifyAsync(
                target, _ => { }, CancellationToken.None, handler,
                "https://example.invalid/sidecar", payload.Length, hash);

            Assert.Equal(2, handler.Attempts);
            Assert.True(SidecarProvisioner.Verify(target, payload.Length, hash));
            Assert.False(File.Exists(target + ".download"));
        }
        finally { Directory.Delete(dir, recursive: true); }
    }

    [Fact]
    public async Task DownloadAndVerify_RetriesOnceOnTransientHttpErrorAndSucceeds()
    {
        var (dir, target) = NewTempTarget();
        try
        {
            var payload = new byte[] { 1, 2, 3, 4, 5, 6, 7, 8 };
            var hash = Sha256Hex(payload);
            var handler = new StubHandler((attempt, _) =>
            {
                if (attempt == 1)
                    throw new HttpRequestException("temporary network failure");
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new ByteArrayContent(payload),
                });
            });

            await SidecarProvisioner.DownloadAndVerifyAsync(
                target, _ => { }, CancellationToken.None, handler,
                "https://example.invalid/sidecar", payload.Length, hash);

            Assert.Equal(2, handler.Attempts);
            Assert.True(SidecarProvisioner.Verify(target, payload.Length, hash));
            Assert.False(File.Exists(target + ".download"));
        }
        finally { Directory.Delete(dir, recursive: true); }
    }

    [Fact]
    public async Task DownloadAndVerify_RetriesOnceOnMidStreamIOExceptionAndSucceeds()
    {
        var (dir, target) = NewTempTarget();
        try
        {
            var payload = Enumerable.Range(0, 64).Select(i => (byte)(i + 1)).ToArray();
            var hash = Sha256Hex(payload);
            var handler = new StubHandler((attempt, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = attempt == 1
                    ? new StreamContent(new FailingReadStream(payload[..16]))
                    : new ByteArrayContent(payload),
            }));

            await SidecarProvisioner.DownloadAndVerifyAsync(
                target, _ => { }, CancellationToken.None, handler,
                "https://example.invalid/sidecar", payload.Length, hash);

            Assert.Equal(2, handler.Attempts);
            Assert.True(SidecarProvisioner.Verify(target, payload.Length, hash));
            Assert.False(File.Exists(target + ".download"));
        }
        finally { Directory.Delete(dir, recursive: true); }
    }

    [Fact]
    public async Task DownloadAndVerify_FailsClosedOnHashMismatchWithoutRetry()
    {
        var (dir, target) = NewTempTarget();
        try
        {
            var expected = new byte[] { 10, 20, 30, 40 };
            var wrong = new byte[] { 10, 20, 30, 99 };
            var handler = new StubHandler((_, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new ByteArrayContent(wrong),
            }));

            var error = await Assert.ThrowsAsync<InvalidOperationException>(() =>
                SidecarProvisioner.DownloadAndVerifyAsync(
                    target, _ => { }, CancellationToken.None, handler,
                    "https://example.invalid/sidecar", expected.Length, Sha256Hex(expected)));

            Assert.Contains("SHA-256", error.Message);
            Assert.Equal(1, handler.Attempts);
            Assert.False(File.Exists(target));
            Assert.False(File.Exists(target + ".download"));
        }
        finally { Directory.Delete(dir, recursive: true); }
    }

    [Fact]
    public async Task DownloadAndVerify_FailsClosedOnOversizedBodyWithoutRetry()
    {
        var (dir, target) = NewTempTarget();
        try
        {
            var expected = new byte[] { 1, 2, 3, 4 };
            var oversized = new byte[] { 1, 2, 3, 4, 5 };
            var handlerWithLength = new StubHandler((_, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new ByteArrayContent(oversized),
            }));

            var error1 = await Assert.ThrowsAsync<InvalidOperationException>(() =>
                SidecarProvisioner.DownloadAndVerifyAsync(
                    target, _ => { }, CancellationToken.None, handlerWithLength,
                    "https://example.invalid/sidecar", expected.Length, Sha256Hex(expected)));

            Assert.Contains("size verification", error1.Message);
            Assert.Equal(1, handlerWithLength.Attempts);
            Assert.False(File.Exists(target));
            Assert.False(File.Exists(target + ".download"));

            // Also cover a lying/missing Content-Length header.
            var handlerNoLength = new StubHandler((_, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StreamContent(new MemoryStream(oversized)),
            }));

            var error2 = await Assert.ThrowsAsync<InvalidOperationException>(() =>
                SidecarProvisioner.DownloadAndVerifyAsync(
                    target, _ => { }, CancellationToken.None, handlerNoLength,
                    "https://example.invalid/sidecar", expected.Length, Sha256Hex(expected)));

            Assert.Contains("size verification", error2.Message);
            Assert.Equal(1, handlerNoLength.Attempts);
            Assert.False(File.Exists(target));
            Assert.False(File.Exists(target + ".download"));
        }
        finally { Directory.Delete(dir, recursive: true); }
    }

    private sealed class RecordingProgress : IProgress<SidecarDownloadProgress>
    {
        public List<SidecarDownloadProgress> Reports { get; } = [];
        public void Report(SidecarDownloadProgress value) => Reports.Add(value);
    }

    [Fact]
    public async Task DownloadAndVerify_ReportsMonotonicProgressAndVerifying()
    {
        var (dir, target) = NewTempTarget();
        try
        {
            var payload = new byte[200_000];
            Random.Shared.NextBytes(payload);
            var hash = Sha256Hex(payload);
            var handler = new StubHandler((_, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new ByteArrayContent(payload),
            }));
            var progress = new RecordingProgress();

            await SidecarProvisioner.DownloadAndVerifyAsync(
                target, _ => { }, CancellationToken.None, handler,
                "https://example.invalid/sidecar", payload.Length, hash, progress);

            Assert.True(progress.Reports.Count >= 3);
            Assert.Equal(0, progress.Reports[0].ReceivedBytes);
            Assert.Equal(payload.Length, progress.Reports[0].TotalBytes);
            Assert.False(progress.Reports[0].Verifying);

            var downloadReports = progress.Reports.Where(r => !r.Verifying).ToList();
            for (var i = 1; i < downloadReports.Count; i++)
                Assert.True(downloadReports[i].ReceivedBytes >= downloadReports[i - 1].ReceivedBytes);
            Assert.Equal(payload.Length, downloadReports[^1].ReceivedBytes);

            Assert.True(progress.Reports[^1].Verifying);
            Assert.Equal(payload.Length, progress.Reports[^1].ReceivedBytes);
            Assert.Equal(payload.Length, progress.Reports[^1].TotalBytes);
            Assert.Equal(100.0, progress.Reports[^1].Percent);
        }
        finally { Directory.Delete(dir, recursive: true); }
    }

    [Fact]
    public async Task DownloadAndVerify_ResetsProgressToZeroOnTruncationRetry()
    {
        var (dir, target) = NewTempTarget();
        try
        {
            var payload = new byte[150_000];
            Random.Shared.NextBytes(payload);
            var hash = Sha256Hex(payload);
            var handler = new StubHandler((attempt, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new ByteArrayContent(attempt == 1 ? payload[..80_000] : payload),
            }));
            var progress = new RecordingProgress();

            await SidecarProvisioner.DownloadAndVerifyAsync(
                target, _ => { }, CancellationToken.None, handler,
                "https://example.invalid/sidecar", payload.Length, hash, progress);

            Assert.Equal(2, handler.Attempts);
            var zeroIndices = progress.Reports
                .Select((r, i) => (r, i))
                .Where(x => x.r.ReceivedBytes == 0 && !x.r.Verifying)
                .Select(x => x.i)
                .ToList();
            Assert.Equal(2, zeroIndices.Count);
            Assert.True(zeroIndices[1] > zeroIndices[0]);
            Assert.Contains(progress.Reports[..zeroIndices[1]], r => r.ReceivedBytes > 0);
            Assert.DoesNotContain(progress.Reports[..zeroIndices[1]], r => r.Verifying);
            Assert.True(progress.Reports[^1].Verifying);
            Assert.Equal(payload.Length, progress.Reports[^1].ReceivedBytes);
        }
        finally { Directory.Delete(dir, recursive: true); }
    }
}
