using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace GoatCitadel.MissionControl.Windows.Tests;

[TestClass]
public sealed class WebPermissionPolicyTests
{
    private const string MissionControl = "http://127.0.0.1:18788/";

    [DataTestMethod]
    [DataRow("http://127.0.0.1:18788/")]
    [DataRow("http://127.0.0.1:18788/chat?session=abc")]
    public void AllowsTheMicrophoneForMissionControl(string requestUri)
    {
        Assert.AreEqual(HostPermissionDecision.Allow,
            WebPermissionPolicy.Decide(HostPermission.Microphone, requestUri, MissionControl));
    }

    [DataTestMethod]
    [DataRow("https://example.com/")]
    [DataRow("http://127.0.0.1:18789/")]
    [DataRow("http://localhost:18788/")]
    [DataRow("https://127.0.0.1:18788/")]
    [DataRow("http://user:pass@127.0.0.1:18788/")]
    [DataRow("about:srcdoc")]
    [DataRow("null")]
    [DataRow("")]
    [DataRow(null)]
    public void DeniesTheMicrophoneEverywhereElse(string? requestUri)
    {
        Assert.AreEqual(HostPermissionDecision.Deny,
            WebPermissionPolicy.Decide(HostPermission.Microphone, requestUri, MissionControl));
    }

    [TestMethod]
    public void DeniesTheMicrophoneBeforeTheRuntimeIsKnown()
    {
        Assert.AreEqual(HostPermissionDecision.Deny,
            WebPermissionPolicy.Decide(HostPermission.Microphone, MissionControl, null));
        Assert.AreEqual(HostPermissionDecision.Deny,
            WebPermissionPolicy.Decide(HostPermission.Microphone, MissionControl, "https://example.com/"));
    }

    [TestMethod]
    public void DeniesEveryOtherPermissionEvenForMissionControl()
    {
        Assert.AreEqual(HostPermissionDecision.Deny,
            WebPermissionPolicy.Decide(HostPermission.Other, MissionControl, MissionControl));
    }

    [TestMethod]
    public void LeavesMissionControlNotificationsToTheHostPrompt()
    {
        Assert.AreEqual(HostPermissionDecision.Default,
            WebPermissionPolicy.Decide(HostPermission.Notifications, MissionControl, MissionControl));
        Assert.AreEqual(HostPermissionDecision.Deny,
            WebPermissionPolicy.Decide(HostPermission.Notifications, "https://example.com/", MissionControl));
    }
}
