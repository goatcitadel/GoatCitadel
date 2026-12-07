import { describe, expect, it } from "vitest";
import type { ChatCompletionRequest } from "@goatcitadel/contracts";
import { keepFollowUpInstructionsInPlace } from "./llm-follow-up-instructions.js";
import { buildAnthropicMessagesPayload } from "./llm-provider-anthropic.js";
import { buildBedrockConversePayload } from "./llm-provider-bedrock.js";

type Messages = ChatCompletionRequest["messages"];

const base: Messages = [
  { role: "system", content: "Base prompt" },
  { role: "user", content: "Make a report" },
];
const answer: Messages[number] = { role: "assistant", content: "Here is the report." };
const retry: Messages[number] = { role: "system", content: "No file was created. Create it now." };
const toolCall = {
  role: "assistant",
  content: "",
  tool_calls: [{ id: "call_1", type: "function", function: { name: "documents_create", arguments: "{}" } }],
} as unknown as Messages[number];
const toolResult: Messages[number] = { role: "tool", tool_call_id: "call_1", content: "created" };

const roles = (messages: unknown) => (messages as Array<{ role: string }>).map((message) => message.role);

describe("keepFollowUpInstructionsInPlace", () => {
  it("turns an instruction that answers the assistant's last reply into a user message", () => {
    expect(keepFollowUpInstructionsInPlace([...base, answer, retry])).toEqual([
      ...base,
      answer,
      { ...retry, role: "user" },
    ]);
  });

  it("keeps it there once the assistant has acted on it, so the sent prefix does not change", () => {
    const first = keepFollowUpInstructionsInPlace([...base, answer, retry]);
    const next = keepFollowUpInstructionsInPlace([...base, answer, retry, toolCall, toolResult]);
    expect(next.slice(0, first.length)).toEqual(first);
  });

  it.each<[string, Messages]>([
    ["context before a user message", [...base, answer, retry, { role: "user", content: "Next question" }]],
    ["an instruction after a user message", [...base, retry]],
    ["an instruction after a tool result", [...base, toolCall, toolResult, retry]],
    ["an instruction after an unanswered tool call", [...base, toolCall, retry]],
    ["an empty instruction", [...base, answer, { role: "system", content: " " }]],
  ])("leaves %s alone", (_label, messages) => {
    expect(keepFollowUpInstructionsInPlace(messages)).toEqual(messages);
  });
});

describe("providers that take the system prompt separately", () => {
  const request = { messages: [...base, answer, retry] };

  it("ends an Anthropic retry on a user message", () => {
    const payload = buildAnthropicMessagesPayload(request, "claude-test");
    expect(roles(payload.messages)).toEqual(["user", "assistant", "user"]);
    expect(JSON.stringify(payload.messages)).toContain("No file was created");
    expect(JSON.stringify(payload.system)).not.toContain("No file was created");
  });

  it("sends no empty assistant message when the nudge follows an empty answer", () => {
    const messages: Messages = [...base, { role: "assistant", content: "" }, retry];
    const payload = buildAnthropicMessagesPayload({ messages }, "claude-test");
    expect(roles(payload.messages)).toEqual(["user", "user"]);
    expect(roles(buildBedrockConversePayload({ messages }).messages)).toEqual(["user"]);
  });

  it("ends a Bedrock retry on a user message", () => {
    const payload = buildBedrockConversePayload(request);
    expect(roles(payload.messages)).toEqual(["user", "assistant", "user"]);
    expect(payload.system).toEqual([{ text: "Base prompt" }]);
  });
});
