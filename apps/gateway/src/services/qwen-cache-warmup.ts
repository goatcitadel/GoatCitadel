import {
  buildBaseAgentSystemPrompt,
  renderBaseAgentSystemPromptBlocks,
  COMPACT_LOCAL_CHAT_PREFIX,
} from "./base-agent-system-prompt.js";
import { runtimeGuidanceFrame } from "./guidance-service.js";
import {
  CHAT_TURN_BINDING_INSTRUCTION_PREFIX,
  classifyWorkPassport,
  formatWorkPassportInstruction,
} from "./work-passport-service.js";
import { readBoundedResponseJson } from "./bounded-response-reader.js";
import { QWEN_THINKING_OFF } from "./local-chat-prompt.js";
import type { QwenBootstrap } from "./qwen-bootstrap.js";

// Match the ordinary empty Mission chat without reading a workspace or creating a turn.
// Real turns independently resolve their own profile, instructions, memory and policy.
// llama.cpp can only reuse the tokens that match the actual request.
export function qwenStartMessages(model: string, now = new Date()) {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const date = now.toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: timezone,
  });
  const blocks = renderBaseAgentSystemPromptBlocks(
    buildBaseAgentSystemPrompt({
      compactLocal: true,
      // Match the default interactive Chat. A disabled feature gets a different tail at dispatch.
      chatTimersEnabled: true,
      mode: "chat",
      runtimeInfo: { date, timezone, model, providerId: "llamacpp", channel: "mission", mode: "chat" },
      toolset: { toolNames: [] },
      toolsUnavailableReason: "manual_autonomy",
    }),
  );
  const { header, immutableSafetyFooter } = runtimeGuidanceFrame("default");
  const passport = classifyWorkPassport({ configured: false, primaryDomains: [] }, "Hi");
  const binding = [CHAT_TURN_BINDING_INSTRUCTION_PREFIX, ...formatWorkPassportInstruction(passport)].join("\n");
  return [
    { role: "system", content: [...blocks, { type: "text", text: [header, immutableSafetyFooter].join("\n\n") }] },
    { role: "system", content: binding },
    { role: "user", content: "Hi" },
  ] as const;
}

// Acquiring a provider lease here would deadlock on our own startup. Only send
// built-in instructions to the newly spawned loopback server, never Chat data.
export async function warmQwenCache(
  baseUrl: string,
  model: string,
  signal: AbortSignal,
  bootstrap?: QwenBootstrap,
): Promise<"completed" | "unavailable"> {
  signal.throwIfAborted();
  try {
    const url = new URL(baseUrl);
    if (
      url.protocol !== "http:" ||
      !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/v1"
    )
      return "unavailable";
    const timeoutMs = 60_000;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    async function post(path: string, body: Record<string, unknown>) {
      const response = await fetch(new URL(path, url), {
        method: "POST",
        redirect: "error",
        signal: deadline,
        headers: {
          "content-type": "application/json",
          ...(bootstrap ? { authorization: "Bearer " + bootstrap.key } : {}),
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("Qwen warmup unavailable");
      }
      return readBoundedResponseJson<Record<string, unknown>>(response, {
        maxBytes: 64 * 1024,
        timeoutMs,
        label: "Qwen cache warmup",
      });
    }

    // A completed dummy conversation can leave the last recurrent checkpoint
    // beyond the shared prefix. Prefill only through the final stable system token.
    const messages = qwenStartMessages(model);
    const { prompt } = await post("/apply-template", {
      model,
      ...QWEN_THINKING_OFF,
      messages,
    });
    if (typeof prompt !== "string") return "unavailable";
    const offset = prompt.indexOf(COMPACT_LOCAL_CHAT_PREFIX);
    if (offset < 0 || offset > 1024) return "unavailable";
    const binding = messages[1].content;
    const last = prompt.indexOf(binding, offset + COMPACT_LOCAL_CHAT_PREFIX.length);
    if (last < 0) return "unavailable";
    const prefix = prompt.slice(0, last + binding.length);
    if (bootstrap) {
      await bootstrap.run(post, prefix, prompt);
      return "completed";
    }
    const result = await post("/completion", {
      prompt: prefix,
      n_predict: 1,
      cache_prompt: true,
      stream: false,
    });
    return typeof result.tokens_evaluated === "number" && result.tokens_evaluated > 0 ? "completed" : "unavailable";
  } catch {
    signal.throwIfAborted();
    return "unavailable";
  }
}
