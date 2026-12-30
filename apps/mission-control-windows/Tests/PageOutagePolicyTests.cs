using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace GoatCitadel.MissionControl.Windows.Tests;

[TestClass]
public sealed class PageOutagePolicyTests
{
    private static readonly WatchdogObservation Slow = WatchdogObservation.StatusFailed("status check timed out");
    private static readonly WatchdogObservation Down = WatchdogObservation.Unhealthy("gateway not ready");

    private static PageOutageView Fail(PageOutagePolicy policy, WatchdogObservation observation, bool pageShown = true, bool gaveUp = false) =>
        policy.ObserveFailure(observation, pageShown, gaveUp, failedChecksBeforeRecovery: 3);

    [TestMethod]
    public void KeepsThePageUntilTheThirdFailedCheckInARow()
    {
        var policy = new PageOutagePolicy();
        Assert.AreEqual(PageOutageView.Reconnecting, Fail(policy, Slow));
        Assert.AreEqual(PageOutageView.Reconnecting, Fail(policy, Down));
        Assert.AreEqual(PageOutageView.Recovery, Fail(policy, Slow));
    }

    [TestMethod]
    public void AGoodCheckStartsTheCountAgain()
    {
        var policy = new PageOutagePolicy();
        Fail(policy, Slow);
        Fail(policy, Slow);
        Assert.IsTrue(policy.IsReconnecting);
        policy.Reset();
        Assert.IsFalse(policy.IsReconnecting);
        Assert.AreEqual(PageOutageView.Reconnecting, Fail(policy, Slow));
        Assert.AreEqual(PageOutageView.Reconnecting, Fail(policy, Slow));
        Assert.AreEqual(PageOutageView.Recovery, Fail(policy, Slow));
    }

    [TestMethod]
    public void GoesStraightToRecoveryWhenNoPageIsShown()
    {
        var policy = new PageOutagePolicy();
        Assert.AreEqual(PageOutageView.Recovery, Fail(policy, Slow, pageShown: false));
        Assert.IsFalse(policy.IsReconnecting);
    }

    [TestMethod]
    public void GoesStraightToRecoveryWhenWaitingCannotHelp()
    {
        Assert.AreEqual(PageOutageView.Recovery, Fail(new PageOutagePolicy(), WatchdogObservation.Stopped));
        Assert.AreEqual(PageOutageView.Recovery, Fail(new PageOutagePolicy(), WatchdogObservation.NotRetryable("port in use")));
        Assert.AreEqual(PageOutageView.Recovery, Fail(new PageOutagePolicy(), Down, gaveUp: true));
    }

    [TestMethod]
    public void APageBelongsToTheGatewayItWasLoadedFor()
    {
        Assert.IsTrue(PageOutagePolicy.IsSameGateway("http://127.0.0.1:8787/", "http://127.0.0.1:8787"));
        Assert.IsFalse(PageOutagePolicy.IsSameGateway("http://127.0.0.1:8787", "http://127.0.0.1:8788"));
        Assert.IsFalse(PageOutagePolicy.IsSameGateway(null, "http://127.0.0.1:8787"));
    }

    [TestMethod]
    public void RecoveryEndsReconnecting()
    {
        var policy = new PageOutagePolicy();
        Fail(policy, Slow);
        Fail(policy, WatchdogObservation.Stopped);
        Assert.IsFalse(policy.IsReconnecting);
    }

    [TestMethod]
    public void RecoveryComesOnTheCheckThatRestartsTheGateway()
    {
        var settings = GatewayWatchdogSettings.Defaults;
        var watchdog = new GatewayWatchdog(settings);
        var policy = new PageOutagePolicy();
        watchdog.Observe(WatchdogObservation.Healthy);
        for (var check = 1; check <= settings.FailedChecksBeforeRestart; check++)
        {
            var restarts = watchdog.Observe(Slow).Action == WatchdogAction.Restart;
            var view = policy.ObserveFailure(Slow, pageShown: true, watchdog.GaveUp, watchdog.FailedChecksBeforeRestart);
            Assert.AreEqual(restarts, view == PageOutageView.Recovery, $"check {check}");
        }
    }
}
