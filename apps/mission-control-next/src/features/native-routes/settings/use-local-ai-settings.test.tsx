import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalAiReadinessResponse } from "@goatcitadel/contracts";
import { localAiFixture, localAiJob } from "./local-ai.test-support";
import { localAiModelKey } from "./local-ai-model";
import { useLocalAiSettings } from "./use-local-ai-settings";

const api = vi.hoisted(() => ({ fetchLocalAiReadiness: vi.fn() }));
const prefs = vi.hoisted(() => ({ activeCitadelId: "first" }));
vi.mock("@goatcitadel/mission-control-shared/api/local-ai", () => api);
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({ useUiPreferences: () => prefs }));

let view: ReactTestRenderer | undefined;
let hook: ReturnType<typeof useLocalAiSettings>;
let owner: LocalAiReadinessResponse;
function Harness() {
  hook = useLocalAiSettings();
  return null;
}
async function render() {
  await act(async () => {
    if (view) view.update(<Harness />);
    else view = create(<Harness />);
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  prefs.activeCitadelId = "first";
  owner = localAiFixture();
  owner.recommendations = [owner.recommendations[0]!, { ...owner.recommendations[0]!, modelId: "second-model" }];
  api.fetchLocalAiReadiness.mockImplementation(async () => structuredClone(owner));
});
afterEach(async () => {
  await act(async () => view?.unmount());
  view = undefined;
});

describe("Local AI readiness", () => {
  it("keeps a chosen model fit across a refresh and drops it when the Citadel changes", async () => {
    await render();
    expect(hook.topRecommendation?.modelId).toBe("fixture-model");
    await act(async () => hook.setSelectedModelKey(localAiModelKey(owner.recommendations[1]!)));
    await act(async () => hook.reload());
    expect(hook.topRecommendation?.modelId).toBe("second-model");
    prefs.activeCitadelId = "second";
    await render();
    expect(hook.topRecommendation?.modelId).toBe("fixture-model");
  });

  it("reports retained records only when the Gateway holds some", async () => {
    await render();
    expect(hook.hasRetainedRecords).toBe(false);
    owner.downloads = [localAiJob()];
    await act(async () => hook.reload());
    expect(hook.hasRetainedRecords).toBe(true);
  });

  it("shows a reason and no readiness when the response is incomplete", async () => {
    api.fetchLocalAiReadiness.mockResolvedValue({});
    await render();
    expect(hook.readiness).toBeNull();
    expect(hook.data?.issues[0]?.message).toContain("Local AI readiness is incomplete");
  });
});
