# Unsigned Windows installers

**These installers have no publisher signature.** A matching checksum detects changed bytes. It cannot identify the publisher or protect you if the source of both files is compromised. If you require a verified publisher, wait for signed Stable. Keep Windows security protections enabled.

## Install or update

1. Start at [GoatCitadel releases](https://github.com/goatcitadel/GoatCitadel/releases). Choose the intended immutable `windows-unsigned-X.Y.Z` prerelease. If it is absent, there is no manual release for that version. Older previews may show no update in the app.
2. Copy the release tag and follow its commit link on GitHub to copy the full 40-character commit SHA. The version is the part after `windows-unsigned-`. Check **Settings → System → About → System type** in Windows. Use the same architecture as your existing installation.
3. From **Assets** on that same release, download `windows-unsigned.json`, one installer (`GoatCitadel-Setup-windows-x64.exe` or `GoatCitadel-Setup-windows-arm64.exe`) and its matching `.exe.sha256` file into an empty folder. Open PowerShell there. Enter the tag and commit you copied from GitHub and the architecture you selected when prompted. This check reads the files without running the installer.

   ```powershell
   & {
     $ErrorActionPreference = 'Stop'
     $tag = (Read-Host 'Release tag').Trim()
     $commit = (Read-Host 'Full commit SHA').Trim().ToLowerInvariant()
     $arch = (Read-Host 'Architecture (x64 or arm64)').Trim().ToLowerInvariant()
     if ($tag -cnotmatch '^windows-unsigned-\d+\.\d+\.\d+$' -or $commit -cnotmatch '^[a-f0-9]{40}$' -or $arch -notin 'x64','arm64') {
       throw 'Check the release tag, commit and architecture.'
     }
     $manifest = Get-Content -LiteralPath '.\windows-unsigned.json' -Raw | ConvertFrom-Json
     if ($manifest.tag -cne $tag -or $manifest.version -cne $tag.Substring('windows-unsigned-'.Length) -or $manifest.commit -cne $commit) {
       throw 'Release or source mismatch. Do not run this installer.'
     }
     $entry = $manifest.installers."windows-$arch"
     $name = "GoatCitadel-Setup-windows-$arch.exe"
     if ($entry.fileName -cne $name) { throw 'Installer mismatch. Do not run this installer.' }
     $line = (Get-Content -LiteralPath "$name.sha256" -Raw).Trim()
     $actual = (Get-FileHash -LiteralPath $name -Algorithm SHA256).Hash.ToLowerInvariant()
     if ($line -cne "$actual *$name" -or $entry.sha256 -cne $actual) { throw 'Checksum mismatch. Do not run this installer.' }
     Write-Output "Verified $name for $tag at $commit. SHA256 $actual"
   }
   ```

4. Stop on any error or mismatch. Proceed only if the printed filename, tag and commit match your selection. The check compares the installer digest with both the sidecar and the `sha256` under `installers.windows-x64` or `installers.windows-arm64`. Keep an independent backup and finish active tasks. Run only the checked installer manually over the same installation. If Setup cannot verify its backup, stop and preserve the existing profile. Check free space and permissions before retrying.
5. Reopen the app. Check the installed version, workspace files, conversations and settings before resuming work. On shared computers require authentication even for local connections. For silent installations check Chromium separately. Connect ChatGPT (Codex) before approving Browser Errands.

The intended direct upgrade scope for 1.0 is Windows x64 and ARM64 from 0.9.17 and 0.9.18 with SQLite or the bundled PostgreSQL cluster. Check the release evidence before relying on that scope. Older beta migrations and simulated rollback tests do not certify other installers. Keep your original installation and backup if your version is outside this scope.

SQLite backups cover the database, transcripts and audit logs. PostgreSQL backups include the database dump. Both include JSON settings under `config/`. Save `runtime-root/.env` and other files separately and securely. Be prepared to reconnect accounts. Automatic PostgreSQL rollback is unavailable. After a SQLite rollback, upgrade again to the version that created the recovery backup before restoring it offline.

For subsequent versions use **Settings → App updates → Check for updates**. A newer unsigned build can appear as an informational link. Repeat these manual steps. This route never auto-installs unsigned updates or changes your Stable or Preview channel.
