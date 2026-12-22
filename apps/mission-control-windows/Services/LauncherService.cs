using System.Collections;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;

namespace GoatCitadel.MissionControl.Windows.Services;

public sealed record LauncherInvocation(
    string Program,
    IReadOnlyList<string> ArgsPrefix,
    string InstallRoot,
    string WorkingDir,
    string? AppDir,
    bool WindowsShell);

public sealed class LauncherEnvironment
{
    public LauncherEnvironment(
        IReadOnlyDictionary<string, string?> variables,
        string? currentExePath = null)
    {
        Variables = variables;
        CurrentExePath = currentExePath;
    }

    public IReadOnlyDictionary<string, string?> Variables { get; }
    public string? CurrentExePath { get; }

    public static LauncherEnvironment FromProcess()
    {
        var variables = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase);
        foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables()
                     .Cast<DictionaryEntry>()
                     .Where(entry => entry.Key is string))
        {
            variables[(string)entry.Key] = entry.Value?.ToString();
        }

        return new LauncherEnvironment(variables, Environment.ProcessPath);
    }

    public string? Get(string key) => Variables.TryGetValue(key, out var value) ? value : null;
}

public sealed class LauncherService
{
    private static readonly char[] UnsafeWindowsShellArgChars = { '"', '%', '\r', '\n', '\0' };

    private readonly LauncherEnvironment _environment;
    internal string? DesktopErrandLaunchValue { get; set; }

    public LauncherService(LauncherEnvironment? environment = null)
    {
        _environment = environment ?? LauncherEnvironment.FromProcess();
    }

    public LauncherInvocation ResolveLauncher()
    {
        var explicitLauncher = _environment.Get("GOATCITADEL_DESKTOP_LAUNCHER");
        if (!string.IsNullOrWhiteSpace(explicitLauncher) && File.Exists(explicitLauncher))
        {
            return InvocationForLauncher(explicitLauncher, _environment.Get("GOATCITADEL_HOME"));
        }

        var explicitHome = _environment.Get("GOATCITADEL_HOME");
        if (!string.IsNullOrWhiteSpace(explicitHome))
        {
            var explicitAppDir = _environment.Get("GOATCITADEL_APP_DIR");
            if (!string.IsNullOrWhiteSpace(explicitAppDir))
            {
                var isolatedInvocation = InvocationUnderExplicitAppDir(explicitHome, explicitAppDir);
                if (isolatedInvocation is not null)
                {
                    return isolatedInvocation;
                }
            }

            var invocation = InvocationUnderInstallRoot(explicitHome);
            if (invocation is not null)
            {
                return invocation;
            }
        }

        var currentExe = _environment.CurrentExePath;
        if (!string.IsNullOrWhiteSpace(currentExe))
        {
            var directory = Path.GetDirectoryName(Path.GetFullPath(currentExe));
            while (!string.IsNullOrWhiteSpace(directory))
            {
                if (File.Exists(Path.Join(directory, "release-manifest.json")) &&
                    Directory.GetParent(directory)?.FullName is { } parentInstallRoot)
                {
                    var invocation = InvocationUnderInstallRoot(parentInstallRoot);
                    if (invocation is not null)
                    {
                        return invocation;
                    }
                }

                var packagedAppDir = Path.Join(directory, "app");
                if (File.Exists(Path.Join(packagedAppDir, "release-manifest.json")))
                {
                    var invocation = InvocationUnderInstallRoot(directory);
                    if (invocation is not null)
                    {
                        return invocation;
                    }
                }

                var sourceLauncher = Path.Join(directory, "bin", "goatcitadel.mjs");
                if (File.Exists(sourceLauncher) && IsSourceCheckoutRoot(directory))
                {
                    return new LauncherInvocation(
                        "node",
                        new[] { sourceLauncher },
                        directory,
                        directory,
                        _environment.Get("GOATCITADEL_APP_DIR"),
                        false);
                }

                directory = Directory.GetParent(directory)?.FullName;
            }
        }

        throw new InvalidOperationException("Unable to locate GoatCitadel launcher from the Windows desktop app location.");
    }

    private static bool IsSourceCheckoutRoot(string directory) =>
        File.Exists(Path.Join(directory, "package.json")) &&
        !File.Exists(Path.Join(directory, "release-manifest.json"));

    public async Task<string> RunAsync(IEnumerable<string> args, CancellationToken cancellationToken = default)
    {
        var launcher = ResolveLauncher();
        var requestedArgs = args.ToArray();
        var commandArgs = LauncherCommandArgs(launcher, requestedArgs);
        var startInfo = BuildStartInfo(launcher, commandArgs);
        startInfo.Environment.Remove("GOATCITADEL_WINDOWS_ERRAND_BRIDGE");
        if (requestedArgs.FirstOrDefault() == "launch" && DesktopErrandLaunchValue is { } bridge)
            startInfo.Environment["GOATCITADEL_WINDOWS_ERRAND_BRIDGE"] = bridge;
        if (OperatingSystem.IsWindows() && requestedArgs.FirstOrDefault() == "status")
        {
            var result = await LauncherProbeJob.RunAsync(startInfo, cancellationToken);
            return LauncherOutput(result.ExitCode, result.Stdout, result.Stderr);
        }

        using var process = Process.Start(startInfo) ?? throw new InvalidOperationException("Failed to start GoatCitadel launcher.");
        // Keep draining both pipes if the caller cancels. A descendant can hold a pipe open after cmd exits.
        var stdout = process.StandardOutput.ReadToEndAsync();
        var stderr = process.StandardError.ReadToEndAsync();
        var completed = Task.WhenAll(process.WaitForExitAsync(), stdout, stderr);
        try
        {
            await completed.WaitAsync(cancellationToken);
        }
        catch (Exception error)
        {
            // A cancelled status token must not cancel our wait for termination or change the original error.
            await TerminateLauncherAsync(process, completed, error);
            throw;
        }

        return LauncherOutput(process.ExitCode, await stdout, await stderr);
    }

    private static string LauncherOutput(int exitCode, string stdout, string stderr)
    {
        var stdoutValue = stdout.Trim();
        if (exitCode != 0)
        {
            var stderrValue = stderr.Trim();
            var detail = string.IsNullOrWhiteSpace(stderrValue) ? stdoutValue : stderrValue;
            throw new InvalidOperationException($"GoatCitadel launcher exited with {exitCode}: {detail}");
        }

        return stdoutValue;
    }

    private static async Task TerminateLauncherAsync(Process process, Task completed, Exception original)
    {
        try
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
        }
        catch (Exception error) when (error is InvalidOperationException or System.ComponentModel.Win32Exception or AggregateException)
        {
            // The process can exit between HasExited and Kill. Check completion in either case.
            Trace.TraceWarning("Launcher tree termination reported {0}.", error.GetType().Name);
        }

        await ObserveLauncherCleanupAsync(completed, original);
    }

    internal static async Task ObserveLauncherCleanupAsync(Task completed, Exception original)
    {
        using var stopTimer = new CancellationTokenSource();
        var timeout = Task.Delay(TimeSpan.FromSeconds(5), stopTimer.Token);
        var finished = await Task.WhenAny(completed, timeout);
        await stopTimer.CancelAsync();
        var failure = finished != completed ? nameof(TimeoutException)
            : completed.Exception?.InnerException?.GetType().Name
                ?? (completed.IsCanceled ? nameof(TaskCanceledException) : null);
        if (failure is not null)
        {
            original.Data["LauncherCleanup"] = failure;
            Trace.TraceWarning("Launcher exit and pipe closure were not confirmed ({0}).", failure);
        }
    }

    private LauncherInvocation? InvocationUnderInstallRoot(string root)
    {
        var packagedNode = Path.Join(root, "app", "runtime", "node", "node.exe");
        var packagedScript = Path.Join(root, "app", "bin", "goatcitadel.mjs");
        if (File.Exists(packagedNode) && File.Exists(packagedScript))
        {
            return new LauncherInvocation(packagedNode, new[] { packagedScript }, root, root, _environment.Get("GOATCITADEL_APP_DIR"), false);
        }

        var cmd = Path.Join(root, "bin", "goatcitadel.cmd");
        if (File.Exists(cmd))
        {
            return InvocationForLauncher(cmd, root);
        }

        var script = Path.Join(root, "app", "bin", "goatcitadel.mjs");
        return File.Exists(script) ? InvocationForLauncher(script, root) : null;
    }

    private static LauncherInvocation? InvocationUnderExplicitAppDir(string runtimeRoot, string appDir)
    {
        var fullRuntimeRoot = Path.GetFullPath(runtimeRoot);
        var fullAppDir = Path.GetFullPath(appDir);
        var manifest = Path.Join(fullAppDir, "release-manifest.json");
        var packagedNode = Path.Join(fullAppDir, "runtime", "node", "node.exe");
        var packagedScript = Path.Join(fullAppDir, "bin", "goatcitadel.mjs");
        if (!File.Exists(manifest) || !File.Exists(packagedNode) || !File.Exists(packagedScript))
        {
            return null;
        }

        return new LauncherInvocation(
            packagedNode,
            new[] { packagedScript },
            fullRuntimeRoot,
            fullRuntimeRoot,
            fullAppDir,
            false);
    }

    private LauncherInvocation InvocationForLauncher(string launcher, string? installRootOverride)
    {
        var fullLauncher = Path.GetFullPath(launcher);
        var installRoot = !string.IsNullOrWhiteSpace(installRootOverride)
            ? Path.GetFullPath(installRootOverride)
            : Path.GetFullPath(Path.Join(Path.GetDirectoryName(fullLauncher) ?? ".", ".."));
        var extension = Path.GetExtension(fullLauncher).ToLowerInvariant();
        if (extension == ".mjs")
        {
            return new LauncherInvocation(
                "node",
                new[] { fullLauncher },
                installRoot,
                installRoot,
                _environment.Get("GOATCITADEL_APP_DIR"),
                false);
        }

        return new LauncherInvocation(
            fullLauncher,
            Array.Empty<string>(),
            installRoot,
            installRoot,
            _environment.Get("GOATCITADEL_APP_DIR"),
            extension is ".cmd" or ".bat");
    }

    private static List<string> LauncherCommandArgs(LauncherInvocation launcher, IEnumerable<string> args)
    {
        var commandArgs = new List<string> { launcher.Program };
        commandArgs.AddRange(launcher.ArgsPrefix);
        commandArgs.AddRange(args);
        return commandArgs;
    }

    private static ProcessStartInfo BuildStartInfo(LauncherInvocation launcher, IReadOnlyList<string> commandArgs)
    {
        ProcessStartInfo startInfo;
        if (launcher.WindowsShell)
        {
            // Raw Arguments, not ArgumentList: .NET would escape the embedded quotes around spaced install
            // paths as \", which cmd.exe does not understand.
            startInfo = new ProcessStartInfo("cmd.exe")
            {
                Arguments = BuildWindowsShellArguments(commandArgs),
            };
        }
        else
        {
            startInfo = new ProcessStartInfo(launcher.Program);
            foreach (var arg in commandArgs.Skip(1))
            {
                startInfo.ArgumentList.Add(arg);
            }
        }

        startInfo.WorkingDirectory = launcher.WorkingDir;
        startInfo.UseShellExecute = false;
        startInfo.CreateNoWindow = true;
        startInfo.RedirectStandardOutput = true;
        startInfo.RedirectStandardError = true;
        startInfo.Environment["GOATCITADEL_HOME"] = launcher.InstallRoot;
        startInfo.Environment["GOATCITADEL_DESKTOP_HOST"] = "1";
        ConfigureSourceUpdateHelper(startInfo);
        if (!string.IsNullOrWhiteSpace(launcher.AppDir))
        {
            startInfo.Environment["GOATCITADEL_APP_DIR"] = launcher.AppDir;
        }

        return startInfo;
    }

    private static void ConfigureSourceUpdateHelper(ProcessStartInfo startInfo)
    {
        var helperPath = Path.Join(
            AppContext.BaseDirectory,
            "runtime",
            "evolution",
            "GoatCitadel-Product-Source-Update-Helper.exe");
        if (!File.Exists(helperPath))
        {
            return;
        }

        using var stream = File.OpenRead(helperPath);
        var sha256 = Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
        startInfo.Environment["GOATCITADEL_SOURCE_UPDATE_HELPER_PATH"] = Path.GetFullPath(helperPath);
        startInfo.Environment["GOATCITADEL_SOURCE_UPDATE_HELPER_SHA256"] = sha256;
    }

    /// <summary>The raw cmd.exe argument string: with /s, cmd strips exactly the outer pair of quotes.</summary>
    public static string BuildWindowsShellArguments(IEnumerable<string> parts) =>
        $"/d /s /c \"{BuildWindowsCommand(parts)}\"";

    public static string BuildWindowsCommand(IEnumerable<string> parts) =>
        string.Join(" ", parts.Select(QuoteWindowsCommandArg));

    public static string QuoteWindowsCommandArg(string value)
    {
        if (value.IndexOfAny(UnsafeWindowsShellArgChars) >= 0)
        {
            throw new ArgumentException(
                "Windows shell command arguments must not contain embedded quotes, percent expansions, or control characters.",
                nameof(value));
        }

        if (value.Length == 0)
        {
            return "\"\"";
        }

        return value.Any(character => char.IsWhiteSpace(character) || "&()^<>|".Contains(character))
            ? $"\"{value}\""
            : value;
    }
}
