import { describe, expect, it } from "vitest";
import { interruptedTurnMemoryMode, messageMaySaveMemory } from "./memory-turn-limits.js";

const storage = (modes: string[], agentId?: string, usedNotes = false) =>
  ({
    chatTurnTraces: { listMemoryModesByMessage: async () => modes },
    chatSessionPrefs: { get: async () => ({ agentId }) },
    agentNotes: { hasUsedNotes: async () => usedNotes },
    agentProfiles: { find: async () => undefined },
  }) as unknown as Parameters<typeof messageMaySaveMemory>[0];

describe("whether a message may be learned from", () => {
  it.each([
    [["auto"], true],
    [["on", "auto"], true],
    [["auto", "read_only"], false],
    [["off"], false],
  ])("follows every turn it belongs to: %j", async (modes, expected) => {
    expect(await messageMaySaveMemory(storage(modes), "chat", "message")).toBe(expected);
  });

  it("follows the chat's agent outside a turn, and saves nothing when that agent is gone", async () => {
    expect(await messageMaySaveMemory(storage([]), "chat", "message")).toBe(true);
    expect(await messageMaySaveMemory(storage([], "deleted"), "chat", "message")).toBe(false);
  });

  it("learns nothing in a chat where an agent used its own notes, whoever answers", async () => {
    expect(await messageMaySaveMemory(storage(["auto"], undefined, true), "chat", "message")).toBe(false);
    expect(await interruptedTurnMemoryMode(storage([], undefined, true), "chat", "auto")).toBe("read_only");
  });

  it("records no wider mode than its agent allows for a turn that stopped early", async () => {
    expect(await interruptedTurnMemoryMode(storage([]), "chat", "auto")).toBe("auto");
    expect(await interruptedTurnMemoryMode(storage([], "deleted"), "chat", "auto")).toBe("off");
  });
});
