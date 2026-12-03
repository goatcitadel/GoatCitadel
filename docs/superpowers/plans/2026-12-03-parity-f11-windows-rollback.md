# F11 Windows Rollback Implementation Plan

**Goal** Let an operator restore either of the last two retained Windows builds together with the matching data backup.

**Architecture** The installer owns retained installer bytes and commit ordering. The Gateway owns verified backup identity and the offline restore lock and journal. The native host presents rollback options and coordinates a transaction independently of the update feed.

## Global constraints

- Run from a fresh worktree. Preserve the two recovery-proof originals in the main checkout.
- Keep feed anti-rollback, mandatory verified upgrade backups and the unfinished-restore startup hold.
- Use installed-build evidence, exact setup digests, and full build identities. Missing evidence never produces an enabled rollback.
- Prefer hosted native matrix work. Keep local jobs at low priority and Vitest at two workers.

## Review focus

- An outgoing manifest can differ from the last successfully started build after a failed upgrade. Record a source build only when the installed identity and clean startup evidence agree.
- A restored or corrupt backup must never become eligible through a newer timestamp. Bind the restore point to exact archive evidence and data history.
- Recheck the selected installer, target backup, storage compatibility and transaction state immediately before stopping the runtime. Refuse when evidence or compatibility cannot be established.
- An older installer predating rollback-aware setup cannot enforce the downgrade gate. The native path must offer only builds with retained evidence and a proven compatible rollback capability.
- Keep a startup interlock from setup commit through offline restore. An interruption after installer promotion must never start the older app on a newer database.

## Tasks

- [x] Copy and SHA-256-verify the existing proof writer and test. Run the recovery-proof and installer-smoke contract tests. These are fixture checks.
- [ ] Add and test `fromBuild` in `apps/gateway/src/services/pre-upgrade-backup.ts`. Keep existing records readable. Add retention of one verified paired backup per retained build after the installer publishes authoritative inventory.
- [x] Extend `scripts/packaging/build-windows-native-installer.mjs` to publish `runtime/updates/installed/<build>/` after commit, retaining the current build and up to two predecessors. Bind installer bytes, installed identity, architecture and evidence. Verify current-plus-two retention, replacement refusal, and post-commit hook order. Packaged execution remains covered by the native proof task.
- [ ] Add a rollback-only installed preflight and native handoff. Accept `DesktopRollbackRequest { targetBuild; installerSha256; backupName }` as a review binding and resolve paths from the host-owned store. Use the installed backup creator and existing offline restore contract. Verify storage compatibility and recover interrupted transactions. Test hash mismatch, missing paired backup, first-launch failure, and restore result and interruption.
- [ ] Guard older setup in `PrepareToInstall` and validate the bound `/ROLLBACK` request before invasive work. Preserve existing upgrade behavior. Exercise ordinary and rollback installer paths with the same package format.
- [x] Show the Settings list and confirmation mockup for review. Approved December 3, 2026.
- [x] Build the Settings list and dialog using the desktop bridge. Bind confirmation to the reviewed native option and verify the rendered states with a simulated host.
- [ ] Publish native rollback choices and share them with the Start menu and first-launch health failure.
- [ ] Extend the Windows unsigned upgrade matrix for SQLite and bundled PostgreSQL on x64 and ARM64. Use rollback-aware predecessor fixtures for positive proof, and test refusal across an unsupported PostgreSQL major. Run `verify:desktop` and collect candidate-bound native evidence. Update the operator-facing rollback limits after the runtime path is wired.
