namespace GoatCitadel.MissionControl.Windows.Services;

public enum NewWindowDisposition
{
    OpenInBrowser,
    Reject,
}

public static class NavigationPolicy
{
    /// <summary>
    /// Decides how a WebView2 <c>NewWindowRequested</c> target (window.open / target=_blank)
    /// should be handled. Clicked web links, loopback targets, and the OpenAI
    /// authorization endpoint open in the system browser.
    /// </summary>
    public static NewWindowDisposition ClassifyNewWindowTarget(
        string? target, bool isUserInitiated, out Uri uri, out string error)
    {
        uri = new Uri("about:blank");
        error = "";
        if (string.IsNullOrWhiteSpace(target))
        {
            error = "Popup target is empty.";
            return NewWindowDisposition.Reject;
        }

        if (TryValidateBrowserTarget(target, out uri, out error))
        {
            return NewWindowDisposition.OpenInBrowser;
        }

        if (isUserInitiated)
        {
            return TryValidateWebUrl(target, out uri, out error)
                ? NewWindowDisposition.OpenInBrowser
                : NewWindowDisposition.Reject;
        }

        if (!target.Any(char.IsControl) &&
            Uri.TryCreate(target.Trim(), UriKind.Absolute, out var authorization) &&
            authorization.Scheme == Uri.UriSchemeHttps &&
            authorization.IsDefaultPort &&
            authorization.Host.Equals("auth.openai.com", StringComparison.OrdinalIgnoreCase) &&
            authorization.AbsolutePath == "/oauth/authorize" &&
            string.IsNullOrEmpty(authorization.UserInfo) &&
            string.IsNullOrEmpty(authorization.Fragment))
        {
            uri = authorization;
            error = "";
            return NewWindowDisposition.OpenInBrowser;
        }

        return NewWindowDisposition.Reject;
    }

    public static bool TryValidateBrowserTarget(string target, out Uri uri, out string error)
    {
        if (!TryValidateWebUrl(target, out var parsed, out error) || !IsAllowedLocalHost(parsed.Host))
        {
            uri = new Uri("about:blank");
            if (error.Length == 0)
                error = "Browser target host is not an allowed local GoatCitadel host.";
            return false;
        }

        uri = parsed;
        return true;
    }

    public static bool TryGetExternalNavigationTarget(
        string target, bool isUserInitiated, bool isRedirected, out Uri uri)
    {
        uri = new Uri("about:blank");
        if (!isUserInitiated || isRedirected ||
            !TryValidateWebUrl(target, out var parsed, out _) || IsAllowedLocalHost(parsed.Host))
        {
            return false;
        }

        uri = parsed;
        return true;
    }

    private static bool TryValidateWebUrl(string target, out Uri uri, out string error)
    {
        uri = new Uri("about:blank");
        error = "";
        var trimmed = target.Trim();
        if (trimmed.Length == 0)
        {
            error = "Browser target is empty.";
            return false;
        }

        if (trimmed.Any(char.IsControl))
        {
            error = "Browser target contains control characters.";
            return false;
        }

        if (!Uri.TryCreate(trimmed, UriKind.Absolute, out var parsed))
        {
            error = "Browser target must be an absolute http or https URL.";
            return false;
        }

        if (parsed.Scheme is not ("http" or "https"))
        {
            error = "Browser target must use http or https.";
            return false;
        }

        if (!string.IsNullOrEmpty(parsed.UserInfo))
        {
            error = "Browser target must not include credentials.";
            return false;
        }

        uri = parsed;
        return true;
    }

    public static bool IsAllowedLocalRoute(string route) =>
        route.StartsWith("/", StringComparison.Ordinal) &&
        !route.StartsWith("//", StringComparison.Ordinal) &&
        !route.StartsWith("/\\", StringComparison.Ordinal) &&
        !route.Any(char.IsControl) &&
        !route.Contains("://", StringComparison.Ordinal);

    private static bool IsAllowedLocalHost(string host) =>
        host.Equals("localhost", StringComparison.OrdinalIgnoreCase) ||
        host.Equals("127.0.0.1", StringComparison.OrdinalIgnoreCase) ||
        host.Equals("::1", StringComparison.OrdinalIgnoreCase) ||
        host.Equals("[::1]", StringComparison.OrdinalIgnoreCase);
}
