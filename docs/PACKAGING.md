# GoatCitadel Packaging

GoatCitadel now has a packaged runtime contract for installer work.

## Supported v1 bundle targets

- `windows-x64`
- `windows-arm64`
- `macos-arm64` (experimental, ad-hoc DMG smoke)
- `linux-x64` (experimental tarball with POSIX browser launcher)

The [Windows stable release](windows-stable-release.md) includes x64 and ARM64. `experimental-packaging.yml` builds macOS and Linux workflow artifacts on request.

Deferred targets:

- `darwin-x64`
- `linux-arm64`

## Bundle layout

Each release bundle installs to a mutable GoatCitadel home with this split:

- `app/`
  Immutable packaged payload:
  - deployed gateway runtime
  - built Mission Control assets
  - native Mission Control desktop host (WinUI 3 / Windows App SDK on Windows)
  - embedded Node runtime
  - packaged launcher helpers
  - runtime templates
  - the plugins that ship with GoatCitadel (`templates/plugins`), which the packaged Gateway reads in place and never writes (installing or updating a release replaces them). They are never seeded into `runtime-root/plugins`, and a folder placed there is never read as built in: when the release's app folder can't be verified (it must hold `release-manifest.json` and the running Gateway's own files), no built-in plugins are listed at all, the Plugins list says "Built-in plugins can't be read on this install.", and the server log says so. Inspecting one copies it into a content-addressed snapshot under `data/plugins`, as with any plugin source. A new release's plugins arrive with its `app/`
  - `release-manifest.json`
- `config/`, `skills/`, `workspaces/`, `data/`
  Mutable runtime state created or seeded on first `goatcitadel launch`
- `bin/`
  User-facing launchers

This keeps the shipped payload separate from operator data so upgrades can replace `app/` without clobbering local state.

## Entry point

The Windows installer shortcut launches the native WinUI 3 / Windows App SDK Mission Control desktop host by default. The host starts the same packaged gateway and Mission Control web assets through the launcher, keeps the local runtime warm while the app is open, restricts WebView2 navigation to loopback GoatCitadel URLs, and exposes tray actions for browser fallback, logs, status, restart, and stop.

Browser and CLI fallback remain supported with:

```text
goatcitadel launch
```

`launch` is the installer-safe entrypoint. It:

1. ensures runtime directories exist
2. seeds config and workspace templates when needed
3. starts the local stack when it is not already healthy
4. waits for gateway and Mission Control health
5. opens onboarding when setup is incomplete
6. opens the dashboard route when setup is complete

Machine-readable runtime control is available with:

```text
goatcitadel launch --no-open --json --wait
goatcitadel status --json
goatcitadel stop --json
```

`goat up` is installer-safe. Deep diagnostics, verification lanes, and source-oriented operator commands remain source-checkout workflows unless a tagged release explicitly documents them as packaged commands.

## Windows packaging

Windows packages use the new C# WinUI 3 / Windows App SDK host as the release-bearing desktop app. The host pins the stable `Microsoft.WindowsAppSDK` NuGet line; do not move the release lane to preview or experimental SDK packages. Stage A keeps the existing Inno Setup installer while replacing the bundled desktop executable with the WinUI host:

- `GoatCitadel-Setup-windows-x64.exe`
- `GoatCitadel-Setup-windows-arm64.exe`

The generated installer installs into `%LOCALAPPDATA%\GoatCitadel`, creates Start Menu shortcuts, supports an optional desktop shortcut, registers the `goatcitadel://` protocol for the unpackaged lane, and exposes selectable Chromium and voice runtime components (the default installation includes the Chromium runtime and the voice runtime; both are downloaded during an interactive setup and need internet, a silent install skips both downloads whatever type is selected, setup installs the voice runtime under the install folder's `tools\voice`, where the packaged app reads it, and a setup that refreshes it keeps the voice model already chosen). The release manifest identifies the Windows desktop component as `mission-control-windows-host` with `kind: "winui3-windows-app-sdk"`.

Stage B is the package-identity lane. It builds a sparse MSIX external-location identity package with `pnpm package:windows-msix`, embeds the signed identity package into `app/identity/`, and has the Inno installer register it with `Add-AppxPackage -ExternalLocation` when present. Public Windows releases must sign the identity package and smoke package registration, protocol manifest registration, uninstall cleanup, and signed artifact verification before publication. The public `WINDOWS_MSIX_PUBLISHER` repository variable, or local `GOATCITADEL_WINDOWS_MSIX_PUBLISHER`, must match the signing certificate subject because the WinUI host embeds the same package identity in its executable manifest. Local unsigned manifest-only proof is available with `pnpm package:windows-msix --allow-unsigned`, but unsigned MSIX packages are not bundled into installer payloads.

### Runtime watchdog

The WinUI host restarts a runtime that stops responding. It already polls `goatcitadel status --json` every 10 seconds; once the runtime has been ready in this session, a run of failed checks (3 by default) triggers a restart. A Gateway that crashed (its process gone, record left behind) is relaunched with `goatcitadel launch`, which starts a new one over the dead record; `goatcitadel stop` would refuse that record. A Gateway that hung (its process still running) is first stopped with `goatcitadel stop`, which refuses any process the launcher cannot prove it owns, and then launched. Restarts back off (5 s, 30 s, then 2 min). After 3 restarts within 10 minutes, or a startup failure the launcher marks as not retryable, the host stops trying, shows a Windows notification, and keeps the explanation on its recovery screen until you start the runtime again.

The watchdog never undoes a deliberate stop. Stopping from the desktop app or the tray pauses it, and a runtime stopped elsewhere (for example `goatcitadel stop` in a terminal, which removes the launcher's process record) is not treated as a crash. A crash leaves that record behind and is.

- Limits can be tuned without a rebuild in `%LOCALAPPDATA%\GoatCitadel\runtime\desktop\watchdog.json` (`enabled`, `failedChecksBeforeRestart`, `backoffSeconds`, `maxRestartsPerWindow`, `windowMinutes`). Values are clamped (2–10 checks, 5 s–10 min per backoff step with at most 5 steps, 1–5 restarts, a 1–60 minute window); an unreadable or wrong-typed value falls back to its default, and only a literal `"enabled": false` turns the watchdog off.
- Each restart and give-up is appended to `%LOCALAPPDATA%\GoatCitadel\runtime\logs\desktop-watchdog.jsonl` (newest 200 entries, no credentials or URLs). System › Repairs lists the ones from the last 7 days under "Restarted by the desktop app".
- The watchdog runs only while the desktop app is open. It does not supervise a runtime started from a terminal without the app, and Docker installs rely on the container restart policy instead.

### Start with Windows

**Settings › General › Start GoatCitadel when I sign in to Windows** is off by default and shows only in the installed Windows app. When it is on, Windows starts the app in the tray at sign-in, without opening a window, and the app starts its local runtime as usual. If the tray icon isn't available, the window opens instead.

- It is a `GoatCitadel` entry under this account's `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`. It needs no administrator and does not start before you sign in.
- If you turn GoatCitadel off under **Startup apps** in Windows Settings, GoatCitadel says so and leaves that choice to you.
- If the runtime doesn't start, or the window can't load, a Windows notification says so, because no window is open to show it. Without Windows notifications, the tray icon shows it.
- Uninstalling removes the entry.

### Talk shortcut

While the desktop app is running, including hidden in the tray, **Ctrl+Alt+T** starts hands-free Talk from any program, and pressing it again stops it. The tray menu's **Start or Stop Talk** does the same. The window comes forward before Talk starts, which also takes you out of a full-screen game. Switching to another program before Talk is on cancels it. Once Talk is on, switching does not stop it; hiding the app to the tray does.

- The shortcut presses Chat's own Talk button, so Talk starts only where that button would work. If it can't start, Chat says why.
- Pressed while the app is starting, it waits up to a minute for Chat, then starts in the conversation on screen. Pressing again, or moving to another window, cancels it.
- Change the keys or turn the shortcut off in `%LOCALAPPDATA%\GoatCitadel\runtime\desktop\talk-shortcut.json`, then restart the app: `{ "keys": "Ctrl+Shift+Space" }` or `{ "enabled": false }`. Keys need Ctrl or Alt, optionally Shift, and one letter, digit, Space or F1–F24 except F12. Anything else falls back to Ctrl+Alt+T, and the app says so. On keyboards with an AltGr key, Windows treats AltGr as Ctrl+Alt, so choose keys you don't use to type a character.
- If another program already uses the keys, the app says so and the tray item still works.
- There is no `goatcitadel://` link that starts Talk, because any website could open one and turn the microphone on.
- It needs the Cockpit layout. It does not start Talk in the Classic layout.

## macOS packaging

macOS arm64 packaging is experimental:

- `GoatCitadel-1.0.0-macos-arm64.dmg`

The DMG embeds the immutable packaged runtime inside the Tauri app at `Contents/Resources/goatcitadel`. The desktop host sets `GOATCITADEL_APP_DIR` to that immutable payload and keeps mutable runtime state under `~/Library/Application Support/GoatCitadel`, including `runtime-root`, logs, pid files, config, data, and artifacts.

The experimental Mac lane uses ad-hoc signing (`signingIdentity: "-"`) for Apple Silicon testing. Gatekeeper may require manual approval because the DMG lacks notarization.

Do not cite macOS packages as public-trust proof until the workflow has actually emitted a signed/notarized, stapled, checksummed, and smoke-tested DMG for the exact release SHA.

When a reviewer does not have macOS access, attach a Mac operator evidence bundle instead of asking that reviewer to reproduce locally. The collector is read-only: it does not launch the app, remove quarantine, approve requests, or mutate runtime state.

```text
pnpm macos:desktop:evidence -- --app "/Applications/GoatCitadel Mission Control.app" --dmg "/path/to/GoatCitadel-<version>-macos-arm64.dmg"
```

The command writes `artifacts/macos-desktop-evidence/<timestamp>/macos-desktop-evidence.md` plus redacted raw command output and log tails. Reviewers should check the exact app path, signing/Gatekeeper state, gateway/UI health, packaged `desktopEventStream` status, tokenless SSE behavior when `authMode` is `none`, `/api/v1/auth/sse-token` warning counts, and packaged approval modal visual proof before treating Mac desktop approval behavior as verified.

The later LaunchAgent stage should introduce a foreground `goatcitadel service run` supervisor before any `~/Library/LaunchAgents/com.goatcitadel.gateway.plist` install path is wired. Do not point `launchctl` at the one-shot `launch` command.

## Linux packaging

Linux package scripts are experimental:

- `pnpm package:bundle --target linux-x64 --skip-desktop`

The Linux x64 bundle includes a POSIX `bin/goatcitadel` launcher that opens the packaged web runtime. The manual workflow archives the bundle, checks its SHA-256 digest, extracts it and validates the launcher and experimental manifest.

## Build commands

```text
pnpm package:windows-host --target windows-x64
pnpm package:windows-msix --allow-unsigned
pnpm package:bundle --target windows-x64
pnpm package:windows --target windows-x64
pnpm package:desktop --target windows-x64  # Tauri rollback lane only
pnpm package:bundle --target macos-arm64 --skip-desktop
pnpm package:macos --target macos-arm64
pnpm package:bundle --target linux-x64 --skip-desktop
pnpm verify:desktop
```

`package:bundle` verifies the embedded Node archive against either `--node-sha256 <sha256>` or the upstream Node `SHASUMS256.txt` entry before copying `node.exe` or `node` into the bundle.

## Unsigned distribution checklist

Unsigned or ad-hoc-signed convenience builds are acceptable for internal or early friend testing, but the release copy must be explicit:

- name artifacts with `unsigned`, target, and commit or tag, for example `GoatCitadel-Setup-windows-x64-unsigned-v1.0.0.exe`
- publish a matching `.sha256` file and a plain checksum verification command
- include known-warning copy that Windows SmartScreen or browser download warnings may appear because the installer is not Authenticode-signed
- include known-warning copy that macOS Gatekeeper may require Privacy & Security override when using ad-hoc-signed, non-notarized DMGs
- attach install smoke output, uninstall smoke output, Mission Control screenshots, provider/channel fixture results, Docker smoke where applicable, and the standalone white-paper link
- keep "works unsigned with warning" separate from any "signed/trusted installer" language

Local unsigned rebuild and verification path:

```text
pnpm package:windows-host --target windows-x64
pnpm package:windows-msix --allow-unsigned
pnpm package:bundle --target windows-x64
pnpm package:windows --target windows-x64
Get-FileHash .\artifacts\installers\windows\GoatCitadel-Setup-windows-x64.exe -Algorithm SHA256
pnpm verify:install
pnpm verify:desktop
pnpm verify:fast
```

## Release workflow

The GitHub Actions installer workflow builds Windows x64 and arm64 installers. The Windows desktop executable is built before the bundle with `pnpm package:windows-host`, checked with `pnpm windows:test` plus `pnpm verify:desktop`, signed, and copied into `app/desktop/`. While the Tauri host remains rollback code, `verify:desktop` still carries Tauri `cargo check` / `cargo test` alongside Windows App SDK proof. Public release publication requires signing before the final Windows installer is uploaded.

The protected signer uses Microsoft Artifact Signing to timestamp the desktop executable, sparse identity MSIX and final installer. Each must pass `signtool verify /pa /all /tw`, publisher and profile checks. Manual unsigned installers are restricted to test artifacts in this workflow. See the [stable release controls](windows-stable-release.md).

Before public release upload, the workflow verifies that both Windows matrix targets produced installers/checksums and runs [the shared Windows installer lifecycle smoke](../scripts/packaging/smoke-windows-installer.ps1) in `signed` mode for each generated installer. Signed mode requires coherent installer, installed desktop, and installed-identity signatures; exact protocol/package identity binding; byte equality with the detached release manifest; clean target/architecture/commit truth; and an independent installed-payload hash validation. The manual unsigned path runs the same isolated desktop launch, runtime readiness, protocol registration, install/uninstall, immutable-payload cleanup, and diagnostic checks in `unsigned` mode, which permits an omitted or unsigned package identity without weakening the signed lane. The smoke refuses pre-existing GoatCitadel registrations and clears ambient launcher/endpoint overrides before startup so it cannot attach to or stop an operator runtime.

Tagged releases assemble a proof bundle alongside the raw installers. The proof bundle includes:

- the packaged installers
- `.sha256` checksum files
- keyless cosign signatures and certificate sidecars
- a CycloneDX SBOM
- reproducibility and platform docs
- generated handoff and provenance metadata

The signed release job also writes `release-certificate.json`, which binds the release artifacts and required verification-lane status to the exact commit. The certificate records direct lane workflow evidence separately from umbrella release-proof evidence; a green umbrella proof may cover only missing or unavailable direct runs for umbrella-covered lanes, while direct-only lanes such as `docs:check` and `security:trivy` must be green in their own workflows. A signed public installer release should not be treated as public-trust ready unless that certificate is green with no accepted failures. Source/dev/onboarding 1.0 readiness is validated through the repo verification lanes; public Windows EXE trust additionally requires signing and the certificate. The unsigned `v1.0.0` convenience installers are outside that certificate path and must be labeled accordingly.
