using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace GoatCitadel.MissionControl.Windows.Tests;

[TestClass]
public sealed class TrayStartTests
{
    [TestMethod]
    public void AFailedStartIsReportedOnceAndLeavesTheWindowClosed()
    {
        var start = new TrayStart(startedInTray: true);

        Assert.IsTrue(start.TakeFailureNotice(trayAvailable: true));
        Assert.IsTrue(start.StaysInTray(trayAvailable: true));
        Assert.IsFalse(start.TakeFailureNotice(trayAvailable: true));
    }

    [DataTestMethod]
    [DataRow(false, true)]
    [DataRow(true, false)]
    public void AStartWithAWindowNeedsNoNotice(bool startedInTray, bool trayAvailable)
    {
        var start = new TrayStart(startedInTray);

        Assert.IsFalse(start.StaysInTray(trayAvailable));
        Assert.IsFalse(start.TakeFailureNotice(trayAvailable));
    }

    [TestMethod]
    public void OpeningTheWindowEndsTheTrayStart()
    {
        var start = new TrayStart(startedInTray: true);
        start.MarkSeen();

        Assert.IsFalse(start.StaysInTray(trayAvailable: true));
        Assert.IsFalse(start.TakeFailureNotice(trayAvailable: true));
    }

    [TestMethod]
    public void OnlyAFailedRuntimeSaysSchedulesAndChannelsStopped()
    {
        StringAssert.Contains(TrayStart.FailureNotice(windowOnly: false).Body, "Schedules and channels aren't running");
        Assert.IsFalse(TrayStart.FailureNotice(windowOnly: true).Body.Contains("chedules", StringComparison.Ordinal));
    }

    [TestMethod]
    public void AFailedReadIsNotCalledAChange()
    {
        Assert.AreEqual("Windows didn't let GoatCitadel read this setting. Denied.", StartWithWindows.FailureMessage("status", "Denied."));
        Assert.AreEqual("Windows didn't allow this change. Denied.", StartWithWindows.FailureMessage("on", "Denied."));
        StringAssert.StartsWith(StartWithWindows.FailureMessage("open-windows-settings", "Denied."), "Windows Settings didn't open.");
    }
}
