import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { ChatCompletionRequest } from "@goatcitadel/contracts";
import { createMockStorage, createToolCatalog } from "./chat-turn-agent-runner-test-fixtures.js";
import { ChatTurnAgentRunner } from "./chat-turn-agent-runner.js";

it("answers questions about a pasted document from the text, without a search or a coding run", async () => {
  const document = fs.readFileSync(path.resolve(import.meta.dirname, "../../../../AGENTS.md"), "utf8").trim();
  const content = `${document}\n\nUsing only the document above:\n1. What owns memory lifecycle behavior for operators?`;
  const createChatCompletion = vi.fn(async (_request: ChatCompletionRequest) => ({
    model: "model",
    choices: [
      { index: 0, finish_reason: "stop", message: { role: "assistant" as const, content: "MemoryLifecycleService." } },
    ],
  }));
  const invokeTool = vi.fn(async () => ({
    outcome: "executed" as const,
    policyReason: "allowed",
    auditEventId: "audit",
    result: { results: [] },
  }));
  const result = await new ChatTurnAgentRunner({
    storage: createMockStorage() as never,
    listToolCatalog: () => createToolCatalog(["browser.search", "fs.read", "fs.list", "fs.stat"]),
    invokeTool,
    createChatCompletion,
  }).run({
    sessionId: "session",
    turnId: "turn",
    userMessageId: "user",
    content,
    mode: "chat",
    providerId: "llamacpp",
    model: "Qwen4-35B-A3B",
    webMode: "auto",
    memoryMode: "off",
    thinkingLevel: "off",
    toolAutonomy: "safe_auto",
    policyRunId: "durable-run",
    historyMessages: [{ role: "user", content }],
  });

  expect(invokeTool).not.toHaveBeenCalled();
  expect(createChatCompletion).toHaveBeenCalledOnce();
  // The model still gets the whole document.
  expect(JSON.stringify(createChatCompletion.mock.calls[0]![0].messages)).toContain("Goatherder");
  expect(result.assistantContent).toBe("MemoryLifecycleService.");
  expect(result.turnTrace.status).toBe("completed");
});
