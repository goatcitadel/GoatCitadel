// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ApprovalRequest, OperatorInboxItem } from "@goatcitadel/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useInboxApprovalReview } from "./use-inbox-approval-review";

const api = vi.hoisted(() => ({ fetchApproval: vi.fn(), fetchApprovalReplay: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/approvals", () => api);
vi.mock("../../../features/native-routes/projects/use-project-access", () => ({
  useProjectAccess: () => ({ identity: "caller-a" }),
}));

const record: ApprovalRequest = {
  approvalId: "a",
  kind: "shell.exec",
  riskLevel: "caution",
  status: "pending",
  payload: {},
  preview: { command: "pnpm test" },
  linkage: { workspaceId: "ws" },
  createdAt: "2026-12-21T00:00:00Z",
  explanationStatus: "not_requested",
};
const item: OperatorInboxItem = {
  id: "approval:a",
  kind: "approval",
  group: "needs_decision",
  title: "Review",
  summary: "",
  createdAt: record.createdAt,
  source: { workspaceId: "ws", approvalId: "a" },
  href: "/inbox",
};
let root: Root;
let client: QueryClient;
let latest: ReturnType<typeof useInboxApprovalReview>;
function Probe(props: { enabled: boolean; specialist?: boolean }) {
  latest = useInboxApprovalReview(item, "ws", props);
  return null;
}
const render = (enabled: boolean, specialist?: boolean) =>
  act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <Probe enabled={enabled} specialist={specialist} />
      </QueryClientProvider>,
    ),
  );
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 10)));

beforeEach(() => {
  api.fetchApproval.mockReset().mockResolvedValue(record);
  api.fetchApprovalReplay.mockReset().mockRejectedValue(new Error("offline"));
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
});

it("reads nothing until enabled, then the record under the key Chat and the panel share", async () => {
  await render(false);
  expect(latest.state).toBe("idle");
  expect(api.fetchApproval).not.toHaveBeenCalled();
  await render(true);
  await settle();
  expect(latest).toMatchObject({ state: "ready", approval: { approvalId: "a" } });
  expect(latest.evidence?.commands).toEqual(["Command: pnpm test"]);
  expect(client.getQueryData(["approvals", "record", "ws", "a", "caller-a"])).toEqual(record);
});

it("is unavailable when the read fails or the approval is no longer pending", async () => {
  api.fetchApproval.mockRejectedValueOnce(new Error("offline"));
  await render(true);
  await settle();
  expect(latest.state).toBe("unavailable");
  api.fetchApproval.mockResolvedValue({ ...record, status: "approved" });
  await act(async () => void latest.query.refetch());
  await settle();
  expect(latest).toMatchObject({ state: "unavailable", approval: undefined, evidence: null });
});

it("keeps the last pending record when a recheck fails", async () => {
  await render(true);
  await settle();
  api.fetchApproval.mockRejectedValue(new Error("offline"));
  await act(async () => void latest.query.refetch());
  await settle();
  expect(client.getQueryState(latest.queryKey)?.status).toBe("error");
  expect(latest.state).toBe("ready");
});

it("reads a specialist review only when asked", async () => {
  api.fetchApproval.mockResolvedValue({ ...record, kind: "code_mode.run" });
  await render(true);
  await settle();
  expect(latest.needsSpecialist).toBe(true);
  expect(api.fetchApprovalReplay).not.toHaveBeenCalled();
  await render(true, true);
  await settle();
  expect(api.fetchApprovalReplay).toHaveBeenCalledOnce();
  expect(latest.specialistEvidence).toBeUndefined();
});
