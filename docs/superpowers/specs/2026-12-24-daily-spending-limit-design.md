# Daily spending limit

**Date:** 2026-12-24 · **Status:** Approved by the owner on 2026-12-24; build after goatcitadel/GoatCitadel#1016 merges

## What was found

The daily limit in the configuration (`budgets.dailyUsdHardCap`) does not stop Chat replies. This was tested on main at `c2e31048b` with a real Gateway and a fake server standing in for a priced OpenAI model. The limit was $1, and today's recorded cost was already $5. A normal Chat message still made two paid calls of $0.048: the reply, and the check for follow-ups after it. In the same test, the check used for Chat images refused.

- The limit is enforced for automatic background work and Chat images only.
- No screen shows it as a setting or lets the operator change it.
- Every new installation gets $50 from the example configuration, so the value does not say whether the operator chose it.

## Goals

- The operator can set a daily limit in dollars, of any amount, or none. None is the default.
- When it is reached, no new paid model call starts, in Chat or anywhere else, except one closing answer for a reply already working.
- Work already done in a reply is kept, and the reply says plainly why it stopped.

## Not included

- The limits of automatic background work. They stay as they are, and also obey the new limit.
- Limits per chat, per model or per month, and warnings before the limit.
- Limits on a goal. That is a separate design.

## Approaches

| Approach                                                                                      | Trade-off                                                                                        |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| **A. A new, empty setting, checked where every tracked model call is recorded** (recommended) | Covers replies, helpers, follow-ups and images alike. The old $50 never starts stopping replies. |
| B. Apply the existing limit to Chat                                                           | Less work, but it is the hardcoded $50 the owner ruled out.                                      |
| C. Check once when a Chat message is sent                                                     | Simple, but one long reply could go far past the limit.                                          |

## What the operator sees

Settings › Safety, above "Automatic background budget":

```text
Daily spending limit
No paid model calls start after today's cost reaches this amount.
Subscriptions and local models keep working.

Today: $3.20 · starts again at 4:00 PM
2 calls today have no known price and are not counted.
Live voice with OpenAI is not counted either.

Limit in US dollars   [        ]   Leave empty for no limit.
[ Save limit ]
```

In Chat, when the limit is reached:

```text
Today's spending limit is reached
$10.04 of $10 used. Raise or remove the limit, switch to a subscription
or local model, or continue after 4:00 PM.
[ Change limit ]
```

## How it works

**The setting.** A new optional `budgets.dailyUsdLimit`. It is saved, approved and audited like the automatic background budget. No screen ever set the old value, so an amount other than $50 in the configuration was typed by the operator. That amount becomes their limit until they save one in Settings. An untouched $50 does not.

**The check.** Every tracked model call, including images and video, writes a usage record just before it is sent (`prepareDispatch`). The limit adds a check at that step, before the record is written, that always runs. It compares today's recorded cost with the limit. At or above the limit, the call is refused and nothing is sent. A refused call is never retried, and never moved to another model by itself. If today's cost can't be read, paid calls are refused and the message says so.

**What counts.** Recorded cost from every part of GoatCitadel, by UTC day, as in the cost records today. Screens show when the day starts again in the operator's own time.

| Model                   | Counts toward the limit              | After the limit |
| ----------------------- | ------------------------------------ | --------------- |
| Metered, known price    | Yes                                  | Stops           |
| Metered, no known price | No, but the number of calls is shown | Stops           |
| Subscription            | No, it sends no bill per call        | Keeps working   |
| Local                   | No                                   | Keeps working   |

**A reply that reaches it partway.** It starts no more tool or model work. If it already has tool results, it may make one closing call to write up what it found and what is left. It ends as a partial answer that can be continued. If it has none, it shows only the message above.

**Going over.** The cost of a call is known only after it ends. Today's total can therefore go over by the calls already running, plus one closing answer for each reply that was working.

**Live voice with OpenAI** is a gap. It talks to OpenAI directly and its cost is not recorded today, so it can't count toward the limit. Once the limit is reached, a new live voice session does not start. One already running continues. Settings says that live voice is not counted.

**Chat images** use the new limit instead of the old $50.

## Order

After goatcitadel/GoatCitadel#1016, which adds the way a reply stops with its work kept. It is next to merge. This design uses that instead of building a second one. The goal limit in goatcitadel/GoatCitadel#1037 uses the same way.

## Proof

- The failing test that showed the gap passes, for the reply and for the follow-up check.
- The same test with no limit set, and with the untouched $50: the reply works as before.
- A reply that reaches the limit after a tool call: one closing answer, partial result, work kept, and it continues after the limit is raised.
- Helpers, image generation, a subscription, a local model, a model with no price, live voice, and costs that can't be read.
- Settings and the Chat message in a running Cockpit: light and dark, 375 px, keyboard and focus.

## Calls made here, not by the owner

- The limit covers all paid calls, not only Chat, so "daily limit" means what it says.
- Subscriptions neither count nor stop. A goal's own limit does count them, because it measures use, not money.
- One closing answer is allowed after the limit, so long work never ends without a write-up.
- Images stop obeying the hidden $50.
