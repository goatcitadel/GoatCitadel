namespace GoatCitadel.MissionControl.Windows.Services;

/// <summary>
/// The system notifications Mission Control's page asks for. The host shows them as Windows notifications, so a click can
/// bring a minimized window back, which the page can't do itself.
/// </summary>
public sealed class PageNotifications
{
    private const int MaxRemembered = 50;
    private const string ArgumentPrefix = "page=";
    private readonly Queue<(string Argument, Action Clicked)> _shown = new();

    /// <summary>
    /// Only what the host doesn't already announce from its own event stream: approvals and other attention would
    /// otherwise appear twice. The tags are set in reply-finished-notification.ts and use-desktop-notifications.ts.
    /// </summary>
    public static bool ShouldShow(string? tag) =>
        tag == "test" || (tag?.StartsWith("reply:", StringComparison.Ordinal) ?? false);

    /// <summary>Remembers what a click does and returns the launch argument that finds it again.</summary>
    public string Remember(Action clicked)
    {
        var argument = ArgumentPrefix + Guid.NewGuid().ToString("N");
        while (_shown.Count >= MaxRemembered) _shown.Dequeue();
        _shown.Enqueue((argument, clicked));
        return argument;
    }

    public static bool IsPageArgument(string argument) => argument.StartsWith(ArgumentPrefix, StringComparison.Ordinal);

    /// <summary>Runs the click for one of these notifications. False for any other argument, or one from an earlier start.</summary>
    public bool TryClick(string argument)
    {
        var clicked = _shown.FirstOrDefault(entry => entry.Argument == argument).Clicked;
        clicked?.Invoke();
        return clicked is not null;
    }
}
