namespace GoatCitadel.MissionControl.Windows.Models;

public sealed record DesktopUpdateRequest(string RequestId, string Action, string? Channel, string? ReleaseTag, DesktopRollbackRequest? Rollback = null);
public sealed record DesktopRollbackRequest(string TargetBuild, string InstallerSha256, string BackupName);
public sealed record DesktopRollbackOption(string TargetBuild, string Version, DateTimeOffset InstalledAt, string State,
    string? Reason, DateTimeOffset? RestorePointAt, string? RecoveryBackupName, DesktopRollbackRequest? Request);
internal sealed record PreparedDesktopRollback(string Installer, string RecoveryBackupName, string Handoff);

// Wire names are camelCase. Keep aligned with contracts/src/desktop-updates.ts.
public sealed record DesktopUpdateAsset(string Name, string Url, long SizeBytes, string Sha256);
public sealed record DesktopUpdateRelease(
    string Version, string SourceCommit, long BuildSequence, string Tag, string Channel,
    DateTimeOffset PublishedAt, string ReleaseNotes, DesktopUpdateAsset Installer, bool PublisherSigned);
public sealed record RunningWorkItem(string Kind, string Title, DateTimeOffset? StartedAt = null, bool WaitingOnYou = false);
public sealed record RunningWork(string State, IReadOnlyList<RunningWorkItem> Items, int Total)
{
    public static readonly RunningWork None = new("ready", Array.Empty<RunningWorkItem>(), 0);
}
public sealed record DesktopUpdateWaitStatus(string Version, string State, RunningWork Work);
public sealed record DesktopUpdateStatus
{
    public string Channel { get; init; } = "stable";
    public string Phase { get; init; } = "idle";
    public string InstalledVersion { get; init; } = "unknown";
    public string? UnsignedNoticeVersion { get; init; }
    public string? ManualStableVersion { get; init; }
    public string? InstalledCommit { get; init; }
    public IReadOnlyList<DesktopRollbackOption>? RollbackOptions { get; init; }
    public DesktopUpdateRelease? AvailableRelease { get; init; }
    public DateTimeOffset? LastSuccessfulCheck { get; init; }
    public DateTimeOffset? NextCheckAt { get; init; }
    public DateTimeOffset? SnoozedUntil { get; init; }
    public long DownloadedBytes { get; init; }
    public string? DownloadedPath { get; init; }
    public DesktopUpdateWaitStatus? Waiting { get; init; }
    public string Message { get; init; } = "Check for updates when you are ready.";
}
