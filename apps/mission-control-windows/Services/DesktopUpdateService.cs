using System.Net;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json;
using GoatCitadel.MissionControl.Windows.Models;

namespace GoatCitadel.MissionControl.Windows.Services;

public sealed class DesktopUpdateService : IDisposable
{
    private readonly DesktopUpdateStore _store;
    private readonly DesktopUpdateHttp _http;
    private readonly Func<JsonElement, CancellationToken, Task<VerifiedStableRelease?>> _readStableRelease;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly Func<DateTimeOffset> _now;
    private readonly string _arch;
    private readonly long _installedSequence;
    private DesktopUpdatePreferences _preferences;
    private DesktopUpdateEvidence? _cachedStableEvidence;
    private bool _checkedThisProcess;
    public DesktopUpdateStatus Status { get; private set; }
    public event Action<DesktopUpdateStatus>? Changed;
    public event Action<DesktopUpdateRelease>? Notification;

    public DesktopUpdateService(string installRoot, DesktopUpdateHttp? http = null,
        Func<DateTimeOffset>? now = null, string? architecture = null)
        : this(installRoot, http, now, architecture, readStableRelease: null)
    {
    }

    internal DesktopUpdateService(string installRoot, DesktopUpdateHttp? http,
        Func<DateTimeOffset>? now, string? architecture,
        Func<JsonElement, CancellationToken, Task<VerifiedStableRelease?>>? readStableRelease)
    {
        _store = new(installRoot);
        _http = http ?? new();
        _readStableRelease = readStableRelease ?? new DesktopStableReleaseVerifier(installRoot, _http).ReadVerifiedReleaseAsync;
        _now = now ?? (() => DateTimeOffset.UtcNow);
        _arch = architecture ?? (RuntimeInformation.OSArchitecture == Architecture.Arm64 ? "arm64" : "x64");
        _preferences = _store.Read();
        if (_preferences.Channel is not ("stable" or "preview")) _preferences = new();
        var identity = _store.ReadInstalledIdentity();
        _installedSequence = identity.Sequence;
        Status = new()
        {
            InstalledVersion = identity.Version, InstalledCommit = identity.Commit,
            Channel = _preferences.Channel, LastSuccessfulCheck = _preferences.LastSuccessfulCheck,
            NextCheckAt = _preferences.NextCheckAt, SnoozedUntil = _preferences.SnoozedUntil,
        };
    }

    public async Task CheckAsync(bool manual = false, CancellationToken cancellationToken = default)
    {
        if (!await _gate.WaitAsync(0, cancellationToken)) return;
        try
        {
            if (_preferences.RateLimitedUntil > _now())
            {
                SetStatus(Status with { Message = "GitHub checks are rate limited. Try again after "
                    + _preferences.RateLimitedUntil.Value.ToLocalTime().ToString("t") + "." });
                return;
            }
            // Refresh once after startup: persisted metadata is not an offer until
            // this process has revalidated it. Later ticks still respect deadlines,
            // including backoff after a failed first attempt.
            if ((_checkedThisProcess || Status.Phase == "error")
                && Status.NextCheckAt > _now() && (!manual || Status.Phase == "error")) return;
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            deadline.CancelAfter(TimeSpan.FromSeconds(60));
            await CheckCoreAsync(deadline.Token);
        }
        catch (Exception error) when (IsExpectedError(error)) { ReportError(error); }
        finally { _gate.Release(); }
    }

    public async Task SetChannelAsync(string channel, CancellationToken token = default)
    {
        if (channel is not ("stable" or "preview")) throw new ArgumentException("Unknown update channel.");
        await _gate.WaitAsync(token);
        try
        {
            _preferences = _preferences with { Channel = channel, Etag = null, CachedRelease = null };
            _store.Write(_preferences);
            _cachedStableEvidence = null;
            _checkedThisProcess = false;
            SetStatus(Status with { Channel = channel, AvailableRelease = null, DownloadedPath = null,
                DownloadedBytes = 0, Phase = "idle", NextCheckAt = null, Message = "Update channel changed." });
        }
        finally { _gate.Release(); }
        await CheckAsync(true, token);
    }

    public async Task SnoozeAsync(CancellationToken token = default)
    {
        await _gate.WaitAsync(token);
        try
        {
            SnoozeCore();
            SetStatus(Status with { Message = "Update reminders paused until " + Status.SnoozedUntil!.Value.ToLocalTime().ToString("g") + "." });
        }
        finally { _gate.Release(); }
    }

    private void SnoozeCore()
    {
        _preferences = _preferences with { SnoozedUntil = _now().AddDays(1) };
        _store.Write(_preferences);
        SetStatus(Status with { SnoozedUntil = _preferences.SnoozedUntil });
    }

    private async Task CheckCoreAsync(CancellationToken token)
    {
        SetStatus(Status with { Phase = "checking", Message = "Checking GitHub for updates…" });
        using var response = await _http.OpenAsync(DesktopUpdatePolicy.ReleasesUrl,
            _checkedThisProcess ? _preferences.Etag : null, token);
        DesktopUpdateRelease? candidate = null;
        DesktopUpdateEvidence? candidateEvidence = null;
        var unsignedNotice = Status.UnsignedNoticeVersion;
        var manualStable = Status.ManualStableVersion;
        IOException? lastVerificationError = null;
        if (response.StatusCode == HttpStatusCode.NotModified)
        {
            candidate = _preferences.CachedRelease;
            candidateEvidence = _cachedStableEvidence;
        }
        else
        {
            var text = await DesktopUpdateHttp.ReadBoundedAsync(response, 2 * 1024 * 1024, token);
            using var document = JsonDocument.Parse(text);
            if (document.RootElement.ValueKind != JsonValueKind.Array) throw new IOException("GitHub returned invalid update metadata.");
            unsignedNotice = DesktopUpdatePolicy.FindUnsignedNotice(document.RootElement, Status.InstalledVersion);
            manualStable = DesktopUpdatePolicy.FindManualStableNotice(document.RootElement,
                Status.InstalledVersion, Status.InstalledCommit);
            var inspected = 0;
            var channelReleases = document.RootElement.EnumerateArray().Where(release =>
                !release.GetProperty("draft").GetBoolean()
                && release.GetProperty("prerelease").GetBoolean() == (Status.Channel == "preview"));
            foreach (var release in channelReleases)
            {
                var tag = release.GetProperty("tag_name").GetString() ?? "";
                if (tag == DesktopUpdatePolicy.ManualStableTag) continue;
                if (Status.Channel == "preview" && !tag.StartsWith("preview-", StringComparison.Ordinal)) continue;
                if (++inspected > 8) break;
                JsonElement? manifest;
                DesktopUpdateEvidence? evidence = null;
                if (Status.Channel == "stable")
                {
                    // Releases arrive newest first, but a backported patch can sit above a higher version, so
                    // skip only the releases whose tag cannot beat the verified candidate instead of stopping.
                    if (candidate is not null && System.Version.TryParse(tag.TrimStart('v'), out var tagVersion)
                        && System.Version.TryParse(candidate.Version, out var bestVersion) && tagVersion <= bestVersion) continue;
                    try
                    {
                        var verified = await _readStableRelease(release, token);
                        manifest = verified?.Manifest;
                        evidence = verified?.Evidence;
                    }
                    catch (IOException error) { lastVerificationError = error; continue; }
                }
                else
                {
                    var entries = release.GetProperty("assets").EnumerateArray()
                        .Where(a => a.GetProperty("name").GetString() == DesktopUpdatePolicy.ManifestName).ToArray();
                    if (entries.Length != 1 || entries[0].GetProperty("state").GetString() != "uploaded") continue;
                    var url = entries[0].GetProperty("browser_download_url").GetString();
                    if (!DesktopUpdatePolicy.IsAssetUrl(url, tag, DesktopUpdatePolicy.ManifestName)) continue;
                    using var parsed = JsonDocument.Parse(await _http.ReadTextAsync(url!, 65536, token));
                    manifest = parsed.RootElement.Clone();
                }
                if (manifest is null) continue;
                var parsedCandidate = DesktopUpdatePolicy.ReadRelease(release, manifest.Value, Status.Channel, _arch);
                if (parsedCandidate is not null && DesktopUpdatePolicy.IsPreferred(parsedCandidate, candidate))
                {
                    candidate = parsedCandidate;
                    candidateEvidence = evidence;
                }
            }
        }
        if (candidate is not null && candidate.Channel == "preview"
            && candidate.BuildSequence < _preferences.HighestPreviewSequence) candidate = null;
        var available = candidate is not null && DesktopUpdatePolicy.IsNewer(candidate,
            Status.InstalledVersion, Status.InstalledCommit, _installedSequence) ? candidate : null;
        // One unverifiable release must not hide a good update, but it must not read as "up to date" either:
        // when nothing newer verified, report the failure and leave the ETag uncached so the next check retries.
        if (available is null && lastVerificationError is not null)
        {
            _preferences = _preferences with { Etag = null, CachedRelease = null };
            _cachedStableEvidence = null;
            ReportError(lastVerificationError, Status with
            {
                UnsignedNoticeVersion = unsignedNotice, ManualStableVersion = manualStable, AvailableRelease = null,
                DownloadedPath = null, DownloadedBytes = 0,
            });
            return;
        }
        string? downloaded = null;
        if (available is not null)
        {
            var evidence = GetEvidence(available, candidateEvidence);
            var file = Path.Join(_store.DirectoryPath, available.Installer.Sha256, available.Installer.Name);
            if (File.Exists(file))
            {
                try
                {
                    await VerifyFileAsync(file, available.Installer, token);
                    if (evidence is not null) await evidence.VerifyAsync(file, token);
                    downloaded = file;
                }
                catch (IOException) { DesktopUpdateStore.AssertRegularPath(file); }
            }
        }
        var preferences = _preferences with
        {
            LastSuccessfulCheck = _now(), NextCheckAt = _now().AddMinutes(30),
            Etag = response.Headers.ETag?.ToString() ?? _preferences.Etag, CachedRelease = candidate,
            HighestPreviewSequence = Math.Max(_preferences.HighestPreviewSequence,
                candidate?.Channel == "preview" ? candidate.BuildSequence : 0),
        };
        _store.Write(preferences);
        _preferences = preferences;
        _cachedStableEvidence = candidateEvidence;
        _checkedThisProcess = true;
        SetStatus(Status with
        {
            Phase = available is null ? "idle" : downloaded is null ? "available" : "downloaded",
            UnsignedNoticeVersion = unsignedNotice, ManualStableVersion = manualStable,
            AvailableRelease = available, LastSuccessfulCheck = _preferences.LastSuccessfulCheck,
            NextCheckAt = _preferences.NextCheckAt, DownloadedPath = downloaded,
            DownloadedBytes = downloaded is null ? 0 : available!.Installer.SizeBytes,
            Message = downloaded is not null ? ReadyToInstallMessage(available!)
                : available is not null ? "An update is available. Download and install when you are ready."
                : manualStable is not null ? ManualUpdateMessage(manualStable, Status.InstalledVersion)
                : unsignedNotice is not null ? $"Unsigned Windows {unsignedNotice} is available for manual download in App updates."
                : candidate is null && Status.Channel == "stable" ? "No signed Stable update available."
                : candidate is null ? "No newer complete preview release available." : "You are up to date.",
        });
        if (available is not null && (_preferences.SnoozedUntil is null || _preferences.SnoozedUntil <= _now()))
        {
            SnoozeCore();
            Notification?.Invoke(available);
        }
    }

    private static string ManualUpdateMessage(string stable, string installed) =>
        installed.Split('+')[0].Split('-')[0] == stable
            ? $"Stable is a different {stable} build. Verify the checksum before updating manually."
            : $"Verify the installer checksum before updating manually to Windows {stable} Stable.";

    public async Task DownloadAsync(string expectedTag, CancellationToken cancellationToken = default)
    {
        if (!await _gate.WaitAsync(0, cancellationToken)) return;
        string? partial = null;
        try
        {
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            deadline.CancelAfter(TimeSpan.FromMinutes(15));
            var candidate = Status.AvailableRelease ?? throw new IOException("Check for updates first.");
            if (candidate.Tag != expectedTag) throw new IOException("The update offer changed. Review the available version.");
            var evidence = GetEvidence(candidate, _cachedStableEvidence);
            // The request is bound to the displayed immutable release, never a renderer-supplied URL or path.
            var asset = candidate.Installer;
            if (!DesktopUpdatePolicy.IsAssetUrl(asset.Url, candidate.Tag, asset.Name)
                || asset.Name != $"GoatCitadel-Setup-windows-{_arch}.exe"
                || asset.SizeBytes <= 0 || asset.SizeBytes > DesktopUpdatePolicy.MaxInstallerBytes)
                throw new IOException("Update asset is invalid.");
            var directory = Path.Join(_store.DirectoryPath, asset.Sha256);
            DesktopUpdateStore.AssertRegularPath(directory);
            Directory.CreateDirectory(directory);
            var destination = Path.Join(directory, asset.Name);
            var verifiedExisting = false;
            if (File.Exists(destination))
            {
                try { await VerifyFileAsync(destination, asset, deadline.Token); verifiedExisting = true; }
                catch (IOException)
                {
                    // A damaged task-owned download may be replaced only by a newly verified one.
                    DesktopUpdateStore.AssertRegularPath(destination);
                }
            }
            if (!verifiedExisting)
            {
                partial = Path.Join(directory, Guid.NewGuid().ToString("N") + ".partial");
                SetStatus(Status with { Phase = "downloading", DownloadedBytes = 0, DownloadedPath = null,
                    Message = "Downloading update…" });
                using var response = await _http.OpenAsync(asset.Url, null, deadline.Token);
                if (response.Content.Headers.ContentLength is long length && length != asset.SizeBytes)
                    throw new IOException("Installer size does not match its release manifest.");
                await using (var input = await response.Content.ReadAsStreamAsync(deadline.Token))
                await using (var output = new FileStream(partial, FileMode.CreateNew, FileAccess.Write, FileShare.None,
                    65536, FileOptions.Asynchronous))
                {
                    var buffer = new byte[65536];
                    long total = 0, reported = 0;
                    int count;
                    while ((count = await input.ReadAsync(buffer, deadline.Token)) > 0)
                    {
                        total += count;
                        if (total > asset.SizeBytes) throw new IOException("Installer exceeds its declared size.");
                        await output.WriteAsync(buffer.AsMemory(0, count), deadline.Token);
                        if (total - reported > 1024 * 1024 || total == asset.SizeBytes)
                        {
                            reported = total;
                            SetStatus(Status with { DownloadedBytes = total });
                        }
                    }
                }
                await VerifyFileAsync(partial, asset, deadline.Token);
                DesktopUpdateStore.AssertRegularPath(destination);
                File.Move(partial, destination, true);
                partial = null;
            }
            if (evidence is not null)
            {
                await evidence.StageAsync(destination, deadline.Token);
                await evidence.VerifyAsync(destination, deadline.Token);
            }
            SetStatus(Status with { Phase = "downloaded", DownloadedBytes = asset.SizeBytes, DownloadedPath = destination,
                Message = ReadyToInstallMessage(candidate) });
        }
        catch (Exception error) when (IsExpectedError(error)) { ReportError(error); }
        finally
        {
            try { if (partial is not null && File.Exists(partial)) File.Delete(partial); }
            finally { _gate.Release(); }
        }
    }

    private static string ReadyToInstallMessage(DesktopUpdateRelease release) =>
        (release.PublisherSigned ? "Download verified against signed release evidence. "
            : "Checksum verified. ")
        + "Save your work before updating. GoatCitadel and its local runtime will stop, then the app will reopen.";

    public async Task<string> GetVerifiedDownloadAsync(CancellationToken token = default)
    {
        await _gate.WaitAsync(token);
        try { return await UseVerifiedDownloadAsync(null, null, token); }
        finally { _gate.Release(); }
    }

    internal async Task LaunchVerifiedDownloadAsync(
        DesktopUpdateRelease release, Action<string, DesktopUpdateEvidence?> launch, CancellationToken token)
    {
        await _gate.WaitAsync(token);
        try
        {
            await UseVerifiedDownloadAsync(release, launch, token);
        }
        finally { _gate.Release(); }
    }

    private async Task<string> UseVerifiedDownloadAsync(
        DesktopUpdateRelease? approvedRelease, Action<string, DesktopUpdateEvidence?>? launch, CancellationToken token)
    {
        var candidate = Status.AvailableRelease ?? throw new IOException("No downloaded update.");
        if (approvedRelease is not null && (candidate != approvedRelease || Status.Phase != "downloaded"))
            throw new InvalidOperationException("The offered update changed. Check for updates and try again.");
        var file = Status.DownloadedPath ?? throw new IOException("Download the update first.");
        var expected = Path.Join(_store.DirectoryPath, candidate.Installer.Sha256, candidate.Installer.Name);
        if (!string.Equals(file, expected, StringComparison.OrdinalIgnoreCase)) throw new IOException("Invalid download path.");
        var evidence = GetEvidence(candidate, _cachedStableEvidence);
        await using var stream = OpenInstallerForVerification(file);
        await VerifyInstallerBytesAsync(stream, candidate.Installer, token);
        if (evidence is not null) await evidence.VerifyAsync(file, token);
        token.ThrowIfCancellationRequested();
        launch?.Invoke(file, evidence);
        return file;
    }

    private static DesktopUpdateEvidence? GetEvidence(DesktopUpdateRelease release, DesktopUpdateEvidence? evidence) =>
        release.PublisherSigned
            ? evidence ?? throw new IOException("Check for updates to verify the signed release evidence.")
            : null;

    public static async Task VerifyFileAsync(string file, DesktopUpdateAsset asset, CancellationToken token)
    {
        await using var stream = OpenInstallerForVerification(file);
        await VerifyInstallerBytesAsync(stream, asset, token);
    }

    private static FileStream OpenInstallerForVerification(string file)
    {
        DesktopUpdateStore.AssertRegularPath(file);
        return new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read);
    }

    private static async Task VerifyInstallerBytesAsync(FileStream stream, DesktopUpdateAsset asset, CancellationToken token)
    {
        if (stream.Length != asset.SizeBytes) throw new IOException("Downloaded installer size is incorrect.");
        var hash = Convert.ToHexString(await SHA256.HashDataAsync(stream, token)).ToLowerInvariant();
        if (!string.Equals(hash, asset.Sha256, StringComparison.Ordinal)) throw new IOException("Downloaded installer checksum is incorrect.");
    }

    private void SetStatus(DesktopUpdateStatus value) { Status = value; Changed?.Invoke(value); }
    private void ReportError(Exception error, DesktopUpdateStatus? status = null)
    {
        var next = error is DesktopUpdateRateLimitException limited ? limited.RetryAt : _now().AddMinutes(5);
        _preferences = _preferences with { NextCheckAt = next,
            RateLimitedUntil = error is DesktopUpdateRateLimitException ? next : _preferences.RateLimitedUntil };
        string? storageMessage = null;
        try { _store.Write(_preferences); }
        catch (Exception storageError) when (storageError is IOException or UnauthorizedAccessException)
        { storageMessage = " Update preferences could not be saved: " + storageError.Message; }
        SetStatus((status ?? Status) with { Phase = "error", NextCheckAt = next,
            Message = error is OperationCanceledException ? "Update operation timed out or was cancelled. You can retry."
                : error is HttpRequestException ? "GitHub could not be reached. Your installed app is unchanged."
                : error is JsonException or KeyNotFoundException or InvalidOperationException ? "Update metadata was invalid. Try again later."
                : error.Message + storageMessage });
    }

    private static bool IsExpectedError(Exception error) => error is IOException or HttpRequestException
        or UnauthorizedAccessException or JsonException or KeyNotFoundException or InvalidOperationException or OperationCanceledException;
    public void Dispose() { _http.Dispose(); }
}
