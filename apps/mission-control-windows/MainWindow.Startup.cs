using System.ComponentModel;
using System.Diagnostics;
using System.Security;
using System.Text.Json;
using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.Web.WebView2.Core;
using Microsoft.Win32;

namespace GoatCitadel.MissionControl.Windows;

/// <summary>Starting with Windows: the switch in Settings, and a start that stays in the tray.</summary>
public sealed partial class MainWindow
{
    /// <summary>Windows started the app, and nobody has opened its window yet.</summary>
    private bool _startedUnseen = StartWithWindows.IsTrayStart(Environment.GetCommandLineArgs());

    /// <summary>A start by Windows opens no window, unless there is no tray icon to open it from.</summary>
    internal bool StaysInTray => _startedUnseen && _trayAvailable;

    /// <summary>The recovery screen is in a window nobody has open, so a failed start by Windows says so once.</summary>
    private void NotifyUnseenStartFailure()
    {
        if (!StaysInTray) return;
        _startedUnseen = false;
        _notificationService.ShowStartFailed();
    }

    private bool TryHandleStartup(CoreWebView2 sender, string source, JsonElement message)
    {
        if (StartWithWindows.ReadRequest(message) is not { } request) return false;
        if (!StartupDraftHandoff.IsExpectedOrigin(source, sender.Source, _lastRuntime?.UiUrl)) return true;
        // A source checkout has no installed copy for Windows to start, so it doesn't answer and Settings shows no switch.
        if (InstalledExecutable() is not { } executable) return true;
        var startup = new StartWithWindows(Registry.CurrentUser, executable);
        string? state = null;
        string? error = null;
        try
        {
            if (request.Action is "on" or "off") startup.Set(request.Action == "on");
            else if (request.Action == "open-windows-settings")
                Process.Start(new ProcessStartInfo("ms-settings:startupapps") { UseShellExecute = true })?.Dispose();
            state = startup.Read();
        }
        catch (Exception failure) when (failure is UnauthorizedAccessException or SecurityException or IOException or Win32Exception)
        {
            error = request.Action == "open-windows-settings"
                ? "Windows Settings didn't open. Open it from the Start menu, then go to Apps › Startup."
                : "Windows didn't allow this change. " + failure.Message;
        }
        sender.PostWebMessageAsJson(JsonSerializer.Serialize(new
        {
            type = StartWithWindows.StatusType,
            requestId = request.Id,
            state,
            error,
        }));
        return true;
    }

    private string? InstalledExecutable()
    {
        try
        {
            DesktopUpdateHandoff.ValidateInstalledHost(_launcherService.ResolveLauncher().InstallRoot, Environment.ProcessPath);
            return Environment.ProcessPath;
        }
        catch (Exception error) when (error is InvalidOperationException or IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }
}
