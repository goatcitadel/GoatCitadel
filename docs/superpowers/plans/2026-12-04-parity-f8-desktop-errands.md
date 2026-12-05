# F8 Desktop Errands Task 8.1 Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans to work through the test-first steps below. This plan covers Task 8.1.

**Goal:** Let the existing errand loop run against a fake desktop surface while preserving the production browser path.

**Architecture:** Extract the surface operations into the policy-engine contract. Keep the browser adapter and approval gate as they are behaviorally. Inject desktop inspection and approval functions into the shared loop so the native classifier and gate registration can be added in their owning tasks.

**Tech stack:** TypeScript, Vitest, existing errand loop and policy engine.

**Spec:** [F8 Desktop Errands Design](../specs/2026-12-04-desktop-errands-design.md).

## Constraints and review focus

- Browser tools, geometry, classifier, navigation and approval delivery preserve their existing defaults.
- Desktop accepts one action per model step with bounds from its own screenshot geometry. A refusal or changed target never reaches dispatch. A sensitive target hands over. Native frame IDs and the lease remain Task 8.5 work.
- Task 8.3 adds the desktop approval kind to the existing gate. Task 8.1 uses a fake approval callback and registers no tool or flag.
- Show the mockup before implementing the Task 8.2 overlay or Task 8.6 Settings.

## Controlled surface and shared loop

**Files:** Policy engine `src/errand-browser/errand-surface.ts`, `errand-browser.ts`, `computer-actions.ts`, and `src/index.ts`. Gateway `src/services/browser-errands/errand-loop.ts`, `errand-desktop-action.ts`, `errand-model-tools.ts`, associated tests, and the browser test fixture. Append the desktop adapter to the architecture allowance inventory.

- [x] Add a fake desktop case to `errand-loop.test.ts` that uses 640×360 geometry. Assert that the prompt and tool schema use it, an out-of-bounds point and a two-action batch dispatch nothing, and a valid click dispatches only after approval.
- [x] Add fake desktop cases for refusal, denial, an approval whose subject binding changes, and handover. Assert zero input in each case.
- [x] Run the focused loop suite and confirm the desktop cases fail because desktop surface dependencies are unsupported.
- [x] Extract `ErrandSurfaceSession` with geometry, capture, lifecycle, overlay, target description and dispatch. Keep page URLs on the browser interface. Parameterize coordinate normalization with a default of `COMPUTER_SCREEN`.
- [x] Add the desktop prompt/schema and adapt the loop to accept desktop surface, inspection and approval dependencies. Reuse the same model loop, approval wait and after-evidence path. Recheck the desktop verdict and subject binding after approval before returning permission to dispatch.
- [x] Rebuild contracts and policy-engine outputs. Run focused Gateway browser-errand and policy-engine surface tests with Vitest `--maxWorkers=2`, then typecheck affected packages and check the diff. The browser suites must stay green and the fake desktop cases must pass.
