# F7 Canvas Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task by task. Steps use checkboxes for tracking.

**Goal:** Let a model present durable native reports and interactive HTML widgets in Cockpit Chat, with operator-controlled pinning and draft-only follow-ups.

**Architecture:** The Gateway writes widgets through the generated-artifact repository and remains the authority for session access, flags, integrity, and pin state. React renders structured reports. A separately served HTTP frame hosts HTML in an opaque-origin sandbox and exposes a private, narrowly scoped channel to Chat.

**Tech stack:** TypeScript, Zod, Fastify, existing SQLite and PostgreSQL repositories, React, Vitest, Playwright, and WebView2.

**Spec:** [1.0 parity program, F7](2026-12-03-parity-1-0-program.md#f7--canvas-codex-after-f6-task-60s-csp-split). Planning base is `419238cad0cd7fc4e6ade32075c261b9c59a1042` (PR #877).

## Global constraints

- Use a fresh `codex/parity-f7-canvas` worktree from `origin/main`. Preserve the dirty main checkout. Run `pnpm install --prefer-offline --frozen-lockfile`; use no new dependencies.
- Use one heavy job machine-wide at BelowNormal priority, inspect active Vitest and Playwright processes first, keep UI work headless and helper windows hidden, and pass `--maxWorkers=2` and Node 26 `--no-experimental-webstorage`. Run Gateway Vitest from `apps/gateway`. Rebuild contracts before dependent tests.
- Append only to shared flag, tool, host, and documentation owners. Leave `html-render.ts`, the Tauri CSP, and `chat-turn-agent-runner.ts` with their owners. No stash, baseline reset, or broad formatting.
- Both flags ship on, with `firstRunGroup: "chat"`. Enforce the main flag at exposure and execution. Enforce the HTML flag again at document reads and in the iframe.
- Use `sandbox="allow-scripts"` exclusively for a live HTML widget and `sandbox=""` for an inert fallback. Never add `allow-same-origin`. Keep inline script permission on the widget and its dedicated hosting response.
- Read upstream from pinned refs only. Attribute adapted files and append full MIT text once per upstream if absent. Adapt OpenClaw's tool/isolated bridge without its CDN, network, state or auto-send facilities. Adapt Hermes's per-mount sizing token only.
- Show a Cockpit mockup before implementing the UI. Run one PR and one round of bot review. After that round fix red CI and conflicts only. The owner merges.

## Review focus

1. A forged or stale tool context cannot write a widget into another workspace, session, or turn. Test execution and document reads against mismatched scope.
2. Replay and simultaneous writes cannot create duplicate widgets or make room for a 33rd widget. Test a sealed duplicate and two writers at the cap.
3. A flag change during a fetch or on a restored session disables script execution and discards any stale bridge. Test disabled flag, stale mount and closed port.
4. A widget message cannot impersonate a real click, overwrite a draft, send a chat message, or acquire a new bridge after navigation. Test first-offer binding and user-activated draft-only confirmation.
5. A route with valid HTML but incorrect framing headers may work in a fixture yet fail in the shipped shell. Run the navigation checks with actual shell headers and a native test for the WebView2 path.

## Task 7.1 — Widget contracts and compatibility

**Files:** Create `packages/contracts/src/canvas.ts` and `canvas.test.ts`. Modify `packages/contracts/src/index.ts`, `chat.ts`, and `a2ui.ts`.

**Interfaces:** Export `CanvasWidgetKind`, `CanvasWidgetRecord`, `CanvasShowInputSchema`, and `CanvasReportSchema`. A record has `widgetId`, `sessionId`, `turnId`, `version`, `contentHash`, `policyVersion`, `capabilities: { prompt?: boolean }`, and `approvalState`. The service owns these fields.

- [ ] Write schema tests for the five supported block kinds `text | metrics | table | chart | links`, report markup rejection, strict keys, unsafe URL schemes, and encoded payloads of exactly 8192 and 8193 UTF-8 bytes. Assert that an HTML input cannot declare an origin or override policy.
- [ ] Run `pnpm --filter @goatcitadel/contracts exec vitest run src/canvas.test.ts --maxWorkers=2`. Expect missing exports, then implement the strict report and discriminated show input schemas. Normalize the accepted report before applying the byte limit. Limit HTML, title, and prompt sizes before work.
- [ ] Add canvas as a distinct generated artifact kind and deprecate the old A2UI exports with a compatibility note. Preserve old serialized artifacts and lane links until Task 7.5 establishes the replacement.
- [ ] Rerun the focused tests, rebuild contracts and run `git diff --check`. Expect all green. Commit only Task 7.1 files.

## Task 7.2 — Policy, durability and HTTP document

**Files:** Create `apps/gateway/src/services/canvas-widget-service.ts` and `apps/gateway/src/routes/canvas.ts` and colocated tests. Extend `packages/storage/src/chat-generated-artifact-repo.ts` and its existing tests. Use the existing Gateway route composition and policy executor dispatch. Append flags and tool entries in the program's shared owners and a service allowance.

**Interfaces:** `canvas.show` consumes `CanvasShowInputSchema`. The executor binds session, workspace, turn and tool-call identity from trusted context. `GET /api/v1/canvas/widgets/:id/document` uses the normal authenticated client and rechecks owning session, flags and exact stored bytes. `CanvasWidgetRecord` is projected alongside a report body or an opaque HTML document reference.

- [ ] Write focused tests for deny-wins; main flag controls listing and execution; HTML flag off accepts reports and refuses HTML; syntax error stays out of storage; valid document emits the CSP below; bad hash is 409; wrong workspace or unknown widget does not expose data. Test generic artifact previews never execute canvas data.
- [ ] In repository tests assert 32 widgets are allowed, the 33rd is refused, and a concurrent pair at 31 creates exactly one new row. Assert a replay of the trusted tool call returns the existing row with the same hash. Run focused Gateway Vitest from `apps/gateway` and the storage repository tests on SQLite and PostgreSQL. Confirm red assertions or missing exports.
- [ ] Implement persistence in the existing generated-artifact table. Store a versioned immutable widget envelope and use transaction-owned admission per session on both backends. Use stable IDs from trusted run and tool-call identity. Reuse existing scope checks and lease or transaction ownership. Keep the pin record separate from executable bytes so pinning cannot change the content hash.
- [ ] Add `canvas.show` at the owned policy/executor extension points. Use the existing JavaScript parser dependency available in the workspace to parse scripts without executing them. Reject ambiguous script types and external scripts. Add document and pin routes through canonical Gateway composition. Return no-store, nosniff and no-referrer headers. Return 409 before serving changed document bytes.
- [ ] Set the widget document CSP to `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; sandbox allow-scripts`. Keep the Gateway default headers on other routes. Use route-specific `frame-ancestors` only where the trusted host's origin is established. Keep executable HTML in the sandbox when loaded directly as well as when embedded.
- [ ] Run the focused Gateway and storage suites again. Expect green on both adapters. Run `pnpm typecheck` or the smallest exact affected package lane before the code commit, then `git diff --check`.

## Task 7.3 — Render, pin and draft in Cockpit

**Files:** Create `CanvasReportRenderer.tsx` and `CanvasWidgetFrame.tsx` under `apps/mission-control-next/src/cockpit/areas/chat/canvas/`. Extend the existing chat turn artifact slot and session panel, and use the existing shared Gateway client for reads. Add colocated React tests plus a named Playwright canvas proof scenario.

**Interfaces:** `CanvasReportRenderer({ report })` consumes a checked report. `CanvasWidgetFrame({ widget, htmlEnabled, onPrompt })` owns mount validation and the bridge. `onPrompt(text)` feeds the existing Chat draft setter and returns without sending.

- [ ] Share a visual mockup for a native report, interactive widget, loading, blocked, failure and pinned session panel. Include desktop and phone layouts and both themes. Keep the UI consistent with the existing artifact cards.
- [ ] Write a minimal Playwright header fixture before implementation using the actual shell CSP and the Tauri loopback framing model. Verify that a same-origin HTTP frame admits its own inline script policy. Verify the selected split-origin topology before adopting it. A failure under shell `default-src 'self'` requires the owner to add an explicit `frame-src 'self' <exact trusted frame origin>` or provide same-origin delivery. Never add `'unsafe-inline'` to the shell.
- [ ] Write failing React tests for five native report blocks, reload, pin/unpin, loading, denied and error states, toggling off an already mounted frame, rejecting offers from sibling and previous mounts, bounded resize, and preserving an existing draft. Write Playwright tests named `parent document unreadable`, `fetch blocked`, `navigation blocked`, and `prompt without a click ignored`, plus a successful click with no send event. Use a synthetic same-machine target for negative request assertions.
- [ ] Implement a script-free React report and an independently served trusted frame host. Fetch the widget document with the existing authenticated client, then transfer only verified document bytes over a private port. Put the widget in a child iframe with `sandbox="allow-scripts"`. The host owns its framing policy and denies external navigation from the child. Check the network-free child and descendant navigation in the browser fixture before wiring production. Do not pass the operator token to a frame or put it in a URL.
- [ ] Adopt only the first offer from the exact iframe window and current mount. Close its port on reload, change of widget/scope/flag, and unmount. Use the Hermes per-mount token for height and clamp accepted values. Require browser user activation for a prompt, then require a host-owned click before taking text into the editable draft. Check the current session and avoid replacing a non-empty draft. The bridge has no send callback.
- [ ] Run focused Cockpit tests and the Playwright fixture. Render and exercise report, live HTML, pinned, loading, error, and blocked states at desktop and phone widths in Light and Dark. Record keyboard focus, overflow, pin/unpin and draft-only behavior with screenshots. Run `git diff --check` and commit only the approved UI and proof.

## Task 7.4 — Native navigation ownership

**Files:** Add a focused Canvas navigation helper and C# test in the Windows host. Append the registration line and a self-contained method in `MainWindow.xaml.cs`.

- [ ] Write a C# test showing that the initial bound widget frame can load, subsequent out-of-policy navigations and popup requests cancel, and ordinary top-level links retain existing behavior. Run the focused Windows host tests and confirm red.
- [ ] Implement frame navigation checking through WebView2 `FrameNavigationStarting` and `NewWindowRequested`, keeping the existing top-level handler. Use frame identity and the allowed document origin/path, and prevent widget-origin popups from reaching the normal external launch path. Keep the permission and host-registration owners' code intact.
- [ ] Rerun the C# tests and `pnpm verify:desktop` or its exact hosted job. Assert the widget fixture cannot open an external browser window and record whether the packaged native shell ran. Commit the focused files.

## Task 7.5 — Evidence, attribution and parity

**Files:** Replace the live A2UI proof scenario in `apps/gateway/src/services/a2ui-proof-lane.ts` with a canvas proof owner and keep existing historical bundle links readable. Update `packages/contracts/src/follow-on-parity.ts`, `docs/A2UI_CONTRACT.md`, `docs/testing/CANVAS_VALIDATION_CHECKLIST.md`, the Canvas catalog row, and the parity register. Append `THIRD_PARTY_NOTICES.md` and contract entries.

- [ ] Write assertions for a canvas proof bundle backed by the Playwright results, existing A2UI lookup compatibility, and current catalog status. Run the focused proof lane tests and confirm red.
- [ ] Point the checklist to the canvas validation and mark A2UI superseded. Attribute OpenClaw `0b53e1442b4` and Hermes Agent `11e2cf1c76` at each adapted file and in the notices. Document blocked network primitives, allowed local render capabilities, and the residual WebRTC egress risk. Syntax validation and browser isolation do not certify hostile-code execution.
- [ ] Run proof, docs and hygiene checks, `pnpm typecheck`, `pnpm verify:fast` and `git diff --check`. Run Playwright canvas and `verify:visual:regression` on CI. Change the GC-P0-07 status only after passing the actual canvas proof. Submit one PR with exact-head evidence, answer one bot review round, and leave merge to the owner.
