# Unsigned Windows installers

**These installers have no publisher signature.** A matching checksum detects changed bytes. It cannot identify the publisher or protect you if the source of both files is compromised. If you require a verified publisher, wait for signed Stable. Keep Windows security protections enabled.

## Install or update

1. Start at [GoatCitadel releases](https://github.com/goatcitadel/GoatCitadel/releases). Choose the intended immutable `windows-unsigned-X.Y.Z` prerelease. If it is absent, there is no manual release for that version. Older previews may show no update in the app.
2. Check **Settings → System → About → System type** in Windows. Download the matching `GoatCitadel-Setup-windows-x64.exe` or `GoatCitadel-Setup-windows-arm64.exe` and its matching `.exe.sha256` file into an empty folder. Use the same architecture as the current installation.
3. Open PowerShell in that folder and run the following check. It verifies one installer without running it.

```powershell
$setup = @(Get-ChildItem -File -Filter 'GoatCitadel-Setup-windows-*.exe')
if ($setup.Count -ne 1 -or $setup[0].Name -cnotmatch '^GoatCitadel-Setup-windows-(x64|arm64)\.exe$') { throw 'Choose one Windows installer.' }
$line = (Get-Content -LiteralPath ($setup[0].FullName + '.sha256') -Raw -ErrorAction Stop).Trim()
$actual = (Get-FileHash -LiteralPath $setup[0].FullName -Algorithm SHA256).Hash.ToLowerInvariant()
if ($line -cne "$actual *$($setup[0].Name)") { throw 'Checksum mismatch. Do not run this installer.' }
Write-Output "Checksum matches $actual"
```

4. Compare that digest with the matching entry in `windows-unsigned.json`. Stop if the source, version, architecture or digest differs. Keep an independent backup and finish active tasks. Run the checked installer manually over the same installation. If Setup cannot verify its backup, stop and preserve the existing profile. Check free space and permissions before retrying.
5. Reopen the app. Check the installed version, workspace files, conversations and settings before resuming work. On shared computers require authentication even for local connections. For silent installations check Chromium separately. Connect ChatGPT (Codex) before approving Browser Errands.

The intended direct upgrade scope for 1.0 is Windows x64 and ARM64 from 0.9.17 and 0.9.18 with SQLite or the bundled PostgreSQL cluster. Check the release evidence before relying on that scope. Older beta migrations and simulated rollback tests do not certify other installers. Keep your original installation and backup if your version is outside this scope. SQLite backups cover the database, transcripts, audit logs and JSON configuration. PostgreSQL backups cover the database dump and configuration. Keep other files separately and be prepared to reconnect accounts. Automatic PostgreSQL rollback is unavailable.

For subsequent versions use **Settings → App updates → Check for updates**. A newer unsigned build can appear as an informational link. Repeat these manual steps. This route never auto-installs unsigned updates or changes your Stable or Preview channel.
