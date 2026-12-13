using System.Diagnostics;
using System.Text;
using GoatCitadel.MissionControl.Windows.Models;

namespace GoatCitadel.MissionControl.Windows.Services;

internal static class DesktopUpdateHandoff
{
    private const string ResultName = "last-install-result.txt";
    private const string DesktopExe = "GoatCitadel-Mission-Control-Windows.exe";

    public static string ValidateInstalledHost(string installRoot, string? currentExe)
    {
        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(installRoot));
        var expected = Path.Join(root, "app", "desktop", DesktopExe);
        if (!string.Equals(currentExe, expected, StringComparison.OrdinalIgnoreCase) || !File.Exists(expected))
            throw new InvalidOperationException("Open the installed GoatCitadel desktop app to update and restart.");
        DesktopUpdateStore.AssertRegularPath(expected);
        return root;
    }

    public static void Begin(string installRoot, string file, DesktopUpdateRelease release, DesktopUpdateEvidence? evidence, string? rollbackHandoff = null)
    {
        using var host = Process.GetCurrentProcess();
        var start = CreateStartInfo(installRoot, file, release, host, evidence, rollbackHandoff);
        using var helper = Process.Start(start)
            ?? throw new InvalidOperationException("The Windows update helper could not start.");
    }

    internal static ProcessStartInfo CreateStartInfo(
        string installRoot, string file, DesktopUpdateRelease release, Process host, DesktopUpdateEvidence? evidence, string? rollbackHandoff = null)
    {
        if (release.PublisherSigned != (evidence is not null))
            throw new InvalidOperationException("The signed update evidence could not be confirmed. Check for updates and try again.");
        // The system helper and its working directory stay outside the payload being replaced.
        var system = Environment.SystemDirectory;
        var start = new ProcessStartInfo(Path.Join(system, "WindowsPowerShell", "v1.0", "powershell.exe"))
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WorkingDirectory = system,
        };
        foreach (var argument in new[] { "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
            Convert.ToBase64String(Encoding.Unicode.GetBytes(HelperScript)) })
            start.ArgumentList.Add(argument);
        start.Environment["GOAT_UPDATE_ROOT"] = installRoot;
        start.Environment["GOAT_UPDATE_INSTALLER"] = file;
        start.Environment["GOAT_UPDATE_SHA256"] = release.Installer.Sha256;
        start.Environment["GOAT_UPDATE_CERTIFICATE_SHA256"] = evidence?.CertificateSha256 ?? "";
        start.Environment["GOAT_UPDATE_PROOF_SHA256"] = evidence?.ProofSha256 ?? "";
        start.Environment["GOAT_UPDATE_ROLLBACK"] = rollbackHandoff is null ? "0" : "1";
        start.Environment["GOAT_UPDATE_HANDOFF"] = rollbackHandoff ?? "";
        start.Environment["GOAT_UPDATE_VERSION"] = release.Version;
        start.Environment["GOAT_UPDATE_COMMIT"] = release.SourceCommit;
        start.Environment["GOAT_UPDATE_PARENT"] = host.Id.ToString(System.Globalization.CultureInfo.InvariantCulture);
        start.Environment["GOAT_UPDATE_PARENT_START"] =
            host.StartTime.ToFileTimeUtc().ToString(System.Globalization.CultureInfo.InvariantCulture);
        return start;
    }

    public static string? TakeResult(string installRoot)
    {
        var path = Path.Join(installRoot, "runtime", "updates", ResultName);
        if (!File.Exists(path)) return null;
        DesktopUpdateStore.AssertRegularPath(path);
        if (new FileInfo(path).Length > 128) throw new IOException("The update result is invalid.");
        var message = File.ReadAllText(path).Trim() switch
        {
            "updated" => "GoatCitadel was updated and reopened.",
            "rolled-back" => "GoatCitadel restored the reviewed version and backup.",
            "rollback-failed" => "Rollback stopped. Review the installer log before reopening GoatCitadel.",
            "failed" => "GoatCitadel could not finish the update. Check the installer log in runtime\\updates.",
            _ => "GoatCitadel could not confirm the update result.",
        };
        File.Delete(path);
        return message;
    }

    private const string HelperScript = """
        $ErrorActionPreference = 'Stop'
        function Open-VerifiedUpdateFile([string]$file, [string]$expectedHash, [long]$maxBytes) {
            for ($part = $file; $part; $part = [IO.Path]::GetDirectoryName($part)) {
                if (([IO.File]::GetAttributes($part) -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
                    throw 'An update file path changed before it could be verified.'
                }
            }
            $stream = [IO.File]::Open($file, 'Open', 'Read', 'Read')
            try {
                if ($stream.Length -gt $maxBytes) { throw 'An update file exceeded its allowed size.' }
                $sha = [Security.Cryptography.SHA256]::Create()
                try { $actual = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
                finally { $sha.Dispose() }
                if ($actual -ine $expectedHash) { throw 'An update file checksum changed.' }
                return $stream
            } catch {
                $stream.Dispose()
                throw
            }
        }
        function New-RollbackCommand([string]$operation) {
            $launcher = Join-Path $root 'app\bin\goatcitadel.mjs'
            $command = New-Object Diagnostics.ProcessStartInfo
            $command.FileName = Join-Path $root 'app\runtime\node\node.exe'
            $command.Arguments = '"' + $launcher + '" desktop-rollback ' + $operation
            $command.WorkingDirectory = $root
            $command.UseShellExecute = $false
            $command.CreateNoWindow = $true
            $command.EnvironmentVariables['GOATCITADEL_DESKTOP_HOST'] = '1'
            $command.EnvironmentVariables['GOATCITADEL_HOME'] = $root
            $command.EnvironmentVariables['GOATCITADEL_APP_DIR'] = Join-Path $root 'app'
            return $command
        }
        $root = $env:GOAT_UPDATE_ROOT
        $updates = Join-Path $root 'runtime\updates'
        $desktop = Join-Path $root 'app\desktop\GoatCitadel-Mission-Control-Windows.exe'
        $receipt = Join-Path $updates 'last-install-result.txt'
        $log = Join-Path $updates ('install-' + [Guid]::NewGuid().ToString('N') + '.log')
        $rollback = $env:GOAT_UPDATE_ROLLBACK -eq '1'
        $result = if ($rollback) { 'rollback-failed' } else { 'failed' }
        $restart = $false
        try {
            $parent = Get-Process -Id ([int]$env:GOAT_UPDATE_PARENT) -ErrorAction SilentlyContinue
            if ($null -ne $parent) {
                try {
                    if (!$parent.HasExited -and
                        $parent.StartTime.ToFileTimeUtc() -eq [long]$env:GOAT_UPDATE_PARENT_START -and
                        !$parent.WaitForExit(45000)) {
                        throw 'GoatCitadel did not exit before the upgrade deadline.'
                    }
                } catch [InvalidOperationException] {
                    if (!$parent.HasExited) { throw }
                } finally { $parent.Dispose() }
            }
            $restart = !$rollback
            $installer = $env:GOAT_UPDATE_INSTALLER
            $evidence = @()
            if ($env:GOAT_UPDATE_CERTIFICATE_SHA256) {
                $evidence = @(
                    @{ Name = 'release-certificate.json'; Hash = $env:GOAT_UPDATE_CERTIFICATE_SHA256 }
                    @{ Name = 'release-certificate.sigstore.json'; Hash = $env:GOAT_UPDATE_PROOF_SHA256 }
                )
            }
            $adjacent = Join-Path ([IO.Path]::GetDirectoryName($installer)) 'release-evidence'
            $locks = [Collections.Generic.List[IO.FileStream]]::new()
            try {
                $locks.Add((Open-VerifiedUpdateFile $installer $env:GOAT_UPDATE_SHA256 2GB))
                foreach ($sidecar in $evidence) {
                    $locks.Add((Open-VerifiedUpdateFile (Join-Path $adjacent $sidecar.Name) $sidecar.Hash 2MB))
                }
                $start = New-Object Diagnostics.ProcessStartInfo
                $start.FileName = $installer
                $start.WorkingDirectory = $updates
                $start.UseShellExecute = $false
                $start.Arguments = '/VERYSILENT /SUPPRESSMSGBOXES /SP- /NORESTART /NOCLOSEAPPLICATIONS /NORESTARTAPPLICATIONS /DIR="' + $root + '" /LOG="' + $log + '"'
                $arming = $null
                try {
                    if ($rollback) {
                        $start.Arguments += ' /ROLLBACK'
                        $binding = $env:GOAT_UPDATE_HANDOFF
                        if ($binding -cnotmatch '^[A-Za-z0-9_-]{1,4096}$') { throw 'Invalid rollback handoff.' }
                        $command = New-RollbackCommand ('arm ' + $binding + ' --wait-for-dispatch')
                        $command.RedirectStandardInput = $true
                        $command.RedirectStandardOutput = $true
                        $arming = [Diagnostics.Process]::Start($command)
                        if ($null -eq $arming -or $arming.StandardOutput.ReadLine() -cne 'armed') {
                            throw 'Could not confirm the rollback interlock.'
                        }
                    }
                    try { $setup = [Diagnostics.Process]::Start($start) }
                    catch [System.ComponentModel.Win32Exception] {
                        if ($arming) { $arming.StandardInput.WriteLine('not-started') }
                        throw
                    }
                    if ($null -eq $setup) {
                        if ($arming) { $arming.StandardInput.WriteLine('not-started') }
                        throw 'Windows did not start the installer.'
                    }
                } finally {
                    if ($arming) {
                        try {
                            $arming.StandardInput.Close()
                            $arming.WaitForExit()
                        } finally { $arming.Dispose() }
                    }
                }
                try {
                    $setup.WaitForExit()
                    if ($setup.ExitCode -ne 0) { throw ('Setup exited with code ' + $setup.ExitCode + '.') }
                } finally { $setup.Dispose() }
            } finally { foreach ($lock in $locks) { $lock.Dispose() } }
            $release = Get-Content -LiteralPath (Join-Path $root 'app\release-manifest.json') -Raw | ConvertFrom-Json
            if ($release.version -cne $env:GOAT_UPDATE_VERSION -or $release.sourceCommit -cne $env:GOAT_UPDATE_COMMIT) {
                throw 'Setup exited without installing the selected release.'
            }
            $installedEvidence = Join-Path $root 'app\release-evidence'
            foreach ($sidecar in $evidence) {
                $verified = Open-VerifiedUpdateFile (Join-Path $installedEvidence $sidecar.Name) $sidecar.Hash 2MB
                $verified.Dispose()
            }
            if ($rollback) {
                $restore = New-RollbackCommand 'restore'
                $process = [Diagnostics.Process]::Start($restore)
                if ($null -eq $process) { throw 'Could not start offline rollback restore.' }
                try {
                    $process.WaitForExit()
                    if ($process.ExitCode -ne 0) { throw ('Rollback restore exited with code ' + $process.ExitCode + '.') }
                } finally { $process.Dispose() }
                $restart = $true
                $result = 'rolled-back'
            } else { $result = 'updated' }
        } catch {
            try { Add-Content -LiteralPath $log -Value $_.Exception.Message -ErrorAction Stop } catch {}
        } finally {
            $tempReceipt = Join-Path $updates ([Guid]::NewGuid().ToString('N') + '.tmp')
            try {
                [IO.File]::WriteAllText($tempReceipt, $result)
                if ([IO.File]::Exists($receipt)) { [IO.File]::Replace($tempReceipt, $receipt, [NullString]::Value) }
                else { [IO.File]::Move($tempReceipt, $receipt) }
            } catch {
                try { Add-Content -LiteralPath $log -Value $_.Exception.Message -ErrorAction Stop } catch {}
            } finally {
                try { [IO.File]::Delete($tempReceipt) } catch {}
            }
            if ($restart) {
                Get-ChildItem Env:GOAT_UPDATE_* | Remove-Item
                try { Start-Process -FilePath $desktop -WorkingDirectory $root }
                catch {
                    try { Add-Content -LiteralPath $log -Value $_.Exception.Message -ErrorAction Stop } catch {}
                    Add-Type -AssemblyName System.Windows.Forms
                    [void][Windows.Forms.MessageBox]::Show(
                        "GoatCitadel could not reopen. Try opening it from the Start menu. Update log: $log",
                        'GoatCitadel update')
                }
            }
        }
        """;
}
