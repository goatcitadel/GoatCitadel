import { z } from "zod";

export const AGENT_ICONS = [
  "bot",
  "compass",
  "code",
  "flask",
  "telescope",
  "server",
  "package",
  "calendar",
  "brain",
  "shield",
  "file",
  "chart",
  "branch",
  "support",
  "pen",
  "palette",
] as const;

export const AGENT_TINTS = ["blue", "indigo", "violet", "plum", "slate", "teal"] as const;

/** How Mission Control shows an agent. It never reaches a model. */
export const AgentAppearanceSchema = z
  .strictObject({ icon: z.enum(AGENT_ICONS).optional(), tint: z.enum(AGENT_TINTS).optional() })
  .refine(({ icon, tint }) => Boolean(icon ?? tint), { message: "Choose an icon or a color." });

export type AgentAppearance = z.infer<typeof AgentAppearanceSchema>;
export type AgentIcon = (typeof AGENT_ICONS)[number];
export type AgentTint = (typeof AGENT_TINTS)[number];
