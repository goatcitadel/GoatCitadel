import { useEffect, useState } from "react";
import type { ChatSessionRecord } from "@goatcitadel/contracts";
import type { ComposerProps } from "./ChatTextComposer.types";
import { ChatGoal } from "./ChatGoal";
import { closeChatGoalForm, useChatGoalUi } from "./chat-goal-ui";

/** The goal of the open chat, above its message box. Channel conversations have none, and neither has an empty chat. */
export function ChatGoalSlot({
  hidden,
  session,
  activeWorkspaceId = "default",
  latestTurnId,
  composerProps,
}: {
  hidden: boolean;
  session: ChatSessionRecord | undefined;
  activeWorkspaceId: string | undefined;
  latestTurnId: string | undefined;
  composerProps: Pick<ComposerProps, "historicalReadOnly"> | null | undefined;
}) {
  const sessionId = session?.sessionId;
  // The form belongs to the chat on screen.
  useEffect(() => closeChatGoalForm, [sessionId]);
  const requested = useChatGoalUi().formSessionId === sessionId;
  // A goal started in an empty chat is shown before its first step is.
  const [openedIn, setOpenedIn] = useState<string>();
  if (sessionId && requested && openedIn !== sessionId) setOpenedIn(sessionId);
  if (hidden || !composerProps || !sessionId || session.scope === "external") return null;
  if (!latestTurnId && openedIn !== sessionId) return null;
  const identity = JSON.stringify([activeWorkspaceId, sessionId]);
  return (
    <ChatGoal
      key={identity}
      readOnly={composerProps.historicalReadOnly}
      {...{ sessionId, workspaceId: activeWorkspaceId, latestTurnId }}
    />
  );
}
