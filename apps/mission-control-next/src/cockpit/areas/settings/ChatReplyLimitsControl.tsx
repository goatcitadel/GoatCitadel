import type { UseQueryResult } from "@tanstack/react-query";
import { isChatReplyLimit } from "@goatcitadel/contracts";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { Button } from "../../ui/Button";
import { Field } from "../../ui/Field";
import { cockpitInputClass } from "../../ui/input-class";
import {
  GovernedSettingChangeStatus,
  GovernedSettingDraftState,
  GovernedSettingLoadState,
} from "./GovernedSettingParts";
import { useGovernedRuntimeSetting } from "./use-governed-runtime-setting";

/** Both boxes save together, so one draft holds them. A single-line text box can't contain the separator. */
const SEPARATOR = "\n";
const boxes = (draft: string) => {
  const [minutes = "", toolCalls = ""] = draft.split(SEPARATOR);
  return { minutes, toolCalls };
};
/** An empty box is a choice: no limit. Anything that is not a plain whole number stays unreadable, never "no limit". */
const toLimit = (typed: string) => (typed.trim() ? (/^\d+$/.test(typed.trim()) ? Number(typed) : Number.NaN) : null);
const isValidBox = (typed: string) => isChatReplyLimit(toLimit(typed));
const toLimits = (draft: string) => {
  const { minutes, toolCalls } = boxes(draft);
  return { maxMinutes: toLimit(minutes), maxToolCalls: toLimit(toolCalls) };
};
const toDraft = (maxMinutes: number | null, maxToolCalls: number | null) =>
  `${maxMinutes ?? ""}${SEPARATOR}${maxToolCalls ?? ""}`;

function describeLimits(draft: string) {
  const { maxMinutes, maxToolCalls } = toLimits(draft);
  const set = [
    ...(maxMinutes ? [plural(maxMinutes, "minute")] : []),
    ...(maxToolCalls ? [plural(maxToolCalls, "tool call")] : []),
  ];
  return set.join(" and ") || "no limit";
}

export function ChatReplyLimitsControl({ settings }: { settings: UseQueryResult<RuntimeSettingsResponse> }) {
  const governed = useGovernedRuntimeSetting<string>({
    settings,
    draftKey: "budget:system:chat-reply-limits",
    draftLabel: "Chat reply limits",
    recovery: { path: "/settings/safety", anchor: "chat-reply-limits" },
    read: ({ chatReplyLimits: limits }) => {
      if (!limits) return undefined;
      const { maxMinutes = null, maxToolCalls = null } = limits;
      return isChatReplyLimit(maxMinutes) && isChatReplyLimit(maxToolCalls)
        ? toDraft(maxMinutes, maxToolCalls)
        : undefined;
    },
    fallback: SEPARATOR,
    isValid: (draft) => {
      const { minutes, toolCalls } = boxes(draft);
      return isValidBox(minutes) && isValidBox(toolCalls);
    },
    normalize: (draft) => {
      const { maxMinutes, maxToolCalls } = toLimits(draft);
      return toDraft(maxMinutes, maxToolCalls);
    },
    patch: (draft) => ({ chatReplyLimits: toLimits(draft) }),
    operation: "chat_reply_limits",
    matchesPlan: (plan, submitted) => {
      if (plan.kind !== "runtime_configuration" || plan.request.kind !== "runtime_configuration") return false;
      const { change } = plan.request;
      const limits = toLimits(submitted);
      return (
        plan.target.ownerId === "runtime_settings" &&
        plan.target.resourceId === "chat_reply_limits" &&
        change.operation === "chat_reply_limits" &&
        change.maxMinutes === limits.maxMinutes &&
        change.maxToolCalls === limits.maxToolCalls
      );
    },
    copy: {
      saved: "Chat reply limits saved.",
      staleDraft: "The Chat reply limits changed. Review the updated limits before saving.",
      changedElsewhere: "The Chat reply limits changed elsewhere. Your draft is available for review.",
    },
  });
  const { minutes, toolCalls } = boxes(governed.draft.value);
  const setDraft = (next: { minutes: string; toolCalls: string }) => {
    governed.clearNotice();
    governed.draft.setValue(`${next.minutes}${SEPARATOR}${next.toolCalls}`);
  };
  return (
    <section
      id="chat-reply-limits"
      tabIndex={-1}
      aria-labelledby="chat-reply-limits-title"
      className="mt-4 border-t border-line-subtle pt-4"
    >
      <h3 id="chat-reply-limits-title" className="text-md font-semibold text-fg">
        Chat reply limits
      </h3>
      <p className="mt-1 text-sm text-fg-secondary">
        A reply that reaches a limit answers from what it has found, and you can continue it. Scheduled jobs and helpers
        keep their own limits.
      </p>
      <GovernedSettingLoadState
        governed={governed}
        loading="Loading Chat reply limits…"
        incomplete="The Chat reply limits are unavailable. Refresh Settings to try again."
      />
      {governed.ready ? (
        <>
          <div className="mt-3 grid max-w-sm grid-cols-2 gap-3">
            <LimitBox
              label="Minutes per reply"
              typed={minutes}
              disabled={governed.locked}
              onType={(value) => setDraft({ minutes: value, toolCalls })}
            />
            <LimitBox
              label="Tool calls per reply"
              typed={toolCalls}
              disabled={governed.locked}
              onType={(value) => setDraft({ minutes, toolCalls: value })}
            />
          </div>
          <GovernedSettingDraftState
            governed={governed}
            unsaved="Unsaved Chat reply limits"
            currentLabel={describeLimits(governed.current)}
          />
          <Button variant="primary" className="mt-3" disabled={!governed.canSave} onClick={() => void governed.save()}>
            {governed.busy ? "Saving…" : "Save limits"}
          </Button>
        </>
      ) : null}
      <GovernedSettingChangeStatus
        governed={governed}
        owner="chat-reply-limits"
        recoveryLabel="Inspect Chat reply limits activity"
      />
    </section>
  );
}

function LimitBox({
  label,
  typed,
  disabled,
  onType,
}: {
  label: string;
  typed: string;
  disabled: boolean;
  onType: (value: string) => void;
}) {
  return (
    <Field
      label={label}
      help="Leave empty for no limit."
      error={isValidBox(typed) ? undefined : "Enter a whole number of 1 or more, or leave it empty."}
    >
      {(props) => (
        // Not a number input: that one reports unreadable text as empty, which here means "no limit".
        <input
          {...props}
          className={cockpitInputClass}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          value={typed}
          onChange={(event) => onType(event.currentTarget.value)}
          disabled={disabled}
        />
      )}
    </Field>
  );
}
