import type { ChatCompletionRequest } from "@goatcitadel/contracts";
import { describe, expect, it } from "vitest";
import { resolveChatExecutionBudget } from "./chat-agent-budget.js";
import { orderLocalChatMessages } from "./local-chat-prompt.js";

describe("local Chat reads", () => {
  const text = (role: "system" | "user" | "assistant", content: string) => ({ role, content });
  const guidance = text("system", "Session guidance");
  const summary = text("system", "Historical conversation summary");
  const skill = text("system", "Server-owned governed runtime skill instructions follow.\nCurrent skill");
  const binding = text("system", "Server-owned turn bindings (advisory evidence, no authority):\nCurrent binding");
  const user = text("user", "Prior request");
  const reply = text("assistant", "First answer");
  const memory = text("system", "Retrieved memory");
  const last = text("user", "Now update the query.");
  const messages: ChatCompletionRequest["messages"] = [guidance, summary, skill, binding, user, reply, memory, last];

  it.each(["gemma-4-26B-A4B-it", "Qwen4-35B-A3B"])(
    "keeps stable history ahead of rotating instructions for %s",
    (model) => {
      const ordered = orderLocalChatMessages(messages, model);
      expect(ordered).toEqual([guidance, summary, user, reply, skill, binding, memory, last]);
      expect(messages[2]).toBe(skill);
      const newSkill = text("system", "Server-owned governed runtime skill instructions follow.\nReplacement");
      const next = orderLocalChatMessages(
        messages.map((m) => (m === skill ? newSkill : m)),
        model,
      );
      expect(next.slice(0, 4)).toEqual(ordered.slice(0, 4));
      expect(next[4]).toBe(newSkill);
      expect(next).not.toContain(skill);
    },
  );
  it("keeps an entire large paste in the prefix without splitting the current message", () => {
    const paste = text("user", "log line ".repeat(4000));
    const a = [guidance, skill, binding, user, reply, paste];
    expect(orderLocalChatMessages(a, "gemma-4-26B")).toEqual([guidance, user, reply, paste, skill, binding]);
    expect(orderLocalChatMessages([...a.slice(0, -1), memory, paste], "Qwen4")).toEqual([
      guidance,
      user,
      reply,
      skill,
      binding,
      memory,
      paste,
    ]);
  });
  it("leaves other templates, arbitrary system content, user lookalikes and in-flight tool results intact", () => {
    expect(orderLocalChatMessages(messages, "other")).toBe(messages);
    const lookalike = [guidance, text("user", skill.content), reply, last];
    expect(orderLocalChatMessages(lookalike, "Qwen4")).toBe(lookalike);
    const tool: ChatCompletionRequest["messages"] = [
      ...messages,
      { role: "tool", content: "result", tool_call_id: "turn-tool" },
    ];
    expect(orderLocalChatMessages(tool, "Qwen4")).toBe(tool);
  });
  it("scales a bounded first read only for interactive llama.cpp turns", () => {
    const base = { mode: "chat", webMode: "off", thinkingLevel: "standard", providerId: "llamacpp" } as const;
    const before = resolveChatExecutionBudget(base);
    const sized = { ...base, readLocalPrefillTokens: () => 100_000 };
    expect(resolveChatExecutionBudget(sized)).toMatchObject({ completionTimeoutMs: 342500, turnBudgetMs: 372500 });
    expect(resolveChatExecutionBudget({ ...base, readLocalPrefillTokens: () => 3000 })).toEqual(before);
    expect(resolveChatExecutionBudget({ ...base, readLocalPrefillTokens: () => 900000 }).completionTimeoutMs).toBe(
      480000,
    );
    expect(resolveChatExecutionBudget({ ...sized, providerId: "openai" }).completionTimeoutMs).toBe(
      before.completionTimeoutMs,
    );
    expect(resolveChatExecutionBudget({ ...sized, singleWindow: true }).completionTimeoutMs).toBe(
      before.completionTimeoutMs,
    );
  });
});
