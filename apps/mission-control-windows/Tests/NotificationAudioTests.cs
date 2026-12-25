using System.Buffers.Binary;
using System.Text.Json;
using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace GoatCitadel.MissionControl.Windows.Tests;

[TestClass]
public sealed class NotificationAudioTests
{
    [TestMethod]
    public void AllCuesUseTheMissionControlSamplesAndGains()
    {
        var audio = new NotificationAudio();
        string[] cues = ["blocked", "connected", "critical", "disconnected", "done", "handoff_ready", "message",
            "muted_tick", "problem", "resumed", "saved", "soft_update", "started", "waiting"];
        foreach (var cue in cues)
        {
            using var source = typeof(NotificationAudio).Assembly.GetManifestResourceStream($"GoatCitadel.Sounds.{cue}.wav");
            Assert.IsNotNull(source, cue);
            var original = new byte[source.Length];
            source.ReadExactly(original);
            foreach (var (mode, gain) in new[] { ("normal", 0.85), ("subtle", 0.48) })
            {
                Assert.IsTrue(audio.Configure(JsonSerializer.SerializeToElement(new { mode, onlyWhenUnfocused = false })));
                var clip = audio.ReadCue(cue);
                Assert.IsNotNull(clip, cue);
                Assert.IsTrue(clip.AsSpan(0, 44).SequenceEqual(original.AsSpan(0, 44)));
                var peak = 0;
                for (var i = 44; i < original.Length; i += 2)
                {
                    var sample = BinaryPrimitives.ReadInt16LittleEndian(clip.AsSpan(i));
                    Assert.AreEqual((short)Math.Round(BinaryPrimitives.ReadInt16LittleEndian(original.AsSpan(i)) * gain), sample);
                    peak = Math.Max(peak, Math.Abs((int)sample));
                }
                Assert.IsTrue(peak > 0 && peak < 4500, cue);
            }
        }
    }

    [TestMethod]
    public void HonorsMuteFocusAndDocumentChangesAndRejectsUnknownAssets()
    {
        var audio = new NotificationAudio();
        Assert.IsNull(audio.ReadCue("critical"));
        Assert.IsTrue(audio.Configure(JsonSerializer.SerializeToElement(new { mode = "subtle", onlyWhenUnfocused = true })));
        Assert.IsNull(audio.ReadCue("critical", hostAlertWhileFocused: true));
        Assert.IsNotNull(audio.ReadCue("critical"));
        Assert.IsNull(audio.ReadCue("../../custom"));
        Assert.IsNull(audio.ReadCue("missing"));
        audio.Reset();
        Assert.IsNull(audio.ReadCue("critical"));
        Assert.IsTrue(audio.Configure(JsonSerializer.SerializeToElement(new { mode = "off", onlyWhenUnfocused = false })));
        Assert.IsNull(audio.ReadCue("waiting"));
        Assert.IsFalse(audio.Configure(JsonSerializer.SerializeToElement(new { mode = "loud", onlyWhenUnfocused = false })));
        Assert.IsNull(audio.ReadCue("waiting"));
    }
}
