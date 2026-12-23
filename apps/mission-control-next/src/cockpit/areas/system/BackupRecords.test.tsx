// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BackupRecords } from "./BackupRecords";

const route = vi.hoisted(() => ({ pathname: "/system", search: "?workspaceId=w", hash: "", navigate: vi.fn() }));
const api = vi.hoisted(() => ({ listBackups: vi.fn() }));
vi.mock("../../app/use-cockpit-route", () => ({ useCockpitRoute: () => route }));
vi.mock("@goatcitadel/mission-control-shared/api/system", () => api);
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ showTechnicalDetails: false }),
}));
vi.mock("../../ui/Sheet", () => ({
  Sheet: ({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean;
    onOpenChange: (o: boolean) => void;
    children: ReactNode;
  }) =>
    open ? (
      <div role="dialog">
        {children}
        <button type="button" onClick={() => onOpenChange(false)}>
          Close
        </button>
      </div>
    ) : null,
}));

let host: HTMLDivElement, root: Root, client: QueryClient;
beforeEach(() => {
  vi.resetAllMocks();
  route.hash = "";
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  client.clear();
});
const render = () =>
  act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <BackupRecords />
      </QueryClientProvider>,
    ),
  );

it("stays closed and reads nothing until its address opens it", async () => {
  await render();
  expect(host.textContent).toBe("");
  expect(api.listBackups).not.toHaveBeenCalled();
});

it("lists backups by time and file count without their IDs, and closing clears the address", async () => {
  route.hash = "#ops-runtime-backups";
  api.listBackups.mockResolvedValue({
    items: [{ backupId: "backup-0001", createdAt: "2026-10-20T08:00:00Z", files: [{}, {}, {}] }],
  });
  await render();
  await vi.waitFor(() => expect(host.textContent).toContain("3 files"));
  expect(host.textContent).not.toContain("backup-0001");
  act(() => host.querySelector("button")!.click());
  expect(route.navigate).toHaveBeenCalledWith("/system?workspaceId=w", { replace: true });
});

it("never reads a failed list as no backups", async () => {
  route.hash = "#ops-runtime-backups";
  api.listBackups.mockRejectedValue(new Error("offline"));
  await render();
  await vi.waitFor(() => expect(host.textContent).toContain("Backup records could not be read"));
  expect(host.textContent).not.toContain("No backup records yet");
});
