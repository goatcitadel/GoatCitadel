namespace GoatCitadel.MissionControl.Windows.Services;

/// <summary>The browser permissions the desktop host has a rule for. Everything else is <see cref="Other"/>.</summary>
public enum HostPermission
{
    Microphone,
    Notifications,
    Other,
}

public enum HostPermissionDecision
{
    /// <summary>Grant without a prompt.</summary>
    Allow,
    /// <summary>Refuse without a prompt.</summary>
    Deny,
    /// <summary>Leave it to WebView2's own prompt.</summary>
    Default,
}

/// <summary>
/// Decides WebView2 permission requests. Only Mission Control's own page, served by this install's runtime, may use
/// the microphone (Chat voice). Its existing system-notifications setting keeps WebView2's own prompt. Every other
/// permission, and every request from any other origin (sandboxed Canvas frames included), is refused.
/// </summary>
public static class WebPermissionPolicy
{
    public static HostPermissionDecision Decide(HostPermission permission, string? requestUri, string? missionControlUrl)
    {
        if (!DesktopUpdatePolicy.IsExpectedOrigin(requestUri, missionControlUrl)) return HostPermissionDecision.Deny;
        return permission switch
        {
            HostPermission.Microphone => HostPermissionDecision.Allow,
            HostPermission.Notifications => HostPermissionDecision.Default,
            _ => HostPermissionDecision.Deny,
        };
    }
}
