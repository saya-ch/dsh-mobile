using Xunit;

namespace DshMobile.Win.Tests;

public sealed class UpdateCheckSessionTests
{
    private const string Page = UpdateCheck.ReleasesPage + "/tag/windows-v0.1.10";
    private static readonly WindowsRelease ZipOnly = new("windows-v0.1.10", "0.1.10", Page, false, ReleasePageUrl: Page);
    private static readonly UpdateCheckResult Available = new(UpdateCheckStatus.UpdateAvailable, ZipOnly);

    [Fact]
    public async Task ManualCheckBeforeWindowInitializationFinishesPreventsStartupRequest()
    {
        var session = new UpdateCheckSession();
        await session.RunAsync(false, _ => Task.FromResult(Available), Assert.Null, TimeSpan.Zero);
        await session.RunAsync(true, _ => throw new InvalidOperationException(),
            _ => Assert.Fail("Startup must not replace the manual result"), TimeSpan.Zero);
        Assert.Equal(ZipOnly, session.Release);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ManualCheckSupersedesStartupEvenWithoutAnInstaller(bool fail)
    {
        var session = new UpdateCheckSession();
        var calls = 0;
        var results = new List<Exception?>();
        Task<UpdateCheckResult> Fetch(CancellationToken token)
        {
            calls++;
            return fail ? Task.FromException<UpdateCheckResult>(new IOException()) : Task.FromResult(Available);
        }

        var startup = session.RunAsync(true, Fetch, results.Add, TimeSpan.FromHours(1));
        await session.RunAsync(false, Fetch, results.Add, TimeSpan.Zero);
        await startup.WaitAsync(TimeSpan.FromSeconds(5));
        await session.RunAsync(true, Fetch, results.Add, TimeSpan.Zero);

        Assert.Equal(1, calls);
        Assert.Equal(fail, Assert.Single(results) is IOException);
        Assert.Equal(fail ? UpdateCheck.ReleasesPage : Page, session.ManualPage);
        Assert.Null(session.InstallableRelease);
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(false, true)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public async Task LateCompletionCannotReplaceManualResultOrWriteAfterClose(bool close, bool fail)
    {
        var session = new UpdateCheckSession();
        var pending = new TaskCompletionSource<UpdateCheckResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        var results = new List<Exception?>();
        var startup = session.RunAsync(true, _ => pending.Task, results.Add, TimeSpan.Zero);
        if (close) session.Close();
        else await session.RunAsync(false, _ => Task.FromResult(Available), results.Add, TimeSpan.Zero);

        if (fail) pending.SetException(new IOException());
        else pending.SetResult(new UpdateCheckResult(UpdateCheckStatus.UpToDate));
        await startup;

        Assert.Equal(close ? 0 : 1, results.Count);
        Assert.Equal(close ? null : ZipOnly, session.Release);
    }

    [Fact]
    public async Task MissingChecksumOnlyOffersTheSpecificReleasePage()
    {
        var session = new UpdateCheckSession();
        var setup = ZipOnly with { SetupUrl = Page + "/setup.exe" };
        await session.RunAsync(false, _ => Task.FromResult(Available with { Release = setup }),
            Assert.Null, TimeSpan.Zero);
        Assert.Equal(Page, session.ManualPage);
        Assert.Null(session.InstallableRelease);

        var complete = setup with { SetupChecksumUrl = setup.SetupUrl + ".sha256" };
        await session.RunAsync(false, _ => Task.FromResult(Available with { Release = complete }),
            Assert.Null, TimeSpan.Zero);
        Assert.Equal(complete, session.InstallableRelease);
    }
}
