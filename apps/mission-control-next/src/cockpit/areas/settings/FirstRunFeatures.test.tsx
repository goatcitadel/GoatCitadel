// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { firstRunFeatureChoices } from "@goatcitadel/contracts";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { __resetSettingsChangesForTests } from "../../../features/native-routes/settings/use-settings-change";
import {
  awaitingLlamaApproval,
  llamaPlanFixture,
} from "../../../features/native-routes/settings/llama-setup.test-support";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import { FirstRunFeatures, FIRST_RUN_FEATURE_ROWS } from "./FirstRunFeatures";
import { MEMORY_EMBEDDINGS_STATUS_KEY } from "./memory-search-state";
import {
  changedFeatureChoices,
  decodeFeatureChoices,
  encodeFeatureChoices,
  firstRunPlanMatches,
} from "./use-first-run-features";

const api = vi.hoisted(() => ({ fetchSettings: vi.fn(), patchSettings: vi.fn(), fetchChangePlan: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({
  ...api,
  isApiRequestError: (value: unknown) => Boolean(value && typeof value === "object" && "status" in value),
}));
const memoryApi = vi.hoisted(() => ({
  fetchMemoryEmbeddingsStatus: vi.fn(),
  startMemoryEmbeddingModelDownload: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/memory-embeddings", () => memoryApi);
vi.mock("@goatcitadel/mission-control-shared/api/approvals", () => ({
  fetchApproval: () => new Promise(() => undefined),
}));

const defaults = Object.fromEntries(firstRunFeatureChoices().map((choice) => [choice.flag, choice.defaultEnabled]));
const settings = (revision: number, features: Record<string, boolean>) => ({ revision, features });

async function withStep(
  verify: (
    container: HTMLElement,
    done: ReturnType<typeof vi.fn>,
    open: ReturnType<typeof vi.fn>,
    unmount: () => Promise<void>,
    requested: ReturnType<typeof vi.fn>,
    client: QueryClient,
  ) => Promise<void>,
) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const done = vi.fn();
  const open = vi.fn();
  const requested = vi.fn();
  let mounted = true;
  const unmount = async () => {
    if (!mounted) return;
    mounted = false;
    await act(async () => root.unmount());
  };
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={query}>
          <CockpitNavigationProvider>
            <FirstRunFeatures onDone={done} onOpen={open} onMemorySearchRequested={requested} />
          </CockpitNavigationProvider>
        </QueryClientProvider>,
      ),
    );
    await verify(container, done, open, unmount, requested, query);
  } finally {
    await unmount();
    query.clear();
    container.remove();
  }
}

const button = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === text);
const switchFor = (container: HTMLElement, label: string) =>
  container.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`);

afterEach(() => {
  __resetSettingsChangesForTests();
  __resetSessionDraftsForTests();
  vi.resetAllMocks();
});

describe("first-run feature choices encoding", () => {
  it("round-trips the reported switches and lists only what changed", () => {
    const saved = encodeFeatureChoices({ voiceTalkLoopV1Enabled: true, desktopErrandsV1Enabled: false });
    const draft = encodeFeatureChoices({ voiceTalkLoopV1Enabled: false, desktopErrandsV1Enabled: false });
    expect(decodeFeatureChoices(saved)).toEqual({ voiceTalkLoopV1Enabled: true, desktopErrandsV1Enabled: false });
    expect(changedFeatureChoices(draft, saved)).toEqual({ voiceTalkLoopV1Enabled: false });
  });

  it("the step's rows cover every first-run feature once", () => {
    const flags = FIRST_RUN_FEATURE_ROWS.flatMap((row) => row.flags);
    expect([...flags].sort()).toEqual(
      firstRunFeatureChoices()
        .map((choice) => choice.flag)
        .sort(),
    );
  });
});

describe("Find memories by meaning", () => {
  const LABEL = "Find memories by meaning";
  const localModel = { provider: "local", model: "nomic-embed-text-v1.5-q8_0" };
  const withMemory = (revision: number, embeddings: Record<string, unknown>, features = defaults) => ({
    ...settings(revision, features),
    memory: { embeddings },
  });
  const reportStatus = (status: Record<string, unknown> = {}) =>
    memoryApi.fetchMemoryEmbeddingsStatus.mockResolvedValue({
      configuredProvider: "off",
      effectiveProvider: "pseudo",
      matchMode: "word_match_only",
      source: "settings",
      localServerInstalled: true,
      reindex: { state: "idle", current: 0, stale: 0, total: 0 },
      ...status,
    });
  const savesAnswer = (revision: number) =>
    api.patchSettings.mockImplementation(
      async (body: { features?: Record<string, boolean>; memory: { embeddings: Record<string, unknown> } }) => {
        const saved = withMemory(revision, body.memory.embeddings, { ...defaults, ...body.features });
        api.fetchSettings.mockResolvedValue(saved);
        return saved;
      },
    );

  it("is off until chosen and says what it downloads", async () => {
    api.fetchSettings.mockResolvedValue(withMemory(4, { provider: "off" }));
    reportStatus();
    await withStep(async (container) => {
      await vi.waitFor(() => expect(switchFor(container, LABEL)?.disabled).toBe(false));
      expect(switchFor(container, LABEL)!.getAttribute("aria-checked")).toBe("false");
      expect(container.textContent).toContain("Downloads a 146 MB model that runs on this computer");
      expect(button(container, "Keep these choices")).toBeDefined();
    });
  });

  it("applies with the features in one save, and asks for the download", async () => {
    api.fetchSettings.mockResolvedValue(withMemory(4, { provider: "off" }));
    reportStatus();
    savesAnswer(5);
    await withStep(async (container, done, _open, _unmount, requested) => {
      await vi.waitFor(() => expect(switchFor(container, LABEL)?.disabled).toBe(false));
      await act(async () => switchFor(container, "Hands-free talk")!.click());
      await act(async () => switchFor(container, LABEL)!.click());
      await act(async () => button(container, "Apply 2 changes")!.click());
      await vi.waitFor(() => expect(done).toHaveBeenCalledWith("applied"));
      expect(requested).toHaveBeenCalled();
      expect(api.patchSettings).toHaveBeenCalledExactlyOnceWith({
        expectedRevision: 4,
        features: { voiceTalkLoopV1Enabled: false },
        memory: { embeddings: localModel },
      });
    });
  });

  it("asks for the download on submitting, so an approval given after the step closed still leads to it", async () => {
    api.fetchSettings.mockResolvedValue(withMemory(4, { provider: "off" }));
    reportStatus();
    api.patchSettings.mockImplementation(() => new Promise(() => undefined));
    await withStep(async (container, done, _open, unmount, requested) => {
      await vi.waitFor(() => expect(switchFor(container, LABEL)?.disabled).toBe(false));
      await act(async () => switchFor(container, LABEL)!.click());
      await act(async () => button(container, "Apply 1 change")!.click());
      await vi.waitFor(() => expect(api.patchSettings).toHaveBeenCalledTimes(1));
      await unmount();
      expect(requested).toHaveBeenCalledOnce();
      expect(done).not.toHaveBeenCalled();
    });
  });

  it("offers no new choice until the status can be read, and reads it again on request", async () => {
    api.fetchSettings.mockResolvedValue(withMemory(4, { provider: "off" }));
    memoryApi.fetchMemoryEmbeddingsStatus.mockRejectedValue(new Error("offline"));
    await withStep(async (container) => {
      await vi.waitFor(() =>
        expect(container.textContent).toContain("couldn't check whether this computer can run it"),
      );
      expect(switchFor(container, LABEL)).toBeNull();
      expect(container.textContent).not.toContain("Downloads a 146 MB model");
      reportStatus();
      await act(async () => button(container, "Check again")!.click());
      await vi.waitFor(() => expect(switchFor(container, LABEL)?.disabled).toBe(false));
      expect(container.textContent).toContain("Downloads a 146 MB model");
    });
  });

  it("can still be switched off while the status can't be read", async () => {
    api.fetchSettings.mockResolvedValue(withMemory(4, localModel));
    memoryApi.fetchMemoryEmbeddingsStatus.mockRejectedValue(new Error("offline"));
    await withStep(async (container) => {
      await vi.waitFor(() => expect(button(container, "Check again")).toBeDefined());
      expect(switchFor(container, LABEL)?.disabled).toBe(false);
    });
  });

  it("on its own is the memory search setting alone, and follows that plan to its end", async () => {
    api.fetchSettings.mockResolvedValue(withMemory(4, { provider: "off" }));
    reportStatus();
    const plan = {
      ...awaitingLlamaApproval(llamaPlanFixture()),
      summary: "Approval required",
      origin: { workspaceId: "default", surface: "settings" as const },
      request: {
        kind: "runtime_configuration" as const,
        change: { operation: "memory_embeddings_configuration" as const, config: localModel },
      },
      target: {
        ownerId: "runtime_settings",
        resourceId: "memory_embeddings_configuration",
        expectedRevision: 4,
      },
    };
    api.patchSettings.mockResolvedValue({ ...withMemory(4, { provider: "off" }), changePlanReceipt: plan });
    api.fetchChangePlan.mockResolvedValue(plan);
    await withStep(async (container, done) => {
      await vi.waitFor(() => expect(switchFor(container, LABEL)?.disabled).toBe(false));
      await act(async () => switchFor(container, LABEL)!.click());
      await act(async () => button(container, "Apply 1 change")!.click());
      await vi.waitFor(() => expect(container.textContent).toContain("Approval required"));
      expect(api.patchSettings).toHaveBeenCalledExactlyOnceWith({
        expectedRevision: 4,
        memory: { embeddings: localModel },
      });
      expect(done).not.toHaveBeenCalled();
      api.fetchSettings.mockResolvedValue(withMemory(5, localModel));
      api.fetchChangePlan.mockResolvedValue({ ...plan, status: "applied", summary: "Saved" });
      await act(async () => button(container, "Refresh change status")!.click());
      await vi.waitFor(() => expect(done).toHaveBeenCalledWith("applied"));
    });
  });

  it("a change to other features asks for no download", async () => {
    api.fetchSettings.mockResolvedValue(withMemory(4, localModel));
    reportStatus({ configuredProvider: "local" });
    api.patchSettings.mockImplementation(async (body: { features: Record<string, boolean> }) => {
      const saved = withMemory(5, localModel, { ...defaults, ...body.features });
      api.fetchSettings.mockResolvedValue(saved);
      return saved;
    });
    await withStep(async (container, done, _open, _unmount, requested) => {
      await vi.waitFor(() => expect(switchFor(container, "Hands-free talk")).not.toBeNull());
      await act(async () => switchFor(container, "Hands-free talk")!.click());
      await act(async () => button(container, "Apply 1 change")!.click());
      await vi.waitFor(() => expect(done).toHaveBeenCalledWith("applied"));
      expect(requested).not.toHaveBeenCalled();
    });
  });

  it("switching it off saves word match and downloads nothing", async () => {
    api.fetchSettings.mockResolvedValue(withMemory(4, localModel));
    reportStatus({ configuredProvider: "local" });
    savesAnswer(5);
    await withStep(async (container, done) => {
      await vi.waitFor(() => expect(switchFor(container, LABEL)?.getAttribute("aria-checked")).toBe("true"));
      await vi.waitFor(() => expect(switchFor(container, LABEL)!.disabled).toBe(false));
      await act(async () => switchFor(container, LABEL)!.click());
      await act(async () => button(container, "Apply 1 change")!.click());
      await vi.waitFor(() => expect(done).toHaveBeenCalledWith("applied"));
      expect(api.patchSettings).toHaveBeenCalledExactlyOnceWith({
        expectedRevision: 4,
        memory: { embeddings: { provider: "off" } },
      });
    });
  });

  it("offers no switch without llama.cpp, and says what is needed", async () => {
    api.fetchSettings.mockResolvedValue(withMemory(4, { provider: "off" }));
    reportStatus({ localServerInstalled: false });
    await withStep(async (container, _done, open) => {
      await vi.waitFor(() => expect(container.textContent).toContain("Needs llama.cpp, which isn't on this computer."));
      expect(switchFor(container, LABEL)).toBeNull();
      await act(async () => button(container, "See the options")!.click());
      expect(open).toHaveBeenCalledWith("/settings/memory");
    });
  });

  it("offers another check when the reading that llama.cpp is missing could not be renewed", async () => {
    api.fetchSettings.mockResolvedValue(withMemory(4, { provider: "off" }));
    reportStatus({ localServerInstalled: false });
    await withStep(async (container, _done, _open, _unmount, _requested, client) => {
      await vi.waitFor(() => expect(container.textContent).toContain("Needs llama.cpp"));
      expect(button(container, "Check again")).toBeUndefined();
      memoryApi.fetchMemoryEmbeddingsStatus.mockRejectedValue(new Error("offline"));
      await act(async () => void (await client.refetchQueries({ queryKey: MEMORY_EMBEDDINGS_STATUS_KEY })));
      await vi.waitFor(() => expect(container.textContent).toContain("This is the last reading."));
      reportStatus();
      await act(async () => button(container, "Check again")!.click());
      await vi.waitFor(() => expect(switchFor(container, LABEL)?.disabled).toBe(false));
      expect(container.textContent).not.toContain("last reading");
    });
  });

  it("can still be switched off when llama.cpp has gone", async () => {
    api.fetchSettings.mockResolvedValue(withMemory(4, localModel));
    reportStatus({ configuredProvider: "local", localServerInstalled: false });
    await withStep(async (container) => {
      await vi.waitFor(() => expect(container.textContent).toContain("Needs llama.cpp"));
      expect(switchFor(container, LABEL)?.disabled).toBe(false);
    });
  });

  it.each([
    [
      "the default local model with custom dimensions",
      { ...localModel, dimensions: 384 },
      { configuredProvider: "local" },
      "Uses the setup you chose",
    ],
    [
      "a remote service",
      { provider: "remote", url: "https://e.example/v1/embeddings" },
      {},
      "Uses the setup you chose",
    ],
    [
      "a local server of your own",
      { provider: "local", url: "http://127.0.0.1:9000/embedding" },
      { localServerInstalled: false },
      "Uses the setup you chose",
    ],
    [
      "another local model",
      { provider: "local", model: "bge-small-en-v1.5-q8_0" },
      { configuredProvider: "local" },
      "Uses the setup you chose",
    ],
    [
      "a local setup that names no model, because another setting may choose it",
      { provider: "local" },
      { configuredProvider: "local" },
      "Uses the setup you chose",
    ],
    ["environment variables", { provider: "off" }, { source: "environment" }, "environment variables"],
  ] as const)("leaves %s alone", async (_name, embeddings, status, text) => {
    api.fetchSettings.mockResolvedValue(withMemory(4, embeddings));
    reportStatus(status);
    await withStep(async (container) => {
      await vi.waitFor(() => expect(container.textContent).toContain(text));
      expect(switchFor(container, LABEL)).toBeNull();
      expect(button(container, "Keep these choices")).toBeDefined();
    });
  });

  it("does not take a memory search change from Settings for its own when only features were saved", async () => {
    api.fetchSettings.mockResolvedValue(withMemory(4, { provider: "off" }));
    reportStatus();
    await withStep(async (container) => {
      await vi.waitFor(() => expect(switchFor(container, LABEL)?.disabled).toBe(false));
      await act(async () => switchFor(container, "Hands-free talk")!.click());
      api.patchSettings.mockRejectedValue(new Error("lost"));
      await act(async () => button(container, "Apply 1 change")!.click());
      const draft = encodeFeatureChoices({ ...defaults, voiceTalkLoopV1Enabled: false, memorySearch: false });
      const plan = (change: Record<string, unknown>) =>
        ({
          ...llamaPlanFixture(),
          request: { kind: "runtime_configuration", change },
          target: { ownerId: "runtime_settings", resourceId: "x", expectedRevision: 4 },
        }) as never;
      const memoryOff = { operation: "memory_embeddings_configuration", config: { provider: "off" } };
      expect(firstRunPlanMatches(plan(memoryOff), draft)).toBe(false);
      const talkOff = { operation: "feature_flag", flag: "voiceTalkLoopV1Enabled", enabled: false };
      expect(firstRunPlanMatches(plan(talkOff), draft)).toBe(true);
    });
  });

  it("takes only the whole change for its own when features and memory search were saved together", async () => {
    api.fetchSettings.mockResolvedValue(withMemory(4, { provider: "off" }));
    reportStatus();
    await withStep(async (container) => {
      await vi.waitFor(() => expect(switchFor(container, LABEL)?.disabled).toBe(false));
      await act(async () => switchFor(container, "Hands-free talk")!.click());
      await act(async () => switchFor(container, LABEL)!.click());
      api.patchSettings.mockRejectedValue(new Error("lost"));
      await act(async () => button(container, "Apply 2 changes")!.click());
      const draft = encodeFeatureChoices({ ...defaults, voiceTalkLoopV1Enabled: false, memorySearch: true });
      const matches = (change: Record<string, unknown>) =>
        firstRunPlanMatches(
          {
            ...llamaPlanFixture(),
            request: { kind: "runtime_configuration", change },
            target: { ownerId: "runtime_settings", resourceId: "x", expectedRevision: 4 },
          } as never,
          draft,
        );
      const flags = { voiceTalkLoopV1Enabled: false };
      expect(matches({ operation: "memory_embeddings_configuration", config: localModel })).toBe(false);
      expect(matches({ operation: "feature_flags", flags })).toBe(false);
      expect(matches({ operation: "feature_flags", flags, memorySearch: "local" })).toBe(true);
    });
  });

  it("is left out when the Gateway does not report the setting", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    await withStep(async (container) => {
      await vi.waitFor(() => expect(switchFor(container, "Memory library search")).not.toBeNull());
      expect(container.textContent).not.toContain(LABEL);
      expect(memoryApi.fetchMemoryEmbeddingsStatus).not.toHaveBeenCalled();
    });
  });
});

describe("Choose what's on", () => {
  it("skip stays available when the features cannot be read", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, {}));
    await withStep(async (container, done) => {
      await vi.waitFor(() => expect(container.textContent).toContain("GoatCitadel did not report these features."));
      expect(switchFor(container, "Hands-free talk")).toBeNull();
      expect(button(container, "Skip for now")!.disabled).toBe(false);
      await act(async () => button(container, "Skip for now")!.click());
      expect(done).toHaveBeenCalledWith("skipped");
      expect(api.patchSettings).not.toHaveBeenCalled();
    });
  });

  it("waits for approval before the step counts, and Skip waits with it", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    const plan = {
      ...awaitingLlamaApproval(llamaPlanFixture()),
      summary: "Approval required",
      origin: { workspaceId: "default", surface: "settings" as const },
      request: {
        kind: "runtime_configuration" as const,
        change: {
          operation: "feature_flags" as const,
          flags: { voiceTalkLoopV1Enabled: false, desktopErrandsV1Enabled: true },
        },
      },
      target: { ownerId: "runtime_settings", resourceId: "feature_flags", expectedRevision: 4 },
    };
    api.patchSettings.mockResolvedValue({ ...settings(4, defaults), changePlanReceipt: plan });
    api.fetchChangePlan.mockResolvedValue(plan);
    await withStep(async (container, done) => {
      await vi.waitFor(() => expect(switchFor(container, "Hands-free talk")).not.toBeNull());
      await act(async () => switchFor(container, "Hands-free talk")!.click());
      await act(async () => switchFor(container, "Desktop errands")!.click());
      await act(async () => button(container, "Apply 2 changes")!.click());
      await vi.waitFor(() => expect(container.textContent).toContain("Approval required"));
      expect(api.patchSettings).toHaveBeenCalledExactlyOnceWith({
        expectedRevision: 4,
        features: { voiceTalkLoopV1Enabled: false, desktopErrandsV1Enabled: true },
      });
      expect(done).not.toHaveBeenCalled();
      expect(button(container, "Skip for now")!.disabled).toBe(true);
    });
  });

  it("confirms the switches it changed when another switch changed elsewhere during approval", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    const waitingPlan = {
      ...awaitingLlamaApproval(llamaPlanFixture()),
      summary: "Approval required",
      origin: { workspaceId: "default", surface: "settings" as const },
      request: {
        kind: "runtime_configuration" as const,
        change: { operation: "feature_flag" as const, flag: "voiceTalkLoopV1Enabled" as const, enabled: false },
      },
      target: { ownerId: "runtime_settings", resourceId: "voiceTalkLoopV1Enabled", expectedRevision: 4 },
    };
    api.patchSettings.mockResolvedValue({ ...settings(4, defaults), changePlanReceipt: waitingPlan });
    api.fetchChangePlan.mockResolvedValue(waitingPlan);
    await withStep(async (container, done) => {
      await vi.waitFor(() => expect(switchFor(container, "Hands-free talk")).not.toBeNull());
      await act(async () => switchFor(container, "Hands-free talk")!.click());
      await act(async () => button(container, "Apply 1 change")!.click());
      await vi.waitFor(() => expect(container.textContent).toContain("Approval required"));
      // Canvas widgets is switched off in Settings › Advanced while this change waits, then this one is approved.
      api.fetchSettings.mockResolvedValue(
        settings(6, { ...defaults, voiceTalkLoopV1Enabled: false, canvasWidgetsV1Enabled: false }),
      );
      api.fetchChangePlan.mockResolvedValue({ ...waitingPlan, status: "applied", summary: "Feature saved" });
      await act(async () => button(container, "Refresh change status")!.click());
      await vi.waitFor(() => expect(done).toHaveBeenCalledWith("applied"));
      // The other change shows as saved; it is not offered back as a change to undo.
      await vi.waitFor(() =>
        expect(switchFor(container, "Canvas widgets")?.getAttribute("aria-checked")).toBe("false"),
      );
      expect(button(container, "Apply 1 change")).toBeUndefined();
    });
  });

  it("does not move setup when an Apply finishes after the step closed", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    let answer: (value: unknown) => void = () => undefined;
    api.patchSettings.mockImplementation(
      (body: { features: Record<string, boolean> }) =>
        new Promise((resolve) => {
          answer = () => {
            const saved = settings(5, { ...defaults, ...body.features });
            api.fetchSettings.mockResolvedValue(saved);
            resolve(saved);
          };
        }),
    );
    await withStep(async (container, done, _open, unmount) => {
      await vi.waitFor(() => expect(switchFor(container, "Hands-free talk")).not.toBeNull());
      await act(async () => switchFor(container, "Hands-free talk")!.click());
      await act(async () => button(container, "Apply 1 change")!.click());
      await vi.waitFor(() => expect(api.patchSettings).toHaveBeenCalledTimes(1));
      await unmount();
      await act(async () => answer(undefined));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(done).not.toHaveBeenCalled();
    });
  });

  it("Skip waits for an earlier feature change that is still waiting for approval", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    api.patchSettings.mockRejectedValue({
      status: 409,
      body: { code: "WRITE_CONFLICT", details: { resourceKind: "change_plan", resourceId: "plan-waiting" } },
    });
    api.fetchChangePlan.mockRejectedValue(new Error("offline"));
    await withStep(async (container, done) => {
      await vi.waitFor(() => expect(switchFor(container, "Hands-free talk")).not.toBeNull());
      await act(async () => switchFor(container, "Hands-free talk")!.click());
      await act(async () => button(container, "Apply 1 change")!.click());
      await vi.waitFor(() => expect(container.textContent).toContain("already waiting"));
      expect(button(container, "Skip for now")!.disabled).toBe(true);
      expect(done).not.toHaveBeenCalled();
    });
  });

  it("describes the saved switches as current choices, not recommendations", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, { ...defaults, voiceTalkLoopV1Enabled: false }));
    await withStep(async (container) => {
      await vi.waitFor(() => expect(switchFor(container, "Hands-free talk")).not.toBeNull());
      expect(container.textContent).not.toContain("These are the recommended choices");
      expect(container.textContent).toContain("Your current choices are shown");
    });
  });

  it("keeps the draft when settings changed elsewhere before Apply", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    await withStep(async (container, done) => {
      await vi.waitFor(() => expect(switchFor(container, "Hands-free talk")).not.toBeNull());
      await act(async () => switchFor(container, "Hands-free talk")!.click());
      api.fetchSettings.mockResolvedValue(settings(5, { ...defaults, canvasWidgetsV1Enabled: false }));
      await act(async () => button(container, "Apply 1 change")!.click());
      await vi.waitFor(() =>
        expect(container.textContent).toContain(
          "Settings changed. Apply your choices to the latest version before trying again.",
        ),
      );
      expect(button(container, "Apply draft to latest version")).toBeDefined();
      expect(api.patchSettings).not.toHaveBeenCalled();
      expect(done).not.toHaveBeenCalled();
      expect(switchFor(container, "Hands-free talk")!.getAttribute("aria-checked")).toBe("false");
    });
  });

  it("moving a draft to the latest version keeps only the switches you changed", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    api.patchSettings.mockImplementation(async (body: { features: Record<string, boolean> }) => {
      const saved = settings(6, { ...defaults, canvasWidgetsV1Enabled: false, ...body.features });
      api.fetchSettings.mockResolvedValue(saved);
      return saved;
    });
    await withStep(async (container, done) => {
      await vi.waitFor(() => expect(switchFor(container, "Hands-free talk")).not.toBeNull());
      await act(async () => switchFor(container, "Hands-free talk")!.click());
      // Canvas widgets is switched off elsewhere before this draft is applied.
      api.fetchSettings.mockResolvedValue(settings(5, { ...defaults, canvasWidgetsV1Enabled: false }));
      await act(async () => button(container, "Apply 1 change")!.click());
      await vi.waitFor(() => expect(button(container, "Apply draft to latest version")).toBeDefined());
      await act(async () => button(container, "Apply draft to latest version")!.click());
      expect(switchFor(container, "Canvas widgets")!.getAttribute("aria-checked")).toBe("false");
      expect(switchFor(container, "Hands-free talk")!.getAttribute("aria-checked")).toBe("false");
      await act(async () => button(container, "Apply 1 change")!.click());
      await vi.waitFor(() => expect(done).toHaveBeenCalledWith("applied"));
      expect(api.patchSettings).toHaveBeenCalledExactlyOnceWith({
        expectedRevision: 5,
        features: { voiceTalkLoopV1Enabled: false },
      });
    });
  });

  it("features step applies choices in one plan", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    api.patchSettings.mockImplementation(async (body: { features: Record<string, boolean> }) => {
      const saved = settings(5, { ...defaults, ...body.features });
      api.fetchSettings.mockResolvedValue(saved);
      return saved;
    });
    await withStep(async (container, done) => {
      await vi.waitFor(() => expect(switchFor(container, "Hands-free talk")).not.toBeNull());
      await act(async () => switchFor(container, "Hands-free talk")!.click());
      await act(async () => switchFor(container, "Desktop errands")!.click());
      expect(button(container, "Apply 2 changes")).toBeDefined();
      await act(async () => button(container, "Apply 2 changes")!.click());
      await vi.waitFor(() => expect(done).toHaveBeenCalledWith("applied"));
      expect(api.patchSettings).toHaveBeenCalledExactlyOnceWith({
        expectedRevision: 4,
        features: { voiceTalkLoopV1Enabled: false, desktopErrandsV1Enabled: true },
      });
    });
  });

  it("a combined row switches every feature it covers", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    await withStep(async (container) => {
      const label = "Voice replies and incoming voice messages";
      await vi.waitFor(() => expect(switchFor(container, label)).not.toBeNull());
      await act(async () => switchFor(container, label)!.click());
      expect(button(container, "Apply 2 changes")).toBeDefined();
    });
  });

  it("skip keeps defaults", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    await withStep(async (container, done) => {
      await vi.waitFor(() => expect(switchFor(container, "Hands-free talk")).not.toBeNull());
      await act(async () => switchFor(container, "Hands-free talk")!.click());
      await act(async () => button(container, "Skip for now")!.click());
      expect(done).toHaveBeenCalledWith("skipped");
      expect(api.patchSettings).not.toHaveBeenCalled();
    });
  });

  it("unchanged choices count as reviewed without a save", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    await withStep(async (container, done) => {
      await vi.waitFor(() => expect(button(container, "Keep these choices")).toBeDefined());
      await act(async () => button(container, "Keep these choices")!.click());
      expect(done).toHaveBeenCalledWith("kept");
      expect(api.patchSettings).not.toHaveBeenCalled();
    });
  });

  it("hides a feature the Gateway did not report", async () => {
    const { voiceTalkLoopV1Enabled: _omitted, ...reported } = defaults;
    api.fetchSettings.mockResolvedValue(settings(4, reported));
    await withStep(async (container) => {
      await vi.waitFor(() => expect(switchFor(container, "Canvas widgets")).not.toBeNull());
      expect(switchFor(container, "Hands-free talk")).toBeNull();
    });
  });

  it("set up now links leave through the caller", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    await withStep(async (container, _done, open) => {
      await vi.waitFor(() => expect(switchFor(container, "Desktop errands")).not.toBeNull());
      const links = [...container.querySelectorAll("button")].filter((item) => item.textContent === "Set up now");
      expect(links).toHaveLength(2);
      await act(async () => links[1]!.click());
      expect(open).toHaveBeenCalledWith("/settings/safety#desktop-errands");
    });
  });
});
