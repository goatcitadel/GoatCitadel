using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;
using Windows.Graphics.Imaging;
using WinRT;

namespace GoatCitadel.MissionControl.Windows.Services;

internal sealed record DesktopErrandPixels(int Width, int Height, byte[] Bgra) : IDisposable
{
    public void Dispose() => CryptographicOperations.ZeroMemory(Bgra);
}

// Carries forward frame acquisition and scrub/disposal from GoatCitadel HX-416 (287b4b5b0).
internal sealed class DesktopErrandWindowCapture
{
    private const int MaximumSourceDimension = 8192;
    private const long MaximumSourcePixels = 16_777_216;
    private const long MaximumRawBytes = MaximumSourcePixels * 4;

    private const uint D3D11CreateDeviceBgraSupport = 0x20;
    private const uint D3D11SdkVersion = 7;
    private const int D3DDriverTypeHardware = 1;
    private static readonly Guid GraphicsCaptureItemInterfaceId = new("79C3F95B-31F7-4EC2-A464-632EF5D30760");
    private static readonly Guid DxgiDeviceInterfaceId = new("54EC77FA-1377-44E6-8C32-88FD5F44C84C");

    private readonly object _sync = new();
    private CancellationTokenSource? _activeCapture;

    public async ValueTask<DesktopErrandPixels> CaptureWindowAsync(
        nint hwnd,
        int expectedWidth,
        int expectedHeight,
        CancellationToken cancellationToken)
    {
        if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 19_041) ||
            !GraphicsCaptureSession.IsSupported() ||
            hwnd == 0)
        {
            throw new InvalidOperationException("Windows desktop capture is unavailable.");
        }

        ValidateSource(expectedWidth, expectedHeight);
        using var linkedCancellation = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        linkedCancellation.CancelAfter(TimeSpan.FromSeconds(5));
        lock (_sync)
        {
            if (_activeCapture is not null)
            {
                throw new InvalidOperationException("Windows desktop capture is unavailable.");
            }

            _activeCapture = linkedCancellation;
        }

        try
        {
            GraphicsCaptureItem item = CreateItemForExactWindow(hwnd);
            if (item.Size.Width != expectedWidth || item.Size.Height != expectedHeight)
            {
                throw new InvalidOperationException("Desktop capture bounds changed.");
            }

            using IDirect3DDevice device = CreateHardwareDevice();
            using Direct3D11CaptureFramePool framePool = Direct3D11CaptureFramePool.CreateFreeThreaded(
                device,
                DirectXPixelFormat.B8G8R8A8UIntNormalized,
                1,
                item.Size);
            using GraphicsCaptureSession session = framePool.CreateCaptureSession(item);
            session.IsCursorCaptureEnabled = false;

            using Direct3D11CaptureFrame frame = await AwaitFirstFrameAsync(
                    framePool,
                    session,
                    linkedCancellation.Token)
                .ConfigureAwait(false);
            if (frame.ContentSize.Width != expectedWidth ||
                frame.ContentSize.Height != expectedHeight ||
                item.Size.Width != expectedWidth ||
                item.Size.Height != expectedHeight)
            {
                throw new InvalidOperationException("Desktop capture bounds changed.");
            }

            Task<SoftwareBitmap> copyTask = SoftwareBitmap
                .CreateCopyFromSurfaceAsync(frame.Surface, BitmapAlphaMode.Premultiplied)
                .AsTask();
            SoftwareBitmap bitmap;
            try
            {
                bitmap = await copyTask.WaitAsync(linkedCancellation.Token).ConfigureAwait(false);
            }
            catch
            {
                _ = copyTask.ContinueWith(
                    static completed =>
                    {
                        if (completed.Status == TaskStatus.RanToCompletion)
                        {
                            ScrubAndDispose(completed.Result);
                        }
                    },
                    CancellationToken.None,
                    TaskContinuationOptions.ExecuteSynchronously,
                    TaskScheduler.Default);
                throw;
            }

            try
            {
                if (bitmap.BitmapPixelFormat != BitmapPixelFormat.Bgra8 ||
                    bitmap.PixelWidth != expectedWidth ||
                    bitmap.PixelHeight != expectedHeight)
                {
                    throw new InvalidOperationException("Windows desktop capture is unavailable.");
                }

                return ReadBack(bitmap, expectedWidth, expectedHeight);
            }
            finally
            {
                ScrubAndDispose(bitmap);
            }
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            throw new InvalidOperationException("Windows desktop capture is unavailable.");
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        finally
        {
            lock (_sync)
            {
                if (ReferenceEquals(_activeCapture, linkedCancellation))
                {
                    _activeCapture = null;
                }
            }
        }
    }

    public void AbortAndRelease()
    {
        CancellationTokenSource? active;
        lock (_sync)
        {
            active = _activeCapture;
        }

        try
        {
            active?.Cancel();
        }
        catch (ObjectDisposedException)
        {
            // A capture that won settlement owns disposal. A late abort is inert.
        }
    }

    private static async Task<Direct3D11CaptureFrame> AwaitFirstFrameAsync(
        Direct3D11CaptureFramePool framePool,
        GraphicsCaptureSession session,
        CancellationToken cancellationToken)
    {
        var completion = new TaskCompletionSource<Direct3D11CaptureFrame>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        int terminal = 0;

        void OnFrameArrived(Direct3D11CaptureFramePool sender, object args)
        {
            _ = args;
            Direct3D11CaptureFrame? frame = null;
            try
            {
                frame = sender.TryGetNextFrame();
                if (frame is null)
                {
                    return;
                }

                if (Interlocked.CompareExchange(ref terminal, 1, 0) == 0)
                {
                    if (!completion.TrySetResult(frame))
                    {
                        frame.Dispose();
                    }

                    frame = null;
                }
            }
            catch (Exception error)
            {
                if (Interlocked.CompareExchange(ref terminal, 1, 0) == 0)
                {
                    completion.TrySetException(new InvalidOperationException("The first exact capture frame failed.", error));
                }
            }
            finally
            {
                frame?.Dispose();
            }
        }

        framePool.FrameArrived += OnFrameArrived;
        using CancellationTokenRegistration registration = cancellationToken.Register(() =>
        {
            if (Interlocked.CompareExchange(ref terminal, 1, 0) == 0)
            {
                completion.TrySetCanceled(cancellationToken);
            }
        });
        try
        {
            session.StartCapture();
            return await completion.Task.ConfigureAwait(false);
        }
        finally
        {
            framePool.FrameArrived -= OnFrameArrived;
        }
    }

    private static GraphicsCaptureItem CreateItemForExactWindow(nint hwnd)
    {
        using IObjectReference activationFactory = ActivationFactory.Get(
            "Windows.Graphics.Capture.GraphicsCaptureItem");
        IGraphicsCaptureItemInterop interop = activationFactory.AsInterface<IGraphicsCaptureItemInterop>();
        Guid interfaceId = GraphicsCaptureItemInterfaceId;
        int result = interop.CreateForWindow(hwnd, ref interfaceId, out nint itemPointer);
        Marshal.ThrowExceptionForHR(result);
        if (itemPointer == 0)
        {
            throw new InvalidOperationException("Windows desktop capture is unavailable.");
        }

        try
        {
            return MarshalInterface<GraphicsCaptureItem>.FromAbi(itemPointer);
        }
        finally
        {
            Marshal.Release(itemPointer);
        }
    }

    private static IDirect3DDevice CreateHardwareDevice()
    {
        int result = D3D11CreateDevice(
            nint.Zero,
            D3DDriverTypeHardware,
            nint.Zero,
            D3D11CreateDeviceBgraSupport,
            nint.Zero,
            0,
            D3D11SdkVersion,
            out nint nativeDevice,
            out _,
            out nint immediateContext);
        Marshal.ThrowExceptionForHR(result);
        if (nativeDevice == 0)
        {
            throw new InvalidOperationException("Windows desktop capture is unavailable.");
        }

        if (immediateContext != 0)
        {
            Marshal.Release(immediateContext);
        }

        nint dxgiDevice = 0;
        nint inspectableDevice = 0;
        try
        {
            Guid dxgiInterfaceId = DxgiDeviceInterfaceId;
            Marshal.ThrowExceptionForHR(Marshal.QueryInterface(nativeDevice, in dxgiInterfaceId, out dxgiDevice));
            Marshal.ThrowExceptionForHR(CreateDirect3D11DeviceFromDxgiDevice(dxgiDevice, out inspectableDevice));
            if (inspectableDevice == 0)
            {
                throw new InvalidOperationException("Windows desktop capture is unavailable.");
            }

            return MarshalInterface<IDirect3DDevice>.FromAbi(inspectableDevice);
        }
        finally
        {
            if (inspectableDevice != 0)
            {
                Marshal.Release(inspectableDevice);
            }

            if (dxgiDevice != 0)
            {
                Marshal.Release(dxgiDevice);
            }

            Marshal.Release(nativeDevice);
        }
    }

    private static DesktopErrandPixels ReadBack(
        SoftwareBitmap bitmap,
        int expectedWidth,
        int expectedHeight)
    {
        using BitmapBuffer buffer = bitmap.LockBuffer(BitmapBufferAccessMode.ReadWrite);
        using global::Windows.Foundation.IMemoryBufferReference reference = buffer.CreateReference();
        var access = reference.As<IMemoryBufferByteAccess>();
        Marshal.ThrowExceptionForHR(access.GetBuffer(out nint data, out uint capacity));
        byte[]? destination = null;
        byte[]? row = null;
        try
        {
            BitmapPlaneDescription plane = buffer.GetPlaneDescription(0);
            long rowBytes = checked((long)expectedWidth * 4);
            long finalByte = checked((long)plane.StartIndex + checked((long)(expectedHeight - 1) * plane.Stride) + rowBytes);
            if (data == 0 ||
                plane.Width != expectedWidth ||
                plane.Height != expectedHeight ||
                plane.StartIndex < 0 ||
                plane.Stride < rowBytes ||
                capacity == 0 ||
                capacity > MaximumRawBytes ||
                finalByte > capacity ||
                finalByte > MaximumRawBytes)
            {
                throw new InvalidOperationException("Windows desktop capture is unavailable.");
            }

            destination = GC.AllocateUninitializedArray<byte>(checked((int)checked(rowBytes * expectedHeight)));
            row = GC.AllocateUninitializedArray<byte>(checked((int)rowBytes));
            for (int y = 0; y < expectedHeight; y++)
            {
                int sourceOffset = checked(plane.StartIndex + checked(y * plane.Stride));
                Marshal.Copy(nint.Add(data, sourceOffset), row, 0, row.Length);
                row.CopyTo(destination, checked(y * row.Length));
            }

            var owned = new DesktopErrandPixels(expectedWidth, expectedHeight, destination);
            destination = null;
            return owned;
        }
        finally
        {
            if (destination is not null)
            {
                CryptographicOperations.ZeroMemory(destination);
            }

            if (row is not null)
            {
                CryptographicOperations.ZeroMemory(row);
            }

            ScrubNativeBuffer(data, capacity);
        }
    }

    private static void ScrubAndDispose(SoftwareBitmap bitmap)
    {
        try
        {
            using BitmapBuffer buffer = bitmap.LockBuffer(BitmapBufferAccessMode.ReadWrite);
            using global::Windows.Foundation.IMemoryBufferReference reference = buffer.CreateReference();
            var access = reference.As<IMemoryBufferByteAccess>();
            if (access.GetBuffer(out nint data, out uint capacity) >= 0)
            {
                ScrubNativeBuffer(data, capacity);
            }
        }
        catch
        {
            // Cleanup is best effort after the caller already lost authority.
        }
        finally
        {
            bitmap.Dispose();
        }
    }

    internal static void ScrubNativeBuffer(nint data, uint capacity)
    {
        if (data == 0 || capacity == 0)
        {
            return;
        }

        byte[] zeros = new byte[Math.Min(64 * 1024U, capacity)];
        try
        {
            uint offset = 0;
            uint remaining = capacity;
            while (remaining > 0)
            {
                int count = checked((int)Math.Min((uint)zeros.Length, remaining));
                nint destination = checked(data + (nint)offset);
                Marshal.Copy(zeros, 0, destination, count);
                offset = checked(offset + (uint)count);
                remaining -= (uint)count;
            }
        }
        finally
        {
            CryptographicOperations.ZeroMemory(zeros);
        }
    }

    private static void ValidateSource(int width, int height)
    {
        long pixels;
        long bytes;
        try
        {
            pixels = checked((long)width * height);
            bytes = checked(pixels * 4);
        }
        catch (OverflowException)
        {
            throw new InvalidOperationException("Windows desktop capture is unavailable.");
        }

        if (width is < 1 or > MaximumSourceDimension ||
            height is < 1 or > MaximumSourceDimension ||
            pixels > MaximumSourcePixels ||
            bytes > MaximumRawBytes)
        {
            throw new InvalidOperationException("Windows desktop capture is unavailable.");
        }
    }

    [ComImport]
    [Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IGraphicsCaptureItemInterop
    {
        [PreserveSig]
        int CreateForWindow(nint window, ref Guid interfaceId, out nint result);

        [PreserveSig]
        int ReservedSecondFactorySlot(nint selector, ref Guid interfaceId, out nint result);
    }

    [ComImport]
    [Guid("5B0D3235-4DBA-4D44-865E-8F1D0E4FD04D")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMemoryBufferByteAccess
    {
        [PreserveSig]
        int GetBuffer(out nint buffer, out uint capacity);
    }

    [DllImport("d3d11.dll")]
    private static extern int D3D11CreateDevice(
        nint adapter,
        int driverType,
        nint software,
        uint flags,
        nint featureLevels,
        uint featureLevelCount,
        uint sdkVersion,
        out nint device,
        out uint featureLevel,
        out nint immediateContext);

    [DllImport("d3d11.dll", EntryPoint = "CreateDirect3D11DeviceFromDXGIDevice")]
    private static extern int CreateDirect3D11DeviceFromDxgiDevice(nint dxgiDevice, out nint graphicsDevice);
}
