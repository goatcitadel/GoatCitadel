using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace GoatCitadel.MissionControl.Windows.Services;

/// <summary>A status-only window. Stop and handback are owned by Chat and the local input lease.</summary>
internal sealed class DesktopErrandOverlayWindow : Form
{
    private readonly Label _status;
    private readonly bool _affinitySet;
    private readonly bool _cursorMark;

    internal DesktopErrandOverlayWindow(bool cursorMark = false)
    {
        _cursorMark = cursorMark;
        AutoScaleMode = AutoScaleMode.Dpi;
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.Manual;
        ShowInTaskbar = false;
        TopMost = true;
        BackColor = Color.FromArgb(240, 248, 255);
        ForeColor = Color.FromArgb(20, 37, 54);
        _status = new Label
        {
            AutoSize = true,
            Location = new Point(34, 8),
            Text = "GoatCitadel has control",
        };
        if (!cursorMark) Controls.Add(_status);
        using var iconStream = typeof(DesktopErrandOverlayWindow).Assembly.GetManifestResourceStream(
            "GoatCitadel.MissionControl.Windows.Assets.tray.ico");
        if (iconStream is not null)
        {
            using var icon = new Icon(iconStream, 18, 18);
            var image = icon.ToBitmap();
            var mark = new PictureBox
            {
                Image = image, SizeMode = PictureBoxSizeMode.AutoSize, Location = cursorMark ? new Point(3, 3) : new Point(8, 7),
            };
            mark.Disposed += (_, _) => image.Dispose();
            Controls.Add(mark);
        }
        _affinitySet = OperatingSystem.IsWindowsVersionAtLeast(10, 0, 19041) && SetWindowDisplayAffinity(Handle, 0x11);
    }

    protected override bool ShowWithoutActivation => true;
    internal event Action? DisplayBindingInvalidated;

    protected override CreateParams CreateParams
    {
        get
        {
            var parameters = base.CreateParams;
            // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TRANSPARENT | WS_EX_LAYERED
            parameters.ExStyle |= 0x080800A0;
            return parameters;
        }
    }

    protected override void WndProc(ref Message message)
    {
        if (message.Msg == 0x84) { message.Result = -1; return; } // HTTRANSPARENT
        // A topology or device-tree notification can invalidate a reused monitor handle.
        if (message.Msg == 0x007e || (message.Msg == 0x0219 && message.WParam == 7))
            DisplayBindingInvalidated?.Invoke();
        base.WndProc(ref message);
    }

    internal bool IsCaptureExcluded
    {
        get
        {
            if (IsDisposed || !IsHandleCreated) return false;
            bool read = GetWindowDisplayAffinity(Handle, out uint actual);
            return DesktopErrandBoundary.OverlayReady(_affinitySet, read, actual);
        }
    }

    internal void Present(DesktopRect monitor, bool humanHasControl, string? appName = null)
    {
        if (!IsCaptureExcluded) throw new InvalidOperationException("The desktop status window could not be excluded from capture.");
        string target = appName is { Length: > 30 } ? appName[..30] : appName ?? "the app";
        _status.Text = humanHasControl ? "You have control   ·   Ctrl+Alt+F12 to hand back" : $"GoatCitadel is controlling {target}   ·   Esc to stop";
        int width = _status.PreferredWidth + 48;
        Bounds = new Rectangle(monitor.Left + Math.Max(0, (monitor.Width - width) / 2),
            monitor.Top + 8, Math.Min(width, monitor.Width), _status.PreferredHeight + 16);
        if (!Visible) Show();
    }

    internal void MarkCursor(DesktopRect monitor, int x, int y)
    {
        if (!_cursorMark || !IsCaptureExcluded) return;
        Bounds = new Rectangle(Math.Clamp(x + 10, monitor.Left, Math.Max(monitor.Left, monitor.Right - 24)),
            Math.Clamp(y + 10, monitor.Top, Math.Max(monitor.Top, monitor.Bottom - 24)), 24, 24);
        if (!Visible) Show();
    }

    [DllImport("user32.dll")] private static extern bool SetWindowDisplayAffinity(nint window, uint affinity);
    [DllImport("user32.dll")] private static extern bool GetWindowDisplayAffinity(nint window, out uint affinity);
}
