using System.Diagnostics;

namespace GoatCitadel.MissionControl.Windows.Services;

public static class OpenTargetService
{
    public static void OpenBrowser(string target)
    {
        if (!NavigationPolicy.TryValidateBrowserTarget(target, out var uri, out var error))
        {
            throw new InvalidOperationException(error);
        }

        OpenShellTarget(uri.ToString());
    }

    public static void OpenBrowserPopup(string target, bool isUserInitiated)
    {
        if (NavigationPolicy.ClassifyNewWindowTarget(target, isUserInitiated, out var uri, out var error) != NewWindowDisposition.OpenInBrowser)
        {
            throw new InvalidOperationException(error);
        }

        OpenShellTarget(uri.AbsoluteUri);
    }

    public static bool TryOpenExternalNavigation(string target, bool isUserInitiated, bool isRedirected)
    {
        if (!NavigationPolicy.TryGetExternalNavigationTarget(target, isUserInitiated, isRedirected, out var uri))
        {
            return false;
        }

        OpenShellTarget(uri.AbsoluteUri);
        return true;
    }

    public static void OpenExistingPath(string path)
    {
        if (string.IsNullOrWhiteSpace(path) || path.Any(char.IsControl) || !Path.Exists(path))
        {
            throw new InvalidOperationException("Open target must be an existing local path.");
        }

        OpenShellTarget(path);
    }

    private static void OpenShellTarget(string target)
    {
        Process.Start(new ProcessStartInfo
        {
            FileName = target,
            UseShellExecute = true,
        });
    }
}
