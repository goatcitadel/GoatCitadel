import { lazy, useState } from "react";
import { DeferredChatLeaf } from "./DeferredChatLeaves";
import type { ComposerProps } from "./ChatTextComposer.types";

const load = () => import("./ChatAgentChoice");
const ChatAgentChip = lazy(async () => ({ default: (await load()).ChatAgentChip }));
const ChatAgentDialog = lazy(async () => ({ default: (await load()).ChatAgentDialog }));

/** Takes no room, and loads nothing, until a chat uses an agent. */
export function ChatAgentChipSlot({ props }: { props: ComposerProps }) {
  if (!props.currentAgentId || !props.onChooseAgent) return null;
  return (
    <DeferredChatLeaf label="Agent" identity={props.currentAgentId} loadingVisible={false}>
      <ChatAgentChip props={props} agentId={props.currentAgentId} />
    </DeferredChatLeaf>
  );
}

/** The composer's choice of agent: its props with the way in added, and what to draw above the draft box. */
export function useAgentChoice(surface: ComposerProps) {
  const [open, setOpen] = useState(false);
  // An agent belongs to a saved chat, and a channel conversation never answers as one.
  const available = Boolean(
    surface.onSetAgent && surface.selectedSessionId && !surface.channelReply && !surface.channelCheck,
  );
  const props = available ? { ...surface, onChooseAgent: () => setOpen(true) } : surface;
  const agentChoice = (phone: boolean) => (
    <>
      {available && open ? (
        <DeferredChatLeaf label="Agents" identity={props.selectedSessionId ?? ""} loadingVisible={false}>
          <ChatAgentDialog key={props.selectedSessionId} props={props} onClose={() => setOpen(false)} />
        </DeferredChatLeaf>
      ) : null}
      {phone ? <ChatAgentChipSlot props={props} /> : null}
    </>
  );
  return { props, agentChoice };
}
