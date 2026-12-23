import { describe, expect, it, vi } from "vitest";
import { createChatMediaProps } from "./createChatMediaProps";

function build(voiceTalkActive: boolean) {
  const handleToggleVoiceTalk = vi.fn<(_intent?: "stop") => Promise<void>>().mockResolvedValue(undefined);
  const handleToggleLiveVoice = vi.fn<(_intent?: "stop") => Promise<void>>().mockResolvedValue(undefined);
  const blockHistoricalMutation = vi.fn(() => true);
  const props = createChatMediaProps({
    selectedSessionId: "session-1",
    sending: false,
    historicalModeActive: true,
    blockHistoricalMutation,
    loadModelsForProvider: vi.fn() as never,
    handlePrefPatch: vi.fn() as never,
    multimodal: {
      voiceTalkActive,
      handleToggleVoiceTalk,
      liveVoiceActive: voiceTalkActive,
      handleToggleLiveVoice,
    } as never,
  });
  return { props, handleToggleVoiceTalk, handleToggleLiveVoice, blockHistoricalMutation };
}

describe("createChatMediaProps talk control while viewing older messages", () => {
  it("still stops Talk that is running", () => {
    const { props, handleToggleVoiceTalk, blockHistoricalMutation } = build(true);
    props.onToggleVoiceTalk?.();
    expect(handleToggleVoiceTalk).toHaveBeenCalledExactlyOnceWith("stop");
    expect(blockHistoricalMutation).not.toHaveBeenCalled();
  });

  it("lets an active live voice session stop without allowing a new session", () => {
    const active = build(true);
    active.props.onToggleLiveVoice?.();
    expect(active.handleToggleLiveVoice).toHaveBeenCalledExactlyOnceWith("stop");
    expect(active.blockHistoricalMutation).not.toHaveBeenCalled();
    const idle = build(false);
    idle.props.onToggleLiveVoice?.();
    expect(idle.blockHistoricalMutation).toHaveBeenCalledOnce();
    expect(idle.handleToggleLiveVoice).not.toHaveBeenCalled();
  });

  it("stops Talk that is only starting, and never starts it", () => {
    const { props, handleToggleVoiceTalk, blockHistoricalMutation } = build(false);
    props.onStopVoiceTalk?.();
    expect(handleToggleVoiceTalk).toHaveBeenCalledExactlyOnceWith("stop");
    expect(blockHistoricalMutation).not.toHaveBeenCalled();
  });

  it("does not start Talk", () => {
    const { props, handleToggleVoiceTalk, blockHistoricalMutation } = build(false);
    props.onToggleVoiceTalk?.();
    expect(blockHistoricalMutation).toHaveBeenCalledOnce();
    expect(handleToggleVoiceTalk).not.toHaveBeenCalled();
  });
});
