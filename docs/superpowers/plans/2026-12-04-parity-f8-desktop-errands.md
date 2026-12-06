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

## Task 8.2 Windows driver and host

The owner approved the four-state mockup. Keep composition with the Gateway, the production feature flag, approval registration, and Settings in the later tasks.

- [x] Add native tests for physical-pixel mapping at 96/144/192 DPI, window masking and overlap, overlay exclusion, injected versus physical input, elevation refusal, and the pipe handshake and replay rules.
- [x] Run the native tests red before adding the driver.
- [x] Extract the Windows.Graphics.Capture and UIA boundaries from HX-416. Compose authorized same-process window pixels in selected-monitor coordinates. Apply the mask before export and verify process, foreground, target and desktop before input.
- [x] Bind the native session to one authenticated local pipe connection. Tie capture and input to the visible overlay and the current control lease. Dispose the overlay, hooks, and per-frame capture resources on stop or disconnect.
- [x] Run the focused native suite, build the WinUI host, and run `verify:desktop`. Record the evidence boundary for interactive Windows behavior.

The Windows x64 build, 211 native tests and local `verify:desktop` passed. Windows.Graphics.Capture reproduced the test pixels from a task-owned scratch window. Separate native overlay windows rendered active control, the cursor mark and takeover, and confirmed click-through, no activation and display affinity. The overlap and elevation results come from fixtures. A live Notepad errand and end-to-end dispatch through the Gateway are still later gates.

For Task 8.3, start `DesktopErrandHost.RunAsync` from the local UI context after consent. The host takes the authorized window and monitor, the Gateway process identity and a one-use 32-byte bootstrap secret. The pipe uses little-endian length-prefixed JSON. A capture reply's `pngBytes` identifies a binary PNG body of exactly that length. The client must echo the current frame and one-use inspection IDs for input and close on a partial reply. Handback stays local. The native input set currently supports clicks, cursor movement, vertical scroll, plain text and a fixed set of single keys. Desktop action routing must reflect this set until the driver expands it.

## Task 8.3 Gateway service and registration

- [x] Add native transport tests for frame bounds, one-use inspection IDs and disconnect after input. Prove that reading the before image does not invalidate native inspection. Exercise changed bindings through the fake desktop loop.
- [x] Add service tests for off-by-default and unavailable deployments, owner-only channel origin, and local consent for the exact session, turn and tool run. Verify the runtime hook cannot dispatch from an unbound request.
- [x] Add approval tests for the desktop kind, safe preview without a browser URL, and the existing phone evidence scope and digest checks.
- [x] Run the new tests red. Implement the Windows pipe adapter, Gateway service and runtime registration. Keep the preliminary classifier fail-closed until Task 8.4 supplies action-specific rules. Keep local control activation behind the native operator consent owner.
- [x] Add the desktop kind to the existing self-polled gate, evidence and phone projections. Keep browser approval delivery and behavior unchanged. Do not send desktop screenshots to channels.
- [x] Run the focused Gateway, contracts, policy and native suites, typecheck, docs and architecture checks. A real Notepad errand stays a later gate.

The Gateway takes a trusted local host adapter as a composition input. The Windows picker must start the native host on its UI context, then supply the matching, one-use ticket through that adapter. The standalone Gateway supplies no adapter and keeps the tool unavailable. Until Task 8.4, the preliminary classifier permits observation and inspected pointer movement only.

Local verification passed for the focused Gateway, policy, contracts, tool labels and approval evidence suites, Gateway typecheck, `verify:desktop`, `verify:architecture:metrics` and `docs:check`. The Windows named-pipe test used a synthetic host to verify the handshake, framing and PNG transfer.

## Task 8.4 Desktop action classifier

- [x] Write Gateway fixtures for protected and hidden surfaces, Outlook Send, Explorer Delete, risky controls and keyboard equivalents, blocked key aliases, and hostile labels. Confirm that inspected safe editing can proceed and that an unknown target cannot gain authority from text or model risk.
- [x] Run the fixtures red. In the native boundary, distinguish known protected input from hidden, denied and otherwise unverifiable targets. Return a handover status without frame bytes, app text or a dispatch token on protected surfaces.
- [x] Return process identity and only a bounded semantic risk signal from native inspection. Derive risk from exact, conservative control labels, roles and app context. Recheck native target identity and semantics at dispatch, and keep approval bound to the existing one-use inspection.
- [x] Add an exact keyboard allowlist and classify approved equivalents before dispatch. Reject clipboard actions and unsupported chords. Hand unclassified activations back to the operator.
- [x] Run the focused Gateway and native fixtures, typecheck and desktop verification. Keep live Notepad acceptance in Task 8.7.

The classifier uses a small app allowlist and exact action or UI Automation signals. It hands unknown effects to the operator. It permits Enter to edit an identified document, and hands over when Enter might submit an unrecognized dialog. Verification covered the classifier and transport fixtures, the x64 WinUI build, the desktop and architecture lanes, and the docs slice of the fast lane. The pre-commit hook now passes `--no-stash` to lint-staged.

## Task 8.5 Frame binding and identical observations

- [x] Add failing loop tests for missing and stale frame echoes and metadata-only model replies. Update the fake desktop to expose the current frame ID.
- [x] Add native focus and DPI fixtures and Gateway transport fixtures for unchanged metadata, monitor or DPI drift, and protected-surface handback. Reject a metadata-only reply when the matching image is unavailable.
- [x] Bind every desktop input to the last delivered frame. Keep the matching image in model history and skip adding a new image only when the native capture confirms the same binding and masked pixels. A read-only screenshot or wait can recover a stale frame.
- [x] Fence approval polling and final dispatch against native focus, scene, monitor and lease changes. Preserve browser tool schemas and screenshot behavior.
- [x] Run Gateway and native tests, the x64 WinUI build, typecheck, desktop and architecture verification, and document the proof boundary.

The 120 focused Gateway tests, x64 WinUI build, typecheck, lint, desktop and architecture lanes, and the docs slice of the fast lane passed. The selected monitor is bound for the lifetime of the errand. Windows display or device-tree change notifications end the errand and require a new selection. The focus and DPI checks were tested through fixtures. Physical monitor reconnection and a live Notepad errand were outside this verification.

## Task 8.6 Default-off setting

- [x] Test that the Settings PATCH schema preserves both values and the runtime default is off. Make a failing Cockpit test for the Desktop errands control, its governed save, and the pending approval state.
- [x] Add a control under Settings › Tools. Reuse the canonical Settings read, pending approval card, optimistic revision, and recovery link. Make the local Windows host and per-errand consent requirements clear.
- [x] Publish default-off Computer use metadata for the F14 first-run wizard. Leave the wizard renderer to its owner.
- [x] Test and wire immediate cancellation when the runtime flag is switched off, including a pending request for local consent.
- [x] Check typecheck, focused tests and the rendered control at desktop and phone widths in both themes. Keep the installed Windows picker and live Notepad acceptance for the next task.

The default-off desktop choice lives in the first-run opt-in catalog so adding it to Computer use cannot switch it on by default. Gateway and Cockpit typecheck, 141 focused tests, lint, architecture metrics, the docs slice of the fast lane, and desktop verification passed. The desktop lane passed with one Rust test thread after a launcher deadline failure. A headless Edge fixture exercised the settings state, keyboard toggle, exact save request, approval dialog and disclosure, missing flag, and error recovery at 1440px and 390px in light and dark themes. It used fixture API data. The installed Windows consent picker and live Notepad run remain pending.

## Task 8.7 Desktop approval evidence and Notepad proof

- [x] Add gate fixtures that requires native frame and lease identity on before/after approval evidence. Cover missing after images and refusal after approval without persisting raw input.
- [x] Carry frame identity from the capture reply, record the dispatch outcome independently of approval, and store a SHA-256-bound after image only in the same control lease. Preserve the existing private phone and text-only channel boundaries.
- [x] Add a read-only loopback Notepad verifier for the tool catalog, approval replay, and attachment bytes. Use an operator-driven disposable session for live input and consent.
- [x] Describe the desktop safety boundary and Notepad proof procedure. Record the live prerequisite in the parity register without claiming live acceptance.
- [x] Run focused evidence, transport and Cockpit tests, typecheck, the x64 WinUI build, architecture and docs checks, and desktop verification.
- [x] Complete the live Notepad run, including masking, operator consent and takeover, approval and denial, and both attachment hashes.

The loopback catalog preflight reached the running Gateway and received HTTP 401. Source inspection found no trusted desktop consent host in the stock launch path. The verification script checks read-only, fail-closed behavior and can verify actual approval replay after a local operator runs the Notepad procedure. Keep parity partial until live acceptance.

Local proof covered 140 focused tests, Gateway and Cockpit typechecks, the x64 WinUI build, the desktop and architecture lanes, and the docs slice of the fast lane. The read-only verifier passed five disposable HTTP fixtures. A rendered Cockpit fixture exercised sent, refused, unknown, and absent receipts in both history views at 1440px and 390px in light and dark themes.

### Windows consent registration

- The WinUI launcher provisions a per-launch bridge for its local Gateway. The two sides authenticate the
  Windows named pipe, then the native picker obtains operator consent for one app window and its monitor.
  Windows verifies the process identity before granting or using the input ticket.
- Physical takeover invalidates the frame. Ctrl+Alt+F12 hands control back only when the authorized app or
  its own popup has focus. The Gateway cannot send the handback chord.
- The Gateway and actual C# listener exchanged a scoped ticket in a noninteractive Windows pipe fixture.
  The live Notepad run is still required for foreground selection, masking, discard, and physical handback.

The Dec 5 live attempt used a source-built WinUI app and Gateway, an isolated launcher profile, and a local model fixture. The operator selected the disposable Notepad window, Windows opened the authorized input connection, and the Gateway delivered the first scoped frame. The marker and discard did not complete. The attempt exposed a modifier-release race in handback. The fix waits for all shortcut keys to release and passed 29 focused Windows tests, the x64 WinUI build, and the desktop, architecture, and docs lanes. Live physical handback and approved discard with attachment hashes are still pending.

The follow-up live run verified physical handback after the shortcut release fix. The native trace recorded `handover human_has_control` followed by `status active`. A separate live run captured the scratch Notepad Save Changes dialog, with the rest of the monitor masked. Physical input paused the lease before the discard inspection. No discard approval was produced and no input was dispatched. The subsequent retry remained paused awaiting a fresh physical handback. The parity register and PR remain gated on approved discard and before/after attachment verification.

The retry also fixed a WinUI crash when the picker expired and added up to two fresh capture retries when focus changes during capture. Rejected frame buffers are discarded and the existing capture deadline and dispatch checks still apply. The clean x64 build and desktop, architecture and docs lanes passed.

The direct discard run passed on the local Windows x64 source build. After native consent, the
driver inspected the focused Notepad **Don't save** button and sent one approved Enter. The scratch
tab closed, the companion tab remained, and the original file bytes were unchanged. The read-only
Gateway verifier passed both attachment hashes and the dispatch receipt. This run and the earlier
physical handback run provide the requested live discard and handback evidence separately. The
remaining live denial, focus-change refusal, and Esc stop cases keep the broader matrix open.

The follow-up Windows x64 source-build runs closed the live Notepad matrix. The explicit denial
left the draft open. A focus change to **Cancel** withdrew a pending discard approval. Physical
Esc withdrew a separate pending approval, stopped the errand, and closed the native capture pipe.
All three approval replays verified their before image and showed zero discard dispatch receipts.
The scratch file hash was unchanged and the draft stayed unsaved. Earlier handback and approved-discard
runs provide the physical handback and before/after dispatch evidence. The paired-phone approval
and packaged installer paths remain outside this evidence.
