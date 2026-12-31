using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace GoatCitadel.MissionControl.Windows.Tests;

[TestClass]
public sealed class PageNotificationsTests
{
    [TestMethod]
    [DataRow("reply:turn-1", true)]
    [DataRow("test", true)]
    [DataRow("inbox:w:approval-1", false)]
    [DataRow("", false)]
    [DataRow(null, false)]
    public void ShowsOnlyWhatTheHostDoesNotAnnounceItself(string? tag, bool shown) =>
        Assert.AreEqual(shown, PageNotifications.ShouldShow(tag));

    [TestMethod]
    public void AClickRunsOnlyItsOwnNotification()
    {
        var notifications = new PageNotifications();
        var clicked = new List<string>();
        var first = notifications.Remember(() => clicked.Add("first"));
        notifications.Remember(() => clicked.Add("second"));

        Assert.IsTrue(notifications.TryClick(first));
        CollectionAssert.AreEqual(new[] { "first" }, clicked);
        Assert.IsFalse(notifications.TryClick("route=%2Fsystem"));
        Assert.IsFalse(new PageNotifications().TryClick(first));
        Assert.IsTrue(PageNotifications.IsPageArgument(first));
        Assert.IsFalse(PageNotifications.IsPageArgument("route=%2Fsystem"));
    }

    [TestMethod]
    public void ForgetsTheOldestOnes()
    {
        var notifications = new PageNotifications();
        var oldest = notifications.Remember(() => { });
        for (var i = 0; i < 50; i++) notifications.Remember(() => { });
        Assert.IsFalse(notifications.TryClick(oldest));
    }
}
