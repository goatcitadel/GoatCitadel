// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryEmbeddingsConfig, MemoryEmbeddingsStatus } from "@goatcitadel/contracts";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { __resetSettingsChangesForTests } from "../../../features/native-routes/settings/use-settings-change";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import { MemorySearchSettings } from "./MemorySearchSettings";

const api = vi.hoisted(() => ({
  fetchSettings: vi.fn(),
  patchSettings: vi.fn(),
  fetchChangePlan: vi.fn(),
  fetchMemoryEmbeddingsStatus: vi.fn(),
  startMemoryEmbeddingModelDownload: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({
  fetchSettings: api.fetchSettings,
  patchSettings: api.patchSettings,
  fetchChangePlan: api.fetchChangePlan,
  isApiRequestError: (value: unknown) => Boolean(value && typeof value === "object" && "status" in value),
}));
vi.mock("@goatcitadel/mission-control-shared/api/memory-embeddings", () => ({
  fetchMemoryEmbeddingsStatus: api.fetchMemoryEmbeddingsStatus,
  startMemoryEmbeddingModelDownload: api.startMemoryEmbeddingModelDownload,
}));
const preferences = vi.hoisted(() => ({ showTechnicalDetails: false }));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const useUiPreferences = actual.useUiPreferences as () => Record<string, unknown>;
  return { ...actual, useUiPreferences: () => ({ ...useUiPreferences(), ...preferences }) };
});

const NOMIC = "nomic-embed-text-v1.5-q8_0";
const BGE = "bge-small-en-v1.5-q8_0";
const IDLE = { state: "idle", current: 0, stale: 0, total: 0 } as const;

const pseudoStatus: MemoryEmbeddingsStatus = {
  configuredProvider: "off",
  effectiveProvider: "pseudo",
  matchMode: "word_match_only",
  source: "settings",
  reason: "off",
  reindex: { ...IDLE },
};
const localMissing: MemoryEmbeddingsStatus = {
  configuredProvider: "local",
  effectiveProvider: "pseudo",
  matchMode: "word_match_only",
  source: "settings",
  reason: "model_missing",
  server: { state: "model_missing" },
  reindex: { ...IDLE },
};
const localRunning: MemoryEmbeddingsStatus = {
  configuredProvider: "local",
  effectiveProvider: "llamacpp",
  matchMode: "meaning",
  source: "settings",
  modelId: NOMIC,
  dimensions: 768,
  server: { state: "running" },
  reindex: {
    state: "running",
    targetProfileId: `llamacpp:${NOMIC}:768:goatcitadel-embedding-v1`,
    current: 120,
    stale: 180,
    total: 300,
  },
};

let saved: { revision: number; networkAllowlist: string[]; features: Record<string, boolean>; memory: unknown };

function installGateway(
  embeddings: MemoryEmbeddingsConfig,
  status: MemoryEmbeddingsStatus,
  allowlist: string[] = [],
  receiptStatus: "completed" | "applied" = "completed",
) {
  saved = {
    revision: 4,
    networkAllowlist: allowlist,
    features: {},
    memory: {
      enabled: true,
      qmd: {
        enabled: true,
        applyToChat: true,
        applyToOrchestration: false,
        minPromptChars: 12,
        maxContextTokens: 900,
        cacheTtlSeconds: 60,
      },
      embeddings,
    },
  };
  api.fetchSettings.mockImplementation(async () => saved);
  api.fetchMemoryEmbeddingsStatus.mockImplementation(async () => status);
  api.startMemoryEmbeddingModelDownload.mockImplementation(async () => status);
  api.patchSettings.mockImplementation(
    async (input: { expectedRevision: number; networkAllowlist?: string[]; memory?: { embeddings?: unknown } }) => {
      saved = {
        ...saved,
        revision: input.expectedRevision + 1,
        ...(input.networkAllowlist ? { networkAllowlist: input.networkAllowlist } : {}),
        memory: {
          ...(saved.memory as object),
          ...(input.memory?.embeddings ? { embeddings: input.memory.embeddings } : {}),
        },
      };
      return {
        ...saved,
        changePlanReceipt: { planId: `plan-${saved.revision}`, status: receiptStatus, revision: 3, summary: "ok" },
      };
    },
  );
}

async function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <CockpitNavigationProvider>
          <MemorySearchSettings />
        </CockpitNavigationProvider>
      </QueryClientProvider>,
    ),
  );
  const unmount = () => {
    act(() => root.unmount());
    client.clear();
    container.remove();
  };
  return { container, unmount };
}

const button = (container: HTMLElement, label: string) =>
  [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);

const radio = (container: HTMLElement, label: string) =>
  [...container.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find((input) =>
    input.closest("label")?.textContent?.startsWith(label),
  );

const field = (container: HTMLElement, label: string) => {
  const target = [...container.querySelectorAll("label")].find((item) => item.textContent?.startsWith(label));
  const id = target?.getAttribute("for");
  return id ? (container.querySelector<HTMLInputElement>(`#${CSS.escape(id)}`) ?? undefined) : undefined;
};

async function click(element: HTMLElement | undefined) {
  if (!element) throw new Error("element not found");
  await act(async () => {
    element.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function typeInto(input: HTMLInputElement | undefined, value: string) {
  if (!input) throw new Error("input not found");
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function chooseRemote(container: HTMLElement) {
  await click(radio(container, "A remote embeddings service"));
  typeInto(field(container, "Service address"), "https://api.example.com/v1/embeddings");
  typeInto(field(container, "Model name"), "example-embed-v1");
  typeInto(field(container, "Dimensions"), "1536");
  typeInto(field(container, "Key variable name"), "EXAMPLE_EMBEDDINGS_KEY");
}

afterEach(() => {
  __resetSettingsChangesForTests();
  __resetSessionDraftsForTests();
  preferences.showTechnicalDetails = false;
  vi.resetAllMocks();
});

describe("Settings › Memory › Memory search", () => {
  it("shows Word match only when the effective provider is pseudo", async () => {
    installGateway({ provider: "off" }, pseudoStatus);
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(container.textContent).toContain("Word match only"));
      const pill = container.querySelector('[data-memory-match-mode="word_match_only"] [data-tone]');
      expect(pill?.textContent).toBe("Word match only");
      expect(pill?.getAttribute("data-tone")).toBe("neutral");
      expect(container.textContent).toContain("Search by meaning is turned off.");
      expect(container.textContent).toContain("Finds memories that share words with your message.");
    } finally {
      unmount();
    }
  });

  it("shows Finds memories by meaning with the success tone when a real provider is active", async () => {
    installGateway({ provider: "local", model: NOMIC }, { ...localRunning, reindex: { ...IDLE } });
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(container.textContent).toContain("Finds memories by meaning"));
      const pill = container.querySelector('[data-memory-match-mode="meaning"] [data-tone]');
      expect(pill?.getAttribute("data-tone")).toBe("done");
      expect(container.textContent).not.toContain("Word match only");
    } finally {
      unmount();
    }
  });

  it("keeps Review change disabled until a different option is chosen, then saves through the Change Plan", async () => {
    installGateway({ provider: "off" }, pseudoStatus);
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(button(container, "Review change")).toBeTruthy());
      expect(button(container, "Review change")?.disabled).toBe(true);
      expect(container.textContent).toContain("Choose a different option to review a change.");
      await click(radio(container, "On this computer (recommended)"));
      expect(container.textContent).toContain("Unsaved draft: On this computer (recommended)");
      expect(button(container, "Review change")?.disabled).toBe(false);
      await click(button(container, "Review change"));
      expect(api.patchSettings).toHaveBeenLastCalledWith({
        expectedRevision: 4,
        memory: { embeddings: { provider: "local", model: NOMIC } },
      });
    } finally {
      unmount();
    }
  });

  it("remote choice needs the opt-in before review", async () => {
    installGateway({ provider: "off" }, pseudoStatus, ["api.example.com"]);
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(radio(container, "A remote embeddings service")).toBeTruthy());
      await chooseRemote(container);
      expect(container.textContent).toContain("Unsaved draft: A remote embeddings service (api.example.com)");
      expect(button(container, "Review change")?.disabled).toBe(true);
      expect(container.textContent).toContain(
        'Tick "Send memory text to this service to search it by meaning" to review this change.',
      );
      const optIn = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((input) =>
        input.closest("label")?.textContent?.includes("Send memory text to this service to search it by meaning"),
      );
      await click(optIn);
      expect(button(container, "Review change")?.disabled).toBe(false);
      await click(button(container, "Review change"));
      expect(api.patchSettings).toHaveBeenLastCalledWith({
        expectedRevision: 4,
        memory: {
          embeddings: {
            provider: "remote",
            url: "https://api.example.com/v1/embeddings",
            model: "example-embed-v1",
            dimensions: 1536,
            apiKeyEnv: "EXAMPLE_EMBEDDINGS_KEY",
            remoteOptIn: true,
          },
        },
      });
    } finally {
      unmount();
    }
  });

  it.each(["completed", "applied"] as const)("confirms an immediate %s allowlist change", async (status) => {
    installGateway({ provider: "off" }, pseudoStatus, [], status);
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(radio(container, "A remote embeddings service")).toBeTruthy());
      await chooseRemote(container);
      expect(container.textContent).toContain("api.example.com is not in the outbound allowlist.");
      await click(button(container, "Add api.example.com to the outbound allowlist"));
      expect(api.patchSettings).toHaveBeenCalledWith({ expectedRevision: 4, networkAllowlist: ["api.example.com"] });
      await vi.waitFor(() =>
        expect(container.textContent).toContain("api.example.com is now in the outbound allowlist."),
      );
    } finally {
      unmount();
    }
  });

  it.each([
    ["http://localhost:3002/v1/embeddings", "not allowlisted", [] as string[]],
    ["http://localhost:3002/v1/embeddings", "already allowlisted", ["localhost:3002"]],
    ["http://[::ffff:127.0.0.1]:3002/v1/embeddings", "not allowlisted", [] as string[]],
    ["http://[::ffff:127.0.0.1]:3002/v1/embeddings", "already allowlisted", ["[::ffff:7f00:1]:3002"]],
  ])(
    "refuses the remote address %s on this computer (%s) instead of offering the allowlist step",
    async (address, _label, allowlist) => {
      installGateway({ provider: "off" }, pseudoStatus, allowlist);
      const { container, unmount } = await mount();
      try {
        await vi.waitFor(() => expect(radio(container, "A remote embeddings service")).toBeTruthy());
        await chooseRemote(container);
        typeInto(field(container, "Service address"), address);
        await vi.waitFor(() =>
          expect(container.textContent).toContain("A remote service cannot run on this computer."),
        );
        expect(container.textContent).not.toContain("is not in the outbound allowlist");
        expect(
          [...container.querySelectorAll("button")].some((b) => b.textContent?.endsWith("to the outbound allowlist")),
        ).toBe(false);
      } finally {
        unmount();
      }
    },
  );

  it("keeps another operator's memory search change as a conflict when it lands with the allowlist change", async () => {
    installGateway({ provider: "off" }, pseudoStatus);
    const allowlistPatch = api.patchSettings.getMockImplementation()!;
    api.patchSettings.mockImplementation(async (input: { expectedRevision: number; networkAllowlist?: string[] }) => {
      const response = await allowlistPatch(input);
      // Someone else switches memory search on before this page reads the settings again.
      saved = {
        ...saved,
        revision: saved.revision + 1,
        memory: { ...(saved.memory as object), embeddings: { provider: "local", model: NOMIC } },
      };
      return response;
    });
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(radio(container, "A remote embeddings service")).toBeTruthy());
      await chooseRemote(container);
      await click(button(container, "Add api.example.com to the outbound allowlist"));
      await vi.waitFor(() =>
        expect(container.textContent).toContain("api.example.com is now in the outbound allowlist."),
      );
      await vi.waitFor(() =>
        expect(container.textContent).toContain("The saved setting changed after this draft began."),
      );
    } finally {
      unmount();
    }
  });

  it("shows re-index progress without announcing the bar on every tick", async () => {
    installGateway({ provider: "local", model: NOMIC }, localRunning);
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(container.textContent).toContain("Re-indexing memories: 120 of 300"));
      const sentence = [...container.querySelectorAll('[role="status"]')].find(
        (node) => node.textContent === "Re-indexing memories: 120 of 300",
      );
      expect(sentence).toBeTruthy();
      const bar = container.querySelector("progress");
      expect(bar?.getAttribute("value")).toBe("120");
      expect(bar?.getAttribute("max")).toBe("300");
      expect(bar?.closest('[role="status"],[aria-live]')).toBeNull();
      expect(container.textContent).toContain(
        "Memories not re-indexed yet are still found by word match until this finishes.",
      );
    } finally {
      unmount();
    }
  });

  it("offers the model download and the smaller download when the saved local model is missing", async () => {
    installGateway({ provider: "local", model: NOMIC }, localMissing);
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(button(container, "Download model (146 MB)")).toBeTruthy());
      expect(container.textContent).toContain("The local model is not downloaded yet.");
      expect(button(container, "Download model (146 MB)")?.className).toContain("bg-accent");
      expect(button(container, "Smaller download (37 MB)")?.className).toContain("bg-raised");
      expect(container.textContent).toContain("The smaller download suits computers with less memory.");
      const area = button(container, "Download model (146 MB)")!.closest<HTMLElement>('[tabindex="-1"]');
      button(container, "Download model (146 MB)")!.focus();
      await click(button(container, "Download model (146 MB)"));
      expect(api.startMemoryEmbeddingModelDownload).toHaveBeenCalledWith(NOMIC);
      expect(area).not.toBeNull();
      expect(document.activeElement).toBe(area);
    } finally {
      unmount();
    }
  });

  it("the smaller download also drafts the smaller model for review", async () => {
    installGateway({ provider: "local", model: NOMIC }, localMissing);
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(button(container, "Smaller download (37 MB)")).toBeTruthy());
      await click(button(container, "Smaller download (37 MB)"));
      expect(api.startMemoryEmbeddingModelDownload).toHaveBeenCalledWith(BGE);
      expect(container.textContent).toContain("Unsaved draft: On this computer (recommended), smaller model");
      expect(button(container, "Review change")?.disabled).toBe(false);
    } finally {
      unmount();
    }
  });

  it("shows download progress with a disabled button and no Cancel", async () => {
    installGateway(
      { provider: "local", model: NOMIC },
      {
        ...localMissing,
        server: {
          state: "model_missing",
          download: { jobId: "dl-7f3c", bytesDownloaded: 58_458_573, totalBytes: 146_146_432, status: "running" },
        },
      },
    );
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(container.textContent).toContain("Downloading the model: 58 MB of 146 MB (40%)"));
      expect(container.querySelector("progress")?.getAttribute("value")).toBe("58458573");
      expect(button(container, "Downloading…")?.disabled).toBe(true);
      expect(button(container, "Cancel")).toBeUndefined();
      expect(button(container, "Download model (146 MB)")).toBeUndefined();
    } finally {
      unmount();
    }
  });

  it("explains a checksum mismatch without claiming the file was deleted", async () => {
    installGateway(
      { provider: "local", model: NOMIC },
      { ...localMissing, server: { state: "failed", failure: "sha_mismatch" }, reason: "model_missing" },
    );
    preferences.showTechnicalDetails = true;
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(container.textContent).toContain("didn't match its expected checksum"));
      const callout = container.querySelector('[data-tone="error"]');
      expect(callout?.textContent).toContain("so GoatCitadel did not use it");
      expect(container.textContent).not.toMatch(/deleted|removed/iu);
      expect(button(container, "Try the download again")).toBeTruthy();
      expect(button(container, "Smaller download (37 MB)")).toBeTruthy();
      expect(container.textContent).toContain("3e24342164b3d94991ba9692fdc0dd08e3fd7362e0aacc396a9a5c54a544c3b7");
      expect(container.textContent).toContain("sha_mismatch");
    } finally {
      unmount();
    }
  });

  it.each([
    [{ state: "failed" } as const, "GoatCitadel could not use the local model."],
    [
      { state: "failed", failure: "restart_exhausted" } as const,
      "The local model server kept stopping, so GoatCitadel stopped restarting it.",
    ],
    [
      { state: "failed", failure: "model_refused" } as const,
      "The configured model is not one GoatCitadel can check, so it was not used.",
    ],
  ])("never claims a checksum problem for another failure (%o)", async (server, sentence) => {
    installGateway({ provider: "local", model: NOMIC }, { ...localMissing, server, reason: "model_missing" });
    preferences.showTechnicalDetails = true;
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(container.textContent).toContain(sentence));
      expect(container.textContent).not.toMatch(/checksum|sha_mismatch/iu);
      expect(container.querySelector('[data-tone="error"]')?.textContent).toContain(
        "Memory search stays on word match.",
      );
      const calls = api.fetchMemoryEmbeddingsStatus.mock.calls.length;
      await click(button(container, "Check again"));
      expect(api.fetchMemoryEmbeddingsStatus.mock.calls.length).toBeGreaterThan(calls);
      expect(api.startMemoryEmbeddingModelDownload).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });

  it("a failed download offers the download again without naming a checksum", async () => {
    installGateway(
      { provider: "local", model: NOMIC },
      {
        ...localMissing,
        server: {
          state: "model_missing",
          failure: "download_failed",
          download: { jobId: "dl-1", bytesDownloaded: 1_000_000, totalBytes: 146_146_432, status: "failed" },
        },
      },
    );
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(container.textContent).toContain("The model download did not finish."));
      expect(container.textContent).not.toMatch(/checksum/iu);
      await click(button(container, "Try the download again"));
      expect(api.startMemoryEmbeddingModelDownload).toHaveBeenCalledWith(NOMIC);
    } finally {
      unmount();
    }
  });

  it("downloads and describes the model the Gateway runs, not only the saved one", async () => {
    // No memory model saved: the managed server runs assistant.llamaCpp.embedding.modelId (bge).
    installGateway(
      { provider: "local" },
      { ...localMissing, server: { state: "model_missing", modelId: BGE, dimensions: 384 } },
    );
    preferences.showTechnicalDetails = true;
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(button(container, "Download model (37 MB)")).toBeTruthy());
      expect(button(container, "Smaller download (37 MB)")).toBeUndefined();
      const details = container.querySelector("details")!;
      expect(details.textContent).toContain(`${BGE} (bge-small-en-v1.5-q8_0.gguf)`);
      expect(details.textContent).toContain(`llamacpp:${BGE}:384:goatcitadel-embedding-v1`);
      await click(button(container, "Download model (37 MB)"));
      expect(api.startMemoryEmbeddingModelDownload).toHaveBeenCalledWith(BGE);
    } finally {
      unmount();
    }
  });

  it("technical details show the catalog model, dimensions, profile and source", async () => {
    installGateway({ provider: "local", model: NOMIC }, localRunning);
    preferences.showTechnicalDetails = true;
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(container.textContent).toContain("Technical details"));
      const details = container.querySelector("details")!;
      expect(details.textContent).toContain(`${NOMIC} (nomic-embed-text-v1.5.Q8_0.gguf)`);
      expect(details.textContent).toContain("768");
      expect(details.textContent).toContain(`llamacpp:${NOMIC}:768:goatcitadel-embedding-v1`);
      expect(details.textContent).toContain("provider: local · source: settings");
      expect(details.textContent).toContain("running · current 120 · stale 180 · total 300");
    } finally {
      unmount();
    }
  });
});
