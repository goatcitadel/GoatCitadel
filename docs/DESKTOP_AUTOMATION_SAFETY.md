# Desktop Automation Safety

Last updated: 2026-11-02

The ClawHub `desktop-control` skill is rejected as an executable import.

Any future GoatCitadel desktop automation capability must require:

- an explicit operator session
- allowlisted applications and actions
- visible screen/cursor state before and during execution
- approval-gated side effects
- durable audit logs with before/after evidence
- a stop control that the operator can use immediately
- policy, path jail, and auth enforcement from the gateway

Clipboard reads, credential form filling, admin prompts, arbitrary coordinate automation, and hidden background desktop control are not acceptable capability defaults.

## Browser errands

Browser errands are a narrow, operator-approved form of automation: GoatCitadel drives its own browser window on the operator's PC to do a task the operator asked for in Chat. They are not general desktop control. Selected Windows apps have a separate consent and approval flow, described under [Desktop errands](#desktop-errands).

Errands are off until the operator turns on the "Browser errands" switch in Settings › Safety › Errands and files. They also need Chat's Web access on. A message sent with Web access limited can't start an errand.

### Browser research

Browser errands start with 60 steps. A fresh search result or a newly visited page in the last 15 steps can earn one extra block of 15. Further blocks require new findings supported by page text. The ceiling is 150 steps and 20 minutes of active time. Waiting for the operator does not spend active time. Desktop errands keep their separate 60-step limit.

The errand filters repeated links, pauses web search after three batches without new links and can change approach when an action keeps producing the same screen. It can make one final model request without tools to summarize the last observation. If time has already expired, it returns the available findings directly.

For PC research, the Gateway can check a short observation against text on the current page when the page came from a public HTTPS search result, or when a read-only errand opened a public product page itself. The Chat tool record can retain up to 20 observations including the source domain. Text that the page marks as a review, comment, question, answer or ad never counts, and neither does hidden or crossed-out text. A price counts when the same passage names the product, the seller and the currency, or when it is the one price the page shows with the product's heading. When a listing shows rival prices, none is saved. Neither is an amount that is unclear, that comes with a condition such as a membership or a coupon, or that has words beside it which the check does not know. While an errand runs, its card says how many details could not be confirmed. This check is conservative. Redirects, image-only listings, other direct browsing and missing details can leave gaps. Matching visible text cannot establish that a seller is trustworthy, or that the shop will charge what its page shows. Compare the exact edition, quantity, condition and shipping before relying on a price. The best observed subtotal includes known shipping and fees, and may exclude taxes or other unknown charges.

When an errand compares listings, its answer and the Chat answer end with **Listing costs**. The Gateway writes this section from the saved observations: the item price, shipping, fees and subtotal of each listing, in the currency its page shows. Amounts are never converted, and a page that only shows `$` keeps `$`. A cost that no page showed is called unknown, and tax and delivered totals always are. Neither a page nor the model can write this section; a copy loses its title. It is left out when no offer was saved and the request does not clearly ask what a shop charges. Any other amount or free shipping claim in the answer is marked "(not confirmed)", unless you wrote the amount yourself or it came from your files, attached context or memory. On the errand card, a limit in the errand's goal, such as "up to $120", is not marked either. The check reads amounts that have a currency or a cost label on the same line, and English cost words, so a cost spelled out in words is not marked. Text shown as code is not checked. It goes by the shop, product or price that the text names, so a cost at a shop that is not listed can go unmarked when a listed one has the same, and so can one that the text gives for several shops when only one of them shows it. It covers the reply that ran the errand, not later replies. Such a reply appears when it is complete instead of word by word.

Web search lists the results that match the search words first. When an engine has none, the next one is tried, and if none has any, the closest results are shown with a note that they may be off topic. When Firecrawl fails or finds nothing, the built-in search engines are used instead, unless that is switched off in the web search settings. After two searches in one chat within two minutes where only the built-in engines found results that match, that chat skips Firecrawl for up to two minutes and asks it only when the built-in engines find nothing. Chat names the search that answered and the reason.

- **View results** opens the available findings. A partial result retains the reason browsing stopped.
- **Finish with current results** requests a summary between actions. **Stop** cancels without requesting a summary.
- **Continue research** is available once on eligible partial results in the same Mission Control conversation within 24 hours of starting the original errand. It requests a fresh Chat turn with source domains to recheck. Existing approvals, clicks and browser state are never replayed by the continuation request. A failed admission after the request was claimed can require a new message. After an interruption only successfully saved findings can be recovered.

Two optional Gateway settings are available for evaluation. Set `GOATCITADEL_ERRAND_PARALLEL_SEARCH=1` to allow two independent governed search queries per model turn. Only one browser action sequence runs at a time. Set `GOATCITADEL_ERRAND_TUNED_BUDGET=1` to try initial checkpoints of 15, 30, 60, 90 or 120 steps based on the goal. Ambiguous requests still start at 60. Leave these variables unset for sequential searches and the standard initial budget.

### How errands meet the seven requirements above

- **Explicit operator session:** errands are off until the operator turns them on, and each one starts from the operator's request.
- **Allowlisted applications and actions:** one application only, GoatCitadel's own browser window. Within it, the ask-first categories decide which actions need approval.
- **Visible screen and cursor:** the window is visible, with a banner and the GoatCitadel cursor.
- **Approval-gated side effects:** spending, sending, deleting, and changing account settings need approval. Sign-ins are handed to the operator.
- **Read-only errands:** an errand started with scope `read_only` (the start approval says so) never asks for the steps those checks flag or hands over a sign-in. It skips them, along with steps that need no approval but still write: submitting a form that isn't a search (judged from the page's form method and fields), and clicks labelled as adding to a cart or list, signing up, registering or booking. It tells the model the step is outside a read-only errand and carries on. Read-only is only as complete as these checks, which read the page's DOM: a step they don't flag, such as a delete button labelled "Confirm" or a click a page script turns into a write, still runs without asking. The same limit applies to the ask-first categories in any errand. Bot checks are handled as for any errand. Errands started without a scope ask as above.
- **Durable before/after audit:** for every approved action, the spotlight screenshot before and a screenshot after are kept with the approval record. The URLs the errand visited are listed in its tool result in Chat.
- **Immediate stop:** Stop (on the window banner and on the Chat card) and Esc. In a channel, the operator's own account can reply `STOP` to an errand approval waiting in that conversation; at other times `STOP` there is ordinary chat.
- **Gateway enforcement:** policy, deny-wins, approvals, and network rules (private and LAN addresses are blocked) stay in the Gateway.

### Errands in channels

The operator can also start and approve errands from a channel conversation, with these rules:

- **Who counts as the operator.** Only the operator's own account: an `ownerActorIds` entry ("This is you") that is allowlisted (allowlist mode) or, on a pairing-mode connection, still approved (Telegram pairing in config, Discord pairing record). Revoking the pairing stops it. Turns typed in Mission Control count as the PC. Anyone else gets a refusal and changes nothing: a non-owner who asks for an errand gets "Only the owner can start a browser errand here."; a non-owner's exact `APPROVE`, `DENY` or `STOP` reply or button press gets "Only the owner can answer this." (replies get it at most once every 30 seconds per conversation); a non-owner's near-miss words (`ok`, `yes`, lowercase `approve`) pass through as ordinary chat.
- **Where approvals go.** An errand started from a channel asks in that conversation right away. An errand started at the PC asks in Chat first and shows a read-only preview in the browser window; if still unanswered after 30 seconds it also goes to the one conversation picked in Settings › Safety › Errands and files (only the operator's own private conversation) and to the phone. Every errand's approval reaches the phone after 30 seconds if still unanswered; there is no instant phone push for errand approvals, and pushes skip approvals that were already answered.
- **What the message shows.** "GoatCitadel wants to: ..." and "Page: ..." (the address without query or fragment). The spotlight screenshot is sent in private conversations only; groups get the text plus "Screenshots are only sent in a private conversation."
- **How to answer.** On every channel, reply with the whole message `APPROVE`, `DENY`, or `STOP` in capitals while the approval is waiting in that conversation (a reply counts only once the question was actually sent there, never while it is still queued, and it is answered even while the errand that conversation started is still running); the operator's near-misses get a hint instead of counting. Where buttons are available (Telegram webhook-mode connections, Discord bot mode) they work too, and they are taken off the message once the approval is answered anywhere (best effort; a send that completes after the answer or errand end also has its buttons cleared). A press or reply on an approval that was already answered, or whose action expired, gets "This was already answered." A raw action token typed as `/approve <token>` never answers an errand approval from a channel. A voice note is never treated as an approval.
- **Sign-ins and bot checks.** When an errand pauses for a sign-in, the channel hears "GoatCitadel needs you at the PC to sign in. The errand is paused."; for a bot check or captcha it hears "GoatCitadel hit a bot check. The errand is paused. Clear it at the PC, or from the errand card in Chat on another device." (right away for channel-started errands; after 30 seconds, to the picked conversation, for PC-started ones). A channel-started errand in a private conversation gets its final screenshot back there. For research, a browser errand first calls `web_search`, which runs the Gateway's own `browser.search` tool (Firecrawl first where it is set up) under the same tool policy, allowlist and audit as a search from Chat, for the errand's session and with no Chat turn bound; it touches no page and its results are treated as page content. Only when that search fails, is blocked or finds nothing does the errand search in its browser, with DuckDuckGo, then Bing; a navigate to Google Search is refused because Google walls automated browsers, and a bot check on a search results page moves the errand to the next engine with the same search instead of pausing. A second check from the same engine, or one once every engine has shown a check, pauses as above. While paused, Chat's errand card says whether it waits for a sign-in or a bot check. During a bot-check pause only, the errand card can show the errand's page and relay the operator's own pointer to it (tap, drag, or press and hold for as long as the operator holds), then hand the errand back, from any device signed in to Mission Control. GoatCitadel never presses on its own: a held press is let go after 20 seconds, after 3 seconds without word from the operator's device, or when the pause ends (if that safety release itself fails, the press stays held until the operator's device lets go or the pause ends, which then closes the errand's window if the release still fails; a press that itself fails is let go at once, and if that fails too it is treated the same way, with one more try after 3 seconds and no new press until it is let go); the errand model has no tool for this, and sign-in pauses take no remote input. Each remote press, tap and hand back is written to the audit log with who sent it (never coordinates or page content) before it takes effect, and one that cannot be recorded is refused. A press belongs to the device and gesture that made it: another device can neither drag it nor let it go. A press or tap lands only on the pause and page its screen image showed; if either has changed since, it is refused, and a held press is let go at its next move (or safety release) once the page under it has changed, with its release sent to the page that took it (and, after a navigation, let go where the button is rather than moved on the new page). A remote hand back names the pause its screen showed, and one naming any other pause is refused. The card's page also works from the keyboard: the arrow keys move the pointer, and Space or Enter presses for as long as it is held. When the pause ends, a held press must be let go within 5 seconds, or the errand's window is closed and the errand ends. A remote hand back answers that it was accepted, not that the errand resumed; the errand card's status shows how it went on.

### Accepted risks

Browser errands let GoatCitadel use its own Chrome window on this PC, with your saved logins, to do tasks you ask for. It asks before spending money, sending, deleting, or changing account settings, and hands sign-ins to you. Reading and browsing don't ask, so a hostile page could try to steer it into carrying your information to another site. Sites may notice an automated browser and limit your account.

- **Data leaving through ordinary browsing.** Reading, opening pages, and typing into search boxes never ask, and the browser profile holds real logins. A hostile page can try to get the model to read private data and carry it to another site, and none of the ask-first categories catches that. Mitigations that stay in place: private and LAN addresses are blocked, the overlay is kept out of model screenshots, the window is visible, and the URLs the errand visited are listed in its tool result.
- **Accounts flagged as automated.** Sites may flag or limit an account used by an automated browser, and their terms may discourage robots. GoatCitadel does not hide that the browser is automated (no fingerprint spoofing or stealth plugins), and bot checks and captchas go to the operator, with one exception: the first bot check from a search engine's results page moves the errand to the next search engine with the same search instead of pausing. A check from an engine that already showed one, from any other page, or once every engine has shown one still goes to the operator.
- **Phone approvals.** Until the phone app update ships, the phone can see errand approvals and deny them (which ends the errand), but it cannot approve them. Approving happens in Chat or in an authorized channel. When the phone loads a waiting errand approval it gets the same plain line as a channel ("GoatCitadel wants to: ...") and a URL plus digest for the spotlight screenshot. The companion fetches that PNG separately; approval reads no longer inline base64. The image read rechecks the approval, its Chat session, PNG type, SHA256 and 4 MiB bound, with private, no-store responses. The Gateway side of signed phone approvals is built but switched off in shipped builds: once it is on, a phone approve or edit counts only with a signature from that phone's own approval key over that exact approval and decision (and, for an edit, the exact edited details; an approve can carry none), made within five minutes of the Gateway's clock, and each signed decision works once, even across a restart. Device access requests are never approved from the phone, and a phone reject cannot change the request or carry a note longer than 500 characters. Turning it on is a separate, small change that waits for the phone app release that passes its device proof.

The ordinary paired phone cannot start Chat turns or browser errands. The separately provisioned external session-control client has its own restricted send authority and is not a phone origin. A phone running Mission Control with operator credentials uses operator authority; a channel message sent from a handset remains a channel origin. Adding paired-phone initiation requires a separately reviewed authority contract and matching mobile-app work.

## Desktop errands

Desktop errands are off until the operator enables them in the setup wizard or Settings › Safety › Errands and files.
A run requires a supported local Windows deployment and a trusted native consent host. The operator
at the PC selects an app window and monitor for that run. The non-elevated helper admits the selected
window and its own menus and dialogs after verifying their process identity. Windows from other
processes stay masked, including when they overlap the selected app. An overlay indicates active
control. Physical input pauses the errand and invalidates the frame. Handing back control requires a
fresh frame. Monitor, geometry, or DPI changes can require a new errand. Esc stops the run.

The helper uses SendInput for a single classified action per model step and rechecks foreground
ownership and the inspected target. The approval gate asks before risky actions such as discarding a
draft, sending, buying, or changing settings. A refusal or stale target cannot authorize replacement
input. UAC, secure desktop, password fields, credential UI, and the lock screen require local
takeover. Clipboard access and blocked key combinations remain unavailable. Windows state can change
during dispatch, so desktop errands require a supervised, locally trusted session.

The approval record stores the app identifier, a classifier-generated action label and reason, Chat
linkage, and the before frame ID, monitor, DPI, and control lease. The decision records the operator
and timestamp. An approved step has a separate dispatch receipt for sent, refused, or unknown input.
The gateway attaches an after PNG only for a fresh frame on the same monitor and lease at the same DPI.
The receipt captures when that image is missing or inapplicable. App completion still needs its own
observation. Both PNGs use existing session-scoped attachments and store their SHA-256 digests. Channel
evidence is text-only. The paired phone uses the existing evidence permission for private screenshots.
Audit fields exclude typed strings, clipboard contents, and arbitrary window text.

### Live Notepad acceptance

Run the following in a throwaway Windows session and Gateway profile. Start the Gateway through the
Windows app so its launcher can register the local consent host. Use a paired owner phone or a separate
operator device to decide approvals while the Windows machine retains the selected app in focus.

1. Enable Desktop computer use in Settings and use a vision-capable Chat provider. Leave two disposable
   Notepad tabs unsaved. Run `node scripts/dev/desktop-errand-local-proof.mjs --gateway http://127.0.0.1:8787`
   against the scratch profile's loopback port. Set `GOATCITADEL_AUTH_TOKEN` in the environment if needed.
2. In Chat, ask for a desktop errand that types a synthetic marker in one scratch tab and discards only
   that tab. Select Notepad and the monitor locally. Verify typing runs without a step approval. Use
   handover to open the tab's discard dialog if prompted. With Notepad in front, press Ctrl+Alt+F12
   to hand back control. Verify the Notepad
   menu or dialog is visible and an overlapping window from another process stays masked.
3. Deny the discard and verify the tab stays open. Run the verifier with `--approval <id> --expect denied`.
   Repeat and approve the exact discard. Verify only that tab closes, then run the verifier with
   `--approval <id> --expect sent`. It checks both attachment hashes, Chat scope, and frame identities.
4. In separate runs, change focus during approval, take over using physical input, and stop with Esc.
   Verify the pending input does not replay. Where an approved step has a receipt, validate it with
   `--expect refused` or `--expect missing` as appropriate. Record overlay, handback, and stop
   observations alongside the attachment proof.

On December 5, 2026, an isolated Windows x64 source build and local model fixture verified physical
handback and received a fresh frame in one run. A separate run used the native picker with Notepad's
confirmation already open. The desktop driver inspected the focused **Don't save** button, the
Gateway requested approval for that exact action, and Windows sent one Enter after approval.
Only the disposable tab closed. A blank companion tab stayed open and the original file's SHA-256
stayed unchanged. The verifier replayed the action and matched the bytes of both private PNG
attachments to their recorded SHA-256 hashes. The selected app and its dialog were visible in the
frame and the surrounding desktop was masked.

Live denial, focus change during approval, Esc stop, packaged installation, and a paired-phone
approval were outside this run. The combined handback-to-discard sequence remained intermittent.

The follow-up live checks used the same Windows x64 source build and the two-tab Notepad fixture.

- Rejecting the inspected **Don't save** approval left the modified tab and its companion open.
  Approval replay matched the private before image by SHA-256 and contained no dispatch receipt.
- Moving keyboard focus from **Don't save** to **Cancel** while approval was pending made the old
  inspection unavailable. The Gateway withdrew the approval as system-stopped and replay contained
  no dispatch receipt. Both tabs stayed open.
- Pressing physical Esc while a discard approval was pending withdrew the approval, reported the
  errand stopped, and closed the native capture pipe. Notepad dismissed its confirmation and left
  the unsaved tab open. Replay matched the before image and contained no discard dispatch receipt.
  An earlier Esc during takeover also released native control. The Gateway labeled that paused-path
  exit as failed.

The original scratch file SHA-256 stayed unchanged across all three runs. Packaged installation
and approval from a paired phone were outside the live Windows source-build verification.
