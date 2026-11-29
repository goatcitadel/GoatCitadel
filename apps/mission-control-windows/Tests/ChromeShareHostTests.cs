using System.Buffers.Binary;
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
        using var stream = new MemoryStream(header);
        Assert.IsNull(await ChromeShareHost.ReadCaptureAsync(stream, CancellationToken.None));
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
    public void ClaimsBrowserInvocationsWithoutLaunchingDesktopForForeignOrigins()
    {
        Assert.IsFalse(ChromeShareHost.TryRun(["goatcitadel://open?route=/chat"]));
        Assert.IsTrue(ChromeShareHost.TryRun(["chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/", "--parent-window=0"]));
    }
}
