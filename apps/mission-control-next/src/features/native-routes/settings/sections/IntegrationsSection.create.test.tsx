import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IntegrationConnection } from "@goatcitadel/contracts";
import { __resetSessionViewStateForTests } from "../../../../hooks/use-session-view-state";
import { __resetSessionDraftsForTests } from "../../library/session-drafts";
import { __resetFormDirtyRegistryForTests } from "../../library/use-form-dirty";
import { __resetIntegrationConnectionMutationsForTests } from "../integration-connection-mutation";
import { IntegrationsSection } from "./IntegrationsSection";

const api = vi.hoisted(() => ({
  fetchIntegrationCatalog: vi.fn(),
  fetchIntegrationConnections: vi.fn(),
  fetchIntegrationConnection: vi.fn(),
  fetchSettings: vi.fn(),
  fetchIntegrationFormSchema: vi.fn(),
  createIntegrationConnection: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/client", async (original) => ({
  ...(await original<object>()),
  ...api,
}));

const saved: IntegrationConnection = {
  connectionId: "fixture",
  revision: "a".repeat(64),
  catalogId: "productivity.github",
  kind: "productivity",
  key: "github",
  label: "GitHub at work",
  enabled: true,
  status: "connected",
  config: {},
  createdAt: "2026-12-26T00:00:00Z",
  updatedAt: "2026-12-26T00:00:00Z",
};
let view: ReactTestRenderer;
const text = (node: ReactTestInstance | string): string =>
  typeof node === "string" ? node : node.children.map(text).join("");
const click = async (name: string) => {
  const button = view.root.findAllByType("button").find((node) => text(node) === name)!;
  await act(async () => button.props.onClick());
};
const labelInput = () => view.root.findByProps({ placeholder: "Optional connection label" });

beforeEach(async () => {
  vi.resetAllMocks();
  __resetSessionDraftsForTests();
  __resetFormDirtyRegistryForTests();
  __resetSessionViewStateForTests();
  __resetIntegrationConnectionMutationsForTests();
  const { catalogId, kind, key } = saved;
  api.fetchIntegrationCatalog.mockResolvedValue({
    items: [{ catalogId, kind, key, label: "GitHub", capabilities: [], authMethods: [] }],
  });
  api.fetchIntegrationConnections.mockResolvedValue({ items: [] });
  api.fetchIntegrationConnection.mockResolvedValue(saved);
  api.fetchSettings.mockResolvedValue({ features: {} });
  api.fetchIntegrationFormSchema.mockResolvedValue({ catalogId, title: "GitHub", fields: [] });
  api.createIntegrationConnection.mockResolvedValue(saved);
  await act(async () => {
    view = create(
      <IntegrationsSection
        activeWorkspaceId="default"
        activeWorkspaceName="Default"
        section="integrations"
        route={{ area: "settings", section: "integrations" }}
        navigate={vi.fn()}
        setActiveWorkspaceId={vi.fn()}
      />,
    );
  });
  await click("Add integration");
});
afterEach(async () => {
  await act(async () => view.unmount());
});

describe("adding a connection in Classic", () => {
  it("creates it switched on, since this form has no box for that", async () => {
    await act(async () => labelInput().props.onChange({ target: { value: saved.label } }));
    await click("Create connection");
    expect(api.createIntegrationConnection).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ label: saved.label, enabled: true }),
    );
    expect(text(view.root)).toContain("Connection GitHub at work created.");
  });

  it("takes no label that is longer than the Gateway accepts", () => {
    expect(labelInput().props.maxLength).toBe(120);
  });
});
