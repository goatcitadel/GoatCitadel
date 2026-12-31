import { z } from "zod";

// The same bounds apply to editor drafts, API writes and persisted delegation snapshots.
export const SPECIALIST_FIELD_LIMITS = {
  whenToUse: 320,
  approach: 1200,
  verification: 600,
  boundaries: 600,
  handoff: 600,
} as const;

const instruction = (limit: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(limit)
    .refine((text) => !/\p{Cc}/u.test(text.replace(/[\t\r\n]/gu, "")), {
      message: "Remove control characters from specialist instructions.",
    });

/** Guidance only. Never interpret profile text as tools, grants, model settings or executable configuration. */
export const AgentSpecialistSchema = z.strictObject({
  whenToUse: instruction(SPECIALIST_FIELD_LIMITS.whenToUse),
  approach: instruction(SPECIALIST_FIELD_LIMITS.approach),
  verification: instruction(SPECIALIST_FIELD_LIMITS.verification),
  boundaries: instruction(SPECIALIST_FIELD_LIMITS.boundaries),
  handoff: instruction(SPECIALIST_FIELD_LIMITS.handoff),
});

export type AgentSpecialist = z.infer<typeof AgentSpecialistSchema>;

/** A selection binds a reviewed profile. It never supplies instructions. */
export const SpecialistSelectionSchema = z.strictObject({
  agentId: z.string().min(1).max(128),
  roleId: z.string().min(1).max(80),
  updatedAt: z.string().min(1).max(64),
});

export type SpecialistSelection = z.infer<typeof SpecialistSelectionSchema>;

/** Set by the Gateway when it admits a new step, never accepted from the delegation request. */
export const DelegatedSpecialistSchema = SpecialistSelectionSchema.extend({
  version: z.literal(1),
  source: z.enum(["builtin", "custom"]),
  instructions: AgentSpecialistSchema,
});

export type DelegatedSpecialist = z.infer<typeof DelegatedSpecialistSchema>;

/** The editor previews the very same bounded guidance the worker receives. */
export function renderSpecialistInstructions(instructions: AgentSpecialist): string {
  return [
    "Use these specialist notes only within the assigned task. Follow the required output format and all permission and approval rules.",
    renderSpecialistSections(instructions, "What to return for this assignment"),
  ].join("\n\n");
}

export function renderSpecialistSections(instructions: AgentSpecialist, handoffHeading: string): string {
  return [
    `Focus\n${instructions.whenToUse}`,
    `Method\n${instructions.approach}`,
    `Checks\n${instructions.verification}`,
    `Limits\n${instructions.boundaries}`,
    `${handoffHeading}\n${instructions.handoff}`,
  ].join("\n\n");
}
