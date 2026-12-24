import { Command, Library, Paperclip } from "lucide-react";
import { ChatComposerModeOptions } from "./ChatComposerControls";
import { ChatMediaControls } from "./ChatMediaControls";
import { ChatOptionRow } from "./ChatOptionRow";
import { sourcesChipLabel } from "./ChatSourcesChip";
import type { ComposerSources } from "./ChatComposerTools";
import type { ComposerProps } from "./ChatTextComposer.types";

export function ChatComposerPlusMenuContent({
  props,
  sources,
  channelConversation,
  act,
}: {
  props: ComposerProps;
  sources: ComposerSources;
  channelConversation: boolean;
  act: (action: () => void, handOff?: boolean) => void;
}) {
  const disabled = props.historicalReadOnly || props.sending;
  const sourceControls = props.externalSourceControls;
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
      </div>
      {channelConversation ? null : (
        <>
          <div role="group" aria-label="Modes" className="border-t border-line-subtle pt-2">
            <ChatComposerModeOptions props={props} disabled={disabled} />
          </div>
          <div className="border-t border-line-subtle pt-1">
            <ChatMediaControls props={props} />
          </div>
        </>
      )}
    </>
  );
}
