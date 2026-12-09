import { isChatTurnTerminalStatus, type ChatThreadTurnRecord } from "@goatcitadel/contracts";
import { lazy } from "react";
import { DeferredChatLeaf } from "./DeferredChatLeaves";

const ChatLearningDisclosure = lazy(async () => ({
  default: (await import("./ChatLearningDisclosure")).ChatLearningDisclosure,
}));
const ChatLearnedSkillNotices = lazy(async () => ({
  default: (await import("./ChatLearnedSkillNotice")).ChatLearnedSkillNotices,
}));

/** What a finished turn taught: the skills learned from it, then "Memory and learning". Each fails on its own. */
export function DeferredChatLearning({
  turn,
  workspaceId,
  streaming,
  readOnly,
}: {
  turn: ChatThreadTurnRecord;
  workspaceId?: string;
  streaming: boolean;
  readOnly?: boolean;
}) {
  if (streaming || !workspaceId || !isChatTurnTerminalStatus(turn.trace.status)) return null;
  const scope = { sessionId: turn.trace.sessionId, workspaceId, turnId: turn.turnId, readOnly };
  return (
    <>
      <DeferredChatLeaf label="Learned skills" identity={turn.turnId} loadingVisible={false}>
        <ChatLearnedSkillNotices {...scope} />
      </DeferredChatLeaf>
      <DeferredChatLeaf label="Memory and learning" identity={turn.turnId} loadingVisible={false}>
        <ChatLearningDisclosure {...scope} />
      </DeferredChatLeaf>
    </>
  );
}
