using System.Text.Json;
using GoatCitadel.MissionControl.Windows.Models;
using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace GoatCitadel.MissionControl.Windows.Tests;

[TestClass]
public class DesktopUpdateWaitTests
{
    private static readonly DateTimeOffset Now = DateTimeOffset.Parse("2026-12-23T12:00:00Z");
    private static readonly DesktopUpdateRelease Release = new("1.0.1", new string('a', 40), 1, "v1.0.1", "stable",
        Now, "", new DesktopUpdateAsset("setup.exe", "", 1, new string('b', 64)), true);

    private static RunningWork Work(params string[] titles) =>
        new("ready", titles.Select(title => new RunningWorkItem("chat", title)).ToArray(), titles.Length);

    [TestMethod]
    public void InstallsOnlyAfterTwoQuietChecksInARow()
    {
        var wait = new DesktopUpdateWait();
        wait.Start(Release, Work("Heat pumps"));
        Assert.AreEqual("v1.0.1", wait.ReleaseTag);
        Assert.IsFalse(wait.Observe(Work("Heat pumps")));
        Assert.IsFalse(wait.Observe(RunningWork.None));
        Assert.AreEqual("finishing", wait.Status!.State);
        Assert.IsFalse(wait.Observe(Work("Next step")));
        Assert.AreEqual("running", wait.Status!.State);
        Assert.IsFalse(wait.Observe(RunningWork.None));
        Assert.IsTrue(wait.Observe(RunningWork.None));
    }

    [TestMethod]
    public void AFailedCheckNeverCountsAsQuiet()
    {
        var wait = new DesktopUpdateWait();
        wait.Start(Release, null);
        Assert.AreEqual("unknown", wait.Status!.State);
        Assert.IsFalse(wait.Observe(RunningWork.None));
        Assert.IsFalse(wait.Observe(null));
        Assert.IsFalse(wait.Observe(RunningWork.None));
        Assert.IsTrue(wait.Observe(RunningWork.None));
    }

    [TestMethod]
    public void ACancelledWaitNeverInstalls()
    {
        var wait = new DesktopUpdateWait();
        wait.Start(Release, Work("Heat pumps"));
        wait.Observe(RunningWork.None);
        wait.Cancel();
        Assert.IsNull(wait.Status);
        Assert.IsNull(wait.ReleaseTag);
        Assert.IsFalse(wait.Observe(RunningWork.None));
    }

    [TestMethod]
    public void AnotherWaitForTheSameReleaseIsADifferentWait()
    {
        var wait = new DesktopUpdateWait();
        wait.Start(Release, Work("Heat pumps"));
        var first = wait.Generation;
        Assert.AreEqual(first, wait.Generation);
        wait.Cancel();
        Assert.AreNotEqual(first, wait.Generation);
        wait.Start(Release, Work("Heat pumps"));
        Assert.AreNotEqual(first, wait.Generation);
        Assert.AreEqual("v1.0.1", wait.ReleaseTag);
    }

    [TestMethod]
    public void ARoutineUpdateCheckDoesNotEndTheWaitButANewDownloadDoes()
    {
        var wait = new DesktopUpdateWait();
        wait.Start(Release, Work("Heat pumps"));
        var ready = new DesktopUpdateStatus { Phase = "downloaded", AvailableRelease = Release, DownloadedPath = "setup.exe" };
        Assert.AreEqual("go", wait.Readiness(ready));
        Assert.AreEqual("hold", wait.Readiness(ready with { Phase = "checking" }));
        Assert.AreEqual("hold", wait.Readiness(ready with { Phase = "error" }));
        Assert.AreEqual("gone", wait.Readiness(ready with { Phase = "available", AvailableRelease = Release with { Tag = "v1.0.2" } }));
        Assert.AreEqual("gone", wait.Readiness(ready with { Phase = "available", DownloadedPath = null }));
    }

    [TestMethod]
    public void ReadsTheLauncherListAndRejectsAnythingElse()
    {
        var work = DesktopUpdateWait.ReadWork("""
            {"state":"ready","items":[{"kind":"schedule","title":"Morning brief","startedAt":"2026-12-23T11:59:00.000Z"},
            {"kind":"chat","title":"Trip","waitingOnYou":true}],"total":3}
            """);
        Assert.AreEqual(3, work.Total);
        Assert.AreEqual("Schedule, 1 minute", DesktopUpdateWaitCopy.Detail(work.Items[0], Now));
        Assert.AreEqual("Chat, waiting for you", DesktopUpdateWaitCopy.Detail(work.Items[1], Now));
        Assert.AreEqual(0, DesktopUpdateWait.ReadWork("""{"state":"stopped","items":[],"total":0}""").Total);
        foreach (var json in new[] { "", "null", "{}", "[]", """{"state":"ready","total":0}""",
            """{"state":"odd","items":[],"total":0}""", """{"state":"ready","items":[null],"total":1}""",
            """{"state":"ready","items":[{"kind":"other","title":"x"}],"total":1}""",
            """{"state":"ready","items":[{"kind":"chat"}],"total":1}""",
            """{"state":"ready","items":[{"kind":"chat","title":"x"}],"total":0}""" })
            Assert.ThrowsException<JsonException>(() => DesktopUpdateWait.ReadWork(json), json);
    }

    [TestMethod]
    public void SaysWhatIsRunningInPlainWords()
    {
        Assert.AreEqual("Something is still running. Updating now would stop it.", DesktopUpdateWaitCopy.Intro(Work("a")));
        Assert.AreEqual("2 things are still running. Updating now would stop them.", DesktopUpdateWaitCopy.Intro(Work("a", "b")));
        StringAssert.Contains(DesktopUpdateWaitCopy.Intro(null), "could not check");
        Assert.AreEqual("Update when it finishes", DesktopUpdateWaitCopy.WaitButton(Work("a")));
        Assert.AreEqual("Update when they finish", DesktopUpdateWaitCopy.WaitButton(Work("a", "b")));
        Assert.AreEqual("Wait and check again", DesktopUpdateWaitCopy.WaitButton(null));
        string Detail(TimeSpan ago) => DesktopUpdateWaitCopy.Detail(new("chat", "a", Now - ago), Now);
        Assert.AreEqual("Chat, just started", Detail(TimeSpan.FromSeconds(20)));
        Assert.AreEqual("Chat, 12 minutes", Detail(TimeSpan.FromMinutes(12)));
        Assert.AreEqual("Chat, 1 hour", Detail(TimeSpan.FromMinutes(75)));
        Assert.AreEqual("Background", DesktopUpdateWaitCopy.Detail(new("background", "a"), Now));
    }

    [TestMethod]
    public void NamesFiveAndCountsTheRest()
    {
        var work = Work("a", "b", "c", "d", "e", "f") with { Total = 25 };
        Assert.AreEqual("And 20 more", DesktopUpdateWaitCopy.More(work));
        Assert.IsNull(DesktopUpdateWaitCopy.More(Work("a")));
        Assert.AreEqual("Updating to 1.0.1 when running work finishes.\nStill running: a, b, c, d, e. And 20 more.",
            DesktopUpdateWaitCopy.Waiting(new("1.0.1", "running", work)));
    }

    [TestMethod]
    public void SettingsCanCancelAWaitAndSeesItInTheStatus()
    {
        const string origin = "http://127.0.0.1:5173";
        var request = JsonSerializer.Serialize(new
        { type = "goatcitadel.updates.request", requestId = Guid.NewGuid().ToString(), action = "cancel-wait" });
        Assert.AreEqual("cancel-wait", DesktopUpdatePolicy.ReadRequest(origin, origin, request)!.Action);
        Assert.IsNull(DesktopUpdatePolicy.ReadRequest("https://example.com", origin, request));
        var json = JsonSerializer.Serialize(new DesktopUpdateStatus { Waiting = new("1.0.1", "running", Work("Trip")) },
            DesktopUpdatePolicy.Json);
        StringAssert.Contains(json, "\"waiting\":{\"version\":\"1.0.1\",\"state\":\"running\",\"work\":{");
        StringAssert.Contains(json, "\"title\":\"Trip\"");
    }
}
