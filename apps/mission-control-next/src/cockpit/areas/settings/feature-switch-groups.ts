import { FEATURE_SWITCHES, type FeatureSwitchDefinition, type FeatureSwitchFlag } from "./feature-switches";

export interface FeatureSwitchGroup {
  id: string;
  label: string;
  features: readonly FeatureSwitchDefinition[];
}

/**
 * The switches Settings › Advanced › Features shows at once, grouped by where the feature is used: those with a setup
 * page of their own or offered in first run, plus Code Mode and subagents. Every other switch, a new one included, is
 * in the closed "Less common features" group. Together they keep the page under about 3,000 px, so move a switch out
 * when you move one in.
 */
const COMMON_FLAGS: readonly { id: string; label: string; flags: readonly FeatureSwitchFlag[] }[] = [
  {
    id: "chat",
    label: "Chat",
    flags: [
      "browserErrandsEnabled",
      "codeModeV1Enabled",
      "chatDelegationControlsV1Enabled",
      "voiceTalkLoopV1Enabled",
      "chatImageGenerationToolV1Enabled",
      "chatVideoGenerationV1Enabled",
      "canvasWidgetsV1Enabled",
      "canvasHtmlWidgetsV1Enabled",
    ],
  },
  {
    id: "messaging",
    label: "Messaging",
    flags: ["channelVoiceInboundV1Enabled", "channelVoiceReplyV1Enabled"],
  },
  {
    id: "skills",
    label: "Skills and connectors",
    flags: [
      "chatSkillInstructionsV1Enabled",
      "backgroundSkillDraftsV1Enabled",
      "learnedSkillsAutoActivateV1Enabled",
      "chatStaticMcpV1Enabled",
    ],
  },
  {
    id: "memory",
    label: "Memory",
    flags: ["memoryCorpusRecallV1Enabled", "memoryLifecycleAdminV1Enabled", "memoryMaintenanceV1Enabled"],
  },
  {
    id: "automation",
    label: "Schedules and background work",
    flags: [
      "scheduledChatTurnsV1Enabled",
      "cronReviewQueueV1Enabled",
      "proactiveHeartbeatTurnsV1Enabled",
      "inboundTriggersV1Enabled",
      "utilityModelRoutingV1Enabled",
    ],
  },
];

const commonFlags = new Set<FeatureSwitchFlag>(COMMON_FLAGS.flatMap((group) => group.flags));

export const COMMON_FEATURE_GROUPS: readonly FeatureSwitchGroup[] = COMMON_FLAGS.map(({ id, label, flags }) => ({
  id,
  label,
  features: flags.flatMap((flag) => FEATURE_SWITCHES.find((entry) => entry.flag === flag) ?? []),
}));

export const LESS_COMMON_FEATURES: readonly FeatureSwitchDefinition[] = FEATURE_SWITCHES.filter(
  (entry) => !commonFlags.has(entry.flag),
);
