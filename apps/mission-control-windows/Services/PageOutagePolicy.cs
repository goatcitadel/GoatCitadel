namespace GoatCitadel.MissionControl.Windows.Services;

public enum PageOutageView
{
    /// <summary>Keep the open page and say that GoatCitadel is reconnecting.</summary>
    Reconnecting,
    /// <summary>Replace the page with the recovery screen.</summary>
    Recovery,
}

/// <summary>
/// Decides what the window shows when a status check fails while Mission Control is open. One slow check must not
/// take the open page (its scroll position and draft) away, so the page stays until as many checks in a row have
/// failed as the watchdog needs before it restarts the Gateway.
/// </summary>
public sealed class PageOutagePolicy
{
    private int _consecutiveFailures;

    /// <summary>True while the page is kept open through failed checks.</summary>
    public bool IsReconnecting => _consecutiveFailures > 0;

    public PageOutageView ObserveFailure(
        WatchdogObservation observation, bool pageShown, bool gaveUp, int failedChecksBeforeRecovery)
    {
        // Waiting helps only when the Gateway may still answer: not after a deliberate stop, a failure the launcher
        // marked as not worth retrying, or once the watchdog has given up.
        var mayAnswer = observation.Kind is WatchdogObservationKind.Unhealthy or WatchdogObservationKind.StatusFailed;
        if (pageShown && mayAnswer && !gaveUp && _consecutiveFailures + 1 < failedChecksBeforeRecovery)
        {
            _consecutiveFailures++;
            return PageOutageView.Reconnecting;
        }
        Reset();
        return PageOutageView.Recovery;
    }

    /// <summary>Whether a page loaded for one Gateway address still talks to the Gateway that answers now.</summary>
    public static bool IsSameGateway(string? pageGatewayUrl, string? gatewayUrl) =>
        string.Equals(pageGatewayUrl?.TrimEnd('/'), gatewayUrl?.TrimEnd('/'), StringComparison.OrdinalIgnoreCase);

    /// <summary>A check succeeded, or another screen replaced the page.</summary>
    public void Reset() => _consecutiveFailures = 0;
}
