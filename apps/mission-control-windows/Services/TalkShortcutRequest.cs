using System.Text.Json;

namespace GoatCitadel.MissionControl.Windows.Services;

internal enum TalkShortcutStep
{
    /// <summary>Press Chat's Talk button now.</summary>
    Toggle,
    /// <summary>Chat is loaded but out of sight, where Talk may still be running: stop it, never start it.</summary>
    Stop,
    /// <summary>Chat isn't ready; the press is kept until it is.</summary>
    Wait,
    /// <summary>This press took back the one that was waiting.</summary>
    Cancelled,
}

/// <summary>
/// Holds one press of the Talk shortcut until Chat can take it. A press that waited too long or was cancelled is
/// dropped: the microphone must never open when the operator no longer expects it.
/// </summary>
internal sealed class TalkShortcutRequest
{
    public const string MessageType = "goatcitadel.host.talk";

    /// <summary>Time to open the tray menu and pick an item.</summary>
    private static readonly TimeSpan TrayPick = TimeSpan.FromSeconds(5);

    private bool _chatReady;
    private DateTimeOffset? _waitsUntil;
    /// <summary>
    /// Opening the tray menu takes the window's focus, which drops a waiting press. Until this time, picking the tray
    /// item means taking that press back, not making a new one.
    /// </summary>
    private DateTimeOffset? _trayTakesBackUntil;

    public TalkShortcutStep Press(DateTimeOffset now, bool chatVisible, TimeSpan wait, bool fromTray = false)
    {
        var takesBack = fromTray && _trayTakesBackUntil >= now;
        _trayTakesBackUntil = null;
        if (takesBack) return TalkShortcutStep.Cancelled;
        if (_chatReady) return chatVisible ? TalkShortcutStep.Toggle : TalkShortcutStep.Stop;
        var waiting = _waitsUntil >= now;
        _waitsUntil = waiting ? null : now + wait;
        return waiting ? TalkShortcutStep.Cancelled : TalkShortcutStep.Wait;
    }

    /// <summary>Returns what is left of a waiting press's time when it should go to Chat now; null when none waits.</summary>
    public TimeSpan? ChatReady(DateTimeOffset now)
    {
        _chatReady = true;
        var left = _waitsUntil - now;
        _waitsUntil = null;
        return left >= TimeSpan.Zero ? left : null;
    }

    public void ChatGone() => _chatReady = false;

    /// <summary>Returns true when a press was waiting.</summary>
    public bool Cancel()
    {
        var waiting = _waitsUntil is not null;
        _waitsUntil = null;
        return waiting;
    }

    /// <summary>Drops a waiting press because the operator moved away.</summary>
    public void Drop(DateTimeOffset now)
    {
        if (Cancel()) Dropped(now);
    }

    /// <summary>A waiting press was dropped, here or in Chat.</summary>
    public void Dropped(DateTimeOffset now) => _trayTakesBackUntil = now + TrayPick;

    /// <summary>True when the page is already Chat, so opening it again would only reload it.</summary>
    public static bool IsChatPage(string? page, string? uiUrl) =>
        StartupDraftHandoff.IsExpectedOrigin(page, page, uiUrl)
        && Uri.TryCreate(page, UriKind.Absolute, out var uri) && uri.AbsolutePath.TrimEnd('/') == "/chat";

    /// <summary>Reads Chat's "ready", "gone" or "dropped"; null for anything else.</summary>
    public static string? ReadAction(JsonElement message) =>
        message.ValueKind == JsonValueKind.Object
        && message.TryGetProperty("type", out var type) && type.ValueKind == JsonValueKind.String
        && type.GetString() == MessageType
        && message.TryGetProperty("version", out var version) && version.ValueKind == JsonValueKind.Number
        && version.TryGetInt32(out var number) && number == 1
        && message.TryGetProperty("action", out var action) && action.ValueKind == JsonValueKind.String
        && action.GetString() is "ready" or "gone" or "dropped"
            ? action.GetString()
            : null;
}
