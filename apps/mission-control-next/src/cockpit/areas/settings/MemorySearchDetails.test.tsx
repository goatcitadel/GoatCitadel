// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryEmbeddingsStatus } from "@goatcitadel/contracts";
import { MemorySearchLocalModel } from "./MemorySearchLocalModel";
import { MemorySearchTechnicalDetails } from "./MemorySearchTechnicalDetails";
import { SMALLER_DOWNLOAD } from "./memory-search-state";

vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const useUiPreferences = actual.useUiPreferences as () => Record<string, unknown>;
  return { ...actual, useUiPreferences: () => ({ ...useUiPreferences(), showTechnicalDetails: true }) };
});

const NOMIC = "nomic-embed-text-v1.5-q8_0";
const mounted: Array<() => void> = [];

async function render(node: React.ReactNode): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(node));
  mounted.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  return container;
}

afterEach(() => {
  while (mounted.length) mounted.pop()!();
});

const downloading = { kind: "downloading", bytes: 10, total: 100, percent: 10, jobId: "job-1" } as const;

describe("MemorySearchLocalModel", () => {
  it("says a download of the saved model starts search on its own", async () => {
    const container = await render(
      <MemorySearchLocalModel
        phase={downloading}
        model={SMALLER_DOWNLOAD}
        busy={false}
        disabled={false}
        onDownload={() => {}}
      />,
    );
    expect(container.textContent).toContain("starts on its own");
  });

  it("says a download of a model the setting does not name still needs approval", async () => {
    const container = await render(
      <MemorySearchLocalModel
        phase={downloading}
        model={SMALLER_DOWNLOAD}
        busy={false}
        disabled={false}
        awaitsApproval
        onDownload={() => {}}
      />,
    );
    expect(container.textContent).toContain("review and approve the change below");
    expect(container.textContent).not.toContain("starts on its own");
  });
});

describe("MemorySearchTechnicalDetails", () => {
  it("describes a remote draft from the draft alone, never with the active local model", async () => {
    const status: MemoryEmbeddingsStatus = {
      configuredProvider: "local",
      effectiveProvider: "llamacpp",
      matchMode: "meaning",
      source: "settings",
      modelId: NOMIC,
      dimensions: 768,
      server: { state: "running", modelId: NOMIC },
      reindex: {
        state: "idle",
        targetProfileId: `llamacpp:${NOMIC}:768:goatcitadel-embedding-v1`,
        current: 3,
        stale: 0,
        total: 3,
      },
    };
    const container = await render(
      <MemorySearchTechnicalDetails
        status={status}
        saved={{ provider: "local", model: NOMIC }}
        draft={{ provider: "remote", url: "https://embed.example.test/v1", model: "text-embed-3", dimensions: "256" }}
        dirty
        phase={{ kind: "ready" }}
      />,
    );
    const rows = Object.fromEntries(
      [...container.querySelectorAll("dt")].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]),
    );
    expect(rows["Model id"]).toBe("text-embed-3 (remote)");
    expect(rows["Dimensions"]).toBe("256");
    expect(rows["Profile id"]).toBe("remote:text-embed-3:256:goatcitadel-embedding-v1 (after save)");
    expect(container.textContent).not.toContain(`${NOMIC} (`);
  });
});
