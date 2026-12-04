# Canvas widget validation

- Confirm `canvas.show` is absent with Canvas off. Turn Canvas on with HTML widgets off and send a report. Confirm HTML creation and document reads are refused.
- Verify a previously saved widget returns after reloading Chat. Pin it within the session, reload, and unpin it. Verify a different session cannot read the document.
- Run the Canvas Playwright proof included in `pnpm verify:visual:regression`. It checks parent document isolation, blocked fetch, blocked navigation, and activation before a prompt is offered.
- At 390px and 1440px in Light and Dark, inspect the report, interactive, pinned, loading, blocked, and error states. Use the keyboard to operate the pin and Add to draft. Check the existing draft is preserved and the widget cannot send a reply.
- Run the Windows navigation-policy tests and verify the installed WinUI host intercepts widget-frame navigation and popups.

The widget receives an opaque origin and a dedicated policy that blocks fetch, form submission, external resources, and network navigation. WebRTC egress remains a residual browser risk because `connect-src` leaves peer connections outside its scope. Canvas relies on browser isolation for generated widgets.

## F7 closeout evidence

- [Hosted visual regression and Canvas frame proof](https://github.com/goatcitadel/GoatCitadel/actions/runs/47408522967/job/145305463802) passed on the F7 implementation commit `2c262a76b`. The widget fixture also passed desktop and phone checks in light and dark, including pin controls and draft preservation.
- A disposable PostgreSQL 16 cluster with two independent storage workers returned one record for concurrent same-ID replay, admitted exactly one of two competing writes at the 32-widget limit, preserved the source hash when pinning, and kept widget lists scoped to the workspace.
- A published Windows x64 WinUI host with an isolated WebView2 profile preserved the widget document on attempted navigation and suppressed its popup. An ordinary frame navigated successfully in the same fixture. The native test exercised navigation cancellation. The production Canvas frame proof separately checks for blocked network requests.
