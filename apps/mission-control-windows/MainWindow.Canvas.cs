using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.Web.WebView2.Core;

namespace GoatCitadel.MissionControl.Windows;

public sealed partial class MainWindow
{
    private static void RegisterCanvasFrameNavigation(CoreWebView2 webView)
    {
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
                    frame.FrameCreated += (_, child) =>
                    {
                        child.Frame.NavigationStarting += (_, navigation) =>
                        {
                            if (!CanvasNavigationPolicy.IsInlineDocument(navigation.Uri)) navigation.Cancel = true;
                        };
                    };
                }
            };
        };
    }

    private static bool IsCanvasPopup(CoreWebView2FrameInfo? frame, string origin)
    {
        for (var current = frame; current is not null; current = current.ParentFrameInfo)
        {
            if (CanvasNavigationPolicy.IsRelay(origin, current.Source)) return true;
        }
        return false;
    }
}
