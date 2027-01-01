namespace DshMobile.Win;

/// <summary>Dispatcher-owned recovery fences; no network, credentials or persisted state.</summary>
internal sealed class IrohNetworkRecoveryState
{
    private DateTimeOffset? _burstStarted;
    private long _nextBudget;
    private long? _activeBudget;
    private bool _pendingNetworkEvent;
    private long? _activeProbe;
    private bool _pendingProbeEvent;
    internal bool Probing => _activeProbe is not null;
    internal long Generation { get; private set; }
    internal bool Blocked { get; private set; }
    internal bool Reconnecting => _activeBudget is not null;

    // A trailing debounce normally waits for the last event, but an adapter storm
    // must not postpone health checking indefinitely.
    internal TimeSpan NetworkEvent(DateTimeOffset now)
    {
        if (Reconnecting) _pendingNetworkEvent = true;
        if (Probing) _pendingProbeEvent = true;
        Generation++;
        _burstStarted ??= now;
        var remaining = TimeSpan.FromSeconds(5) - (now - _burstStarted.Value);
        return remaining <= TimeSpan.Zero ? TimeSpan.Zero :
            remaining < IrohRecoveryPolicy.NetworkResumeDebounce ? remaining :
            IrohRecoveryPolicy.NetworkResumeDebounce;
    }

    internal bool CompleteDebounce(long generation)
    {
        if (!IsCurrent(generation)) return false;
        _burstStarted = null;
        return true;
    }

    internal bool IsCurrent(long generation) => !Blocked && Generation == generation;

    internal bool BeginProbe(long generation)
    {
        if (!IsCurrent(generation) || Probing) return false;
        _activeProbe = generation;
        _pendingProbeEvent = false;
        return true;
    }

    // Events invalidate results, but may not repeatedly restart a bounded probe.
    // Its owner consumes at most one follow-up, using the latest connection context.
    internal bool EndProbe(long generation)
    {
        if (_activeProbe != generation) return false;
        _activeProbe = null;
        var pending = _pendingProbeEvent;
        _pendingProbeEvent = false;
        return pending && !Blocked;
    }

    internal void CancelProbe()
    {
        _activeProbe = null;
        _pendingProbeEvent = false;
    }

    internal long? TryBeginRetryBudget()
    {
        if (Blocked || Reconnecting) return null;
        var budget = ++_nextBudget;
        _activeBudget = budget;
        return budget;
    }

    internal void EndRetryBudget(long budget)
    {
        if (_activeBudget != budget) return;
        _activeBudget = null;
        // Events observed inside this budget belong to it, not to a new budget.
        _pendingNetworkEvent = false;
    }

    internal bool TakePendingNetworkEvent()
    {
        var pending = _pendingNetworkEvent;
        _pendingNetworkEvent = false;
        return pending && !Blocked;
    }

    internal void CancelRetryBudget()
    {
        _activeBudget = null;
        _pendingNetworkEvent = false;
    }

    internal void CancelPendingEvents()
    {
        Generation++;
        _burstStarted = null;
        CancelProbe();
    }

    internal void BlockAutomaticRecovery()
    {
        Blocked = true;
        CancelPendingEvents();
    }

    // Only an explicit connection operation may retry a rejected authorization.
    internal void ResetForExplicitConnection()
    {
        Blocked = false;
        CancelPendingEvents();
    }
}
