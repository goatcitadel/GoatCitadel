import {
  canonicalJsonString,
  HOOK_EVENT_REGISTRY,
  HOOK_TRIGGER_VALUES,
  SECRET_REDACTION_MARKER,
  type HookCreateInput,
  type HookFailPolicy,
  type HookMode,
  type HookRecord,
  type HookRunRecord,
  type HookTrigger,
  type HookUpdateInput,
} from "@goatcitadel/contracts";
import { isApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { formatDuration } from "@goatcitadel/mission-control-shared/content/format";

export { HOOK_TRIGGER_VALUES };
export const HOOK_OWNER_LIMIT = 500;
export const HOOK_OWNER_BOUNDARY =
  "The Gateway enforces policy and egress rules. Current saved records are checked before each action, but a change made elsewhere at the same moment is not blocked. Endpoint and signing-secret values remain hidden by the owner.";
export const HOOK_MODES: HookMode[] = ["observe", "mutate", "intercept"];
export type HookPublicForm = { label: string; trigger: HookTrigger; mode: HookMode };
export type HookPrivateForm = { url: string; secret: string };
export type HookForm = HookPublicForm & HookPrivateForm;
export const EMPTY_HOOK_FORM: HookPublicForm = { label: "", trigger: "tool.call.after", mode: "observe" };
/** What an edit can change. The saved endpoint and secret are never shown; an empty field keeps them. */
export type HookEditForm = HookPrivateForm & {
  label: string;
  failPolicy: HookFailPolicy;
  priority: string;
  timeoutSeconds: string;
};
export const hooksEqual = (a: unknown, b: unknown) => canonicalJsonString(a) === canonicalJsonString(b);
export type HookReview = { current: () => boolean; title: string; description: string } & (
  | { kind: "create"; form: HookForm; input: Omit<HookCreateInput, "workspaceId"> }
  | { kind: "test" | "delete"; hook: HookRecord }
  | { kind: "edit"; hook: HookRecord; input: HookUpdateInput }
  | { kind: "redrive"; hook: HookRecord; run: HookRunRecord }
);
export function hookCreateInput(form: HookForm): Omit<HookCreateInput, "workspaceId"> {
  if (!form.label.trim() || !form.url.trim() || !form.secret.trim())
    throw new Error("Label, HTTPS URL, and signing secret are required.");
  const url = new URL(form.url.trim());
  if (url.protocol !== "https:" || url.username || url.password)
    throw new Error("Use an HTTPS endpoint without embedded account credentials.");
  if (!HOOK_EVENT_REGISTRY[form.trigger]?.allowedModes.includes(form.mode))
    throw new Error("This lifecycle event does not support the selected hook mode.");
  return {
    label: form.label.trim(),
    trigger: form.trigger,
    mode: form.mode,
    enabled: true,
    priority: 100,
    timeoutMs: 5_000,
    failPolicy: "open",
    dataScope: "metadata",
    action: { type: "webhook", webhook: { url: form.url.trim(), secret: form.secret } },
  };
}
export function hookEditForm(hook: HookRecord): HookEditForm {
  return {
    label: hook.label,
    failPolicy: hook.failPolicy,
    priority: String(hook.priority),
    timeoutSeconds: String(hook.timeoutMs / 1_000),
    url: "",
    secret: "",
  };
}
/** What is wrong with each field of an edit. The number ranges are the ones the Gateway would otherwise cut a value to. */
export function hookEditErrors(form: HookEditForm): Partial<Record<keyof HookEditForm, string>> {
  const priority = form.priority.trim() ? Number(form.priority) : NaN;
  const timeoutMs = form.timeoutSeconds.trim() ? Number(form.timeoutSeconds) * 1_000 : NaN;
  const url = endpointError(form.url.trim());
  return {
    ...(form.label.trim() ? {} : { label: "Enter a hook label." }),
    ...(Number.isInteger(priority) && Math.abs(priority) <= 10_000
      ? {}
      : { priority: "Enter a whole number from -10,000 to 10,000." }),
    ...(timeoutMs >= 250 && timeoutMs <= 60_000 ? {} : { timeoutSeconds: "Enter 0.25 to 60 seconds." }),
    ...(url ? { url } : {}),
  };
}
function endpointError(text: string): string | undefined {
  if (!text) return undefined;
  const url = URL.canParse(text) ? new URL(text) : undefined;
  if (url?.protocol !== "https:") return "Enter a full URL that starts with https://.";
  return url.username || url.password ? "Use an address without a user name or password in it." : undefined;
}
/** Only what the edit changed since `hook` was opened, so a change made elsewhere to another setting is kept. */
export function hookUpdateInput(hook: HookRecord, form: HookEditForm): HookUpdateInput {
  const problem = Object.values(hookEditErrors(form))[0];
  if (problem) throw new Error(problem);
  const label = form.label.trim(),
    url = form.url.trim(),
    secret = form.secret.trim();
  const priority = Number(form.priority),
    timeoutMs = Math.round(Number(form.timeoutSeconds) * 1_000);
  const input: HookUpdateInput = {
    ...(label === hook.label ? {} : { label }),
    ...(form.failPolicy === hook.failPolicy ? {} : { failPolicy: form.failPolicy }),
    ...(priority === hook.priority ? {} : { priority }),
    ...(timeoutMs === hook.timeoutMs ? {} : { timeoutMs }),
    ...(url || secret
      ? {
          action: {
            type: "webhook",
            webhook: { url: url || SECRET_REDACTION_MARKER, ...(secret ? { secret } : {}) },
          },
        }
      : {}),
  };
  if (!Object.keys(input).length) throw new Error("Nothing has changed, so there is nothing to save.");
  return input;
}
export function describeHookUpdate(hook: HookRecord, input: HookUpdateInput): string {
  const webhook = input.action?.type === "webhook" ? input.action.webhook : undefined;
  return [
    input.label === undefined ? "" : `The label becomes ${input.label}.`,
    input.failPolicy === undefined
      ? ""
      : `If the hook fails, the event ${input.failPolicy === "closed" ? "stops" : "continues"}.`,
    input.priority === undefined ? "" : `The priority goes from ${hook.priority} to ${input.priority}.`,
    input.timeoutMs === undefined
      ? ""
      : `The timeout goes from ${formatDuration(hook.timeoutMs)} to ${formatDuration(input.timeoutMs)}.`,
    !webhook || webhook.url === SECRET_REDACTION_MARKER ? "" : `Events go to ${webhook.url} instead.`,
    webhook?.secret ? "The signing secret is replaced. The old one can't be brought back." : "",
  ]
    .filter(Boolean)
    .join(" ");
}
/** The Gateway answered that it made no change, so nothing is in doubt. A repeated attempt's answer doesn't say that. */
export function hookChangeRefused(error: unknown): boolean {
  if (!isApiRequestError(error) || error.kind !== "http" || !error.status) return false;
  const { code, error: reason } = (error.body ?? {}) as { code?: unknown; error?: unknown };
  // The key store is asked before anything is saved.
  if (code === "SECRET_STORE_UNAVAILABLE") return true;
  if (error.status < 400 || error.status >= 500 || error.status === 408 || error.status === 429) return false;
  return !(typeof reason === "string" && reason.includes("Idempotency-Key"));
}
export function scopedHookRecords<T extends HookRecord | HookRunRecord>(items: T[], workspaceId: string): T[] {
  if (!Array.isArray(items) || items.some((item) => item.workspaceId !== workspaceId))
    throw new Error("Hook evidence is unavailable or belongs to another workspace.");
  return items;
}
export function exactHookRecord<T extends HookRecord | HookRunRecord>(
  items: T[],
  id: string,
  field: "hookId" | "runId",
): T {
  const matches = items.filter((item) => field in item && item[field as keyof T] === id);
  if (matches.length !== 1) throw new Error("The exact hook owner record could not be read back.");
  return matches[0]!;
}
export function hookCanRedrive(hook: HookRecord | undefined, run: HookRunRecord | undefined) {
  return Boolean(
    hook &&
    run &&
    hook.hookId === run.hookId &&
    hook.workspaceId === run.workspaceId &&
    hook.phase === "after" &&
    hook.mode === "observe" &&
    run.mode === "observe" &&
    run.status === "completed",
  );
}
export function assertHookCreated(
  saved: HookRecord,
  input: Omit<HookCreateInput, "workspaceId">,
  workspaceId: string,
  prior: HookRecord[],
) {
  if (
    !saved.hookId ||
    prior.some((item) => item.hookId === saved.hookId) ||
    saved.workspaceId !== workspaceId ||
    saved.label !== input.label ||
    saved.trigger !== input.trigger ||
    saved.mode !== input.mode ||
    saved.phase !== HOOK_EVENT_REGISTRY[input.trigger].phase ||
    saved.enabled !== true ||
    saved.priority !== input.priority ||
    saved.timeoutMs !== input.timeoutMs ||
    saved.failPolicy !== input.failPolicy ||
    saved.dataScope !== "metadata" ||
    !Number.isFinite(Date.parse(saved.createdAt)) ||
    !Number.isFinite(Date.parse(saved.updatedAt)) ||
    saved.action.type !== "webhook" ||
    !saved.action.webhook.secretRef ||
    saved.action.webhook.secret !== undefined ||
    saved.action.webhook.url !== SECRET_REDACTION_MARKER
  )
    throw new Error("The Gateway did not confirm the reviewed public hook configuration and secret custody reference.");
}
/** Holds for the Gateway's answer and for the record read back after it. */
export function assertHookUpdated(saved: HookRecord, hook: HookRecord, input: HookUpdateInput) {
  const { action, ...fields } = input;
  const webhook = saved.action.type === "webhook" ? saved.action.webhook : undefined;
  if (
    saved.hookId !== hook.hookId ||
    saved.workspaceId !== hook.workspaceId ||
    saved.trigger !== hook.trigger ||
    saved.mode !== hook.mode ||
    Object.entries(fields).some(([name, value]) => saved[name as keyof HookRecord] !== value) ||
    (action && (!webhook?.secretRef || webhook.secret !== undefined || webhook.url !== SECRET_REDACTION_MARKER))
  )
    throw new Error("GoatCitadel did not confirm the change to this hook.");
}
export function assertHookRun(
  saved: HookRunRecord,
  hook: HookRecord,
  prior: HookRunRecord[],
  original?: HookRunRecord,
) {
  if (
    !saved.runId ||
    prior.some((item) => item.runId === saved.runId) ||
    saved.workspaceId !== hook.workspaceId ||
    saved.hookId !== hook.hookId ||
    saved.trigger !== hook.trigger ||
    saved.mode !== hook.mode ||
    !saved.idempotencyKey ||
    !Number.isFinite(Date.parse(saved.createdAt)) ||
    !Number.isFinite(Date.parse(saved.updatedAt)) ||
    !Number.isInteger(saved.attemptCount) ||
    saved.attemptCount < 0 ||
    !["queued", "running", "completed", "blocked", "failed", "timed_out", "dead_lettered", "skipped"].includes(
      saved.status,
    ) ||
    (original
      ? saved.entityType !== original.entityType || saved.entityId !== original.entityId
      : saved.entityType !== "hook_test" || saved.entityId !== hook.hookId)
  )
    throw new Error("The Gateway did not confirm a new delivery for the reviewed hook and event.");
}
