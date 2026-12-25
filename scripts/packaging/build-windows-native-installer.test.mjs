import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { renderIss } from "./build-windows-native-installer.mjs";

function renderSample(version = "1.0.0") {
  return renderIss({
    target: "windows-x64",
    architecture: "x64compatible",
    version,
    bundleZipPath: "C:\\out\\GoatCitadel-windows-x64.zip",
    outDir: "C:\\out",
  });
}

function uninstallRunSection(iss) {
  const section = iss.match(/^\[UninstallRun\]\r?\n([\s\S]*?)^\[UninstallDelete\]/mu)?.[1];
  assert.ok(section, "Expected the generated uninstall run section");
  return section;
}

test("Windows installer version metadata keeps release labels out of the numeric version", () => {
  for (const [version, numeric] of [
    ["1.0.0", "1.0.0.0"],
    ["1.0.0-0", "1.0.0.0"],
    ["0.1.0-preview.12345678901234.0", "0.1.0.0"],
    ["12.34.65535-rc.2+build.7", "12.34.65535.0"],
  ]) {
    const iss = renderSample(version);
    assert.ok(iss.includes(`#define MyAppVersion "${version}"`));
    assert.ok(iss.includes(`VersionInfoVersion=${numeric}\n`));
    assert.match(iss, /^AppVersion=\{#MyAppVersion\}$/mu);
    assert.match(iss, /^VersionInfoProductTextVersion=\{#MyAppVersion\}$/mu);
  }
});

test("Windows installer rejects malformed or overflowing version components", () => {
  for (const version of ["1.2", "1.2.3.4.5", "1.2.3x", "1.65536.0", "1.0.0-rc\n[Setup]"]) {
    assert.throws(() => renderSample(version), /invalid Windows installer version/i, version);
  }
});

test("Start-menu shortcut carries the unpackaged notification sender and activator", () => {
  const iss = renderSample();
  const host = fs.readFileSync(
    new URL("../../apps/mission-control-windows/Services/NotificationService.cs", import.meta.url),
    "utf8",
  );
  for (const [name, constant] of [
    ["MyToastAppId", "InstalledAppId"],
    ["MyToastActivator", "InstalledActivator"],
  ]) {
    const value = host.match(new RegExp(`const string ${constant} = "([^"]+)"`, "u"))?.[1];
    assert.ok(value, `Expected native host constant ${constant}`);
    assert.ok(iss.includes(`#define ${name} "${value.replace(/[{}]/gu, "")}"`));
  }
  assert.match(
    iss,
    /^Name: "\{autoprograms\}.*AppUserModelID: "\{#MyToastAppId\}"; AppUserModelToastActivatorCLSID: "\{#MyToastActivator\}"$/mu,
  );
  assert.match(iss, /ValueName: "CustomActivator"; ValueData: "\{\{\{#MyToastActivator\}\}"; Flags: uninsdeletekey/u);
  assert.match(
    iss,
    /CLSID\\\{\{\{#MyToastActivator\}\}\\LocalServer32.*MyDesktopExe.*----AppNotificationActivated:.*uninsdeletekey/u,
  );
});

test("uninstaller removes this copy's start with Windows entry, as the app writes it", () => {
  const host = fs.readFileSync(
    new URL("../../apps/mission-control-windows/Services/StartWithWindows.cs", import.meta.url),
    "utf8",
  );
  const constant = (name) => host.match(new RegExp(`const string ${name} = @?"([^"]+)"`, "u"))?.[1];
  const iss = renderSample();
  const remove = iss.match(/procedure RemoveStartWithWindows\(\);[\s\S]*?\nend;/u)?.[0] ?? "";
  const value = constant("ValueName");
  assert.ok(remove.includes(`'"' + ExpandConstant('{app}\\{#MyDesktopExe}') + '" ${constant("TrayArgument")}'`));
  assert.ok(remove.includes(`RegDeleteValue(HKCU, '${constant("RunKey")}', '${value}');`));
  assert.ok(remove.includes(`RegDeleteValue(HKCU, '${constant("ApprovedKey")}', '${value}');`));
  // A failed read and another copy's command must each leave before anything is deleted.
  assert.match(
    remove.slice(0, remove.indexOf("RegDeleteValue")),
    /if not RegQueryStringValue\([^\n]*\) then\n\s*Exit;\n\s*if CompareText\(Command, [^\n]*\) <> 0 then\n\s*Exit;\n\s*$/u,
  );
  const uninstallStep = iss.match(/procedure CurUninstallStepChanged\([\s\S]*?\nend;/u)?.[0] ?? "";
  assert.ok(uninstallStep.includes("RemoveStartWithWindows();"));
});

test("uninstaller tells an interactive operator which of their data it kept", () => {
  const iss = renderSample();
  const uninstallStep = iss.match(/procedure CurUninstallStepChanged\([\s\S]*?\nend;/u)?.[0] ?? "";
  const postUninstall = uninstallStep.slice(uninstallStep.indexOf("usPostUninstall"));
  assert.match(postUninstall, /if \(not UninstallSilent\(\)\) and DirExists\(/u);
  assert.match(postUninstall, /MsgBox\(/u);
  assert.match(postUninstall, /ExpandConstant\('\{app\}\\runtime-root'\)/u);
  assert.match(postUninstall, /conversations, settings and workspaces/u);
  assert.match(postUninstall, /Credential Manager/u);
});

test("uninstaller payload deletes are guarded by the install marker at uninstall time", () => {
  const iss = renderSample();
  assert.match(iss, /function GoatCitadelInstallMarkerExists\(\): Boolean;/);
  assert.match(iss, /WriteGoatCitadelInstallMarker\(\);/);

  const removePayload = iss.match(/procedure RemoveGoatCitadelPayload\(\);[\s\S]*?\nend;/)?.[0] ?? "";
  assert.match(
    removePayload,
    /^procedure RemoveGoatCitadelPayload\(\);\nvar\n[\s\S]*?\nbegin\n  if not GoatCitadelInstallMarkerExists\(\) then\n  begin\n    Exit;\n  end;\n  AppPayloadPath :=/u,
  );
  assert.match(
    removePayload,
    /DelTree\(AppPayloadPath, True, True, True\);\n  DelTree\(BinPayloadPath, True, True, True\);/u,
  );
  assert.match(
    removePayload,
    /RunUninstallOrFail\([\s\S]*?PowerShellLiteral\('\\\\\?\\' \+ AppPayloadPath\)[\s\S]*?PowerShellLiteral\('\\\\\?\\' \+ BinPayloadPath\)/u,
  );
  assert.match(
    removePayload,
    /if DirExists\(AppPayloadPath\) or DirExists\(BinPayloadPath\) then\n  begin\n    RaiseException\('The previous GoatCitadel payload is still in use/u,
  );

  const uninstallRun = uninstallRunSection(iss);
  assert.match(
    uninstallRun,
    /Get-AppxPackage \{#MyIdentityPackageName\} \| Remove-AppxPackage[\s\S]*?RunOnceId: "goatcitadel-remove-identity"/u,
  );
  assert.match(
    iss,
    /\[UninstallDelete\]\nType: dirifempty; Name: "\{app\}\\app"\nType: dirifempty; Name: "\{app\}\\bin"\nType: dirifempty; Name: "\{app\}"/u,
  );
  assert.doesNotMatch(uninstallRun, /Remove-Item|\[System\.IO\.Directory\]::Delete|\{app\}/u);
});

test("latest uninstall record supersedes legacy payload removal even without an install marker", () => {
  const id = "goatcitadel-remove-payload";
  const entries = uninstallRunSection(renderSample()).split(/\r?\n/u);
  const generated = entries.filter((line) => line.endsWith('RunOnceId: "' + id + '"'));
  assert.equal(generated.length, 1, "Removing the entry alone leaves the old uninstall log record");

  // Inno records eligible entries at setup and uses the latest same-ID record on uninstall.
  // The retained record below is a label only. No uninstall command is evaluated.
  const legacy = { id, action: "legacy recursive payload removal" };
  const current = generated
    .filter((line) => !/;\s*(?:Check|Components|Tasks|Languages|MinVersion|OnlyBelowVersion)\s*:/iu.test(line))
    .map((action) => ({ id, action }));
  const effective = [legacy, ...current].findLast((entry) => entry.id === id);
  assert.equal(
    effective?.action,
    'Filename: "{cmd}"; Parameters: "/d /c exit /b 0"; Flags: waituntilterminated runhidden; RunOnceId: "' + id + '"',
  );
});

test("unconditional app/bin filesandordirs deletes are removed", () => {
  const iss = renderSample();

  // No [InstallDelete] section should force-clear {app}\app or {app}\bin unconditionally.
  assert.doesNotMatch(iss, /\[InstallDelete\]/);

  // [UninstallDelete] must not contain unconditional filesandordirs removal of the payload trees;
  // only the safe dirifempty cleanups remain.
  assert.doesNotMatch(iss, /Type: filesandordirs; Name: "\{app\}\\app"/);
  assert.doesNotMatch(iss, /Type: filesandordirs; Name: "\{app\}\\bin"/);
  assert.match(iss, /Type: dirifempty; Name: "\{app\}\\app"/);
  assert.match(iss, /Type: dirifempty; Name: "\{app\}"/);
});

test("installer promotes during ssInstall before Inno managed state can commit", () => {
  const iss = renderSample();

  assert.match(iss, /procedure StopExistingGoatCitadelRuntime\(DuringUninstall: Boolean\);/);
  assert.match(iss, /StopCommand \+ ' stop --json"/);
  assert.match(
    iss,
    /if FileExists\(NodePath\) and FileExists\(LauncherPath\) then[\s\S]*?StopCommand := PowerShellLiteral\(NodePath\) \+ ' ' \+ PowerShellLiteral\(LauncherPath\)/,
  );
  const curSteps =
    iss.match(/procedure CurStepChanged\(CurStep: TSetupStep\);[\s\S]*?procedure CurUninstallStepChanged/)?.[0] ?? "";
  const postInstallIndex = curSteps.indexOf("if CurStep = ssPostInstall then");
  assert.ok(postInstallIndex > 0);
  const installStep = curSteps.slice(0, postInstallIndex);
  const postInstallStep = curSteps.slice(postInstallIndex);
  const stopRuntimeIndex = installStep.indexOf("StopExistingGoatCitadelRuntime(False);");
  const stopPayloadIndex = installStep.indexOf("StopExistingGoatCitadelPayloadProcesses(False);");
  const backupIndex = installStep.indexOf("PrepareVerifiedUpgradeBackup();");
  const promoteIndex = installStep.indexOf("PromoteStagedGoatCitadelPayload();");
  const chromiumIndex = installStep.indexOf("InstallChromiumRuntime();");
  const voiceIndex = installStep.indexOf("InstallVoiceRuntime();");
  assert.ok(stopRuntimeIndex >= 0 && stopRuntimeIndex < stopPayloadIndex);
  assert.ok(stopPayloadIndex >= 0 && stopPayloadIndex < backupIndex);
  assert.ok(backupIndex < promoteIndex);
  assert.ok(promoteIndex < chromiumIndex);
  assert.ok(promoteIndex < voiceIndex);
  assert.doesNotMatch(installStep, /RemoveGoatCitadelPayload\(\)/);
  assert.doesNotMatch(postInstallStep, /PromoteStagedGoatCitadelPayload\(\)/);
  assert.doesNotMatch(postInstallStep, /InstallChromiumRuntime\(\)|InstallVoiceRuntime\(\)/);
  assert.match(installStep, /before Inno begins its managed install transaction/);
  assert.match(installStep, /Selected runtime components are part of install truth/);
  assert.match(iss, /procedure InstallChromiumRuntime\(\);[\s\S]*?RunOrFail\(/);
  assert.match(
    iss,
    /procedure PrepareVerifiedUpgradeBackup\(\);[\s\S]*?GoatCitadelInstallStageRoot\(\)[\s\S]*?RunPayloadOperation\([\s\S]*?installer-backup-preflight[\s\S]*?except[\s\S]*?RaiseException\(/,
  );
  assert.match(iss, /procedure InstallVoiceRuntime\(\);[\s\S]*?RunOrFail\(/);
});

test("installer updates close the running desktop host without double-restarting it", () => {
  const iss = renderSample();

  assert.match(iss, /CloseApplications=force/);
  assert.match(iss, /RestartApplications=no/);
  assert.match(iss, /procedure RegisterExtraCloseApplicationsResources;/);
  assert.ok(iss.includes("RegisterExtraCloseApplicationsResource(False, ExpandConstant('{app}\\{#MyDesktopExe}'));"));
  assert.match(iss, /Flags: nowait postinstall skipifsilent/);
  assert.match(iss, /procedure StopExistingGoatCitadelPayloadProcesses\(DuringUninstall: Boolean\);/);
  assert.match(iss, /ExecutablePath\.StartsWith\(\$payloadRoot, \[System\.StringComparison\]::OrdinalIgnoreCase\)/);
  assert.match(iss, /Stop-Process -Id \$_\.ProcessId -Force/);
  assert.match(iss, /Sleep\(1500\);/);
});

test("installer stages and validates the complete bundle before stopping the working install", () => {
  const iss = renderSample();

  assert.match(iss, /Source: "\{#MyBundleZip\}";[\s\S]*?Flags: dontcopy/);
  assert.match(iss, /Source: "\{#MyPayloadValidator\}";[\s\S]*?Flags: dontcopy/);
  assert.match(
    iss,
    /function PrepareToInstall[\s\S]*?PrepareStagedGoatCitadelPayload\(\);[\s\S]*?could not prepare a validated payload/,
  );
  assert.match(
    iss,
    /procedure PrepareStagedGoatCitadelPayload[\s\S]*?ExtractTemporaryFile\('bundle\.zip'\);[\s\S]*?ValidateGoatCitadelPayload\(StageRoot, False\);[\s\S]*?StageAdjacentReleaseEvidence\(StageRoot\);/,
  );
  assert.match(
    iss,
    /procedure PrepareStagedGoatCitadelPayload[\s\S]*?StageCreatedByCurrentSetup := False;[\s\S]*?AssertInstallDestinationSafe\(\);[\s\S]*?WriteTransactionMarker\(StageRoot\);[\s\S]*?StageCreatedByCurrentSetup := True;/,
  );
  assert.match(iss, /Validating the GoatCitadel payload manifest and hashes/);
  assert.match(
    iss,
    /function PrepareToInstall[\s\S]*?if StageCreatedByCurrentSetup then[\s\S]*?RemoveOwnedTransactionDirectory\([\s\S]*?Cleaning failed GoatCitadel installer staging/,
  );
  const prepareToInstall =
    iss.match(/function PrepareToInstall[\s\S]*?procedure RegisterGoatCitadelIdentity/)?.[0] ?? "";
  const failureIndex = prepareToInstall.indexOf("FailureMessage := GetExceptionMessage();");
  const ownershipGuardIndex = prepareToInstall.indexOf("if StageCreatedByCurrentSetup then");
  const cleanupIndex = prepareToInstall.indexOf("RemoveOwnedTransactionDirectory(");
  assert.ok(failureIndex >= 0 && failureIndex < ownershipGuardIndex);
  assert.ok(ownershipGuardIndex < cleanupIndex);
});

test("staged directory promotion waits only for transient Windows locks and never replaces a destination", () => {
  const iss = renderSample();
  const move = iss.slice(
    iss.indexOf("function MovePayloadDirectory"),
    iss.indexOf("procedure PromoteStagedGoatCitadelPayload"),
  );
  assert.match(move, /external 'MoveFileW@kernel32.dll stdcall'/u);
  assert.match(move, /MaxPromotionAttempts = 31;[\s\S]*for Attempt := 1 to MaxPromotionAttempts do/u);
  assert.match(
    move,
    /if DirExists\(DestinationPath\) or FileExists\(DestinationPath\) then[\s\S]*?Exit;[\s\S]*?if MovePayloadDirectory\(SourcePath, DestinationPath\) <> 0/u,
  );
  assert.match(
    move,
    /ErrorCode := DLLGetLastError\(\);[\s\S]*Windows error [\s\S]*destination appeared during move[\s\S]*Exit;/u,
  );
  assert.match(
    move,
    /Attempt = MaxPromotionAttempts[\s\S]*ErrorCode <> 5.*ErrorCode <> 32.*ErrorCode <> 33.*ErrorCode <> 1224[\s\S]*Exit;\s*Sleep\(500\)/u,
  );
  assert.doesNotMatch(move, /DeleteFile|RemoveDirectory|FileCopy|CopyFile|MoveFileEx/u);
});

test("installer promotion keeps a same-volume backup until final validation and rolls back failures", () => {
  const iss = renderSample();

  assert.match(iss, /#define MyInstallStageDir "\.goatcitadel-install-stage"/);
  assert.match(iss, /#define MyInstallBackupDir "\.goatcitadel-install-backup"/);
  assert.match(
    iss,
    /procedure PromoteStagedGoatCitadelPayload[\s\S]*?BackupExistingGoatCitadelPayload\(\);[\s\S]*?PromoteValidatedDirectory\(AddBackslash\(StageRoot\) \+ 'app', AppPayloadPath\)[\s\S]*?PromoteValidatedDirectory\(AddBackslash\(StageRoot\) \+ 'bin', BinPayloadPath\)[\s\S]*?ValidateGoatCitadelPayload\(ExpandConstant\('\{app\}'\), True\)/,
  );
  assert.match(
    iss,
    /ValidateGoatCitadelPayload\(ExpandConstant\('\{app\}'\), True\)[\s\S]*?WriteGoatCitadelInstallMarker\(\);[\s\S]*?except[\s\S]*?RollBackGoatCitadelPayload\(\)/,
  );
  const promotion =
    iss.match(/procedure PromoteStagedGoatCitadelPayload\(\);[\s\S]*?procedure DeinitializeSetup\(\);/)?.[0] ?? "";
  const capturedMarkerIndex = promotion.indexOf("InstallHadMarker := GoatCitadelInstallMarkerExists();");
  const capturedBinPathIndex = promotion.indexOf("BinPayloadPath := ExpandConstant('{app}\\bin');");
  const promotionStartedIndex = promotion.indexOf("InstallPromotionStarted := True;");
  const mutationTryIndex = promotion.indexOf("try", promotionStartedIndex);
  assert.ok(capturedMarkerIndex >= 0 && capturedMarkerIndex < promotionStartedIndex);
  assert.ok(capturedBinPathIndex >= 0 && capturedBinPathIndex < promotionStartedIndex);
  assert.ok(promotionStartedIndex < mutationTryIndex);
  assert.doesNotMatch(
    promotion,
    /InstallCommitted := True|CleanupCommittedInstallTransaction\(\)|InstallChromiumRuntime\(\)|InstallVoiceRuntime\(\)|RegisterGoatCitadelIdentity\(\)/,
  );
  assert.match(iss, /function RollBackGoatCitadelPayload\(\): Boolean;/);
  assert.match(
    iss,
    /RemoveDirectoryTree\(AppPayloadPath[\s\S]*?RenameFile\(AddBackslash\(BackupRoot\) \+ 'app', AppPayloadPath\)/,
  );
  assert.match(iss, /The previous GoatCitadel payload was restored\./);
  assert.match(iss, /previous payload remains preserved at[\s\S]*?Do not delete that directory/);
});

test("ssPostInstall commits before best-effort cleanup and identity work", () => {
  const iss = renderSample();
  const curSteps =
    iss.match(/procedure CurStepChanged\(CurStep: TSetupStep\);[\s\S]*?procedure CurUninstallStepChanged/)?.[0] ?? "";
  const postInstall = curSteps.slice(curSteps.indexOf("if CurStep = ssPostInstall then"));
  const identityIndex = postInstall.indexOf("RegisterGoatCitadelIdentity();");
  const commitIndex = postInstall.indexOf("InstallCommitted := True;");
  const cleanupIndex = postInstall.indexOf("CleanupCommittedInstallTransaction();");
  assert.ok(commitIndex >= 0 && commitIndex < cleanupIndex);
  assert.ok(cleanupIndex < identityIndex);
  assert.doesNotMatch(postInstall, /RunOrFail\(|RaiseException\(|RollBackGoatCitadelPayload\(\)/);
  assert.doesNotMatch(postInstall, /InstallChromiumRuntime\(\)|InstallVoiceRuntime\(\)/);
  assert.match(postInstall, /Inno has committed its managed files, shortcuts, registry, and uninstaller/);
  assert.match(postInstall, /try[\s\S]*?RegisterGoatCitadelIdentity\(\);[\s\S]*?except[\s\S]*?continuing/);

  assert.match(
    iss,
    /procedure CleanupCommittedInstallTransaction\(\);[\s\S]*?try[\s\S]*?GoatCitadelInstallStageRoot\(\)[\s\S]*?except[\s\S]*?marked staging directory[\s\S]*?try[\s\S]*?GoatCitadelInstallBackupRoot\(\)[\s\S]*?except[\s\S]*?marked backup directory/,
  );
});

test("setup exit rolls back promoted payload until ssPostInstall commits", () => {
  const iss = renderSample();

  assert.match(
    iss,
    /procedure DeinitializeSetup\(\);[\s\S]*?InstallPromotionStarted and \(not InstallCommitted\)[\s\S]*?RollBackGoatCitadelPayload\(\)[\s\S]*?Exit;[\s\S]*?StageCreatedByCurrentSetup and \(not InstallPromotionStarted\) and \(not InstallCommitted\)[\s\S]*?GoatCitadelInstallStageRoot\(\)/,
  );
  assert.match(
    iss,
    /Inno rolls back its own state[\s\S]*?killed setup process cannot run this hook[\s\S]*?next installer run fails closed/,
  );
  const deinitialize = iss.match(/procedure DeinitializeSetup\(\);[\s\S]*?procedure CurStepChanged/)?.[0] ?? "";
  assert.match(deinitialize, /previous payload[\s\S]*?GoatCitadelInstallBackupRoot\(\)[\s\S]*?must not be deleted/);
});

test("installer updates fail closed when the previous payload cannot be moved into backup", () => {
  const iss = renderSample();

  assert.match(iss, /procedure BackupExistingGoatCitadelPayload\(\);/);
  assert.match(iss, /RenameFile\(AppPayloadPath, AddBackslash\(BackupRoot\) \+ 'app'\)/);
  assert.match(iss, /previous GoatCitadel app payload is still in use\. Close GoatCitadel and retry the update\./);
  assert.match(iss, /if RollBackGoatCitadelPayload\(\) then/);
});

test("uninstall stops the packaged runtime before removing its payload", () => {
  const iss = renderSample();

  assert.match(
    iss,
    /if CurUninstallStep = usUninstall then[\s\S]*?StopExistingGoatCitadelRuntime\(True\);[\s\S]*?StopExistingGoatCitadelPayloadProcesses\(True\);[\s\S]*?RemoveGoatCitadelPayload\(\);/,
  );

  const uninstallHelpers =
    iss.match(
      /procedure RunUninstallOrFail[\s\S]*?procedure RunUninstallBestEffort[\s\S]*?function GoatCitadelInstallMarkerPath/,
    )?.[0] ?? "";
  assert.match(uninstallHelpers, /UninstallProgressForm\.StatusLabel\.Caption := StatusText/);
  assert.match(uninstallHelpers, /Log\('GoatCitadel uninstall: ' \+ StatusText\)/);
  assert.match(iss, /Log\('GoatCitadel uninstall: removing payload'\);\s*RemoveGoatCitadelPayload\(\);/);
  assert.doesNotMatch(uninstallHelpers, /WizardForm/);
  const removePayload =
    iss.match(/procedure RemoveGoatCitadelPayload\(\);[\s\S]*?procedure WriteTransactionMarker/)?.[0] ?? "";
  assert.match(removePayload, /RunUninstallOrFail\(/);
  assert.doesNotMatch(removePayload, /RunOrFail\(/);
  assert.match(
    removePayload,
    /try \{ \[System\.IO\.Directory\]::Delete\(\$a, \$true\) \} catch \{\}; try \{ \[System\.IO\.Directory\]::Delete\(\$b, \$true\) \} catch \{\};/,
  );
});

test("native uninstall checks the launcher result before deleting any payload", () => {
  const iss = renderSample();
  const strictStop = iss.match(
    /if DuringUninstall and \(ProfileEnvironment <> ''\) then\n  begin\n([\s\S]*?)\n  end;/u,
  )?.[1];
  assert.ok(strictStop, "the bundled launcher must confirm shutdown before uninstall");
  assert.match(strictStop, /ProfileEnvironment \+ '\$raw = & ' \+ StopCommand \+ ' stop --json; /u);
  assert.match(strictStop, /RunUninstallOrFail\([\s\S]*?\);\s*Exit;/u);
  assert.doesNotMatch(strictStop, /RunUninstallBestEffort|DelTree/);
  const check = strictStop.match(/stop --json; (.+)"';/u)?.[1]?.replaceAll("''", "'");
  assert.ok(check?.includes("$LASTEXITCODE") && check.includes("ConvertFrom-Json -ErrorAction Stop"));
  assert.match(check, /stop_incomplete.*identity_changed_before_stop/u);
  assert.match(check, /attachmentMode -eq 'managed'.*metadata_unverified.*identity_unverified/u);
  if (process.platform !== "win32") return;

  // Exercise just the generated result check with inert JSON, never a real stop or uninstall.
  const powershell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  for (const [code, reason, expected, attachmentMode = "managed"] of [
    [0, null, 0],
    [0, "metadata_stale", 0],
    [0, "metadata_reused", 0],
    [0, "metadata_unverified", 2],
    [0, "identity_unverified", 2],
    [0, "identity_unverified", 0, "external_override"],
    [0, "external_override", 0, "external_override"],
    [0, "stop_incomplete", 2],
    [0, "identity_changed_before_stop", 2],
    [1, null, 1],
  ]) {
    const script = "$raw = [Console]::In.ReadToEnd(); $LASTEXITCODE = " + code + "; " + check;
    const result = spawnSync(
      powershell,
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      {
        input: JSON.stringify({ action: "stop", notStopped: reason ? [{ attachmentMode, reason }] : [] }),
        encoding: "utf8",
        windowsHide: true,
        timeout: 10_000,
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stderr || reason || "launcher exit " + code);
  }
});

test("installer consumes only the exact adjacent release-evidence files", () => {
  const iss = renderSample();

  assert.doesNotMatch(iss, /Source: "\{src\}\\release-evidence/);
  assert.match(iss, /procedure CopyAdjacentReleaseEvidenceIfPresent\(StageRoot: String; FileName: String\);/);
  assert.ok(iss.includes("CopyAdjacentReleaseEvidenceIfPresent(StageRoot, 'release-certificate.json');"));
  assert.ok(iss.includes("CopyAdjacentReleaseEvidenceIfPresent(StageRoot, 'release-certificate.sigstore.json');"));
  assert.match(
    iss,
    /procedure StageAdjacentReleaseEvidence[\s\S]*?FileExists\(TransactionMarkerPath\(StageRoot\)\)[\s\S]*?RemoveDirectoryTree\([\s\S]*?embedded release evidence[\s\S]*?CopyAdjacentReleaseEvidenceIfPresent\(StageRoot, 'release-certificate\.json'\)[\s\S]*?CopyAdjacentReleaseEvidenceIfPresent\(StageRoot, 'release-certificate\.sigstore\.json'\)/,
  );
  assert.match(
    iss,
    /procedure PrepareStagedGoatCitadelPayload[\s\S]*?ValidateGoatCitadelPayload\(StageRoot, False\);[\s\S]*?StageAdjacentReleaseEvidence\(StageRoot\);/,
  );
  assert.doesNotMatch(iss, /release-evidence\\\*/);
  assert.doesNotMatch(iss, /release-evidence\\(?:release-assets|proof-bundle)/);
  assert.doesNotMatch(iss, /recursesubdirs/);
  assert.match(iss, /standalone[\s\S]*installer remains usable but truthfully reports proof unverified/);
});

test(
  "compiled Windows installers have matching file and product version metadata",
  { skip: process.platform === "win32" ? false : "Inno Setup compilation requires Windows." },
  (t) => {
    const iscc = resolveIsccForTest();
    if (!iscc) {
      t.skip("Inno Setup compiler is not installed on this Windows host.");
      return;
    }
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-inno-compile-"));
    try {
      const bundlePath = path.join(tempRoot, "bundle.zip");
      const issPath = path.join(tempRoot, "installer.iss");
      fs.writeFileSync(bundlePath, "compile-only bundle fixture\n", "utf8");
      for (const [target, architecture, version, numeric] of [
        ["windows-x64", "x64compatible", "1.0.0", "1.0.0.0"],
        ["windows-arm64", "arm64", "0.1.0-preview.12345678901234.0", "0.1.0.0"],
      ]) {
        fs.writeFileSync(
          issPath,
          renderIss({ target, architecture, version, bundleZipPath: bundlePath, outDir: tempRoot }),
          "utf8",
        );
        const compiled = spawnSync(iscc, [issPath], { cwd: tempRoot, encoding: "utf8", windowsHide: true });
        assert.ifError(compiled.error);
        assert.equal(compiled.status, 0, `${compiled.stdout}\n${compiled.stderr}`);
        const installer = path.join(tempRoot, `GoatCitadel-Setup-${target}.exe`);
        assert.deepEqual(
          readInstallerVersion(installer),
          { file: numeric, product: version, binaryFile: numeric, binaryProduct: numeric },
          target,
        );
      }
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

function readInstallerVersion(installer) {
  // Read the PE resource without running Setup. Inno pads both version strings with spaces.
  const script = `
$ErrorActionPreference = 'Stop'
$v = [Diagnostics.FileVersionInfo]::GetVersionInfo($env:TEST_INSTALLER_PATH)
[pscustomobject]@{
  file = $v.FileVersion.TrimEnd()
  product = $v.ProductVersion.TrimEnd()
  binaryFile = $v.FileMajorPart, $v.FileMinorPart, $v.FileBuildPart, $v.FilePrivatePart -join '.'
  binaryProduct = $v.ProductMajorPart, $v.ProductMinorPart, $v.ProductBuildPart, $v.ProductPrivatePart -join '.'
} | ConvertTo-Json -Compress
`;
  const powershell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, TEST_INSTALLER_PATH: installer },
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function resolveIsccForTest() {
  const candidates = [
    "ISCC.exe",
    path.join(process.env.LOCALAPPDATA || "", "Programs", "Inno Setup 6", "ISCC.exe"),
    "C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe",
    "C:\\Program Files\\Inno Setup 6\\ISCC.exe",
  ];
  return candidates.find((candidate) => {
    const result = spawnSync(candidate, ["/?"], { stdio: "ignore", windowsHide: true });
    return !result.error;
  });
}

test("installer never passes paths to PowerShell as trailing -Command arguments", () => {
  const iss = renderSample();

  // powershell.exe -Command re-joins trailing arguments with spaces, so a path such as
  // C:\Users\John Smith\AppData\Local\GoatCitadel was truncated at the first space and an
  // AddBackslash'd path ending in \ turned the closing quote into an escaped quote.
  assert.doesNotMatch(iss, /param\(\$payloadRoot\)/);
  assert.doesNotMatch(iss, /param\(\$path\)/);
  assert.doesNotMatch(iss, /-Command[^\n]*"\s*'\s*\+\s*AddQuotes\(/);

  // Paths reach PowerShell as single-quoted literals produced by one shared helper.
  const helper = iss.match(/function PowerShellLiteral\(Value: String\): String;[\s\S]*?\nend;/)?.[0] ?? "";
  assert.ok(helper.length > 0, "PowerShellLiteral helper must exist");
  assert.match(helper, /StringChangeEx\(Escaped, '''', '''''', True\)/);

  assert.match(iss, /\$payloadRoot = ' \+ PowerShellLiteral\(PayloadRoot\)/);
  assert.match(iss, /Remove-Item -LiteralPath ' \+ PowerShellLiteral\(DirectoryPath\)/);
  assert.match(iss, /-Command "' \+\s*ProfileEnvironment \+ '& ' \+ StopCommand \+ ' stop --json"/);
  assert.match(iss, /ProfileEnvironment :=[\s\S]*?PowerShellLiteral\(ExpandConstant\('\{app\}\\runtime-root'\)\)/);
  assert.match(iss, /PowerShellLiteral\('\\\\\?\\' \+ AppPayloadPath\)/);

  // {app} must never be spliced into a single-quoted PowerShell string by ExpandConstant
  // (an apostrophe in the profile name, e.g. O'Brien, would break out of the literal).
  assert.doesNotMatch(iss, /''\{app\}/);
  assert.doesNotMatch(iss, /''\\\?\\{app\}/);
});

function renderedPowerShellLiteral(value) {
  const helper = renderSample().match(/function PowerShellLiteral\(Value: String\): String;[\s\S]*?\nend;/)?.[0];
  assert.ok(helper?.includes("Escaped := Value;"));
  assert.ok(helper?.includes("Result := '''' + Escaped + '''';"));
  const decodePascalLiteral = (literal) => {
    if (literal.startsWith("'")) return literal.slice(1, -1).replaceAll("''", "'");
    assert.match(literal, /^(?:#\d+)+$/u);
    return String.fromCharCode(...Array.from(literal.matchAll(/#(\d+)/gu), (match) => Number(match[1])));
  };
  const replacements = helper.match(/^\s*StringChangeEx\(Escaped, .+\);$/gmu) ?? [];
  assert.ok(replacements.length > 0);
  for (const line of replacements) {
    const change = /StringChangeEx\(Escaped, ([^,]+), ([^,]+), True\);$/u.exec(line);
    assert.ok(change, "Expected a literal-to-literal Pascal replacement");
    value = value.replaceAll(decodePascalLiteral(change[1]), () => decodePascalLiteral(change[2]));
  }
  return "'" + value + "'";
}

function quotePathFixtures() {
  return [
    { label: "spaces and trailing separator", quote: "" },
    { label: "ASCII apostrophe", quote: "'" },
    { label: "U+2018", quote: "\u2018" },
    { label: "U+2019", quote: "\u2019" },
    { label: "U+201A", quote: "\u201a" },
    { label: "U+201B", quote: "\u201b" },
    { label: "mixed adjacent quotes", quote: "'\u2019" },
  ].map(({ label, quote }) => ({ label, value: "C:\\Review Folder\\O" + quote + "Brien\\GoatCitadel\\" }));
}

test("installer doubles PowerShell single-quote delimiters in rendered path literals", () => {
  const cases = quotePathFixtures();
  assert.deepEqual(
    cases.map(({ label, value }) => [label, renderedPowerShellLiteral(value)]),
    cases.map(({ label, value }) => [label, "'" + value.replace(/['\u2018-\u201b]/gu, "$&$&") + "'"]),
  );
});

test(
  "Windows PowerShell parser preserves paths escaped by the rendered helper",
  {
    skip: process.platform !== "win32" && "Windows PowerShell 5.1 required",
  },
  () => {
    const cases = quotePathFixtures().map(({ label, value }) => ({
      label,
      value,
      input: "$fixturePath = " + renderedPowerShellLiteral(value),
    }));
    // The child evaluates only this fixed parser harness. Generated assignments stay inert.
    const parser = String.raw`
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSEdition -ne 'Desktop' -or $PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) {
  throw 'Windows PowerShell 5.1 required.'
}
$fixtureBytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
$fixtures = ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString($fixtureBytes))
$results = foreach ($fixture in $fixtures) {
  $tokens = $null
  $errors = $null
  $tree = [System.Management.Automation.Language.Parser]::ParseInput($fixture.input, [ref]$tokens, [ref]$errors)
  $strings = @($tree.FindAll({
    param($node)
    $node -is [System.Management.Automation.Language.StringConstantExpressionAst]
  }, $true))
  [pscustomobject]@{
    label = $fixture.label
    exact = ($errors.Count -eq 0 -and $tree.EndBlock.Statements.Count -eq 1 -and
      $tree.EndBlock.Statements[0] -is [System.Management.Automation.Language.AssignmentStatementAst] -and
      $strings.Count -eq 1 -and [string]::Equals($strings[0].Value, $fixture.value, [StringComparison]::Ordinal))
  }
}
ConvertTo-Json -InputObject @($results) -Compress
`;
    const powershell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const result = spawnSync(
      powershell,
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(parser, "utf16le").toString("base64")],
      {
        input: Buffer.from(JSON.stringify(cases), "utf8").toString("base64"),
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      JSON.parse(result.stdout),
      cases.map(({ label }) => ({ label, exact: true })),
    );
  },
);

test("the optional runtimes say what they are and that setup downloads them (U-FR-011)", () => {
  const iss = renderSample();
  assert.match(
    iss,
    /Name: "chromium"; Description: "Chromium runtime for browser errands \(downloaded during setup; needs internet\)"; Types: full/u,
  );
  assert.match(
    iss,
    /Name: "voice"; Description: "Local voice runtime for transcribing voice messages \(downloaded during setup; needs internet; you can add it later in Settings\)"; Types: /u,
  );
});

test("a silent install skips wizard progress pages and optional runtimes", () => {
  const iss = renderSample();
  assert.match(
    iss,
    /if not WizardSilent\(\) then\s+begin\s+EnsurePayloadProgressPage\(\);[\s\S]*?PayloadProgressPage\.Show\(\)/u,
  );
  assert.match(iss, /if not WizardSilent\(\) then\s+begin\s+ArchiveProgressPage := CreateOutputMarqueeProgressPage/u);
  assert.match(iss, /\(not WizardSilent\(\)\) and IsComponentSelected\('chromium'\)/u);
  assert.match(iss, /\(not WizardSilent\(\)\) and IsComponentSelected\('voice'\)/u);
});

test("the default type installs Chromium and the voice runtime; either can be unticked under Custom", () => {
  const iss = renderSample();
  assert.match(iss, /\[Types\]\r?\nName: "full"; Description: "Full installation"\r?\n/u);
  assert.doesNotMatch(iss, /Name: "everything"/u);
  assert.match(iss, /Name: "core"; Description: "Core runtime"; Types: full custom; Flags: fixed/u);
  assert.match(iss, /Name: "chromium"; [^\n]*; Types: full custom\r?\n/u);
  assert.match(iss, /Name: "voice"; [^\n]*; Types: full custom\r?\n/u);
});

test("setup installs the default voice model into the install folder without replacing one already chosen", () => {
  assert.match(renderSample(), /voice-runtime-cli\.js" install --model base\.en --keep-selection --home "\{app\}"'/u);
});

test("installer retains the running setup only after the payload commits", () => {
  const iss = renderSample();
  const helper = iss.match(/procedure RetainInstalledGoatCitadelSetup\(\);[\s\S]*?\nend;/u)?.[0] ?? "";
  const postInstall =
    iss.split("if CurStep = ssPostInstall then")[1]?.split("procedure CurUninstallStepChanged")[0] ?? "";
  assert.match(iss, /Source: "\{#MyRetentionHelper\}".*DestName: "windows-retain-installer.mjs"; Flags: dontcopy/u);
  assert.match(helper, /AddQuotes\(ExpandConstant\('\{srcexe\}'\)\)/u);
  assert.match(helper, /BackedUpAppPayload[\s\S]*?--has-previous/u);
  assert.match(
    postInstall,
    /InstallCommitted := True;[\s\S]*?RetainInstalledGoatCitadelSetup\(\);[\s\S]*?CleanupCommittedInstallTransaction\(\);/u,
  );
});
