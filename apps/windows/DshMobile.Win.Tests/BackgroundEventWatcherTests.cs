using System.Windows.Threading;
using Xunit;

namespace DshMobile.Win.Tests;

public class BackgroundEventWatcherTests
{
    private static SavedDevice Device(string id)
    {
        var device = new SavedDevice { EndpointId = id, Hostname = id + ".example", DeviceId = id };
        device.SetDeviceToken("credential-" + id);
        return device;
    }

    private static readonly NativeSession Session = new("old-session", "old-csrf", 1_900_000_000_000);

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public Task QueuedOldNotificationsCannotNotifyOrStopTheReplacement(bool sameDevice) => OnDispatcher(async dispatcher =>
    {
        var oldDevice = Device("a");
        var currentDevice = oldDevice;
        var oldWatcher = new object();
        object? currentWatcher = oldWatcher;
        var binding = new WatcherSessionBinding(oldDevice, dispatcher,
            () => ReferenceEquals(currentWatcher, oldWatcher) && ReferenceEquals(currentDevice, oldDevice));
        var notifications = 0;
        var revocations = 0;
        binding.Post(() => notifications++);
        binding.Post(() => { revocations++; currentWatcher = null; });
        // Both callbacks are queued behind this dispatcher turn. Change the owner
        // before pumping, including a reconnect to exactly the same device object.
        var replacement = new object();
        currentWatcher = replacement;
        currentDevice = sameDevice ? oldDevice : Device("b");
        await dispatcher.InvokeAsync(() => { }, DispatcherPriority.ApplicationIdle);
        Assert.Equal(0, notifications);
        Assert.Equal(0, revocations);
        Assert.Same(replacement, currentWatcher);
        var live = new WatcherSessionBinding(currentDevice, dispatcher,
            () => ReferenceEquals(currentWatcher, replacement));
        live.Post(() => notifications++);
        await dispatcher.InvokeAsync(() => { }, DispatcherPriority.ApplicationIdle);
        Assert.Equal(1, notifications);
    });

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(false, true)]
    [InlineData(true, true)]
    public Task HeldRenewalCannotCommitAfterOwnerChanges(bool sameDevice, bool cancel) => OnDispatcher(async dispatcher =>
    {
        var oldDevice = Device("a");
        var currentDevice = oldDevice;
        var generation = new object();
        var currentGeneration = generation;
        var binding = new WatcherSessionBinding(oldDevice, dispatcher,
            () => ReferenceEquals(currentGeneration, generation) && ReferenceEquals(currentDevice, oldDevice));
        using var cts = new CancellationTokenSource();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var response = new TaskCompletionSource<NativeSession>(TaskCreationOptions.RunContinuationsAsynchronously);
        var commits = 0;
        var renewal = binding.RenewAsync((target, token, ct) =>
        {
            Assert.Same(oldDevice, target);
            Assert.Equal("credential-a", token);
            entered.SetResult();
            return response.Task; // Deliberately complete even after ct is canceled.
        }, (target, session) => commits++, cts.Token);
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        currentGeneration = new object();
        currentDevice = sameDevice ? oldDevice : Device("b");
        if (cancel) cts.Cancel();
        response.SetResult(Session);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => renewal);
        Assert.Equal(0, commits);
    });

    [Fact]
    public Task CancellationAlonePreventsHeldRenewalCommitForUnchangedOwner() => OnDispatcher(async dispatcher =>
    {
        var binding = new WatcherSessionBinding(Device("a"), dispatcher, () => true);
        using var cts = new CancellationTokenSource();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var response = new TaskCompletionSource<NativeSession>(TaskCreationOptions.RunContinuationsAsynchronously);
        var commits = 0;
        var renewal = binding.RenewAsync((_, _, _) =>
        {
            entered.SetResult();
            return response.Task;
        }, (_, _) => commits++, cts.Token);
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        cts.Cancel();
        response.SetResult(Session);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => renewal);
        Assert.Equal(0, commits);
    });

    [Fact]
    public async Task StoppedWatcherIgnoresLateTerminalOpenStreamRejection()
    {
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var response = new TaskCompletionSource<Stream>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var watcher = new BackgroundEventWatcher(Device("a"), _ => Task.FromResult(Session), _ => { },
            (_, _, _) => { entered.SetResult(); return response.Task; });
        var revoked = 0;
        watcher.Revoked += _ => revoked++;
        watcher.Start("session");
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var loop = (Task)typeof(BackgroundEventWatcher).GetField("_loop",
            System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)!.GetValue(watcher)!;
        watcher.Stop();
        response.SetException(new IOException("device_revoked"));
        await loop.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(0, revoked);
    }

    [Fact]
    public Task CurrentRenewalCommitsOnUiThreadForCapturedHostnameDespiteStoreRefresh() => OnDispatcher(async dispatcher =>
    {
        var device = Device("a");
        var current = device;
        var binding = new WatcherSessionBinding(device, dispatcher, () => ReferenceEquals(current, device));
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var response = new TaskCompletionSource<NativeSession>(TaskCreationOptions.RunContinuationsAsynchronously);
        var hosts = new List<string>();
        var renewal = binding.RenewAsync((target, token, ct) =>
        {
            entered.SetResult();
            return response.Task;
        }, (target, session) =>
        {
            Assert.True(dispatcher.CheckAccess());
            Assert.Same(device, target);
            Assert.Same(Session, session);
            hosts.Add(target.Hostname);
        }, CancellationToken.None);
        await entered.Task;
        // DeviceStore.All only sorts existing objects; a presentation refresh isn't
        // a new connection lifetime and must not invalidate its ongoing renewal.
        Assert.Same(device, DeviceOrder.Order([device])[0]);
        response.SetResult(Session);
        Assert.Same(Session, await renewal);
        Assert.Equal(["a.example"], hosts);
    });

    [Fact]
    public Task StaleBindingNeverStartsARequest() => OnDispatcher(async dispatcher =>
    {
        var binding = new WatcherSessionBinding(Device("a"), dispatcher, () => false);
        var requests = 0;
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => binding.RenewAsync(
            (device, token, ct) => { requests++; return Task.FromResult(Session); },
            (_, _) => throw new InvalidOperationException("stale commit"), CancellationToken.None));
        Assert.Equal(0, requests);
    });

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task StoppedWatcherDoesNotRevokeWhenHeldRenewalSettles(bool success)
    {
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var response = new TaskCompletionSource<NativeSession>(TaskCreationOptions.RunContinuationsAsynchronously);
        var requests = 0;
        using var watcher = new BackgroundEventWatcher(Device("a"), ct =>
        {
            entered.SetResult();
            return response.Task;
        }, _ => { }, (_, _, _) =>
        {
            requests++;
            return Task.FromException<Stream>(new IOException("401 authentication_failed"));
        });
        var revoked = 0;
        watcher.Revoked += _ => revoked++;
        watcher.Start("expired-session");
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var loop = (Task)typeof(BackgroundEventWatcher).GetField("_loop",
            System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)!.GetValue(watcher)!;
        watcher.Stop();
        if (success) response.SetResult(Session);
        else response.SetException(new IOException("late renewal rejection"));
        await loop.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(0, revoked);
        Assert.Equal(1, requests);
    }

    [Fact]
    public async Task ActiveWatcherStillReportsCredentialRevocation()
    {
        var reason = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var watcher = new BackgroundEventWatcher(Device("a"), _ => Task.FromResult(Session), _ => { },
            (_, _, _) => Task.FromException<Stream>(new IOException("device_revoked")));
        watcher.Revoked += message => reason.SetResult(message);
        watcher.Start("session");
        Assert.Equal("device_revoked", await reason.Task.WaitAsync(TimeSpan.FromSeconds(5)));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ActiveWatcherRenewalStillResumesOrReportsFailure(bool success)
    {
        var reason = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        var requests = 0;
        using var watcher = new BackgroundEventWatcher(Device("a"), _ => success
            ? Task.FromResult(Session)
            : Task.FromException<NativeSession>(new IOException("renewal rejected")), _ => { },
            (_, token, _) =>
            {
                requests++;
                if (requests == 1)
                    return Task.FromException<Stream>(new IOException("401 authentication_failed"));
                Assert.Equal(Session.SessionToken, token);
                return Task.FromException<Stream>(new IOException("device_revoked"));
            });
        watcher.Revoked += message => reason.SetResult(message);
        watcher.Start("expired-session");
        Assert.Equal(success ? "device_revoked" : "renewal rejected",
            await reason.Task.WaitAsync(TimeSpan.FromSeconds(5)));
        Assert.Equal(success ? 2 : 1, requests);
    }

    private static async Task OnDispatcher(Func<Dispatcher, Task> work)
    {
        var completion = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var thread = new Thread(() =>
        {
            var dispatcher = Dispatcher.CurrentDispatcher;
            SynchronizationContext.SetSynchronizationContext(new DispatcherSynchronizationContext(dispatcher));
            dispatcher.BeginInvoke(new Action(async () =>
            {
                try { await work(dispatcher); completion.SetResult(); }
                catch (Exception error) { completion.SetException(error); }
                finally { dispatcher.BeginInvokeShutdown(DispatcherPriority.Send); }
            }));
            Dispatcher.Run();
        }) { IsBackground = true };
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        try { await completion.Task.WaitAsync(TimeSpan.FromSeconds(15)); }
        finally { Assert.True(thread.Join(TimeSpan.FromSeconds(5)), "STA dispatcher did not terminate"); }
    }
}
