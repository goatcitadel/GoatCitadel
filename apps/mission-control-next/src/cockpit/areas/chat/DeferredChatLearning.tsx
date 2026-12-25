import { isChatTurnTerminalStatus, type ChatThreadTurnRecord } from "@goatcitadel/contracts";
import { lazy } from "react";
import { DeferredChatLeaf } from "./DeferredChatLeaves";

const ChatLearningDisclosure = lazy(async () => ({
  default: (await import("./ChatLearningDisclosure")).ChatLearningDisclosure,
}));
const ChatLearnedFactNotices = lazy(async () => ({
  default: (await import("./ChatLearnedFactNotice")).ChatLearnedFactNotices,
}));
const ChatLearnedSkillNotices = lazy(async () => ({
  default: (await import("./ChatLearnedSkillNotice")).ChatLearnedSkillNotices,
}));

/** What a finished turn taught: the facts and skills learned from it, then "Memory and learning". Each fails on its own. */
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
      <DeferredChatLeaf label="Learned facts" identity={turn.turnId} loadingVisible={false}>
        <ChatLearnedFactNotices
          sessionId={scope.sessionId}
          workspaceId={workspaceId}
          messageId={turn.trace.userMessageId}
          readOnly={readOnly}
        />
      </DeferredChatLeaf>
      <DeferredChatLeaf label="Learned skills" identity={turn.turnId} loadingVisible={false}>
        <ChatLearnedSkillNotices {...scope} />
      </DeferredChatLeaf>
      <DeferredChatLeaf label="Memory and learning" identity={turn.turnId} loadingVisible={false}>
        <ChatLearningDisclosure {...scope} />
      </DeferredChatLeaf>
    </>
  );
}
