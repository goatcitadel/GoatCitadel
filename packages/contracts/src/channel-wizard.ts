import type { IntegrationCatalogEntry, IntegrationConnection } from "./integrations.js";
import type { ChannelProbeReport } from "./channel-probes.js";

export type ChannelArchetype =
  | "local_surface"
  | "webhook_destination"
  | "bot_token_target"
  | "workspace_server_token"
  | "oauth_install"
  | "bridge_dependent"
  | "platform_api_resource_ids";

export type ChannelSetupTier = "tier_1" | "tier_2" | "tier_3" | "tier_4";

export type ChannelSetupLifecycleMode = "create" | "edit" | "repair" | "rotate_secret" | "retest";

export type ChannelSetupManualModePolicy = "hidden-until-needed" | "available-secondary" | "expert-forward";

export type ChannelSetupValidationLevel =
  | "structural"
  | "semantic"
  | "live-auth"
  | "live-send"
  | "bridge-health"
  | "manual-confirm";

export type ChannelSetupDifficulty = "beginner" | "intermediate" | "advanced";
export type ChannelSetupStatus = "idle" | "ok" | "warn" | "error";
export type ChannelSetupNoticeTone = "info" | "success" | "warning" | "critical";
export type ChannelSetupFailureCategory =
  | "missing_input"
  | "malformed_value"
  | "credential_rejected"
  | "permission_mismatch"
  | "destination_mismatch"
  | "platform_unavailable"
  | "bridge_unavailable"
  | "deprecated_path"
  | "unknown";

export type ChannelSetupHydrationStatus = "clean" | "partial" | "opaque-secret" | "legacy-shape" | "invalid-runtime";

export type ChannelSetupStepKind =
  | "intro"
  | "prerequisites"
  | "instruction"
  | "decision"
  | "field-collection"
  | "review"
  | "test"
  | "confirm";

export type ChannelSetupFieldType =
  | "text"
  | "secret"
  | "url"
  | "id"
  | "select"
  | "boolean"
  | "textarea"
  | "target-list"
  | "sender-list";

export type ChannelSetupStage =
  | "prerequisites"
  | "identity"
  | "destinations_access"
  | "checks"
  | "activation"
  | "first_message";

export interface ChannelSetupFinalizationEligibility {
  allowed: boolean;
  blockingReasons: string[];
  evidenceId?: string;
  requiresAcknowledgement?: boolean;
}

export type ChannelSetupRichBlock =
  | { kind: "paragraph"; text: string }
  | { kind: "list"; items: string[]; ordered?: boolean }
  | { kind: "note"; tone: ChannelSetupNoticeTone; title?: string; text: string }
  | { kind: "link"; label: string; href: string; external?: boolean }
  | { kind: "code"; code: string; language?: string };

export interface ChannelSetupFieldOption {
  value: string;
  label: string;
  hint?: string;
}

export interface ChannelSetupFieldDefinition {
  key: string;
  label: string;
  type: ChannelSetupFieldType;
  required: boolean;
  defaultValue?: string | boolean;
  explanation: string;
  whyNeeded?: string;
  whereToFind?: ChannelSetupRichBlock[];
  looksLike?: string;
  commonMistakes?: string[];
  sensitive?: boolean;
  advanced?: boolean;
  canChangeLater?: boolean;
  placeholder?: string;
  options?: ChannelSetupFieldOption[];
  targetAddressKey?: "channel" | "chatId";
  inputMode?: "text" | "numeric" | "decimal" | "email" | "tel" | "url" | "search" | "none";
  visibleWhenFieldEquals?: { fieldKey: string; value: string | boolean };
  visibleForDiscordBridge?: true;
  /**
   * With `required: true`, the field is asked for only while at least one of these fields has a value (a pasted
   * value, a variable name, or one already saved). A path that sets none of them never uses the field, so it is not
   * asked for there. Without this, a required field is asked for on every path.
   */
  requiredWhenAnyFieldSet?: string[];
}

export function resolveDiscordSetupRuntimeMode(
  values: Readonly<Record<string, unknown>>,
  lifecycleMode: ChannelSetupDraft["lifecycleMode"],
): "bridge" | "gateway" {
  const read = (key: string) => (typeof values[key] === "string" ? values[key].trim() : "");
  const explicit = read("runtimeMode");
  if (explicit === "bridge" || explicit === "gateway") return explicit;
  if (lifecycleMode !== "create") return "bridge";
  const hasBotToken = read("botToken") || read("botTokenEnv");
  const hasWebhook = read("webhookUrl") || read("webhookUrlEnv");
  return hasWebhook && !hasBotToken ? "bridge" : "gateway";
}

export function isDiscordBridgeFieldVisible(
  field: ChannelSetupFieldDefinition,
  values: Readonly<Record<string, unknown>>,
  lifecycleMode: ChannelSetupDraft["lifecycleMode"],
): boolean {
  return field.visibleForDiscordBridge === true && resolveDiscordSetupRuntimeMode(values, lifecycleMode) === "bridge";
}

export interface ChannelSetupChecklistItem {
  id: string;
  label: string;
  detail?: string;
}

export interface ChannelSetupTroubleshootingItem {
  id: string;
  title: string;
  body: string;
  failureCategory?: ChannelSetupFailureCategory;
  nextSteps?: string[];
}

export interface ChannelSetupStepDefinition {
  id: string;
  stage?: ChannelSetupStage;
  requiredAnyOf?: string[][];
  kind: ChannelSetupStepKind;
  title: string;
  description?: string;
  body?: ChannelSetupRichBlock[];
  fields?: ChannelSetupFieldDefinition[];
  checklist?: ChannelSetupChecklistItem[];
  troubleshooting?: ChannelSetupTroubleshootingItem[];
  successCriteria?: string[];
  visibleWhenFieldEquals?: {
    fieldKey: string;
    value: string | boolean;
  };
  /** Shown only while setting a channel up; hidden when a saved channel is changed. */
  createOnly?: boolean;
}

export type ChannelPickerGroup = "quickest" | "team_chat" | "phone_apps";

export interface ChannelSetupPickerHint {
  group: ChannelPickerGroup;
  /** 0-based position of the channel within its group; the picker lists a group's tiles by this. */
  order: number;
  /** Time shown on the picker tile; the wizard's `estimatedMinutes` applies when absent. */
  minutes?: number;
  /** One short line on what the channel needs. */
  note?: string;
}

export interface ChannelSetupHostRule {
  host: string;
  /** Needed only while one of these fields is set (and equals `equals`, when given). */
  whenAnyFieldSet: string[];
  equals?: string | boolean;
}

export interface ChannelSetupInboundWebhook {
  /** The Gateway path the vendor posts to; `{connectionId}` stands for the saved connection's id. */
  pathTemplate: string;
  whenFieldEquals?: { fieldKey: string; value: string | boolean };
  /** Receives on the webhook only while one of these fields is set; the listed fields are alternatives. */
  whenAnyFieldSet?: string[];
}

export interface ChannelSetupWizardContent {
  archetype: ChannelArchetype;
  contentVersion: string;
  estimatedMinutes: number;
  difficulty: ChannelSetupDifficulty;
  manualModePolicy: ChannelSetupManualModePolicy;
  introSummary: string;
  prerequisites: string[];
  steps: ChannelSetupStepDefinition[];
  /** Absent means the channel is not offered in the channel picker. */
  picker?: ChannelSetupPickerHint;
  /** Provider hosts the channel must be allowed to reach. */
  requiredHosts?: string[];
  /** Fields holding a URL whose host the channel must be allowed to reach. */
  hostFields?: string[];
  /** Hosts needed only while certain fields are set. */
  conditionalHosts?: ChannelSetupHostRule[];
  /** Where the vendor posts inbound events, when the channel receives them on a Gateway webhook. */
  inboundWebhook?: ChannelSetupInboundWebhook;
}

export interface ChannelSetupValidationStrategy {
  validationVersion: string;
  levels: ChannelSetupValidationLevel[];
}

export interface ChannelSetupTestStrategy {
  testVersion: string;
  levels: ChannelSetupValidationLevel[];
  safePreFinalize: boolean;
  supportsManualConfirmation: boolean;
}

export interface ChannelSetupFailureMapEntry {
  category: ChannelSetupFailureCategory;
  title: string;
  summary: string;
  likelyCauses: string[];
  nextSteps: string[];
}

export interface ChannelSetupTroubleshootingMap {
  commonFailures: ChannelSetupFailureMapEntry[];
}

export interface ChannelSetupTelemetryMeta {
  tier: ChannelSetupTier;
  namespace: string;
}

export interface ChannelSetupLifecyclePolicy {
  supportedModes: ChannelSetupLifecycleMode[];
  supportsDrafts: boolean;
  supportsEdit: boolean;
  supportsRepair: boolean;
  supportsRotateSecret: boolean;
  supportsRetest: boolean;
}

export interface ChannelSetupVolatilityMeta {
  officialDocsUrl?: string;
  lastReviewedAt: string;
  volatility: "low" | "medium" | "high";
  deprecationRisk: "low" | "medium" | "high";
  preferredPathLabel?: string;
  legacyPathLabel?: string;
}

export interface ChannelSetupCatalogMeta {
  catalogId: string;
  key: IntegrationCatalogEntry["key"];
  label: string;
  description: string;
  kind: IntegrationCatalogEntry["kind"];
  capabilities: string[];
  maturity: IntegrationCatalogEntry["maturity"];
  supportedModes: string[];
}

export interface ChannelSetupAdapterMeta {
  adapterVersion: string;
  secretFieldKeys: string[];
}

export interface ChannelSetupDefinition {
  catalog: ChannelSetupCatalogMeta;
  wizard: ChannelSetupWizardContent;
  adapter: ChannelSetupAdapterMeta;
  validation: ChannelSetupValidationStrategy;
  testing: ChannelSetupTestStrategy;
  troubleshooting: ChannelSetupTroubleshootingMap;
  telemetry: ChannelSetupTelemetryMeta;
  lifecycle: ChannelSetupLifecyclePolicy;
  volatility: ChannelSetupVolatilityMeta;
}

export interface ChannelSetupHydrationResult {
  status: ChannelSetupHydrationStatus;
  fieldState: Record<string, "configured" | "missing" | "needs_replacement" | "unknown">;
  warnings: string[];
  rawLegacyConfig?: Record<string, unknown>;
  /**
   * The hosts of the saved connection's secret addresses, by field key, as the connection recorded them when each
   * address was saved (`channelAddressHost`). A saved address with no recorded host has no entry.
   */
  addressHosts?: Record<string, string>;
}

export interface ChannelSetupSecretState {
  configured: boolean;
  custody: "temporary" | "connection";
  /** Inherited credentials refresh when the operator reviews a changed connection. */
  source?: "inherited" | "operator";
  /** Internal opaque locator. Public Gateway projections omit this field. */
  secretRef?: string;
  /**
   * For a secret address field: the host the address names (`channelAddressHost`), read when the address was saved.
   * Never the credentials, path, query or fragment; absent when the address names no host.
   */
  host?: string;
}

export interface ChannelSetupDraft {
  draftId: string;
  /** Positive compare-and-swap revision for every draft mutation and external check. */
  revision: number;
  catalogId: string;
  connectionId?: string;
  /** The connection generation used to hydrate this draft; absent on legacy drafts. */
  connectionRevision?: string;
  lifecycleMode: ChannelSetupLifecycleMode;
  label?: string;
  enabled: boolean;
  draft: Record<string, unknown>;
  secretState: Record<string, ChannelSetupSecretState>;
  contentVersion: string;
  adapterVersion: string;
  validationVersion: string;
  testVersion: string;
  hydration?: ChannelSetupHydrationResult;
  lastValidatedAt?: string;
  lastTestedAt?: string;
  lastFailureCategory?: ChannelSetupFailureCategory;
  createdAt: string;
  updatedAt: string;
}

export interface ChannelSetupDraftCreateInput {
  catalogId: string;
  connectionId?: string;
  lifecycleMode?: ChannelSetupLifecycleMode;
}

export interface ChannelSetupDraftUpdateInput {
  expectedRevision: number;
  label?: string;
  enabled?: boolean;
  draft?: Record<string, unknown>;
  lastFailureCategory?: ChannelSetupFailureCategory;
}

export interface ChannelSetupConnectionReviewInput {
  expectedRevision: number;
  expectedConnectionRevision: string;
}

export interface ChannelSetupIssue {
  key: string;
  disposition?: "blocking" | "advisory" | "deferred";
  level: "info" | "warn" | "error";
  message: string;
  detail?: string;
  fieldKey?: string;
  failureCategory?: ChannelSetupFailureCategory;
  nextSteps?: string[];
}

export interface ChannelSetupValidationResult {
  draftId: string;
  draftRevision: number;
  status: ChannelSetupStatus;
  levels: ChannelSetupValidationLevel[];
  issues: ChannelSetupIssue[];
  checkedAt: string;
}

export interface ChannelSetupTestResult {
  /** Gateway deadline derived from the original checkedAt; acknowledgements never extend it. */
  proofExpiresAt?: string;
  draftId: string;
  draftRevision: number;
  status: ChannelSetupStatus;
  levels: ChannelSetupValidationLevel[];
  issues: ChannelSetupIssue[];
  checkedAt: string;
  recommendedNextAction?: string;
  probe?: ChannelProbeReport;
  evidenceId?: string;
  finalizationEligibility?: ChannelSetupFinalizationEligibility;
}

export interface ChannelSetupFinalizeResult {
  draftRevision: number;
  connection: IntegrationConnection;
  validation: ChannelSetupValidationResult;
  test?: ChannelSetupTestResult;
}

/** A sender a channel's inbound gate turned away, kept briefly in memory so setup can offer to allow them. */
export interface ChannelDroppedSender {
  senderId: string;
  droppedAt: string;
}

export interface ChannelDroppedSendersResponse {
  connectionId: string;
  items: ChannelDroppedSender[];
}
