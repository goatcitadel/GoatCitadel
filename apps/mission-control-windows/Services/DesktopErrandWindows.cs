using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Windows.Automation;

namespace GoatCitadel.MissionControl.Windows.Services;

internal static partial class DesktopErrandWindows
{
    private static readonly HashSet<string> DeniedImages = new(StringComparer.OrdinalIgnoreCase)
    {
        "taskmgr", "regedit",
        "cmd", "powershell", "pwsh", "windowsterminal", "openconsole", "conhost", "mmc",
    };

    internal readonly record struct Identity(int Pid, long Started, bool Elevated, string AppName);
    internal sealed record Scene(DesktopErrandGeometry Geometry, uint WindowDpi, DesktopErrandLayer[] Layers);

    internal sealed record ConsentTarget(nint Window, nint Monitor, Identity Process, string Label);

    internal static IEnumerable<ConsentTarget> SelectableTargets()
    {
        int ownPid = Environment.ProcessId;
        var seen = new HashSet<nint>();
        for (nint window = GetTopWindow(0); window != 0 && seen.Count < 1024 && seen.Add(window); window = GetWindow(window, 2))
        {
            if (!IsWindowVisible(window) || IsIconic(window) || GetAncestor(window, 3) != window ||
                DwmGetWindowAttribute(window, 14, out int cloaked, sizeof(int)) == 0 && cloaked != 0)
                continue;
            GetWindowThreadProcessId(window, out int pid);
            if (pid == ownPid || pid <= 0) continue;
            var caption = new StringBuilder(128);
            if (GetWindowText(window, caption, caption.Capacity) == 0) continue;
            Identity process;
            try { process = ReadIdentity(window); }
            catch (Exception error) when (error is InvalidOperationException or ArgumentException or
                System.ComponentModel.Win32Exception or DesktopErrandProtectedSurfaceException) { continue; }
            nint monitor = MonitorFromWindow(window, 0);
            if (process.Elevated || monitor == 0) continue;
            string title = new(caption.ToString().Where(character => !char.IsControl(character) &&
                char.GetUnicodeCategory(character) != System.Globalization.UnicodeCategory.Format).Take(80).ToArray());
            if (string.IsNullOrWhiteSpace(title)) continue;
            var screen = System.Windows.Forms.Screen.FromHandle(window);
            var device = screen.DeviceName.Replace(@"\\.\", "", StringComparison.Ordinal);
            yield return new(window, monitor, process, $"{title} · {process.AppName} · {device}");
        }
    }

    internal static bool IsStillSelectable(ConsentTarget target) =>
        IsWindowVisible(target.Window) && !IsIconic(target.Window) &&
        MonitorFromWindow(target.Window, 0) == target.Monitor && ReadIdentity(target.Window) == target.Process;

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(nint window, StringBuilder text, int length);


    internal static Identity ReadIdentity(nint window)
    {
        GetWindowThreadProcessId(window, out int pid);
        if (pid <= 0) throw Unavailable();
        using var process = Process.GetProcessById(pid);
        using var host = Process.GetCurrentProcess();
        if (DesktopErrandBoundary.IsProtectedImage(process.ProcessName)) throw new DesktopErrandProtectedSurfaceException();
        if (process.SessionId != host.SessionId || DeniedImages.Contains(process.ProcessName))
            throw Unavailable();
        bool elevated = UnsafeInputToken(process.Handle);
        return new(pid, process.StartTime.ToFileTimeUtc(), elevated, process.ProcessName);
    }

    internal static bool IsNonElevatedInteractive()
    {
        using var process = Process.GetCurrentProcess();
        return process.SessionId > 0 && Environment.UserInteractive && OnDefaultInputDesktop() &&
            !UnsafeInputToken(process.Handle);
    }

    internal static bool OnDefaultInputDesktop()
    {
        nint desktop = OpenInputDesktop(0, false, 1);
        if (desktop == 0) return false;
        try
        {
            var name = new StringBuilder(64);
            return GetUserObjectInformation(desktop, 2, name, name.Capacity * sizeof(char), out _) &&
                name.ToString().Equals("Default", StringComparison.OrdinalIgnoreCase);
        }
        finally { CloseDesktop(desktop); }
    }

    internal static Scene Observe(nint root, nint monitor, Identity binding)
    {
        RequireUnprotectedForeground();
        if (binding.Elevated || ReadIdentity(root) != binding || !IsWindowVisible(root) ||
            IsIconic(root) || MonitorFromWindow(root, 0) != monitor)
            throw Unavailable();

        var info = new MonitorInfo { Size = (uint)Marshal.SizeOf<MonitorInfo>() };
        if (!GetMonitorInfo(monitor, ref info) || GetDpiForMonitor(monitor, 0, out uint dpi, out _) != 0)
            throw Unavailable();
        uint windowDpi = GetDpiForWindow(root);
        if (windowDpi == 0) throw Unavailable();
        int virtualX = GetSystemMetrics(76), virtualY = GetSystemMetrics(77);
        var geometry = new DesktopErrandGeometry(info.Bounds.Rect,
            new DesktopRect(virtualX, virtualY, virtualX + GetSystemMetrics(78), virtualY + GetSystemMetrics(79)),
            checked((int)dpi));
        _ = geometry.FrameSize;
        var layers = new List<DesktopErrandLayer>();
        var seen = new HashSet<nint>();
        uint rootThread = GetWindowThreadProcessId(root, out _);
        var gui = new GuiThreadInfo { Size = (uint)Marshal.SizeOf<GuiThreadInfo>() };
        if (!GetGUIThreadInfo(rootThread, ref gui)) throw Unavailable();
        for (nint window = GetTopWindow(0); window != 0; window = GetWindow(window, 2))
        {
            if (!seen.Add(window) || seen.Count > 1024) throw Unavailable();
            if (!IsWindowVisible(window) || IsIconic(window)) continue;
            if (DwmGetWindowAttribute(window, 14, out int cloaked, sizeof(int)) == 0 && cloaked != 0) continue;
            if (!GetWindowRect(window, out var outer)) throw Unavailable();
            if (!outer.Rect.Overlaps(geometry.Monitor)) continue;

            uint thread = GetWindowThreadProcessId(window, out int pid);
            bool eligible = pid == binding.Pid &&
                (window == root || GetAncestor(window, 3) == root ||
                 (thread == rootThread && gui.MenuOwner == root && ClassName(window) == "#32768"));
            var bounds = outer.Rect;
            if (eligible)
            {
                if (ReadIdentity(window) != binding) throw Unavailable();
                if (DwmGetWindowAttribute(window, 9, out NativeRect frame, Marshal.SizeOf<NativeRect>()) == 0 &&
                    frame.Rect.Width > 0 && frame.Rect.Height > 0) bounds = frame.Rect;
            }
            layers.Add(new(window, bounds, eligible));
        }
        if (!layers.Any(layer => layer.Window == root && layer.Authorized)) throw Unavailable();
        return new(geometry, windowDpi, layers.ToArray());
    }

    internal static DesktopErrandTarget Describe(nint window, Identity binding, (int X, int Y)? point)
    {
        RequireUnprotectedForeground();
        if (ReadIdentity(window) != binding || binding.Elevated)
            throw Unavailable();
        if (point is { } hit)
        {
            if (GetAncestor(WindowFromPoint(new NativePoint(hit.X, hit.Y)), 2) != window) throw Unavailable();
        }
        else
        {
            var gui = new GuiThreadInfo { Size = (uint)Marshal.SizeOf<GuiThreadInfo>() };
            if (!GetGUIThreadInfo(GetWindowThreadProcessId(window, out _), ref gui) ||
                GetAncestor(gui.Focus, 2) != window) throw Unavailable();
        }
        var element = point is { } p
            ? AutomationElement.FromPoint(new System.Windows.Point(p.X, p.Y))
            : AutomationElement.FocusedElement;
        if (element is null || element.Current.ProcessId != binding.Pid ||
            !element.Current.IsEnabled || element.Current.IsOffscreen)
            throw Unavailable();
        var identity = element.GetRuntimeId();
        if (identity is null || identity.Length == 0) throw Unavailable();
        string role = element.Current.ControlType.ProgrammaticName;
        string name = element.Current.Name ?? "";
        if (element.Current.IsPassword ||
            (role is "ControlType.Edit" or "ControlType.Window" && DesktopErrandBoundary.IsCredentialLabel(name)))
            throw new DesktopErrandProtectedSurfaceException();
        // Walk only a few local UIA containers to detect a credential dialog even if a button has focus.
        var parent = element;
        for (int depth = 0; depth < 6; depth++)
        {
            parent = TreeWalker.ControlViewWalker.GetParent(parent);
            if (parent is null || parent.Current.ProcessId != binding.Pid) break;
            if (parent.Current.ControlType == ControlType.Window &&
                DesktopErrandBoundary.IsCredentialLabel(parent.Current.Name ?? ""))
                throw new DesktopErrandProtectedSurfaceException();
        }
        if (name.Length > 160) name = name[..160];
        string app = binding.AppName.ToLowerInvariant();
        return new(window, binding.Pid, binding.Started, role, name, false, binding.Elevated, string.Join(".", identity),
            app, DesktopErrandBoundary.ActionEffect(app, role, name));
    }

    private static void RequireUnprotectedForeground()
    {
        if (!OnDefaultInputDesktop()) throw new DesktopErrandProtectedSurfaceException();
        GetWindowThreadProcessId(GetForegroundWindow(), out int pid);
        if (pid <= 0) throw Unavailable();
        using var process = Process.GetProcessById(pid);
        if (DesktopErrandBoundary.IsProtectedImage(process.ProcessName)) throw new DesktopErrandProtectedSurfaceException();
    }

    private static string ClassName(nint window)
    {
        var name = new StringBuilder(128);
        return GetClassName(window, name, name.Capacity) > 0 ? name.ToString() : "";
    }

    private static bool UnsafeInputToken(nint process)
    {
        if (!OpenProcessToken(process, 8, out nint token)) throw Unavailable();
        try
        {
            using var owner = new WindowsIdentity(token);
            using var interactiveUser = WindowsIdentity.GetCurrent();
            if (owner.User is null || owner.User != interactiveUser.User) return true;
            if (!GetTokenInformation(token, 20, out int elevated, sizeof(int), out _) ||
                !GetTokenInformation(token, 26, out int uiAccess, sizeof(int), out _)) throw Unavailable();
            return elevated != 0 || uiAccess != 0 || IntegrityLevel(token) >= 0x3000;
        }
        finally { CloseHandle(token); }
    }

    private static int IntegrityLevel(nint token)
    {
        _ = GetTokenInformation(token, 25, 0, 0, out int size);
        if (size <= 0 || size > 4096) throw Unavailable();
        nint buffer = Marshal.AllocHGlobal(size);
        try
        {
            if (!GetTokenInformation(token, 25, buffer, size, out _)) throw Unavailable();
            nint sid = Marshal.ReadIntPtr(buffer);
            if (sid == 0) throw Unavailable();
            int count = Marshal.ReadByte(GetSidSubAuthorityCount(sid));
            if (count == 0) throw Unavailable();
            return Marshal.ReadInt32(GetSidSubAuthority(sid, count - 1));
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    internal static InvalidOperationException Unavailable() => new("The desktop target is unavailable or protected.");

    [StructLayout(LayoutKind.Sequential)]
    private readonly record struct NativePoint(int X, int Y);

    [StructLayout(LayoutKind.Sequential)]
    private struct NativeRect
    {
        internal int Left, Top, Right, Bottom;
        internal DesktopRect Rect => new(Left, Top, Right, Bottom);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MonitorInfo
    {
        internal uint Size;
        internal NativeRect Bounds, Work;
        internal uint Flags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct GuiThreadInfo
    {
        internal uint Size, Flags;
        internal nint Active, Focus, Capture, MenuOwner, MoveSize, Caret;
        internal NativeRect CaretRect;
    }

    [DllImport("user32.dll")] internal static extern nint GetForegroundWindow();
    [DllImport("user32.dll")] internal static extern nint MonitorFromWindow(nint window, uint flags);
    [DllImport("user32.dll")] private static extern nint GetTopWindow(nint window);
    [DllImport("user32.dll")] private static extern nint WindowFromPoint(NativePoint point);
    [DllImport("user32.dll")] private static extern nint GetWindow(nint window, uint command);
    [DllImport("user32.dll")] private static extern nint GetAncestor(nint window, uint flags);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(nint window);
    [DllImport("user32.dll")] private static extern bool IsIconic(nint window);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(nint window, out NativeRect rect);
    [DllImport("user32.dll", EntryPoint = "GetMonitorInfoW")] private static extern bool GetMonitorInfo(nint monitor, ref MonitorInfo info);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(nint window, StringBuilder name, int size);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(nint window, out int pid);
    [DllImport("user32.dll")] private static extern bool GetGUIThreadInfo(uint thread, ref GuiThreadInfo info);
    [DllImport("user32.dll")] private static extern uint GetDpiForWindow(nint window);
    [DllImport("shcore.dll")] private static extern int GetDpiForMonitor(nint monitor, int type, out uint dpiX, out uint dpiY);
    [DllImport("user32.dll")] private static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] private static extern nint OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] private static extern bool CloseDesktop(nint desktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetUserObjectInformation(nint handle, int index, StringBuilder value, int length, out int needed);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(nint window, uint attribute, out int value, int size);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(nint window, uint attribute, out NativeRect value, int size);
    [DllImport("advapi32.dll")] private static extern bool OpenProcessToken(nint process, uint access, out nint token);
    [DllImport("advapi32.dll")] private static extern bool GetTokenInformation(nint token, int property, out int value, int size, out int needed);
    [DllImport("advapi32.dll")] private static extern bool GetTokenInformation(nint token, int property, nint value, int size, out int needed);
    [DllImport("advapi32.dll")] private static extern nint GetSidSubAuthorityCount(nint sid);
    [DllImport("advapi32.dll")] private static extern nint GetSidSubAuthority(nint sid, int index);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(nint handle);
}
