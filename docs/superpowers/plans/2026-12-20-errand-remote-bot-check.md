# Errand bot checks: clear them from your phone — Plan

**Goal** — When a browser errand pauses on a bot check, the operator can see the errand's page and clear the check from
their phone (tap, drag, or press and hold), then hand the errand back, without being at the PC.

**Boundary** — The operator's own finger is relayed; nothing solves or holds on its own. The errand model gets no new
tool, its prompt still says "hand over on a bot check", and remote input is accepted only while the errand is paused
on `bot_check`. No stealth or fingerprint changes to the errand browser.

## What exists today

- `hand_over` with reason `bot_check` → `BrowserErrandService.waitForHandBack` sets `waiting_on_you` +
  `handOverReason: "bot_check"`, draws the overlay, sends "GoatCitadel needs you at the PC. The errand is paused."
  (`errand-channel-notices.ts`). Only the in-window overlay's Hand back (`onOverlayEvent` → `hand_back`) resumes it.
- Routes `apps/gateway/src/routes/browser-errands.ts`: status by tool run, `finish`, `stop` — all `operatorOnly`.
- The paired phone already gets a spotlight screenshot for errand approvals (`errand-phone-approval-view.ts`, served by
  `/api/v1/approvals/:id/errand-screenshot`). That's a still image, not a live view.
- **Profile (suggestion 2): already done.** Every errand launches `launchPersistentContext` on one shared profile,
  `<dataDir>/browser-errands/profile` (`browserErrandProfileDir`), guarded by a profile lock. Cookies set by a cleared
  check persist across errands. Only a live check remains (step 6). Chat's non-errand browser tools keep their own
  `storageState` sessions and do not share this profile; out of scope.

## Design

### Gateway (this repo)

New routes on `browser-errands.ts`, all refused with 409 unless the errand is `waiting_on_you` with
`handOverReason === "bot_check"`:

| Route | Does |
|---|---|
| `GET /api/v1/browser-errands/:errandId/remote/screen` | Fresh JPEG of the errand page (viewport size in headers). Rate-limited (~4/s). |
| `POST /api/v1/browser-errands/:errandId/remote/pointer` | `{ type: "down" \| "move" \| "up" \| "tap", x, y }` in viewport pixels. Clamped to the viewport. |
| `POST /api/v1/browser-errands/:errandId/remote/hand-back` | Same effect as the overlay's Hand back. |

Pointer relay (new, `errand-remote-pointer.ts` in `browser-errands/`, uses `ErrandBrowserSession` mouse):

- `down` presses and **keeps holding** until `up` — the hold lasts as long as the operator's finger does, so a 3–4 s
  "press and hold" check (as seen on Walmart) works with no special case. `move` while down = drag (slider checks).
- Safety release: auto `up` after 20 s held, on a missing heartbeat (phone sends `move`/keep-alive every ≤1 s while
  holding; 3 s silence releases), on Stop, on Hand back, or when the pause ends.
- One pointer at a time; a `down` while held is refused. No keyboard in v1.
- Every accepted input is logged on the errand's progress trail ("You pressed and held on the page for 3.8 s") and in
  the audit log with the actor id.
- A remote Hand back counts the pause time the same way as the overlay one, and bumps nothing else; the model looks at
  a fresh screenshot on resume as today.

Auth: same principal rules as `operatorOnly` plus the paired companion's signed requests (reuse whatever
`approvals.ts` accepts for the companion's errand screenshot read — confirm in step 1).

Channel notice copy for `bot_check`: "GoatCitadel hit a bot check. Clear it from the errand card on your phone or at
the PC." (sign-in copy unchanged.)

### Phone surface

Recommended first: the errand card in Mission Control (`ChatBrowserErrandCard.tsx`), which already shows
`handOverReason`. While paused on a bot check it gets a **Clear it here** panel: the live page image (refresh ~3/s,
faster while a finger is down), touch/mouse relayed as pointer events, a held-time readout, and **Hand back** /
**Stop**. Works from a phone browser that can reach Mission Control and from any second screen.

Then (separate repo, follow-up): the Android companion gets the same panel against the same routes.

Mockup before implementation (repo rule): card states — paused (collapsed), panel open, finger held (with timer),
check cleared → Hand back emphasized, refused/expired.

## Steps

1. **Auth + plumbing.** Confirm how the companion authenticates on `approvals.ts`; add the three routes with zod
   schemas, the 409 gate, rate limits. Tests: gate refuses in `running` / `taken_over` / `sign_in` / finished; clamp;
   rate limit. (`apps/gateway/src/routes/browser-errands.test.ts`)
2. **Pointer relay.** `errand-remote-pointer.ts` with down/move/up/tap, heartbeat, 20 s cap, release on Stop/Hand
   back/pause end. Tests with fake timers for the hold lifetime and every release path; an `ErrandBrowserSession`
   fake records mouse calls. Add mouse down/move/up to the session interface in
   `packages/policy-engine/src/errand-browser/` if not already exposed.
3. **Remote Hand back.** Factor the overlay `hand_back` branch in `onOverlayEvent` into one method both paths call;
   test that pause time, `takeovers`, and the stale-batch guard behave the same from either.
4. **Notice copy + progress trail lines.** Update `errand-channel-notices.ts` and its tests.
5. **Mission Control panel.** Mockup first → user OK → build in `ChatBrowserErrandCard.tsx` (pointer events,
   `touch-action: none`, image refresh loop that stops when the pause ends). Unit tests + rendered check at phone
   width (375) and desktop, keyboard focus on Hand back/Stop, reduced motion.
6. **Live checks.** (a) Run an errand to a page with a press-and-hold check, clear it from a phone browser, hand back,
   errand continues. (b) Profile persistence: next errand to the same site within the cookie lifetime shows no check.
7. **Lanes:** focused gateway + policy-engine + mc-next tests, `pnpm typecheck`, `pnpm verify:gateway:async-boundary`,
   `pnpm verify:fast`, `git diff --check`.

## Out of scope / follow-ups

- Android companion panel (separate repo).
- Remote keyboard (needed only for sign-in pauses; credentials rules make this its own design).
- Logging which domains wall errands (suggestion 6 from the review).
