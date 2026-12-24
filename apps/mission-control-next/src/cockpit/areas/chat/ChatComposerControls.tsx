import { useId, useRef, type ReactNode } from "react";
import { Paperclip } from "lucide-react";
import type { ChatCompletionReasoningEffort, ChatWebMode } from "@goatcitadel/contracts";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { COUNCIL_HELP, PLAN_HELP, REVIEW_HELP, SNAPSHOT_HELP, WEB_HELP } from "./chat-optional-vocabulary";
import { ChatModeSwitch, ChatOptionRow } from "./ChatOptionRow";
import { ChatModelOptionsButton, type ModelOptionsRequest } from "./ChatModelOptionsButton";
import { ChatComposerNotices } from "./ChatComposerNotices";
import { WEB_MODES } from "./chat-composer-web-modes";

export { ChatModelOptionsButton, routeMatchesSelection, type ModelOptionsRequest } from "./ChatModelOptionsButton";

export type Controls = Pick<
  MissionThreadedActiveSessionSurfaceProps,
  | "routePreflight"
  | "providerOptions"
  | "selectedProviderId"
  | "selectedModel"
  | "modelSwitchDisabled"
  | "onRequestProviderChange"
  | "onRequestModelChange"
  | "onRequestModelChoice"
  | "reasoningEffortsFor"
  | "currentThinkingLevel"
  | "onSetThinkingLevel"
  | "activePersonality"
  | "onOpenPersonalitiesSettings"
  | "planningMode"
  | "onTogglePlanningMode"
  | "currentWebMode"
  | "onSetWebMode"
  | "currentReviewDepth"
  | "onToggleReviewMode"
  | "modelCouncilEnabled"
  | "modelCouncilAvailable"
  | "onToggleModelCouncil"
  | "workspaceSnapshotAvailable"
  | "workspaceSnapshotRequest"
  | "onToggleWorkspaceSnapshot"
  | "pendingAttachments"
  | "onRemoveAttachment"
  | "fileInputRef"
  | "onAttachFiles"
  | "onUploadFiles"
  | "historicalReadOnly"
  | "sending"
  | "routeBoundaryAckRequired"
  | "routeBoundaryAcknowledged"
  | "onAcknowledgeRouteBoundary"
>;

export type ChatModelOptionsControls = Pick<
  Controls,
  | "providerOptions"
  | "selectedProviderId"
  | "selectedModel"
  | "modelSwitchDisabled"
  | "onRequestProviderChange"
  | "onRequestModelChange"
  | "onRequestModelChoice"
  | "reasoningEffortsFor"
  | "currentThinkingLevel"
  | "onSetThinkingLevel"
  | "activePersonality"
  | "onOpenPersonalitiesSettings"
  | "historicalReadOnly"
  | "sending"
>;

/**
 * How the next messages run: Plan first, Review answer, Model council, Project summary and Web search, each with what it
 * does and costs. The desktop + panel and the phone's Message options both show these.
 */
export function ChatComposerModeOptions({ props, disabled }: { props: Controls; disabled: boolean }) {
  const webHelpId = useId();
  return (
    <>
      <ChatModeSwitch
        label="Plan first"
        help={PLAN_HELP}
        checked={props.planningMode === "advisory"}
        disabled={disabled}
        onToggle={props.onTogglePlanningMode}
      />
      <ChatModeSwitch
        label="Review answer"
        help={REVIEW_HELP}
        checked={props.currentReviewDepth !== "off"}
        disabled={disabled}
        onToggle={props.onToggleReviewMode}
      />
      {/* Shown only while GoatCitadel reports each available, or while a stale arming still needs turning off. */}
      {props.modelCouncilAvailable || props.modelCouncilEnabled ? (
        <ChatModeSwitch
          label="Model council"
          help={COUNCIL_HELP}
          checked={Boolean(props.modelCouncilEnabled)}
          disabled={disabled || !props.onToggleModelCouncil}
          onToggle={props.onToggleModelCouncil}
        />
      ) : null}
      {props.workspaceSnapshotAvailable || props.workspaceSnapshotRequest ? (
        <ChatModeSwitch
          label="Project summary"
          help={SNAPSHOT_HELP}
          checked={Boolean(props.workspaceSnapshotRequest)}
          disabled={disabled}
          onToggle={props.onToggleWorkspaceSnapshot}
        />
      ) : null}
      <label className="flex min-h-11 items-center gap-3 px-2 py-1 text-sm text-fg">
        <span className="min-w-0 flex-1">
          <span className="block font-medium">Web search</span>
          <span id={webHelpId} className="mt-0.5 block text-xs text-fg-secondary">
            {WEB_HELP[props.currentWebMode]}
          </span>
        </span>
        <select
          aria-label="Web search"
          aria-describedby={webHelpId}
          value={props.currentWebMode}
          disabled={disabled || !props.onSetWebMode}
          onChange={(event) => props.onSetWebMode?.(event.target.value as ChatWebMode)}
          className="h-8 shrink-0 rounded-md border border-line-control bg-canvas px-2 text-fg max-sm:h-11"
        >
          {/* A conversation saved with Quick still runs it until another mode is chosen, so it says so. */}
          {props.currentWebMode === "quick" ? (
            <option value="quick" disabled>
              Quick (retired)
            </option>
          ) : null}
          {WEB_MODES.map((mode) => (
            <option key={mode.value} value={mode.value}>
              {mode.label}
            </option>
          ))}
        </select>
      </label>
    </>
  );
}

/**
 * The phone's Message options as one list: model, what to add, then how messages run. Wider layouts put all but the model
 * chip behind the composer's + panel.
 */
export function ChatComposerControls({
  props,
  reasoningEfforts,
  scopeKey = "",
  sources,
  commands,
  notices = true,
}: {
  props: Controls;
  reasoningEfforts?: ChatCompletionReasoningEffort[];
  scopeKey?: string;
  /** The read-only sources row and its panel; it follows Attach because both add material to the next message. */
  sources?: ReactNode;
  commands?: ReactNode;
  /** False inside the phone options sheet, where the composer itself keeps the notices and the file input. */
  notices?: boolean;
}) {
  const disabled = props.historicalReadOnly || props.sending;
  const requestModelOptions: ModelOptionsRequest = useRef(null);
  return (
    <>
      {notices ? <ChatComposerNotices props={props} onChooseModel={() => requestModelOptions.current?.()} /> : null}
      <div role="group" aria-label="Composer controls" className="space-y-0.5 text-xs text-fg-muted">
        <ChatModelOptionsButton
          props={props}
          reasoningEfforts={reasoningEfforts}
          scopeKey={scopeKey}
          requestRef={requestModelOptions}
          row
        />
        <ChatOptionRow
          icon={<Paperclip aria-hidden="true" className="size-4 shrink-0" />}
          label="Attach files"
          disabled={disabled}
          onClick={props.onAttachFiles}
        />
        {sources}
        {commands}
      </div>
      <div role="group" aria-label="Modes" className="mt-2 border-t border-line-subtle pt-2">
        <ChatComposerModeOptions props={props} disabled={disabled} />
      </div>
    </>
  );
}
