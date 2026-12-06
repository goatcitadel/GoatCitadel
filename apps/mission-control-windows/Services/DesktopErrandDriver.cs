using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Security.Cryptography;

namespace GoatCitadel.MissionControl.Windows.Services;

internal sealed record DesktopErrandFrame(Guid Id, Guid MonitorId, int Width, int Height, int Dpi, long LeaseEpoch, byte[]? Png);
internal sealed record DesktopErrandInspection(Guid Id, Guid Binding, DesktopErrandTarget Target);

/// <summary>One locally admitted app and monitor. All methods run on the desktop host's UI context.</summary>
internal sealed class DesktopErrandDriver : IDisposable
{
    private sealed record Observation(Guid Id, long Epoch, DesktopErrandWindows.Scene Scene, DesktopErrandTarget Focus,
        bool[] VisiblePixels, byte[] PixelHash);
    private sealed record Prepared(Guid Id, Guid Binding, Observation Observation, DesktopErrandAction Action,
        DesktopErrandTarget Target, (int X, int Y)? Point);

    private readonly nint _root, _monitor;
    private readonly Guid _monitorId = Guid.NewGuid();
    private readonly DesktopErrandWindows.Identity _identity;
    private readonly nuint _marker = (nuint)RandomNumberGenerator.GetInt32(1, int.MaxValue);
    private readonly DesktopErrandWindowCapture _capture = new();
    private readonly DesktopErrandOverlayWindow _overlay;
    private readonly DesktopErrandOverlayWindow _cursorMark;
    private readonly Action _physicalStop;
    private DesktopRect _monitorBounds;
    private readonly DesktopErrandInputHooks _hooks;
    private readonly SynchronizationContext _dispatcher;
    private CancellationTokenSource _lease = new();
    private Observation? _observation;
    private Prepared? _prepared;
    private long _epoch;
    private bool _human, _stopped, _disposed;

    internal DesktopErrandDriver(DesktopErrandWindows.ConsentTarget target, Action physicalStop)
    {
        var (root, monitor, identity, _) = target;
        _dispatcher = SynchronizationContext.Current ?? throw DesktopErrandWindows.Unavailable();
        if (!DesktopErrandWindows.IsNonElevatedInteractive() || root == 0 || monitor == 0 || WindowsForeground() != root)
            throw DesktopErrandWindows.Unavailable();
        _root = root;
        _monitor = monitor;
        _physicalStop = physicalStop;
        _identity = identity;
        var scene = Observe();
        _monitorBounds = scene.Geometry.Monitor;
        _overlay = new DesktopErrandOverlayWindow();
        try
        {
            _cursorMark = new DesktopErrandOverlayWindow(cursorMark: true);
            try
            {
                _hooks = new DesktopErrandInputHooks(_marker, OnInput, QueueLocalHandBack);
                try
                {
                    _overlay.Present(scene.Geometry.Monitor, false, _identity.AppName);
                    _overlay.DisplayBindingInvalidated += () => OnInput(DesktopErrandInputEffect.Stop);
                }
                catch { _hooks.Dispose(); throw; }
            }
            catch { _cursorMark.Dispose(); throw; }
        }
        catch
        {
            _overlay.Dispose();
            _lease.Dispose();
            throw;
        }
    }

    internal string Status => _stopped ? "stopped" : _human ? "human_has_control" : "active";
    internal CancellationToken LeaseToken => _lease.Token;

    internal async Task<DesktopErrandFrame> CaptureAsync(Guid retainedFrameId, CancellationToken token)
    {
        RequireControl();
        using var cancellation = CancellationTokenSource.CreateLinkedTokenSource(token, _lease.Token);
        cancellation.CancelAfter(TimeSpan.FromSeconds(8));
        for (int attempt = 0; ; attempt++)
        {
            try { return await CaptureStableFrameAsync(retainedFrameId, cancellation.Token); }
            catch (FocusChangedDuringCaptureException) when (attempt < 2)
            {
                // Discard pixels taken during a focus transition and start with a fresh scene.
                retainedFrameId = Guid.Empty;
                await Task.Delay(100, cancellation.Token);
            }
        }
    }

    private sealed class FocusChangedDuringCaptureException()
        : InvalidOperationException("Desktop focus changed during capture.");

    private async Task<DesktopErrandFrame> CaptureStableFrameAsync(Guid retainedFrameId, CancellationToken cancellation)
    {
        RequireControl();
        var previous = _observation;
        _observation = null;
        _prepared = null;
        long epoch = _epoch;
        var scene = Observe();
        var focus = await Task.Run(() => CheckFocus(scene), cancellation).WaitAsync(cancellation);
        var geometry = scene.Geometry;
        var owners = DesktopErrandBoundary.VisibleOwners(geometry.Monitor, scene.Layers);
        var (width, height) = geometry.FrameSize;
        var visible = new bool[width * height];
        byte[] masked = new byte[width * height * 4];
        for (int offset = 3; offset < masked.Length; offset += 4) masked[offset] = 255;
        try
        {
            var covered = scene.Layers.Where(layer => layer.Authorized && owners.Contains(layer.Window)).ToArray();
            if (covered.Length is 0 or > 8) throw DesktopErrandWindows.Unavailable();
            foreach (var layer in covered)
            {
                RequireSameScene(scene, epoch);
                using var frame = await _capture.CaptureWindowAsync(layer.Window, layer.Bounds.Width,
                    layer.Bounds.Height, cancellation);
                CopyVisiblePixels(geometry, layer, frame, owners, visible, masked);
            }
            if (await Task.Run(() => CheckFocus(scene), cancellation).WaitAsync(cancellation) != focus)
                throw new FocusChangedDuringCaptureException();
            RequireSameScene(scene, epoch);
            byte[] pixelHash = SHA256.HashData(masked);
            if (previous is not null && previous.Id == retainedFrameId && previous.Epoch == epoch &&
                DesktopErrandBoundary.MaySend(previous.Focus, focus) && SameScene(previous.Scene, scene) &&
                previous.PixelHash.AsSpan().SequenceEqual(pixelHash))
            {
                cancellation.ThrowIfCancellationRequested();
                RequireSameScene(scene, epoch);
                _observation = previous;
                return new(previous.Id, _monitorId, width, height, geometry.Dpi, epoch, null);
            }
            byte[] png = Encode(masked, width, height);
            try
            {
                cancellation.ThrowIfCancellationRequested();
                RequireSameScene(scene, epoch);
                _observation = new(Guid.NewGuid(), epoch, scene, focus, visible, pixelHash);
                return new(_observation.Id, _monitorId, width, height, geometry.Dpi, epoch, png);
            }
            catch { CryptographicOperations.ZeroMemory(png); throw; }
        }
        finally { CryptographicOperations.ZeroMemory(masked); }
    }

    internal async Task<DesktopErrandInspection> InspectAsync(Guid frame, DesktopErrandAction action, CancellationToken token)
    {
        var previous = _prepared;
        _prepared = null;
        var observation = RequireFrame(frame);
        using var pending = CancellationTokenSource.CreateLinkedTokenSource(token, _lease.Token);
        pending.CancelAfter(TimeSpan.FromSeconds(2));
        var point = action.Kind switch
        {
            "move" or "click" or "double_click" or "scroll" when action.X is { } x && action.Y is { } y =>
                observation.Scene.Geometry.ToScreen(x, y),
            "type" or "keypress" when action.X is null && action.Y is null => ((int X, int Y)?)null,
            _ => throw new InvalidOperationException("Unsupported desktop action."),
        };
        if (point is not null && !observation.VisiblePixels[action.Y!.Value * observation.Scene.Geometry.FrameSize.Width + action.X!.Value])
            throw DesktopErrandWindows.Unavailable();
        var target = await Task.Run(() => ReadTarget(observation, point), pending.Token).WaitAsync(pending.Token);
        RequireFrame(frame);
        if (!DesktopErrandBoundary.MaySend(target, target)) throw DesktopErrandWindows.Unavailable();
        var binding = previous is not null && previous.Observation == observation &&
            previous.Action == action && previous.Target == target ? previous.Binding : Guid.NewGuid();
        _prepared = new(Guid.NewGuid(), binding, observation, action, target, point);
        return new(_prepared.Id, binding, target);
    }

    internal async Task SendAsync(Guid frame, Guid position, DesktopErrandAction action, CancellationToken token)
    {
        var prepared = _prepared;
        _prepared = null;
        var observation = RequireFrame(frame);
        if (prepared is null || prepared.Id != position || prepared.Action != action || prepared.Observation != observation)
            throw new InvalidOperationException("The desktop action must be inspected again.");
        if ((prepared.Target.Effect == "clipboard" && (action.Kind is "click" or "double_click" || action.Key == "Enter")) ||
            (action.Key == "Control+Enter" && prepared.Target.App is not ("outlook" or "olk")) ||
            (action.Key == "Shift+Delete" && prepared.Target.App != "explorer"))
            throw DesktopErrandWindows.Unavailable();
        using var pending = CancellationTokenSource.CreateLinkedTokenSource(token, _lease.Token);
        pending.CancelAfter(TimeSpan.FromSeconds(2));
        var input = DesktopErrandInput.PreparedInput.Prepare(action, prepared.Point is { } p
            ? observation.Scene.Geometry.ToAbsolute(p.X, p.Y) : null, _marker);
        var current = await Task.Run(() => ReadTarget(observation, prepared.Point), pending.Token).WaitAsync(pending.Token);
        RequireFrame(frame);
        if (!DesktopErrandWindows.OnDefaultInputDesktop()) throw new DesktopErrandProtectedSurfaceException();
        if (!DesktopErrandBoundary.MaySend(prepared.Target, current) || DesktopErrandInput.HasHeldKeys() ||
            WindowsForeground() != observation.Focus.Window)
            throw DesktopErrandWindows.Unavailable();
        pending.Token.ThrowIfCancellationRequested();
        _observation = null;
        if (!input.Send())
        {
            Stop();
            throw new InvalidOperationException("Windows did not confirm the desktop input. Its outcome is unknown.");
        }
        if (prepared.Point is { } pixel) _cursorMark.MarkCursor(_monitorBounds, pixel.X, pixel.Y);
    }

    private void QueueLocalHandBack() => _dispatcher.Post(_ =>
    {
        if (_disposed || _stopped || !_human) return;
        try { HandBackLocally(); }
        catch (Exception error) when (error is InvalidOperationException or ArgumentException or
            System.ComponentModel.Win32Exception or System.Runtime.InteropServices.COMException)
        {
            System.Diagnostics.Trace.TraceWarning("Desktop errand hand-back was refused ({0}).", error.GetType().Name);
        }
    }, null);

    // Only physical input on the selected foreground window can hand back control.
    internal void HandBackLocally()
    {
        if (_stopped || !_human) throw DesktopErrandWindows.Unavailable();
        var scene = Observe();
        if (!scene.Layers.Any(layer => layer.Authorized && layer.Window == WindowsForeground()))
            throw DesktopErrandWindows.Unavailable();
        _monitorBounds = scene.Geometry.Monitor;
        _overlay.Present(scene.Geometry.Monitor, false, _identity.AppName);
        _lease.Dispose();
        _lease = new();
        _epoch++;
        _human = false;
    }

    internal void Stop()
    {
        _stopped = true;
        Invalidate();
        _overlay.Hide();
        _cursorMark.Hide();
    }

    internal void HandOver() => OnInput(DesktopErrandInputEffect.Takeover);

    private void OnInput(DesktopErrandInputEffect effect)
    {
        if (_stopped || effect == DesktopErrandInputEffect.None) return;
        if (effect == DesktopErrandInputEffect.Stop)
        {
            _stopped = true;
            Invalidate();
            _dispatcher.Post(_ =>
            {
                if (_disposed) return;
                _overlay.Hide();
                _cursorMark.Hide();
                _physicalStop();
            }, null);
        }
        else if (!_human)
        {
            _human = true;
            Invalidate();
            _dispatcher.Post(_ =>
            {
                if (!_disposed && !_stopped && _human)
                {
                    _cursorMark.Hide();
                    if (_overlay.IsCaptureExcluded) _overlay.Present(_monitorBounds, true);
                    else _overlay.Hide();
                }
            }, null);
        }
    }

    private void Invalidate()
    {
        _epoch++;
        _observation = null;
        _prepared = null;
        _lease.Cancel();
        _capture.AbortAndRelease();
    }

    private Observation RequireFrame(Guid frame)
    {
        RequireControl();
        var observation = _observation;
        if (observation is null || observation.Id != frame) throw new InvalidOperationException("A fresh desktop frame is required.");
        RequireSameScene(observation.Scene, observation.Epoch);
        return observation;
    }

    private void RequireControl()
    {
        if (_human || _stopped || _disposed || !_overlay.Visible || !_overlay.IsCaptureExcluded)
            throw DesktopErrandWindows.Unavailable();
    }

    private DesktopErrandWindows.Scene Observe() => DesktopErrandWindows.Observe(_root, _monitor, _identity);
    private static nint WindowsForeground() => DesktopErrandWindows.GetForegroundWindow();

    private void RequireSameScene(DesktopErrandWindows.Scene scene, long epoch)
    {
        RequireControl();
        var now = Observe();
        if (_epoch != epoch || !SameScene(scene, now) ||
            !now.Layers.Any(layer => layer.Authorized && layer.Window == WindowsForeground()))
            throw new InvalidOperationException("The desktop scene changed. A fresh frame is required.");
    }

    private static bool SameScene(DesktopErrandWindows.Scene observed, DesktopErrandWindows.Scene current) =>
        DesktopErrandBoundary.SameFrameGeometry(observed.Geometry, observed.WindowDpi, observed.Layers,
            current.Geometry, current.WindowDpi, current.Layers);

    private DesktopErrandTarget CheckFocus(DesktopErrandWindows.Scene scene)
    {
        nint foreground = WindowsForeground();
        if (!scene.Layers.Any(layer => layer.Window == foreground && layer.Authorized)) throw DesktopErrandWindows.Unavailable();
        var focus = DesktopErrandWindows.Describe(foreground, _identity, null);
        return DesktopErrandBoundary.MaySend(focus, focus) ? focus : throw DesktopErrandWindows.Unavailable();
    }

    private DesktopErrandTarget ReadTarget(Observation observation, (int X, int Y)? point)
    {
        var focus = CheckFocus(observation.Scene);
        if (!DesktopErrandBoundary.MaySend(observation.Focus, focus)) throw DesktopErrandWindows.Unavailable();
        if (point is not { } p) return focus;
        nint window = DesktopErrandBoundary.OwnerAt(p.X, p.Y, observation.Scene.Layers);
        if (window == 0) throw DesktopErrandWindows.Unavailable();
        return DesktopErrandWindows.Describe(window, _identity, point);
    }

    private static void CopyVisiblePixels(DesktopErrandGeometry geometry, DesktopErrandLayer layer,
        DesktopErrandPixels frame, nint[] owners, bool[] visible, byte[] output)
    {
        var (width, height) = geometry.FrameSize;
        for (int y = 0; y < height; y++)
        for (int x = 0; x < width; x++)
        {
            int pixel = y * width + x;
            if (owners[pixel] != layer.Window) continue;
            var (screenX, screenY) = geometry.ToScreen(x, y);
            int offset = ((screenY - layer.Bounds.Top) * frame.Width + screenX - layer.Bounds.Left) * 4;
            if (frame.Bgra[offset + 3] == 255)
            {
                visible[pixel] = true;
                frame.Bgra.AsSpan(offset, 4).CopyTo(output.AsSpan(pixel * 4, 4));
            }
        }
    }

    private static byte[] Encode(byte[] pixels, int width, int height)
    {
        using var bitmap = new Bitmap(width, height, PixelFormat.Format32bppArgb);
        var locked = bitmap.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
        try
        {
            for (int y = 0; y < height; y++)
                Marshal.Copy(pixels, y * width * 4, locked.Scan0 + y * locked.Stride, width * 4);
        }
        finally { bitmap.UnlockBits(locked); }
        using var output = new MemoryStream();
        bitmap.Save(output, ImageFormat.Png);
        return output.ToArray();
    }

    public void Dispose()
    {
        if (_disposed) return;
        Stop();
        _disposed = true;
        _hooks.Dispose();
        _cursorMark.Dispose();
        _overlay.Dispose();
        _lease.Dispose();
    }
}
