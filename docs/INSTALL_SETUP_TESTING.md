# GoatCitadel Install, Setup, and Testing

Last updated: 2026-12-21
Target release: `1.0.0`

Related guides:

- [Communication Channel Setup Guide](./COMMUNICATION_CHANNEL_SETUP_GUIDE.md)
- [Extensions SDK Contract](./PLUGIN_SDK_CONTRACT.md)

## Install Paths

GoatCitadel supports three valid install paths:

1. Packaged Windows installer: best for most Windows users and standard 1.0 deployments when using release `.exe` assets.
2. Source bootstrap/manual install: best for contributors, raw GitHub validation, and users running `install.ps1` / `install.sh` from the repo.
3. Docker/Compose: best for a safer single-host or shared-host runtime boundary.

Default local install home is under your user home directory:

- base dir: `~/.GoatCitadel`
- app dir: `~/.GoatCitadel/app`
- launcher dir: `~/.GoatCitadel/bin`

The packaged Windows `.exe` installer also installs the native WinUI 3 / Windows App SDK Mission Control desktop host. Start Menu and desktop shortcuts open the desktop host by default; the host starts the same gateway and web Mission Control runtime behind the scenes, hosts Mission Control Next in WebView2, and keeps the runtime warm while the app is open. The PowerShell source bootstrap below installs command launchers for a repo checkout; it does not create packaged desktop shortcuts.

On the first managed launch of a fresh Windows installation, the launcher saves the loopback ports it will use. It uses free alternatives when the default Gateway or Mission Control port is occupied. Existing profiles keep their port settings, and the launcher verifies that each managed endpoint belongs to its own runtime.

Packaged Windows desktop smoke should cover the native host, not only the browser fallback:

- the Start Menu shortcut opens one WinUI window and loads Mission Control after gateway/UI readiness
- closing the window hides it to tray; tray Open, Open in Browser, Runtime Status, Restart Runtime, Stop Runtime, Open Logs, Open Install Folder, and Quit work
- `goatcitadel://open?route=/ops/activity` focuses the app and routes the WebView
- malformed protocol URLs and external URLs are ignored with an operator-visible diagnostic
- approval or operator-attention events remain visible in the shell; do not claim Windows notification click proof until an actual notification click routes into the app for the exact build
- signed package-identity proof must additionally verify package registration, app identity, protocol manifest registration, notification click routing, signed artifacts, and uninstall cleanup

The shared installer smoke verifies successful WebView navigation and the onboarding page title using `runtime/logs/desktop-startup.json`, written by the native host. Evidence must match the launched process and its start time; a window title alone is insufficient. This avoids depending on DevTools environment flags, which [elevated WebView2 hosts intentionally ignore](https://github.com/MicrosoftEdge/WebView2Feedback/issues/5640#issuecomment-4923662109). Startup failures print this bounded snapshot and redacted runtime log tails before cleanup. The snapshot excludes URL credentials, query strings, fragments, and exception messages.

The installer-safe launcher surface is the packaged runtime surface: `help`, `status`, `launch`, `up`, and `stop`. On a packaged install, `update` and `uninstall` refuse and point to the installer: run a newer installer to update, and uninstall from Windows Settings > Apps > Installed apps. Source-tree commands that shell out to workspace tooling, such as deep verification lanes, require a raw clone with `pnpm install` unless a release note explicitly says that command has been packaged.

When GoatCitadel installs or repairs local tooling for you, it should describe:

- what it is installing
- why that component is needed

Current first-party repair/install flows cover local workspace dependencies, Playwright Chromium, and the managed voice runtime.

You can override the install root:

- PowerShell source bootstrap: `-InstallDir <path>`
- shell source bootstrap: `--install-dir <path>`
- CLI install/update path: `goatcitadel install --install-dir <path>` or `goatcitadel update --install-dir <path>`
- environment fallback: `GOATCITADEL_HOME=<path>`

## Prerequisites

Required:

- Git
- Node.js 22+
- Corepack

Optional:

- .NET 10 SDK for Windows App SDK host development or `pnpm verify:desktop`
- Playwright Chromium if you plan to use browser automation or refresh screenshots from a raw source clone
- Docker Engine with Compose if you want the containerized deployment path

Quick checks:

```bash
git --version
node --version
corepack --version
```

## Path A: Source Bootstrap

### Windows

The commands below run the source bootstrap script. They clone or update GoatCitadel and add command launchers; they are not the packaged Windows `.exe` installer path.

Safer download-and-run flow:

```powershell
iwr https://raw.githubusercontent.com/goatcitadel/GoatCitadel/main/install.ps1 -OutFile install.ps1
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

For release installs, prefer a tagged installer URL and review the downloaded script before execution. Avoid pipe-to-shell / `iex` install commands from mutable branches.

Custom install root:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -InstallDir "$HOME\\.GoatCitadel"
```

Skip the managed local voice runtime:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -SkipVoice
```

Shell guidance:

- On Windows, prefer PowerShell for install, doctor, update, and launcher commands.
- Bash commands in this repo are intended for macOS, Linux, or Windows setups with WSL/Git Bash configured correctly.
- If `bash` opens into a Linux home directory or cannot see your repo path, stay on the PowerShell path instead of mixing shells.
- GoatCitadel should only ask Windows users to install or repair tooling through PowerShell unless the user is explicitly running under WSL or a working bash-compatible shell.

### macOS / Linux

Safer download-and-run flow:

```bash
curl -fsSL https://raw.githubusercontent.com/goatcitadel/GoatCitadel/main/install.sh -o install.sh
bash install.sh
```

For release installs, prefer a tagged installer URL and review the downloaded script before execution. Avoid pipe-to-shell install commands from mutable branches.

Custom install root:

```bash
bash install.sh --install-dir "$HOME/.GoatCitadel"
```

Choose a different starter voice model:

```bash
bash install.sh --voice-model small.en
```

If dependency install fails because package manifests and `pnpm-lock.yaml` disagree, stop and review the diff. For intentional local recovery only, set `GOATCITADEL_INSTALL_ALLOW_LOCKFILE_REFRESH=1` before rerunning the installer.

### Verify the installed launcher

```bash
goatcitadel help
goatcitadel status --json
goatcitadel launch --no-open --json --wait
goatcitadel up
goatcitadel stop --json
goatcitadel uninstall --force
```

Short alias:

```bash
goat help
goat up
goat uninstall --force
```

PowerShell note:

- use `goatcitadel` or `goat`
- onboarding uses the live gateway API, so start with `goat up`
- packaged Windows installer shortcuts open the desktop app by default, but source bootstrap launchers use `goatcitadel launch` to open Mission Control in the browser
- run `pnpm verify:install`, `pnpm verify:desktop`, or `goatcitadel doctor --deep` from a source checkout unless the installed release explicitly advertises those as packaged commands
- GoatCitadel does not install `gc` because PowerShell already uses it as the built-in alias for `Get-Content`
- if `goatcitadel` is not found immediately after install, open a new PowerShell window
- immediate fallback: `& "$HOME\\.GoatCitadel\\bin\\goatcitadel.cmd" onboard`

### Update an existing install

```bash
goatcitadel update
```

### Remove an install completely

Interactive:

```bash
goatcitadel uninstall
```

Non-interactive:

```bash
goatcitadel uninstall --force
```

Short alias:

```bash
goat uninstall --force
```

Notes:

- for a source bootstrap install, uninstall removes the configured GoatCitadel base directory, including `app`, `bin`, tools, and local runtime data
- it also removes the launcher PATH registration added by the source bootstrap
- open a new shell after uninstall so PATH changes take effect

### Uninstall a packaged Windows install

Uninstall from Windows Settings > Apps > Installed apps. `goatcitadel uninstall` refuses on a packaged install because it would delete your data.

The packaged uninstaller removes:

- the app and launcher (`app`, `bin`) and the Start menu shortcut
- the `goatcitadel:` link handler, notification registrations, Chrome connector registration and the app's package identity

It keeps, under the install folder (by default `%LOCALAPPDATA%\GoatCitadel`):

- `runtime-root`: your conversations, settings, workspaces, skills and database
- `runtime`: logs, downloaded updates and launcher settings
- `profile-recovery`: profile backups made by reset and restore
- `tools\voice`, if you installed the voice tools

Saved sign-ins stay in Windows Credential Manager. An interactive uninstall shows where `runtime-root` was kept. Delete these folders yourself if you no longer need them; reinstalling into the same folder picks your data back up.

### Upgrade backups and restore on a packaged install

The Windows Unsigned Upgrades workflow builds unsigned x64 and ARM64 installers from the same pinned source commit. It upgrades disposable SQLite and bundled PostgreSQL profiles from both `preview-0.9.10-r2` and `preview-0.9.11`. Each result records the installer digests, the two backup refusals, the verified backup before first launch, and whether the new app can read the preserved data. The PostgreSQL cases use pinned x64 server tools and record that architecture separately from the runner and desktop app.

Windows setup stops the installed runtime and creates and verifies a backup before replacing the app. The Gateway checks for a verified backup before applying any database migrations on the new build. The backup is named `pre-upgrade-<version>-<commit>-<time>-<id>` and lands in your backup folder (`GOATCITADEL_BACKUP_DIR`, or `.GoatCitadel\backups` in your user folder). Each install keeps its own upgrade backup history.

If setup reports a backup error, the existing app remains installed. Check the setup log, resolve the backup error, and retry. The gate has no override. Once a newer version has applied database migrations, the older version may require restoring that upgrade's backup before it can open the data again (see below).

To put a backup back, stop GoatCitadel first, then run:

```powershell
goatcitadel admin backup restore --file "<name>.backup" --confirm
```

Restore refuses while GoatCitadel is running, including while it starts up or shuts down, and while another restore is running. While a restore runs, GoatCitadel refuses to start; start it again once the restore finishes. This works the same way on Windows, macOS and Linux.

Restore and GoatCitadel each keep a small marker file in the `.goatcitadel-restore-lock` folder of your data folder (`runtime-root` on a packaged install) while they run, and refresh it every 30 seconds. A marker is ignored and removed once its process has exited, for example when GoatCitadel was force-stopped. A marker from this computer counts as held for as long as its process runs, even while a long database check holds up its refresh. A marker written on another computer or in another container counts as held until it goes five minutes without a refresh; after that it is ignored but left in place, so it counts again as soon as that copy of GoatCitadel refreshes it. The markers are a safety net, not a substitute for stopping GoatCitadel: an older GoatCitadel build writes no marker, so stop every copy of GoatCitadel that uses this data folder before you restore, including an older build or one running in another container. If a refusal names a marker file and you are sure neither a restore nor GoatCitadel is running, delete that file and try again; the refusal also says when waiting five minutes is enough.

Once the restored database is in place, a restore also resets the record of which build last started, so the next start of a packaged build backs up the restored data before it migrates anything, even when the same build was running before the restore. It keeps this install's own records rather than copies in the backup. If the list of upgrade backups (`pre-upgrade-backups.json`, next to the database) is damaged, the restore stops without changing anything; delete that file and restore again, and the upgrade backups it listed stay in your backup folder.

If a restore fails before it copies anything, nothing has changed: GoatCitadel starts as before, and the upgrade backups stay as they were.

If a restore is cut off, for example when the computer loses power, or fails after it began copying, GoatCitadel refuses to start until you deal with it, because the restore may have replaced your data only partly. That includes a restore that copied settings or transcripts from the backup but stopped before it replaced the database. The restore's error says the same. The refusal names the backup the restore was using. Either run that restore again to finish it, or run this to keep the data as it is now:

```bash
goatcitadel admin backup restore --clear-pending --confirm
```

If the restore had already replaced the database, the next start of a packaged build backs it up before it changes anything. If it had not, clearing leaves the upgrade backups as they were, so a start that failed partway through an upgrade still reuses the backup taken before that upgrade. Clearing refuses a database the restore was copying when it was cut off, unless that copy is complete (the restore records each copy's SHA-256 before it starts); run that restore again to finish it. Restoring a different backup that does not include that database does not settle it either, and GoatCitadel stays stopped until the restore that was copying it finishes. If you can no longer run that restore, check your data, then delete `unfinished-restore.json` in the `.goatcitadel-restore-lock` folder of your data folder yourself.

If the restore's record itself is damaged, it cannot say which databases the restore replaced, so neither clearing nor running a restore again removes it. Run the restore again if you still want it, check your data, then delete `unfinished-restore.json` in the `.goatcitadel-restore-lock` folder of your data folder yourself.

If the refusal also names a `.goatcitadel-sqlite-restore` folder in your data folder, the restore was cut off while it swapped the database, and the refusal says what to do with the folder. If it holds the database files from before the restore, move them back to the same places in your data folder, replacing any there, then delete the folder, and run the restore again or clear it. If the restored database was already in place, or the folder holds no files, delete the folder. Restore and `--clear-pending` both refuse while that folder is there.

A Postgres backup is restored with `pg_restore` instead.

## Path B: Manual / Dev Install

Windows contributors can run these repo commands from PowerShell. Use bash only if your shell is already WSL-backed or your Git Bash path translation is working for the repo checkout.

```bash
git clone https://github.com/goatcitadel/GoatCitadel.git
cd GoatCitadel
corepack enable
corepack prepare pnpm@10.31.0 --activate
pnpm install --frozen-lockfile
pnpm config:sync
```

`pnpm config:sync` materializes local `config/*.json` files from the tracked `config/*.example.json` templates and rebuilds `config/goatcitadel.json` if needed.

Current builds omit the retired 3D Office assets. To reproduce an older build, see the [Office archive](./ARCHIVED_PIXEL_OFFICE_UI.md#3d-office) for the Git revision and [source manifest](./office-source-manifest.json) for asset hashes.

### Manual path commands

Use repo scripts directly from a clone:

```bash
pnpm verify:install
pnpm dev
pnpm doctor:deep
pnpm onboarding:tui
```

Notes:

- `pnpm verify:install` boots an isolated temporary gateway + Mission Control stack on open ports, so it works even if another GoatCitadel session is already running.
- `pnpm doctor:deep` is the repo-script form of doctor and avoids pnpm's built-in `doctor` command collision.
- `pnpm doctor:deep` is most useful after you already have GoatCitadel running.

Do not assume the `goatcitadel` launcher exists in a raw clone unless you installed it separately.

## Path C: Docker / Compose

This is the recommended first-party path when you want a stronger runtime boundary than a raw host install, especially for shared-host or remote-access setups.

Important posture notes:

- Docker is an extra isolation layer, not a claim of complete hostile-code sandboxing.
- Keep GoatCitadel auth enabled for any non-loopback deployment.
- The primary compose path uses Postgres by default.

Primary stack:

```powershell
pnpm secrets:docker | Tee-Object -FilePath .env
docker compose up --build
```

The source and packaged launcher can generate the same `.env` content:

```powershell
goatcitadel secrets generate --docker-env | Tee-Object -FilePath .env
docker compose up --build
```

Default endpoints:

- Mission Control: `http://localhost:4173`
- Gateway health: `http://127.0.0.1:8787/health`

The compose file publishes ports on `127.0.0.1` by default. Set `GOATCITADEL_DOCKER_BIND_IP` only when you intentionally want another host/interface to reach the stack.

Set these to generated, non-placeholder values before the stack starts:

- `GOATCITADEL_AUTH_TOKEN`
- `GOATCITADEL_POSTGRES_PASSWORD`
- `GOATCITADEL_ALLOWED_ORIGINS`

The compose file already enables:

- token auth by default
- dedicated Postgres service healthchecks
- non-root container runtime
- dropped Linux capabilities and `no-new-privileges`
- named volumes for mutable runtime config, data, and workspace state
- owner-only env-backed provider-secret persistence at `/app/data/.env` when an operator explicitly selects env storage

`docker compose down -v` deletes those named volumes, including runtime config, provider secrets saved to env storage, and application data. Use it only when you intentionally want to erase the Compose deployment state.

### Hostname and browser allowlists

Mission Control is served from a built Vite preview image. If you want to use a non-local hostname, set these at build time and rebuild:

```bash
node scripts/generate-docker-secrets.mjs --docker-env > .env
GOATCITADEL_VITE_ALLOWED_HOSTS=your-host.example \
VITE_GATEWAY_ALLOWED_HOSTS=your-host.example \
docker compose up --build
```

For Tailnet-style hosts, the shipped frontend defaults already allow `.ts.net`.

### Bundled Postgres backends (Docker is not required)

With `assistant.database.postgres.mode` set to `bundled` (the default), GoatCitadel picks a
backend in this order:

1. **Native local PostgreSQL — the default.** `assistant.database.bundledPostgres.binDir`
   defaults to `auto`, which discovers a PostgreSQL server install on `PATH` and then in the
   standard locations (`C:\Program Files\PostgreSQL\<major>`, `/usr/lib/postgresql/<major>`,
   `/usr/pgsql-<major>`, Homebrew's `postgresql@<major>`, Postgres.app), preferring the highest
   major version. Only installs providing **both** `initdb` and `pg_ctl` qualify, so client-only
   packages are ignored.
2. **Docker fallback.** Used when no local install is found. Requires a running Docker daemon.

Auto-discovery only adopts a data directory that has not been initialized yet. If
`data/postgres` already holds a cluster, GoatCitadel leaves it to the backend that created it —
a cluster written by the Docker image (`postgres:16-alpine`, a Linux cluster) cannot be started
by a native host binary, so existing installs keep working unchanged after upgrading.

To pin a specific install, set `binDir` to the directory containing `initdb` and `pg_ctl`. A
pinned `binDir` fails closed: if that install cannot start, startup stops rather than silently
falling back to Docker. Set `binDir` to an empty string to disable the native backend entirely.

New native clusters are initialized with `scram-sha-256` against the generated superuser
password in `data/secrets/postgres-bundled-password`, and listen on `127.0.0.1` only.

If neither backend is available, startup fails with a non-retryable error (exit code 78) listing
every option, and `pnpm dev` stops instead of retrying — no backend can appear without operator
action.

### SQLite fallback

SQLite remains supported, but it is now a fallback rather than the default recommendation.

To switch the container stack to SQLite, remove the `postgres` service and set:

```env
GOATCITADEL_DATABASE_DRIVER=sqlite
GOATCITADEL_BUNDLED_POSTGRES_ENABLED=false
```

Keep the GoatCitadel `data/` volume mounted so `data/index.db` persists across restarts.

## Configure Providers and Auth

Tracked repo config now ships as templates:

- tracked: `config/*.example.json`
- local runtime copies: `config/*.json`

Fresh installs and raw clones materialize the local runtime copies during setup via `goatcitadel install`, `goatcitadel update`, or `pnpm config:sync`.

Create a local env file for repo-based development or to simplify provider setup:

```bash
cp .env.example .env
```

Windows:

```powershell
Copy-Item .env.example .env -Force
```

At minimum, set one model provider key if you plan to use cloud models:

```env
OPENAI_API_KEY=your_key_here
GLM_API_KEY=your_key_here
MOONSHOT_API_KEY=your_key_here
```

Truth-in-testing notes:

- if secure-store persistence is disabled or unavailable, onboarding and provider bootstrap flows may persist provider secrets into the local `.env` file
- Code Mode v1 is for trusted, operator-governed code only; it is not a hostile-code sandbox claim
- host isolation is best-effort by platform and fails closed only when Code Mode is configured to require it

## Managed Local Voice Runtime

- GoatCitadel installs a managed local whisper.cpp runtime by default unless you pass `--skip-voice`.
- The default starter model is `base.en`.
- Models are downloaded on demand into `~/.GoatCitadel/tools/voice/` and are not committed to the repo.
- Ongoing model management:

```bash
goatcitadel voice status
goatcitadel voice models
goatcitadel voice install --model base.en
goatcitadel voice select small.en
```

Advanced manual overrides still exist for custom whisper setups:

```env
GOATCITADEL_WHISPER_CPP_BIN=
GOATCITADEL_WHISPER_CPP_MODEL_PATH=
GOATCITADEL_WHISPER_CPP_ARGS=
GOATCITADEL_FFMPEG_BIN=
```

### Recommended remote / shared-host posture

If you expose GoatCitadel beyond loopback, set these explicitly:

```env
GATEWAY_HOST=0.0.0.0
GATEWAY_PORT=8787
GOATCITADEL_AUTH_MODE=token
GOATCITADEL_AUTH_TOKEN=<value from goatcitadel secrets generate --docker-env>
GOATCITADEL_WARN_UNAUTH_NON_LOOPBACK=true
GOATCITADEL_ALLOWED_ORIGINS=http://localhost:5173,http://127.0.0.1:5173
GOATCITADEL_VITE_ALLOWED_HOSTS=localhost,127.0.0.1
VITE_GATEWAY_ALLOWED_HOSTS=localhost,127.0.0.1
```

Important:

- non-loopback with weak/no auth is blocked by default
- `GOATCITADEL_ALLOW_UNAUTH_NETWORK=1` is break-glass only
- `GOATCITADEL_ALLOW_REMOTE_APPROVAL_CREATE=1` is break-glass only
- `GOATCITADEL_WARN_UNAUTH_NON_LOOPBACK=false` only suppresses warnings; it does not make the deployment safer
- for the Docker preview image, custom Mission Control host allowlists must be present at image build time, not just container runtime

## Start GoatCitadel

Installed launcher path:

```bash
goatcitadel up
```

Manual repo path:

```bash
pnpm dev
```

`pnpm dev` starts the gateway plus `@goatcitadel/mission-control-next` by default.

Split terminals if needed:

```bash
pnpm dev:gateway
pnpm dev:ui
```

Use `pnpm dev:ui:legacy` when you intentionally want the older `@goatcitadel/mission-control` shell.

Default local endpoints:

- Mission Control: `http://localhost:5173`
- Gateway health: `http://127.0.0.1:8787/health`

Expected health response:

```json
{"status":"ok"}
```

## First-Run Checklist

On a model-less installation, Mission Control presents guided setup before the first Chat. Provider/API-key or OAuth input uses the dedicated Gateway owner, live verification runs before completion, and the operator confirms the future-Chat provider, model, and optional effort through a Change Plan.

1. Run doctor.
2. Complete the guided provider/model/effort Change Plan.
3. Create the first Chat and verify its inherited provider, model, and effort.
4. Confirm Chat, Projects, Library, Ops, and Settings load cleanly.
5. Test approvals with one intentionally risky action.
6. If you plan to use Discord or Slack, configure those after local validation is clean.

Managed source evolution is separate and opt-in. A native picker must register one verified, clean GoatCitadel source installation before staging is available. Live apply is initially Windows-only, requires a separate **Apply and restart** approval, and uses the packaged native helper for revalidation, restart, smoke check, and compensation. Packaged installs never accept generated patches; they stay on the verified signed-installer path. See [docs/EVOLUTION_CONTROL_PLANE.md](./EVOLUTION_CONTROL_PLANE.md).

## Validation Gates

Run these before public testing or wider sharing:

```bash
pnpm verify:fast
pnpm coverage:collect
pnpm coverage:gate:production
pnpm --filter @goatcitadel/storage test:postgres
pnpm verify:chat-evolution
```

On Windows, `verify:fast` leaves out the native remote-worker build, ASan and AppContainer proofs (listed in `scripts/script-test-partition.mjs`). They cost about an hour of test time and their native bodies skip on Linux CI. Run them on Windows when you change remote-worker or Windows packaging code:

```bash
pnpm verify:remote-worker:windows
```

While iterating locally, `pnpm verify:fast --changed` runs the always-on checks plus only the package suites affected since the merge base with `origin/main` (pass `--changed=<ref>` for another base). Root configuration, lockfile and `scripts/` changes still select the whole lane, except `scripts/packaging/`, `scripts/remote-worker/` and `scripts/install-smoke/`, which run only the always-on checks (repo hygiene covers their tests). A scoped run is recorded as a partial selection and is not a full fast-lane proof.

Storage shards share one build made at the start of the test stage. On hosts with fast disks, `GOATCITADEL_VERIFY_FAST_TRACKS=1` overlaps the Gateway and storage test tracks, and `GOATCITADEL_VERIFY_STORAGE_SHARD_CONCURRENCY=2` runs two storage shards at a time. Both are off by default because on a hard-disk host the overlapping suites contend for disk and time out. Storage shards always run one at a time when `GOATCITADEL_TEST_POSTGRES_URL` is set.

For a quicker local smoke subset while iterating, use:

```bash
pnpm verify:repo:hygiene
pnpm verify:storage:migration-parity
pnpm --filter @goatcitadel/extensions-sdk build
pnpm typecheck
pnpm test
pnpm smoke
pnpm build
pnpm coverage:collect
pnpm coverage:gate
```

### External Tester Matrix

Use this matrix when handing the repo to external manual testers:

| Flow | Required setup | Expected proof |
| --- | --- | --- |
| Desktop host | Windows installer or `pnpm desktop:dev` from source | native window loads Mission Control, close-to-tray keeps runtime warm, Open in Browser and logs actions work |
| macOS desktop evidence | installed/running experimental Mac app plus `pnpm macos:desktop:evidence` from a source checkout | redacted evidence bundle with signing/Gatekeeper state, gateway/UI health, packaged status JSON, SSE stream readiness, and runtime log tails |
| Installer bootstrap | Installed launcher smoke (`goatcitadel status --json`, `goatcitadel launch --no-open --json --wait`, `goatcitadel stop --json`) or source `pnpm verify:install` | packaged launcher starts/stops the local runtime; source lane proves isolated gateway/UI bootstrap and provider bootstrap behavior |
| Onboarding + shell routes | `goatcitadel up`, then complete onboarding | Chat, Projects, Library, Ops, and Settings load without auth/origin errors |
| Chat command flow | any started stack, one session | `/help` or another local command path returns a stable thread/update result without requiring cloud provider access |
| Approval lifecycle | one intentionally risky action or synthetic approval | pending approval appears, resolves cleanly, replay remains inspectable |
| Code Mode v1 | `GOATCITADEL_FEATURE_CODE_MODE_V1_ENABLED=true` | run is approval-gated, sandbox metadata is visible, stdout/stderr artifacts stay bounded, candidate-save path only runs after approval |
| Candidate lifecycle | Code Mode run with `saveCandidateOnSuccess=true` | candidate detail loads, promote/revoke paths update lifecycle state without widening callable surface implicitly |

Tester reminders:

- call out when a flow required a local env secret, a break-glass flag, or an advisory unsandboxed Code Mode run
- do not describe Code Mode as safe for hostile or arbitrary third-party code
- attach the verification artifact path when reporting failures so gateway/UI logs can be traced quickly

For the current `1.0` promise, visible scope, and release gates, use [docs/1_0_CONTRACT.md](./1_0_CONTRACT.md) as the product-level source of truth.

## TUI And Operator Commands

Installed path:

```bash
goatcitadel tui
goatcitadel tools catalog
goatcitadel admin backups list
```

Manual path:

```bash
pnpm tui
pnpm tools -- catalog
pnpm admin -- backups list
```

Backup and restore operators should also know these commands:

```bash
goatcitadel admin backup create --name manual-pre-upgrade
goatcitadel admin backup verify --file <backup-file>
goatcitadel admin backup restore --file <backup-file> --confirm
```

Restore is an offline-only operation: stop any GoatCitadel gateway process serving the same runtime root before running the restore command, then restart the gateway after the command completes.

### Windows rollback

An installed Windows build can offer up to two earlier versions under **Settings › App updates › Previous versions**. The Start menu also has **Roll back GoatCitadel**. Rollback requires a locally retained installer and a verified backup recorded for that exact build. The review shows the restore point and the recovery backup that keeps subsequent changes. Setup creates and verifies that recovery backup before replacing the app.

The integrated rollback path supports SQLite. PostgreSQL profiles require an offline database recovery procedure and the app refuses to roll back those profiles. The Windows unsigned upgrade workflow exercises SQLite rollback and PostgreSQL refusal on x64 and ARM64. Preparing a rollback verifies the reviewed backup and installer. Startup stays available if shutdown fails or the desktop cannot hand off to Setup. After the app exits, the helper verifies the selection again and blocks startup immediately before launching Setup. If Windows confirms that Setup could not start, the helper can release only its own new hold while the original build is still installed. An interrupted handoff, a failed Setup, or a failed restore can leave a startup hold. Keep the installer log, rollback journal, and pre-rollback backup while recovering the profile.

To recover later changes after a rollback, upgrade again to the version that created the recovery backup. Restore that backup in a separate offline step. Keep a separate, secure copy of `runtime-root/.env`. The backup includes JSON settings under `config/` and excludes the profile's `.env` file.

## Browser Automation Prerequisite

Interactive Windows Setup can download **Chromium runtime for browser errands**. Silent installs skip this step. Browser Errands also requires a ChatGPT (Codex) connection even when Chat uses another provider. An errand uses the Codex model that its chat is using, also when that is the chat's backup model, or GoatCitadel's default errand model when the chat uses another provider. The ChatGPT sign-in is stored in the computer's keychain, so errands don't run where there is none, such as in the Docker image. A message sent with **Web access limited** can't start an errand.

For an installed Windows package with missing Chromium, sign in as the Windows user who will run the errands and connect to the internet. Run the same Playwright command that Setup uses in PowerShell. Replace the default install folder if you chose another location.

```powershell
$install = Join-Path $env:LOCALAPPDATA 'GoatCitadel'
$node = Join-Path $install 'app\runtime\node\node.exe'
$playwright = Join-Path $install 'app\gateway\node_modules\playwright\cli.js'
& $node $playwright install chromium
if ($LASTEXITCODE -ne 0) { throw 'Chromium installation failed.' }
```

Check browser readiness again before starting an errand. System › Repairs does not install Chromium.

If you are running from a raw source clone, install Chromium once with:

```bash
pnpm --filter @goatcitadel/policy-engine exec playwright install chromium
```

## Retired: NPU Sidecar

The NPU sidecar path is retired from the shipped `1.0` source and installer. Do not treat ONNX/NPU acceleration as local-inference maturity proof for 1.0. Use llama.cpp, Ollama, LM Studio, LocalAI, or external providers for local model work until real NPU hardware proof justifies a new implementation.

## Optional: Screenshot Refresh

```bash
pnpm screenshots:capture
```

Windows wrapper:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/capture-mission-control-screenshots.ps1
```

This rebuilds the screenshot gallery from a sanitized demo runtime, not your live local data.

## Troubleshooting

### UI loads but API calls fail

1. Confirm the gateway is running.
2. Check `http://127.0.0.1:8787/health`.
3. If auth is enabled, configure credentials in Mission Control Settings.

### Source launcher exists but a command is missing

Re-run:

```bash
goatcitadel update
```

The source bootstrap launcher now delegates directly to the repo CLI, so launcher drift should no longer happen.

### Port 8787 or 5173 is already in use

Stop the conflicting process and restart GoatCitadel.

Windows example for `8787`:

```powershell
$pid = Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -First 1
if ($pid) { Stop-Process -Id $pid -Force }
```

### Dev startup stops after inspecting bundled Postgres

GoatCitadel automatically restarts a stopped bundled-Postgres container only when Docker still declares a loopback-only `5432/tcp` mapping and the container does not request trust authentication. A running container must also have an effective loopback-only mapping. Conflicting, missing, wildcard, or non-loopback mappings fail closed.

An unsafe legacy container is a non-retryable startup configuration error. The Gateway exits with code `78`, and the dev supervisor prints the diagnostic once instead of entering a restart loop. The diagnostic includes the exact container name and a command like:

```bash
docker rm goatcitadel-postgres-<host>-<runtime-hash>
```

Before running that command, inspect the named container and back up the associated database directory if needed. `docker rm` removes the stopped container record; it does not delete GoatCitadel's bind-mounted database files. If the database directory itself was initialized with trust authentication, harden or migrate that directory before reusing it because removing only the container does not rewrite PostgreSQL authentication files.

GoatCitadel never removes or recreates an existing bundled-Postgres container automatically. After completing the manual repair, restart `pnpm dev`.

### Provider configured but chat still fails

1. Verify the base URL is OpenAI-compatible.
2. Verify the configured model exists for that provider.
3. Verify the API key exists in the current shell or env file.

### Shared deployment warning

If Mission Control is reachable on LAN, Tailnet, or the public internet, do not run with `GOATCITADEL_AUTH_MODE=none`.
