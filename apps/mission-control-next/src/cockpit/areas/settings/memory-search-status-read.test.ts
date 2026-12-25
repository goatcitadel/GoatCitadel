import { afterEach, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { fetchMemoryEmbeddingsStatus } from "@goatcitadel/mission-control-shared/api/memory-embeddings";
import { MEMORY_EMBEDDINGS_STATUS_KEY } from "./memory-search-state";

/** The Gateway client shares identical reads that are under way, so a read made to see a change must not join an older one. */
afterEach(() => vi.unstubAllGlobals());

it("a re-read after a change never gets the answer to an earlier read", async () => {
  const answers: Array<(state: string) => void> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          answers.push((state) =>
            resolve(
              new Response(JSON.stringify({ server: { state } }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            ),
          );
        }),
    ),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const queryKey = MEMORY_EMBEDDINGS_STATUS_KEY;
  const read = () => client.fetchQuery({ queryKey, queryFn: fetchMemoryEmbeddingsStatus });
  const earlier = read().catch(() => undefined);
  await vi.waitFor(() => expect(answers).toHaveLength(1));
  await client.cancelQueries({ queryKey });
  const later = read();
  await vi.waitFor(() => expect(answers).toHaveLength(2));
  answers[0]!("model_missing");
  answers[1]!("failed");
  await expect(later).resolves.toMatchObject({ server: { state: "failed" } });
  await earlier;
  client.clear();
});
