// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ModelUsageEventRecord } from "@goatcitadel/contracts";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { formatAbsoluteTime } from "@goatcitadel/mission-control-shared/content/format";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "../../data/query-keys";
import { SpendCallsToCheck } from "./SpendCallsToCheck";

const api = vi.hoisted(() => ({ fetchUncheckedModelCalls: vi.fn(), recordModelCallOutcome: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/model-call-checks", () => api);
vi.mock("@goatcitadel/mission-control-shared/api/platform", () => ({
  fetchLlmConfig: vi.fn().mockResolvedValue({ providerConfigs: [{ providerId: "acme", label: "Acme" }] }),
  fetchLlmModels: vi.fn().mockResolvedValue({
    items: [
      { id: "small", label: "Small" },
      { id: "large", label: "Large" },
    ],
  }),
}));

const LONG_AGO = "2026-10-06T01:02:03.000Z";
const call = (eventId: string, overrides: Partial<ModelUsageEventRecord> = {}) =>
  ({
    eventId,
    effectiveProviderId: "acme",
    effectiveModelId: "small",
    startedAt: LONG_AGO,
    transportStatus: "dispatch_unknown",
    dispatchUncertaintyReason: "process_restart_before_transport_acceptance",
    ...overrides,
  }) as ModelUsageEventRecord;
/** The Gateway's open calls, which a saved answer takes one away from. */
let open: ModelUsageEventRecord[];
const response = () => ({ items: open, summary: { attemptCount: 0, uncertainDispatchCount: open.length } });
const refused = (status: number, message: string) =>
  new ApiRequestError(message, {
    kind: "http",
    method: "POST",
    path: "/reconcile",
    status,
    body: { error: message },
    bodyText: message,
  });

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
beforeEach(() => {
  open = [call("first"), call("second", { effectiveModelId: "large" })];
  api.fetchUncheckedModelCalls.mockReset().mockImplementation(async () => response());
  api.recordModelCallOutcome.mockReset().mockImplementation(async (_workspace: string, eventId: string) => {
    open = open.filter((item) => item.eventId !== eventId);
    return {};
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  client.clear();
});

const settle = async () => {
  for (let tick = 0; tick < 5; tick += 1)
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
};
async function render() {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <SpendCallsToCheck workspaceId="workspace-a" />
      </QueryClientProvider>,
    ),
  );
  await settle();
}
const text = () => container.textContent ?? "";
const button = (label: string, within: ParentNode = container) =>
  [...within.querySelectorAll("button")].find((element) => element.textContent?.trim() === label);
const row = (index: number) => container.querySelectorAll("li")[index]!;
async function press(target: HTMLElement | undefined) {
  target!.focus();
  await act(async () => target!.click());
  await settle();
}
async function answer(index: number, title: string, note: string) {
  await press(button("Say what happened", row(index)));
  const choice = [...row(index).querySelectorAll("label")].find((label) => label.textContent?.includes(title));
  await press(choice!.querySelector("input")!);
  const field = row(index).querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, note);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("model calls that may not have reached the provider", () => {
  it("shows nothing when there is nothing to check", async () => {
    open = [];
    await render();
    expect(api.fetchUncheckedModelCalls).toHaveBeenCalledWith("workspace-a", undefined);
    expect(container.innerHTML).toBe("");
  });

  it("shows the model, the exact time and what is known of each call", async () => {
    open = [
      call("first", { sessionId: "chat-1" }),
      call("second", { dispatchUncertaintyReason: "transport_acceptance_persistence_failed" }),
    ];
    await render();
    expect(container.querySelector("section")!.id).toBe("calls-to-check");
    expect(text()).toContain("can't tell whether these calls reached the provider");
    expect(row(0).textContent).toContain("Small · Acme");
    // The owner compares it with the provider's usage page, so "3 weeks ago" would not do.
    expect(row(0).querySelector("time")!.textContent).toBe(formatAbsoluteTime(LONG_AGO));
    expect(row(0).textContent).toContain("GoatCitadel stopped while this call was starting.");
    expect(row(0).querySelector("a")!.getAttribute("href")).toContain("sessionId=chat-1");
    expect(row(1).textContent).toContain("GoatCitadel couldn't save that this call had started, so it cancelled it.");
    expect(row(1).querySelector("a")).toBeNull();
    // Two calls can differ only by their time, so each button names its own call after the visible words.
    expect(button("Say what happened", row(0))!.getAttribute("aria-label")).toBe(
      `Say what happened: Small · Acme, ${formatAbsoluteTime(LONG_AGO)}`,
    );
  });

  it("says what each answer does to the totals and to today's background budget", async () => {
    open = [call("first", { startedAt: new Date().toISOString() })];
    await render();
    await press(button("Say what happened"));
    const effects = [...container.querySelectorAll("label")].slice(0, 3).map((label) => label.textContent);
    expect(effects).toEqual([
      "It never reached the providerIt no longer counts in your spend records. Background budget held for it is released.",
      "It reached the provider, but its usage is unknownIt counts as one call with an unknown cost, so spend totals stay a minimum. Background budget held for it stays held until the end of today (UTC).",
      "A newer call replaced itIt stays on record as unclear, so spend totals stay a minimum. Background budget held for it stays held until the end of today (UTC).",
    ]);
    expect(text()).toContain("You can't change your answer later.");
  });

  it("leaves the budget out for an earlier day, and says what a chat's answer means for learning", async () => {
    open = [call("first", { sessionId: "chat-1" })];
    await render();
    await press(button("Say what happened"));
    expect(text()).not.toContain("Background budget");
    // Other calls, or a switch, can still keep GoatCitadel from learning, so it promises no more than this call's part.
    expect(text()).toContain("It no longer keeps GoatCitadel from learning from its conversation.");
    expect(text()).toContain("It still keeps GoatCitadel from learning from its conversation.");
  });

  it("needs both an answer and a note, then saves them and moves on", async () => {
    await render();
    const totals = [["system", "spend-attempts", "workspace-a"], queryKeys.costs(), ["system", "settings-governed"]];
    for (const queryKey of totals) client.setQueryData(queryKey, {});
    await press(button("Say what happened", row(0)));
    expect(button("Save answer")!.disabled).toBe(true);
    await press(button("Say what happened", row(0)));
    expect(row(0).querySelector("form")!.closest("[hidden]")).not.toBeNull();

    await answer(0, "It never reached the provider", "  Nothing at that time on the usage page. ");
    expect(button("Save answer")!.disabled).toBe(false);
    await press(button("Save answer"));
    expect(api.recordModelCallOutcome).toHaveBeenCalledWith("workspace-a", "first", {
      reconciliation: "confirmed_not_dispatched",
      evidence: "Nothing at that time on the usage page.",
    });
    expect(container.querySelectorAll("li")).toHaveLength(1);
    expect(row(0).textContent).toContain("Large · Acme");
    // The pressed button left with its row, so focus moves to the result, which is how it is read out.
    expect(document.activeElement?.textContent).toBe("Saved. The call to Small · Acme never reached the provider.");
    for (const queryKey of totals) expect(client.getQueryState(queryKey)?.isInvalidated).toBe(true);
  });

  it("keeps what was filled in while the form is closed", async () => {
    await render();
    await answer(0, "It never reached the provider", "Nothing on the usage page.");
    await press(button("Say what happened", row(0)));
    expect(button("Say what happened", row(0))!.getAttribute("aria-expanded")).toBe("false");
    await press(button("Say what happened", row(0)));
    expect(row(0).querySelector("form")!.closest("[hidden]")).toBeNull();
    expect(row(0).querySelector("textarea")!.value).toBe("Nothing on the usage page.");
    expect(row(0).querySelector<HTMLInputElement>("input:checked")).not.toBeNull();
  });

  describe("and are more than one part of the list holds", () => {
    const parts: Record<string, () => object> = {
      first: () => ({ ...response(), items: open.slice(0, 1), nextCursor: "after-first" }),
      "after-first": () => ({ ...response(), items: open.slice(1) }),
    };
    beforeEach(() =>
      api.fetchUncheckedModelCalls.mockImplementation(async (_workspace: string, cursor = "first") => parts[cursor]!()),
    );
    const rows = () => [...container.querySelectorAll("li")].map((item) => item.querySelector("strong")!.textContent);

    it("shows the older ones on request, without an answer to the newer ones", async () => {
      await render();
      expect(rows()).toEqual(["Small · Acme"]);
      await press(button("Show older calls"));
      expect(rows()).toEqual(["Small · Acme", "Large · Acme"]);
      expect(button("Show older calls")).toBeUndefined();
      // The pressed button is gone, so focus moves to the first call it brought.
      expect(row(1).contains(document.activeElement)).toBe(true);
    });

    it("still offers older unchecked calls after the only loaded call is settled", async () => {
      api.fetchUncheckedModelCalls.mockImplementation(async (_workspace: string, cursor?: string) => ({
        ...response(),
        items: open.filter((call) => call.eventId === (cursor ? "second" : "first")),
        ...(cursor ? {} : { nextCursor: "after-first" }),
      }));
      await render();
      await answer(0, "It never reached the provider", "Nothing on the usage page.");
      await press(button("Save answer"));
      expect(rows()).toEqual([]);
      expect(container.textContent).not.toContain("Nothing else needs checking.");
      await press(button("Show older calls"));
      expect(rows()).toEqual(["Large · Acme"]);
    });

    it("offers the next page when the first page has a cursor and no calls", async () => {
      api.fetchUncheckedModelCalls.mockImplementation(async (_workspace: string, cursor?: string) =>
        cursor ? parts["after-first"]!() : { ...response(), items: [], nextCursor: "after-first" },
      );
      await render();
      expect(rows()).toEqual([]);
      await press(button("Show older calls"));
      expect(rows()).toEqual(["Large · Acme"]);
    });

    it("says so when the older ones can't be read, and keeps the newer ones", async () => {
      await render();
      api.fetchUncheckedModelCalls.mockRejectedValueOnce(refused(500, "broken"));
      await press(button("Show older calls"));
      expect(rows()).toEqual(["Small · Acme"]);
      const problem = "GoatCitadel couldn't read the older calls.";
      expect(document.activeElement?.textContent).toContain(problem);
      expect(text()).not.toContain("couldn't read which calls need checking");
      await press(button("Show older calls"));
      expect(rows()).toHaveLength(2);
      expect(text()).not.toContain(problem);
    });

    it("keeps saying that they are missing while the list is read again by itself", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        await render();
        api.fetchUncheckedModelCalls.mockRejectedValueOnce(refused(500, "broken"));
        await press(button("Show older calls"));
        const said = text();
        let answered: (value: unknown) => void = () => {};
        api.fetchUncheckedModelCalls.mockReturnValueOnce(new Promise((resolve) => (answered = resolve)));
        await act(async () => void vi.advanceTimersByTime(60_000));
        await settle();
        expect(text()).toBe(said);
        answered(parts.first!());
        await settle();
        expect(text()).toBe(said);
        expect(document.activeElement?.textContent).toContain("GoatCitadel couldn't read the older calls.");
      } finally {
        vi.useRealTimers();
      }
    });

    it("takes a settled call out of the part it is in", async () => {
      await render();
      await press(button("Show older calls"));
      let answered: (value: unknown) => void = () => {};
      await answer(1, "A newer call replaced it", "The chat shows a second try.");
      api.fetchUncheckedModelCalls.mockReturnValue(new Promise((resolve) => (answered = resolve)));
      await press(button("Save answer", row(1)));
      expect(rows()).toEqual(["Small · Acme"]);
      answered(response());
    });
  });

  it("reads the list again every minute while it is open", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      open = [];
      await render();
      open = [call("new")];
      await act(async () => void vi.advanceTimersByTime(60_000));
      await settle();
      expect(container.querySelectorAll("li")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the last result on screen when nothing is left to check", async () => {
    open = [call("only")];
    await render();
    await answer(0, "A newer call replaced it", "The chat shows a second try.");
    await press(button("Save answer"));
    expect(container.querySelector("li")).toBeNull();
    expect(document.activeElement?.textContent).toBe(
      "Saved. A newer call replaced the call to Small · Acme. Nothing else needs checking.",
    );
    expect(text()).not.toContain("these calls");
  });

  it("keeps the note and says why when it can't be saved", async () => {
    api.recordModelCallOutcome.mockRejectedValue(refused(400, "Leave keys, passwords and other secrets out."));
    await render();
    await answer(0, "It never reached the provider", "key sk-something");
    await press(button("Save answer"));
    expect(document.activeElement?.textContent).toBe("Leave keys, passwords and other secrets out.");
    expect(row(0).querySelector("textarea")!.value).toBe("key sk-something");
    expect(button("Save answer")!.disabled).toBe(false);
  });

  it("says so when the call was settled somewhere else in the meantime", async () => {
    api.recordModelCallOutcome.mockImplementation(async (_workspace: string, eventId: string) => {
      open = open.filter((item) => item.eventId !== eventId);
      throw refused(409, "Already settled.");
    });
    await render();
    await answer(0, "It never reached the provider", "Nothing on the usage page.");
    await press(button("Save answer"));
    expect(container.querySelectorAll("li")).toHaveLength(1);
    expect(document.activeElement?.textContent).toBe(
      "The call to Small · Acme was already settled somewhere else, so your answer wasn't saved.",
    );
  });

  it("does not pass off a failed read as nothing to check", async () => {
    api.fetchUncheckedModelCalls.mockRejectedValue(refused(500, "broken"));
    await render();
    expect(text()).toContain("GoatCitadel couldn't read which calls need checking.");
    api.fetchUncheckedModelCalls.mockImplementation(async () => response());
    await press(button("Try again"));
    expect(container.querySelectorAll("li")).toHaveLength(2);
  });
});
