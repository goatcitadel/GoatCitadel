import type {
  MissionThreadedActiveSessionSurfaceProps,
  MissionThreadedRenderSurfaceInput,
} from "@goatcitadel/threaded-surface-core";
import type { ChannelConversationContext } from "./channel-conversation";
import { useEffect, useRef, useState } from "react";

export function useTranscriptAnnouncement(
  sessionId: string | null,
  hasActiveStream: boolean,
  liveStep: string | undefined,
  status: string | undefined,
  decisionWaiting: boolean,
) {
  const lifecycle = useRef<{ session: string | null; running: boolean; step?: string }>({
    session: sessionId,
    running: false,
  });
  const [announcement, setAnnouncement] = useState("");
  // What follows once the answer has streamed is announced once, when it starts.
  const step = hasActiveStream ? liveStep : undefined;
  useEffect(() => {
    const previous = lifecycle.current;
    if (previous.session !== sessionId) setAnnouncement("");
    else if (hasActiveStream && !previous.running) setAnnouncement("Response started.");
    else if (step && step !== previous.step) setAnnouncement(`${step}.`);
    else if (!hasActiveStream && previous.running)
      setAnnouncement(
        status === "cancelled"
          ? "Response stopped."
          : status === "failed"
            ? "Response failed. Review the conversation details."
            : decisionWaiting
              ? "Response ended. A decision is waiting for you."
              : "Response ended.",
      );
    lifecycle.current = { session: sessionId, running: hasActiveStream, step };
  }, [sessionId, hasActiveStream, status, decisionWaiting, step]);
  return announcement;
}

export type ChatTranscriptProps = {
  props: MissionThreadedActiveSessionSurfaceProps;
  /** Set when the open conversation is held through a channel; callers keep the object stable. */
  channel?: ChannelConversationContext;
  gatewayUnavailable?: boolean;
  receipt?: MissionThreadedRenderSurfaceInput["changePlanReceipt"];
  onInspectTurn?: (turnId: string) => void;
  onInspectRun?: (turnId: string) => void;
  onOpenArtifact?: (turnId: string, artifactId?: string) => void;
  onReviewPlan?: MissionThreadedRenderSurfaceInput["onReviewChangePlan"];
  /** Opens a fresh conversation; a failed turn offers it when the conversation is too long for the model. */
  onNewConversation?: () => void;
  /** Opens the composer's model choice. Callers keep it stable. */
  onChooseModel?: () => void;
};
