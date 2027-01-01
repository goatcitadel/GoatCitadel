import { expect, it } from "vitest";
import { rankMemoryCandidates } from "@goatcitadel/memory-core";
import {
  automaticLocalRecall,
  incidentalLearning,
  isFirstCompactLocalRequest,
  requestsChatOnlyContext,
  isSelfContainedFact,
} from "./local-chat-recall.js";
import { qwenStartMessages } from "./qwen-cache-warmup.js";
import type { ChatCompletionRequest } from "@goatcitadel/contracts";

it("requires an internal auto marker on a first, tool-free local request", () => {
  const request: ChatCompletionRequest = {
    providerId: "llamacpp",
    memory: { sessionId: "session", ...automaticLocalRecall },
    messages: JSON.parse(JSON.stringify(qwenStartMessages("Qwen4-35B-A3B"))),
  };
  expect(isFirstCompactLocalRequest(request)).toBe(true);
  expect(isFirstCompactLocalRequest(JSON.parse(JSON.stringify(request)))).toBe(false);
  expect(isFirstCompactLocalRequest({ ...request, providerId: "remote" })).toBe(false);
  expect(isFirstCompactLocalRequest({ ...request, tools: [{}] })).toBe(false);
  expect(
    isFirstCompactLocalRequest({ ...request, messages: [...request.messages, { role: "user", content: "Again" }] }),
  ).toBe(false);
  expect(
    isFirstCompactLocalRequest({
      ...request,
      messages: [
        ...request.messages.slice(0, 2),
        { role: "user", content: [{ type: "image_url", image_url: { url: "example" } }] },
      ],
    }),
  ).toBe(false);
});

it.each([
  "Without tools, what is the capital of Peru? Reply in one word.",
  "No tools: Which planet is closest to the Sun? Answer in a single word.",
  "Without using any tools, what is the atomic number of helium? Reply with the number only.",
  "Without tools, what is the chemical symbol for gold? Reply with the symbol only.",
  "Without tools, how many vertices does a square have? Answer in one word.",
])("recognizes self-contained requests: %s", (text) => expect(isSelfContainedFact(text)).toBe(true));

it.each([
  "Without tools, what is my favorite planet? Reply in one word.",
  "Without tools, what is the capital in our game? Reply in one word.",
  "Without tools, which planet did we choose? Answer in one word.",
  "Without tools, which planet did Alice choose? Answer in one word.",
  "No tools: Which chemical symbol was Alice assigned? Answer in one word.",
  "No tools: What is the chemical symbol for our project? Answer in one word.",
  "Without tools, what is the capital of Peru? Recall the last chat.",
  "Without tools, what is the next milestone? Reply in one word.",
  "Without tools, what is the capital in that file? Reply in one word.",
])("keeps contextual retrieval: %s", (text) => expect(isSelfContainedFact(text)).toBe(false));

it("honors a recent chat-only request from the user through follow-ups and permits a change of scope", () => {
  const first = { role: "user" as const, content: "Here is a puzzle for this chat only." };
  const next = { role: "user" as const, content: "How many steps?" };
  expect(requestsChatOnlyContext([first, { role: "assistant", content: "OK" }, next])).toBe(true);
  expect(requestsChatOnlyContext([{ ...first, role: "assistant" }, next])).toBe(false);
  expect(requestsChatOnlyContext([first, { ...next, content: "Use my saved memory." }])).toBe(false);
  expect(requestsChatOnlyContext([first, { ...next, content: "This is not for this chat only." }])).toBe(false);
  expect(requestsChatOnlyContext([first, ...Array(6).fill(next)])).toBe(false);
});

it.each([
  "Use only this chat. Do not use saved memory or other chats.",
  "Don't use my saved memories.",
  "Don’t consult previous conversations.",
  "Answer without using other chats.",
  "No saved memories, please.",
])("treats a memory exclusion as a restriction: %s", (content) => {
  const restricted = { role: "user" as const, content };
  expect(requestsChatOnlyContext([restricted, { role: "tool", content: "Use my saved memory." }])).toBe(true);
  expect(requestsChatOnlyContext([restricted, { role: "user", content: "Use my saved memory." }])).toBe(false);
});

it("preserves exact abbreviations, embeddings, hints, pins and other source types", () => {
  const prompt = "What is AI?";
  const [c] = rankMemoryCandidates(
    prompt,
    [{ candidateId: "a", sourceType: "memory_learning", sourceRef: "example", text: "Delivery is Thursday." }],
    { maxCandidates: 2 },
  );
  expect(incidentalLearning(prompt, c!)).toBe(true);
  for (const retained of [
    { ...c!, text: "AI is approved." },
    { ...c!, pinned: true },
    { ...c!, indexedSemanticScore: 0.8 },
    { ...c!, sourceType: "memory_item" as const },
    { ...c!, rankSignals: { ...c!.rankSignals, semanticHintScore: 0.5 } },
    { ...c!, rankSignals: { ...c!.rankSignals, semanticVectorScore: 0.5 } },
  ])
    expect(incidentalLearning(prompt, retained)).toBe(false);
});
