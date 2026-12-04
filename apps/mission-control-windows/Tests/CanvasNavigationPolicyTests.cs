using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace GoatCitadel.MissionControl.Windows.Tests;

[TestClass]
public class CanvasNavigationPolicyTests
{
    [TestMethod]
    public void CanvasRelayMustBelongToTheCurrentCockpit()
    {
        const string cockpit = "http://127.0.0.1:5173/chat";
        Assert.IsTrue(CanvasNavigationPolicy.IsRelay(cockpit, "http://127.0.0.1:5173/canvas-widget-frame.html"));
        Assert.IsFalse(CanvasNavigationPolicy.IsRelay(cockpit, "http://127.0.0.1:8787/canvas-widget-frame.html"));
        Assert.IsFalse(CanvasNavigationPolicy.IsRelay(cockpit, "http://127.0.0.1:5173/canvas-widget-frame.html?other=1"));
    }

    [TestMethod]
    public void DescendantCanLoadItsInlineDocumentOnly()
    {
        Assert.IsTrue(CanvasNavigationPolicy.IsInlineDocument("about:srcdoc"));
        Assert.IsFalse(CanvasNavigationPolicy.IsInlineDocument("http://127.0.0.1:5173/chat"));
    }

    [TestMethod]
    public void PopupSourceMatchesTrackedChildEvenWithoutParentFrameInfo()
    {
        var canvasFrameIds = new HashSet<uint> { 4 };
        const string cockpit = "http://127.0.0.1:5173/chat";

        Assert.IsTrue(CanvasNavigationPolicy.IsPopupSource(canvasFrameIds, 4, cockpit, "about:srcdoc"));
        Assert.IsFalse(CanvasNavigationPolicy.IsPopupSource(canvasFrameIds, 5, cockpit, "about:srcdoc"));
        Assert.IsTrue(CanvasNavigationPolicy.IsPopupSource(
            canvasFrameIds, 0, cockpit, "http://127.0.0.1:5173/canvas-widget-frame.html"));
    }
}
