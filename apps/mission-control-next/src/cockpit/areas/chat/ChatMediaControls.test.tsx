// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ChatMediaControls, type ChatMediaProps } from "./ChatMediaControls";

it.each([
  { liveVoiceAvailable: false, voiceInputAvailable: false },
  { historicalReadOnly: true },
  { sending: true },
  { voiceBusy: true },
  { sessionControlBanner: {} as NonNullable<ChatMediaProps["sessionControlBanner"]> },
])("leaves active voice controls stoppable while preventing starts with %o", (block) => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const live = vi.fn();
  const talk = vi.fn();
  function render(active: boolean) {
    const props: ChatMediaProps = {
      draft: "",
      historicalReadOnly: false,
      sending: false,
      liveVoiceAvailable: true,
      voiceInputAvailable: true,
      liveVoiceActive: active,
      voiceTalkActive: active,
      voiceTalkLoopEnabled: true,
      onToggleLiveVoice: live,
      onToggleVoiceTalk: talk,
      ...block,
    };
    act(() => root.render(<ChatMediaControls props={props} />));
  }
  const button = (label: string) => [...host.querySelectorAll("button")].find((node) => node.textContent === label)!;
  try {
    render(true);
    button("Stop live voice").click();
    button("Stop talking").click();
    expect(live).toHaveBeenCalledOnce();
    expect(talk).toHaveBeenCalledOnce();
    render(false);
    expect(button("Live voice").disabled).toBe(true);
    expect(button("Talk").disabled).toBe(true);
    expect(button("Transcribe audio").disabled).toBe(true);
  } finally {
    act(() => root.unmount());
  }
});
