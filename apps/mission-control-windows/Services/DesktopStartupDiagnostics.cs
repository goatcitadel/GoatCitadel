using System.Text.Json;
using System.Diagnostics;

namespace GoatCitadel.MissionControl.Windows.Services;

/// <summary>One bounded snapshot from the native host, independent of the DevTools debug port.</summary>
public sealed class DesktopStartupDiagnostics
{
    private readonly SnapshotFile _startup;
    private readonly SnapshotFile _draft;
    private readonly string _startedAt = DateTimeOffset.UtcNow.ToString("O");
    private readonly long _startedTimestamp = Stopwatch.GetTimestamp();
    private readonly Dictionary<string, double> _draftPhases = new();
    private Task _draftSnapshotWrite = Task.CompletedTask;
    private string? _browserVersion;

    public DesktopStartupDiagnostics(string runtimeHome)
    {
        var logs = Path.Join(runtimeHome, "runtime", "logs");
        _startup = new SnapshotFile(Path.Join(logs, "desktop-startup.json"));
        _draft = new SnapshotFile(Path.Join(logs, "desktop-startup-draft.json"));
        RecordPhase("starting");
    }

    public static DesktopStartupDiagnostics? TryCreate(LauncherService launcher)
    {
        try { return new DesktopStartupDiagnostics(launcher.ResolveLauncher().InstallRoot); }
        catch (Exception error) when (error is InvalidOperationException or IOException or UnauthorizedAccessException)
        { return null; }
    }

    public void RecordPhase(string phase, Exception? error = null, string? browserVersion = null)
    {
        _browserVersion = browserVersion ?? _browserVersion;
        Write(phase, null, null, false, error);
    }

    public void RecordStartupDraft(string phase)
    {
        if (!_draftPhases.TryAdd(phase, Stopwatch.GetElapsedTime(_startedTimestamp).TotalMilliseconds)) return;
        var snapshot = new
        {
            schemaVersion = 1, processId = Environment.ProcessId, startedAt = _startedAt,
            phases = new Dictionary<string, double>(_draftPhases),
        };
        // Publish snapshots in order without blocking the UI or rewriting a later phase with older data.
        _draftSnapshotWrite = _draftSnapshotWrite.ContinueWith(
            _ => _draft.WriteAsync(snapshot), TaskScheduler.Default).Unwrap();
    }

    public void RecordNavigation(string source, string title, bool succeeded)
    {
        // Never persist credentials, query strings, fragments, or off-loopback destinations.
        string? safeUrl = null;
        if (Uri.TryCreate(source, UriKind.Absolute, out var uri) && uri.IsLoopback &&
            uri.Scheme is "http" or "https" && string.IsNullOrEmpty(uri.UserInfo))
        {
            safeUrl = uri.GetLeftPart(UriPartial.Path);
        }
        Write(succeeded ? "navigation-completed" : "navigation-failed", safeUrl,
            safeUrl is null ? null : title[..Math.Min(title.Length, 256)], succeeded && safeUrl is not null, null);
    }

    private void Write(string phase, string? url, string? title, bool navigationSucceeded, Exception? error)
        => _ = _startup.WriteAsync(new
        {
            schemaVersion = 1, processId = Environment.ProcessId, startedAt = _startedAt,
            recordedAt = DateTimeOffset.UtcNow.ToString("O"), phase, url, title, navigationSucceeded,
            browserVersion = _browserVersion, errorType = error?.GetType().Name,
            errorCode = error is null ? null : $"0x{error.HResult:X8}",
        });

    private sealed class SnapshotFile(string path)
    {
        private readonly Lock _gate = new();
        private readonly string _pending = path + ".tmp";
        private long _version;

        public async Task WriteAsync(object snapshot)
        {
            try
            {
                long version;
                lock (_gate)
                {
                    // Invalidate pending retries even if staging the new record fails.
                    version = ++_version;
                    Directory.CreateDirectory(Path.GetDirectoryName(path)!);
                    File.WriteAllText(_pending, JsonSerializer.Serialize(snapshot));
                    if (TryPublish()) return;
                }

                // A Windows reader can briefly block replacement. Retry only the atomic move,
                // without blocking the UI thread or replaying an older navigation over a failure.
                for (var delay = 10; delay <= 320; delay *= 2)
                {
                    await Task.Delay(delay).ConfigureAwait(false);
                    lock (_gate)
                    {
                        if (version != _version || TryPublish()) return;
                    }
                }
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                // Diagnostic storage must not prevent startup or recovery.
            }
        }

        private bool TryPublish()
        {
            try
            {
                File.Move(_pending, path, overwrite: true);
                return true;
            }
            // Windows reports an open destination as access denied, sharing or lock violation.
            catch (UnauthorizedAccessException) { return false; }
            catch (IOException error) when ((error.HResult & 0xffff) is 32 or 33) { return false; }
        }
    }
}
