using System.ComponentModel;
using System.Text.Json;
using GoatCitadel.MissionControl.Windows.Models;
using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace GoatCitadel.MissionControl.Windows;

public sealed partial class MainWindow
{
    // The launcher probes both endpoints before it asks the Gateway.
    private static readonly TimeSpan RunningWorkTimeout = TimeSpan.FromSeconds(20);

    private readonly DesktopUpdateWait _updateWait = new();
    private DispatcherQueueTimer? _updateWaitTimer;
    private bool _updateWaitChecking;

    /// <summary>What an update would stop, or null when that could not be read.</summary>
    private async Task<RunningWork?> ReadRunningWorkAsync(CancellationToken token)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(RunningWorkTimeout);
        try
        {
            return DesktopUpdateWait.ReadWork(
                await _launcherService.RunAsync(new[] { "running-work", "--json" }, deadline.Token));
        }
        catch (OperationCanceledException) when (!token.IsCancellationRequested) { return null; }
        catch (Exception error) when (error is IOException or InvalidOperationException or JsonException or Win32Exception)
        {
            return null;
        }
    }

    private async Task<ContentDialogResult> AskAboutRunningWorkAsync(DesktopUpdateRelease release, RunningWork? work)
    {
        await CloseUpdateDialogAsync();
        var stack = new StackPanel { Spacing = 12 };
        stack.Children.Add(new TextBlock { Text = DesktopUpdateWaitCopy.Intro(work), TextWrapping = TextWrapping.Wrap });
        foreach (var item in (work ?? RunningWork.None).Items.Take(DesktopUpdateWaitCopy.MaxListed))
            stack.Children.Add(RunningWorkRow(item));
        if (work is not null && DesktopUpdateWaitCopy.More(work) is { } more)
            stack.Children.Add(new TextBlock { Text = more, Opacity = 0.8 });
        stack.Children.Add(new TextBlock
        {
            Text = (release.PublisherSigned ? "" : "This preview is unsigned. ")
                + "GoatCitadel and its local runtime will stop, then the app will reopen.",
            TextWrapping = TextWrapping.Wrap,
        });
        var dialog = new ContentDialog
        {
            XamlRoot = Content.XamlRoot,
            Title = $"Update to GoatCitadel {release.Version}?",
            Content = stack,
            PrimaryButtonText = DesktopUpdateWaitCopy.WaitButton(work),
            SecondaryButtonText = "Update now",
            CloseButtonText = "Cancel",
            DefaultButton = ContentDialogButton.Primary,
        };
        // The default width cuts off "Update when they finish".
        dialog.Resources["ContentDialogMaxWidth"] = 640d;
        return await dialog.ShowAsync();
    }

    // Windows shows one dialog at a time, so another one has to wait for this one to close.
    private async Task CloseUpdateDialogAsync()
    {
        if (_updateDialog is null || _updateDialogClosed is null) return;
        _updateDialog.Hide();
        await _updateDialogClosed.Task;
    }

    private static Grid RunningWorkRow(RunningWorkItem item)
    {
        var row = new Grid { ColumnSpacing = 10 };
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var icon = new FontIcon
        {
            Glyph = item.Kind switch { "chat" => "\uE8BD", "schedule" => "\uE787", _ => "\uE9F5" },
            FontSize = 16,
        };
        AutomationProperties.SetAccessibilityView(icon, Microsoft.UI.Xaml.Automation.Peers.AccessibilityView.Raw);
        var title = new TextBlock { Text = item.Title, TextTrimming = TextTrimming.CharacterEllipsis, MaxLines = 1 };
        var detail = new TextBlock { Text = DesktopUpdateWaitCopy.Detail(item, DateTimeOffset.UtcNow), Opacity = 0.8 };
        Grid.SetColumn(title, 1);
        Grid.SetColumn(detail, 2);
        row.Children.Add(icon);
        row.Children.Add(title);
        row.Children.Add(detail);
        return row;
    }

    private void StartUpdateWait(DesktopUpdateRelease release, RunningWork? work)
    {
        _updateWait.Start(release, work);
        _updateWaitTimer ??= CreateUpdateWaitTimer();
        _updateWaitTimer.Start();
        ShowUpdateWait();
        ShowToast($"GoatCitadel {release.Version} will install when running work finishes.");
    }

    private void EndUpdateWait(string? notice = null)
    {
        _updateWaitTimer?.Stop();
        if (_updateWait.Status is null) return;
        _updateWait.Cancel();
        ShowUpdateWait();
        if (notice is not null) ShowToast(notice);
    }

    private DispatcherQueueTimer CreateUpdateWaitTimer()
    {
        var timer = DispatcherQueue.CreateTimer();
        timer.Interval = DesktopUpdateWait.CheckInterval;
        timer.Tick += (_, _) => _ = CheckUpdateWaitAsync();
        return timer;
    }

    private async Task CheckUpdateWaitAsync()
    {
        if (_updates is null || _updateWaitChecking || UpdateWaitIsHeld) return;
        _updateWaitChecking = true;
        try
        {
            var token = _updateCts?.Token ?? CancellationToken.None;
            var waitingFor = _updateWait.ReleaseTag;
            var generation = _updateWait.Generation;
            var readiness = _updateWait.Readiness(_updates.Status);
            if (readiness == "gone")
                EndUpdateWait("The downloaded update changed, so GoatCitadel is no longer waiting to install it.");
            if (readiness != "go") return;
            var work = await ReadRunningWorkAsync(token);
            // The operator may have cancelled, updated or opened a recovery dialog during the check.
            if (_updateWait.Generation != generation || UpdateWaitIsHeld
                || _updateWait.Readiness(_updates.Status) != "go") return;
            var install = _updateWait.Observe(work);
            ShowUpdateWait();
            if (install) await UpdateAndRestartAsync(waitingFor, confirmInNativeHost: false, token, installNow: true);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException
            or InvalidOperationException or OperationCanceledException or Win32Exception)
        {
            EndUpdateWait();
            ShowToast("Update action failed: " + error.Message);
        }
        finally { _updateWaitChecking = false; }
    }

    // Another update, a recovery, the restore question or the Previous versions list (a dialog without update text) is open.
    private bool UpdateWaitIsHeld => _installUpdatePending || _profileRecoveryOpen || _rollbackResumeOpen
        || (_updateDialog is not null && _updateDialogText is null);

    private void ShowUpdateWait()
    {
        if (_updates is null) return;
        PublishUpdateStatus();
        RenderUpdateDialog(_updates.Status);
    }
}
