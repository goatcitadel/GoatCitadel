using System.Diagnostics;
using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GoatCitadel.MissionControl.Windows.Models;
using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace GoatCitadel.MissionControl.Windows.Tests;

[TestClass]
public class DesktopUpdateTests
{
    private static JsonElement UnsignedRelease(string version = "1.0.1", bool immutable = true, int count = 7)
    {
        var files = new[] { "windows-unsigned.json", "INSTALL.md", "SHA256SUMS",
            "GoatCitadel-Setup-windows-x64.exe", "GoatCitadel-Setup-windows-arm64.exe",
            "GoatCitadel-Setup-windows-x64.exe.sha256", "GoatCitadel-Setup-windows-arm64.exe.sha256" };
        return JsonSerializer.SerializeToElement(new {
            tag_name = "windows-unsigned-" + version, prerelease = true, draft = false, immutable,
            assets = files.Take(count).Select(name => new { name, state = "uploaded" })
        });
    }

    private static JsonElement ManualRelease(string tag = "1.0.0", bool prerelease = false, bool draft = false,
        bool immutable = true, int count = 8, string target = "", string digest = "valid")
    {
        var names = UnsignedRelease().GetProperty("assets").EnumerateArray()
            .Select(asset => asset.GetProperty("name").GetString()).Append("goatcitadel-v1.0.0.cyclonedx.json");
        return JsonSerializer.SerializeToElement(new
        {
            tag_name = tag, prerelease, draft, immutable, target_commitish = target == "" ? new string('b', 40) : target,
            assets = names.Take(count).Select(name => new
            {
                name, state = "uploaded", digest = digest == "valid" ? "sha256:" + new string('e', 64) : digest
            })
        });
    }

    [TestMethod]
    public void ManualStableRequiresImmutableCompleteAssetsAndSkipsTheInstalledCommit()
    {
        static string? Notice(JsonElement release, string version = "0.9.18", string? installed = null) =>
            DesktopUpdatePolicy.FindManualStableNotice(JsonSerializer.SerializeToElement(new[] { release }), version, installed);
        var release = ManualRelease();
        Assert.AreEqual("1.0.0", Notice(release));
        Assert.AreEqual("1.0.0", Notice(release, "1.0.0", new string('a', 40)));
        Assert.IsNull(Notice(release, "1.0.0+reset.1", new string('b', 40)));
        Assert.IsNull(Notice(release, "1.0.0"));
        Assert.IsNull(Notice(release, "1.0.1", new string('a', 40)));
        Assert.IsNull(Notice(ManualRelease(target: "main"), "1.0.0", new string('a', 40)));
        foreach (var rejected in new[] { ManualRelease(tag: "v1.0.0"), ManualRelease(tag: "1.0.0-rc.6"),
            ManualRelease(prerelease: true), ManualRelease(draft: true), ManualRelease(immutable: false),
            ManualRelease(count: 7), ManualRelease(digest: "bad"), UnsignedRelease() })
            Assert.IsNull(Notice(rejected));
        using var manifest = JsonDocument.Parse(Manifest());
        Assert.IsNull(DesktopUpdatePolicy.ReadRelease(release, manifest.RootElement, "stable", "x64"));
        const string origin = "http://127.0.0.1:5173";
        var requests = new[] { "download", "install" }.Select(action => JsonSerializer.Serialize(new
        {
            type = "goatcitadel.updates.request", requestId = Guid.NewGuid().ToString(), action, releaseTag = "1.0.0"
        }));
        foreach (var request in requests)
            Assert.IsNull(DesktopUpdatePolicy.ReadRequest(origin, origin, request));
    }

    [TestMethod]
    public async Task ManualStableStaysInformationalOnBothChannelsAndClearsWhenRemoved()
    {
        File.WriteAllText(Path.Join(_root, "app", "release-manifest.json"),
            JsonSerializer.Serialize(new { version = "1.0.0", sourceCommit = new string('a', 40) }));
        foreach (var channel in new[] { "preview", "stable" })
        {
            var requests = 0;
            var now = DateTimeOffset.UtcNow;
            var http = new DesktopUpdateHttp(new Handler(request =>
            {
                Assert.AreEqual(DesktopUpdatePolicy.ReleasesUrl, request.RequestUri!.ToString());
                return Json(++requests == 1 ? $"[{ManualRelease()}]" : "[]");
            }));
            using var service = new DesktopUpdateService(_root, http, () => now, "x64",
                (_, _) => throw new AssertFailedException("A manual release reached the signed updater."));
            service.Notification += _ => Assert.Fail("A manual release offered automatic installation.");
            await service.SetChannelAsync(channel);
            Assert.AreEqual("idle", service.Status.Phase);
            Assert.AreEqual("1.0.0", service.Status.ManualStableVersion);
            StringAssert.Contains(service.Status.Message, "different 1.0.0 build");
            Assert.IsNull(service.Status.AvailableRelease);
            Assert.IsNull(service.Status.DownloadedPath);
            Assert.IsNull(service.Status.UnsignedNoticeVersion);
            Assert.AreEqual(channel, service.Status.Channel);
            now = service.Status.NextCheckAt!.Value;
            await service.CheckAsync(true);
            Assert.AreEqual(2, requests);
            Assert.IsNull(service.Status.ManualStableVersion);
        }
    }

    [TestMethod]
    public void NoticesRequireNewerImmutableUnsignedBuildsWithBothInstallers()
    {
        static JsonElement Releases(params JsonElement[] items) => JsonSerializer.SerializeToElement(items);
        var complete = Releases(UnsignedRelease());
        Assert.AreEqual("1.0.1", DesktopUpdatePolicy.FindUnsignedNotice(complete, "1.0.0"));
        Assert.AreEqual("1.0.1", DesktopUpdatePolicy.FindUnsignedNotice(complete, "1.0.0+reset.1"));
        Assert.AreEqual("0.9.19", DesktopUpdatePolicy.FindUnsignedNotice(Releases(UnsignedRelease("0.9.19")), "0.9.18"));
        Assert.IsNull(DesktopUpdatePolicy.FindUnsignedNotice(Releases(UnsignedRelease(immutable: false)), "1.0.0"));
        Assert.IsNull(DesktopUpdatePolicy.FindUnsignedNotice(Releases(UnsignedRelease(count: 6)), "1.0.0"));
        Assert.IsNull(DesktopUpdatePolicy.FindUnsignedNotice(complete, "1.0.1"));
        var mixed = Releases(UnsignedRelease("1.0.2"), UnsignedRelease("1.1.0", count: 6), UnsignedRelease(),
            UnsignedRelease("1.2.0+reset.1"), UnsignedRelease("1.2.0.1"), UnsignedRelease("2.0"), UnsignedRelease("02.0.0"));
        Assert.AreEqual("1.0.2", DesktopUpdatePolicy.FindUnsignedNotice(mixed, "1.0.0-rc.1+reset.1"));
    }

    [TestMethod]
    public async Task FailedStableVerificationPublishesOnlyTheCurrentManualNotice()
    {
        var now = DateTimeOffset.UtcNow;
        var stable = Release(stable: true);
        var requests = 0;
        var http = new DesktopUpdateHttp(new Handler(request =>
        {
            Assert.AreEqual(DesktopUpdatePolicy.ReleasesUrl, request.RequestUri!.ToString());
            Assert.AreEqual(0, request.Headers.IfNoneMatch.Count);
            return Json(++requests == 1 ? $"[{UnsignedRelease()},{stable}]" : $"[{stable}]");
        }));
        using var service = new DesktopUpdateService(_root, http, () => now, "x64",
            (_, _) => throw new IOException("Stable verification failed."));
        await service.SetChannelAsync("stable");
        Assert.AreEqual("error", service.Status.Phase);
        Assert.AreEqual("Stable verification failed.", service.Status.Message);
        Assert.AreEqual("1.0.1", service.Status.UnsignedNoticeVersion);
        Assert.IsNull(service.Status.AvailableRelease);
        Assert.IsNull(service.Status.DownloadedPath);
        Assert.IsNull(service.Status.LastSuccessfulCheck);
        now = service.Status.NextCheckAt!.Value;
        await service.CheckAsync(true);
        Assert.AreEqual(2, requests);
        Assert.IsNull(service.Status.UnsignedNoticeVersion);
        Assert.IsNull(service.Status.AvailableRelease);
    }

    [TestMethod]
    public void RollbackHandoffIsBoundToTheReviewedPreparation()
    {
        using var host = Process.GetCurrentProcess();
        var release = new DesktopUpdateRelease("1.0.0", new string('a', 40), 0, "", "", DateTimeOffset.UtcNow, "",
            new DesktopUpdateAsset("installer.exe", "", 100, new string('b', 64)), false);
        var info = DesktopUpdateHandoff.CreateStartInfo(_root, "fixture.exe", release, host, null, "test-handoff");
        Assert.AreEqual("1", info.Environment["GOAT_UPDATE_ROLLBACK"]);
        Assert.AreEqual("test-handoff", info.Environment["GOAT_UPDATE_HANDOFF"]);
        Assert.IsTrue(info.ArgumentList.Sum(arg => arg.Length + 1) + info.FileName.Length < 32760);
        var update = DesktopUpdateHandoff.CreateStartInfo(_root, "fixture.exe", release, host, null);
        Assert.AreEqual("0", update.Environment["GOAT_UPDATE_ROLLBACK"]);
        Assert.AreEqual("", update.Environment["GOAT_UPDATE_HANDOFF"]);
    }

    [TestMethod]
    public void RollbackMessageRequiresReviewedIdentityAndExpectedOrigin()
    {
        const string origin = "http://127.0.0.1:5173";
        var binding = new DesktopRollbackRequest("1.0.0-" + new string('a', 40), new string('b', 64), "pre-upgrade-test");
        var json = JsonSerializer.Serialize(new
        {
            type = "goatcitadel.updates.request", requestId = Guid.NewGuid().ToString(),
            action = "rollback", rollback = binding,
        }, DesktopUpdatePolicy.Json);
        Assert.AreEqual(binding, DesktopUpdatePolicy.ReadRequest(origin, origin, json)?.Rollback);
        Assert.IsNull(DesktopUpdatePolicy.ReadRequest("http://127.0.0.1:5174", origin, json));
        Assert.IsNull(DesktopUpdatePolicy.ReadRequest(origin, origin, json.Replace("pre-upgrade-test", "../backup")));
        Assert.IsNull(DesktopUpdatePolicy.ReadRequest(origin, origin, json.Replace("1.0.0-", "../")));
    }


    private string _root = "";
    private static readonly byte[] Installer = Encoding.UTF8.GetBytes("test installer payload");
    private const string StableTag = "v1.0.0";
    private const string Certificate = "{\"fixture\":\"café\"}\r\n";
    private const string Proof = "{\r\n  \"bundle\": true\r\n}\r\n";

    [TestInitialize]
    public void Setup()
    {
        _root = Path.Join(Path.GetTempPath(), "goatcitadel-updates-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(Path.Join(_root, "app"));
        File.WriteAllText(Path.Join(_root, "app", "release-manifest.json"),
            JsonSerializer.Serialize(new { version = "0.1.0-rc.1", sourceCommit = new string('a', 40) }));
        new DesktopUpdateStore(_root).Write(new() { Channel = "preview" });
    }

    [TestCleanup]
    public void Cleanup() => Directory.Delete(_root, true);

    [TestMethod]
    public void BridgeRequiresExactManagedOrigin()
    {
        Assert.IsTrue(DesktopUpdatePolicy.IsExpectedOrigin("http://127.0.0.1:5175/settings/general", "http://127.0.0.1:5175"));
        foreach (var source in new[] { "http://127.0.0.1:5173", "http://localhost:5175", "https://127.0.0.1:5175",
            "http://user@127.0.0.1:5175", "https://example.com" })
            Assert.IsFalse(DesktopUpdatePolicy.IsExpectedOrigin(source, "http://127.0.0.1:5175"), source);
    }

    [TestMethod]
    public void SameVersionDifferentCommitIsOfferedButOlderPreviewIsNot()
    {
        using var release = JsonDocument.Parse(Release());
        using var manifest = JsonDocument.Parse(Manifest());
        var candidate = DesktopUpdatePolicy.ReadRelease(release.RootElement, manifest.RootElement, "preview", "x64")!;
        var stable = candidate with { Version = "1.0.0", Channel = "stable", PublisherSigned = true };
        const string rc6 = "cdddebcf01f3cbf69658b40a73aab5b5f726b69c";
        Assert.IsTrue(DesktopUpdatePolicy.IsNewer(stable, "1.0.0", rc6, 0));
        Assert.IsFalse(DesktopUpdatePolicy.IsNewer(stable, "1.0.0", stable.SourceCommit, 0));
        Assert.IsFalse(DesktopUpdatePolicy.IsNewer(stable, "1.0.0", new string('a', 40), 0));
        Assert.IsFalse(DesktopUpdatePolicy.IsNewer(stable, "1.0.0+local-build", new string('a', 40), 0));
        Assert.IsTrue(DesktopUpdatePolicy.IsNewer(stable, "1.0.0-rc.6+local-build", new string('a', 40), 0));
        Assert.IsFalse(DesktopUpdatePolicy.IsNewer(stable with { PublisherSigned = false }, "1.0.0", rc6, 0));
        Assert.IsTrue(DesktopUpdatePolicy.IsNewer(candidate, candidate.Version, new string('a', 40), 1));
        Assert.IsFalse(DesktopUpdatePolicy.IsNewer(candidate, candidate.Version, candidate.SourceCommit, 1));
        Assert.IsFalse(DesktopUpdatePolicy.IsNewer(candidate, candidate.Version + "+reset.1", candidate.SourceCommit, 0));
        Assert.IsFalse(DesktopUpdatePolicy.IsNewer(candidate, "0.9.1-beta.1+reset.1", new string('a', 40), 0));
        Assert.IsTrue(DesktopUpdatePolicy.IsNewer(candidate with { Version = "0.9.2-beta.1" },
            "0.9.1-beta.1+reset.1", new string('a', 40), 0));
        Assert.IsFalse(DesktopUpdatePolicy.IsNewer(candidate, "0.1.0-preview.9.1", new string('a', 40), 9));
    }

    [TestMethod]
    public void RejectsIncompleteReleaseWrongChannelAndArchitecture()
    {
        using var release = JsonDocument.Parse(Release(includeArm: false));
        using var manifest = JsonDocument.Parse(Manifest());
        Assert.IsNull(DesktopUpdatePolicy.ReadRelease(release.RootElement, manifest.RootElement, "preview", "x64"));
        using var full = JsonDocument.Parse(Release());
        Assert.IsNull(DesktopUpdatePolicy.ReadRelease(full.RootElement, manifest.RootElement, "stable", "x64"));
        Assert.IsNull(DesktopUpdatePolicy.ReadRelease(full.RootElement, manifest.RootElement, "preview", "x86"));
        Assert.IsFalse(DesktopUpdatePolicy.IsDownloadRedirect(new Uri("https://example.com/file.exe")));
        Assert.IsFalse(DesktopUpdatePolicy.IsAssetUrl("http://github.com/file", "preview-2-1", "file"));
    }

    [TestMethod]
    public void UpdateHandoffRequiresTheInstalledExecutableAndConsumesTheResultOnce()
    {
        var desktop = Path.Join(_root, "app", "desktop", "GoatCitadel-Mission-Control-Windows.exe");
        Directory.CreateDirectory(Path.GetDirectoryName(desktop)!);
        File.WriteAllBytes(desktop, []);
        Assert.AreEqual(_root, DesktopUpdateHandoff.ValidateInstalledHost(_root, desktop));
        Assert.ThrowsException<InvalidOperationException>(() =>
            DesktopUpdateHandoff.ValidateInstalledHost(_root, Path.Join(_root, "unrelated.exe")));

        var receipt = Path.Join(_root, "runtime", "updates", "last-install-result.txt");
        File.WriteAllText(receipt, "updated");
        StringAssert.Contains(DesktopUpdateHandoff.TakeResult(_root), "updated and reopened");
        Assert.IsNull(DesktopUpdateHandoff.TakeResult(_root));
    }

    [TestMethod]
    public async Task CheckDownloadAndRecheckPreserveVerifiedDownload()
    {
        using var service = CreateService();
        await service.CheckAsync(true);
        Assert.AreEqual("available", service.Status.Phase);
        await service.DownloadAsync("preview-2-1");
        Assert.AreEqual("downloaded", service.Status.Phase);
        var downloaded = await service.GetVerifiedDownloadAsync();
        CollectionAssert.AreEqual(Installer, File.ReadAllBytes(downloaded));
        var offered = service.Status.AvailableRelease!;
        string? launched = null;
        await service.LaunchVerifiedDownloadAsync(offered, (file, evidence) =>
        {
            Assert.IsNull(evidence);
            launched = file;
        }, CancellationToken.None);
        Assert.AreEqual(downloaded, launched);
        StringAssert.Contains(service.Status.Message, "Checksum verified.");
        await service.CheckAsync(true);
        Assert.AreEqual("downloaded", service.Status.Phase);
        StringAssert.Contains(service.Status.Message, "Checksum verified.");
        File.WriteAllText(downloaded, "tampered");
        await Assert.ThrowsExceptionAsync<IOException>(() => service.GetVerifiedDownloadAsync());
        launched = null;
        await Assert.ThrowsExceptionAsync<IOException>(() => service.LaunchVerifiedDownloadAsync(
            service.Status.AvailableRelease!, (file, _) => launched = file, CancellationToken.None));
        Assert.IsNull(launched);
        await service.CheckAsync(true);
        Assert.AreEqual("available", service.Status.Phase);
        await service.DownloadAsync("preview-2-1");
        CollectionAssert.AreEqual(Installer, File.ReadAllBytes(await service.GetVerifiedDownloadAsync()));
    }

    [DataTestMethod]
    [DataRow("x64")]
    [DataRow("arm64")]
    public async Task StableDownloadCarriesVerifiedEvidenceThroughHandoff(string arch)
    {
        var cachedChecks = 0;
        using var service = CreateStableService(arch, request =>
        {
            if (!request.Headers.IfNoneMatch.Any()) return null;
            cachedChecks++;
            return new(HttpStatusCode.NotModified);
        });
        await service.CheckAsync(true);
        var offered = service.Status.AvailableRelease!;
        Assert.AreEqual($"GoatCitadel-Setup-windows-{arch}.exe", offered.Installer.Name);
        await service.DownloadAsync(StableTag);
        Assert.AreEqual("downloaded", service.Status.Phase);
        var installer = await service.GetVerifiedDownloadAsync();
        var sidecar = Path.Join(Path.GetDirectoryName(installer), "release-evidence");
        CollectionAssert.AreEqual(Encoding.UTF8.GetBytes(Certificate), File.ReadAllBytes(
            Path.Join(sidecar, DesktopUpdateEvidence.CertificateName)));
        CollectionAssert.AreEqual(Encoding.UTF8.GetBytes(Proof), File.ReadAllBytes(
            Path.Join(sidecar, DesktopUpdateEvidence.ProofName)));

        await service.CheckAsync(true);
        Assert.AreEqual(1, cachedChecks);
        Assert.AreEqual("downloaded", service.Status.Phase);
        using var host = Process.GetCurrentProcess();
        Assert.ThrowsException<InvalidOperationException>(() =>
            DesktopUpdateHandoff.CreateStartInfo(_root, installer, offered, host, evidence: null));
        ProcessStartInfo? handoff = null;
        await service.LaunchVerifiedDownloadAsync(offered, (file, evidence) =>
        {
            handoff = DesktopUpdateHandoff.CreateStartInfo(_root, file, offered, host, evidence);
        }, CancellationToken.None);
        Assert.IsNotNull(handoff);
        Assert.AreEqual(Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(Certificate))),
            handoff.Environment["GOAT_UPDATE_CERTIFICATE_SHA256"]);
        Assert.AreEqual(Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(Proof))),
            handoff.Environment["GOAT_UPDATE_PROOF_SHA256"]);
    }

    [TestMethod]
    public async Task StableCacheRejectsTamperedOrMissingEvidenceAndCanRepairIt()
    {
        var downloads = 0;
        using var service = CreateStableService("x64", request =>
        {
            if (request.RequestUri!.AbsolutePath.EndsWith(".exe", StringComparison.Ordinal)) downloads++;
            return null;
        });
        await service.CheckAsync(true);
        await service.DownloadAsync(StableTag);
        var installer = await service.GetVerifiedDownloadAsync();
        var offered = service.Status.AvailableRelease!;
        var sidecar = Path.Join(Path.GetDirectoryName(installer), "release-evidence");
        var certificate = Path.Join(sidecar, DesktopUpdateEvidence.CertificateName);
        var proof = Path.Join(sidecar, DesktopUpdateEvidence.ProofName);
        File.WriteAllText(certificate, Certificate.Replace("café", "cafè", StringComparison.Ordinal));
        await Assert.ThrowsExceptionAsync<IOException>(() => service.GetVerifiedDownloadAsync());
        File.WriteAllText(certificate, Certificate);
        File.Delete(proof);
        var launched = false;
        await Assert.ThrowsExceptionAsync<IOException>(() => service.LaunchVerifiedDownloadAsync(
            offered, (_, _) => launched = true, CancellationToken.None));
        Assert.IsFalse(launched);

        await service.CheckAsync(true);
        Assert.AreEqual("available", service.Status.Phase);
        await service.DownloadAsync(StableTag);
        Assert.AreEqual(installer, await service.GetVerifiedDownloadAsync());
        Assert.AreEqual(1, downloads);
    }

    [TestMethod]
    public async Task SnoozeSurvivesRestartAndNewBuild()
    {
        var now = DateTimeOffset.UtcNow;
        using (var first = CreateService(now: () => now))
        {
            var notices = 0;
            first.Notification += _ => notices++;
            await first.CheckAsync(true);
            Assert.AreEqual(1, notices);
            await first.SnoozeAsync();
        }
        using var second = CreateService(sequence: 3, now: () => now.AddHours(1));
        var repeats = 0;
        second.Notification += _ => repeats++;
        await second.CheckAsync(true);
        Assert.AreEqual(0, repeats);
        Assert.AreEqual(3L, second.Status.AvailableRelease!.BuildSequence);
        now = now.AddDays(2);
        await second.CheckAsync(true);
        Assert.AreEqual(1, repeats);
    }

    [TestMethod]
    public async Task RateLimitPreventsRepeatedManualRequests()
    {
        var requests = 0;
        using var http = new DesktopUpdateHttp(new Handler(_ =>
        {
            requests++;
            var response = new HttpResponseMessage(HttpStatusCode.TooManyRequests);
            response.Headers.RetryAfter = new(System.TimeSpan.FromHours(1));
            return response;
        }));
        using var service = new DesktopUpdateService(_root, http, architecture: "x64");
        await service.CheckAsync(true);
        await service.CheckAsync(true);
        Assert.AreEqual(1, requests);
        Assert.AreEqual("error", service.Status.Phase);
        Assert.IsNull(service.Status.LastSuccessfulCheck);
    }

    [TestMethod]
    public async Task ConditionalChecksReuseValidatedMetadataAndRespectTheAutomaticInterval()
    {
        var apiCalls = 0;
        var metadataCalls = 0;
        using var http = new DesktopUpdateHttp(new Handler(request =>
        {
            if (request.RequestUri!.Host != "api.github.com") { metadataCalls++; return Json(Manifest()); }
            apiCalls++;
            if (apiCalls > 1)
            {
                Assert.AreEqual("\"release-list\"", request.Headers.IfNoneMatch.Single().Tag);
                return new(HttpStatusCode.NotModified);
            }
            var response = Json("[" + Release() + "]");
            response.Headers.ETag = new("\"release-list\"");
            return response;
        }));
        using var service = new DesktopUpdateService(_root, http, architecture: "x64");
        await service.CheckAsync(true);
        await service.CheckAsync();
        Assert.AreEqual(1, apiCalls);
        await service.CheckAsync(true);
        Assert.AreEqual(2, apiCalls);
        Assert.AreEqual(1, metadataCalls);
        Assert.AreEqual("available", service.Status.Phase);
        Assert.IsNotNull(service.Status.LastSuccessfulCheck);
    }

    [TestMethod]
    public async Task StartupRefreshesPersistedOfferBeforeItsNextAutomaticDeadline()
    {
        var now = DateTimeOffset.UtcNow;
        using (var first = CreateService(now: () => now)) await first.CheckAsync();
        using var restarted = CreateService(sequence: 3, now: () => now.AddMinutes(1));
        var notices = 0;
        restarted.Notification += _ => notices++;
        await restarted.CheckAsync();
        Assert.AreEqual("available", restarted.Status.Phase);
        Assert.AreEqual(3L, restarted.Status.AvailableRelease!.BuildSequence);
        Assert.AreEqual(now.AddMinutes(1), restarted.Status.LastSuccessfulCheck);
        Assert.AreEqual(0, notices, "A startup refresh must preserve the existing notification snooze.");
    }

    [TestMethod]
    public async Task FailedStartupAttemptKeepsItsAutomaticRetryBackoff()
    {
        var now = DateTimeOffset.UtcNow;
        var requests = 0;
        using var http = new DesktopUpdateHttp(new Handler(_ => {
            requests++;
            throw new HttpRequestException("offline");
        }));
        using var service = new DesktopUpdateService(_root, http, () => now, "x64");
        await service.CheckAsync();
        Assert.AreEqual("error", service.Status.Phase);
        now = now.AddMinutes(1);
        await service.CheckAsync();
        Assert.AreEqual(1, requests);
        now = service.Status.NextCheckAt!.Value;
        await service.CheckAsync();
        Assert.AreEqual(2, requests);
        Assert.IsNull(service.Status.LastSuccessfulCheck);
    }

    [TestMethod]
    public async Task ChecksumMismatchAndWrongOfferNeverPublishAnInstaller()
    {
        using var service = CreateService(installer: Encoding.UTF8.GetBytes(new string('x', Installer.Length)));
        await service.CheckAsync(true);
        await service.DownloadAsync("preview-stale");
        await service.DownloadAsync("preview-2-1");
        Assert.AreEqual("error", service.Status.Phase);
        Assert.IsNull(service.Status.DownloadedPath);
        Assert.AreEqual(0, Directory.GetFiles(Path.Join(_root, "runtime", "updates"), "*.partial", SearchOption.AllDirectories).Length);
        Assert.AreEqual(0, Directory.GetFiles(Path.Join(_root, "runtime", "updates"), "*.exe", SearchOption.AllDirectories).Length);
    }

    [TestMethod]
    public async Task OlderPublishedBuildCannotReplacePreviouslySeenPreview()
    {
        using (var newer = CreateService(sequence: 5)) await newer.CheckAsync(true);
        using var older = CreateService(sequence: 4);
        await older.CheckAsync(true);
        Assert.IsNull(older.Status.AvailableRelease);
    }

    [TestMethod]
    public async Task OfflineChecksDoNotClaimSuccessAndStableRequiresEvidence()
    {
        using var http = new DesktopUpdateHttp(new Handler(_ => throw new HttpRequestException("offline")));
        using var offline = new DesktopUpdateService(_root, http, architecture: "x64");
        await offline.CheckAsync(true);
        Assert.AreEqual("error", offline.Status.Phase);
        Assert.IsNull(offline.Status.LastSuccessfulCheck);
        using var stable = CreateService();
        await stable.SetChannelAsync("stable");
        Assert.AreEqual("No signed Stable update available.", stable.Status.Message);
    }

    [TestMethod]
    public void BridgeRejectsUnknownActionsAndRendererSuppliedPaths()
    {
        var origin = "http://127.0.0.1:5175";
        string Request(object action) => JsonSerializer.Serialize(new {
            type = "goatcitadel.updates.request", requestId = Guid.NewGuid().ToString(), action });
        Assert.IsNotNull(DesktopUpdatePolicy.ReadRequest(origin, origin, Request("check")));
        Assert.IsNotNull(DesktopUpdatePolicy.ReadRequest(origin, origin,
            Request("install").Replace("}", ",\"releaseTag\":\"preview-2-1\"}")));
        foreach (var action in new object[] { "install", "execute", 123, false })
            Assert.IsNull(DesktopUpdatePolicy.ReadRequest(origin, origin, Request(action)));
        Assert.IsNull(DesktopUpdatePolicy.ReadRequest(origin, origin,
            Request("check").Replace("}", ",\"url\":\"https://example.com/setup.exe\"}")));
        Assert.IsNull(DesktopUpdatePolicy.ReadRequest("http://localhost:5175", origin, Request("check")));
        Assert.IsNull(DesktopUpdatePolicy.ReadRequest(origin, origin, new string('x', 4097)));
    }

    [TestMethod]
    public async Task ChoosesHighestSequenceEvenWhenGitHubReturnsOlderReleaseFirst()
    {
        using var http = new DesktopUpdateHttp(new Handler(request =>
        {
            if (request.RequestUri!.Host == "api.github.com") return Json("[" + Release(2) + "," + Release(8) + "]");
            return Json(Manifest(request.RequestUri.AbsolutePath.Contains("preview-8-", StringComparison.Ordinal) ? 8 : 2));
        }));
        using var service = new DesktopUpdateService(_root, http, architecture: "x64");
        await service.CheckAsync(true);
        Assert.AreEqual(8L, service.Status.AvailableRelease!.BuildSequence);
    }

    [TestMethod]
    public async Task InterruptedDownloadLeavesNoInstallerAndCanBeRetried()
    {
        using var service = CreateService();
        await service.CheckAsync(true);
        using var cancel = new CancellationTokenSource();
        service.Changed += status => { if (status.Phase == "downloading" && status.DownloadedBytes > 0) cancel.Cancel(); };
        await service.DownloadAsync("preview-2-1", cancel.Token);
        Assert.AreEqual("error", service.Status.Phase);
        Assert.IsNull(service.Status.DownloadedPath);
        Assert.AreEqual(0, Directory.GetFiles(Path.Join(_root, "runtime", "updates"), "*.partial", SearchOption.AllDirectories).Length);
        await service.DownloadAsync("preview-2-1");
        Assert.AreEqual("downloaded", service.Status.Phase);
        using var restarted = CreateService();
        await restarted.CheckAsync();
        Assert.AreEqual("downloaded", restarted.Status.Phase);
    }

    [TestMethod]
    public async Task PersistedRateLimitAppliesAfterRestartAndChannelChanges()
    {
        var requests = 0;
        HttpResponseMessage Limited(HttpRequestMessage request)
        {
            requests++;
            var response = new HttpResponseMessage(HttpStatusCode.TooManyRequests);
            response.Headers.RetryAfter = new(TimeSpan.FromHours(1));
            return response;
        }
        using (var first = new DesktopUpdateService(_root, new DesktopUpdateHttp(new Handler(Limited)), architecture: "x64"))
            await first.CheckAsync(true);
        using var restarted = new DesktopUpdateService(_root, new DesktopUpdateHttp(new Handler(Limited)), architecture: "x64");
        await restarted.CheckAsync(true);
        await restarted.SetChannelAsync("stable");
        Assert.AreEqual(1, requests);
    }

    private DesktopUpdateService CreateService(long sequence = 2, byte[]? installer = null, Func<DateTimeOffset>? now = null)
    {
        var http = new DesktopUpdateHttp(new Handler(request =>
        {
            if (request.RequestUri!.Host == "api.github.com") return Json("[" + Release(sequence) + "]");
            if (request.RequestUri.AbsolutePath.EndsWith("desktop-update.json", StringComparison.Ordinal)) return Json(Manifest(sequence));
            return new(HttpStatusCode.OK) { Content = new ByteArrayContent(installer ?? Installer) };
        }));
        return new(_root, http, now, "x64");
    }

    private DesktopUpdateService CreateStableService(
        string arch, Func<HttpRequestMessage, HttpResponseMessage?> respond)
    {
        var store = new DesktopUpdateStore(_root);
        store.Write(store.Read() with { Channel = "stable" });
        var http = new DesktopUpdateHttp(new Handler(request =>
        {
            var response = respond(request);
            if (response is not null) return response;
            if (request.RequestUri!.Host == "api.github.com")
            {
                response = Json("[" + Release(stable: true) + "]");
                response.Headers.ETag = new EntityTagHeaderValue("\"stable-fixture\"");
                return response;
            }
            return new(HttpStatusCode.OK) { Content = new ByteArrayContent(Installer) };
        }));
        return new(_root, http, now: null, architecture: arch, readStableRelease: (_, _) =>
        {
            using var manifest = JsonDocument.Parse(Manifest(stable: true));
            return Task.FromResult<VerifiedStableRelease?>(
                new(manifest.RootElement.Clone(), new DesktopUpdateEvidence(Certificate, Proof)));
        });
    }

    private static string Release(long sequence = 2, bool includeArm = true, bool stable = false)
    {
        var tag = stable ? StableTag : $"preview-{sequence}-1";
        var names = new List<string> { "GoatCitadel-Setup-windows-x64.exe", "GoatCitadel-Setup-windows-x64.exe.sha256" };
        if (stable) names.AddRange([DesktopUpdateEvidence.CertificateName, DesktopUpdateEvidence.ProofName]);
        else names.Add("desktop-update.json");
        if (includeArm) names.AddRange(new[] { "GoatCitadel-Setup-windows-arm64.exe", "GoatCitadel-Setup-windows-arm64.exe.sha256" });
        return JsonSerializer.Serialize(new
        {
            tag_name = tag, draft = false, prerelease = !stable, published_at = "2026-09-19T00:00:00Z", body = "A bug fix.",
            assets = names.Select(name => new { name, state = "uploaded", size = name.EndsWith(".exe", StringComparison.Ordinal) ? Installer.Length : 128,
                browser_download_url = $"https://github.com/{DesktopUpdatePolicy.Repository}/releases/download/{tag}/{name}" }),
        });
    }

    private static string Manifest(long sequence = 2, bool stable = false)
    {
        var assets = new Dictionary<string, object>();
        foreach (var arch in new[] { "x64", "arm64" })
            assets["windows-" + arch] = new { name = $"GoatCitadel-Setup-windows-{arch}.exe", sizeBytes = Installer.Length,
                sha256 = Convert.ToHexString(SHA256.HashData(Installer)).ToLowerInvariant() };
        return JsonSerializer.Serialize(new { schemaVersion = 1, product = "GoatCitadel", repository = DesktopUpdatePolicy.Repository,
            version = stable ? "1.0.0" : $"0.1.0-preview.{sequence}.1", sourceCommit = new string('b', 40), buildSequence = sequence,
            tag = stable ? StableTag : $"preview-{sequence}-1", channel = stable ? "stable" : "preview", publisherSigned = stable, assets });
    }

    private static HttpResponseMessage Json(string value) => new(HttpStatusCode.OK)
        { Content = new StringContent(value, Encoding.UTF8, "application/json") };

    private sealed class Handler(Func<HttpRequestMessage, HttpResponseMessage> respond) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => Task.FromResult(respond(request));
    }
}
