import { SHIPPED_FEATURE_CONTROLS, type ChangePlanRecord } from "@goatcitadel/contracts";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";
import { useGovernedSettingsQuery } from "./governed-settings-query";
import { useGovernedRuntimeSetting } from "./use-governed-runtime-setting";
import { GovernedSwitchRow } from "./GovernedSwitchRow";

export const CHAT_THINKING_STREAM_ANCHOR = "chat-thinking-stream";
const FLAG = "chatThinkingStreamV1Enabled";
/** What turning it on does and does not do, as the Gateway and Chat behave today. */
const THINKING_FACTS = [
  "Reasoning is the model's own unreviewed text. It is not an explanation you can check the answer against.",
  "Only models that report their reasoning send any. With others, nothing changes.",
  "Reasoning is kept in this browser only, so it is gone after a page reload.",
];
const readFlag = (settings: RuntimeSettingsResponse) => {
  const value = settings.features?.[FLAG];
  return typeof value === "boolean" ? value : undefined;
};
/** Only a plan for this exact flag and value settles this draft. */
const matchesPlan = (plan: ChangePlanRecord, submitted: boolean) =>
  plan.kind === "runtime_configuration" &&
  plan.request.kind === "runtime_configuration" &&
  plan.request.change.operation === "feature_flag" &&
  plan.request.change.flag === FLAG &&
  plan.request.change.enabled === submitted &&
  plan.target.ownerId === "runtime_settings";

export function ChatThinkingStreamControl() {
  const query = useGovernedSettingsQuery();
  const governed = useGovernedRuntimeSetting<boolean>({
    settings: query,
    draftKey: "features:system:chat-thinking-stream",
    draftLabel: "Model reasoning in Chat",
    recovery: { path: "/settings/models", anchor: CHAT_THINKING_STREAM_ANCHOR },
    read: readFlag,
    fallback: false,
    patch: (value) => ({ features: { [FLAG]: value } }),
    operation: "feature_flag",
    matchesPlan,
    copy: {
      staleDraft:
        "Settings changed. Your draft started from an older version. Review the current setting, then apply your draft to the latest version before retrying.",
      changedElsewhere: "Settings changed elsewhere. Your draft is preserved for review.",
      saved: "Setting saved.",
    },
  });

  return (
    <GovernedSwitchRow
      governed={governed}
      label={SHIPPED_FEATURE_CONTROLS[FLAG].label}
      description="Off by default. When on, a model's reasoning streams into Chat above its answer under “Thinking…”. While the model thinks, its newest line shows next to that label; the full text stays shut unless you open it."
      anchor={CHAT_THINKING_STREAM_ANCHOR}
      owner="chat-thinking-stream"
      details={{ flag: FLAG, usedIn: SHIPPED_FEATURE_CONTROLS[FLAG].usedIn }}
    >
      <ul id="chat-thinking-stream-facts" className="list-inside list-disc space-y-1">
        {THINKING_FACTS.map((fact) => (
          <li key={fact}>{fact}</li>
        ))}
      </ul>
    </GovernedSwitchRow>
  );
}
