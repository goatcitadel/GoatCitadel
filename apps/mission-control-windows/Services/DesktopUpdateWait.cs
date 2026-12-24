using System.Text.Json;
using GoatCitadel.MissionControl.Windows.Models;

namespace GoatCitadel.MissionControl.Windows.Services;

/// <summary>
/// Holds an update the operator asked for until running work finishes. It never reads a failed
/// check as "nothing is running", and it needs two quiet checks in a row, because one step of a
/// job can end just before the next one starts.
/// </summary>
public sealed class DesktopUpdateWait
{
    public static readonly TimeSpan CheckInterval = TimeSpan.FromSeconds(15);

    /// <summary>Changes whenever a wait starts or ends, so a late check of an earlier wait can be dropped.</summary>
    public int Generation { get; private set; }
    public string? ReleaseTag { get; private set; }
    public DesktopUpdateWaitStatus? Status { get; private set; }

    public void Start(DesktopUpdateRelease release, RunningWork? work)
    {
        Generation++;
        ReleaseTag = release.Tag;
        Status = new(release.Version, work is null ? "unknown" : "running", work ?? RunningWork.None);
    }

    public void Cancel()
    {
        Generation++;
        ReleaseTag = null;
        Status = null;
    }

    /// <summary>Records one check. Null means the check failed. Returns true when the update should start.</summary>
    public bool Observe(RunningWork? work)
    {
        if (Status is null) return false;
        if (work is null)
        {
            Status = Status with { State = "unknown" };
            return false;
        }
        if (work.Total > 0)
        {
            Status = Status with { State = "running", Work = work };
            return false;
        }
        var quietBefore = Status.State == "finishing";
        Status = Status with { State = "finishing", Work = RunningWork.None };
        return quietBefore;
    }

    /// <summary>
    /// "go" when the download can be installed, "hold" while an update check is running or just failed,
    /// and "gone" when the operator's chosen download was replaced or removed.
    /// </summary>
    public string Readiness(DesktopUpdateStatus update)
    {
        if (update.Phase == "checking") return "hold";
        if (ReleaseTag is null || update.AvailableRelease?.Tag != ReleaseTag || update.DownloadedPath is null) return "gone";
        return update.Phase == "downloaded" ? "go" : "hold";
    }

    public static RunningWork ReadWork(string json)
    {
        var work = JsonSerializer.Deserialize<RunningWork>(json, DesktopUpdatePolicy.Json);
        if (work?.Items is null || work.State is not ("ready" or "stopped") || work.Total < work.Items.Count
            || work.Items.Any(item => item is null || item.Title is null || item.Kind is not ("chat" or "schedule" or "background")))
            throw new JsonException("The list of running work is unreadable.");
        return work;
    }
}

/// <summary>The words the Windows dialogs use for running work.</summary>
public static class DesktopUpdateWaitCopy
{
    public const int MaxListed = 5;

    public static string Intro(RunningWork? work) => work switch
    {
        null => "GoatCitadel could not check what is running. Updating now could stop work in progress.",
        { Total: 1 } => "Something is still running. Updating now would stop it.",
        _ => $"{work.Total} things are still running. Updating now would stop them.",
    };

    public static string WaitButton(RunningWork? work) => work switch
    {
        null => "Wait and check again",
        { Total: 1 } => "Update when it finishes",
        _ => "Update when they finish",
    };

    public static string Detail(RunningWorkItem item, DateTimeOffset now)
    {
        var kind = item.Kind switch { "chat" => "Chat", "schedule" => "Schedule", _ => "Background" };
        if (item.WaitingOnYou) return kind + ", waiting for you";
        if (item.StartedAt is not { } started) return kind;
        var elapsed = now - started;
        if (elapsed < TimeSpan.FromMinutes(1)) return kind + ", just started";
        return elapsed < TimeSpan.FromHours(1)
            ? $"{kind}, {Count((int)elapsed.TotalMinutes, "minute")}"
            : $"{kind}, {Count((int)elapsed.TotalHours, "hour")}";
    }

    public static string? More(RunningWork work)
    {
        var hidden = work.Total - Math.Min(work.Items.Count, MaxListed);
        return hidden > 0 ? $"And {hidden} more" : null;
    }

    public static string Waiting(DesktopUpdateWaitStatus wait) => wait.State switch
    {
        "finishing" => $"Running work has finished. Updating to {wait.Version} in a few seconds.",
        "unknown" => $"Waiting to update to {wait.Version}. GoatCitadel could not check what is running and will try again.",
        _ => $"Updating to {wait.Version} when running work finishes.\nStill running: "
            + string.Join(", ", wait.Work.Items.Take(MaxListed).Select(item => item.Title))
            + (More(wait.Work) is { } more ? $". {more}." : ""),
    };

    private static string Count(int value, string unit) => value == 1 ? $"1 {unit}" : $"{value} {unit}s";
}
