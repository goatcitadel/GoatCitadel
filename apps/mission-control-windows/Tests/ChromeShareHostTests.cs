using System.Buffers.Binary;
using System.IO.Pipes;
using System.Text.Json;
using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace GoatCitadel.MissionControl.Windows.Tests;

[TestClass]
public sealed class ChromeShareHostTests
{
    [TestMethod]
    public async Task FramedCapturePreservesExactUnicodeAttachment()
    {
        var capture = new ChromeShareHost.Capture(1, Guid.NewGuid(), "Source: https://example.test/\n\nこんにちは 🐐");
        using var stream = new MemoryStream();
        await ChromeShareHost.WriteAsync(stream, capture, CancellationToken.None);
        Assert.AreEqual(stream.Length - 4, (long)BinaryPrimitives.ReadInt32LittleEndian(stream.ToArray()));
        stream.Position = 0;
        Assert.AreEqual(capture, await ChromeShareHost.ReadCaptureAsync(stream, CancellationToken.None));
    }

    [DataTestMethod]
    [DataRow(0, false, "Text")]
    [DataRow(1, true, "Text")]
    [DataRow(1, false, "   ")]
    public async Task RejectsInvalidCaptures(int version, bool useEmptyId, string content)
    {
        var capture = new ChromeShareHost.Capture(version, useEmptyId ? Guid.Empty : Guid.NewGuid(), content);
        using var stream = new MemoryStream();
        await ChromeShareHost.WriteAsync(stream, capture, CancellationToken.None);
        stream.Position = 0;
        Assert.IsNull(await ChromeShareHost.ReadCaptureAsync(stream, CancellationToken.None));
    }

    [TestMethod]
    public async Task RejectsOversizedFramesBeforeReadingPayload()
    {
        var header = new byte[4];
        BinaryPrimitives.WriteInt32LittleEndian(header, 128 * 1024 + 1);
        using var stream = new FrameHeaderOnlyStream(header);
        Assert.IsNull(await ChromeShareHost.ReadCaptureAsync(stream, CancellationToken.None));
    }

    private sealed class FrameHeaderOnlyStream(byte[] header) : MemoryStream(header, writable: false)
    {
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            Assert.IsTrue(buffer.Length <= Length - Position, "An oversized frame must never request payload bytes.");
            return base.ReadAsync(buffer, cancellationToken);
        }
    }

    [TestMethod]
    public async Task ChromeReadOfferContainsNoPageContent()
    {
        using var stream = new MemoryStream();
        var offer = new ChromeShareHost.Capture(1, Guid.NewGuid(), null, "errand-read");
        await ChromeShareHost.WriteAsync(stream, offer, CancellationToken.None);
        stream.Position = 0;
        Assert.AreEqual(offer, await ChromeShareHost.ReadCaptureAsync(stream, CancellationToken.None));
        stream.SetLength(0);
        stream.Position = 0;
        await ChromeShareHost.WriteAsync(stream, offer with { Attachment = "premature content" }, CancellationToken.None);
        stream.Position = 0;
        Assert.IsNull(await ChromeShareHost.ReadCaptureAsync(stream, CancellationToken.None));
    }

    [TestMethod]
    public async Task DisconnectedErrandIsFinishedEvenWhenItsAcknowledgementCannotBeSent()
    {
        var name = $"GoatCitadel.ChromeShare.Test.{Guid.NewGuid()}";
        using var stopping = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        using var client = ConnectableClient(name);
        var capture = new ChromeShareHost.Capture(1, Guid.NewGuid(), null, "errand-read");
        var written = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finished = new TaskCompletionSource<(Guid Id, string? Attachment)>(TaskCreationOptions.RunContinuationsAsynchronously);
        var requestedRead = false;
        var listener = ChromeShareHost.ListenAsync(name,
            async (_, cancellation) =>
            {
                await written.Task.WaitAsync(cancellation);
                client.Dispose();
                return "received";
            },
            (_, _) =>
            {
                requestedRead = true;
                return Task.FromResult(false);
            },
            (received, attachment) =>
            {
                finished.SetResult((received.Id, attachment));
                return Task.CompletedTask;
            },
            stopping.Token);
        try
        {
            await client.ConnectAsync(stopping.Token);
            await ChromeShareHost.WriteAsync(client, capture, stopping.Token);
            written.SetResult();
            var outcome = await finished.Task.WaitAsync(stopping.Token);
            Assert.AreEqual(capture.Id, outcome.Id);
            Assert.IsNull(outcome.Attachment);
            Assert.IsFalse(requestedRead);
        }
        finally
        {
            await stopping.CancelAsync();
            await listener;
        }
    }

    [TestMethod]
    public async Task ActiveErrandAllowsAnotherShareToReceiveBusyThenFinishesTheOriginalRead()
    {
        var name = $"GoatCitadel.ChromeShare.Test.{Guid.NewGuid()}";
        using var stopping = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        using var first = ConnectableClient(name);
        using var second = ConnectableClient(name);
        var capture = new ChromeShareHost.Capture(1, Guid.NewGuid(), null, "errand-read");
        var waiting = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var allowRead = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var finished = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var listener = ChromeShareHost.ListenAsync(name,
            (received, _) => Task.FromResult(received.Id == capture.Id ? "received" : "busy"),
            (_, cancellation) =>
            {
                waiting.SetResult();
                return allowRead.Task.WaitAsync(cancellation);
            },
            (_, attachment) =>
            {
                finished.SetResult(attachment);
                return Task.CompletedTask;
            },
            stopping.Token);
        try
        {
            await first.ConnectAsync(stopping.Token);
            await ChromeShareHost.WriteAsync(first, capture, stopping.Token);
            Assert.AreEqual("received", await ReadStatusAsync(first, stopping.Token));
            await waiting.Task.WaitAsync(stopping.Token);

            await second.ConnectAsync(stopping.Token);
            var otherCapture = new ChromeShareHost.Capture(1, Guid.NewGuid(), "Another tab");
            await ChromeShareHost.WriteAsync(second, otherCapture, stopping.Token);
            Assert.AreEqual("busy", await ReadStatusAsync(second, stopping.Token));
            Assert.IsFalse(finished.Task.IsCompleted);

            allowRead.SetResult(true);
            Assert.AreEqual("read", await ReadStatusAsync(first, stopping.Token));
            await ChromeShareHost.WriteAsync(first, capture with { Purpose = "errand-result", Attachment = "Result" }, stopping.Token);
            Assert.AreEqual("Result", await finished.Task.WaitAsync(stopping.Token));
        }
        finally
        {
            await stopping.CancelAsync();
            await listener;
        }
    }

    private static NamedPipeClientStream ConnectableClient(string name) =>
        new(".", name, PipeDirection.InOut, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);

    private static async Task<string?> ReadStatusAsync(Stream stream, CancellationToken cancellation)
    {
        var header = new byte[sizeof(int)];
        await stream.ReadExactlyAsync(header, cancellation);
        var length = BinaryPrimitives.ReadInt32LittleEndian(header);
        Assert.IsTrue(length is > 0 and <= 128);
        var payload = new byte[length];
        await stream.ReadExactlyAsync(payload, cancellation);
        using var json = JsonDocument.Parse(payload);
        return json.RootElement.GetProperty("status").GetString();
    }

    [TestMethod]
    public void ClaimsBrowserInvocationsWithoutLaunchingDesktopForForeignOrigins()
    {
        Assert.IsFalse(ChromeShareHost.TryRun(["goatcitadel://open?route=/chat"]));
        Assert.IsTrue(ChromeShareHost.TryRun(["chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/", "--parent-window=0"]));
    }
}
