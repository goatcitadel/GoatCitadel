using System.Text.Json;
using Microsoft.Win32;

namespace GoatCitadel.MissionControl.Windows.Services;

/// <summary>
/// Whether Windows starts this installed copy, in the tray, when the operator signs in. It is this account's own Run
/// entry, so it needs no administrator. Windows keeps a switch of its own under Startup apps; that one is read, never
/// changed.
/// </summary>
public sealed class StartWithWindows(RegistryKey registry, string executable)
{
    public const string RequestType = "goatcitadel.startup.request";
    public const string StatusType = "goatcitadel.startup.status";
    public const string TrayArgument = "--start-in-tray";
    /// <summary>The installer removes the same entry (scripts/packaging/build-windows-native-installer.mjs).</summary>
    public const string ValueName = "GoatCitadel";
    public const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    public const string ApprovedKey = @"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";

    public sealed record Request(Guid Id, string Action);

    private string Command => $"\"{executable}\" {TrayArgument}";

    /// <summary>"off", "on", or "blocked" when it is on here but off in Windows.</summary>
    public string Read()
    {
        if (!IsOurs()) return "off";
        using var approved = registry.OpenSubKey(ApprovedKey);
        // Windows writes an odd first byte when the operator turns an app off, and an even one when it is on.
        return approved?.GetValue(ValueName) is byte[] { Length: > 0 } state && (state[0] & 1) == 1 ? "blocked" : "on";
    }

    public void Set(bool on)
    {
        using var run = registry.CreateSubKey(RunKey);
        if (on) run.SetValue(ValueName, Command, RegistryValueKind.String);
        else if (IsOurs()) run.DeleteValue(ValueName, throwOnMissingValue: false);
    }

    private bool IsOurs()
    {
        using var run = registry.OpenSubKey(RunKey);
        return string.Equals(run?.GetValue(ValueName) as string, Command, StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>Only exactly this argument. A link or anything else opens the window as usual.</summary>
    public static bool IsTrayStart(IReadOnlyList<string> commandLine) =>
        commandLine.Count == 2 && commandLine[1] == TrayArgument;

    public static Request? ReadRequest(JsonElement message) =>
        message.ValueKind == JsonValueKind.Object
        && Text(message, "type") == RequestType
        && Guid.TryParse(Text(message, "requestId"), out var id)
        && Text(message, "action") is "status" or "on" or "off" or "open-windows-settings"
            ? new Request(id, Text(message, "action")!)
            : null;

    public static string FailureMessage(string action, string reason) => action switch
    {
        "open-windows-settings" => "Windows Settings didn't open. Open it from the Start menu, then go to Apps › Startup.",
        "status" => "Windows didn't let GoatCitadel read this setting. " + reason,
        _ => "Windows didn't allow this change. " + reason,
    };

    private static string? Text(JsonElement message, string name) =>
        message.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;
}
