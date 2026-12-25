namespace GoatCitadel.MissionControl.Windows.Services;

/// <summary>A start by Windows that opens no window, until somebody opens it.</summary>
public sealed class TrayStart(bool startedInTray)
{
    private bool _unseen = startedInTray;
    private bool _failureReported;

    /// <summary>The window stays closed, unless there is no tray icon to open it from.</summary>
    public bool StaysInTray(bool trayAvailable) => _unseen && trayAvailable;

    public void MarkSeen() => _unseen = false;

    /// <summary>
    /// True once, when a failure would otherwise show only in a window nobody has open. Reporting it doesn't open that
    /// window.
    /// </summary>
    public bool TakeFailureNotice(bool trayAvailable)
    {
        if (_failureReported || !StaysInTray(trayAvailable)) return false;
        _failureReported = true;
        return true;
    }

    /// <param name="windowOnly">Only the window failed, so the runtime may well be running.</param>
    public static (string Title, string Body) FailureNotice(bool windowOnly) => windowOnly
        ? ("GoatCitadel's window couldn't load", "Open GoatCitadel to see why.")
        : ("GoatCitadel couldn't start", "Schedules and channels aren't running. Open GoatCitadel to see why.");
}
