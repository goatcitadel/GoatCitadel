using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace GoatCitadel.MissionControl.Windows.Tests;

[TestClass]
public sealed class NavigationPolicyTests
{
    [DataTestMethod]
    [DataRow("http://127.0.0.1:5173/chat")]
    [DataRow("https://localhost:8787/status")]
    [DataRow("http://[::1]:5173/")]
    public void AllowsLoopbackHttpTargets(string target)
    {
        Assert.IsTrue(NavigationPolicy.TryValidateBrowserTarget(target, out _, out var error), error);
    }

    [DataTestMethod]
    [DataRow("file:///C:/Windows/System32/calc.exe")]
    [DataRow("https://example.com")]
    [DataRow("http://user:pass@127.0.0.1:5173")]
    [DataRow("goatcitadel://open?route=/ops/activity")]
    public void RejectsExternalOrUnsafeTargets(string target)
    {
        Assert.IsFalse(NavigationPolicy.TryValidateBrowserTarget(target, out _, out _));
    }

    [DataTestMethod]
    [DataRow("/ops/activity")]
    [DataRow("/ops/approvals?approvalId=ap-1")]
    public void AllowsLocalRoutes(string route)
    {
        Assert.IsTrue(NavigationPolicy.IsAllowedLocalRoute(route));
    }

    [DataTestMethod]
    [DataRow("https://auth.openai.com/oauth/authorize?response_type=code")]
    [DataRow("https://auth.openai.com:443/oauth/authorize")]
    public void RoutesOpenAIAuthorizationOnlyAsAnExternalPopup(string target)
    {
        Assert.AreEqual(NewWindowDisposition.OpenInBrowser,
            NavigationPolicy.ClassifyNewWindowTarget(target, isUserInitiated: false, out _, out var error), error);
        Assert.IsFalse(NavigationPolicy.TryValidateBrowserTarget(target, out _, out _));
    }

    [DataTestMethod]
    [DataRow("https://example.com")]
    [DataRow("http://auth.openai.com/oauth/authorize")]
    [DataRow("https://auth.openai.com:444/oauth/authorize")]
    [DataRow("https://auth.openai.com.evil.test/oauth/authorize")]
    [DataRow("https://user@auth.openai.com/oauth/authorize")]
    [DataRow("https://auth.openai.com/oauth/token")]
    [DataRow("https://auth.openai.com/oauth/authorize#fragment")]
    [DataRow("//example.com")]
    [DataRow("ops/activity")]
    public void RejectsNonLocalRoutes(string route)
    {
        Assert.IsFalse(NavigationPolicy.IsAllowedLocalRoute(route));
    }

    [DataTestMethod]
    [DataRow("http://127.0.0.1:5173/cowork")]
    [DataRow("https://localhost:8787/status")]
    public void RoutesLoopbackPopupsToBrowser(string target)
    {
        Assert.AreEqual(
            NewWindowDisposition.OpenInBrowser,
            NavigationPolicy.ClassifyNewWindowTarget(target, isUserInitiated: false, out var uri, out var error),
            error);
        // The routed URI must itself re-validate as an allowed loopback browser target.
        Assert.IsTrue(NavigationPolicy.TryValidateBrowserTarget(uri.ToString(), out _, out _));
    }

    [DataTestMethod]
    [DataRow("https://example.com")]
    [DataRow("http://10.0.0.5/admin")]
    [DataRow("file:///C:/Windows/System32/calc.exe")]
    [DataRow("http://user:pass@127.0.0.1:5173")]
    [DataRow("")]
    [DataRow("   ")]
    [DataRow("http://auth.openai.com/oauth/authorize")]
    [DataRow("https://auth.openai.com:444/oauth/authorize")]
    [DataRow("https://auth.openai.com.evil.test/oauth/authorize")]
    [DataRow("https://auth.openai.com/oauth/token")]
    [DataRow("https://auth.openai.com/oauth/authorize#fragment")]
    public void RejectsUnapprovedProgrammaticPopups(string? target)
    {
        Assert.AreEqual(
            NewWindowDisposition.Reject,
            NavigationPolicy.ClassifyNewWindowTarget(target, isUserInitiated: false, out _, out var error));
        Assert.IsFalse(string.IsNullOrEmpty(error));
    }

    [DataTestMethod]
    [DataRow("https://example.com/source?q=a%20b#section")]
    [DataRow("http://example.com/source")]
    public void OpensClickedWebLinksInTheSystemBrowser(string target)
    {
        Assert.AreEqual(NewWindowDisposition.OpenInBrowser,
            NavigationPolicy.ClassifyNewWindowTarget(target, isUserInitiated: true, out var popup, out var error), error);
        Assert.IsTrue(NavigationPolicy.TryGetExternalNavigationTarget(
            target, isUserInitiated: true, isRedirected: false, out var navigation));
        Assert.AreEqual(target, popup.AbsoluteUri);
        Assert.AreEqual(target, navigation.AbsoluteUri);
        Assert.IsFalse(NavigationPolicy.TryValidateBrowserTarget(target, out _, out _));
    }

    [DataTestMethod]
    [DataRow("file:///C:/Windows/System32/calc.exe")]
    [DataRow("javascript:void(0)")]
    [DataRow("https://user:pass@example.com/source")]
    [DataRow("https://exam\nple.com/source")]
    public void RejectsUnsafeClickedTargets(string target)
    {
        Assert.AreEqual(NewWindowDisposition.Reject,
            NavigationPolicy.ClassifyNewWindowTarget(target, isUserInitiated: true, out _, out _));
        Assert.IsFalse(NavigationPolicy.TryGetExternalNavigationTarget(
            target, isUserInitiated: true, isRedirected: false, out _));
    }

    [DataTestMethod]
    [DataRow("https://example.com/source", false, false)]
    [DataRow("https://example.com/source", true, true)]
    [DataRow("http://127.0.0.1:5173/chat", true, false)]
    public void KeepsAutomaticAndLocalNavigationOutOfTheSystemBrowser(
        string target, bool isUserInitiated, bool isRedirected)
    {
        Assert.IsFalse(NavigationPolicy.TryGetExternalNavigationTarget(target, isUserInitiated, isRedirected, out _));
    }
}
