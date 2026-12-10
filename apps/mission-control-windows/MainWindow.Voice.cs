using System.Text.Json;
using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.Web.WebView2.Core;

namespace GoatCitadel.MissionControl.Windows;

public sealed partial class MainWindow
{
    /// <summary>Chat voice needs the microphone; nothing else gets a browser permission (see WebPermissionPolicy).</summary>
    private void RegisterPermissionRequests(CoreWebView2 core)
    {
        core.PermissionRequested += (_, args) =>
        {
            var permission = args.PermissionKind switch
            {
                CoreWebView2PermissionKind.Microphone => HostPermission.Microphone,
                CoreWebView2PermissionKind.Notifications => HostPermission.Notifications,
                _ => HostPermission.Other,
            };
            var decision = WebPermissionPolicy.Decide(permission, args.Uri, _lastRuntime?.UiUrl);
            if (decision == HostPermissionDecision.Default) return;
            // Decide every request afresh: a saved grant would outlive a change of runtime port.
            args.SavesInProfile = false;
            args.State = decision == HostPermissionDecision.Allow
                ? CoreWebView2PermissionState.Allow
                : CoreWebView2PermissionState.Deny;
        };
    }

    /// <summary>
    /// A WebView2 hidden to the tray keeps its microphone open with nothing on screen to show it, so Chat pauses any
    /// running voice when told the window hid (voice-pause-while-hidden.ts) and shows why when the window is back.
    /// </summary>
    private void PublishHostVisibility(bool hidden)
    {
        if (!_webViewReady
            || !DesktopUpdatePolicy.IsExpectedOrigin(MissionWebView.Source?.ToString(), _lastRuntime?.UiUrl)) return;
        TryAction(() => MissionWebView.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new
        {
            type = "goatcitadel.host.visibility",
            hidden,
        })));
    }
}
