import http from "node:http";
import { afterEach, expect, it, vi } from "vitest";

// An allowlisted public name that resolves to this computer stands in for DNS rebinding.
const dnsState = vi.hoisted(() => ({ rebound: new Set<string>(), lookups: [] as string[] }));
vi.mock("node:dns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns")>();
  const lookup = ((hostname: string, options: unknown, callback: (...args: unknown[]) => void) => {
    if (!dnsState.rebound.has(hostname)) {
      return (actual.lookup as unknown as (...args: unknown[]) => void)(hostname, options, callback);
    }
    dnsState.lookups.push(hostname);
    const all = typeof options === "object" && options !== null && (options as { all?: boolean }).all;
    if (all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
    else callback(null, "127.0.0.1", 4);
  }) as typeof actual.lookup;
  return { ...actual, lookup, default: { ...actual, lookup } };
});

const { generateEmbedding } = await import("./local-embeddings.js");
const { setEmbeddingRuntimeSource } = await import("./embedding-runtime-source.js");

afterEach(() => {
  setEmbeddingRuntimeSource(undefined);
  dnsState.rebound.clear();
  dnsState.lookups.length = 0;
});

it("refuses a settings remote host that resolves to a private address before anything is sent", async () => {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url ?? "");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8] }] }));
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
  try {
    dnsState.rebound.add("embeddings.example.com");
    setEmbeddingRuntimeSource({
      provider: "remote",
      url: `http://embeddings.example.com:${port}/v1/embeddings`,
      modelId: "text-embedding-3-small",
      dimensions: 8,
      apiKey: "settings-secret-key",
      timeoutMs: 2_000,
      egressAllowlist: ["embeddings.example.com"],
    });
    const generated = await generateEmbedding("my dog", new Date(), undefined, { purpose: "memory_write" });
    expect(generated.method).toBe("pseudo-embedding");
    expect(generated.profile.fallbackReason).toBe("remote_resolved_address_blocked");
    expect(dnsState.lookups).toContain("embeddings.example.com");
    expect(hits).toEqual([]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
