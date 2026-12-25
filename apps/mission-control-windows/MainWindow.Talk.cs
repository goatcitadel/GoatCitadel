using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text.Json;
using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.Web.WebView2.Core;

namespace GoatCitadel.MissionControl.Windows;

/// <summary>
/// The Talk shortcut. It presses Chat's own Talk button, so it can do nothing the button could not. It is a key and a
/// tray item, never a <c>goatcitadel://</c> link: any website could open one of those and turn the microphone on.
/// </summary>
public sealed partial class MainWindow
{
    /// <summary>Long enough for a cold start.</summary>
    private static readonly TimeSpan TalkStartupWait = TimeSpan.FromSeconds(60);
    private static readonly TimeSpan TalkChatWait = TimeSpan.FromSeconds(10);

    private readonly TalkShortcutRequest _talkRequest = new();
    private DispatcherQueueTimer? _talkWaitTimer;
    private TalkShortcutKey? _talkShortcutKey;
    /// <summary>The registered keys, shown in the tray menu; null when there are none.</summary>
    private string? _talkShortcutKeys;

    /// <summary>Talk may start only where its strip and Stop button can be seen.</summary>
    private bool IsChatVisible => _lastRuntime?.IsReady == true && MissionWebView.Visibility == Visibility.Visible;

    private void InitializeTalkShortcut()
    {
        // Someone who has moved to another window no longer expects the microphone to open.
        Activated += (_, args) =>
        {
            if (args.WindowActivationState == WindowActivationState.Deactivated) CancelWaitingTalk();
        };
        var (settings, problem) = LoadTalkShortcutSettings();
        if (problem is not null) ShowToast(problem);
        if (!settings.Enabled) return;
        try
        {
            _talkShortcutKey = new TalkShortcutKey(settings, () => DispatcherQueue.TryEnqueue(ToggleTalk));
            _talkShortcutKeys = settings.Keys;
        }
        catch (Win32Exception)
        {
            ShowToast($"Another program already uses {settings.Keys}, so it won't start Talk. The tray menu still can.");
        }
    }

    private (TalkShortcutSettings Settings, string? Problem) LoadTalkShortcutSettings()
    {
        try
        {
            return TalkShortcutSettings.Load(_launcherService.ResolveLauncher().InstallRoot);
        }
        catch (Exception error) when (error is InvalidOperationException or IOException or UnauthorizedAccessException)
        {
            return (TalkShortcutSettings.Defaults, null);
        }
    }

    private void ToggleTalk() => PressTalk(fromTray: false);

    private void ToggleTalkFromTray() => PressTalk(fromTray: true);

    private void PressTalk(bool fromTray)
    {
        if (_profileRecoveryChanging || _cleanedUp) return;
        var wait = IsChatVisible ? TalkChatWait : TalkStartupWait;
        var step = _talkRequest.Press(DateTimeOffset.UtcNow, IsChatVisible, wait, fromTray);
        // The window comes forward first, so Talk never starts out of sight.
        ShowAndFocus();
        switch (step)
        {
            case TalkShortcutStep.Toggle:
                PostTalk("toggle");
                break;
            case TalkShortcutStep.Stop:
                PostTalk("stop");
                ShowToast("Talk can't start until Chat is back.");
                break;
            case TalkShortcutStep.Cancelled:
                CancelWaitingTalk();
                ShowToast("Talk won't start.");
                break;
            case TalkShortcutStep.Wait:
                if (!IsChatVisible || !TalkShortcutRequest.IsChatPage(MissionWebView.CoreWebView2?.Source, _lastRuntime?.UiUrl))
                    OpenRoutePath("/chat", withdrawable: true);
                StartTalkWait(wait);
                ShowToast("Talk will start when Chat is ready. Do the same again to cancel.");
                break;
        }
    }

    private void StartTalkWait(TimeSpan wait)
    {
        _talkWaitTimer?.Stop();
        _talkWaitTimer = DispatcherQueue.CreateTimer();
        _talkWaitTimer.Interval = wait;
        _talkWaitTimer.IsRepeating = false;
        _talkWaitTimer.Tick += (_, _) =>
        {
            if (_talkRequest.Cancel()) ShowToast("Talk didn't start because Chat wasn't ready. Open a conversation, then try again.");
        };
        _talkWaitTimer.Start();
    }

    /// <summary>
    /// Drops a press that is waiting here, or waiting or still connecting in Chat, and the page it asked for: opening
    /// that later would bring the window forward over whatever the operator moved to. Talk that is on keeps going.
    /// </summary>
    private void CancelWaitingTalk()
    {
        _talkWaitTimer?.Stop();
        _deferredRoutes.Withdraw();
        _talkRequest.Drop(DateTimeOffset.UtcNow);
        if (_cleanedUp) return;
        try
        {
            PostTalk("cancel");
        }
        catch (Exception error) when (error is COMException or InvalidOperationException)
        {
            // The page has crashed or closed, so no press is waiting in it. Switching windows must not fail over that.
        }
    }

    private bool TryHandleTalk(CoreWebView2 sender, string source, JsonElement message)
    {
        if (TalkShortcutRequest.ReadAction(message) is not { } action) return false;
        if (!StartupDraftHandoff.IsExpectedOrigin(source, sender.Source, _lastRuntime?.UiUrl)) return true;
        if (action == "gone") _talkRequest.ChatGone();
        else if (action == "dropped") _talkRequest.Dropped(DateTimeOffset.UtcNow);
        else if (_talkRequest.ChatReady(DateTimeOffset.UtcNow) is { } left && IsChatVisible) PostTalk("toggle", left);
        return true;
    }

    /// <param name="action">What Chat should do.</param>
    /// <param name="left">What is left of the time a press may wait. Chat waits no longer than this.</param>
    private void PostTalk(string action, TimeSpan? left = null)
    {
        if (_profileRecoveryChanging || MissionWebView.CoreWebView2 is not { } core
            || !StartupDraftHandoff.IsExpectedOrigin(core.Source, core.Source, _lastRuntime?.UiUrl)) return;
        TryAction(() => core.PostWebMessageAsJson(JsonSerializer.Serialize(new
        {
            type = TalkShortcutRequest.MessageType,
            version = 1,
            action,
            waitMs = left?.TotalMilliseconds,
        })));
    }
}
