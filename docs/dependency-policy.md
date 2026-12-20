# Dependency and Platform Policy

This document defines the minimum dependency hygiene expected for GoatCitadel `1.x`.

## Locking Strategy

- Direct and transitive JavaScript dependencies are pinned through `pnpm-lock.yaml`.
- Release builds must use `pnpm install --frozen-lockfile`.
- Direct `npm install` / `npm ci` is not a supported release or development install path for this monorepo. npm v12's `allowScripts` policy is not maintained as GoatCitadel release evidence; use the pinned pnpm toolchain below.
- Dependency install scripts are governed through the pnpm build approval policy in `pnpm-workspace.yaml`. New build-script allowances or denials require script review plus proportional validation.
- Packaging and release scripts are part of the locked release surface and should be reviewed like product code.

## Update Cadence

- Security updates: as soon as practical after validation.
- Minor and patch dependency updates: grouped into regular maintenance PRs.
- Major upgrades: planned migrations with explicit verification notes and rollback expectations.

## Supported Toolchain

- Node `22.x` in CI
- pnpm `10.31.0`
- TypeScript 7 as the workspace compiler, pinned in the workspace lockfile

## TypeScript Compiler Policy

- The default `tsc` compiler is TypeScript 7.
- The `typescript` package name remains pinned to the official TypeScript 6 compatibility package until TypeScript-aware tooling and direct API consumers declare TS7 API support.
- The current TS7 compiler layout, commands, and benchmark artifacts are documented in [docs/typescript-7-compiler.md](./typescript-7-compiler.md).
- TypeScript benchmark lanes do not replace required release or verification lanes by default.

## Supported Runtime Surfaces

- Windows x64 and arm64 installers are the current CI-built release installer surfaces. They become public-trust installer proof only when Authenticode signing and installer smoke pass.
- `experimental-packaging.yml` keeps ad-hoc macOS arm64 DMG and Linux x64 browser-launcher archive smoke separate from the Windows-only stable inventory. Manual artifacts stay in Actions.

## Release Constraints

- Tagged releases must generate a CycloneDX SBOM in CI.
- Tagged releases must generate checksums and keyless cosign signatures for each published installer.
- Tagged releases must assemble a single proof bundle containing artifacts, docs, and provenance metadata.

## Review Expectations

- Any dependency or packaging change that affects the release surface should include the validation lane it relied on.
- Changes to `package.json`, `pnpm-lock.yaml`, `.github/workflows/release-installers.yml`, `.github/workflows/windows-release-sign.yml`, `.github/workflows/release-controller.yml`, `.github/workflows/release-candidate-acceptance.yml`, `scripts/packaging/*`, or `scripts/release/*` should be treated as release-affecting.
