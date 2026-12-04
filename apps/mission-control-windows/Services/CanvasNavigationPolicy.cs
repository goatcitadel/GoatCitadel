namespace GoatCitadel.MissionControl.Windows.Services;

internal static class CanvasNavigationPolicy
{
    internal static bool IsRelay(string source, string target) =>
        Uri.TryCreate(source, UriKind.Absolute, out var parent) &&
        Uri.TryCreate(target, UriKind.Absolute, out var relay) &&
        (parent.Scheme is "http" or "https") &&
        parent.Scheme == relay.Scheme && parent.Host == relay.Host && parent.Port == relay.Port &&
        relay.UserInfo.Length == 0 && relay.Query.Length == 0 && relay.Fragment.Length == 0 &&
        relay.AbsolutePath == "/canvas-widget-frame.html";

    internal static bool IsInlineDocument(string target) => target is "about:srcdoc" or "about:blank";
}
