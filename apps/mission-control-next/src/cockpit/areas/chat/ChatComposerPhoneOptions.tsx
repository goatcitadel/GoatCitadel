import type { ReactNode } from "react";
import type { ChatCompletionReasoningEffort } from "@goatcitadel/contracts";
import { Bot, Library, Target } from "lucide-react";
import { ChatComposerControls } from "./ChatComposerControls";
import type { ComposerSources } from "./ChatComposerTools";
import { ChatOptionRow } from "./ChatOptionRow";
import { sourcesChipLabel } from "./ChatSourcesChip";
import { openChatGoalForm } from "./chat-goal-ui";
import type { ComposerProps } from "./ChatTextComposer.types";

export { ChatMediaControls } from "./ChatMediaControls";

export function ChatComposerPhoneOptions({
  props,
  reasoningEfforts,
  sources,
  sourcesPanel,
  commands,
  onClose,
}: {
  props: ComposerProps;
  reasoningEfforts?: ChatCompletionReasoningEffort[];
  sources: ComposerSources;
  /** Opens in place under its row. */
  sourcesPanel: ReactNode;
  commands: ReactNode;
  onClose: () => void;
}) {
  const { selectedSessionId: sessionId, onChooseAgent } = props;
  return (
    <ChatComposerControls
      props={props}
      reasoningEfforts={reasoningEfforts}
      scopeKey={props.selectedSessionId ?? ""}
      notices={false}
      commands={
        <>
          {commands}
          {onChooseAgent ? (
            <ChatOptionRow
              icon={<Bot aria-hidden="true" className="size-4 shrink-0" />}
              label={props.currentAgentId ? "Change agent" : "Choose an agent"}
              disabled={props.historicalReadOnly || Boolean(props.sessionControlBanner)}
              onClick={() => {
                onClose();
                onChooseAgent();
              }}
            />
          ) : null}
          {sessionId ? (
            <ChatOptionRow
              icon={<Target aria-hidden="true" className="size-4 shrink-0" />}
              label="Work until this is done"
              disabled={props.historicalReadOnly}
              onClick={() => {
                onClose();
                openChatGoalForm(sessionId);
              }}
            />
          ) : null}
        </>
      }
      sources={
        props.externalSourceControls ? (
          <>
            <ChatOptionRow
              icon={<Library aria-hidden="true" className="size-4 shrink-0" />}
              label={sourcesChipLabel(props.externalSourceControls)}
              expanded={sources.open}
              controls={sources.panelId}
              onClick={sources.onToggle}
            />
            {sourcesPanel}
          </>
        ) : null
      }
    />
  );
}
