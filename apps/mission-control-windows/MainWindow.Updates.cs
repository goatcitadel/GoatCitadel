using System.Diagnostics;
using System.Text.Json;
using GoatCitadel.MissionControl.Windows.Models;
using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace GoatCitadel.MissionControl.Windows;

public sealed partial class MainWindow
{
    private DesktopUpdateService? _updates;
    private DispatcherQueueTimer? _updateTimer;
    private CancellationTokenSource? _updateCts;
    private TextBlock? _updateDialogText;
    private TaskCompletionSource? _updateDialogClosed;
    private ContentDialog? _updateDialog;
    private DesktopUpdateStatus? _renderedUpdateStatus;
    private bool _installUpdatePending;
    private bool _rollbackRefreshPending;
    private IReadOnlyList<DesktopRollbackOption>? _rollbackOptions;
    private bool _rollbackCanResume;
    private bool _rollbackResumeOpen;

    private void InitializeUpdates()
    {
        try
        {
            var install = _launcherService.ResolveLauncher();
            if (!File.Exists(Path.Join(install.InstallRoot, "app", "release-manifest.json"))) return;
            _updates = new DesktopUpdateService(install.InstallRoot);
            var installedVersion = _updates.Status.InstalledVersion;
            if (_appWindow is not null && !string.IsNullOrWhiteSpace(installedVersion)
                && installedVersion is not ("unknown" or "source checkout"))
            {
                _appWindow.Title = $"GoatCitadel Mission Control · {installedVersion}";
            }
            _updateCts = new();
            _updates.Changed += status => DispatcherQueue.TryEnqueue(() =>
            {
                PublishUpdateStatus();
                RenderUpdateDialog(status);
            });
            _updates.Notification += release => DispatcherQueue.TryEnqueue(() =>
                _notificationService.ShowUpdateAvailable(release.Version));
            _updateTimer = DispatcherQueue.CreateTimer();
            // The service owns the 30-minute network deadline and rate-limit backoff.
            // Wake more often so a manual check cannot make a fixed timer skip the
            // next deadline and postpone discovery for nearly another 30 minutes.
            _updateTimer.Interval = TimeSpan.FromMinutes(1);
            _updateTimer.Tick += (_, _) => _ = _updates.CheckAsync(cancellationToken: _updateCts.Token);
            _updateTimer.Start();
            _ = _updates.CheckAsync(cancellationToken: _updateCts.Token);
            if (DesktopUpdateHandoff.TakeResult(install.InstallRoot) is { } result)
                ShowToast(result);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or InvalidOperationException)
        {
            ShowToast("Updates are unavailable: " + error.Message);
        }
    }

    private bool TryHandleUpdateMessage(string source, string json)
    {
        if (_updates is null) return false;
        var request = DesktopUpdatePolicy.ReadRequest(source, _lastRuntime?.UiUrl, json);
        if (request is null) return false;
        _ = HandleUpdateActionAsync(request.Action, request.Channel, request.ReleaseTag, request.RequestId, request.Rollback);
        return true;
    }

    private async Task HandleUpdateActionAsync(string action, string? channel = null, string? tag = null, string? requestId = null, DesktopRollbackRequest? rollback = null, bool installNow = false)
    {
        if (_updates is null) return;
        string? actionError = null;
        try
        {
            var token = _updateCts?.Token ?? CancellationToken.None;
            switch (action)
            {
                case "status": await RefreshRollbackOptionsAsync(token); break;
                case "check": await RefreshRollbackOptionsAsync(token); await _updates.CheckAsync(true, token); break;
                case "channel": await _updates.SetChannelAsync(channel ?? "", token); break;
                case "snooze": await _updates.SnoozeAsync(token); break;
                case "download": await _updates.DownloadAsync(tag ?? "", token); break;
                case "install": await UpdateAndRestartAsync(tag, requestId is not null, token, installNow); break;
                case "cancel-wait": EndUpdateWait(); break;
                case "rollback" when rollback is not null: await RollbackAndRestartAsync(rollback, token); break;
                case "reveal":
                    var file = await _updates.GetVerifiedDownloadAsync(token);
                    var explorer = new ProcessStartInfo(Path.Join(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe"))
                    { UseShellExecute = false };
                    explorer.ArgumentList.Add("/select,");
                    explorer.ArgumentList.Add(file);
                    Process.Start(explorer);
                    break;
                case "notes":
                    var release = _updates.Status.AvailableRelease;
                    if (release is not null)
                        Process.Start(new ProcessStartInfo("https://github.com/" + DesktopUpdatePolicy.Repository
                            + "/releases/tag/" + Uri.EscapeDataString(release.Tag)) { UseShellExecute = true });
                    break;
                default: return;
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException
            or InvalidOperationException or OperationCanceledException or System.ComponentModel.Win32Exception)
        {
            actionError = error.Message;
            ShowToast("Update action failed: " + error.Message);
        }
        finally { PublishUpdateStatus(requestId, actionError); }
    }

    private async Task UpdateAndRestartAsync(string? tag, bool confirmInNativeHost, CancellationToken token, bool installNow = false)
    {
        if (_installUpdatePending || _profileRecoveryOpen || (confirmInNativeHost && _updateDialog is not null))
            throw new InvalidOperationException("Close the other desktop dialog and try again.");
        var release = _updates!.Status.AvailableRelease;
        if (release is null || release.Tag != tag || _updates.Status.Phase != "downloaded")
            throw new InvalidOperationException("The offered update changed. Check for updates and try again.");

        _installUpdatePending = true;
        RenderUpdateDialog(_updates.Status);
        try
        {
            var work = installNow ? RunningWork.None : await ReadRunningWorkAsync(token);
            if (work is null || work.Total > 0)
            {
                var choice = await AskAboutRunningWorkAsync(release, work);
                if (choice == ContentDialogResult.Primary) StartUpdateWait(release, work);
                if (choice != ContentDialogResult.Secondary) return;
            }
            else if (confirmInNativeHost)
            {
                var confirmation = new ContentDialog
                {
                    XamlRoot = Content.XamlRoot,
                    Title = $"Update to GoatCitadel {release.Version}?",
                    Content = (release.PublisherSigned ? "" : "This preview is unsigned. ")
                        + "Save your work first. GoatCitadel and its local runtime will stop, then the app will reopen.",
                    PrimaryButtonText = "Update and restart",
                    CloseButtonText = "Cancel",
                    DefaultButton = ContentDialogButton.Close,
                };
                if (await confirmation.ShowAsync() != ContentDialogResult.Primary) return;
            }
            EndUpdateWait();

            var root = DesktopUpdateHandoff.ValidateInstalledHost(
                _launcherService.ResolveLauncher().InstallRoot, Environment.ProcessPath);
            await _updates.GetVerifiedDownloadAsync(token);
            var restartRuntimeOnHandoffFailure = _lastRuntime?.IsReady == true;
            if (!await StopRuntimeAsync())
                throw new InvalidOperationException("The local runtime could not stop. The update was not started.");
            try
            {
                await _updates.LaunchVerifiedDownloadAsync(release,
                    (file, evidence) => DesktopUpdateHandoff.Begin(root, file, release, evidence), token);
                if (!DispatcherQueue.TryEnqueue(Quit))
                    throw new InvalidOperationException("GoatCitadel could not schedule its update shutdown.");
            }
            catch
            {
                if (restartRuntimeOnHandoffFailure) await LaunchRuntimeAsync();
                throw;
            }
        }
        finally
        {
            _installUpdatePending = false;
            RenderUpdateDialog(_updates.Status);
        }
    }

    private void PublishUpdateStatus(string? requestId = null, string? error = null)
    {
        if (_updates is null || !_webViewReady
            || !DesktopUpdatePolicy.IsExpectedOrigin(MissionWebView.Source?.ToString(), _lastRuntime?.UiUrl)) return;
        MissionWebView.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new
        {
            type = "goatcitadel.updates.status", requestId, error,
            status = _updates.Status with { RollbackOptions = _rollbackOptions, Waiting = _updateWait.Status },
        }, DesktopUpdatePolicy.Json));
    }

    private async Task RefreshRollbackOptionsAsync(CancellationToken token)
    {
        if (_rollbackRefreshPending) return;
        _rollbackRefreshPending = true;
        try
        {
            var result = await _launcherService.RunAsync(new[] { "desktop-rollback", "list" }, token);
            _rollbackOptions = JsonSerializer.Deserialize<List<DesktopRollbackOption>>(result, DesktopUpdatePolicy.Json);
            using var journal = JsonDocument.Parse(await _launcherService.RunAsync(new[] { "desktop-rollback", "journal" }, token));
            _rollbackCanResume = journal.RootElement.GetProperty("canResume").GetBoolean();
        }
        catch (Exception error) when (error is IOException or JsonException or InvalidOperationException or OperationCanceledException)
        {
            // Fresh profiles and builds predating retention may not have a backup inventory.
            _rollbackOptions = Array.Empty<DesktopRollbackOption>();
            _rollbackCanResume = false;
        }
        finally { _rollbackRefreshPending = false; }
    }

    internal async Task ShowRollbackAsync()
    {
        ShowAndFocus();
        if (_updates is null || _installUpdatePending || _profileRecoveryOpen || _updateDialog is not null) return;
        var token = _updateCts?.Token ?? CancellationToken.None;
        await RefreshRollbackOptionsAsync(token);
        var stack = new StackPanel { Spacing = 10 };
        var dialog = new ContentDialog { XamlRoot = Content.XamlRoot, Title = "Previous versions", Content = stack, CloseButtonText = "Close" };
        DesktopRollbackRequest? selected = null;
        var resume = false;
        if (_rollbackCanResume)
        {
            var button = new Button { Content = "Resume offline restore" };
            button.Click += (_, _) => { resume = true; dialog.Hide(); };
            stack.Children.Add(button);
        }
        foreach (var entry in _rollbackOptions ?? Array.Empty<DesktopRollbackOption>())
        {
            var label = $"{entry.Version} · Installed {entry.InstalledAt.ToLocalTime():g}";
            if (entry is { State: "ready", Request: { } request })
            {
                var button = new Button { Content = $"Review rollback to {label}" };
                button.Click += (_, _) => { selected = request; dialog.Hide(); };
                stack.Children.Add(button);
            }
            else
            {
                stack.Children.Add(new TextBlock { Text = label + "\n" + entry.Reason, TextWrapping = TextWrapping.Wrap });
            }
        }
        if (stack.Children.Count == 0) stack.Children.Add(new TextBlock { Text = "No previous versions are available.", TextWrapping = TextWrapping.Wrap });
        _updateDialog = dialog;
        try { await dialog.ShowAsync(); }
        finally { _updateDialog = null; }
        if (selected is not null) await HandleUpdateActionAsync("rollback", rollback: selected);
        if (resume)
        {
            var confirm = new ContentDialog
            {
                XamlRoot = Content.XamlRoot, Title = "Resume rollback restore?",
                Content = "Restore the backup already selected for this rollback. GoatCitadel stays offline until it finishes.",
                PrimaryButtonText = "Resume restore", CloseButtonText = "Cancel", DefaultButton = ContentDialogButton.Close,
            };
            _rollbackResumeOpen = true;
            try
            {
                if (await confirm.ShowAsync() != ContentDialogResult.Primary) return;
                EndUpdateWait();
                await _launcherService.RunAsync(new[] { "desktop-rollback", "restore" }, token);
                await LaunchRuntimeAsync();
            }
            catch (Exception error) when (error is IOException or InvalidOperationException or OperationCanceledException)
            { ShowToast("Rollback restore stopped: " + error.Message); }
            finally { _rollbackResumeOpen = false; }
        }
    }

    private async Task RollbackAndRestartAsync(DesktopRollbackRequest request, CancellationToken token)
    {
        if (_installUpdatePending || _profileRecoveryOpen || _updateDialog is not null)
            throw new InvalidOperationException("Close the other desktop dialog and try again.");
        var choice = (_rollbackOptions ?? Array.Empty<DesktopRollbackOption>()).FirstOrDefault(entry =>
            entry.State == "ready" && entry.Request == request);
        if (choice is null) throw new InvalidOperationException("The reviewed rollback changed. Open Previous versions again.");
        _installUpdatePending = true;
        try
        {
            var confirm = new ContentDialog
            {
                XamlRoot = Content.XamlRoot,
                Title = $"Roll back to {choice.Version}?",
                Content = $"Changes since {choice.RestorePointAt?.ToLocalTime():g} will leave the running copy. "
                    + $"The installer must first create and verify {choice.RecoveryBackupName}. "
                    + "To recover those changes, upgrade again to the version that created it. Then restore the recovery backup in a separate offline step. "
                    + "The backup includes settings under config/. Save runtime-root/.env and other files separately. You may need to reconnect accounts.",
                PrimaryButtonText = "Back up and roll back",
                CloseButtonText = "Cancel",
                DefaultButton = ContentDialogButton.Close,
            };
            if (await confirm.ShowAsync() != ContentDialogResult.Primary) return;
            EndUpdateWait();
            var root = DesktopUpdateHandoff.ValidateInstalledHost(_launcherService.ResolveLauncher().InstallRoot, Environment.ProcessPath);
            var result = await _launcherService.RunAsync(new[]
                { "desktop-rollback", "prepare", request.TargetBuild, request.InstallerSha256, request.BackupName }, token);
            var prepared = JsonSerializer.Deserialize<PreparedDesktopRollback>(result, DesktopUpdatePolicy.Json)
                ?? throw new InvalidOperationException("Could not verify the prepared rollback.");
            var expectedInstaller = Path.Join(root, "runtime", "updates", "installed", request.TargetBuild, "installer.exe");
            if (!string.Equals(expectedInstaller, prepared.Installer, StringComparison.OrdinalIgnoreCase)
                || prepared.RecoveryBackupName != choice.RecoveryBackupName || string.IsNullOrWhiteSpace(prepared.Handoff))
                throw new InvalidOperationException("The prepared recovery backup or installer changed.");
            DesktopUpdateStore.AssertRegularPath(expectedInstaller);
            var sidecars = Path.Join(Path.GetDirectoryName(expectedInstaller), "release-evidence");
            var certificate = Path.Join(sidecars, DesktopUpdateEvidence.CertificateName);
            var proof = Path.Join(sidecars, DesktopUpdateEvidence.ProofName);
            DesktopUpdateEvidence? evidence = null;
            if (File.Exists(certificate) || File.Exists(proof))
            {
                DesktopUpdateStore.AssertRegularPath(certificate);
                DesktopUpdateStore.AssertRegularPath(proof);
                if (new FileInfo(certificate).Length > DesktopUpdateEvidence.MaxFileBytes
                    || new FileInfo(proof).Length > DesktopUpdateEvidence.MaxFileBytes)
                    throw new IOException("Retained release evidence is too large.");
                evidence = new(await File.ReadAllTextAsync(certificate, token), await File.ReadAllTextAsync(proof, token));
            }
            var release = new DesktopUpdateRelease(choice.Version, request.TargetBuild[^40..], 0, "", "", choice.InstalledAt, "",
                new DesktopUpdateAsset("installer.exe", "", new FileInfo(expectedInstaller).Length, request.InstallerSha256),
                evidence is not null);
            if (!await StopRuntimeAsync())
                throw new InvalidOperationException("The runtime could not stop. No installer was started.");
            DesktopUpdateHandoff.Begin(root, expectedInstaller, release, evidence, prepared.Handoff);
            if (!DispatcherQueue.TryEnqueue(Quit))
                throw new InvalidOperationException("GoatCitadel could not schedule its rollback shutdown.");
        }
        finally { _installUpdatePending = false; }
    }

    private async Task ShowUpdatesAsync()
    {
        ShowAndFocus();
        if (_updates is null) { ShowToast("Update checks are available in an installed Windows app."); return; }
        if (_updateDialog is not null || _profileRecoveryOpen || _installUpdatePending) return;
        var channel = new ComboBox { Header = "Update channel", ItemsSource = new[] { "stable", "preview" },
            SelectedItem = _updates.Status.Channel, HorizontalAlignment = HorizontalAlignment.Stretch };
        channel.SelectionChanged += (_, _) => _ = HandleUpdateActionAsync("channel", channel.SelectedItem as string);
        _updateDialogText = new TextBlock { TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true };
        var check = new Button { Content = "Check for updates" };
        check.Click += (_, _) => _ = HandleUpdateActionAsync("check");
        var notes = new Button { Content = "View release notes" };
        notes.Click += (_, _) => _ = HandleUpdateActionAsync("notes");
        var later = new Button { Content = "Remind me tomorrow" };
        later.Click += (_, _) => _ = HandleUpdateActionAsync("snooze");
        var stack = new StackPanel { Spacing = 12 };
        stack.Children.Add(channel);
        stack.Children.Add(_updateDialogText);
        stack.Children.Add(check);
        stack.Children.Add(notes);
        stack.Children.Add(later);
        var openRollback = false;
        var previousVersions = new Button { Content = "Previous versions" };
        previousVersions.Click += (_, _) => { openRollback = true; _updateDialog?.Hide(); };
        stack.Children.Add(previousVersions);
        _updateDialog = new ContentDialog
        {
            XamlRoot = Content.XamlRoot, Title = "GoatCitadel updates",
            Content = stack, PrimaryButtonText = "Download", SecondaryButtonText = "Show installer",
            CloseButtonText = "Close",
        };
        _updateDialog.PrimaryButtonClick += (sender, args) =>
        {
            args.Cancel = true;
            var status = _renderedUpdateStatus;
            if (status is null) return;
            if (_updateWait.ReleaseTag is { } waitingFor)
            {
                _ = HandleUpdateActionAsync("install", tag: waitingFor, installNow: true);
                return;
            }
            _ = HandleUpdateActionAsync(status.Phase == "downloaded" ? "install" : "download",
                tag: status.AvailableRelease?.Tag);
        };
        _updateDialog.SecondaryButtonClick += (sender, args) => { args.Cancel = true; _ = HandleUpdateActionAsync(_updateWait.Status is null ? "reveal" : "cancel-wait"); };
        RenderUpdateDialog(_updates.Status);
        _ = HandleUpdateActionAsync("check");
        _updateDialogClosed = new(TaskCreationOptions.RunContinuationsAsynchronously);
        try { await _updateDialog.ShowAsync(); }
        finally
        {
            _updateDialog = null;
            _updateDialogText = null;
            _renderedUpdateStatus = null;
            _updateDialogClosed.TrySetResult();
        }
        if (openRollback) await ShowRollbackAsync();
    }

    private void RenderUpdateDialog(DesktopUpdateStatus status)
    {
        if (_updateDialog is null || _updateDialogText is null) return;
        _renderedUpdateStatus = status;
        var offered = status.AvailableRelease;
        _updateDialogText.Text = $"Installed: {status.InstalledVersion}\n"
            + (offered is null ? "" : $"Available: {offered.Version}\n")
            + status.Message
            + (offered is { PublisherSigned: false } ? "\nThis preview is unsigned." : "")
            + (status.Phase == "downloading" ? $"\n{status.DownloadedBytes / 1048576} MB downloaded" : "");
        _updateDialog.PrimaryButtonText = status.Phase == "downloaded" ? "Update and restart" : "Download";
        _updateDialog.IsPrimaryButtonEnabled = !_installUpdatePending && offered is not null
            && status.Phase is not ("checking" or "downloading");
        _updateDialog.IsSecondaryButtonEnabled = status.DownloadedPath is not null && status.Phase != "downloading";
        _updateDialog.SecondaryButtonText = "Show installer";
        if (_updateWait.Status is not { } wait) return;
        _updateDialogText.Text += "\n\n" + DesktopUpdateWaitCopy.Waiting(wait);
        _updateDialog.PrimaryButtonText = "Update now";
        _updateDialog.SecondaryButtonText = "Don't update yet";
        _updateDialog.IsSecondaryButtonEnabled = true;
    }

    private void StopUpdates()
    {
        _updateTimer?.Stop();
        _updateWaitTimer?.Stop();
        _updateCts?.Cancel();
        _updates?.Dispose();
    }

    private void CheckUpdatesButton_Click(object sender, RoutedEventArgs e) => _ = ShowUpdatesAsync();
}
