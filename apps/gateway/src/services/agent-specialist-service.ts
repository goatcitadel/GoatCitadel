import { createHash } from "node:crypto";
import {
  canonicalJsonString,
  ConflictError,
  DelegatedSpecialistSchema,
  redactStructuredSecrets,
  renderSpecialistInstructions,
  ValidationError,
  type AgentPresetDefaults,
  type AgentProfileRecord,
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
  const text = renderSpecialistInstructions(instructions);
  if (redactStructuredSecrets(text).value !== text) {
    throw new ValidationError({ field: "specialist", message: "Remove credentials from the specialist instructions." });
  }
  if (scanPromptwareContent({ source: "agent_specialist", content: text, maxFindings: 1 }).length) {
    throw new ValidationError({
      field: "specialist",
      message: "Remove hidden text or instructions that override permission, approval or system rules.",
    });
  }
}

/**
 * Every saved version keeps these settings, so a credential has to be caught before it is stored. All text is checked,
 * not a list of fields, so a new setting can't be missed. `checkSpecialistInstructions` covers the instructions.
 */
export function checkAgentText({
  specialist: _specialist,
  ...settings
}: Partial<Omit<AgentProfileRecord, "specialist" | "presetDefaults">> & {
  specialist?: AgentSpecialist | null;
  presetDefaults?: AgentPresetDefaults | null;
}): void {
  const schema = settings.presetDefaults?.runVariableSchema;
  const texts = [...textsIn(settings), ...(schema ? [JSON.stringify(schema)] : [])];
  if (texts.some((text) => redactStructuredSecrets(text).value !== text)) {
    throw new ValidationError({ message: "Remove credentials from the agent's settings." });
  }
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

/** Resolve only an exact role ID. Never promote catalog entries, aliases, arbitrary labels or preset prompts. */
export async function readDelegatedSpecialists(
  profiles: SpecialistProfileReader | undefined,
  roles: readonly string[],
): Promise<Map<string, DelegatedSpecialist>> {
  const result = new Map<string, DelegatedSpecialist>();
  if (!profiles) return result;
  for (const roleId of new Set(roles)) {
    const profile = await profiles.getByRoleId(roleId);
    if (!profile) continue; // Free-form labels remain valid unconfigured delegation roles.
    if (profile.roleId === roleId && profile.lifecycleStatus === "archived") {
      throw new ConflictError({
        message: `The ${roleId} agent profile is archived. Restore it or choose an active role.`,
      });
    }
    if (profile.roleId !== roleId || profile.lifecycleStatus !== "active") {
      throw new ConflictError({ message: "This agent profile is unavailable. Restore it or choose an active role." });
    }
    if (!profile.specialist) continue;
    checkSpecialistInstructions(profile.specialist);
    result.set(
      roleId,
      DelegatedSpecialistSchema.parse({
        version: 1,
        agentId: profile.agentId,
        roleId,
        updatedAt: profile.updatedAt,
        source: profile.specialistSource,
        instructions: profile.specialist,
      }),
    );
  }
  return result;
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

/** A confirmation binds the instructions that were current when the operator saw the proposal. */
export function specialistPlanHash(specialists: Map<string, DelegatedSpecialist>): string {
  return createHash("sha256")
    .update(canonicalJsonString([...specialists.entries()]))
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
