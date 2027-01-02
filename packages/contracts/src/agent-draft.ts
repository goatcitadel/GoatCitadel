import { z } from "zod";
import type { AgentConfig } from "./agent-config.js";
import type { AgentSpecialist } from "./agent-specialist.js";

const id = z.string().trim().min(1).max(200);

/** What someone wants an agent for, in their own words. It is sent to one model and never kept. */
export const AgentDraftInputSchema = z
  .strictObject({
    workspaceId: id.optional(),
    description: z.string().trim().min(1).max(20_000),
    /** Left out, the usual model writes the draft. */
    providerId: id.optional(),
    model: id.optional(),
  })
  .refine((input) => Boolean(input.providerId) === Boolean(input.model), {
    message: "Choose a provider and a model together.",
    path: ["model"],
  });
export type AgentDraftInput = z.infer<typeof AgentDraftInputSchema>;

/** A model's suggestion, to edit and review. It has no tools, skills, model or limits, and nothing is saved. */
export interface AgentDraftSuggestion extends Pick<
  AgentConfig,
  "name" | "title" | "summary" | "specialties" | "appearance"
> {
  /** A field can be longer than an agent may keep. The editor asks for a shorter one. */
  specialist: AgentSpecialist;
  /** Who wrote it. The cost is missing when it isn't known. */
  writer: { providerId: string; model: string; costUsd?: number };
}
