// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ChatPlanLimitRetryRecord, ChatThreadTurnRecord } from "@goatcitadel/contracts";
import { formatAbsoluteTime, formatClockTime } from "@goatcitadel/mission-control-shared/content/format";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatPlanLimitCard } from "./ChatPlanLimitCard";

const api = vi.hoisted(() => ({
  fetchPlanLimitRetry: vi.fn(),
  schedulePlanLimitRetry: vi.fn(),
  cancelPlanLimitRetry: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/chat", () => api);
vi.mock("../../data/use-model-label", () => ({ useProviderLabelLookup: () => () => undefined }));

const NOW = new Date(2026, 11, 23, 12).getTime();
const RESET = new Date(2026, 11, 23, 15).toISOString();
const CLOCK = formatClockTime(RESET);
const HOUR = 60 * 60_000;
const waiting: ChatPlanLimitRetryRecord = {
  sessionId: "s1",
  turnId: "t1",
  retryAt: RESET,
  createdAt: new Date(NOW).toISOString(),
  status: "waiting",
};

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(NOW);
  api.fetchPlanLimitRetry.mockReset().mockResolvedValue({ item: null });
  api.schedulePlanLimitRetry.mockReset().mockResolvedValue({ item: waiting });
  api.cancelPlanLimitRetry.mockReset().mockResolvedValue({ item: null });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  client.clear();
  vi.useRealTimers();
});

function turn(planLimit: { resetsAt?: string }, toolRuns: unknown[] = []): ChatThreadTurnRecord {
  return {
    turnId: "t1",
    toolRuns,
    trace: {
      sessionId: "s1",
      turnId: "t1",
      status: "failed",
      routing: { effectiveProviderId: "openai-codex" },
      failure: { failureClass: "provider_rate_limited", message: "limit", retryable: true, planLimit },
    },
  } as unknown as ChatThreadTurnRecord;
}
const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(5)));
async function render(value: ChatThreadTurnRecord, props: { actionable?: boolean; onChooseModel?: () => void } = {}) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <ChatPlanLimitCard turn={value} actionable={props.actionable ?? true} onChooseModel={props.onChooseModel} />
      </QueryClientProvider>,
    ),
  );
  await settle();
}
const buttons = () => [...document.querySelectorAll("button")];
const button = (label: string) => buttons().find((item) => item.textContent?.startsWith(label));
async function press(label: string) {
  await act(async () => button(label)!.click());
  await settle();
}

describe("ChatPlanLimitCard", () => {
  it("names the plan and its reset, and offers both ways on", async () => {
    const onChooseModel = vi.fn();
    await render(turn({ resetsAt: RESET }), { onChooseModel });
    expect(container.textContent).toContain("You've reached your plan's limit");
    expect(container.textContent).toContain(`ChatGPT plan. It resets today at ${CLOCK}.`);
    expect(button("Try again at ")).toBeDefined();
    await press("Choose another model");
    expect(onChooseModel).toHaveBeenCalledTimes(1);
  });

  it("hands the retry to the Gateway, says so, and takes it back, keeping focus on the button", async () => {
    await render(turn({ resetsAt: RESET }));
    await press("Try again at ");
    expect(api.schedulePlanLimitRetry).toHaveBeenCalledWith("s1", "t1");
    expect(container.textContent).toContain(`Trying again at ${CLOCK}`);
    expect(container.textContent).toContain("You can close this chat. GoatCitadel needs to be running.");
    expect(document.activeElement).toBe(button("Cancel"));

    await press("Cancel");
    expect(api.cancelPlanLimitRetry).toHaveBeenCalledWith("s1");
    expect(container.textContent).toContain("You've reached your plan's limit");
    expect(document.activeElement).toBe(button("Try again at "));
  });

  it("shows a retry that is already waiting, and ignores one for another answer", async () => {
    api.fetchPlanLimitRetry.mockResolvedValue({ item: waiting });
    await render(turn({ resetsAt: RESET }));
    expect(container.textContent).toContain("Trying again at");
    client.setQueryData(["chat", "plan-limit-retry", "s1"], { item: { ...waiting, turnId: "t0" } });
    await settle();
    expect(container.textContent).toContain("You've reached your plan's limit");
  });

  it("offers no timed retry without a reset time", async () => {
    await render(turn({}), { onChooseModel: vi.fn() });
    expect(container.textContent).toContain("ChatGPT plan. It didn't say when it resets.");
    expect(buttons().map((item) => item.textContent)).toEqual(["Choose another model"]);
    expect(api.fetchPlanLimitRetry).not.toHaveBeenCalled();
  });

  it("stops offering the timed retry once the limit has reset", async () => {
    await render(turn({ resetsAt: RESET }));
    await act(async () => void (await vi.advanceTimersByTimeAsync(3 * 60 * 60_000 + 1_000)));
    expect(container.textContent).toContain("It was due to reset today at");
    expect(button("Try again")).toBeUndefined();
  });

  it("says when the retry could not start", async () => {
    vi.setSystemTime(NOW + 4 * 60 * 60_000);
    api.fetchPlanLimitRetry.mockResolvedValue({ item: { ...waiting, status: "failed" } });
    await render(turn({ resetsAt: RESET }));
    expect(container.textContent).toMatch(/The retry set for today at .* couldn't start\. Use Retry below\./);
  });

  it("asks first when the answer's tools may have changed things", async () => {
    await render(turn({ resetsAt: RESET }, [{ toolRunId: "r1", toolName: "gmail.send", status: "executed" }]));
    await press("Try again at ");
    expect(api.schedulePlanLimitRetry).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(button("Retry answer")).toBeDefined());
    expect(document.body.textContent).toContain("1 tool in this answer may change things outside the chat.");
    await press("Retry answer");
    expect(api.schedulePlanLimitRetry).toHaveBeenCalledTimes(1);
  });

  it("announces why the retry was not set", async () => {
    api.schedulePlanLimitRetry.mockRejectedValue(new Error("offline"));
    await render(turn({ resetsAt: RESET }));
    await press("Try again at ");
    expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy();
    expect(button("Try again at ")).toBeDefined();
  });

  it("stops promising a retry once a newer message follows", async () => {
    await render(turn({ resetsAt: RESET }));
    await press("Try again at ");
    await render(turn({ resetsAt: RESET }), { actionable: false });
    expect(container.textContent).not.toContain("Trying again");
    expect(container.textContent).toContain("You've reached your plan's limit");
  });

  it("checks again what is waiting when a cancel comes too late", async () => {
    api.fetchPlanLimitRetry.mockResolvedValueOnce({ item: waiting });
    api.cancelPlanLimitRetry.mockRejectedValue(new Error("already started"));
    await render(turn({ resetsAt: RESET }));
    await press("Cancel");
    expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy();
    expect(api.fetchPlanLimitRetry).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain("Trying again");
  });

  it("gives the full date and time behind the short one", async () => {
    await render(turn({ resetsAt: RESET }));
    const time = container.querySelector("time");
    expect(time?.getAttribute("title")).toBe(formatAbsoluteTime(RESET));
    expect(time?.getAttribute("datetime")).toBe(RESET);
  });

  it("changes the day at midnight, before and after the reset", async () => {
    await render(turn({ resetsAt: new Date(2026, 11, 24, 12).toISOString() }));
    expect(container.textContent).toContain("It resets tomorrow at");
    await act(async () => void (await vi.advanceTimersByTimeAsync(12 * HOUR + 1_000)));
    expect(container.textContent).toContain("It resets today at");
    await act(async () => void (await vi.advanceTimersByTimeAsync(12 * HOUR)));
    expect(container.textContent).toContain("It was due to reset today at");
    await act(async () => void (await vi.advanceTimersByTimeAsync(12 * HOUR)));
    expect(container.textContent).toContain("It was due to reset yesterday at");
  });

  it("does not take a failed lookup for no retry, and checks again when asked", async () => {
    api.fetchPlanLimitRetry.mockRejectedValue(new Error("offline"));
    await render(turn({ resetsAt: RESET }), { onChooseModel: vi.fn() });
    expect(button("Try again at ")).toBeUndefined();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Couldn't check");
    api.fetchPlanLimitRetry.mockResolvedValue({ item: waiting });
    await press("Check again");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain("Trying again at");
    expect(document.activeElement).toBe(button("Cancel"));
  });

  it("keeps focus in the card when a cancel leaves no retry to offer", async () => {
    vi.setSystemTime(NOW + 3 * HOUR + 5_000);
    api.fetchPlanLimitRetry.mockResolvedValue({ item: waiting });
    await render(turn({ resetsAt: RESET }));
    await press("Cancel");
    expect(buttons()).toEqual([]);
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.textContent).toContain("It was due to reset today at");
  });

  it("only explains an older answer", async () => {
    await render(turn({ resetsAt: RESET }), { actionable: false, onChooseModel: vi.fn() });
    expect(container.textContent).toContain("ChatGPT plan");
    expect(buttons()).toEqual([]);
    expect(api.fetchPlanLimitRetry).not.toHaveBeenCalled();
  });
});
