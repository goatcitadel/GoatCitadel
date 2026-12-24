import { expect, it, vi } from "vitest";
import { goalStepMessageId } from "./chat-goal-run-messages.js";
import { ChatMemoryCaptureService } from "./chat-memory-capture-service.js";

it("never learns from a goal's own step messages, only from what people write", async () => {
  const resolveLearnedMemoryPolicy = vi.fn(async () => ({ allowWrite: false }));
  const service = new ChatMemoryCaptureService({ learned: {} as never, resolveLearnedMemoryPolicy }, {} as never);
  const capture = (role: "user" | "assistant", sourceRef: string) =>
    service.extractLearnedMemory("chat-1", "I always want dark mode.", { role, sourceRef });

  await capture("user", goalStepMessageId("turn-1"));
  const isLearningRecallEnabled = vi.fn(async () => false);
  const natural = new ChatMemoryCaptureService(
    { recallStorage: { chatTurnTraces: {} }, learnings: {}, isLearningRecallEnabled } as never,
    {} as never,
  );
  const note = { workspaceId: "default", sessionId: "chat-1", turnId: "turn-1", content: "Remember dark mode." };
  await natural.captureNaturalChatMemoryIntent({ ...note, messageId: goalStepMessageId("turn-1") });
  expect(isLearningRecallEnabled).not.toHaveBeenCalled();
  await natural.captureNaturalChatMemoryIntent({ ...note, messageId: "8d0c1f" });
  expect(isLearningRecallEnabled).toHaveBeenCalledOnce();
  expect(resolveLearnedMemoryPolicy).not.toHaveBeenCalled();
  await capture("user", "8d0c1f");
  expect(resolveLearnedMemoryPolicy).toHaveBeenCalledOnce();
});
