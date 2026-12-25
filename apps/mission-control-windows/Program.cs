using GoatCitadel.MissionControl.Windows.Services;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.Windows.AppLifecycle;

namespace GoatCitadel.MissionControl.Windows;

public static class Program
{
    [STAThread]
    public static void Main(string[] args)
    {
        if (ChromeShareHost.TryRun(args)) return;
        WinRT.ComWrappersSupport.InitializeComWrappers();

        var currentInstance = AppInstance.GetCurrent();
        var mainInstance = AppInstance.FindOrRegisterForKey("main");
        if (!mainInstance.IsCurrent)
        {
            // Windows started this copy at sign-in and the app is already open: leave its window where it is.
            if (StartWithWindows.IsTrayStart(Environment.GetCommandLineArgs())) return;
            var activationArgs = currentInstance.GetActivatedEventArgs();
            mainInstance.RedirectActivationToAsync(activationArgs).AsTask().GetAwaiter().GetResult();
            return;
        }

        mainInstance.Activated += (_, eventArgs) => ActivationService.HandleActivation(eventArgs);

        Application.Start(_ =>
        {
            var dispatcherQueue = DispatcherQueue.GetForCurrentThread();
            SynchronizationContext.SetSynchronizationContext(new DispatcherQueueSynchronizationContext(dispatcherQueue));
            new App();
        });
    }
}
