// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FirstRunModelDownload } from "./FirstRunModelDownload";
import { MEMORY_EMBEDDINGS_STATUS_KEY } from "./memory-search-state";

const api = vi.hoisted(() => ({
  fetchMemoryEmbeddingsStatus: vi.fn(),
  startMemoryEmbeddingModelDownload: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/memory-embeddings", () => api);

const NOMIC = "nomic-embed-text-v1.5-q8_0";
const status = (server: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  configuredProvider: "local",
  effectiveProvider: "pseudo",
  matchMode: "word_match_only",
  source: "settings",
  localServerInstalled: true,
  server,
  reindex: { state: "idle", current: 0, stale: 0, total: 0 },
  ...extra,
});
const downloading = (bytesDownloaded: number) =>
  status({
    state: "model_missing",
    download: { jobId: "job", bytesDownloaded, totalBytes: 146_146_432, status: "running" },
  });
const ready = status({ state: "stopped" }, { matchMode: "meaning", effectiveProvider: "llamacpp" });

type Props = { active: boolean; start: boolean };
async function render(
  props: Props,
  verify: (container: HTMLElement, update: (next: Props) => Promise<void>, client: QueryClient) => Promise<void>,
  cached?: Record<string, unknown>,
) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  if (cached) client.setQueryData(MEMORY_EMBEDDINGS_STATUS_KEY, cached);
  const onOpen = vi.fn();
  const update = (next: Props) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <FirstRunModelDownload {...next} onOpen={onOpen} />
        </QueryClientProvider>,
      ),
    );
  try {
    await update(props);
    await verify(container, update, client);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
  }
}
const button = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === text);

beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("FirstRunModelDownload", () => {
  it("starts the download once, shows its progress, and says when it is in use", async () => {
    api.startMemoryEmbeddingModelDownload.mockResolvedValue(downloading(0));
    api.fetchMemoryEmbeddingsStatus.mockResolvedValue(downloading(58_000_000));
    await render({ active: true, start: true }, async (container) => {
      const announced = container.querySelector('[role="status"]')!;
      await vi.waitFor(() => expect(container.textContent).toContain("of 146 MB"));
      // The progress is polled, so it is not announced.
      expect(announced.textContent).toBe("");
      expect(api.startMemoryEmbeddingModelDownload).toHaveBeenCalledExactlyOnceWith(NOMIC);
      await act(async () => vi.advanceTimersByTimeAsync(2_100));
      expect(container.textContent).toContain("Downloading the model: 58 MB of 146 MB. You can carry on with setup");
      expect(container.querySelector("progress")!.value).toBe(58_000_000);
      api.fetchMemoryEmbeddingsStatus.mockResolvedValue(ready);
      await act(async () => vi.advanceTimersByTimeAsync(2_100));
      await vi.waitFor(() => expect(container.textContent).toContain("GoatCitadel now finds memories by meaning."));
      expect(container.querySelector("progress")).toBeNull();
      // The same region as before, so a screen reader hears it wherever setup has moved on to.
      expect(container.querySelector('[role="status"]')).toBe(announced);
      expect(announced.textContent).toContain("Model downloaded.");
      expect(api.startMemoryEmbeddingModelDownload).toHaveBeenCalledTimes(1);
    });
  });

  it("says when the download could not start, and tries again on request", async () => {
    api.startMemoryEmbeddingModelDownload.mockRejectedValueOnce(new Error("offline"));
    api.fetchMemoryEmbeddingsStatus.mockResolvedValue(status({ state: "model_missing" }));
    await render({ active: true, start: true }, async (container) => {
      await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
      expect(container.textContent).toContain("Until then, memory search matches words.");
      api.startMemoryEmbeddingModelDownload.mockResolvedValue(downloading(1_000_000));
      await act(async () => button(container, "Try again")!.click());
      await vi.waitFor(() => expect(container.querySelector("progress")).not.toBeNull());
      expect(container.querySelector('[role="alert"]')).toBeNull();
    });
  });

  it("shows the running download when only the answer to starting it was lost", async () => {
    api.fetchMemoryEmbeddingsStatus.mockResolvedValueOnce(status({ state: "model_missing" }));
    api.startMemoryEmbeddingModelDownload.mockRejectedValue(new Error("lost"));
    api.fetchMemoryEmbeddingsStatus.mockResolvedValue(downloading(20_000_000));
    await render({ active: true, start: true }, async (container) => {
      await vi.waitFor(() => expect(container.querySelector("progress")).not.toBeNull());
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(api.startMemoryEmbeddingModelDownload).toHaveBeenCalledTimes(1);
    });
  });

  it("reports why a download failed even when the answer to starting it was lost", async () => {
    api.fetchMemoryEmbeddingsStatus.mockResolvedValueOnce(status({ state: "model_missing" }));
    api.startMemoryEmbeddingModelDownload.mockRejectedValue(new Error("lost"));
    api.fetchMemoryEmbeddingsStatus.mockResolvedValue(downloading(20_000_000));
    await render({ active: true, start: true }, async (container) => {
      await vi.waitFor(() => expect(container.querySelector("progress")).not.toBeNull());
      api.fetchMemoryEmbeddingsStatus.mockResolvedValue(status({ state: "failed", failure: "sha_mismatch" }));
      await act(async () => vi.advanceTimersByTimeAsync(2_100));
      await vi.waitFor(() => expect(container.textContent).toContain("didn't match its expected checksum"));
      expect(container.textContent).not.toContain("did not start");
    });
  });

  it("says a retry did not start when the failure on record is the earlier download's", async () => {
    const failed = status({
      state: "failed",
      failure: "sha_mismatch",
      download: { jobId: "job", bytesDownloaded: 1, totalBytes: 146_146_432, status: "failed" },
    });
    api.fetchMemoryEmbeddingsStatus.mockResolvedValue(failed);
    api.startMemoryEmbeddingModelDownload.mockRejectedValue(new Error("offline"));
    await render({ active: true, start: false }, async (container) => {
      await vi.waitFor(() => expect(button(container, "Try again")).toBeDefined());
      await act(async () => button(container, "Try again")!.click());
      await vi.waitFor(() =>
        expect(container.textContent).toContain("The memory search model download did not start."),
      );
    });
  });

  it("says when the status can't be read, and reads it again on request", async () => {
    api.fetchMemoryEmbeddingsStatus.mockRejectedValue(new Error("offline"));
    await render({ active: true, start: false }, async (container) => {
      await vi.waitFor(() => expect(container.textContent).toContain("couldn't check the memory search model"));
      api.fetchMemoryEmbeddingsStatus.mockResolvedValue(status({ state: "model_missing" }));
      await act(async () => button(container, "Check again")!.click());
      await vi.waitFor(() => expect(button(container, "Download model (146 MB)")).toBeDefined());
      expect(container.textContent).not.toContain("couldn't check");
    });
  });

  it("marks what it shows as the last reading when a later check fails", async () => {
    api.startMemoryEmbeddingModelDownload.mockResolvedValue(downloading(0));
    api.fetchMemoryEmbeddingsStatus.mockResolvedValue(downloading(58_000_000));
    await render({ active: true, start: true }, async (container) => {
      await vi.waitFor(() => expect(container.querySelector("progress")).not.toBeNull());
      api.fetchMemoryEmbeddingsStatus.mockRejectedValue(new Error("offline"));
      await act(async () => vi.advanceTimersByTimeAsync(2_100));
      await vi.waitFor(() => expect(container.textContent).toContain("This is the last reading"));
      api.fetchMemoryEmbeddingsStatus.mockResolvedValue(ready);
      await act(async () => vi.advanceTimersByTimeAsync(2_100));
      await vi.waitFor(() => expect(container.textContent).toContain("now finds memories by meaning"));
      expect(container.textContent).not.toContain("last reading");
    });
  });

  it("waits for the choice to be saved, then starts the requested download once", async () => {
    api.startMemoryEmbeddingModelDownload.mockResolvedValue(downloading(0));
    api.fetchMemoryEmbeddingsStatus.mockResolvedValue(downloading(1_000_000));
    await render({ active: false, start: true }, async (container, update) => {
      expect(api.startMemoryEmbeddingModelDownload).not.toHaveBeenCalled();
      await update({ active: true, start: true });
      await vi.waitFor(() => expect(container.querySelector("progress")).not.toBeNull());
      expect(api.startMemoryEmbeddingModelDownload).toHaveBeenCalledTimes(1);
    });
  });

  it("says when a model already in use can't be checked again, without announcing a download", async () => {
    api.fetchMemoryEmbeddingsStatus.mockRejectedValue(new Error("offline"));
    await render(
      { active: true, start: false },
      async (container) => {
        await vi.waitFor(() => expect(container.textContent).toContain("This is the last reading"));
        expect(button(container, "Check again")).toBeDefined();
        expect(container.textContent).not.toContain("Model downloaded");
      },
      ready,
    );
  });

  it("offers a retry when the downloaded file failed its check", async () => {
    api.fetchMemoryEmbeddingsStatus.mockResolvedValue(status({ state: "failed", failure: "sha_mismatch" }));
    await render({ active: true, start: false }, async (container) => {
      await vi.waitFor(() => expect(container.textContent).toContain("didn't match its expected checksum"));
      expect(button(container, "Try again")).toBeDefined();
    });
  });

  it("checks again, without a new download, when the model server is what failed", async () => {
    api.fetchMemoryEmbeddingsStatus.mockResolvedValue(status({ state: "failed", failure: "restart_exhausted" }));
    await render({ active: true, start: false }, async (container) => {
      await vi.waitFor(() => expect(container.textContent).toContain("The local model server kept stopping"));
      api.fetchMemoryEmbeddingsStatus.mockResolvedValue(ready);
      await act(async () => button(container, "Try again")!.click());
      await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).toBeNull());
      expect(api.startMemoryEmbeddingModelDownload).not.toHaveBeenCalled();
    });
  });

  it("offers the download instead of starting it when the choice was applied elsewhere", async () => {
    api.fetchMemoryEmbeddingsStatus.mockResolvedValue(status({ state: "model_missing" }));
    await render({ active: true, start: false }, async (container) => {
      await vi.waitFor(() => expect(button(container, "Download model (146 MB)")).toBeDefined());
      expect(api.startMemoryEmbeddingModelDownload).not.toHaveBeenCalled();
    });
  });

  it("announces the end of a download started from its button", async () => {
    api.fetchMemoryEmbeddingsStatus.mockResolvedValue(status({ state: "model_missing" }));
    api.startMemoryEmbeddingModelDownload.mockResolvedValue(downloading(1_000_000));
    await render({ active: true, start: false }, async (container, _update, client) => {
      await vi.waitFor(() => expect(button(container, "Download model (146 MB)")).toBeDefined());
      const announced = container.querySelector('[role="status"]')!;
      button(container, "Download model (146 MB)")!.focus();
      await act(async () => button(container, "Download model (146 MB)")!.click());
      await vi.waitFor(() => expect(container.querySelector("progress")).not.toBeNull());
      // The pressed button is gone: keyboard focus stays here instead of falling back to the page.
      expect(document.activeElement).toBe(announced.parentElement);
      api.fetchMemoryEmbeddingsStatus.mockResolvedValue(ready);
      await act(async () => vi.advanceTimersByTimeAsync(2_100));
      await vi.waitFor(() => expect(announced.textContent).toContain("Model downloaded."));
      expect(announced.isConnected).toBe(true);
      // A failed check later says so, instead of repeating the success as if it were current.
      api.fetchMemoryEmbeddingsStatus.mockRejectedValue(new Error("offline"));
      await act(async () => client.refetchQueries({ queryKey: MEMORY_EMBEDDINGS_STATUS_KEY }));
      await vi.waitFor(() => expect(container.textContent).toContain("This is the last reading."));
      expect(announced.textContent).toBe("");
      api.fetchMemoryEmbeddingsStatus.mockResolvedValue(ready);
      await act(async () => button(container, "Check again")!.click());
      await vi.waitFor(() => expect(announced.textContent).toContain("Model downloaded."));
      expect(container.textContent).not.toContain("last reading");
    });
  });

  it("shows nothing and asks nothing while memory search matches words", async () => {
    await render({ active: false, start: false }, async (container) => {
      expect(container.textContent).toBe("");
      expect(api.fetchMemoryEmbeddingsStatus).not.toHaveBeenCalled();
    });
  });

  it("stays quiet when the model is already in place", async () => {
    api.fetchMemoryEmbeddingsStatus.mockResolvedValue(ready);
    await render({ active: true, start: false }, async (container) => {
      await vi.waitFor(() => expect(api.fetchMemoryEmbeddingsStatus).toHaveBeenCalled());
      expect(container.textContent).toBe("");
    });
  });
});
