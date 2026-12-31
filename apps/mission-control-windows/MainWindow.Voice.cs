using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json;
using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.Web.WebView2.Core;

namespace GoatCitadel.MissionControl.Windows;

public sealed partial class MainWindow
{
    /// <summary>Chat voice needs the microphone and Settings can allow notifications; nothing else gets a browser permission (see WebPermissionPolicy).</summary>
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
            // Decide every request afresh: a saved grant would outlive a change of runtime port. Notifications are the
            // exception, because the page only shows one while its permission still reads as granted after a reload.
            args.SavesInProfile = permission == HostPermission.Notifications && decision == HostPermissionDecision.Allow;
            args.State = decision == HostPermissionDecision.Allow
                ? CoreWebView2PermissionState.Allow
                : CoreWebView2PermissionState.Deny;
        };
    }

    private void OpenPageNotification(string argument)
    {
        // One from before a restart no longer knows its conversation, but the click still brings the window back.
        if (!_notificationService.TryClickFromPage(argument) && PageNotifications.IsPageArgument(argument)) ShowAndFocus();
    }

    private void RegisterPageNotifications(CoreWebView2 core)
    {
        core.NotificationReceived += (_, args) =>
        {
            if (!DesktopUpdatePolicy.IsExpectedOrigin(args.SenderOrigin, _lastRuntime?.UiUrl)) { args.Handled = true; return; }
            var notification = args.Notification;
            if (!PageNotifications.ShouldShow(notification.Tag)) { args.Handled = true; return; }
            // Without Windows notifications, WebView2 draws its own.
            if (!_notificationService.TryShowFromPage(notification.Title, notification.Body, Clicked)) return;
            args.Handled = true;
            Report(notification.ReportShown);

            void Clicked()
            {
                ShowAndFocus();
                Report(notification.ReportClicked);
            }
        };

        // The page may have gone since; the window is in front either way.
        static void Report(Action report)
        {
            try { report(); }
            catch (Exception error) when (error is COMException or InvalidOperationException)
            {
                Trace.TraceWarning("Mission Control missed a notification update ({0}).", error.GetType().Name);
            }
        }
    }

    /// <summary>
    /// Earlier versions left the notification question to WebView2, which refused it without asking and remembered that.
    /// The operator never made that choice, so forget it: "Allow notifications" in Settings can then ask again.
    /// </summary>
    private async Task ForgetRefusedNotificationsAsync(CoreWebView2 core)
    {
        try
        {
            foreach (var saved in await core.Profile.GetNonDefaultPermissionSettingsAsync())
            {
                if (saved.PermissionKind != CoreWebView2PermissionKind.Notifications
                    || saved.PermissionState != CoreWebView2PermissionState.Deny
                    || !DesktopUpdatePolicy.IsExpectedOrigin(saved.PermissionOrigin, _lastRuntime?.UiUrl)) continue;
                await core.Profile.SetPermissionStateAsync(
                    saved.PermissionKind, saved.PermissionOrigin, CoreWebView2PermissionState.Default);
            }
        }
        catch (Exception error) when (error is COMException or InvalidOperationException or ArgumentException)
        {
            // Notifications stay off as before; Mission Control itself still has to open.
            Trace.TraceWarning("Saved notification permission could not be read ({0}).", error.GetType().Name);
        }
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
