// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CitadelAccessSnapshot } from "@goatcitadel/contracts";
import { __resetCitadelAccessAttemptsForTests } from "../../../features/native-routes/library/citadel-access-state";
import { accessReviewSnapshot } from "../../../features/native-routes/library/citadel-overview.test-support";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { CitadelWardsSettings } from "./CitadelWardsSettings";

const api = vi.hoisted(() => ({
  getCitadelAccessSnapshot: vi.fn(),
  addCitadelWard: vi.fn(),
  removeCitadelWard: vi.fn(),
  evaluateCitadelGatehouseAction: vi.fn(),
  isApiRequestError: (error: { status?: number }) => typeof error?.status === "number",
}));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => api);
vi.mock("@goatcitadel/mission-control-shared/api/client-core", () => ({ getGatewayApiBaseUrl: () => "http://one" }));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeWorkspaceId: "workspace", activeCitadelId: "one" }),
}));
vi.mock("../../ui/Dialog", () => ({
  Dialog: ({ open, title, children }: { open: boolean; title: string; children: ReactNode }) =>
    open ? (
      <section role="dialog" aria-label={title}>
        {children}
      </section>
    ) : null,
}));

let root: Root, container: HTMLDivElement, saved: CitadelAccessSnapshot;
beforeEach(() => {
  __resetCitadelAccessAttemptsForTests();
  __resetSessionDraftsForTests();
  saved = { ...accessReviewSnapshot(), wards: [] };
  api.getCitadelAccessSnapshot.mockImplementation(async () => structuredClone(saved));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("native Citadel rules", () => {
  it("does not claim that saved defaults act where there are no rules", async () => {
    await act(async () => root.render(<CitadelWardsSettings citadelId="one" />));
    expect(container.textContent).toContain("No rules yet. Your usual permissions and approvals apply.");
    expect(container.textContent).not.toContain("external-write");
  });
});
