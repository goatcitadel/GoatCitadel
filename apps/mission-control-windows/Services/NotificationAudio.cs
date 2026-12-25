using System.Buffers.Binary;
using System.Text.Json;

namespace GoatCitadel.MissionControl.Windows.Services;

/// <summary>In-memory settings for this WebView. Never accept a media URL or file path from a page.</summary>
internal sealed class NotificationAudio
{
    private double _gain;
    private bool _onlyWhenUnfocused;

    public void Reset()
    {
        _gain = 0;
        _onlyWhenUnfocused = false;
    }

    public bool Configure(JsonElement message)
    {
        Reset();
        if (!message.TryGetProperty("mode", out var mode) || mode.ValueKind != JsonValueKind.String ||
            !message.TryGetProperty("onlyWhenUnfocused", out var unfocused) ||
            unfocused.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return false;
        _onlyWhenUnfocused = unfocused.GetBoolean();
        switch (mode.GetString())
        {
            case "normal": _gain = 0.85; return true;
            case "subtle": _gain = 0.48; return true;
            case "off": return true;
            default: return false;
        }
    }

    // Mission Control already applies focus, workspace and Inbox checks to its own requests.
    // Native-only alerts (including a stopped Gateway) do not have an Inbox item to consult.
    public byte[]? ReadCue(string? cue, bool hostAlertWhileFocused = false)
    {
        if (_gain <= 0 || (_onlyWhenUnfocused && hostAlertWhileFocused) ||
            string.IsNullOrEmpty(cue) || cue.Length > 32 || cue.Any(c => c != '_' && !char.IsAsciiLetterLower(c)))
            return null;
        using var stream = typeof(NotificationAudio).Assembly.GetManifestResourceStream($"GoatCitadel.Sounds.{cue}.wav");
        if (stream is null) return null;
        var wav = new byte[stream.Length];
        stream.ReadExactly(wav);
        // The shipped cues are PCM16 with a 44-byte header. Scale the samples locally:
        // SoundPlayer has no per-clip gain and changing the system volume would affect other apps.
        if (wav.Length <= 44 || wav.Length % 2 != 0 || !wav.AsSpan(0, 4).SequenceEqual("RIFF"u8) ||
            !wav.AsSpan(8, 8).SequenceEqual("WAVEfmt "u8) || BinaryPrimitives.ReadUInt16LittleEndian(wav.AsSpan(20)) != 1 ||
            BinaryPrimitives.ReadUInt16LittleEndian(wav.AsSpan(34)) != 16 || !wav.AsSpan(36, 4).SequenceEqual("data"u8) ||
            BinaryPrimitives.ReadInt32LittleEndian(wav.AsSpan(40)) != wav.Length - 44) return null;
        for (var offset = 44; offset < wav.Length; offset += 2)
        {
            var sample = wav.AsSpan(offset, 2);
            BinaryPrimitives.WriteInt16LittleEndian(sample, (short)Math.Round(BinaryPrimitives.ReadInt16LittleEndian(sample) * _gain));
        }
        return wav;
    }
}
