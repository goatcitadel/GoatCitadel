using System.Buffers.Binary;
using System.Diagnostics;
using System.IO.Pipes;
using System.Security.Principal;
using System.Text.Json;

namespace GoatCitadel.MissionControl.Windows.Services;

internal static class ChromeShareHost
{
    internal const string ExtensionOrigin = "chrome-extension://bimnklpllhcbciilhblnjgfpcgihklip/";
    internal const string MessageType = "goatcitadel.chrome-share";
    private const int MaxFrameBytes = 128 * 1024;
    private const int MaxAttachmentLength = 19_000;
    private const int ListenerCount = 2;
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    internal sealed record Capture(int Version, Guid Id, string? Attachment, string? Purpose = null)
    {
        internal bool IsErrandRead => Purpose == "errand-read";
    }
    private sealed record Reply(string Status);

    // Windows may run several interactive sessions for one account. Keep the handoff on this desktop.
    private static string PipeName
    {
        get
        {
            using var identity = WindowsIdentity.GetCurrent();
            using var process = Process.GetCurrentProcess();
            return $"GoatCitadel.ChromeShare.1.{identity.User!.Value}.{process.SessionId}";
        }
    }

    internal static bool TryRun(string[] args)
    {
        if (args.Length == 0 || !args[0].StartsWith("chrome-extension://", StringComparison.Ordinal)) return false;
        if (args.Length == 2 && args[0] == ExtensionOrigin && args[1].StartsWith("--parent-window=", StringComparison.Ordinal)
            && ulong.TryParse(args[1].AsSpan("--parent-window=".Length), out _))
        {
            RunAsync().GetAwaiter().GetResult();
        }
        return true;
    }

    private static async Task RunAsync()
    {
        using var input = Console.OpenStandardInput();
        using var output = Console.OpenStandardOutput();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var status = "unavailable";
        try
        {
            var capture = await ReadCaptureAsync(input, timeout.Token);
            if (capture is not null)
            {
                using var pipe = new NamedPipeClientStream(".", PipeName, PipeDirection.InOut,
                    PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
                try
                {
                    await pipe.ConnectAsync(500, timeout.Token);
                }
                catch (TimeoutException)
                {
                    if (Environment.ProcessPath is not { } executable) return;
                    using var app = Process.Start(new ProcessStartInfo(executable) { UseShellExecute = true });
                    await pipe.ConnectAsync(14_000, timeout.Token);
                }
                await WriteAsync(pipe, capture, timeout.Token);
                var response = await ReadAsync<Reply>(pipe, timeout.Token);
                if (response is { Status: "received" or "busy" }) status = response.Status;
                if (capture.IsErrandRead && status == "received")
                {
                    await WriteAsync(output, new Reply(status), timeout.Token);
                    using var lifetime = new CancellationTokenSource(TimeSpan.FromSeconds(70));
                    var command = await ReadAsync<Reply>(pipe, lifetime.Token);
                    if (command?.Status == "read")
                    {
                        await WriteAsync(output, command, lifetime.Token);
                        var observed = await ReadAsync<Capture>(input, lifetime.Token);
                        await WriteAsync(pipe, observed, lifetime.Token);
                    }
                    return;
                }
            }
        }
        catch (Exception error) when (error is IOException or TimeoutException or OperationCanceledException
            or JsonException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
        {
            // This process uses stdout exclusively for the Chrome native messaging protocol.
            Trace.TraceWarning("Chrome share request ended ({0}).", error.GetType().Name);
        }

        try { await WriteAsync(output, new Reply(status), timeout.Token); }
        catch (Exception error) when (error is IOException or OperationCanceledException)
        {
            Trace.TraceWarning("Chrome share host could not send its reply ({0}).", error.GetType().Name);
        }
    }

    internal static Task ListenAsync(
        Func<Capture, CancellationToken, Task<string>> receive,
        Func<Capture, CancellationToken, Task<bool>> waitForRead,
        Func<Capture, string?, Task> finishRead,
        CancellationToken stopping) => ListenAsync(PipeName, receive, waitForRead, finishRead, stopping);

    internal static async Task ListenAsync(
        string pipeName,
        Func<Capture, CancellationToken, Task<string>> receive,
        Func<Capture, CancellationToken, Task<bool>> waitForRead,
        Func<Capture, string?, Task> finishRead,
        CancellationToken stopping)
    {
        using var listeners = CancellationTokenSource.CreateLinkedTokenSource(stopping);
        await Task.WhenAll(ListenOnPipeAsync(PipeOptions.FirstPipeInstance), ListenOnPipeAsync(PipeOptions.None));

        async Task ListenOnPipeAsync(PipeOptions firstInstance)
        {
            var cancellation = listeners.Token;
            try
            {
                while (!cancellation.IsCancellationRequested)
                {
                    // Keep a second instance available to return busy during an active errand.
                    using var pipe = new NamedPipeServerStream(pipeName, PipeDirection.InOut, ListenerCount,
                        PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly | firstInstance);
                    firstInstance = PipeOptions.None;
                    try
                    {
                        await pipe.WaitForConnectionAsync(cancellation);
                        await HandleConnectionAsync(pipe, receive, waitForRead, finishRead, cancellation);
                    }
                    catch (OperationCanceledException) when (cancellation.IsCancellationRequested)
                    {
                        return;
                    }
                    catch (Exception error) when (error is IOException or OperationCanceledException or JsonException)
                    {
                        Trace.TraceWarning("Chrome share pipe request ended ({0}).", error.GetType().Name);
                    }
                }
            }
            finally
            {
                // If one listener cannot continue, release its sibling before propagating the failure.
                await listeners.CancelAsync();
            }
        }
    }

    private static async Task HandleConnectionAsync(
        Stream pipe,
        Func<Capture, CancellationToken, Task<string>> receive,
        Func<Capture, CancellationToken, Task<bool>> waitForRead,
        Func<Capture, string?, Task> finishRead,
        CancellationToken stopping)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(stopping);
        timeout.CancelAfter(TimeSpan.FromSeconds(3));
        var capture = await ReadCaptureAsync(pipe, timeout.Token);
        var status = capture is null ? "unavailable" : await receive(capture, timeout.Token);
        if (capture is not { IsErrandRead: true } || status != "received")
        {
            await WriteAsync(pipe, new Reply(status), timeout.Token);
            return;
        }

        string? attachment = null;
        try
        {
            await WriteAsync(pipe, new Reply(status), timeout.Token);
            using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(stopping);
            lifetime.CancelAfter(TimeSpan.FromSeconds(60));
            if (!await waitForRead(capture, lifetime.Token)) return;

            await WriteAsync(pipe, new Reply("read"), lifetime.Token);
            var observed = await ReadAsync<Capture>(pipe, lifetime.Token);
            if (observed is { Version: 1, Purpose: "errand-result" }
                && observed.Id == capture.Id && IsValidAttachment(observed.Attachment))
                attachment = observed.Attachment;
        }
        finally { await finishRead(capture, attachment); }
    }

    internal static async Task<Capture?> ReadCaptureAsync(Stream stream, CancellationToken cancellationToken)
    {
        var capture = await ReadAsync<Capture>(stream, cancellationToken);
        if (capture is not { Version: 1 } || capture.Id == Guid.Empty) return null;
        return capture.Purpose switch
        {
            null when IsValidAttachment(capture.Attachment) => capture,
            "errand-read" when capture.Attachment is null => capture,
            _ => null
        };
    }

    private static bool IsValidAttachment(string? value) =>
        value is { Length: > 0 and <= MaxAttachmentLength } && !string.IsNullOrWhiteSpace(value);

    private static async Task<T?> ReadAsync<T>(Stream stream, CancellationToken cancellationToken)
    {
        var header = new byte[sizeof(int)];
        await stream.ReadExactlyAsync(header, cancellationToken);
        var size = BinaryPrimitives.ReadInt32LittleEndian(header);
        if (size <= 0 || size > MaxFrameBytes) return default;
        var data = new byte[size];
        await stream.ReadExactlyAsync(data, cancellationToken);
        return JsonSerializer.Deserialize<T>(data, Json);
    }

    internal static async Task WriteAsync<T>(Stream stream, T value, CancellationToken cancellationToken)
    {
        var data = JsonSerializer.SerializeToUtf8Bytes(value, Json);
        if (data.Length > MaxFrameBytes) throw new IOException("Chrome share frame exceeds its size limit.");
        var header = new byte[sizeof(int)];
        BinaryPrimitives.WriteInt32LittleEndian(header, data.Length);
        await stream.WriteAsync(header, cancellationToken);
        await stream.WriteAsync(data, cancellationToken);
        await stream.FlushAsync(cancellationToken);
    }
}
