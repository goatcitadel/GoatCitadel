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
  const rows = Array.from(
    { length: 420 },
    (_, i) => `Record ${i} | finance | review complete | no action pending\r\n`,
  ).join("");
  const question = "Which category appears most often?\r\n";
  const qwen = "Qwen4-35B-A3B";

  it("preserves the paste and creates the same user boundary in the next Qwen request", () => {
    const paste = text("user", rows + question);
    const input = [guidance, skill, binding, user, reply, paste];
    const ordered = orderLocalChatMessages(input, qwen);
    const prefix = [guidance, user, reply, text("user", rows), text("user", question)];
    expect(ordered).toEqual([...prefix, skill, binding]);
    const next = orderLocalChatMessages([guidance, binding, user, reply, paste, reply, last], qwen);
    expect(next.slice(0, prefix.length)).toEqual(prefix);
    const noSkill = orderLocalChatMessages([guidance, user, reply, paste, reply, last], qwen);
    expect(noSkill.slice(0, prefix.length)).toEqual(prefix);
    expect(input).toEqual([guidance, skill, binding, user, reply, text("user", rows + question)]);
  });

  it("repeats the exact Qwen source checkpoint across a change in active skill instructions", () => {
    const body =
      "src/main.ts\r\n```ts\r\n" +
      Array.from({ length: 700 }, (_, i) => `export const line${i} = ${i};\r\n`).join("") +
      "```\r\n\r\n";
    const paste = text("user", body + question);
    const prefix = [guidance, user, reply, text("user", body), text("user", question)];
    const current = orderLocalChatMessages([guidance, skill, binding, user, reply, paste], qwen);
    expect(current).toEqual([...prefix, skill, binding]);
    expect(
      current
        .slice(3, 5)
        .map((item) => item.content)
        .join(""),
    ).toBe(paste.content);
    const next = orderLocalChatMessages([guidance, binding, user, reply, paste, reply, last], qwen);
    expect(next.slice(0, prefix.length)).toEqual(prefix);
    expect(orderLocalChatMessages([guidance, paste], "gemma-4-26B")).toContainEqual(paste);
    for (const content of [body, body.replace("```ts", "```text") + question, body.slice(0, -7) + question]) {
      const other = text("user", content);
      expect(orderLocalChatMessages([guidance, other], qwen)).toContainEqual(other);
    }
  });

  it("keeps ordinary text, non-source fences, unfinished rows and other models intact", () => {
    for (const value of [
      rows,
      rows + "Record 421 | exception | urgent | stop\n",
      rows + "Comment | another field\n" + question,
      rows + "   \n",
      "~~~text\n" + rows + "~~~\n" + question,
      "Plain prose. ".repeat(2000) + "\n" + question,
      rows.slice(0, 5000) + question,
    ]) {
      const paste = text("user", value);
      expect(orderLocalChatMessages([guidance, skill, user, reply, paste], qwen)).toContainEqual(paste);
    }
    const paste = text("user", rows + question);
    for (const model of ["gemma-4-26B-A4B-it", "Qwen4-other", "other"]) {
      expect(orderLocalChatMessages([guidance, skill, user, reply, paste], model)).toContainEqual(paste);
    }
    const named = { ...paste, name: "operator" };
    expect(orderLocalChatMessages([guidance, skill, user, reply, named], qwen)).toContainEqual(named);
    const rich = { role: "user" as const, content: [{ type: "text" as const, text: paste.content }] };
    expect(orderLocalChatMessages([guidance, skill, user, reply, rich], qwen)).toContainEqual(rich);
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
