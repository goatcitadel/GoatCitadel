using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.Web.WebView2.Core;

namespace GoatCitadel.MissionControl.Windows;

public sealed partial class MainWindow
{
    private static Func<CoreWebView2FrameInfo?, bool> RegisterCanvasFrameNavigation(CoreWebView2 webView)
    {
        var canvasFrameIds = new HashSet<uint>();

        void TrackFrame(CoreWebView2Frame frame)
        {
            var frameId = frame.FrameId;
            if (frameId != 0 && canvasFrameIds.Add(frameId))
                frame.Destroyed += (_, _) => canvasFrameIds.Remove(frameId);
            frame.FrameCreated += (_, child) =>
            {
                TrackFrame(child.Frame);
                child.Frame.NavigationStarting += (_, navigation) =>
                {
                    if (!CanvasNavigationPolicy.IsInlineDocument(navigation.Uri)) navigation.Cancel = true;
                };
            };
        }

        webView.FrameCreated += (_, created) =>
        {
            var frame = created.Frame;
            var isCanvas = false;
            frame.NavigationStarting += (_, args) =>
            {
                if (isCanvas)
                {
                    args.Cancel = true;
                }
                else if (CanvasNavigationPolicy.IsRelay(webView.Source, args.Uri))
                {
                    isCanvas = true;
                    TrackFrame(frame);
                }
            };
        };

        return frame =>
        {
            for (var current = frame; current is not null; current = current.ParentFrameInfo)
            {
                if (CanvasNavigationPolicy.IsPopupSource(canvasFrameIds, current.FrameId, webView.Source, current.Source))
                    return true;
            }
            return false;
        };
    }
}
