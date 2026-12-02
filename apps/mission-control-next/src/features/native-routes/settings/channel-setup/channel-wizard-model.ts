import type { ReactNode } from "react";
import { channelAddressHost, isChannelAddressHost, isDiscordBridgeFieldVisible } from "@goatcitadel/contracts";
import type {
  ChannelProbeReport,
  ChannelSetupDefinition,
  ChannelSetupDraft,
  ChannelSetupDraftEvidence,
  ChannelSetupFieldDefinition,
  ChannelSetupIssue,
  ChannelSetupStatus,
  ChannelSetupStepDefinition,
  ChannelSetupTestResult,
} from "@goatcitadel/contracts";
export const SECRET_REDACTION_MARKER = "[REDACTED]";
export interface ChannelSetupWizardFeedback {
  kind: "validate" | "test";
  checkedAt?: string;
  restored?: boolean;
  proofExpiresAt?: string;
  status: ChannelSetupStatus;
  issues: ChannelSetupIssue[];
  recommendedNextAction?: string;
  probe?: ChannelProbeReport;
  evidenceId?: string;
  finalizationEligibility?: ChannelSetupTestResult["finalizationEligibility"];
}

export interface ChannelSetupWizardProps {
  allowAdvancedInput?: boolean;
  scopeId?: string;
  advancedValue?: string;
  onAdvancedValueChange?: (value: string) => void;
  definition: ChannelSetupDefinition;
  draft: ChannelSetupDraft;
  values: Record<string, unknown>;
  label: string;
  enabled: boolean;
  dirty: boolean;
  reviewRequired?: boolean;
  mutationBlocked?: boolean;
  busyAction?: "save" | "validate" | "test" | "finalize" | null;
  feedback?: ChannelSetupWizardFeedback | null;
  supplementaryActions?: ReactNode;
  draftEvidence?: ChannelSetupDraftEvidence;
  draftEvidenceLoading?: boolean;
  draftEvidenceError?: string | null;
  onAcknowledgeTest?: (acknowledgement: "cleanup" | "receipt") => Promise<void>;
  onValuesChange: (next: Record<string, unknown>) => void;
  onLabelChange: (next: string) => void;
  onEnabledChange: (next: boolean) => void;
  onDirty: () => void;
  onSave: (valuesOverride?: Record<string, unknown>) => Promise<boolean>;
  onValidate: (valuesOverride?: Record<string, unknown>) => Promise<void>;
  onTest: (valuesOverride?: Record<string, unknown>) => Promise<void>;
  onFinalize: (valuesOverride?: Record<string, unknown>) => Promise<void>;
}

export function isStepVisible(step: ChannelSetupStepDefinition, values: Record<string, unknown>): boolean {
  const condition = step.visibleWhenFieldEquals;
  return !condition || values[condition.fieldKey] === condition.value;
}

/** Setup-only steps are shown while a channel is being set up, not when a saved channel is changed. */
export function isStepForLifecycle(
  step: ChannelSetupStepDefinition,
  lifecycleMode: ChannelSetupDraft["lifecycleMode"],
): boolean {
  return lifecycleMode === "create" || !step.createOnly;
}

export function isStepComplete(
  step: ChannelSetupStepDefinition,
  definition: ChannelSetupDefinition,
  draft: ChannelSetupDraft,
  values: Record<string, unknown>,
  visitedStepIds: Record<string, boolean>,
  checkedItems: Record<string, boolean>,
  feedback?: ChannelSetupWizardFeedback | null,
): boolean {
  if (step.kind === "test") {
    return feedback?.kind === "test" && !finalizeDisabledReason(false, feedback);
  }
  if (step.kind === "confirm" || step.stage === "first_message") {
    return false;
  }
  const checklistComplete =
    !step.checklist?.length || step.checklist.every((item) => checkedItems[`${draft.draftId}:${step.id}:${item.id}`]);
  if (!checklistComplete) return false;
  if (step.fields?.length || step.requiredAnyOf?.length) {
    if (findMissingFieldLabels(definition, draft, step, values).length > 0) return false;
    if (hasEmptySenderList(definition, step, values)) return false;
    // A step with nothing the operator has to fill in is done once they have been through it.
    const effectiveValues = wizardValuesWithDefaults(definition, values);
    const hasRequired =
      Boolean(step.requiredAnyOf?.length) ||
      (step.fields ?? []).some(
        (field) =>
          isFieldVisible(field, effectiveValues, draft.lifecycleMode) && isFieldRequired(field, draft, effectiveValues),
      );
    return hasRequired || Boolean(visitedStepIds[step.id]);
  }
  if (step.checklist?.length) return true;
  return Boolean(visitedStepIds[step.id]);
}

function senderEntries(value: unknown): string[] {
  const parts = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[\n,]/u) : [];
  return parts.map((part) => String(part ?? "").trim()).filter((part) => part.length > 0);
}

/**
 * A visible sender list with nobody on it: the bot would turn every message away, so the step is not done yet. Only
 * a list the current access mode shows counts; a hidden one blocks nothing.
 */
export function hasEmptySenderList(
  definition: ChannelSetupDefinition,
  step: ChannelSetupStepDefinition,
  values: Record<string, unknown>,
): boolean {
  const effectiveValues = wizardValuesWithDefaults(definition, values);
  return (step.fields ?? []).some(
    (field) =>
      field.type === "sender-list" &&
      isFieldVisible(field, effectiveValues) &&
      senderEntries(effectiveValues[field.key]).length === 0,
  );
}

export function findMissingFieldLabels(
  definition: ChannelSetupDefinition,
  draft: ChannelSetupDraft,
  step: ChannelSetupStepDefinition,
  values: Record<string, unknown>,
): string[] {
  const effectiveValues = wizardValuesWithDefaults(definition, values);
  const fields = (step.fields ?? []).filter((field) => isFieldVisible(field, effectiveValues, draft.lifecycleMode));
  const missing = fields
    .filter(
      (field) => isFieldRequired(field, draft, effectiveValues) && !hasFieldValue(draft, effectiveValues, field.key),
    )
    .map((field) => field.label);
  for (const group of step.requiredAnyOf ?? []) {
    if (!group.some((key) => hasFieldValue(draft, effectiveValues, key))) {
      const labels = alternativeLabels(definition, group, effectiveValues);
      if (labels.length) missing.push(labels.join(" or "));
    }
  }
  for (const field of fields) {
    if (field.type === "target-list" && hasFieldValue(draft, effectiveValues, field.key)) {
      const addressKey = field.targetAddressKey ?? "chatId";
      const rows = readChannelTargetRows(effectiveValues[field.key], addressKey);
      if (!rows.length || rows.some((row) => !String(row[addressKey] ?? "").trim()))
        missing.push(field.label + ": add a destination to every row");
      if (rows.length && rows.filter((row) => row.default === true).length !== 1)
        missing.push(field.label + ": choose one default");
      const identities = rows.map((row) => channelTargetIdentity(row));
      if (new Set(identities).size !== identities.length) missing.push(field.label + ": remove duplicate destinations");
    }
  }
  if (
    !step.requiredAnyOf?.length &&
    definition.catalog.catalogId === "channel.discord" &&
    step.fields?.some((field) => field.key === "botTokenEnv") &&
    !hasFieldValue(draft, values, "botTokenEnv") &&
    !hasFieldValue(draft, values, "botToken") &&
    !hasFieldValue(draft, values, "webhookUrl")
  ) {
    missing.unshift("Bot token env var or bot token");
  }
  return missing;
}

/**
 * The labels a blocked Continue names for a group of alternatives, each said once. A key with no field is one the
 * operator cannot see or fill in, and a field they cannot see is no way in either, so neither is named. A variable
 * field whose pasted twin is also offered is left out: the pasted field's plain label says it.
 */
function alternativeLabels(
  definition: ChannelSetupDefinition,
  group: readonly string[],
  values: Record<string, unknown>,
): string[] {
  const allFields = definition.wizard.steps.flatMap((item) => item.fields ?? []);
  const offered = group.flatMap((key) => {
    const field = allFields.find((candidate) => candidate.key === key);
    return field && isFieldVisible(field, values) ? [field] : [];
  });
  const offeredKeys = new Set(offered.map((field) => field.key));
  const named = offered.filter((field) => !(field.key.endsWith("Env") && offeredKeys.has(field.key.slice(0, -3))));
  return [...new Set(named.map((field) => field.label))];
}

export function hasFieldValue(draft: ChannelSetupDraft, values: Record<string, unknown>, key: string): boolean {
  const value = values[key];
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value);
  if (value && typeof value === "object") return Object.keys(value).length > 0;
  return draft.hydration?.fieldState[key] === "configured" || draft.secretState[key]?.configured === true;
}

export function updateFieldValue(
  draft: ChannelSetupDraft,
  values: Record<string, unknown>,
  field: ChannelSetupFieldDefinition,
  next: unknown,
): Record<string, unknown> {
  const current = values[field.key];
  if (
    field.sensitive &&
    typeof next === "string" &&
    next.length === 0 &&
    (current === SECRET_REDACTION_MARKER ||
      draft.hydration?.fieldState[field.key] === "configured" ||
      draft.secretState[field.key]?.configured === true)
  ) {
    return { ...values, [field.key]: SECRET_REDACTION_MARKER };
  }
  return { ...values, [field.key]: next };
}

export function humanizeStepKind(kind: ChannelSetupStepDefinition["kind"]): string {
  return kind.replaceAll("-", " ");
}

export function finalizeDisabledReason(
  dirty: boolean,
  feedback?: ChannelSetupWizardFeedback | null,
): string | undefined {
  if (dirty) {
    return "Save these changes and run the live test again before finalizing.";
  }
  if (feedback?.kind !== "test") {
    return "Run the live test before finalizing this connection.";
  }
  if (channelProofExpired(feedback)) {
    return "This test proof expired. Review the saved evidence and run a new reviewed test before finalizing.";
  }
  if (feedback.finalizationEligibility) {
    return feedback.finalizationEligibility.allowed
      ? undefined
      : feedback.finalizationEligibility.blockingReasons.join(" ") ||
          "The Gateway has not cleared this test for activation.";
  }
  if (feedback.status !== "ok") {
    return "Resolve the live test results and rerun the test before finalizing.";
  }
  return undefined;
}

/** The Gateway supplies the deadline; the client never invents or extends a TTL. */
export function channelProofExpired(
  feedback?: Pick<ChannelSetupWizardFeedback, "kind" | "proofExpiresAt" | "restored"> | null,
): boolean {
  if (feedback?.kind !== "test") return false;
  if (!feedback.proofExpiresAt) return feedback.restored === true;
  const deadline = Date.parse(feedback.proofExpiresAt);
  return !Number.isFinite(deadline) || deadline <= Date.now();
}

export function formatJson(value: Record<string, unknown>): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return "{}";
  }
}

export function wizardValuesWithDefaults(
  definition: ChannelSetupDefinition,
  values: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...Object.fromEntries(
      definition.wizard.steps
        .flatMap((step) => step.fields ?? [])
        .filter((field) => field.defaultValue !== undefined)
        .map((field) => [field.key, field.defaultValue]),
    ),
    ...values,
  };
}

/**
 * Whether the field has to be filled in now. A field that is required only with other fields (`requiredWhenAnyFieldSet`)
 * is required while one of them has a value; a setup that sets none of them never uses it.
 */
export function isFieldRequired(
  field: ChannelSetupFieldDefinition,
  draft: ChannelSetupDraft,
  values: Record<string, unknown>,
): boolean {
  if (!field.required) return false;
  const paths = field.requiredWhenAnyFieldSet;
  return !paths || paths.some((key) => hasFieldValue(draft, values, key));
}

/** The fields as the form shows them: each one's `required` is whether it has to be filled in on this path. */
export function fieldsWithResolvedRequired(
  fields: ChannelSetupFieldDefinition[] | undefined,
  draft: ChannelSetupDraft,
  values: Record<string, unknown>,
): ChannelSetupFieldDefinition[] | undefined {
  return fields?.map((field) =>
    field.requiredWhenAnyFieldSet ? { ...field, required: isFieldRequired(field, draft, values) } : field,
  );
}

export function isFieldVisible(
  field: ChannelSetupFieldDefinition,
  values: Record<string, unknown>,
  lifecycleMode: ChannelSetupDraft["lifecycleMode"] = "create",
): boolean {
  const condition = field.visibleWhenFieldEquals;
  return (
    !condition ||
    values[condition.fieldKey] === condition.value ||
    isDiscordBridgeFieldVisible(field, values, lifecycleMode)
  );
}

/**
 * The hosts the channel must be allowed to reach, first occurrence kept: the fixed hosts, then the
 * hosts of conditions that hold, then the hosts of the addresses entered. An address that isn't an
 * http or https URL names no host. A saved secret address names the host the Gateway recorded for it.
 */
export function channelHosts(
  definition: ChannelSetupDefinition,
  draft: ChannelSetupDraft,
  values: Record<string, unknown>,
): string[] {
  const wizard = definition.wizard;
  const effectiveValues = wizardValuesWithDefaults(definition, values);
  const hosts = [
    ...(wizard.requiredHosts ?? []),
    ...(wizard.conditionalHosts ?? [])
      .filter((rule) =>
        rule.whenAnyFieldSet.some(
          (key) =>
            hasFieldValue(draft, effectiveValues, key) &&
            (rule.equals === undefined || effectiveValues[key] === rule.equals),
        ),
      )
      .map((rule) => rule.host),
    ...(wizard.hostFields ?? []).flatMap((key) => hostOfField(draft, effectiveValues, key) ?? []),
  ];
  return [...new Set(hosts)];
}

/** Whether the editor holds an address the operator typed, rather than nothing or the marker of a saved secret. */
function isTypedAddress(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0 && value !== SECRET_REDACTION_MARKER;
  return value !== undefined && value !== null;
}

/**
 * The host an address field names. A typed address is read where it is (`channelAddressHost`). A saved secret address
 * is only a marker, so it names the host the Gateway read when it was saved: from the address saved in this draft
 * when there is one, else from the saved connection. A recorded value that is not a host is never offered.
 */
function hostOfField(draft: ChannelSetupDraft, values: Record<string, unknown>, key: string): string | undefined {
  if (isTypedAddress(values[key])) return channelAddressHost(values[key]);
  const state = draft.secretState[key];
  const recorded = state?.configured ? state.host : draft.hydration?.addressHosts?.[key];
  return isChannelAddressHost(recorded) ? recorded : undefined;
}

/**
 * An address field that is set but names no host the page can offer: a saved secret address with no recorded host
 * (`saved`), or a typed value that is not an http or https address of one host, such as a wildcard (`typed`).
 */
export interface UnreadableHostField {
  label: string;
  kind: "saved" | "typed";
}

/**
 * The address fields that are set but name no host. The page can't check these, so it says so rather than leave the
 * operator to think no host is needed. A field with no label is one the operator can't see, so it is not named; a
 * label is named once.
 */
export function unreadableHostFields(
  definition: ChannelSetupDefinition,
  draft: ChannelSetupDraft,
  values: Record<string, unknown>,
): UnreadableHostField[] {
  const effectiveValues = wizardValuesWithDefaults(definition, values);
  const fields = definition.wizard.steps.flatMap((step) => step.fields ?? []);
  const unreadable = (definition.wizard.hostFields ?? [])
    .filter((key) => hasFieldValue(draft, effectiveValues, key) && !hostOfField(draft, effectiveValues, key))
    .flatMap((key): UnreadableHostField[] => {
      const label = fields.find((field) => field.key === key)?.label;
      return label ? [{ label, kind: isTypedAddress(effectiveValues[key]) ? "typed" : "saved" }] : [];
    });
  return unreadable.filter((item, index) => unreadable.findIndex((other) => other.label === item.label) === index);
}

/** A value that counts as set for a webhook condition: some text, or a checked box. */
function isSetValue(value: unknown): boolean {
  return value === true || (typeof value === "string" && value.trim().length > 0);
}

/**
 * The Gateway path a vendor posts to, for a connection id whose webhook conditions hold: the field it must equal,
 * and, when the channel names fields, at least one of them set. The id is a saved connection's, or a new setup's draft
 * id, which the connection keeps when the setup is finished. It is escaped here, once, and nowhere after.
 */
export function inboundWebhookPath(
  definition: ChannelSetupDefinition,
  values: Record<string, unknown>,
  connectionId: string | undefined,
): string | undefined {
  const inbound = definition.wizard.inboundWebhook;
  if (!connectionId || !inbound) return undefined;
  const effectiveValues = wizardValuesWithDefaults(definition, values);
  const condition = inbound.whenFieldEquals;
  if (condition && effectiveValues[condition.fieldKey] !== condition.value) return undefined;
  const alternatives = inbound.whenAnyFieldSet;
  if (alternatives?.length && !alternatives.some((key) => isSetValue(effectiveValues[key]))) return undefined;
  const encodedId = encodePathSegment(connectionId);
  return encodedId === undefined ? undefined : inbound.pathTemplate.replaceAll("{connectionId}", () => encodedId);
}

/** `encodeURIComponent` throws on a lone surrogate; an id that can't be encoded names no path. */
function encodePathSegment(value: string): string | undefined {
  try {
    return encodeURIComponent(value);
  } catch {
    return undefined;
  }
}

export interface ChannelTargetRow extends Record<string, unknown> {
  id: string;
  label: string;
  default?: boolean;
  channel?: string;
  chatId?: string;
  threadTs?: string;
  threadId?: string;
}
export function readChannelTargetRows(value: unknown, addressKey: "channel" | "chatId"): ChannelTargetRow[] {
  let raw = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item),
    )
    .map((item, index) => ({
      ...item,
      id: typeof item.id === "string" && item.id ? item.id : `target-${index + 1}`,
      label: typeof item.label === "string" ? item.label : "",
      [addressKey]: typeof item[addressKey] === "string" ? item[addressKey] : "",
      default: item.default === true || item.default === "true",
    }));
}

export function channelTargetIdentity(row: ChannelTargetRow): string {
  return JSON.stringify([
    String(row.chatId ?? row.channel ?? "")
      .trim()
      .toLowerCase(),
    String(row.chatId !== undefined ? (row.threadId ?? "") : (row.threadTs ?? "")).trim(),
  ]);
}

export function mergeDiscoveredChannelTargets(
  current: ChannelTargetRow[],
  selected: ChannelTargetRow[],
): ChannelTargetRow[] {
  const known = new Set(current.map(channelTargetIdentity));
  const added = selected
    .filter((item) => {
      const address = String(item.chatId ?? item.channel ?? "")
        .trim()
        .toLowerCase();
      const identity = channelTargetIdentity(item);
      if (!address || known.has(identity)) return false;
      known.add(identity);
      return true;
    })
    .map((item) => ({ ...item, default: false }));
  return [...current, ...added];
}

export function channelStageLabel(step: ChannelSetupStepDefinition): string {
  const labels = {
    prerequisites: "Before you start",
    identity: "Connect account",
    destinations_access: "Destinations and access",
    checks: "Check connection",
    activation: "Activate connection",
    first_message: "First message",
  };
  return step.stage ? labels[step.stage] : humanizeStepKind(step.kind);
}
