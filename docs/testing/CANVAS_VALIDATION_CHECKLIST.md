# Canvas widget validation

- Confirm `canvas.show` is absent with Canvas off. Turn Canvas on with HTML widgets off and send a report. Confirm HTML creation and document reads are refused.
- Verify a previously saved widget returns after reloading Chat. Pin it within the session, reload, and unpin it. Verify a different session cannot read the document.
- Run the Canvas Playwright proof included in `pnpm verify:visual:regression`. It checks parent document isolation, blocked fetch, blocked navigation, and activation before a prompt is offered.
- At 390px and 1440px in Light and Dark, inspect the report, interactive, pinned, loading, blocked, and error states. Use the keyboard to operate the pin and Add to draft. Check the existing draft is preserved and the widget cannot send a reply.
- Run the Windows navigation-policy tests and verify the installed WinUI host intercepts widget-frame navigation and popups.

The widget receives an opaque origin and a dedicated policy that blocks fetch, form submission, external resources, and network navigation. WebRTC egress remains a residual browser risk because `connect-src` leaves peer connections outside its scope. Canvas relies on browser isolation for generated widgets.
