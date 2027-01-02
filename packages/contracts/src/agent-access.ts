import { z } from "zod";
import { SWITCHABLE_TOOL_GROUP_IDS } from "./tool-groups.js";

/** These tools have no separate approval step, so asking every time would only block them. */
const TOOLS_WITHOUT_APPROVAL = ["project.files.list", "project.files.read", "project.files.save"];
/** The settings are kept with every message the agent answers, beside evidence that shares one 64 KiB limit. */
const MAX_ACCESS_CHARS = 16_000;

/**
 * A list of allowed tools always keeps these: a turn needs them to find its tools, read its own context, ask the user
 * and return a result. None of them reaches outside the turn. `chat.tool_batch` runs other tools, each checked itself.
 */
export const TOOLS_EVERY_AGENT_KEEPS: readonly string[] = [
  "capabilities.search",
  "capabilities.describe",
  "capabilities.explain",
  "skills.read",
  "tool_artifact.read",
  "user_input.request",
  "submit_work_result",
  "time.now",
  "context.list",
  "context.grep",
  "context.query",
  "context.read_range",
  "chat.tool_batch",
];

const entry = z.string().trim().min(1).max(200);
const uniqueList = z.array(entry).transform((values) => [...new Set(values)]);

const toolAccessSchema = z
  .strictObject({
    /** `only` keeps the listed groups and names, plus the few tools every turn needs. */
    mode: z.enum(["inherit", "only"]),
    groups: z.array(z.enum(SWITCHABLE_TOOL_GROUP_IDS)).default([]),
    /** Exact names, or patterns with the tool policy's `*` wildcard. */
    names: uniqueList.default([]),
    deny: uniqueList.default([]),
    alwaysAsk: uniqueList.default([]),
  })
  .superRefine((tools, context) => {
    if (tools.mode === "inherit" && (tools.groups.length > 0 || tools.names.length > 0)) {
      context.addIssue({ code: "custom", path: ["mode"], message: "A list of allowed tools needs the mode only." });
    }
    const unaskable = TOOLS_WITHOUT_APPROVAL.find((name) => tools.alwaysAsk.some((pattern) => covers(pattern, name)));
    if (unaskable) {
      context.addIssue({
        code: "custom",
        path: ["alwaysAsk"],
        message: `${unaskable} can't ask for approval each time. Block it instead.`,
      });
    }
  });

const skillAccessSchema = z
  .strictObject({
    mode: z.enum(["inherit", "only"]),
    /** Exact skill IDs. A name could match a skill from another source. */
    ids: uniqueList.default([]),
    /** Load these for every message, when they fit. */
    always: uniqueList.default([]),
  })
  .superRefine((skills, context) => {
    if (skills.mode === "inherit" && skills.ids.length > 0) {
      context.addIssue({ code: "custom", path: ["mode"], message: "A list of allowed skills needs the mode only." });
    }
    if (skills.mode === "only" && skills.always.some((id) => !skills.ids.includes(id))) {
      context.addIssue({
        code: "custom",
        path: ["always"],
        message: "A skill that always loads must also be in the list of allowed skills.",
      });
    }
  });

/**
 * `read_only` saves nothing from the agent's messages. `off` doesn't read GoatCitadel's memory either. `own` is `off`
 * for GoatCitadel's memory, and gives the agent notes that only it can read.
 */
export const AgentMemoryAccessSchema = z.enum(["read_only", "own", "off"]);

/**
 * What an agent may use. Each part only narrows what the workspace, the chat and tool policy already allow, and a
 * missing part changes nothing.
 */
export const AgentAccessSchema = z
  .strictObject({
    tools: toolAccessSchema.optional(),
    skills: skillAccessSchema.optional(),
    memory: AgentMemoryAccessSchema.optional(),
  })
  .refine((access) => JSON.stringify(access).length <= MAX_ACCESS_CHARS, {
    message: "The tool and skill lists are too long. Use tool groups or fewer entries.",
  });

export type AgentAccess = z.infer<typeof AgentAccessSchema>;
export type AgentAccessInput = z.input<typeof AgentAccessSchema>;
export type AgentMemoryAccess = z.infer<typeof AgentMemoryAccessSchema>;

function covers(pattern: string, name: string): boolean {
  const parts = pattern.split("*");
  if (parts.length === 1) return pattern === name;
  const last = parts.pop()!;
  let position = 0;
  for (const [index, part] of parts.entries()) {
    const found = index === 0 ? (name.startsWith(part) ? 0 : -1) : name.indexOf(part, position);
    if (found < 0) return false;
    position = found + part.length;
  }
  return name.length - last.length >= position && name.endsWith(last);
}
