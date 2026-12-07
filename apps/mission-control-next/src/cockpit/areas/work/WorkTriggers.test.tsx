// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { TriggerManagementResponse } from "@goatcitadel/contracts";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import {
  createTrigger,
  fetchTriggers,
  rebindGmailTrigger,
  rotateTriggerSecret,
  sendTriggerTest,
} from "@goatcitadel/mission-control-shared/api/triggers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { preloadCockpitDialogRuntime } from "../../ui/Dialog";
import { WorkTriggers } from "./WorkTriggers";

vi.mock("../settings/feature-switches", () => ({ useFeatureSwitchOn: () => true }));
vi.mock("@goatcitadel/mission-control-shared/api/triggers", () => ({
  createTrigger: vi.fn(),
  fetchTriggers: vi.fn(),
  rebindGmailTrigger: vi.fn(),
  rotateTriggerSecret: vi.fn(),
  sendTriggerTest: vi.fn(),
}));

const workspaceId = "workspace";
const queryKey = ["cockpit-work-triggers", workspaceId];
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
  await preloadCockpitDialogRuntime();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  current = fixture;
  vi.mocked(fetchTriggers).mockImplementation(async () => current);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render();
  await vi.waitFor(() => expect(container.textContent).toContain("Gmail digest"));
});

afterEach(() => {
  act(() => root.unmount());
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

function select(label: string) {
  const element = Array.from(dialog().querySelectorAll("select")).find((node) =>
    node.labels?.[0]?.textContent?.includes(label),
  );
  expect(element, label).toBeTruthy();
  return element!;
}

async function choose(label: string, value: string) {
  const element = select(label);
  await act(async () => {
    element.value = value;
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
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
  expect(calls).toHaveLength(3);
  expect(calls[0]).toEqual([workspaceId, webhook.triggerId, 1, expect.any(String)]);
  expect(calls[1]).toEqual(calls[0]);
  expect(calls[2]).toEqual(calls[0]);
  await vi.waitFor(() => expect(container.textContent).toContain("Test event accepted"));
  expect((await findButton("Send test event: Digest", container)).disabled).toBe(true);
  await refresh({ ...fixture, triggers: [{ ...webhook, revision: 3 }, gmail] });
  await click("Send test event: Digest", container);
  await click("Send test event", dialog());
  expect(calls[3]).toEqual([workspaceId, webhook.triggerId, 3, expect.any(String)]);
  expect(calls[3]![3]).not.toBe(calls[0]![3]);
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
