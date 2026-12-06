using System.Buffers.Binary;
using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

namespace GoatCitadel.MissionControl.Windows.Services;

/// <summary>A single, locally authorized errand pipe. The caller owns activation and local consent.</summary>
internal sealed class DesktopErrandHost : IDisposable
{
    private const int MaxCommandBytes = 8 * 1024;
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private static readonly SemaphoreSlim ActiveErrand = new(1, 1);
    private CancellationTokenSource? _localStop;
    private DesktopErrandDriver? _driver;
    private bool _disposed;
    private bool _started;

    private sealed record Request(Guid Session, long Sequence, string Operation, byte[]? Secret = null,
        Guid FrameId = default, Guid InspectionId = default, DesktopErrandAction? Action = null);
    private sealed record Reply(string Status, Guid FrameId = default, int Width = 0, int Height = 0, int Dpi = 0,
        int PngBytes = 0, Guid InspectionId = default, string? Role = null, int ProcessId = 0,
        bool? IsPassword = null, bool? Elevated = null, Guid Binding = default, string? App = null, string? Effect = null,
        Guid MonitorId = default, long LeaseEpoch = 0);

    internal static string PipeName(Guid session, int windowsSession) =>
        $"GoatCitadel.DesktopErrand.1.{windowsSession}.{session:N}";

    // Start on the local UI context only after the operator has selected the app and monitor.
    // The caller transfers its per-launch bootstrap secret to this method.
    internal async Task RunAsync(Guid session, Process gateway, DesktopErrandWindows.ConsentTarget target,
        byte[] bootstrapSecret, CancellationToken cancellationToken)
    {
        using var localStop = new CancellationTokenSource();
        using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, localStop.Token);
        if (_started || _disposed || !ActiveErrand.Wait(0))
        {
            CryptographicOperations.ZeroMemory(bootstrapSecret);
            throw new InvalidOperationException("A desktop errand is already active or unavailable.");
        }
        _started = true;
        _localStop = localStop;
        try
        {
            if (SynchronizationContext.Current is null || !DesktopErrandWindows.IsNonElevatedInteractive())
                throw DesktopErrandWindows.Unavailable();
            using var self = Process.GetCurrentProcess();
            int windowsSession = self.SessionId;
            int expectedPid = gateway.Id;
            long expectedStart = gateway.StartTime.ToFileTimeUtc();
            if (gateway.SessionId != windowsSession) throw DesktopErrandWindows.Unavailable();
            using var admission = new DesktopErrandPipeAdmission(bootstrapSecret, session, expectedPid, windowsSession);
            CryptographicOperations.ZeroMemory(bootstrapSecret);
            lifetime.CancelAfter(TimeSpan.FromMinutes(20));
            using var pipe = new NamedPipeServerStream(PipeName(session, windowsSession), PipeDirection.InOut, 1,
                PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly | PipeOptions.FirstPipeInstance);
            using (var handshake = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token))
            {
                handshake.CancelAfter(TimeSpan.FromSeconds(15));
                try
                {
                    await pipe.WaitForConnectionAsync(handshake.Token);
                    if (!GetNamedPipeClientProcessId(pipe.SafePipeHandle, out uint clientPid) || clientPid != expectedPid)
                        return;
                    using var client = Process.GetProcessById(checked((int)clientPid));
                    if (client.StartTime.ToFileTimeUtc() != expectedStart || client.SessionId != windowsSession) return;
                    var hello = await ReadAsync(pipe, handshake.Token);
                    if (hello.Secret is not { } secret) return;
                    try
                    {
                        if (hello.Operation != "hello" || hello.Sequence != 0 ||
                            !admission.Authenticate(secret, hello.Session, client.Id, client.SessionId)) return;
                    }
                    finally { CryptographicOperations.ZeroMemory(secret); }
                }
                catch (OperationCanceledException error) when (handshake.IsCancellationRequested && error.CancellationToken == handshake.Token)
                {
                    return;
                }
            }

            using var driver = new DesktopErrandDriver(target, localStop.Cancel);
            _driver = driver;
            await WriteReplyAsync(pipe, new("active"), lifetime.Token);
            while (!lifetime.IsCancellationRequested)
            {
                var request = await ReadAsync(pipe, lifetime.Token);
                if (request.Secret is { } suppliedAgain)
                {
                    CryptographicOperations.ZeroMemory(suppliedAgain);
                    return;
                }
                if (!admission.Accept(request.Session, request.Sequence)) return;
                if (request.Operation == "stop")
                {
                    driver.Stop();
                    await WriteReplyAsync(pipe, new("stopped"), lifetime.Token);
                    return;
                }
                await HandleAsync(pipe, driver, request, lifetime.Token);
                if (driver.Status == "stopped") return;
            }
        }
        catch (OperationCanceledException error) when (cancellationToken.IsCancellationRequested || localStop.IsCancellationRequested ||
            (lifetime.IsCancellationRequested && error.CancellationToken == lifetime.Token))
        {
            // An owned lifetime ends the connection and retires the driver.
        }
        catch (EndOfStreamException)
        {
            // The connected peer closed the pipe. The driver is retired by the using scope.
            return;
        }
        finally
        {
            CryptographicOperations.ZeroMemory(bootstrapSecret);
            _driver = null;
            _localStop = null;
            ActiveErrand.Release();
        }
    }

    internal void HandBackLocally() => (_driver ?? throw DesktopErrandWindows.Unavailable()).HandBackLocally();

    private static async Task HandleAsync(Stream pipe, DesktopErrandDriver driver, Request request, CancellationToken token)
    {
        if (request.Operation == "handover") driver.HandOver();
        if (request.Operation is "status" or "handover" || driver.Status != "active")
        {
            await WriteReplyAsync(pipe, new(driver.Status), token);
            return;
        }

        using var operation = CancellationTokenSource.CreateLinkedTokenSource(token, driver.LeaseToken);
        Reply reply;
        DesktopErrandFrame? frame = null;
        try
        {
            switch (request.Operation)
            {
                case "capture":
                    frame = await driver.CaptureAsync(request.FrameId, operation.Token);
                    reply = new(frame.Png is null ? "unchanged" : "captured", frame.Id, frame.Width, frame.Height,
                        frame.Dpi, frame.Png?.Length ?? 0, MonitorId: frame.MonitorId, LeaseEpoch: frame.LeaseEpoch);
                    break;
                case "inspect" when request.Action is { } action:
                    var result = await driver.InspectAsync(request.FrameId, action, operation.Token);
                    reply = new("inspected", InspectionId: result.Id, Role: result.Target.Role,
                        ProcessId: result.Target.ProcessId, IsPassword: result.Target.IsPassword, Elevated: result.Target.Elevated,
                        Binding: result.Binding, App: result.Target.App, Effect: result.Target.Effect);
                    break;
                case "input" when request.Action is { } action:
                    await driver.SendAsync(request.FrameId, request.InspectionId, action, operation.Token);
                    reply = new("sent");
                    break;
                default:
                    reply = new("unsupported");
                    break;
            }
        }
        catch (DesktopErrandProtectedSurfaceException)
        {
            driver.HandOver();
            reply = new("protected_surface");
        }
        catch (OperationCanceledException) when (!token.IsCancellationRequested)
        {
            reply = new(driver.Status == "active" ? "unavailable" : driver.Status);
        }
        catch (Exception error) when (error is InvalidOperationException or ArgumentException or
            System.ComponentModel.Win32Exception or UnauthorizedAccessException or COMException)
        {
            reply = new(driver.Status == "stopped" && request.Operation == "input" ? "outcome_unknown" : "unavailable");
        }

        if (frame is null)
        {
            await WriteReplyAsync(pipe, reply, token);
            return;
        }
        try
        {
            // Once a frame header is written, cancel by closing the pipe, never by appending another reply.
            await WriteReplyAsync(pipe, reply, operation.Token);
            if (frame.Png is { } png) await pipe.WriteAsync(png, operation.Token);
        }
        catch (OperationCanceledException error) when (token.IsCancellationRequested && error.CancellationToken == operation.Token)
        {
            throw new OperationCanceledException(token);
        }
        finally { if (frame.Png is { } png) CryptographicOperations.ZeroMemory(png); }
    }

    private static async Task<Request> ReadAsync(Stream pipe, CancellationToken token)
    {
        var header = new byte[4];
        await pipe.ReadExactlyAsync(header, token);
        int length = BinaryPrimitives.ReadInt32LittleEndian(header);
        if (length is < 1 or > MaxCommandBytes) throw new InvalidDataException("Invalid desktop errand message size.");
        byte[] data = new byte[length];
        try
        {
            await pipe.ReadExactlyAsync(data, token);
            return JsonSerializer.Deserialize<Request>(data, Json) ?? throw new InvalidDataException("Invalid desktop errand message.");
        }
        finally { CryptographicOperations.ZeroMemory(data); }
    }

    private static async Task WriteReplyAsync(Stream pipe, Reply reply, CancellationToken token)
    {
        byte[] data = JsonSerializer.SerializeToUtf8Bytes(reply, Json);
        var header = new byte[4];
        BinaryPrimitives.WriteInt32LittleEndian(header, data.Length);
        await pipe.WriteAsync(header, token);
        await pipe.WriteAsync(data, token);
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _localStop?.Cancel();
    }

    [DllImport("kernel32.dll")] private static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint processId);
}
