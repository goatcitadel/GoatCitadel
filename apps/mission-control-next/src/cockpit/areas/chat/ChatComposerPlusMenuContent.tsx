import { useEffect } from "react";
import { Bot, Command, Library, Paperclip, Target } from "lucide-react";
import { ChatComposerModeOptions } from "./ChatComposerControls";
import { ChatMediaControls } from "./ChatMediaControls";
import { ChatOptionRow } from "./ChatOptionRow";
import { openChatGoalForm } from "./chat-goal-ui";
import { sourcesChipLabel } from "./ChatSourcesChip";
import type { ComposerSources } from "./ChatComposerTools";
import type { ComposerProps } from "./ChatTextComposer.types";

export function ChatComposerPlusMenuContent({
  props,
  sources,
  channelConversation,
  modesOnly,
  act,
}: {
  props: ComposerProps;
  sources: ComposerSources;
  channelConversation: boolean;
  modesOnly: boolean;
  act: (action: () => void, handOff?: boolean) => void;
}) {
  const disabled = props.historicalReadOnly || props.sending;
  const sourceControls = props.externalSourceControls;
  const { selectedSessionId: sessionId, onChooseAgent } = props;
  // The goal form takes focus when it opens, so its code should be here by then.
  useEffect(() => {
    if (!modesOnly && !channelConversation && sessionId) void import("./ChatGoalCard").catch(() => undefined);
  }, [modesOnly, channelConversation, sessionId]);
  if (modesOnly) {
    return (
      <div role="group" aria-label="Modes">
        <ChatComposerModeOptions props={props} disabled={disabled} />
      </div>
    );
  }
  return (
    <>
      <div className="space-y-0.5">
        {channelConversation ? null : (
          <>
            <ChatOptionRow
              icon={<Paperclip aria-hidden="true" className="size-4 shrink-0" />}
              label="Attach files"
              disabled={disabled}
              onClick={() => act(props.onAttachFiles)}
            />
            {sourceControls ? (
              <ChatOptionRow
                icon={<Library aria-hidden="true" className="size-4 shrink-0" />}
                label={sourcesChipLabel(sourceControls)}
                onClick={() => act(sources.onToggle, true)}
              />
            ) : null}
          </>
        )}
        <ChatOptionRow
          icon={<Command aria-hidden="true" className="size-4 shrink-0" />}
          label="Commands and context"
          hint="/ @ $"
          disabled={!props.composerPalette?.enabled}
          onClick={() => act(() => props.composerPalette?.onOpen(), true)}
        />
        {onChooseAgent ? (
          <ChatOptionRow
            icon={<Bot aria-hidden="true" className="size-4 shrink-0" />}
            label={props.currentAgentId ? "Change agent" : "Choose an agent"}
            disabled={props.historicalReadOnly || Boolean(props.sessionControlBanner)}
            onClick={() => act(onChooseAgent, true)}
          />
        ) : null}
        {channelConversation || !sessionId ? null : (
          <ChatOptionRow
            icon={<Target aria-hidden="true" className="size-4 shrink-0" />}
            label="Work until this is done"
            disabled={props.historicalReadOnly}
            onClick={() => act(() => openChatGoalForm(sessionId), true)}
          />
        )}
      </div>
      {channelConversation ? null : (
        <div className="border-t border-line-subtle pt-1">
          <ChatMediaControls props={props} />
        </div>
      )}
    </>
  );
}
