function Invoke-UnsignedWindowsRollbackProof {
  param(
    [Parameter(Mandatory)][string]$InstallDir,
    [Parameter(Mandatory)][string]$StorageBackend,
    [Parameter(Mandatory)][string]$ExpectedInstallerSha256
  )
  $node = Join-Path $InstallDir 'app/runtime/node/node.exe'
  $launcher = Join-Path $InstallDir 'app/bin/goatcitadel.mjs'
  $pending = Join-Path $InstallDir 'runtime/updates/rollback-pending.json'
  $oldHost = $env:GOATCITADEL_DESKTOP_HOST
  $env:GOATCITADEL_DESKTOP_HOST = '1'
  try {
    $optionsText = & $node $launcher desktop-rollback list
    if ($LASTEXITCODE -ne 0) { throw "The installed rollback inventory could not be read." }
    $options = @(($optionsText -join [Environment]::NewLine) | ConvertFrom-Json)
    if ($StorageBackend -ceq 'bundled-postgres') {
      if ($options.Count -ne 1 -or $options[0].state -cne 'blocked' -or $options[0].reason -notmatch 'PostgreSQL') {
        throw "PostgreSQL rollback was not refused by the installed host inventory."
      }
      if (Test-Path -LiteralPath $pending) { throw "Refusal created a rollback transaction." }
      return @{ status = 'postgres-restore-refused'; installerChanged = $false }
    }
    if ($options.Count -ne 1 -or $options[0].state -cne 'ready') { throw "Expected one verified local rollback option." }
    $request = $options[0].request
    if ($request.installerSha256 -cne $ExpectedInstallerSha256) { throw "Rollback inventory selected different installer bytes." }

    $preparedText = & $node $launcher desktop-rollback prepare $request.targetBuild $request.installerSha256 $request.backupName
    if ($LASTEXITCODE -ne 0) { throw "Rollback preflight refused the reviewed SQLite backup." }
    $prepared = ($preparedText -join [Environment]::NewLine) | ConvertFrom-Json
    if (Test-Path -LiteralPath $pending) { throw "Preparation blocked startup before Setup handoff." }
    $stoppedText = & $node $launcher stop --json
    if ($LASTEXITCODE -ne 0) { throw "Could not stop the disposable runtime." }
    $stopped = ($stoppedText -join [Environment]::NewLine) | ConvertFrom-Json
    $refused = @($stopped.notStopped | Where-Object { $_.reason -cne 'metadata_stale' -or $_.endpointResponded })
    if ($refused.Count -gt 0) { throw "A disposable runtime endpoint did not stop." }

    $common = @('/VERYSILENT','/SUPPRESSMSGBOXES','/SP-','/NORESTART','/NOCLOSEAPPLICATIONS','/NORESTARTAPPLICATIONS',('/DIR="' + $InstallDir + '"'))
    & $node $launcher desktop-rollback arm $prepared.handoff | Out-Host
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $pending -PathType Leaf)) { throw "Rollback handoff omitted its startup interlock." }
    $ordinary = Start-Process -FilePath $prepared.installer -ArgumentList $common -WindowStyle Hidden -Wait -PassThru
    if ($ordinary.ExitCode -eq 0) { throw "The older retained installer accepted a regular downgrade." }
    $setupLog = Join-Path $InstallDir 'runtime/updates/rollback-proof-setup.log'
    $setup = Start-Process -FilePath $prepared.installer -ArgumentList ($common + '/ROLLBACK' + ('/LOG="' + $setupLog + '"')) -WindowStyle Hidden -Wait -PassThru
    if ($setup.ExitCode -ne 0) {
      Write-RedactedContent -Path $setupLog -Tail 80
      throw "Reviewed rollback Setup exited $($setup.ExitCode)."
    }
    if (-not (Test-Path -LiteralPath $pending -PathType Leaf)) { throw "Rollback Setup removed the interlock before restoration." }
    & $node $launcher desktop-rollback restore | Out-Host
    if ($LASTEXITCODE -ne 0 -or (Test-Path -LiteralPath $pending)) { throw "The offline rollback restore did not settle." }

    $manifest = Get-Content -LiteralPath (Join-Path $InstallDir 'app/release-manifest.json') -Raw | ConvertFrom-Json
    $receipt = Get-Content -LiteralPath (Join-Path $InstallDir 'runtime/updates/last-rollback-result.json') -Raw | ConvertFrom-Json
    if ("$($manifest.version)-$($manifest.sourceCommit)" -cne $request.targetBuild -or
        $receipt.status -cne 'restored' -or $receipt.targetBuild -cne $request.targetBuild) {
      throw "The rollback receipt or restored install did not match the reviewed build."
    }
    & $node $launcher launch --wait --no-open --json | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "The restored Windows release did not become healthy." }
    return @{ status = 'restored'; targetBuild = $request.targetBuild; installerSha256 = $request.installerSha256 }
  }
  finally {
    $env:GOATCITADEL_DESKTOP_HOST = $oldHost
  }
}

function Get-UnsignedUpgradePostgresClusterId {
  param([string]$PostgresBin, [string]$RuntimeRoot)

  $cluster = Join-Path $RuntimeRoot "data/postgres"
  $output = & (Join-Path $PostgresBin "pg_controldata.exe") $cluster
  $identity = $output | Select-String -Pattern '^Database system identifier:\s+(\d+)$' | Select-Object -First 1
  if ($LASTEXITCODE -ne 0 -or -not $identity) {
    throw "The installed profile did not use the disposable PostgreSQL cluster."
  }
  $identity.Matches[0].Groups[1].Value
}

function Stop-UnsignedUpgradePostgresCluster {
  param([string]$PostgresBin, [string]$RuntimeRoot)

  $cluster = Join-Path $RuntimeRoot "data/postgres"
  $pidFile = Join-Path $cluster "postmaster.pid"
  if (Test-Path -LiteralPath $pidFile -PathType Leaf) {
    & (Join-Path $PostgresBin "pg_ctl.exe") -D $cluster stop -m fast -w -t 45 | Out-Null
    if ($LASTEXITCODE -ne 0 -and (Test-Path -LiteralPath $pidFile -PathType Leaf)) {
      throw "The disposable upgrade cluster did not stop."
    }
  }
}

function Assert-UnsignedUpgradeBackupRefusal {
  param(
    [string]$Installer,
    [string[]]$SetupArgs,
    [string]$AppHome,
    [string]$Scratch,
    [ValidateSet("backup-create-failure", "backup-verify-failure")][string]$Fault,
    [hashtable]$EnvironmentOverrides,
    [string]$ExpectedReason
  )

  $manifestPath = Join-Path $AppHome "release-manifest.json"
  $manifestHash = (Get-FileHash -LiteralPath $manifestPath -Algorithm SHA256).Hash
  $launcherPath = Join-Path $AppHome "bin/goatcitadel.mjs"
  $launcherHash = (Get-FileHash -LiteralPath $launcherPath -Algorithm SHA256).Hash
  $logPath = Join-Path $Scratch "$Fault.log"
  $previous = @{}
  $EnvironmentOverrides["GOATCITADEL_PRE_UPGRADE_BACKUP"] = "off"
  try {
    foreach ($key in $EnvironmentOverrides.Keys) {
      $previous[$key] = [Environment]::GetEnvironmentVariable($key, "Process")
      [Environment]::SetEnvironmentVariable($key, $EnvironmentOverrides[$key], "Process")
    }
    $arguments = $SetupArgs + @('/LOG="' + $logPath + '"')
    $attempt = Start-Process -FilePath $Installer -ArgumentList $arguments -Wait -PassThru -WindowStyle Hidden
  }
  finally {
    foreach ($key in $previous.Keys) {
      [Environment]::SetEnvironmentVariable($key, $previous[$key], "Process")
    }
  }

  $failureLog = Get-Content -LiteralPath $logPath -Raw
  if ($attempt.ExitCode -eq 0 -or $failureLog -notmatch 'could not verify an upgrade backup' -or
      $failureLog -notmatch $ExpectedReason) {
    Write-RedactedContent $logPath 30
    throw "Setup did not report the expected $Fault refusal."
  }
  if ((Get-FileHash -LiteralPath $manifestPath -Algorithm SHA256).Hash -cne $manifestHash -or
      (Get-FileHash -LiteralPath $launcherPath -Algorithm SHA256).Hash -cne $launcherHash) {
    throw "The $Fault attempt changed the outgoing installed payload."
  }
  [ordered]@{ exitCode = $attempt.ExitCode; preservedOutgoingPayload = $true }
}

function Set-UnsignedUpgradeSqliteBackupFault {
  param([string]$Node, [string]$DatabasePath, [ValidateSet("add", "remove")][string]$Action)

  if (-not (Test-Path -LiteralPath $DatabasePath -PathType Leaf)) {
    throw "The disposable SQLite upgrade fixture database is missing."
  }
  $script = @'
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
try {
  if (process.argv[2] === "add") {
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec("BEGIN; CREATE TABLE upgrade_proof_parent (id INTEGER PRIMARY KEY); "
      + "CREATE TABLE upgrade_proof_child (id INTEGER REFERENCES upgrade_proof_parent(id)); "
      + "INSERT INTO upgrade_proof_child VALUES (1); COMMIT;");
  } else {
    db.exec("BEGIN; DROP TABLE upgrade_proof_child; DROP TABLE upgrade_proof_parent; COMMIT;");
  }
} finally { db.close(); }
'@
  & $Node -e $script $DatabasePath $Action
  if ($LASTEXITCODE -ne 0) { throw "Could not $Action the SQLite upgrade proof fault." }
}

function Test-UnsignedUpgradeBackupBeforeLaunch {
  param(
    [string]$Node, [string]$Launcher, [string]$RuntimeRoot, [string]$BackupRoot,
    [object]$Candidate, [string]$StorageBackend, [string]$PostgresBin, [string]$RetrySessionId
  )

  $recordFile = Join-Path $RuntimeRoot "data/pre-upgrade-backups.json"
  $record = Get-Content -LiteralPath $recordFile -Raw | ConvertFrom-Json
  $candidateBuild = "$($Candidate.version)-$($Candidate.sourceCommit)"
  $entry = @($record.backups | Where-Object build -CEQ $candidateBuild)
  if ($entry.Count -ne 1 -or $entry[0].name -cnotmatch '^pre-upgrade-[a-z0-9._-]+$') {
    throw "Setup did not record a verified backup for this build before its first launch."
  }
  $archive = Join-Path $BackupRoot ($entry[0].name + ".backup")
  $verifyArgs = @('admin', 'backup', 'verify', '--file', $archive)
  if ($StorageBackend -ceq 'bundled-postgres') { $verifyArgs += '--upgrade-profile' }
  $output = & $Node $Launcher @verifyArgs
  if ($LASTEXITCODE -ne 0) { throw "The candidate's offline backup verification command failed." }
  $verification = $output | Out-String | ConvertFrom-Json
  if ($verification.verified -ne $true -or $verification.contractVerified -ne $true -or
      $verification.backupId -cne $entry[0].name) {
    throw "The recorded pre-upgrade archive did not verify. Issues: $($verification.issues.code -join ', ')."
  }
  $member = if ($StorageBackend -ceq "sqlite") { "data/index.db" } else { "database/postgres.dump" }
  $database = Join-Path $archive ("payload/" + $member)
  if ($verification.manifest.contractCoverage.minimumSet.databasePaths -cnotcontains $member) {
    throw "The verified backup does not cover the selected database backend."
  }
  if ($StorageBackend -ceq "sqlite") {
    $script = @'
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1], { readOnly: true });
try {
  if (!db.prepare("SELECT 1 FROM chat_messages WHERE session_id = ? LIMIT 1").get(process.argv[2])) {
    process.exitCode = 1;
  }
} finally { db.close(); }
'@
    & $Node -e $script $database $RetrySessionId
    if ($LASTEXITCODE -ne 0) { throw "The SQLite backup missed data written after the setup refusals." }
  } else {
    $rows = & (Join-Path $PostgresBin "pg_restore.exe") --exit-on-error --file=- --data-only --table=chat_messages $database |
      Select-String -SimpleMatch -Pattern $RetrySessionId
    if ($LASTEXITCODE -ne 0 -or -not $rows) {
      throw "The PostgreSQL backup missed data written after the setup refusals."
    }
  }
  [ordered]@{
    verified = $true
    contractVerified = $true
    hadRetryData = $true
    manifestSha256 = (Get-FileHash -LiteralPath (Join-Path $archive "manifest.json") -Algorithm SHA256).Hash.ToLowerInvariant()
  }
}
