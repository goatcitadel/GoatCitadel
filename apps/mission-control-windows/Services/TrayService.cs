using System.Drawing;
using System.Windows.Forms;

namespace GoatCitadel.MissionControl.Windows.Services;

public sealed class TrayActions
{
    public required Action OpenMissionControl { get; init; }
    public required Action ToggleTalk { get; init; }
    /// <summary>Shown beside the Talk item; null when no shortcut key is registered.</summary>
    public string? TalkShortcutKeys { get; init; }
    public required Action OpenInBrowser { get; init; }
    public required Action RuntimeStatus { get; init; }
    public required Action CheckForUpdates { get; init; }
    public required Action RestartRuntime { get; init; }
    public required Action StopRuntime { get; init; }
    public required Action OpenLogs { get; init; }
    public required Action OpenInstallFolder { get; init; }
    public Action? ProfileRecovery { get; init; }
    public required Action Quit { get; init; }
}

public sealed class TrayService : IDisposable
{
    private const string TrayIconResourceName = "GoatCitadel.MissionControl.Windows.Assets.tray.ico";

    private const int BalloonMilliseconds = 10_000;

    private readonly Dictionary<int, Action> _menuActions = new();
    private NotifyIcon? _notifyIcon;
    private Icon? _ownedTrayIcon;
    private ContextMenuStrip? _contextMenu;

    public void Initialize(TrayActions actions)
    {
        Dispose();
        _menuActions.Clear();
        _menuActions[1001] = actions.OpenMissionControl;
        _menuActions[1002] = actions.OpenInBrowser;
        _menuActions[1003] = actions.RuntimeStatus;
        _menuActions[1004] = actions.RestartRuntime;
        _menuActions[1005] = actions.StopRuntime;
        _menuActions[1006] = actions.OpenLogs;
        _menuActions[1007] = actions.OpenInstallFolder;
        _menuActions[1008] = actions.Quit;
        _menuActions[1009] = actions.CheckForUpdates;
        if (actions.ProfileRecovery is not null) _menuActions[1010] = actions.ProfileRecovery;
        _menuActions[1011] = actions.ToggleTalk;

        _contextMenu = BuildContextMenu(actions.TalkShortcutKeys);
        _ownedTrayIcon = LoadTrayIcon();
        _notifyIcon = new NotifyIcon
        {
            ContextMenuStrip = _contextMenu,
            Icon = _ownedTrayIcon ?? SystemIcons.Application,
            Text = "GoatCitadel Mission Control",
            Visible = true,
        };
        _notifyIcon.MouseClick += OnNotifyIconMouseClick;
        _notifyIcon.BalloonTipClicked += OnBalloonTipClicked;
    }

    /// <summary>A balloon from the tray icon. Choosing it opens Mission Control.</summary>
    public void ShowWarning(string title, string body) =>
        _notifyIcon?.ShowBalloonTip(BalloonMilliseconds, title, body, ToolTipIcon.Warning);

    public void Dispose()
    {
        if (_notifyIcon is not null)
        {
            _notifyIcon.MouseClick -= OnNotifyIconMouseClick;
            _notifyIcon.BalloonTipClicked -= OnBalloonTipClicked;
            _notifyIcon.Visible = false;
            _notifyIcon.Dispose();
            _notifyIcon = null;
        }

        _ownedTrayIcon?.Dispose();
        _ownedTrayIcon = null;

        if (_contextMenu is not null)
        {
            _contextMenu.Dispose();
            _contextMenu = null;
        }
    }

    // Picks the frame matching the current DPI's small-icon size. Returns null (the caller
    // uses the shared stock icon) so a missing or corrupt resource never blocks tray startup.
    private static Icon? LoadTrayIcon()
    {
        try
        {
            using var stream = typeof(TrayService).Assembly.GetManifestResourceStream(TrayIconResourceName);
            if (stream is not null)
            {
                return new Icon(stream, SystemInformation.SmallIconSize);
            }

            System.Diagnostics.Debug.WriteLine($"Tray icon resource '{TrayIconResourceName}' not found; using default icon.");
        }
        catch (Exception ex) when (ex is ArgumentException or IOException or InvalidOperationException)
        {
            System.Diagnostics.Debug.WriteLine($"Tray icon failed to load; using default icon. {ex.Message}");
        }

        return null;
    }

    private ContextMenuStrip BuildContextMenu(string? talkShortcutKeys)
    {
        var menu = new ContextMenuStrip();
        AddMenuItem(menu, "Open Mission Control", 1001);
        AddMenuItem(menu, "Start or Stop Talk", 1011, talkShortcutKeys);
        AddMenuItem(menu, "Open in Browser", 1002);
        AddMenuItem(menu, "Runtime Status", 1003);
        AddMenuItem(menu, "Check for updates", 1009);
        menu.Items.Add(new ToolStripSeparator());
        AddMenuItem(menu, "Restart Runtime", 1004);
        AddMenuItem(menu, "Stop Runtime", 1005);
        menu.Items.Add(new ToolStripSeparator());
        AddMenuItem(menu, "Open Logs", 1006);
        AddMenuItem(menu, "Open Install Folder", 1007);
        if (_menuActions.ContainsKey(1010))
        {
            var troubleshooting = new ToolStripMenuItem("Troubleshooting");
            AddMenuItem(troubleshooting.DropDownItems, "Reset and restore…", 1010);
            menu.Items.Add(troubleshooting);
        }
        menu.Items.Add(new ToolStripSeparator());
        AddMenuItem(menu, "Quit", 1008);
        return menu;
    }

    private void AddMenuItem(ContextMenuStrip menu, string label, int id, string? shortcutKeys = null) =>
        AddMenuItem(menu.Items, label, id, shortcutKeys);

    private void AddMenuItem(ToolStripItemCollection items, string label, int id, string? shortcutKeys = null)
    {
        var item = new ToolStripMenuItem(label)
        {
            Tag = id,
            ShortcutKeyDisplayString = shortcutKeys,
        };
        item.Click += OnMenuItemClick;
        items.Add(item);
    }

    private void OnMenuItemClick(object? sender, EventArgs args)
    {
        if (sender is ToolStripItem { Tag: int id })
        {
            InvokeMenuAction(id);
        }
    }

    private void OnNotifyIconMouseClick(object? sender, MouseEventArgs args)
    {
        if (args.Button == MouseButtons.Left)
        {
            InvokeMenuAction(1001);
        }
    }

    private void OnBalloonTipClicked(object? sender, EventArgs args) => InvokeMenuAction(1001);

    private void InvokeMenuAction(int id)
    {
        if (_menuActions.TryGetValue(id, out var action))
        {
            action();
        }
    }
}
