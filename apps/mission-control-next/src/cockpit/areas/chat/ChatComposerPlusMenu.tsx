import { lazy, useRef, useState } from "react";
import type { ChatCompletionReasoningEffort } from "@goatcitadel/contracts";
import { Plus, SlidersHorizontal } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "../../ui/Popover";
import { WEB_MODES } from "./chat-composer-web-modes";
import { DeferredChatLeaf } from "./DeferredChatLeaves";
import { ChatModelOptionsButton, type ModelOptionsRequest } from "./ChatModelOptionsButton";
import { ChatAgentChipSlot } from "./ChatAgentSlots";
import { ChatSourcesChip } from "./ChatSourcesChip";
import type { ComposerSources } from "./ChatComposerTools";
import type { ComposerProps } from "./ChatTextComposer.types";

const loadContent = () => import("./ChatComposerPlusMenuContent");
const ChatComposerPlusMenuContent = lazy(() =>
  loadContent().then((module) => ({ default: module.ChatComposerPlusMenuContent })),
);

/** The desktop actions share a row. Channel conversations only support commands in the + menu. */
export function ChatComposerMenus({
  props,
  channelConversation,
  sources,
  reasoningEfforts,
  modelOptionsRequest,
}: {
  props: ComposerProps;
  channelConversation: boolean;
  sources: ComposerSources;
  reasoningEfforts?: ChatCompletionReasoningEffort[];
  modelOptionsRequest: ModelOptionsRequest;
}) {
  const add = <ChatComposerPlusMenu props={props} channelConversation={channelConversation} sources={sources} />;
  if (channelConversation) return add;
  return (
    <>
      {add}
      <ChatComposerPlusMenu props={props} channelConversation={false} sources={sources} modesOnly />
      <span aria-hidden="true" className="h-5 border-l border-line-control" />
      <ChatModelOptionsButton
        props={props}
        reasoningEfforts={reasoningEfforts}
        scopeKey={props.selectedSessionId ?? ""}
        requestRef={modelOptionsRequest}
      />
      <ChatAgentChipSlot props={props} />
      {props.externalSourceControls?.attachments.length ? (
        <ChatSourcesChip
          controls={props.externalSourceControls}
          open={sources.open}
          panelId={sources.panelId}
          onToggle={sources.onToggle}
        />
      ) : null}
    </>
  );
}

/** One summary for the controls that differ from their defaults. The switches stay in the options panel. */
function composerModeSummary(props: ComposerProps) {
  const web =
    props.currentWebMode === "quick"
      ? "Quick (retired)"
      : WEB_MODES.find((mode) => mode.value === props.currentWebMode)?.label;
  return [
    props.planningMode === "advisory" && "Plan first",
    props.currentWebMode !== "auto" && web && `Web: ${web}`,
    props.currentReviewDepth !== "off" && "Review answer",
    props.modelCouncilEnabled && "Model council",
    props.workspaceSnapshotRequest && "Project summary",
  ].filter(Boolean);
}

/** The + and sliders share the same deferred panel runtime, with different actions. */
export function ChatComposerPlusMenu({
  props,
  sources,
  channelConversation,
  modesOnly = false,
}: {
  props: ComposerProps;
  sources: ComposerSources;
  /** A channel conversation takes no files, sources or modes from here; only commands remain. */
  channelConversation: boolean;
  modesOnly?: boolean;
}) {
  const label = modesOnly ? "Message options" : "Add and options";
  const active = modesOnly ? composerModeSummary(props) : [];
  const summary = active.length ? active.join(", ") : undefined;
  const [open, setOpen] = useState(false);
  // An action that moves focus elsewhere (the command palette, the sources form) keeps it there on close.
  const handedOff = useRef(false);
  const act = (action: () => void, handOff = false) => {
    handedOff.current = handOff;
    setOpen(false);
    action();
  };
  return (
    <Popover
      scopeKey={props.selectedSessionId ?? ""}
      open={open}
      onOpenChange={(next) => {
        if (next) void loadContent().catch(() => undefined);
        setOpen(next);
      }}
    >
      <PopoverTrigger
        type="button"
        aria-label={label}
        aria-description={summary}
        title={summary ? `${label} · ${summary}` : label}
        className="inline-flex min-h-9 min-w-9 shrink-0 items-center justify-center gap-1 rounded-md px-1.5 text-fg-secondary hover:bg-sunken hover:text-fg data-[state=open]:text-accent"
      >
        {modesOnly ? (
          <>
            <SlidersHorizontal aria-hidden="true" className="size-5" />
            {active.length ? (
              <span aria-hidden="true" className="text-xs font-medium text-accent">
                {active.length}
              </span>
            ) : null}
          </>
        ) : (
          <Plus aria-hidden="true" className="size-5" />
        )}
      </PopoverTrigger>
      <PopoverContent
        side="top"
        aria-label={label}
        className="cockpit-composer-plus-panel cockpit-popover-scroll w-85 space-y-2 text-xs text-fg-secondary"
        onCloseAutoFocus={(event) => {
          if (handedOff.current) event.preventDefault();
          handedOff.current = false;
        }}
      >
        {open ? (
          <DeferredChatLeaf label="Composer options" identity={props.selectedSessionId ?? ""} loadingVisible>
            <ChatComposerPlusMenuContent {...{ props, sources, channelConversation, modesOnly, act }} />
          </DeferredChatLeaf>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
