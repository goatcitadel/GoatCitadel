import type {
  MissionThreadedActiveSessionSurfaceProps,
  MissionThreadedRenderSurfaceInput,
} from "@goatcitadel/threaded-surface-core";
import type { ChannelConversationContext } from "./channel-conversation";
import type { WaitingDecision } from "./chat-jump-to-latest";
import { useEffect, useRef, useState } from "react";

interface TranscriptState {
  scopeKey: string;
  streaming: boolean;
  step?: string;
  turnId?: string;
  status?: string;
  waiting: WaitingDecision;
  pending?: string;
}

export function useTranscriptAnnouncement(state: TranscriptState) {
  const { scopeKey, streaming, step, turnId, status, waiting, pending } = state;
  const lifecycle = useRef<TranscriptState>({ ...state, streaming: false, waiting: null });
  const announcedDecision = useRef<string | undefined>(undefined);
  const [announcement, setAnnouncement] = useState("");
  useEffect(() => {
    const previous = lifecycle.current;
    lifecycle.current = { scopeKey, streaming, step, turnId, status, waiting, pending };
    if (!pending || previous.scopeKey !== scopeKey) announcedDecision.current = undefined;
    if (previous.scopeKey !== scopeKey) return setAnnouncement("");
    if (streaming && !previous.streaming) return setAnnouncement("Response started.");
    // The card registers its availability one render after the stream stops. Announce the pair once.
    if (!streaming && previous.streaming) {
      if (status === "cancelled") return setAnnouncement("Response stopped.");
      if (status === "failed") return setAnnouncement("Response failed. Review the conversation details.");
      announcedDecision.current = pending;
      return setAnnouncement(pending ? "Response ended. A decision is waiting for you." : "Response ended.");
    }
    if (waiting && pending && !streaming) {
      if (announcedDecision.current === pending) return;
      announcedDecision.current = pending;
      setAnnouncement(waiting === "approval" ? "An approval is waiting for you." : "A question is waiting for you.");
      return;
    }
    if (streaming && step && step !== previous.step) return setAnnouncement(`${step}.`);
    // A durable turn may keep running after its stream closes. Ignore refreshes and old turns.
    if (!streaming && turnId && previous.turnId === turnId && previous.status !== status) {
      if (status === "running") return setAnnouncement("Work is running.");
      if (status === "waiting_for_tool") return setAnnouncement("Waiting for a tool.");
      if (status === "completed") return setAnnouncement("Response ended.");
      if (status === "cancelled") return setAnnouncement("Response stopped.");
      if (status === "failed") return setAnnouncement("Response failed. Review the conversation details.");
    }
    if ((previous.pending && !pending) || (previous.waiting && !waiting && pending)) setAnnouncement("");
  }, [scopeKey, streaming, step, turnId, status, waiting, pending]);
  return announcement;
}

export type ChatTranscriptProps = {
  workJump?: React.Ref<((target: import("./chat-current-work").WorkTarget) => void) | null>;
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
