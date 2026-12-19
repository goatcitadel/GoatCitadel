import { useLayoutEffect } from "react";
import { useVoiceTalkComposerSend } from "./controller/useVoiceTalkComposerSend";
import { useChatMultimodalControls, type ChatMultimodalInput } from "./useChatMultimodalControls";

export type DeferredChatMultimodalInput = Omit<ChatMultimodalInput, "sendVoiceText"> &
  Pick<Parameters<typeof useVoiceTalkComposerSend>[0], "sendHandlerRef" | "onUnconfirmed">;

export function ChatMultimodalRuntime({
  input,
  publish,
}: {
  input: DeferredChatMultimodalInput;
  publish: (controls: ReturnType<typeof useChatMultimodalControls>) => void;
}) {
  // Load the spoken draft handoff with the media controls, on first use.
  const sendVoiceText = useVoiceTalkComposerSend({
    draft: input.draft,
    setDraft: input.setDraft,
    sendHandlerRef: input.sendHandlerRef,
    ownerRef: input.selectionRevisionRef,
    onUnconfirmed: input.onUnconfirmed,
  });
  const controls = useChatMultimodalControls({ ...input, sendVoiceText });
  useLayoutEffect(() => publish(controls));
  return null;
}
