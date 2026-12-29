import type { ReactNode } from "react";
import type { ChatCompletionReasoningEffort } from "@goatcitadel/contracts";
import {
  createDeferredDialogRuntime,
  useDeferredDialogRuntime,
} from "@goatcitadel/mission-control-shared/components/ui/deferred-dialog";
import { Command } from "lucide-react";
import { Sheet } from "../../ui/Sheet";
import { ChatOptionRow } from "./ChatOptionRow";
import type { ComposerSources } from "./ChatComposerTools";
import type { ComposerProps } from "./ChatTextComposer.types";

const phoneOptionsRuntime = createDeferredDialogRuntime(() => import("./ChatComposerPhoneOptions"));

export function ChatComposerPhoneSheet({
  open,
  onOpenChange,
  title,
  props,
  controlsProps,
  channelConversation,
  reasoningEfforts,
  sources,
  sourcesPanel,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  props: ComposerProps;
  controlsProps: ComposerProps;
  channelConversation: boolean;
  reasoningEfforts?: ChatCompletionReasoningEffort[];
  sources: ComposerSources;
  sourcesPanel: ReactNode;
}) {
  const { runtime: phoneOptions, failed } = useDeferredDialogRuntime(open && !channelConversation, phoneOptionsRuntime);
  const commands = (
    <ChatOptionRow
      icon={<Command aria-hidden="true" className="size-4 shrink-0" />}
      label="Commands and context"
      hint="/ @ $"
      disabled={!props.composerPalette?.enabled}
      onClick={() => {
        onOpenChange(false);
        props.composerPalette?.onOpen();
      }}
    />
  );
  return (
    <Sheet open={open} onOpenChange={onOpenChange} title={title}>
      {channelConversation ? null : phoneOptions ? (
        <>
          <phoneOptions.ChatComposerPhoneOptions
            props={controlsProps}
            reasoningEfforts={reasoningEfforts}
            sources={sources}
            sourcesPanel={sourcesPanel}
            commands={commands}
            onClose={() => onOpenChange(false)}
          />
          <div className="mt-2 border-t border-line-subtle pt-2">
            <phoneOptions.ChatMediaControls props={props} />
          </div>
        </>
      ) : failed ? (
        <p role="alert" className="text-sm text-status-failed">
          Message options could not load. Close the sheet and try again, or reload the app.
        </p>
      ) : (
        <p aria-busy="true" className="text-sm text-fg-muted">
          Loading message options…
        </p>
      )}
      {channelConversation || !phoneOptions ? commands : null}
    </Sheet>
  );
}
