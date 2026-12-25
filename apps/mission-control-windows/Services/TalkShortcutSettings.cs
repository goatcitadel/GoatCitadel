using System.Text.Json;

namespace GoatCitadel.MissionControl.Windows.Services;

/// <summary>
/// The Windows-wide keys that start or stop Talk, read from <c>&lt;install&gt;/runtime/desktop/talk-shortcut.json</c>.
/// Keys without Ctrl or Alt would swallow ordinary typing and F12 is reserved, so those are refused and the default is
/// used. On keyboards with AltGr, Windows treats it as Ctrl+Alt.
/// </summary>
public sealed record TalkShortcutSettings(bool Enabled, string Keys, uint Modifiers, uint VirtualKey)
{
    private const uint Alt = 0x1;
    private const uint Control = 0x2;
    private const uint Shift = 0x4;
    private const uint SpaceKey = 0x20;
    private const uint F1Key = 0x70;
    private const long MaxFileBytes = 64 * 1024;

    public static readonly TalkShortcutSettings Defaults = new(true, "Ctrl+Alt+T", Control | Alt, 'T');

    public static string PathFor(string installRoot) =>
        Path.Join(installRoot, "runtime", "desktop", "talk-shortcut.json");

    /// <summary>Reads the settings file. Never throws; <c>Problem</c> says why the default was used.</summary>
    public static (TalkShortcutSettings Settings, string? Problem) Load(string installRoot)
    {
        try
        {
            var file = new FileInfo(PathFor(installRoot));
            if (!file.Exists) return (Defaults, null);
            if (file.Length > MaxFileBytes) return Fallback("is too large");
            using var document = JsonDocument.Parse(File.ReadAllText(file.FullName));
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return Fallback("is not a JSON object");
            var enabled = !(root.TryGetProperty("enabled", out var flag) && flag.ValueKind == JsonValueKind.False);
            if (!root.TryGetProperty("keys", out var keys)) return (Defaults with { Enabled = enabled }, null);
            return keys.ValueKind == JsonValueKind.String && Parse(keys.GetString()!) is { } parsed
                ? (parsed with { Enabled = enabled }, null)
                : (Defaults with { Enabled = enabled }, Describe("names keys that can't be used"));
        }
        catch (Exception error) when (error is JsonException or IOException or UnauthorizedAccessException)
        {
            return Fallback("couldn't be read");
        }
    }

    private static (TalkShortcutSettings, string?) Fallback(string reason) => (Defaults, Describe(reason));

    private static string Describe(string reason) =>
        $"The Talk shortcut settings file {reason}, so {Defaults.Keys} is used.";

    private static TalkShortcutSettings? Parse(string keys)
    {
        var parts = keys.Split('+', StringSplitOptions.TrimEntries);
        uint modifiers = 0;
        foreach (var part in parts[..^1].Select(part => part.ToUpperInvariant()))
        {
            var modifier = part switch
            {
                "CTRL" or "CONTROL" => Control,
                "ALT" => Alt,
                "SHIFT" => Shift,
                _ => 0u,
            };
            if (modifier == 0 || (modifiers & modifier) != 0) return null;
            modifiers |= modifier;
        }
        // Shift alone would take a capital letter away from every other program.
        if ((modifiers & (Control | Alt)) == 0 || ParseKey(parts[^1].ToUpperInvariant()) is not { } key) return null;
        var names = new[]
        {
            (modifiers & Control) != 0 ? "Ctrl" : null,
            (modifiers & Alt) != 0 ? "Alt" : null,
            (modifiers & Shift) != 0 ? "Shift" : null,
            key.Name,
        };
        return new TalkShortcutSettings(true, string.Join('+', names.Where(name => name is not null)), modifiers, key.Code);
    }

    private static (string Name, uint Code)? ParseKey(string key)
    {
        if (key == "SPACE") return ("Space", SpaceKey);
        if (key.Length == 1 && char.IsAsciiLetterOrDigit(key[0])) return (key, key[0]);
        // Windows keeps F12 for debuggers.
        return key.Length is 2 or 3 && key[0] == 'F' && int.TryParse(key.AsSpan(1), out var number)
            && number is >= 1 and <= 24 and not 12
            ? ($"F{number}", F1Key + (uint)number - 1)
            : null;
    }
}
