using System.Security.Cryptography;

namespace GoatCitadel.MissionControl.Windows.Services;

internal readonly record struct DesktopRect(int Left, int Top, int Right, int Bottom)
{
    internal int Width => Right - Left;
    internal int Height => Bottom - Top;
    internal bool Contains(int x, int y) => x >= Left && x < Right && y >= Top && y < Bottom;
    internal bool Overlaps(DesktopRect other) =>
        Left < other.Right && Right > other.Left && Top < other.Bottom && Bottom > other.Top;
}

internal readonly record struct DesktopErrandGeometry(DesktopRect Monitor, DesktopRect Virtual, int Dpi)
{
    internal (int Width, int Height) FrameSize
    {
        get
        {
            if (Monitor.Width <= 0 || Monitor.Height <= 0 || Virtual.Width <= 0 || Virtual.Height <= 0 || Dpi <= 0)
                throw new InvalidOperationException("Desktop geometry is unavailable.");
            double scale = Math.Min(1, 1280.0 / Math.Max(Monitor.Width, Monitor.Height));
            return (Math.Max(1, (int)Math.Round(Monitor.Width * scale)), Math.Max(1, (int)Math.Round(Monitor.Height * scale)));
        }
    }

    internal (int X, int Y) ToScreen(int x, int y)
    {
        var (width, height) = FrameSize;
        if ((uint)x >= width || (uint)y >= height) throw new ArgumentOutOfRangeException(nameof(x));
        return (Monitor.Left + Project(x, width, Monitor.Width), Monitor.Top + Project(y, height, Monitor.Height));
    }

    internal (int X, int Y) ToAbsolute(int x, int y)
    {
        if (!Monitor.Contains(x, y) || !Virtual.Contains(x, y)) throw new ArgumentOutOfRangeException(nameof(x));
        return (AbsolutePixelCenter(x - Virtual.Left, Virtual.Width), AbsolutePixelCenter(y - Virtual.Top, Virtual.Height));
    }

    private static int AbsolutePixelCenter(int pixel, int extent) =>
        (int)((2L * pixel + 1) * 32768 / extent);

    private static int Project(int point, int from, int to) =>
        from <= 1 ? (to - 1) / 2 : (int)Math.Round((long)point * (to - 1) / (double)(from - 1));
}

internal readonly record struct DesktopErrandLayer(nint Window, DesktopRect Bounds, bool Authorized);
internal sealed record DesktopErrandTarget(nint Window, int ProcessId, long ProcessStarted,
    string Role, string Name, bool IsPassword, bool? Elevated, string ElementId = "");
internal enum DesktopErrandInputEffect { None, Takeover, Stop }

internal static class DesktopErrandBoundary
{
    // Layers are front to back. A foreign or unrecognized layer occludes every layer behind it.
    internal static nint[] VisibleOwners(DesktopRect monitor, IReadOnlyList<DesktopErrandLayer> layers)
    {
        var geometry = new DesktopErrandGeometry(monitor, monitor, 96);
        var (width, height) = geometry.FrameSize;
        var owners = new nint[width * height];
        for (int y = 0; y < height; y++)
        for (int x = 0; x < width; x++)
        {
            var (screenX, screenY) = geometry.ToScreen(x, y);
            owners[y * width + x] = OwnerAt(screenX, screenY, layers);
        }
        return owners;
    }

    internal static nint OwnerAt(int x, int y, IReadOnlyList<DesktopErrandLayer> layers)
    {
        foreach (var layer in layers)
            if (layer.Bounds.Contains(x, y)) return layer.Authorized ? layer.Window : 0;
        return 0;
    }

    internal static bool MaySend(DesktopErrandTarget observed, DesktopErrandTarget current) =>
        current.Window != 0 && current.ProcessId > 0 && current.ProcessStarted > 0 &&
        current.Elevated == false && !current.IsPassword && observed == current;

    internal static DesktopErrandInputEffect InputEffect(bool injected, bool own, int? pressedKey)
    {
        if (injected) return own ? DesktopErrandInputEffect.None : DesktopErrandInputEffect.Takeover;
        return pressedKey == 0x1b ? DesktopErrandInputEffect.Stop : DesktopErrandInputEffect.Takeover;
    }

    internal static bool OverlayReady(bool affinitySet, bool affinityRead, uint actualAffinity) =>
        affinitySet && affinityRead && actualAffinity == 0x11;
}

internal sealed class DesktopErrandPipeAdmission : IDisposable
{
    private readonly byte[] _secret;
    private readonly Guid _session;
    private readonly int _clientPid;
    private readonly int _windowsSession;
    private bool _authenticated;
    private long _sequence;

    internal DesktopErrandPipeAdmission(byte[] secret, Guid session, int clientPid, int windowsSession)
    {
        if (secret.Length != 32 || session == Guid.Empty || clientPid <= 0 || windowsSession <= 0)
            throw new ArgumentException("Invalid desktop errand pipe binding.");
        _secret = (byte[])secret.Clone();
        _session = session;
        _clientPid = clientPid;
        _windowsSession = windowsSession;
    }

    internal bool Authenticate(ReadOnlySpan<byte> secret, Guid session, int clientPid, int windowsSession)
    {
        if (_authenticated || session != _session || clientPid != _clientPid || windowsSession != _windowsSession ||
            !CryptographicOperations.FixedTimeEquals(secret, _secret)) return false;
        _authenticated = true;
        CryptographicOperations.ZeroMemory(_secret);
        return true;
    }

    internal bool Accept(Guid session, long sequence)
    {
        if (!_authenticated || session != _session || sequence <= _sequence || sequence - _sequence != 1) return false;
        _sequence = sequence;
        return true;
    }

    public void Dispose()
    {
        _authenticated = false;
        _sequence = long.MaxValue;
        CryptographicOperations.ZeroMemory(_secret);
    }
}
