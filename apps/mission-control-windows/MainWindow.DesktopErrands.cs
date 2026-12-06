using System.Diagnostics;
using System.Security.Cryptography;
using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.UI.Xaml.Controls;

namespace GoatCitadel.MissionControl.Windows;

public sealed partial class MainWindow
{
    private readonly CancellationTokenSource _desktopErrandStopping = new();
    private DesktopErrandHost? _desktopErrand;

    private void InitializeDesktopErrands()
    {
        if (!DesktopErrandWindows.IsNonElevatedInteractive()) return;
        var bridge = new DesktopErrandConsentBridge();
        _launcherService.DesktopErrandLaunchValue = bridge.LaunchValue;
        Closed += (_, _) => _desktopErrandStopping.Cancel();
        _ = Task.Run(async () =>
        {
            try { await bridge.ListenAsync(RequestDesktopConsentAsync, _desktopErrandStopping.Token); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or OperationCanceledException)
            {
                Trace.TraceWarning("Desktop consent listener stopped ({0}).", error.GetType().Name);
            }
        });
    }

    private async Task<byte[]> RequestDesktopConsentAsync(Process gateway, CancellationToken token)
    {
        var response = new TaskCompletionSource<byte[]>(TaskCreationOptions.RunContinuationsAsynchronously);
        if (!DispatcherQueue.TryEnqueue(async () =>
        {
            try { response.TrySetResult(await PickDesktopTargetAsync(gateway, token)); }
            catch (Exception error) when (error is InvalidOperationException or ArgumentException or
                System.ComponentModel.Win32Exception or System.Runtime.InteropServices.COMException)
            {
                response.TrySetResult("{}"u8.ToArray());
            }
        })) return "{}"u8.ToArray();
        return await response.Task;
    }

    private async Task<byte[]> PickDesktopTargetAsync(Process gateway, CancellationToken token)
    {
        byte[] denied = "{}"u8.ToArray();
        if (token.IsCancellationRequested || _desktopErrand is not null || _profileRecoveryChanging ||
            _lastRuntime?.IsReady != true || Content.XamlRoot is not { } root || !DesktopErrandWindows.IsNonElevatedInteractive())
            return denied;
        if (_lastRuntime.Packaged && _lastRuntime.Pids.Gateway.Pid != gateway.Id) return denied;

        var choices = DesktopErrandWindows.SelectableTargets().ToArray();
        if (choices.Length == 0)
        {
            ShowToast("Open the Windows app you want GoatCitadel to use, then try the errand again.");
            return denied;
        }
        var picker = new ComboBox { Header = "App and monitor", PlaceholderText = "Select an app window",
            ItemsSource = choices.Select(choice => choice.Label).ToArray(), MaxWidth = 420 };
        var panel = new StackPanel { Spacing = 12 };
        panel.Children.Add(new TextBlock
        {
            Text = "Choose which open app GoatCitadel can see and control for this errand. Risky actions still need approval.",
            TextWrapping = Microsoft.UI.Xaml.TextWrapping.Wrap,
        });
        panel.Children.Add(picker);
        var dialog = new ContentDialog
        {
            XamlRoot = root, Title = "Allow desktop control?", Content = panel, PrimaryButtonText = "Allow this errand",
            CloseButtonText = "Cancel", DefaultButton = ContentDialogButton.Close, IsPrimaryButtonEnabled = false,
        };
        picker.SelectionChanged += (_, _) => dialog.IsPrimaryButtonEnabled = picker.SelectedIndex >= 0;
        var dispatcher = DispatcherQueue;
        using var cancel = token.Register(() =>
        {
            // A WinRT method-group delegate cannot be marshaled from a cancellation thread.
            try { dispatcher.TryEnqueue(() => dialog.Hide()); }
            catch (Exception error) when (error is InvalidCastException or InvalidOperationException or
                System.Runtime.InteropServices.COMException)
            {
                Trace.TraceWarning("Could not dismiss the desktop picker ({0}).", error.GetType().Name);
            }
        });
        ShowAndFocus();
        if (await dialog.ShowAsync() != ContentDialogResult.Primary || token.IsCancellationRequested || picker.SelectedIndex < 0)
            return denied;
        var choice = choices[picker.SelectedIndex];
        if (!DesktopErrandWindows.IsStillSelectable(choice) || !SetForegroundWindow(choice.Window)) return denied;

        // Foreground ownership can update asynchronously after the picker closes.
        await Task.Delay(150);
        if (token.IsCancellationRequested || !DesktopErrandWindows.IsStillSelectable(choice)) return denied;
        var gatewaySession = gateway.SessionId;
        var session = Guid.NewGuid();
        var secret = RandomNumberGenerator.GetBytes(32);
        var receipt = DesktopErrandConsentBridge.Ticket(session, gatewaySession, secret);
        var host = new DesktopErrandHost();
        _desktopErrand = host;
        _ = RunDesktopErrandAsync(host, session, gateway, choice, secret);
        return receipt;
    }

    private async Task RunDesktopErrandAsync(DesktopErrandHost host, Guid session, Process gateway,
        DesktopErrandWindows.ConsentTarget target, byte[] secret)
    {
        try
        {
            using (host)
                await host.RunAsync(session, gateway, target, secret, _desktopErrandStopping.Token);
        }
        catch (Exception error) when (error is IOException or InvalidOperationException or ArgumentException or
            System.ComponentModel.Win32Exception or System.Runtime.InteropServices.COMException)
        {
            Trace.TraceWarning("Desktop errand ended ({0}).", error.GetType().Name);
        }
        finally { _desktopErrand = null; }
    }
}
