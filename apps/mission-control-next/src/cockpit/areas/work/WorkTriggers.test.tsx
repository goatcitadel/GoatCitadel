// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { TriggerManagementResponse } from "@goatcitadel/contracts";
import {
  notifyGatewayAccessChanged,
  setGatewayCallerScope,
} from "@goatcitadel/mission-control-shared/api/access-scope";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { fetchGatewayCurrentAccess } from "@goatcitadel/mission-control-shared/api/shell-client";
import {
  createTrigger,
  fetchTriggers,
  fetchTriggerTestReceipt,
  rebindGmailTrigger,
  rotateTriggerSecret,
  sendTriggerTest,
} from "@goatcitadel/mission-control-shared/api/triggers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { preloadCockpitDialogRuntime } from "../../ui/Dialog";
import { WorkTriggers } from "./WorkTriggers";

vi.mock("../settings/feature-switches", () => ({ useFeatureSwitchOn: () => true }));
vi.mock("@goatcitadel/mission-control-shared/api/shell-client", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  fetchGatewayCurrentAccess: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/triggers", () => ({
  createTrigger: vi.fn(),
  fetchTriggers: vi.fn(),
  fetchTriggerTestReceipt: vi.fn(),
  rebindGmailTrigger: vi.fn(),
  rotateTriggerSecret: vi.fn(),
  sendTriggerTest: vi.fn(),
}));

const workspaceId = "workspace";
const queryKey = ["cockpit-work-triggers", workspaceId];
const operator = {
  actorId: "triggers-test-operator",
  actorSource: "token",
  operatorAccess: true,
  readStatusScope: "operator",
} as const;
const webhook = {
  triggerId: "wh",
  jobId: "job",
  jobName: "Digest",
  kind: "webhook",
  enabled: true,
  dailyRunCap: 5,
  revision: 1,
} as const;
const gmail = {
  ...webhook,
  triggerId: "mail",
  jobName: "Gmail digest",
  kind: "gmail",
  gmail: { labelId: "INBOX", includeFullContent: false, lastDeliveryGapAt: "2026-12-02T00:00:00Z" },
} as const;
const fixture: TriggerManagementResponse = {
  triggers: [webhook, gmail],
  jobs: [{ jobId: "job", name: "Digest", revision: 2 }],
  gmailConnections: [{ connectionId: "gmail-main", label: "Gmail", revision: "4".repeat(64) }],
  deliveries: [],
};

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
let current: TriggerManagementResponse;

beforeEach(async () => {
  vi.resetAllMocks();
  setGatewayCallerScope(operator.actorId);
  await preloadCockpitDialogRuntime();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  current = fixture;
  vi.mocked(fetchTriggers).mockImplementation(async () => current);
  vi.mocked(fetchGatewayCurrentAccess).mockResolvedValue(operator);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render();
  await vi.waitFor(() => expect(container.textContent).toContain("Gmail digest"));
});

afterEach(() => {
  act(() => root.unmount());
  setGatewayCallerScope("");
  client.clear();
  container.remove();
});

async function render(show = true) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        {show ? <WorkTriggers workspaceId={workspaceId} /> : null}
      </QueryClientProvider>,
    ),
  );
}

function dialog() {
  const element = document.body.querySelector<HTMLElement>('[role="dialog"]');
  expect(element).toBeTruthy();
  return element!;
}

function findButton(name: string, within: HTMLElement) {
  return vi.waitFor(() => {
    const button = Array.from(within.querySelectorAll("button")).find(
      (node) => (node.getAttribute("aria-label") ?? node.textContent)?.trim() === name,
    );
    expect(button, name).toBeTruthy();
    return button!;
  });
}

async function click(name: string, within: HTMLElement) {
  const button = await findButton(name, within);
  await vi.waitFor(() => expect(button.disabled).toBe(false));
  await act(async () => button.click());
}

function select(label: string, within = dialog()) {
  const element = Array.from(within.querySelectorAll("select")).find(
    (node) => node.labels?.[0]?.textContent?.includes(label) || node.getAttribute("aria-label") === label,
  );
  expect(element, label).toBeTruthy();
  return element!;
}

async function choose(label: string, value: string, within = dialog()) {
  const element = select(label, within);
  await act(async () => {
    element.value = value;
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function search(value: string, within: HTMLElement) {
  const input = within.querySelector<HTMLInputElement>('input[type="search"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const searchButton = Array.from(input.form!.querySelectorAll("button")).find(
    (node) => node.textContent === "Search",
  )!;
  await act(async () => searchButton.click());
}

async function refresh(next: TriggerManagementResponse) {
  current = next;
  await act(async () => {
    await client.invalidateQueries({ queryKey });
  });
}

function conflict() {
  return new ApiRequestError("Conflict", {
    kind: "http",
    method: "POST",
    path: "/triggers",
    status: 409,
    body: { code: "TRIGGER_REVISION_CONFLICT" },
  });
}

function unresolvedAttempt() {
  return new ApiRequestError("The request is still in progress", {
    kind: "http",
    method: "POST",
    path: "/triggers",
    status: 409,
  });
}

it("clears a changed job selection and requires the operator to review the new version", async () => {
  vi.mocked(createTrigger).mockResolvedValue({ trigger: webhook });
  await click("Create trigger", container);
  await choose("Reviewed job", "job");
  expect((await findButton("Create trigger", dialog())).disabled).toBe(false);
  await refresh({ ...fixture, jobs: [{ ...fixture.jobs[0]!, revision: 3 }] });
  await vi.waitFor(() => expect(select("Reviewed job").value).toBe(""));
  expect((await findButton("Create trigger", dialog())).disabled).toBe(true);
  expect(createTrigger).not.toHaveBeenCalled();
  await choose("Reviewed job", "job");
  await click("Create trigger", dialog());
  expect(createTrigger).toHaveBeenCalledWith(
    workspaceId,
    expect.objectContaining({ jobId: "job", expectedJobRevision: 3 }),
  );
});

it("drops a stale confirmation after a conflict and starts a fresh review before any retry", async () => {
  vi.mocked(rotateTriggerSecret).mockRejectedValueOnce(conflict()).mockResolvedValueOnce({ trigger: webhook });
  await click("Manage: Digest", container);
  await click("Rotate secret", dialog());
  current = { ...fixture, triggers: [{ ...webhook, revision: 2 }, gmail] };
  await click("Rotate secret", dialog());
  await vi.waitFor(() => expect(dialog().textContent).toContain("Close this dialog"));
  expect(rotateTriggerSecret).toHaveBeenCalledTimes(1);
  expect(Array.from(dialog().querySelectorAll("button")).some((node) => node.textContent === "Rotate secret")).toBe(
    false,
  );
  await click("Close", dialog());
  await click("Manage: Digest", container);
  await click("Rotate secret", dialog());
  await click("Rotate secret", dialog());
  expect(vi.mocked(rotateTriggerSecret).mock.calls).toEqual([
    [workspaceId, webhook.triggerId, 1],
    [workspaceId, webhook.triggerId, 2],
  ]);
});

it("reconciles the same uncertain test after leaving the page even if its trigger changed", async () => {
  const receipt = {
    triggerId: webhook.triggerId,
    deliveryId: "receipt",
    receivedAt: "2026-12-02T00:00:00Z",
    outcome: "accepted",
    test: true,
  } as const;
  vi.mocked(sendTriggerTest)
    .mockRejectedValueOnce(new TypeError("Network request failed"))
    .mockRejectedValueOnce(unresolvedAttempt())
    .mockResolvedValue(receipt);
  vi.mocked(fetchTriggerTestReceipt)
    .mockResolvedValueOnce({ type: "missing" })
    .mockResolvedValueOnce({ type: "found", receipt });
  await click("Send test event: Digest", container);
  await click("Send test event", dialog());
  await vi.waitFor(() => expect(dialog().textContent).toContain("The outcome is still unknown"));
  await click("Cancel", dialog());
  await render(false);
  await render();
  await refresh({ ...fixture, triggers: [{ ...webhook, revision: 2, enabled: false }, gmail] });
  await click("Check test result: Digest", container);
  await click("Check test result", dialog());
  await vi.waitFor(() => expect(dialog().textContent).toContain("The outcome is still unknown"));
  expect((await findButton("Check test result: Digest", container)).textContent).toBe("Check test result");
  await click("Check test result", dialog());
  const calls = vi.mocked(sendTriggerTest).mock.calls;
  expect(calls).toHaveLength(2);
  expect(calls[0]).toEqual([workspaceId, webhook.triggerId, 1, expect.any(String)]);
  expect(calls[1]).toEqual(calls[0]);
  expect(vi.mocked(fetchTriggerTestReceipt).mock.calls).toEqual([
    [workspaceId, webhook.triggerId, calls[0]![3]],
    [workspaceId, webhook.triggerId, calls[0]![3]],
  ]);
  await vi.waitFor(() => expect(container.textContent).toContain("Test event accepted"));
  expect((await findButton("Send test event: Digest", container)).disabled).toBe(true);
  await refresh({ ...fixture, triggers: [{ ...webhook, revision: 3 }, gmail] });
  await click("Send test event: Digest", container);
  await click("Send test event", dialog());
  expect(calls[2]).toEqual([workspaceId, webhook.triggerId, 3, expect.any(String)]);
  expect(calls[2]![3]).not.toBe(calls[0]![3]);
});

it("hides an unresolved test until the same operator is verified again", async () => {
  vi.mocked(sendTriggerTest).mockRejectedValueOnce(new TypeError("Network request failed"));
  await click("Send test event: Digest", container);
  await click("Send test event", dialog());
  await vi.waitFor(() => expect(dialog().textContent).toContain("The outcome is still unknown"));
  await click("Cancel", dialog());
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["cockpit-trigger-test-caller"] });
  });
  expect((await findButton("Check test result: Digest", container)).disabled).toBe(false);
  vi.mocked(fetchGatewayCurrentAccess).mockImplementationOnce(() => new Promise(() => {}));
  await act(async () => notifyGatewayAccessChanged(false));
  expect((await findButton("Send test event: Digest", container)).disabled).toBe(true);
  vi.mocked(fetchGatewayCurrentAccess).mockResolvedValueOnce({ ...operator, actorId: "other-operator" });
  await act(async () => setGatewayCallerScope("other-operator"));
  await vi.waitFor(async () => expect((await findButton("Send test event: Digest", container)).disabled).toBe(false));
  await act(async () => setGatewayCallerScope(operator.actorId));
  expect((await findButton("Check test result: Digest", container)).disabled).toBe(false);
  vi.mocked(fetchTriggerTestReceipt).mockResolvedValue({
    type: "found",
    receipt: {
      deliveryId: "original",
      triggerId: webhook.triggerId,
      receivedAt: "2026-12-02T00:00:00Z",
      outcome: "accepted",
    },
  });
  await click("Check test result: Digest", container);
  await click("Check test result", dialog());
  await vi.waitFor(() => expect(container.textContent).toContain("Test event accepted"));
  expect(sendTriggerTest).toHaveBeenCalledTimes(1);
});

it("searches trigger and job results, clearing a filter only when its trigger leaves the list", async () => {
  const deliveries = ["wh", "outside-a", "outside-b"].map((triggerId) => ({
    deliveryId: triggerId,
    triggerId,
    receivedAt: "2026-12-02T00:00:00Z",
    outcome: "accepted" as const,
  }));
  const results = { ...fixture, deliveries };
  await refresh(results);
  await choose("Filter by trigger", "wh", container);
  vi.mocked(fetchTriggers).mockImplementation(async (_workspaceId, filters) => {
    if (filters?.triggerSearch === "webhook") return { ...results, triggers: [webhook] };
    if (filters?.triggerSearch === "gmail") return { ...results, triggers: [gmail] };
    return results;
  });
  await search("webhook", container);
  await vi.waitFor(() => expect(select("Filter by trigger", container).options).toHaveLength(2));
  expect(select("Filter by trigger", container).value).toBe("wh");
  expect(container.textContent).not.toContain("outside-a");
  await search("gmail", container);
  await vi.waitFor(() => expect(select("Filter by trigger", container).value).toBe(""));
  expect(container.textContent).toContain("outside-a");
  expect(container.textContent).toContain("outside-b");
  await click("Clear search", container);
  await vi.waitFor(() => expect(select("Filter by trigger", container).options).toHaveLength(3));
  expect(select("Filter by trigger", container).value).toBe("");
  await click("Create trigger", container);
  await search("digest", dialog());
  await vi.waitFor(() =>
    expect(fetchTriggers).toHaveBeenCalledWith(
      workspaceId,
      { triggerSearch: "", jobSearch: "digest" },
      expect.any(AbortSignal),
    ),
  );
});

it("surfaces a recovered Gmail gap and rebinds only the account version chosen from the dialog", async () => {
  vi.mocked(rebindGmailTrigger).mockResolvedValue(gmail);
  expect(container.textContent).toContain("Some messages may have been missed before delivery resumed");
  await click("Manage: Gmail digest", container);
  await click("Rebind Gmail", dialog());
  await choose("Gmail connection", "gmail-main");
  const newRevision = "5".repeat(64);
  await refresh({ ...fixture, gmailConnections: [{ ...fixture.gmailConnections[0]!, revision: newRevision }] });
  await vi.waitFor(() => expect(select("Gmail connection").value).toBe(""));
  expect((await findButton("Rebind Gmail", dialog())).disabled).toBe(true);
  await choose("Gmail connection", "gmail-main");
  await click("Rebind Gmail", dialog());
  expect(rebindGmailTrigger).toHaveBeenCalledWith(workspaceId, gmail.triggerId, {
    revision: gmail.revision,
    connectionId: "gmail-main",
    expectedConnectionRevision: newRevision,
  });
});

it("offers the search only when there are triggers to search, and keeps it while a search is applied", async () => {
  vi.mocked(fetchTriggers).mockImplementation(async (_workspaceId, filters) =>
    filters?.triggerSearch ? { ...current, triggers: [] } : current,
  );
  await search("nothing like this", container);
  await vi.waitFor(() => expect(container.textContent).toContain("No triggers match this search."));
  expect(container.querySelector('input[type="search"]')).not.toBeNull();
  await click("Clear search", container);
  await vi.waitFor(() => expect(container.textContent).toContain("Gmail digest"));
  await refresh({ ...fixture, triggers: [] });
  await vi.waitFor(() => expect(container.querySelector('input[type="search"]')).toBeNull());
  expect(container.textContent).toContain("Start work when something happens outside GoatCitadel.");
});
