// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CronReviewItem, CronReviewRetry } from "@goatcitadel/contracts";
import {
  dismissCronReviewQueueItem,
  fetchCronReviewQueue,
  retryCronReviewQueueItem,
} from "@goatcitadel/mission-control-shared/api/cron";
import { fetchSettings } from "@goatcitadel/mission-control-shared/api/settings";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { prepareReadyDialogFixture } from "../../../test/ready-dialog-fixture";
import { SchedulerReviewQueue } from "./SchedulerReviewQueue";

prepareReadyDialogFixture();

const preferences = vi.hoisted(() => ({ showTechnicalDetails: false }));
vi.mock("@goatcitadel/mission-control-shared/api/cron", () => ({
  dismissCronReviewQueueItem: vi.fn(),
  fetchCronReviewQueue: vi.fn(),
  retryCronReviewQueueItem: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/settings", () => ({ fetchSettings: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@goatcitadel/mission-control-shared/state/ui-preferences")>()),
  useUiPreferences: () => preferences,
}));

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;

beforeEach(() => {
  vi.resetAllMocks();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  preferences.showTechnicalDetails = false;
  act(() => root.unmount());
  client.clear();
  container.remove();
});

it("does not request the queue when the settings refresh fails, even though the cached flag was on", async () => {
  vi.mocked(fetchSettings).mockResolvedValue({ features: { cronReviewQueueV1Enabled: true } } as Awaited<
    ReturnType<typeof fetchSettings>
  >);
  vi.mocked(fetchCronReviewQueue).mockResolvedValue({ items: [] } as unknown as Awaited<
    ReturnType<typeof fetchCronReviewQueue>
  >);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <SchedulerReviewQueue />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(fetchCronReviewQueue).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(client.isFetching()).toBe(0));

  // The flag owner is now unavailable; react-query keeps the cached `true` alongside the error.
  vi.mocked(fetchSettings).mockRejectedValue(new Error("settings unavailable"));
  const refresh = await vi.waitFor(() => {
    const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (node) => node.textContent === "Refresh",
    );
    expect(button?.disabled).toBe(false);
    return button!;
  });
  await act(async () => refresh.click());
  await vi.waitFor(() => expect(fetchSettings).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(client.isFetching()).toBe(0));

  expect(fetchCronReviewQueue).toHaveBeenCalledTimes(1);
});

it("names a flagged run in plain words and keeps job and run ids out of the primary text", async () => {
  vi.mocked(fetchSettings).mockResolvedValue({ features: { cronReviewQueueV1Enabled: true } } as Awaited<
    ReturnType<typeof fetchSettings>
  >);
  vi.mocked(fetchCronReviewQueue).mockResolvedValue({
    items: [
      {
        itemId: "item-a",
        jobId: "job-nightly-7f3a",
        runId: "cron-run-9c1d",
        severity: "high",
        status: "open",
        summary: { trigger: "scheduled_due", childDurableRunId: "durable-1234", childDurableStatus: "dead_lettered" },
        createdAt: "2026-10-14T09:00:00.000Z",
        updatedAt: "2026-10-14T09:05:00.000Z",
      },
    ],
  } as unknown as Awaited<ReturnType<typeof fetchCronReviewQueue>>);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <SchedulerReviewQueue scheduleName={(jobId) => (jobId === "job-nightly-7f3a" ? "Nightly digest" : undefined)} />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(container.textContent).toContain("Nightly digest · On its schedule"));
  expect(container.textContent).toContain("High severity");
  expect(container.textContent).toContain("Needs review");
  expect(container.textContent).toContain("Child run: Failed · needs recovery.");
  for (const raw of ["job-nightly-7f3a", "cron-run-9c1d", "durable-1234", "open", "2026-10-14T"])
    expect(container.textContent).not.toContain(raw);
});

const reviewItem = (summary: Record<string, unknown>) => ({
  itemId: "item-b",
  jobId: "job-b",
  runId: "run-b",
  severity: "medium",
  status: "open",
  summary,
  createdAt: "2026-10-14T09:00:00.000Z",
  updatedAt: "2026-10-14T09:05:00.000Z",
});

it("names the trigger and profile of each review row with no underscore (U-GL-032)", async () => {
  vi.mocked(fetchSettings).mockResolvedValue({ features: { cronReviewQueueV1Enabled: true } } as never);
  vi.mocked(fetchCronReviewQueue).mockResolvedValue({
    items: [reviewItem({ trigger: "manual_run", profilePosture: "creator_profile_missing", childDurableRunId: "d-1" })],
  } as never);
  await renderQueue();
  await vi.waitFor(() => expect(container.textContent).toContain("Started by hand"));
  expect(container.textContent).toContain("Profile: Creator profile missing.");
  expect(container.textContent).not.toMatch(/_/);
});

it("shows an unknown trigger, profile or child state as Other with the raw value in technical details", async () => {
  preferences.showTechnicalDetails = true;
  vi.mocked(fetchSettings).mockResolvedValue({ features: { cronReviewQueueV1Enabled: true } } as never);
  vi.mocked(fetchCronReviewQueue).mockResolvedValue({
    items: [
      reviewItem({
        trigger: "brand_new_trigger",
        profilePosture: "brand_new_profile",
        childDurableRunId: "d-1",
        childDurableStatus: "brand_new_state",
      }),
    ],
  } as never);
  await renderQueue();
  await vi.waitFor(() => expect(container.textContent).toContain("Other trigger"));
  expect(container.textContent).toContain("Profile: Not described here.");
  expect(container.textContent).toContain("Child run: Another state.");
  const details = container.querySelector("details");
  expect(details?.textContent).toContain("brand_new_trigger");
  expect(details?.textContent).toContain("brand_new_profile");
  expect(details?.textContent).toContain("brand_new_state");
});

async function renderQueue() {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <SchedulerReviewQueue />
      </QueryClientProvider>,
    ),
  );
}
const switchLink = () =>
  [...container.querySelectorAll("a")].find((entry) => entry.textContent === "Turn it on in Settings › Advanced");
const hashOf = (link: Element | undefined) => new URL(link!.getAttribute("href")!, "http://cockpit.invalid").hash;

it("says scheduler review is off and links to its switch", async () => {
  vi.mocked(fetchSettings).mockResolvedValue({ revision: 2, features: { cronReviewQueueV1Enabled: false } } as never);
  await renderQueue();
  await vi.waitFor(() =>
    expect(container.textContent).toContain(
      "Scheduler review is turned off on this installation, so no review items can be shown.",
    ),
  );
  expect(hashOf(switchLink())).toBe("#feature-switch-scheduler-review");
  expect(fetchCronReviewQueue).not.toHaveBeenCalled();
});

it("links the switch when the Gateway refuses the queue because the feature is off", async () => {
  vi.mocked(fetchSettings).mockResolvedValue({ features: { cronReviewQueueV1Enabled: true } } as never);
  vi.mocked(fetchCronReviewQueue).mockRejectedValue(
    new ApiRequestError("off", {
      kind: "http",
      method: "GET",
      path: "/api/v1/cron/review-queue",
      status: 409,
      body: { code: "FEATURE_DISABLED", details: { flag: "cronReviewQueueV1Enabled" } },
    }),
  );
  await renderQueue();
  await vi.waitFor(() =>
    expect(container.textContent).toContain(
      "Scheduler review is turned off on this installation, so no review items can be shown.",
    ),
  );
  expect(hashOf(switchLink())).toBe("#feature-switch-scheduler-review");
});

it("does not blame the switch when a 409 is not about the feature being off", async () => {
  vi.mocked(fetchSettings).mockResolvedValue({ features: { cronReviewQueueV1Enabled: true } } as never);
  vi.mocked(fetchCronReviewQueue).mockRejectedValue(
    new ApiRequestError("conflict", {
      kind: "http",
      method: "GET",
      path: "/api/v1/cron/review-queue",
      status: 409,
      body: { code: "STATE_CONFLICT" },
    }),
  );
  await renderQueue();
  await vi.waitFor(() =>
    expect(container.textContent).toContain("Scheduler review is unavailable on this installation"),
  );
  expect(container.textContent).not.toContain("turned off");
  expect(switchLink()).toBeUndefined();
});

const NAMES: Record<string, string> = { digest: "Nightly digest", backup: "Weekly backup", report: "Cost report" };
const at = (minute: number) => `2026-10-14T09:${String(minute).padStart(2, "0")}:00.000Z`;
function queued(jobId: string, minute: number, overrides: Partial<CronReviewItem> = {}): CronReviewItem {
  return {
    itemId: `item-${jobId}`,
    jobId,
    runId: `run-${jobId}`,
    severity: "medium",
    status: "open",
    summary: { trigger: "run_failed", message: "The inbox was unavailable." },
    createdAt: at(minute),
    updatedAt: at(minute),
    ...overrides,
  };
}
const retryOf = (item: CronReviewItem, retry: Partial<CronReviewRetry> = {}): CronReviewRetry => ({
  runId: "run-retry",
  previousRunId: item.runId,
  startedAt: at(30),
  startedBy: "auth:owner-7f3a",
  ...retry,
});

/** The queue as the Gateway holds it: what a retry or a dismissal answers is what the next read shows, and first. */
async function renderItems(...items: CronReviewItem[]) {
  let saved = items;
  vi.mocked(fetchSettings).mockResolvedValue({ features: { cronReviewQueueV1Enabled: true } } as never);
  vi.mocked(fetchCronReviewQueue).mockImplementation(async () => ({ items: saved }));
  const save = (next: CronReviewItem) => {
    saved = [next, ...saved.filter((item) => item.itemId !== next.itemId)];
    return next;
  };
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <SchedulerReviewQueue scheduleName={(jobId) => NAMES[jobId]} />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(container.querySelector("li")).not.toBeNull());
  return { save };
}
const openRows = () => [...container.querySelectorAll<HTMLElement>("section > ul > li")];
const rowOf = (name: string) => openRows().find((row) => row.textContent?.includes(name));
const button = (name: string) =>
  [...container.querySelectorAll("button")].find(
    (entry) => (entry.getAttribute("aria-label") ?? entry.textContent) === name,
  );
const finished = () => container.querySelector<HTMLDetailsElement>("section > details");
const announced = () =>
  [...container.querySelectorAll('[role="status"], [role="alert"]')].map((node) => node.textContent);
const announcer = () => container.querySelector<HTMLElement>('[role="status"]')!;
/** Keyboard use: the pressed button has the focus. */
async function press(name: string) {
  const target = button(name)!;
  target.focus();
  await act(async () => target.click());
}

describe("retrying and dismissing", () => {
  it("lists what needs a person first and keeps finished runs behind a disclosure", async () => {
    await renderItems(
      queued("backup", 1, { status: "resolved", severity: "low", summary: { trigger: "scheduled_run" } }),
      queued("report", 2, { status: "ignored", dismissedAt: at(3), dismissedBy: "auth:owner-7f3a" }),
      queued("digest", 4),
    );
    expect(openRows().map((row) => row.textContent)).toEqual([expect.stringContaining("Nightly digest · Run failed")]);
    expect(rowOf("Nightly digest")!.textContent).toContain("The inbox was unavailable.");
    expect(finished()!.open).toBe(false);
    expect(finished()!.querySelector("summary")!.textContent).toBe("Finished and dismissed (2)");
    const done = [...finished()!.querySelectorAll("li")].map((row) => row.textContent);
    expect(done).toEqual([
      expect.stringMatching(/^Weekly backup · On its schedule.*Resolved/u),
      expect.stringMatching(/^Cost report · Run failed.*Dismissed/u),
    ]);
    expect(finished()!.querySelector("button")).toBeNull();
    expect(container.textContent).not.toContain("auth:owner-7f3a");
    expect(container.textContent).not.toContain("not offered here");
  });

  it("says that nothing needs attention when only finished runs are left", async () => {
    await renderItems(queued("backup", 1, { status: "resolved", summary: { trigger: "scheduled_run" } }));
    expect(openRows()).toEqual([]);
    expect(container.textContent).toContain("No scheduler review items need attention.");
    expect(finished()!.querySelector("summary")!.textContent).toBe("Finished and dismissed (1)");
  });

  it("runs the schedule again once, says how that run ended, and moves on to the next item", async () => {
    const digest = queued("digest", 4);
    const { save } = await renderItems(digest, queued("backup", 1));
    let finish!: () => void;
    vi.mocked(retryCronReviewQueueItem).mockImplementation(async () => {
      await new Promise<void>((resolve) => (finish = resolve));
      return save({
        ...digest,
        status: "resolved",
        resolvedAt: at(31),
        lastRetry: retryOf(digest, { settledAt: at(31), outcome: "completed" }),
      });
    });

    await press("Retry Nightly digest");
    const busy = button("Retrying…")!;
    expect(busy.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(busy);
    expect(button("Dismiss Nightly digest")!.disabled).toBe(true);
    // The queue may already say so before the request answers: the row and the focus stay where they are.
    save({ ...digest, status: "resolved" });
    await act(async () => client.refetchQueries());
    await act(async () => busy.click());
    expect(document.activeElement).toBe(busy);
    expect(retryCronReviewQueueItem).toHaveBeenCalledTimes(1);
    expect(retryCronReviewQueueItem).toHaveBeenCalledWith("item-digest");

    await act(async () => finish());
    await vi.waitFor(() => expect(openRows()).toHaveLength(1));
    expect(announced()).toEqual(["Nightly digest: The run finished. This item is resolved."]);
    expect(announcer().classList.contains("sr-only")).toBe(false);
    expect(finished()!.textContent).toContain("Nightly digest");
    await vi.waitFor(() => expect(document.activeElement).toBe(rowOf("Weekly backup")));
  });

  it("keeps the item, the new error and the focus in place when the run fails again", async () => {
    const backup = queued("backup", 1);
    const { save } = await renderItems(queued("digest", 4), backup);
    vi.mocked(retryCronReviewQueueItem).mockImplementation(async () =>
      save({
        ...backup,
        updatedAt: at(31),
        lastRetry: retryOf(backup, { settledAt: at(31), outcome: "failed", message: "The disk is full." }),
      }),
    );
    await press("Retry Weekly backup");
    await vi.waitFor(() => expect(announced()).toEqual(["Weekly backup: The run failed. The disk is full."]));
    expect(rowOf("Weekly backup")!.textContent).toContain("The inbox was unavailable.");
    expect(rowOf("Weekly backup")!.textContent).toMatch(/Retried .*\. The run failed\. The disk is full\./u);
    // The row shows it where the button is, so the line above the list is only read out.
    expect(announcer().classList.contains("sr-only")).toBe(true);
    // It is the newest change now, but it must not jump away under the pointer.
    expect(openRows().map((row) => row.querySelector("strong")!.textContent)).toEqual([
      "Nightly digest · Run failed",
      "Weekly backup · Run failed",
    ]);
    await vi.waitFor(() => expect(button("Retry Weekly backup")!.hasAttribute("aria-busy")).toBe(false));
    expect(document.activeElement).toBe(button("Retry Weekly backup"));
  });

  it("follows a retry that is still running, and says once when it ends", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    try {
      const digest = queued("digest", 4);
      const { save } = await renderItems(digest);
      const running = {
        ...digest,
        status: "retrying" as const,
        lastRetry: retryOf(digest, { childDurableRunId: "d/1" }),
      };
      vi.mocked(retryCronReviewQueueItem).mockImplementation(async () => save(running));
      await press("Retry Nightly digest");
      await act(async () => vi.advanceTimersByTimeAsync(100));
      const row = rowOf("Nightly digest")!;
      expect(row.textContent).toContain("Retrying");
      expect(row.querySelector("button")).toBeNull();
      expect(document.activeElement).toBe(row);
      const link = row.querySelector("a")!;
      expect(link.getAttribute("aria-label")).toBe("Open run of Nightly digest");
      expect(new URL(link.href, "http://cockpit.invalid").pathname).toBe("/work/runs/d%2F1");
      expect(announced()).toEqual(["Nightly digest: Running again now."]);

      // Nothing reports that a run began to wait, so the page looks again by itself.
      save({ ...running, lastRetry: { ...running.lastRetry, waiting: true } });
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(rowOf("Nightly digest")!.textContent).toContain("It is waiting. Open it to see what it needs.");

      save({
        ...digest,
        status: "resolved",
        lastRetry: { ...running.lastRetry, settledAt: at(40), outcome: "completed" },
      });
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(announced()).toEqual(["Nightly digest: The run finished. This item is resolved."]);
      // Nothing is running any more, so the page looks as seldom as the schedule list above it.
      const reads = vi.mocked(fetchCronReviewQueue).mock.calls.length;
      await act(async () => vi.advanceTimersByTimeAsync(50_000));
      expect(fetchCronReviewQueue).toHaveBeenCalledTimes(reads);
      await act(async () => vi.advanceTimersByTimeAsync(15_000));
      expect(fetchCronReviewQueue).toHaveBeenCalledTimes(reads + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers no retry that can't work, and says why", async () => {
    await renderItems(
      queued("digest", 4, { retryBlocked: "This schedule is paused. Resume it, then retry." }),
      queued("backup", 1, {
        severity: "high",
        summary: { trigger: "run_unconfirmed", message: "restart_after_inline_admission" },
        holdsSchedule: true,
      }),
    );
    expect(rowOf("Nightly digest")!.textContent).toContain("This schedule is paused. Resume it, then retry.");
    expect(button("Retry Nightly digest")).toBeUndefined();
    expect(button("Dismiss Nightly digest")).toBeDefined();
    const held = rowOf("Weekly backup")!.textContent;
    expect(held).toContain("Outcome unknown");
    expect(held).toContain("It isn't known whether this run finished.");
    expect(held).toContain("The schedule is on hold until you retry or dismiss this.");
    expect(held).not.toContain("restart_after_inline_admission");
    expect(button("Retry Weekly backup")).toBeDefined();
  });

  describe("a run whose outcome isn't known", () => {
    const backup = queued("backup", 1, { summary: { trigger: "run_unconfirmed" }, holdsSchedule: true });
    const dialog = () => document.querySelector('[role="dialog"]');
    const choose = async (name: string) => {
      const target = [...dialog()!.querySelectorAll("button")].find((entry) => entry.textContent === name)!;
      await act(async () => target.click());
    };

    it("is repeated only after a question that names the schedule and the risk", async () => {
      await renderItems(queued("digest", 4), backup);
      let finish!: () => void;
      vi.mocked(retryCronReviewQueueItem).mockImplementation(async () => {
        await new Promise<void>((resolve) => (finish = resolve));
        return { ...backup, status: "resolved" };
      });

      await press("Retry Weekly backup");
      expect(dialog()?.textContent).toContain("Run Weekly backup again?");
      expect(dialog()!.textContent).toContain(
        "It isn't known whether the earlier run finished. Running it again starts over, so anything it already did, such as sending a message, can happen twice.",
      );
      await choose("Cancel");
      expect(dialog()).toBeNull();
      expect(retryCronReviewQueueItem).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(document.activeElement).toBe(button("Retry Weekly backup")));

      await press("Retry Weekly backup");
      await choose("Run it again");
      expect(retryCronReviewQueueItem).toHaveBeenCalledExactlyOnceWith("item-backup");
      expect(dialog()).toBeNull();
      await vi.waitFor(() => expect(document.activeElement).toBe(button("Retrying…")));
      await act(async () => finish());
    });

    it.each([
      ["its schedule is no longer on hold", { summary: { trigger: "run_unconfirmed" } }],
      ["it is a retry's", { lastRetry: retryOf(backup, { settledAt: at(31), outcome: "unconfirmed" }) }],
    ] as const)("still brings up the question when %s", async (_case, overrides) => {
      await renderItems(queued("backup", 1, overrides));
      await press("Retry Weekly backup");
      expect(dialog()?.textContent).toContain("Run Weekly backup again?");
      expect(retryCronReviewQueueItem).not.toHaveBeenCalled();
    });

    it("is never repeated once the queue says it can't be, and the keyboard stays in the list", async () => {
      const { save } = await renderItems(queued("digest", 4), backup);
      await press("Retry Weekly backup");
      expect(dialog()).not.toBeNull();

      // Someone else dismissed it meanwhile.
      save({ ...backup, holdsSchedule: undefined, status: "ignored", dismissedAt: at(40), updatedAt: at(40) });
      await act(async () => client.refetchQueries());
      await vi.waitFor(() => expect(dialog()).toBeNull());
      expect(retryCronReviewQueueItem).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(document.activeElement).toBe(rowOf("Nightly digest")));
    });
  });

  it("shows why the Gateway refused, and what the queue says now", async () => {
    const digest = queued("digest", 4);
    const { save } = await renderItems(digest);
    vi.mocked(retryCronReviewQueueItem).mockImplementation(async () => {
      save({ ...digest, retryBlocked: "This schedule is paused. Resume it, then retry." });
      throw new ApiRequestError("API error 409", {
        kind: "http",
        method: "POST",
        path: "/api/v1/cron/review-queue/item-digest/retry",
        status: 409,
        body: { code: "STATE_CONFLICT", error: "This schedule is paused. Resume it, then retry." },
      });
    });
    await press("Retry Nightly digest");
    await vi.waitFor(() => expect(button("Retry Nightly digest")).toBeUndefined());
    expect(announced()).toEqual(["Nightly digest: This schedule is paused. Resume it, then retry."]);
    expect(rowOf("Nightly digest")!.textContent!.split("This schedule is paused.")).toHaveLength(2);
    // The button it was on is gone, so the keyboard keeps its place on the item.
    await vi.waitFor(() => expect(document.activeElement).toBe(rowOf("Nightly digest")));
  });

  it("does not ask for another try when the schedule may have run", async () => {
    await renderItems(queued("digest", 4));
    const reason = "The retry was started, but its result couldn't be read. Check this item before you retry it again.";
    vi.mocked(retryCronReviewQueueItem).mockRejectedValueOnce(
      new ApiRequestError("API error 503", {
        kind: "http",
        method: "POST",
        path: "/api/v1/cron/review-queue/item-digest/retry",
        status: 503,
        body: { code: "EXTERNAL_SERVICE_FAILED", error: reason, details: { mutationCommitted: true } },
      }),
    );
    await press("Retry Nightly digest");
    await vi.waitFor(() => expect(announced()).toEqual([`Nightly digest: ${reason}`]));
    expect(rowOf("Nightly digest")!.textContent).toContain(reason);
  });

  it("reads in the queue what happened when no answer came", async () => {
    const digest = queued("digest", 4);
    const { save } = await renderItems(digest, queued("backup", 1));
    const unanswered = new ApiRequestError("fetch failed", {
      kind: "network",
      method: "POST",
      path: "/api/v1/cron/review-queue/item-digest/retry",
    });
    vi.mocked(retryCronReviewQueueItem).mockRejectedValueOnce(unanswered);
    await press("Retry Nightly digest");
    await vi.waitFor(() =>
      expect(announced()).toEqual([
        "Nightly digest: Can't reach the GoatCitadel gateway. Check that it's running, then try again.",
      ]),
    );
    expect(document.activeElement).toBe(button("Retry Nightly digest"));
    // On a phone the line above the list can be off the screen, so the row says it too.
    expect(rowOf("Nightly digest")!.textContent).toContain("Can't reach the GoatCitadel gateway.");
    expect(rowOf("Weekly backup")!.textContent).not.toContain("Can't reach");
    expect(announcer().classList.contains("sr-only")).toBe(true);

    vi.mocked(retryCronReviewQueueItem).mockImplementationOnce(async () => {
      save({ ...digest, status: "retrying", runId: "run-retry", lastRetry: retryOf(digest), updatedAt: at(30) });
      throw unanswered;
    });
    await press("Retry Nightly digest");
    await vi.waitFor(() => expect(announced()).toEqual(["Nightly digest: Running again now."]));
    expect(button("Retry Nightly digest")).toBeUndefined();
    expect(rowOf("Nightly digest")!.textContent).not.toContain("Can't reach");
  });

  it("keeps the keyboard in the list when an item is handled somewhere else", async () => {
    const digest = queued("digest", 4);
    const { save } = await renderItems(digest, queued("backup", 1));
    button("Dismiss Nightly digest")!.focus();
    save({ ...digest, status: "ignored", dismissedAt: at(31) });
    await act(async () => client.refetchQueries());
    await vi.waitFor(() => expect(document.activeElement).toBe(rowOf("Weekly backup")));
    expect(announced()).toEqual([""]);
  });

  it("dismisses an item, says so, and keeps it under finished", async () => {
    preferences.showTechnicalDetails = true;
    const digest = queued("digest", 4);
    const { save } = await renderItems(digest);
    vi.mocked(dismissCronReviewQueueItem).mockImplementation(async () =>
      save({ ...digest, status: "ignored", dismissedAt: at(31), dismissedBy: "auth:owner-7f3a", updatedAt: at(31) }),
    );
    await press("Dismiss Nightly digest");
    await vi.waitFor(() => expect(openRows()).toEqual([]));
    expect(dismissCronReviewQueueItem).toHaveBeenCalledWith("item-digest");
    expect(retryCronReviewQueueItem).not.toHaveBeenCalled();
    expect(announced()).toEqual(["Nightly digest: Dismissed."]);
    const row = finished()!.querySelector("li")!;
    expect(row.textContent).toContain("The inbox was unavailable.");
    expect(row.querySelector("details")!.textContent).toContain("Dismissed by: auth:owner-7f3a");
    // No open item is left to go to, so the keyboard goes to the list that holds this one now.
    await vi.waitFor(() => expect(document.activeElement).toBe(finished()!.querySelector("summary")));
  });

  it("says in plain words how a scheduled command failed, the first time and on a retry", async () => {
    const recorded = (details: string) => `no_agent cron job failed: job-digest (${details}`;
    const digest = queued("digest", 4, {
      summary: {
        trigger: "run_failed",
        message: recorded("exitCode=1, timedOut=false) stderr: 3 links no longer work"),
      },
    });
    await renderItems({
      ...digest,
      lastRetry: retryOf(digest, {
        settledAt: at(31),
        outcome: "failed",
        message: recorded("exitCode=null, timedOut=true)"),
      }),
    });
    const row = rowOf("Nightly digest")!.textContent;
    expect(row).toContain("The command ended with exit code 1. It printed: 3 links no longer work");
    expect(row).toContain("The run failed. The command took too long and was stopped.");
    expect(row).not.toMatch(/no_agent|exitCode|timedOut|stderr|job-digest/u);
  });

  it("says what a check or an update review found", async () => {
    await renderItems(
      queued("digest", 4, {
        summary: { trigger: "watchdog", checkId: "runtime_health", summary: "One worker is stuck." },
      }),
      queued("report", 1, {
        summary: { trigger: "manual_run", outdatedDependencyCount: 3, changedSkillSourceCount: 1, warningCount: 0 },
        diff: { type: "update_review_daily" },
      }),
    );
    expect(rowOf("Nightly digest")!.textContent).toContain("One worker is stuck.");
    expect(rowOf("Cost report")!.textContent).toContain("Found 3 outdated dependencies and 1 changed skill source.");
  });
});
