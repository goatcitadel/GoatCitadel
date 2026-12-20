import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const workflow = fs.readFileSync(path.join(repoRoot, ".github", "workflows", "release-installers.yml"), "utf8");
const smokeScript = fs.readFileSync(path.join(repoRoot, "scripts", "packaging", "smoke-windows-installer.ps1"), "utf8");
const nativeMainWindow = fs.readFileSync(
  path.join(repoRoot, "apps", "mission-control-windows", "MainWindow.xaml.cs"),
  "utf8",
);
const launcher = fs.readFileSync(path.join(repoRoot, "bin", "goatcitadel.mjs"), "utf8");

function jobBody(name, nextName) {
  const match = workflow.match(new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  ${nextName}:\\n)`));
  assert.ok(match, `expected workflow job ${name} before ${nextName}`);
  return match[1];
}

test("manual unsigned and tagged signed Windows jobs call one shared lifecycle smoke", () => {
  const unsignedJob = jobBody("windows-build-inputs", "windows-component-sign");
  const signedJob = jobBody("windows", "release-acceptance");

  assert.match(
    unsignedJob,
    /Smoke install unsigned Windows installer[\s\S]*?smoke-windows-installer\.ps1[\s\S]*?-ExpectedReleaseManifestPath "artifacts\/installers\/bundles\/GoatCitadel-\$packageVersion-\$\{\{ matrix\.target \}\}\/app\/release-manifest\.json"[\s\S]*?-TrustMode unsigned/,
  );
  assert.ok(
    unsignedJob.indexOf("-TrustMode unsigned") < unsignedJob.indexOf("Upload unsigned Windows convenience artifact"),
    "unsigned lifecycle smoke must pass before artifact upload",
  );
  assert.match(
    signedJob,
    /Admit exact signed Windows release input[\s\S]*?Smoke install signed Windows installer[\s\S]*?smoke-windows-installer\.ps1[\s\S]*?-ExpectedReleaseManifestPath "artifacts\/installers\/windows\/app\/release-manifest\.json"[\s\S]*?-TrustMode signed/,
  );
  assert.match(
    signedJob,
    /- name: Checkout installer smoke owner[\s\S]*?- name: Smoke install signed Windows installer/,
    "signed job must check out the shared smoke owner before invoking it",
  );
  assert.ok(
    signedJob.indexOf("-TrustMode signed") < signedJob.indexOf("Write SHA-256 checksum"),
    "signed lifecycle smoke must remain a release-asset gate",
  );
  const unsignedSmokeStep = unsignedJob.match(
    /Smoke install unsigned Windows installer[\s\S]*?(?=\n      - name: Upload unsigned Windows convenience artifact)/,
  )?.[0];
  assert.ok(unsignedSmokeStep, "expected a bounded unsigned installer smoke step");
  assert.doesNotMatch(unsignedSmokeStep, /Start-Process -FilePath \$installer -ArgumentList/);
  assert.doesNotMatch(signedJob, /Start-Process -FilePath \$installer -ArgumentList/);
  assert.equal((workflow.match(/smoke-windows-installer\.ps1/g) ?? []).length, 2);
  assert.match(unsignedJob, /"target":"windows-x64"[\s\S]*?"target":"windows-arm64"/);
  assert.match(signedJob, /target: windows-x64[\s\S]*?target: windows-arm64/);
});

test("shared installer smoke keeps signed identity and signature checks fail closed", () => {
  assert.match(smokeScript, /ValidateSet\("signed", "unsigned"\)/);
  assert.match(smokeScript, /Get-AuthenticodeSignature -LiteralPath \$installer/);
  assert.match(
    smokeScript,
    /\$signedMode -and \$installerSignature\.Status -ne "Valid"[\s\S]*?Signed installer smoke requires a valid Authenticode signature/,
  );
  assert.match(smokeScript, /Get-AuthenticodeSignature -LiteralPath \$identityPackage/);
  assert.match(smokeScript, /Get-AuthenticodeSignature -LiteralPath \$desktop/);
  assert.match(
    smokeScript,
    /\$signedMode -and \$identitySignature\.Status -ne "Valid"[\s\S]*?Signed installer smoke requires a valid installed identity signature/,
  );
  assert.match(
    smokeScript,
    /elseif \(\$signedMode\) \{[\s\S]*?Signed installer smoke requires the installed package identity/,
  );
  assert.match(smokeScript, /GoatCitadel package identity was not registered/);
  assert.match(smokeScript, /Registered package identity does not match its installed manifest identity/);
  assert.match(smokeScript, /Registered package identity is not bound to the installed desktop executable path/);
  assert.match(smokeScript, /does not expose the exact goatcitadel protocol through external content/);
  assert.match(smokeScript, /Installed desktop and installer signatures do not have the same signer/);
  assert.match(smokeScript, /Installed identity and installer signatures do not have the same signer/);
  assert.match(smokeScript, /Registered package publisher does not match the installed identity signer subject/);
  assert.match(smokeScript, /Installed release manifest does not match the detached release manifest bytes/);
  assert.match(smokeScript, /release manifest target, architecture, commit, version, or clean-source truth is invalid/);
  assert.match(smokeScript, /& \$payloadValidatorPath[\s\S]*?-StageRoot \$installDir[\s\S]*?-InstalledRoot/);
});

test("unsigned trust mode permits omitted or unsigned identity without weakening lifecycle checks", () => {
  assert.match(smokeScript, /Unsigned installer omitted the optional package identity, as permitted/);
  assert.match(
    smokeScript,
    /Unsigned installer carried an unregistered identity package with Authenticode status[\s\S]*?registration is optional in unsigned smoke mode/,
  );
  assert.match(smokeScript, /Desktop host did not present a top-level window within 40s/);
  assert.match(smokeScript, /\$initialWindowTitle = "GoatCitadel Mission Control"/);
  assert.match(smokeScript, /\$versionedWindowTitle = "\$initialWindowTitle · \$\(\$releaseManifest\.version\)"/);
  assert.match(smokeScript, /\$windowTitle -cnotin @\(\$initialWindowTitle, \$versionedWindowTitle\)/);
  assert.match(smokeScript, /expected '\$initialWindowTitle' or '\$versionedWindowTitle'/);
  assert.match(smokeScript, /embedded Mission Control target remained blank/);
  assert.match(smokeScript, /WebView navigated to/);
  assert.match(smokeScript, /\$expectedWebViewPath = "\/settings\/onboarding"/);
  assert.match(smokeScript, /\$expectedWebViewTitle = "GoatCitadel Settings · Get started"/);
  assert.match(smokeScript, /did not place Gateway and Mission Control logs under the isolated runtime home/);
  assert.match(
    smokeScript,
    /\$nativeRuntimeEvidence = @\([\s\S]*?gateway\.stdout\.log[\s\S]*?mission-control\.stdout\.log[\s\S]*?\| Where-Object[\s\S]*?\)\s*if \(\$nativeRuntimeEvidence\.Count -ne 2\)/,
  );
  assert.match(smokeScript, /wrote mutable runtime logs under the immutable install root/);
  assert.match(smokeScript, /WaitForExit\(600000\)/);
  assert.match(
    smokeScript,
    /\$launchStartInfo = \[System\.Diagnostics\.ProcessStartInfo\]::new\(\)[\s\S]*?RedirectStandardOutput = \$true[\s\S]*?RedirectStandardError = \$true[\s\S]*?\$launch = \[System\.Diagnostics\.Process\]::new\(\)/,
  );
  assert.match(
    smokeScript,
    /ReadToEndAsync\(\)[\s\S]*?\$launch\.WaitForExit\(600000\)[\s\S]*?taskkill\.exe \/PID \$launch\.Id[\s\S]*?\$killExitCode = \$LASTEXITCODE[\s\S]*?\$launch\.WaitForExit\(15000\)[\s\S]*?\$killExitCode -ne 0/,
  );
  assert.match(smokeScript, /\[System\.Threading\.Tasks\.Task\]::WaitAll\(\$launchOutputTasks, 15000\)/);
  assert.doesNotMatch(smokeScript, /\$launch\.WaitForExit\(\)/);
  assert.match(smokeScript, /WriteAllText\(\$launchStdout, \$launchStdoutTask\.Result/);
  assert.match(smokeScript, /WriteAllText\(\$launchStderr, \$launchStderrTask\.Result/);
  assert.match(smokeScript, /if \(\$launchExitCode -ne 0\)/);
  assert.match(
    smokeScript,
    /\$runtimeStatus\.status -ne "ready"[\s\S]*?\$runtimeStatus\.readiness\.gateway[\s\S]*?\$runtimeStatus\.readiness\.ui/,
  );
  assert.match(smokeScript, /GoatCitadel package identity remained registered after uninstall/);
  assert.match(smokeScript, /foreach \(\$payloadEntry in @\("app", "bin"\)\)/);
});

test("native host navigates the initialized WebView controller and smoke rejects a blank embedded page", () => {
  assert.equal((nativeMainWindow.match(/MissionWebView\.CoreWebView2\.Navigate\(uri\.AbsoluteUri\)/g) ?? []).length, 2);
  assert.doesNotMatch(nativeMainWindow, /MissionWebView\.Source\s*=/);
  assert.match(nativeMainWindow, /CreateWithOptionsAsync\(\s*null, userDataFolder, null\)/);
  assert.match(nativeMainWindow, /EnsureCoreWebView2Async\(environment, null\)/);
  assert.match(nativeMainWindow, /CoreWebView2\.NavigationCompleted[\s\S]*?args\.IsSuccess/);
  assert.match(nativeMainWindow, /CoreWebView2\.DocumentTitleChanged/);
  assert.match(smokeScript, /Get-VerifiedDesktopNavigation[\s\S]*?-ExpectedProcessId \$hostProc.Id/);
  assert.match(smokeScript, /-StartedAfter \$hostProc.StartTime.ToUniversalTime\(\)/);
  assert.doesNotMatch(smokeScript, /remote-debugging-port|json\/list/);
  assert.match(smokeScript, /embedded Mission Control target remained blank/);
  assert.match(
    smokeScript,
    /if \(-not \$hostProc\.HasExited\) \{[\s\S]*?taskkill\.exe \/PID \$hostProc\.Id \/T \/F 2>\$null[\s\S]*?Get-CimInstance Win32_Process/,
  );
});

test("packaged status accepts the Gateway tokenless SSE success contract", () => {
  assert.match(launcher, /response\.ok && payload\?\.authMode === "none"/);
  assert.match(launcher, /scope: payload\.scope \|\| "events:stream",\s*authMode: "none"/);
  assert.match(launcher, /Compatibility with older Gateways/);
});

test("shared installer smoke bounds destructive cleanup to its validated scratch child", () => {
  assert.match(smokeScript, /ValidateSet\("windows-x64", "windows-arm64"\)/);
  assert.match(smokeScript, /Refusing to smoke an installer outside the scratch root/);
  assert.match(smokeScript, /Refusing to overwrite an existing installer smoke directory/);
  assert.match(smokeScript, /try \{[\s\S]*?finally \{/);
  assert.match(smokeScript, /function Stop-InstalledProcesses/);
  assert.match(
    smokeScript,
    /New-Item -ItemType Directory -Path \$smokeRoot -ErrorAction Stop \| Out-Null\s*\$ownsSmokeRoot = \$true\s*\$env:GOATCITADEL_HOME = \$runtimeBase/,
  );
  assert.match(smokeScript, /Remove-Item -LiteralPath \$smokeRoot -Recurse -Force -ErrorAction Stop/);
  assert.doesNotMatch(smokeScript, /Remove-Item[^\n]*(?:\$env:RUNNER_TEMP|\$ScratchRoot)/);
  assert.match(smokeScript, /\[REDACTED\]/);
  assert.match(smokeScript, /Refusing to overwrite an existing goatcitadel protocol registration/);
  assert.match(smokeScript, /Refusing to replace an existing GoatCitadel package identity/);
  assert.match(smokeScript, /StartsWith\(\$installPrefix/);
  assert.match(smokeScript, /Installed process teardown did not complete within 15 seconds/);
  assert.doesNotMatch(smokeScript, /CommandLine -match "goatcitadel"/);
});

test("installer smoke holds the per-user registration lock across preflight and owned cleanup", () => {
  assert.match(smokeScript, /"Global\\GoatCitadel\.InstallerSmoke\.\$sid"/);
  assert.match(
    smokeScript,
    /\$registrationLock = Enter-InstallerSmokeRegistrationLock\s*try \{\s*if \(Test-Path -LiteralPath \$protocolRegistryPath\)[\s\S]*?Get-AppxPackage GoatCitadel\.MissionControl\.Windows[\s\S]*?New-Item -ItemType Directory -Path \$smokeRoot/,
  );
  assert.match(
    smokeScript,
    /finally \{\s*try \{\s*if \(\$ownsSmokeRoot\) \{\s*try \{\s*Stop-InstalledProcesses[\s\S]*?Remove-Item -LiteralPath \$smokeRoot[\s\S]*?\$registrationLock\.ReleaseMutex\(\)[\s\S]*?\$registrationLock\.Dispose\(\)/,
  );
});

test("desktop launch and cleanup are pinned to an isolated runtime before host startup", () => {
  const homeAssignment = smokeScript.indexOf("$env:GOATCITADEL_HOME = $runtimeBase");
  const appAssignment = smokeScript.indexOf("$env:GOATCITADEL_APP_DIR = $appHome");
  const databaseClear = smokeScript.indexOf("Remove-Item Env:GOATCITADEL_DATABASE_DRIVER");
  const webViewAssignment = smokeScript.indexOf("$env:WEBVIEW2_USER_DATA_FOLDER = $webViewDataDir");
  const launcherClear = smokeScript.indexOf("Remove-Item Env:GOATCITADEL_DESKTOP_LAUNCHER");
  const gatewayClear = smokeScript.indexOf("Remove-Item Env:GOATCITADEL_GATEWAY_URL");
  const uiClear = smokeScript.indexOf("Remove-Item Env:GOATCITADEL_MISSION_CONTROL_URL");
  const hostLaunch = smokeScript.indexOf("$hostProc = Start-Process -FilePath $desktop");

  assert.ok(homeAssignment >= 0 && homeAssignment < hostLaunch);
  assert.ok(appAssignment >= 0 && appAssignment < hostLaunch);
  assert.ok(databaseClear >= 0 && databaseClear < hostLaunch);
  assert.match(smokeScript, /\$upgradeStorageBackend = "sqlite"/);
  assert.match(
    smokeScript,
    /if \(\$upgradeMode\) \{\s*\$env:GOATCITADEL_DATABASE_DRIVER = if \(\$upgradeStorageBackend -ceq "bundled-postgres"\) \{ "postgres" \} else \{ "sqlite" \}/,
  );
  assert.match(smokeScript, /Clean Windows install did not create its default SQLite database/);
  assert.match(smokeScript, /\$env:GOATCITADEL_DATABASE_DRIVER = \$previousDatabaseDriver/);
  assert.ok(webViewAssignment >= 0 && webViewAssignment < hostLaunch);
  assert.ok(launcherClear >= 0 && launcherClear < hostLaunch);
  assert.ok(gatewayClear >= 0 && gatewayClear < hostLaunch);
  assert.ok(uiClear >= 0 && uiClear < hostLaunch);
  assert.match(
    smokeScript,
    /if \(\$runtimeIsolationConfigured -and[\s\S]*?\$bundledNode[\s\S]*?\$launcher[\s\S]*?stop --json/,
  );
  assert.match(smokeScript, /Remove-Item Env:WEBVIEW2_USER_DATA_FOLDER/);
  assert.match(smokeScript, /\$env:GOATCITADEL_DESKTOP_LAUNCHER = \$previousDesktopLauncher/);
  assert.match(smokeScript, /\$env:GOATCITADEL_GATEWAY_URL = \$previousGatewayUrl/);
  assert.match(smokeScript, /\$env:GOATCITADEL_MISSION_CONTROL_URL = \$previousMissionControlUrl/);
});

test(
  "only a cleanly rolled back pinned ARM64 predecessor can retry once",
  { skip: process.platform !== "win32" },
  (t) => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "gc-beta-setup-"));
    t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
    const check = `
    $ErrorActionPreference = 'Stop'
    Set-StrictMode -Version Latest
    . ./scripts/packaging/lib/windows-beta-upgrade-proof.ps1
    $pins = Get-Content ./scripts/packaging/windows-upgrade-baselines.json -Raw | ConvertFrom-Json -AsHashtable
    $case = @{
      Target = 'windows-arm64'
      InstallerHash = $pins['preview-0.9.17'].Installers['windows-arm64']
      ExitCode = 3
      LogPath = Join-Path $env:TEST_ROOT 'setup.log'
      InstallDir = Join-Path $env:TEST_ROOT 'install'
      RuntimeRoot = Join-Path $env:TEST_ROOT 'runtime'
    }
    $failure = 'Failed to promote the validated GoatCitadel app payload. The previous GoatCitadel payload was restored.'
    Set-Content -LiteralPath $case.LogPath -Value $failure
    if (Test-RetryableArm64BetaSetup @case) { throw 'Missing fresh install proof' }
    Set-Content -LiteralPath $case.LogPath -Value '{"status":"fresh_install"}'
    if (Test-RetryableArm64BetaSetup @case) { throw 'Unrelated failure' }
    Add-Content -LiteralPath $case.LogPath -Value $failure
    if (-not (Test-RetryableArm64BetaSetup @case)) { throw 'Known failure rejected' }
    foreach ($change in @(@{Target='windows-x64'}, @{ExitCode=1}, @{InstallerHash=('f' * 64)})) {
      $invalid = $case.Clone()
      foreach ($key in $change.Keys) { $invalid[$key] = $change[$key] }
      if (Test-RetryableArm64BetaSetup @invalid) { throw 'Unrelated setup accepted' }
    }
    $case.InstallerHash = $pins['preview-0.9.18'].Installers['windows-arm64']
    $null = New-Item -ItemType Directory -Path $case.InstallDir
    if (-not (Test-RetryableArm64BetaSetup @case)) { throw 'Empty install rejected' }
    $null = New-Item -ItemType Directory -Path $case.RuntimeRoot
    if (Test-RetryableArm64BetaSetup @case) { throw 'Runtime exists' }
    $case.RuntimeRoot = Join-Path $env:TEST_ROOT 'absent'
    Set-Content -LiteralPath (Join-Path $case.InstallDir '.goatcitadel-install') -Value 'preserve'
    if (Test-RetryableArm64BetaSetup @case) { throw 'Partial installation' }
  `;
    const result = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", check], {
      cwd: repoRoot,
      env: { ...process.env, TEST_ROOT: scratch },
      encoding: "utf8",
      windowsHide: true,
      timeout: 20_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.match(smokeScript, /\$betaAttempt -ne 1 -or -not \$matrixUpgrade[\s\S]*?Test-RetryableArm64BetaSetup/u);
    assert.match(
      smokeScript,
      /Get-FileHash -LiteralPath \$betaInstaller -Algorithm SHA256\).Hash -ne \$observedBetaHash/u,
    );
    assert.match(smokeScript, /predecessorSetupAttempts = \$betaAttempt/u);
  },
);

test(
  "native navigation proof rejects stale, failed, malformed, and foreign-process snapshots",
  { skip: process.platform !== "win32" },
  () => {
    const result = spawnSync(
      "pwsh",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `
    $ErrorActionPreference = 'Stop'
    Set-StrictMode -Version Latest
    . $env:GOAT_STARTUP_SMOKE_HELPER
    $started = [DateTimeOffset]::UtcNow.AddSeconds(-1)
    $good = @{ schemaVersion=1; processId=123; phase='navigation-completed'; navigationSucceeded=$true;
      recordedAt=[DateTimeOffset]::UtcNow.ToString('O'); url='http://127.0.0.1:5175/settings/onboarding'; title='GoatCitadel Settings · Get started' }
    $accepted = Get-VerifiedDesktopNavigation -Snapshot ([pscustomobject]$good) -ExpectedProcessId 123 -StartedAfter $started
    if (-not $accepted -or $accepted.url -ne $good.url -or $accepted.title -ne $good.title) { throw 'Valid navigation rejected' }
    $changes = @(
      @{processId=124}, @{schemaVersion=2}, @{phase='starting'}, @{navigationSucceeded=$false}, @{navigationSucceeded='true'},
      @{recordedAt=$started.AddSeconds(-1).ToString('O')}, @{recordedAt='invalid'}, @{url='about:blank'},
      @{url='https://example.com/settings/onboarding'}, @{url='http://name:secret@localhost/settings/onboarding'},
      @{url='http://localhost/settings/onboarding?token=secret'}, @{url='http://localhost/settings/onboarding#secret'}, @{title=''}
    )
    foreach ($change in $changes) {
      $candidate = $good.Clone()
      foreach ($key in $change.Keys) { $candidate[$key] = $change[$key] }
      if (Get-VerifiedDesktopNavigation -Snapshot ([pscustomobject]$candidate) -ExpectedProcessId 123 -StartedAfter $started) {
        throw ('Invalid navigation accepted: ' + ($change | ConvertTo-Json -Compress))
      }
    }
    foreach ($invalid in @($null, [pscustomobject]@{})) {
      if (Get-VerifiedDesktopNavigation -Snapshot $invalid -ExpectedProcessId 123 -StartedAfter $started) { throw 'Malformed snapshot accepted' }
      if (Get-VerifiedDesktopStartupFailure -Snapshot $invalid -ExpectedProcessId 123 -StartedAfter $started) { throw 'Malformed failure accepted' }
    }
    $failure = @{ schemaVersion=1; processId=123; phase='webview-failed';
      recordedAt=[DateTimeOffset]::UtcNow.ToString('O'); errorType='COMException'; errorCode='0x80004005' }
    $reported = Get-VerifiedDesktopStartupFailure -Snapshot ([pscustomobject]$failure) -ExpectedProcessId 123 -StartedAfter $started
    if (-not $reported -or $reported.phase -ne $failure.phase -or $reported.errorCode -ne $failure.errorCode) {
      throw 'Owned native startup failure dropped'
    }
    $jsonFailure = $failure | ConvertTo-Json | ConvertFrom-Json
    if (-not (Get-VerifiedDesktopStartupFailure -Snapshot $jsonFailure -ExpectedProcessId 123 -StartedAfter $started)) {
      throw 'Owned native startup failure dropped after JSON decoding'
    }
    foreach ($key in @('processId', 'phase', 'errorType', 'errorCode')) {
      $partial = $failure.Clone()
      $partial.Remove($key)
      if (Get-VerifiedDesktopStartupFailure -Snapshot ([pscustomobject]$partial) -ExpectedProcessId 123 -StartedAfter $started) {
        throw ('Incomplete failure accepted: ' + $key)
      }
    }
    if ((Get-VerifiedDesktopStartupFailure -Snapshot ([pscustomobject]$failure) -ExpectedProcessId 124 -StartedAfter $started) -or
        (Get-VerifiedDesktopStartupFailure -Snapshot ([pscustomobject]$failure) -ExpectedProcessId 123 -StartedAfter ([DateTimeOffset]::UtcNow.AddSeconds(5)))) {
      throw 'Foreign or stale startup failure accepted'
    }
  `,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          GOAT_STARTUP_SMOKE_HELPER: path.join(repoRoot, "scripts", "packaging", "lib", "windows-desktop-startup.ps1"),
        },
        timeout: 30_000,
      },
    );
    assert.equal(result.status, 0, result.stderr || result.error?.message);
  },
);

test("installer lifecycle binds and removes the exact protocol handler", () => {
  assert.match(smokeScript, /Software\\Classes\\goatcitadel/);
  assert.match(smokeScript, /GetValueNames\(\) -contains "URL Protocol"/);
  assert.match(smokeScript, /\$expectedProtocolCommand = '\"\{0\}\" \"%1\"' -f \$desktop/);
  assert.match(smokeScript, /protocol command is not bound to the exact installed desktop executable/);
  assert.match(smokeScript, /goatcitadel protocol registration remained after uninstall/);
});

test("installer and bundled launcher preserve scratch paths containing spaces", () => {
  assert.match(smokeScript, /"\/DIR=`\"\$installDir`\""/);
  assert.match(smokeScript, /\$quotedLauncher = '\"' \+ \$launcher \+ '\"'/);
  assert.match(smokeScript, /Arguments = "\$quotedLauncher launch --no-open --wait --json"/);
  assert.match(smokeScript, /Arguments = "\$quotedLauncher status --json"/);
  assert.match(smokeScript, /\$status = \[System\.Diagnostics\.Process\]::new\(\)/);
  assert.match(smokeScript, /\$status\.WaitForExit\(60000\)[\s\S]*?\$statusExitCode = \$status\.ExitCode/);
  assert.match(
    smokeScript,
    /\[System\.Threading\.Tasks\.Task\]::WaitAll\(\$statusOutputTasks, 15000\)[\s\S]*?\$statusStdoutTask\.Result[\s\S]*?\$statusStderrTask\.Result/,
  );
  assert.match(
    smokeScript,
    /\$stop\.WaitForExit\(15000\)[\s\S]*?\$stop\.Kill\(\)[\s\S]*?\$stop\.Dispose\(\)[\s\S]*?Backstop kill after installer smoke/,
  );
});

test("an uninstall failure reports its stage before cleanup and still fails the lifecycle gate", () => {
  const uninstall = smokeScript.slice(smokeScript.indexOf("$uninstaller = Join-Path"));
  assert.match(uninstall, /\$uninstallLog = Join-Path \$smokeRoot "uninstall\.log"/);
  assert.match(uninstall, /\$uninstall = Start-Process[\s\S]*?\/LOG=[\s\S]*?\$uninstallLog[\s\S]*?-Wait -PassThru/);
  assert.match(
    uninstall,
    /if \(\$uninstall\.ExitCode -ne 0\) \{\s*try \{ Show-UninstallDiagnostics \$uninstallLog \}[\s\S]*?throw "Uninstaller exited with \$\(\$uninstall\.ExitCode\)"[\s\S]*?\$uninstalled = \$true/,
  );
  const diagnostics = smokeScript.match(/function Show-UninstallDiagnostics[\s\S]*?\r?\n\}/)?.[0] ?? "";
  assert.match(diagnostics, /Get-Content -LiteralPath \$LogPath -Tail/);
  assert.match(diagnostics, /GoatCitadel uninstall/);
  assert.doesNotMatch(diagnostics, /CommandLine|Write-RedactedContent|Write-Host \$_/);
});

test("failure cleanup verifies owned registrations before deleting recovery payload", () => {
  assert.match(
    smokeScript,
    /if \(-not \(Test-Path -LiteralPath \$uninstaller -PathType Leaf\)\) \{[\s\S]*?did not provide an uninstaller[\s\S]*?if \(\$uninstall\.ExitCode -ne 0\)[\s\S]*?\$uninstalled = \$true/,
  );
  assert.match(smokeScript, /Remove-AppxPackage -Package \$candidateIdentity\.PackageFullName -ErrorAction Stop/);
  assert.match(
    smokeScript,
    /\[string\]::Equals\(\$cleanupProtocolCommand, \$expectedProtocolCommand[\s\S]*?Remove-Item -LiteralPath \$protocolRegistryPath/,
  );
  assert.match(
    smokeScript,
    /if \(\$null -eq \$primaryFailure -and[\s\S]*?\$cleanupFailures\.Count -eq 0 -and[\s\S]*?Test-Path -LiteralPath \$smokeRoot[\s\S]*?Remove-Item -LiteralPath \$smokeRoot -Recurse -Force -ErrorAction Stop/,
  );
  assert.match(smokeScript, /Installer smoke scratch root remained after cleanup/);
  assert.match(smokeScript, /Preserving installer smoke recovery payload/);
  assert.match(smokeScript, /Installer smoke cleanup failed:/);
  assert.match(smokeScript, /Installer smoke failed: \$primaryFailure/);
  assert.match(smokeScript, /Cleanup also failed:/);
});
