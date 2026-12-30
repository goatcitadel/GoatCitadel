using System.Runtime.InteropServices;
using System.Text.Json;
using GoatCitadel.MissionControl.Windows.Models;
using Microsoft.Windows.AppNotifications;
using Microsoft.Win32;

namespace GoatCitadel.MissionControl.Windows.Services;

public sealed class NotificationService : IDisposable
{
    private const string InstalledAppId = "GoatCitadel.MissionControl";
    private const string InstalledActivator = "{CB0511D2-B348-4602-A08F-AEBC71B07A42}";
    private readonly Action<string> _routeHandler;
    private readonly Action<string> _fallbackToast;
    private readonly Func<bool> _isFocused;
    private readonly Action<string> _pageClick;
    private readonly PageNotifications _pageNotifications = new();
    private readonly NotificationAudio _audio = new();
    private System.Media.SoundPlayer? _player;
    private string? _lastCue;
    private long _lastCueTime;
    private bool _registered;

    /// <param name="pageClick">Gets a click that has no route, away from the UI thread; see <see cref="TryClickFromPage"/>.</param>
    public NotificationService(
        Action<string> routeHandler, Action<string> pageClick, Action<string> fallbackToast, Func<bool> isFocused)
    {
        _pageClick = pageClick;
        _routeHandler = routeHandler;
        _fallbackToast = fallbackToast;
        _isFocused = isFocused;
    }

    internal void ResetAudio()
    {
        _audio.Reset();
        _lastCue = null;
        _player?.Dispose();
        _player = null;
    }

    internal bool HandleAudioMessage(JsonElement message, Action acknowledge)
    {
        if (message.ValueKind != JsonValueKind.Object || !message.TryGetProperty("type", out var type) ||
            type.ValueKind != JsonValueKind.String) return false;
        switch (type.GetString())
        {
            case "goatcitadel.audio.preferences":
                if (_audio.Configure(message)) acknowledge();
                return true;
            case "goatcitadel.audio.play":
                if (message.TryGetProperty("cue", out var cue) && cue.ValueKind == JsonValueKind.String)
                    Play(cue.GetString());
                return true;
            default:
                return false;
        }
    }

    private void Play(string? cue, bool hostAlert = false)
    {
        // The host and Classic can observe the same runtime failure. Don't stack their pulses.
        var now = Environment.TickCount64;
        if (cue is null || (cue == _lastCue && now - _lastCueTime < 750)) return;
        try
        {
            var wav = _audio.ReadCue(cue, hostAlert && _isFocused());
            if (wav is null) return;
            _player?.Dispose();
            _player = new System.Media.SoundPlayer(new MemoryStream(wav, writable: false));
            _player.Load();
            _player.Play();
            _lastCueTime = now;
            _lastCue = cue;
        }
        catch (Exception error) when (error is IOException or InvalidOperationException or TimeoutException)
        {
            // Optional sound must never interrupt the notification or fall back to the system beep.
        }
    }

    public void Initialize()
    {
        try
        {
            UseInstalledSenderIdentity();
            if (!AppNotificationManager.IsSupported())
            {
                _fallbackToast("Windows app notifications are not available for this host.");
                return;
            }

            var manager = AppNotificationManager.Default;
            manager.NotificationInvoked += OnNotificationInvoked;
            manager.Register();
            _registered = true;
        }
        catch (InvalidOperationException error)
        {
            _fallbackToast($"Windows notification registration failed: {error.Message}");
        }
        catch (COMException error)
        {
            _fallbackToast($"Windows notification registration failed: {error.Message}");
        }
        catch (UnauthorizedAccessException error)
        {
            _fallbackToast($"Windows notification registration failed: {error.Message}");
        }
    }

    private static void UseInstalledSenderIdentity()
    {
        using var server = Registry.CurrentUser.OpenSubKey(
            $@"Software\Classes\CLSID\{InstalledActivator}\LocalServer32");
        var executable = Environment.ProcessPath;
        // Let unpackaged development copies retain their path-scoped SDK identity.
        if (executable is not null && string.Equals(server?.GetValue(null) as string,
            $"\"{executable}\" ----AppNotificationActivated:", StringComparison.OrdinalIgnoreCase))
        {
            Marshal.ThrowExceptionForHR(SetCurrentProcessExplicitAppUserModelID(InstalledAppId));
        }
    }

    [DllImport("shell32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int SetCurrentProcessExplicitAppUserModelID(string appId);

    public void ShowApproval(ApprovalNotificationPayload payload)
    {
        var route = payload.RoutePath;
        var body = $"{payload.Kind ?? "Approval"}{(string.IsNullOrWhiteSpace(payload.RiskLevel) ? "" : $" / {payload.RiskLevel}")}";
        Show("GoatCitadel approval waiting", body, route);
    }

    public void ShowUpdateAvailable(string version) =>
        Show("GoatCitadel update available", $"Version {version} is ready to download when you choose.", "/settings/general#updates");

    public void ShowOperatorAttention(OperatorAttentionPayload payload)
    {
        Show(payload.Title, payload.Body, payload.RoutePath ?? "/ops/notifications");
        Play(payload.HostSoundCue, hostAlert: true);
    }

    /// <summary>The watchdog gave up restarting the runtime; opening it shows System once the operator starts it.</summary>
    public void ShowRuntimeStopped(string body)
    {
        Show("GoatCitadel stopped", body, "/system");
        Play("critical", hostAlert: true);
    }

    /// <summary>Windows started the app in the tray and it failed. <paramref name="fallback"/> shows it outside the window.</summary>
    public void ShowStartFailed(string title, string body, Action fallback) =>
        Show(title, body, "/system", _ => fallback());

    /// <summary>Shows a notification Mission Control's page asked for. False when Windows can't show it.</summary>
    public bool TryShowFromPage(string title, string body, Action clicked)
    {
        if (!_registered || !AppNotificationManager.IsSupported()) return false;
        var shown = true;
        Send(title, body, _pageNotifications.Remember(clicked), _ => shown = false);
        return shown;
    }

    /// <summary>Runs what a click on one of the page's notifications does. False for every other argument.</summary>
    public bool TryClickFromPage(string argument) => _pageNotifications.TryClick(argument);

    public void Dispose()
    {
        ResetAudio();
        if (!_registered)
        {
            return;
        }

        try
        {
            var manager = AppNotificationManager.Default;
            manager.NotificationInvoked -= OnNotificationInvoked;
            manager.Unregister();
        }
        catch (InvalidOperationException error)
        {
            _fallbackToast($"Notification teardown skipped: {error.Message}");
        }
        catch (COMException error)
        {
            _fallbackToast($"Notification teardown skipped: {error.Message}");
        }
    }

    private void Show(string title, string body, string route, Action<string>? fallback = null)
    {
        var fallbackToast = fallback ?? _fallbackToast;
        if (!NavigationPolicy.IsAllowedLocalRoute(route))
        {
            fallbackToast("Notification route was rejected by the local navigation policy.");
            return;
        }
        Send(title, body, $"route={Uri.EscapeDataString(route)}", fallbackToast);
    }

    private void Send(string title, string body, string launch, Action<string> fallbackToast)
    {
        try
        {
            if (!_registered || !AppNotificationManager.IsSupported())
            {
                fallbackToast($"{title}: {body}");
                return;
            }

            var xml =
                $"""
                <toast launch="{EscapeXml(launch)}">
                  <visual>
                    <binding template="ToastGeneric">
                      <text>{EscapeXml(title)}</text>
                      <text>{EscapeXml(body)}</text>
                    </binding>
                  </visual>
                  <audio silent="true"/>
                </toast>
            """;
            AppNotificationManager.Default.Show(new AppNotification(xml));
        }
        catch (InvalidOperationException error)
        {
            fallbackToast($"Notification fallback: {title}. {error.Message}");
        }
        catch (COMException error)
        {
            fallbackToast($"Notification fallback: {title}. {error.Message}");
        }
        catch (UnauthorizedAccessException error)
        {
            fallbackToast($"Notification fallback: {title}. {error.Message}");
        }
        catch (ArgumentException error)
        {
            fallbackToast($"Notification fallback: {title}. {error.Message}");
        }
    }

    private void OnNotificationInvoked(AppNotificationManager sender, AppNotificationActivatedEventArgs args)
    {
        if (ActivationRequestResolver.ResolveNotificationArguments(args.Argument).Route is { } route)
        {
            _routeHandler(route);
        }
        else
        {
            _pageClick(args.Argument);
        }
    }

    private static string EscapeXml(string value) =>
        value
            .Replace("&", "&amp;", StringComparison.Ordinal)
            .Replace("\"", "&quot;", StringComparison.Ordinal)
            .Replace("<", "&lt;", StringComparison.Ordinal)
            .Replace(">", "&gt;", StringComparison.Ordinal);
}
