using GoatCitadel.MissionControl.Windows.Models;
using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation.Peers;

namespace GoatCitadel.MissionControl.Windows;

/// <summary>Keeps the open page through a short outage, with a bar that says so (see <see cref="PageOutagePolicy"/>).</summary>
public sealed partial class MainWindow
{
    private readonly PageOutagePolicy _pageOutage = new();
    /// <summary>The Gateway the open page was loaded for. A page reads that address once, when it loads.</summary>
    private string? _pageGatewayUrl;

    /// <summary>Renders one failed status check: the reconnecting bar over the kept page, or the recovery screen.</summary>
    private void RenderFailedCheck(WatchdogObservation observation, string message)
    {
        var view = _pageOutage.ObserveFailure(
            observation,
            pageShown: MissionWebView.Visibility == Visibility.Visible,
            Watchdog.GaveUp,
            Watchdog.FailedChecksBeforeRestart);
        if (view == PageOutageView.Recovery)
        {
            RenderRecovery(WithWatchdogNote(message));
            return;
        }
        if (ReconnectingBar.Visibility == Visibility.Visible) return;
        ReconnectingBar.Visibility = Visibility.Visible;
        // Showing a collapsed live region is not announced by itself.
        FrameworkElementAutomationPeer.CreatePeerForElement(ReconnectingCopy)
            ?.RaiseAutomationEvent(AutomationEvents.LiveRegionChanged);
    }

    private void EndReconnecting()
    {
        _pageOutage.Reset();
        ReconnectingBar.Visibility = Visibility.Collapsed;
    }

    /// <summary>
    /// The kept page still belongs to this runtime. One that came back on another address needs a fresh page: the
    /// open one would keep calling the old address.
    /// </summary>
    private bool CanKeepPage(DesktopRuntimeStatus result) =>
        !_pageOutage.IsReconnecting
        || (DesktopUpdatePolicy.IsExpectedOrigin(MissionWebView.Source?.ToString(), result.UiUrl)
            && PageOutagePolicy.IsSameGateway(_pageGatewayUrl, result.GatewayUrl));
}
