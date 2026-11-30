using System.Text.Json;
using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.UI.Dispatching;
using Microsoft.Web.WebView2.Core;

namespace GoatCitadel.MissionControl.Windows;

public sealed partial class MainWindow
{
    private readonly CancellationTokenSource _chromeShareStopping = new();
    private DispatcherQueueTimer? _chromeShareExpiry;
    private ChromeShareHost.Capture? _chromeShareCapture;
    private (Guid Id, Guid Context, string Destination)? _chromeShareClaim;
    private Guid? _chromeShareDestination;
    private Guid? _lastAttachedChromeShare;
    private string? _chromeShareInterruptedDestination;
    private TaskCompletionSource<bool>? _chromeErrandRead;

    private void InitializeChromeShare()
    {
        _chromeShareExpiry = DispatcherQueue.CreateTimer();
        _chromeShareExpiry.Interval = TimeSpan.FromMinutes(5);
        _chromeShareExpiry.IsRepeating = false;
        _chromeShareExpiry.Tick += (_, _) => ClearChromeShare();
        Closed += (_, _) =>
        {
            _chromeShareExpiry.Stop();
            _chromeShareStopping.Cancel();
        };
        _ = Task.Run(ListenForChromeSharesAsync);
    }

    private async Task ListenForChromeSharesAsync()
    {
        try
        {
            await ChromeShareHost.ListenAsync(
                ReceiveChromeShareAsync, WaitForChromeErrandReadAsync, FinishChromeErrandReadAsync, _chromeShareStopping.Token);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            System.Diagnostics.Trace.TraceWarning("Chrome share listener stopped ({0}).", error.GetType().Name);
        }
    }

    private async Task<string> ReceiveChromeShareAsync(ChromeShareHost.Capture capture, CancellationToken cancellationToken)
    {
        var receipt = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var cancellation = cancellationToken.Register(() => receipt.TrySetCanceled(cancellationToken));
        if (!DispatcherQueue.TryEnqueue(() =>
        {
            if (cancellationToken.IsCancellationRequested || _profileRecoveryChanging)
            {
                receipt.TrySetResult("unavailable");
                return;
            }
            if (_lastAttachedChromeShare == capture.Id)
            {
                receipt.TrySetResult(capture.IsErrandRead ? "unavailable" : "received");
                return;
            }
            if (_chromeShareCapture is { } current)
            {
                var duplicateShare = current.Id == capture.Id && !current.IsErrandRead && !capture.IsErrandRead;
                receipt.TrySetResult(duplicateShare ? "received" : "busy");
                return;
            }
            // Claim the receipt before staging. If the deadline already won, leave no capture behind.
            if (!receipt.TrySetResult("received")) return;
            _chromeShareCapture = capture;
            if (capture.IsErrandRead) _chromeErrandRead = new(TaskCreationOptions.RunContinuationsAsynchronously);
            _chromeShareExpiry?.Start();
            if (_chromeShareDestination is null) OpenRoutePath("/chat");
            else ShowAndFocus();
            SendChromeShareOffer();
        })) return "unavailable";
        return await receipt.Task;
    }

    private void ClearChromeShare()
    {
        _chromeShareExpiry?.Stop();
        _chromeShareCapture = null;
        _chromeShareClaim = null;
        _chromeShareInterruptedDestination = null;
        _chromeErrandRead?.TrySetResult(false);
        _chromeErrandRead = null;
        SendChromeShareOffer();
    }

    private async Task<bool> WaitForChromeErrandReadAsync(ChromeShareHost.Capture capture, CancellationToken cancellationToken)
    {
        var pending = new TaskCompletionSource<Task<bool>>(TaskCreationOptions.RunContinuationsAsynchronously);
        if (!DispatcherQueue.TryEnqueue(() => pending.TrySetResult(
            _chromeShareCapture?.Id == capture.Id && _chromeErrandRead is { } read ? read.Task : Task.FromResult(false))))
            return false;
        return await (await pending.Task.WaitAsync(cancellationToken)).WaitAsync(cancellationToken);
    }

    private Task FinishChromeErrandReadAsync(ChromeShareHost.Capture capture, string? attachment)
    {
        DispatcherQueue.TryEnqueue(() =>
        {
            if (_chromeShareCapture?.Id != capture.Id) return;
            if (_chromeShareClaim is { } claim && _chromeShareDestination == claim.Context
                && MissionWebView.CoreWebView2 is { } sender && _lastRuntime is { IsReady: true } runtime
                && !_profileRecoveryChanging && StartupDraftHandoff.IsExpectedOrigin(sender.Source, sender.Source, runtime.UiUrl))
            {
                PostChromeShare(sender, claim.Context, "attach", capture.Id, attachment, purpose: capture.Purpose);
                // The read is consumed, even if staging its result fails.
                _chromeErrandRead = null;
                return;
            }
            ClearChromeShare();
        });
        return Task.CompletedTask;
    }

    private void InvalidateChromeShareDocument()
    {
        _chromeShareDestination = null;
        if (_chromeShareClaim is not { } claim) return;
        if (_chromeShareCapture?.IsErrandRead == true)
        {
            ClearChromeShare();
            return;
        }
        _chromeShareClaim = null;
        // A Gateway request may already have committed. A replacement document must not replay it.
        _chromeShareInterruptedDestination = claim.Destination;
    }

    private bool TryHandleChromeShare(CoreWebView2 sender, string source, JsonElement message)
    {
        if (message.ValueKind != JsonValueKind.Object || !message.TryGetProperty("type", out var type)
            || type.ValueKind != JsonValueKind.String || type.GetString() != ChromeShareHost.MessageType)
            return false;
        var runtime = _lastRuntime;
        if (_profileRecoveryChanging || runtime?.IsReady != true
            || !StartupDraftHandoff.IsExpectedOrigin(source, sender.Source, runtime.UiUrl)
            || !message.TryGetProperty("version", out var version) || version.ValueKind != JsonValueKind.Number
            || !version.TryGetInt32(out var number) || number != 1
            || !StartupDraftHandoff.TryId(message, "context", out var context)
            || !message.TryGetProperty("action", out var action) || action.ValueKind != JsonValueKind.String)
            return true;

        switch (action.GetString())
        {
            case "ready":
                _chromeShareDestination = context;
                SendChromeShareOffer();
                break;
            case "unavailable" when _chromeShareDestination == context:
                _chromeShareDestination = null;
                if (_chromeShareCapture?.IsErrandRead == true && _chromeShareClaim is not null) ClearChromeShare();
                break;
            case "attach" when _chromeShareDestination == context && _chromeShareClaim is null
                && _chromeShareInterruptedDestination is null
                && _chromeShareCapture is { } capture && MatchesCapture(message, capture.Id)
                && message.TryGetProperty("destination", out var label) && label.ValueKind == JsonValueKind.String
                && label.GetString() is { Length: > 0 and <= 240 } destination:
                _chromeShareClaim = (capture.Id, context, destination);
                if (capture.IsErrandRead) _chromeErrandRead?.TrySetResult(true);
                else PostChromeShare(sender, context, "attach", capture.Id, capture.Attachment);
                break;
            case "cancel" when _chromeShareDestination == context && _chromeShareClaim is null
                && _chromeShareCapture is { } capture && MatchesCapture(message, capture.Id):
                ClearChromeShare();
                break;
            case "finish" when _chromeShareClaim is { } claim && claim.Context == context
                && MatchesCapture(message, claim.Id):
                _chromeShareClaim = null;
                if (_chromeShareCapture?.IsErrandRead == true
                    || (message.TryGetProperty("attached", out var attached) && attached.ValueKind == JsonValueKind.True))
                {
                    _lastAttachedChromeShare = claim.Id;
                    ClearChromeShare();
                }
                else SendChromeShareOffer();
                break;
        }
        return true;
    }

    private static bool MatchesCapture(JsonElement message, Guid capture) =>
        StartupDraftHandoff.TryId(message, "id", out var id) && id == capture;

    private void SendChromeShareOffer()
    {
        var runtime = _lastRuntime;
        if (_chromeShareDestination is not { } context || _profileRecoveryChanging || runtime?.IsReady != true
            || MissionWebView.CoreWebView2 is not { } core
            || !StartupDraftHandoff.IsExpectedOrigin(core.Source, core.Source, runtime.UiUrl)) return;
        PostChromeShare(core, context, "offer", _chromeShareClaim is null ? _chromeShareCapture?.Id : null,
            interruptedDestination: _chromeShareInterruptedDestination, purpose: _chromeShareCapture?.Purpose);
    }

    private static void PostChromeShare(CoreWebView2 core, Guid context, string action, Guid? id,
        string? attachment = null, string? interruptedDestination = null, string? purpose = null)
    {
        core.PostWebMessageAsJson(JsonSerializer.Serialize(new
        {
            type = ChromeShareHost.MessageType, version = 1, context, action, id, attachment, interruptedDestination, purpose,
        }));
    }
}
