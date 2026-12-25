import { useRef } from "react";
import { useStableHandler } from "../../../features/threaded-surface/useStableHandler";
import type { ModelOptionsRequest } from "./ChatModelOptionsButton";

/** What a failed answer's card can ask of the rest of Chat. Both stay stable, so settled turns never render again. */
export function useTranscriptRequests(createConversation: () => void) {
  /** The composer fills this while mounted, since it owns the model choice. */
  const chooseModelRequest: ModelOptionsRequest = useRef(null);
  return {
    startNewConversation: useStableHandler(createConversation),
    chooseModel: useStableHandler(() => chooseModelRequest.current?.()),
    chooseModelRequest,
  };
}
