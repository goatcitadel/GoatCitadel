import type { AgentAccessInput, AgentAppearance } from "@goatcitadel/contracts";
import { createHash } from "node:crypto";
import {
  canonicalJsonString,
  ConflictError,
  redactStructuredSecrets,
  renderSpecialistInstructions,
  ValidationError,
  type AgentModel,
  type AgentPresetDefaults,
  type AgentProfileRecord,
  type AgentRunLimits,
  type AgentSpecialist,
  type ChatCompletionRequest,
  type DelegatedSpecialist,
  type SpecialistSelection,
} from "@goatcitadel/contracts";
import { scanPromptwareContent } from "./assembled-prompt-injection-guard.js";

export interface SpecialistProfileReader {
  getByRoleId(roleId: string): Promise<AgentProfileRecord | undefined>;
}

export function checkSpecialistInstructions(instructions?: AgentSpecialist | null): void {
  if (!instructions) return;
  const problem = findUnsafeAgentText(renderSpecialistInstructions(instructions));
  if (problem) throw new ValidationError({ field: "specialist", message: problem });
}

/** What to fix before a model may see this text, or nothing. */
export function findUnsafeAgentText(text: string): string | undefined {
  if (redactStructuredSecrets(text).value !== text) return "Remove credentials from the specialist instructions.";
  if (scanPromptwareContent({ source: "agent_specialist", content: text, maxFindings: 1 }).length)
    return "Remove hidden text or instructions that override permission, approval or system rules.";
  return undefined;
}

/**
 * Every saved version keeps these settings, so a credential has to be caught before it is stored. All text is checked,
 * not a list of fields, so a new setting can't be missed. `checkSpecialistInstructions` covers the instructions.
 */
export function checkAgentText({
  specialist: _specialist,
  ...settings
}: Partial<Omit<AgentProfileRecord, "specialist" | "presetDefaults" | "access" | "model" | "limits" | "appearance">> & {
  appearance?: AgentAppearance | null;
  model?: AgentModel | null;
  limits?: AgentRunLimits | null;
  access?: AgentAccessInput | null;
  specialist?: AgentSpecialist | null;
  presetDefaults?: AgentPresetDefaults | null;
}): void {
  const schema = settings.presetDefaults?.runVariableSchema;
  const texts = [...textsIn(settings), ...(schema ? [JSON.stringify(schema)] : [])];
  if (texts.some((text) => redactStructuredSecrets(text).value !== text)) {
    throw new ValidationError({ message: "Remove credentials from the agent's settings." });
  }
}

/** For settings that come from a file or a model. Nobody here wrote them, so every text gets both checks. */
export function findUnsafeSetting(settings: object): string | undefined {
  return textsIn(settings)
    .map(findUnsafeAgentText)
    .find((problem) => problem !== undefined);
}

function textsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) => [key, ...textsIn(item)]);
}

/** For roles GoatCitadel picked itself: an archived one is left out, so its own suggestion never fails the work. */
export async function splitArchivedRoles(
  profiles: SpecialistProfileReader | undefined,
  suggested: readonly string[],
): Promise<{ roles: string[]; archivedRoles: string[] }> {
  const roles: string[] = [];
  const archivedRoles: string[] = [];
  for (const role of suggested) {
    const profile = await profiles?.getByRoleId(role);
    (profile?.lifecycleStatus === "archived" ? archivedRoles : roles).push(role);
  }
  return { roles, archivedRoles };
}

/** A sentence to add after a plan, or nothing when no role was left out. */
export function describeArchivedRoles(roles: readonly string[] | undefined): string {
  if (!roles?.length) return "";
  return ` Not included because ${roles.length === 1 ? "the profile is" : "their profiles are"} archived: ${roles.join(", ")}.`;
}

/** Never substitute another plan or run an unconfigured worker for an explicit selection. */
export function assertSpecialistSelection(
  selection: SpecialistSelection,
  roles: readonly string[],
  specialists: ReadonlyMap<string, DelegatedSpecialist> | undefined,
): void {
  const current = specialists?.get(selection.roleId);
  if (
    roles.length !== 1 ||
    roles[0] !== selection.roleId ||
    !current ||
    current.agentId !== selection.agentId ||
    current.updatedAt !== selection.updatedAt
  ) {
    throw new ConflictError({
      message: "The specialist changed or is unavailable. Refresh your profiles and request a new plan.",
    });
  }
}

/** A confirmation binds the instructions and the models that were current when the operator saw the proposal. */
export function specialistPlanHash(
  agents: ReadonlyMap<string, { specialist?: DelegatedSpecialist; model?: AgentModel }>,
): string {
  const specialists = [...agents].flatMap(([role, { specialist }]) => (specialist ? [[role, specialist]] : []));
  const models = [...agents].flatMap(([role, { model }]) => (model ? [[role, model]] : []));
  // Without a model the hash is the one a plan proposed by an earlier release still carries.
  return createHash("sha256")
    .update(canonicalJsonString(models.length ? { specialists, models } : specialists))
    .digest("hex");
}

/**
 * Add operator guidance to the model's copy of the task only. In particular, it is never
 * the user's objective for tool selection, automatic actions, memory, or a grant request.
 */
export function applyDelegatedSpecialist(
  messages: ChatCompletionRequest["messages"],
  specialist: DelegatedSpecialist,
): void {
  checkSpecialistInstructions(specialist.instructions);
  let index = messages.length - 1;
  for (; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role === "user" && typeof message.content === "string" && message.content.startsWith("[Subagent Task]"))
      break;
  }
  const task = messages[index];
  if (!task || typeof task.content !== "string") {
    throw new ConflictError({ message: "The specialist lost its delegated task. Start a new delegation." });
  }
  // Quote each line so a profile cannot introduce a second task delimiter or output contract.
  const guidance = renderSpecialistInstructions(specialist.instructions).replace(/^/gmu, "> ");
  messages[index] = { ...task, content: `${task.content}\n\nSpecialist guidance\n${guidance}` };
}
