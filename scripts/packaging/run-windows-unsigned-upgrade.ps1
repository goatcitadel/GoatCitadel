[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidateSet("windows-x64", "windows-arm64")][string]$Target,
  [Parameter(Mandatory)][ValidateSet("preview-0.9.17", "preview-0.9.18", "f11-retained")][string]$Preview,
  [Parameter(Mandatory)][ValidateSet("sqlite", "bundled-postgres")][string]$StorageBackend,
  [Parameter(Mandatory)][ValidatePattern("^[0-9a-f]{40}$")][string]$CandidateCommit,
  [Parameter(Mandatory)][string]$CandidateVersion
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$architecture = [Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
if ($env:GITHUB_ACTIONS -ne "true" -or $env:RUNNER_ENVIRONMENT -ne "github-hosted" -or
    $env:GITHUB_REPOSITORY -cne "goatcitadel/GoatCitadel" -or $env:GITHUB_SHA -cne $CandidateCommit -or
    $Target -cne "windows-$architecture") {
  throw "Upgrade proof requires the pinned candidate on its disposable native Windows GitHub runner."
}

$previews = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'windows-upgrade-baselines.json') -Raw | ConvertFrom-Json -AsHashtable
$source = $previews[$Preview]
$asset = "GoatCitadel-Setup-$Target.exe"
$candidateDirectory = Join-Path $env:RUNNER_TEMP "windows-upgrade-candidate"
$installer = Join-Path $candidateDirectory $asset
$manifestPath = Join-Path $candidateDirectory "release-manifest.json"
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
$checksum = (Get-Content -LiteralPath (Join-Path $candidateDirectory "$asset.sha256") -Raw).Trim()
$candidateHash = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant()
if ($checksum -cne "$candidateHash *$asset" -or $manifest.sourceCommit -cne $CandidateCommit -or
    $manifest.sourceModified -ne $false -or $manifest.target -cne $Target -or
    $manifest.version -cne $CandidateVersion -or
    (Get-AuthenticodeSignature -LiteralPath $installer).Status -ne "NotSigned") {
  throw "The downloaded installer and manifest do not match the pinned unsigned candidate."
}

$scratch = Join-Path $env:RUNNER_TEMP "windows-upgrade-proof"
New-Item -ItemType Directory -Path $scratch | Out-Null
$baseline = Join-Path $scratch "$Preview-$Target.exe"
if ($Preview -ceq 'f11-retained') {
  $baselineHash = (Get-Content -LiteralPath (Join-Path $candidateDirectory 'rollback-predecessor.sha256') -Raw).Trim()
  $source = @{ SourceCommit = $CandidateCommit; Installers = @{ $Target = $baselineHash } }
  Copy-Item -LiteralPath (Join-Path $candidateDirectory 'rollback-predecessor.exe') -Destination $baseline
}
else {
  $baselineUri = "https://github.com/goatcitadel/GoatCitadel/releases/download/$Preview/$asset"
  Invoke-WebRequest -Uri $baselineUri -OutFile $baseline -TimeoutSec 240
}
if ((Get-FileHash -LiteralPath $baseline -Algorithm SHA256).Hash.ToLowerInvariant() -cne $source.Installers[$Target]) {
  throw "The downloaded preview installer does not match its published SHA-256."
}

$postgresBin = $null
if ($StorageBackend -ceq "bundled-postgres") {
  # PostgreSQL drops the Administrators group on Windows. Give the runner account
  # direct access to this job's disposable profile and tool directories.
  $runnerIdentity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
  try { $runnerSid = $runnerIdentity.User.Value }
  finally { $runnerIdentity.Dispose() }
  & icacls.exe $scratch /grant "*${runnerSid}:(OI)(CI)M" | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "Could not set the PostgreSQL fixture permissions." }

  # EDB ships these Windows tools as x64. Record the tool architecture separately from the app and runner.
  $archiveName = "postgresql-16.16-2-windows-x64-binaries.zip"
  $archive = Join-Path $scratch $archiveName
  Invoke-WebRequest -Uri "https://get.enterprisedb.com/postgresql/$archiveName" -OutFile $archive -TimeoutSec 240
  if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -cne
      "add1de261b150e6923266abee293f05050795e73f5356158aee4221a2170c073") {
    throw "The PostgreSQL 16.16 Windows tools did not match the pinned EDB checksum."
  }
  Expand-Archive -LiteralPath $archive -DestinationPath $scratch
  $postgresBin = Join-Path $scratch "pgsql/bin"
  $version = & (Join-Path $postgresBin "postgres.exe") --version
  if ($LASTEXITCODE -ne 0 -or $version -cnotmatch '^postgres \(PostgreSQL\) 16\.16\b') {
    throw "The pinned PostgreSQL 16.16 tools did not execute on this Windows runner."
  }
}

$smoke = @{
  InstallerPath = $installer
  ExpectedReleaseManifestPath = $manifestPath
  Target = $Target
  TrustMode = "unsigned"
  ScratchRoot = $scratch
  BetaInstallerPath = $baseline
  BetaInstallerSha256 = $source.Installers[$Target]
  UnsignedUpgradeProof = @{
    Preview = $Preview
    SourceCommit = $source.SourceCommit
    StorageBackend = $StorageBackend
    PostgresBin = $postgresBin
    RunnerArchitecture = $architecture
    Rollback = ($Preview -ceq "f11-retained")
  }
}
& (Join-Path $PSScriptRoot "smoke-windows-installer.ps1") @smoke
