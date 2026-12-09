import { describe, expect, it, vi } from "vitest";
import { createChatMediaProps } from "./createChatMediaProps";

function build(voiceTalkActive: boolean) {
  const handleToggleVoiceTalk = vi.fn(async () => undefined);
  const blockHistoricalMutation = vi.fn(() => true);
  const props = createChatMediaProps({
    selectedSessionId: "session-1",
    sending: false,
    historicalModeActive: true,
    blockHistoricalMutation,
    loadModelsForProvider: vi.fn() as never,
    handlePrefPatch: vi.fn() as never,
    multimodal: { voiceTalkActive, handleToggleVoiceTalk } as never,
  });
  return { props, handleToggleVoiceTalk, blockHistoricalMutation };
}

describe("createChatMediaProps talk control while viewing older messages", () => {
  it("still stops Talk that is running", () => {
    const { props, handleToggleVoiceTalk, blockHistoricalMutation } = build(true);
    props.onToggleVoiceTalk?.();
    expect(handleToggleVoiceTalk).toHaveBeenCalledOnce();
    expect(blockHistoricalMutation).not.toHaveBeenCalled();
  });

  it("does not start Talk", () => {
    const { props, handleToggleVoiceTalk, blockHistoricalMutation } = build(false);
    props.onToggleVoiceTalk?.();
    expect(blockHistoricalMutation).toHaveBeenCalledOnce();
    expect(handleToggleVoiceTalk).not.toHaveBeenCalled();
  });
});
