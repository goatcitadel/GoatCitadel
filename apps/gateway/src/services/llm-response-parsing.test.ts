import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_CHAT_COMPLETION_TIMEOUT_MS } from "./llm-completion-helpers.js";
import { parseProviderJsonResponse } from "./llm-response-parsing.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("parseProviderJsonResponse", () => {
  it("parses provider JSON through the bounded response reader", async () => {
    await expect(parseProviderJsonResponse("chat completion", new Response('{"ok":true}'))).resolves.toEqual({
      ok: true,
    });
  });

  it("reads an answer that was opened at once and finished as late as the longest call allows", async () => {
    vi.useFakeTimers();
    const encoder = new TextEncoder();
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
      },
    });
    stream.enqueue(encoder.encode("\n"));

    const answer = parseProviderJsonResponse("chat completion", new Response(body));
    // Fails here when the read gives up on the way.
    await Promise.race([answer, vi.advanceTimersByTimeAsync(MAX_CHAT_COMPLETION_TIMEOUT_MS - 1_000)]);
    stream.enqueue(encoder.encode('{"ok":true}'));
    stream.close();

    await expect(answer).resolves.toEqual({ ok: true });
  });

  it("keeps malformed JSON errors provider-attributed with a bounded body snippet", async () => {
    await expect(
      parseProviderJsonResponse("chat completion", new Response("<html><body>bad gateway</body></html>")),
    ).rejects.toThrow("chat completion returned malformed JSON");
  });

  it("rejects oversized provider bodies before parsing", async () => {
    await expect(
      parseProviderJsonResponse(
        "chat completion",
        new Response("{}", {
          headers: { "content-length": String(2 * 1024 * 1024 + 1) },
        }),
      ),
    ).rejects.toThrow("chat completion response body exceeded 2097152 bytes");
  });
});
