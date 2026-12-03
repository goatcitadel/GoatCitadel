# D1 Part A parity status implementation plan

> **For agentic workers:** Use the step-level tests below to implement and verify each task in order.

**Goal** Reconcile the parity registers with the 1.0 scope and catch future catalog maturity drift in docs CI.

**Architecture** Preserve the existing contract-derived epic lists and master execution order. Read the integration catalog source statically so the docs check can run without booting the Gateway.

**Tech stack** Markdown, TypeScript, Vitest, Node test runner.

**Spec** D1 Part A in the GoatCitadel 1.0 parity program handoff.

## Constraints

- Keep the work in its own branch. Preserve historical acceptance evidence and Claude Code's source ownership.
- Keep worker and external-import deferrals explicit. Leave the upstream re-pin for D1 Part B.
- Limit Vitest to two workers. Use CI for the heavier validation lanes.

## Review focus

- Verify statuses by row ID and status cell. A historical mention of an epic or integration does not establish completion.
- Check both beta and planned catalog entries, including single-line and multiline declarations. Avoid treating a longer identifier as a match for a shorter one.
- Recount channel variants from the current matrix instead of using a previous run's totals.

## Task 1: Reconcile the status and follow-on registers

- [x] Add exact status-row assertions for `GC-P0-07` and `GC-P2-12` to both alignment suites and verify they fail on the previous statuses.
- [x] Set them to `in_progress` in the shared epic definitions. Update the OpenClaw status, follow-on, completion and master program documents with F7 Canvas and F6 Voice ownership. Keep the legacy packaging closeout entry in its existing order.
- [x] Rerun both alignment suites.

## Task 2: Update the broad register and add the catalog guard

- [x] Add fixtures to `scripts/check-parity-truth.test.mjs` for a planned or beta catalog entry referenced by a complete HX requirement. Verify that an in-progress row, a native entry, or a reference in evidence passes.
- [x] Implement `findParityTruthViolations(catalogSource, parityMarkdown)` in `scripts/check-parity-truth.mjs`. Read catalog IDs and maturity from the catalog declaration. Match canonical IDs and display labels in requirement cells and report the HX row, catalog ID and maturity.
- [x] Set HX-501 through HX-507 to deferred and add the import deferral. Update HX-409 using the matrix counts and retirement contract. Keep earlier audit receipts identifiable as historical.
- [x] Wire the guard and its tests into `pnpm docs:check`. Run the guard, docs lane, both alignment suites, and `git diff --check`.
