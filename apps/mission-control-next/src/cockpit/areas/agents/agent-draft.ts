import {
  AgentAccessSchema,
  AgentAppearanceSchema,
  AgentModelSchema,
  AgentRunLimitsSchema,
  AgentSpecialistSchema,
  BUILTIN_AGENT_PROFILES,
  canonicalJsonString,
  type AgentAccess,
  type AgentConfig,
  type AgentIcon,
  type AgentModel,
  type AgentProfileCreateInput,
  type AgentProfileRecord,
  type AgentProfileUpdateInput,
  type AgentSpecialist,
  type AgentTint,
  type ToolGroupId,
} from "@goatcitadel/contracts";

export const AGENT_SECTIONS = [
  { id: "identity", label: "Identity" },
  { id: "instructions", label: "Instructions" },
  { id: "model", label: "Model" },
  { id: "tools", label: "Skills and tools" },
  { id: "memory", label: "Memory" },
  { id: "limits", label: "Limits" },
] as const;
export type AgentSectionId = (typeof AGENT_SECTIONS)[number]["id"];

/** What the editor holds. Lists people type stay text, so a half-typed entry is never dropped under the cursor. */
export interface AgentDraft {
  roleId: string;
  name: string;
  title: string;
  summary: string;
  specialties: string;
  aliases: string;
  defaultTools: string;
  icon: AgentIcon | "";
  tint: AgentTint | "";
  specialist: AgentSpecialist;
  model: AgentModel;
  toolMode: "inherit" | "only";
  toolGroups: ToolGroupId[];
  toolNames: string;
  toolDeny: string;
  toolAsk: string;
  skillMode: "inherit" | "only";
  skillIds: string[];
  skillAlways: string[];
  memory: "" | NonNullable<AgentAccess["memory"]>;
  costUsd: string;
  minutes: string;
  toolCalls: string;
  /** Started from a file. Only the first version's history shows it. */
  imported?: true;
}

/** The settings of an agent as one version keeps them, which is also what the review compares. */
export type AgentSettings = Omit<AgentConfig, "schemaVersion" | "presetDefaults">;

const BLANK_SPECIALIST: AgentSpecialist = {
  whenToUse: "",
  approach: "",
  verification: "",
  boundaries: "",
  handoff: "",
};

export const EMPTY_DRAFT: AgentDraft = {
  roleId: "",
  name: "",
  title: "",
  summary: "",
  specialties: "",
  aliases: "",
  defaultTools: "",
  icon: "",
  tint: "",
  specialist: BLANK_SPECIALIST,
  model: {},
  toolMode: "inherit",
  toolGroups: [],
  toolNames: "",
  toolDeny: "",
  toolAsk: "",
  skillMode: "inherit",
  skillIds: [],
  skillAlways: [],
  memory: "",
  costUsd: "",
  minutes: "",
  toolCalls: "",
};

const splitOn = (pattern: RegExp) => (value: string) => [
  ...new Set(
    value
      .split(pattern)
      .map((item) => item.trim())
      .filter(Boolean),
  ),
];
const words = splitOn(/,/u);
export const lines = splitOn(/\r?\n/u);

/** The instructions a built-in role ships with. */
export function builtinInstructions(agent: Pick<AgentProfileRecord, "agentId" | "roleId" | "isBuiltin"> | undefined) {
  return agent?.isBuiltin
    ? BUILTIN_AGENT_PROFILES.find((seed) => seed.agentId === agent.agentId && seed.roleId === agent.roleId)?.specialist
    : undefined;
}

type SavedSection = "access" | "model" | "limits" | "appearance";
const SAVED_SECTIONS: Readonly<Record<SavedSection, { safeParse: (value: unknown) => { success: boolean } }>> = {
  access: AgentAccessSchema,
  model: AgentModelSchema,
  limits: AgentRunLimitsSchema,
  appearance: AgentAppearanceSchema,
};

/** Saved sections this release can't read, because they are damaged or come from a newer one. The Gateway won't use them. */
export const unreadableSections = (agent: AgentProfileRecord): readonly SavedSection[] =>
  (Object.keys(SAVED_SECTIONS) as SavedSection[]).filter(
    (key) => agent[key] !== undefined && !SAVED_SECTIONS[key].safeParse(agent[key]).success,
  );

/** The agent without the sections that can't be read. Callers say so with `unreadableSections`. */
function readable(agent: AgentProfileRecord): AgentProfileRecord {
  const broken: readonly string[] = unreadableSections(agent);
  return broken.length
    ? (Object.fromEntries(
        Object.entries(agent).filter(([key]) => !broken.includes(key)),
      ) as unknown as AgentProfileRecord)
    : agent;
}

/** The saved settings, with what can't be read marked, so that saving is known to replace it. */
export function settingsFromAgent(agent: AgentProfileRecord, defaults?: AgentSpecialist): AgentSettings {
  return {
    ...settingsFromDraft(draftFromAgent(agent), defaults),
    ...(Object.fromEntries(unreadableSections(agent).map((key) => [key, UNREADABLE])) as Partial<AgentSettings>),
  };
}
export const UNREADABLE = "unreadable";

export function draftFromAgent(saved: AgentProfileRecord): AgentDraft {
  const agent = readable(saved);
  const { tools, skills, memory } = agent.access ?? {};
  const amount = (value: number | undefined) => (value === undefined ? "" : String(value));
  return {
    roleId: agent.roleId,
    name: agent.name,
    title: agent.title,
    summary: agent.summary,
    specialties: agent.specialties.join(", "),
    aliases: agent.aliases.join(", "),
    defaultTools: agent.defaultTools.join(", "),
    icon: agent.appearance?.icon ?? "",
    tint: agent.appearance?.tint ?? "",
    specialist: agent.specialist ?? BLANK_SPECIALIST,
    model: agent.model ?? {},
    toolMode: tools?.mode ?? "inherit",
    toolGroups: tools?.groups ?? [],
    toolNames: tools?.names.join("\n") ?? "",
    toolDeny: tools?.deny.join("\n") ?? "",
    toolAsk: tools?.alwaysAsk.join("\n") ?? "",
    skillMode: skills?.mode ?? "inherit",
    skillIds: skills?.ids ?? [],
    skillAlways: skills?.always ?? [],
    memory: memory ?? "",
    costUsd: amount(agent.limits?.costUsd),
    minutes: amount(agent.limits?.minutes),
    toolCalls: amount(agent.limits?.toolCalls),
  };
}

/** A new agent that starts from a built-in role's way of working. It copies no model, tools, skills or limits. */
export function draftFromRole(roleId: string): AgentDraft {
  const seed = BUILTIN_AGENT_PROFILES.find((entry) => entry.roleId === roleId);
  return seed
    ? {
        ...EMPTY_DRAFT,
        title: seed.title,
        summary: seed.summary,
        specialties: seed.specialties.join(", "),
        specialist: seed.specialist,
      }
    : EMPTY_DRAFT;
}

/** The permanent ID the Gateway would make from this name. */
export const suggestedRoleId = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "-")
    .slice(0, 80)
    .replace(/^-+|-+$/gu, "");

const compact = <T extends object>(value: T): T =>
  Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined && !(Array.isArray(entry) && entry.length === 0)),
  ) as T;
const orUndefined = <T extends object>(value: T): T | undefined => (Object.keys(value).length ? value : undefined);

function draftAccess(draft: AgentDraft): AgentAccess | undefined {
  const only = draft.toolMode === "only";
  const tools = {
    mode: draft.toolMode,
    groups: only ? [...draft.toolGroups].sort() : [],
    names: only ? lines(draft.toolNames) : [],
    deny: lines(draft.toolDeny),
    alwaysAsk: lines(draft.toolAsk),
  } as NonNullable<AgentAccess["tools"]>;
  const ids = draft.skillMode === "only" ? draft.skillIds : [];
  const always = draft.skillMode === "only" ? draft.skillAlways.filter((id) => ids.includes(id)) : draft.skillAlways;
  return orUndefined(
    compact({
      tools: only || tools.deny.length || tools.alwaysAsk.length ? tools : undefined,
      skills: draft.skillMode === "only" || always.length ? { mode: draft.skillMode, ids, always } : undefined,
      memory: draft.memory || undefined,
    }),
  );
}

/** A limit someone typed: undefined when blank, NaN when it isn't a positive amount. */
function amount(text: string, whole = false): number | undefined {
  const value = text.trim().replace(/^\$\s*/u, "");
  if (!value) return undefined;
  const number = Number(value);
  return number > 0 && Number.isFinite(number) && (!whole || Number.isInteger(number)) ? number : Number.NaN;
}

const hasInstructions = (specialist: AgentSpecialist) => Object.values(specialist).some((text) => text.trim());

/** The draft as saved settings. `null` and a missing section mean "not set", as in a saved version. */
export function settingsFromDraft(draft: AgentDraft, defaults?: AgentSpecialist): AgentSettings {
  const trimmed = Object.fromEntries(
    Object.entries(draft.specialist).map(([key, text]) => [key, text.trim()]),
  ) as AgentSpecialist;
  const specialist =
    hasInstructions(trimmed) && !(defaults && canonicalJsonString(trimmed) === canonicalJsonString(defaults))
      ? trimmed
      : null;
  return compactSettings({
    name: draft.name.trim(),
    title: draft.title.trim(),
    summary: draft.summary.trim(),
    specialties: words(draft.specialties),
    aliases: words(draft.aliases),
    defaultTools: words(draft.defaultTools),
    specialist,
    access: draftAccess(draft),
    model: orUndefined(compact(draft.model)),
    limits: orUndefined(
      compact({
        costUsd: amount(draft.costUsd),
        minutes: amount(draft.minutes),
        toolCalls: amount(draft.toolCalls, true),
      }),
    ),
    appearance: orUndefined(compact({ icon: draft.icon || undefined, tint: draft.tint || undefined })),
  });
}

/** Drops unset sections only, so an emptied list still reads as empty. */
const compactSettings = (settings: AgentSettings): AgentSettings =>
  Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined)) as AgentSettings;

const SECTION_OF: Readonly<Record<keyof AgentSettings, AgentSectionId | undefined>> = {
  name: "identity",
  title: "identity",
  summary: "identity",
  specialties: "identity",
  aliases: "identity",
  appearance: "identity",
  specialist: "instructions",
  model: "model",
  access: "tools",
  defaultTools: "tools",
  limits: "limits",
};

/** A limit that isn't a number yet still counts as a change, but canonical JSON refuses NaN. */
const comparable = (value: unknown): string =>
  canonicalJsonString(
    JSON.parse(JSON.stringify(value ?? null, (_key, entry: unknown) => (Number.isNaN(entry) ? "invalid" : entry))),
  );
const differs = (left: unknown, right: unknown) => comparable(left) !== comparable(right);

/** The sections whose saved result would change, for the marks in the editor's menu. */
export function changedSections(before: AgentSettings, after: AgentSettings): ReadonlySet<AgentSectionId> {
  const sections = new Set<AgentSectionId>();
  for (const key of Object.keys(SECTION_OF) as (keyof AgentSettings)[]) {
    if (!differs(before[key], after[key])) continue;
    if (key !== "access" || (before.access as unknown) === UNREADABLE) {
      sections.add(SECTION_OF[key]!);
      continue;
    }
    if (differs(before.access?.memory, after.access?.memory)) sections.add("memory");
    if (differs(before.access?.tools, after.access?.tools) || differs(before.access?.skills, after.access?.skills))
      sections.add("tools");
  }
  return sections;
}

const CLEARABLE = ["specialist", "access", "model", "limits", "appearance"] as const;

/** Only what changed: a section left out is kept by the Gateway, and `null` clears one. */
export function updateFromSettings(before: AgentSettings, after: AgentSettings): AgentProfileUpdateInput {
  return Object.fromEntries(
    (Object.keys(SECTION_OF) as (keyof AgentSettings)[])
      .filter((key) => differs(before[key], after[key]))
      .map((key) => [key, after[key] ?? ((CLEARABLE as readonly string[]).includes(key) ? null : undefined)]),
  );
}

export function createFromSettings(roleId: string, settings: AgentSettings): AgentProfileCreateInput {
  const { specialist, ...rest } = settings;
  return { roleId, ...rest, ...(specialist ? { specialist } : {}) };
}

export interface DraftProblem {
  section: AgentSectionId;
  /** The field the message belongs to, when one field is at fault. */
  field?: string;
  message: string;
}

/** What has to be fixed before the review opens, in the order of the editor's sections. The Gateway checks again. */
export function findDraftProblems(
  draft: AgentDraft,
  settings: AgentSettings,
  options: { isNew: boolean; defaults?: AgentSpecialist },
): DraftProblem[] {
  const problems: DraftProblem[] = [];
  const add = (section: AgentSectionId, message: string, field?: string) =>
    problems.push({ section, message, ...(field ? { field } : {}) });
  if (!settings.name) add("identity", "Give the agent a name.", "name");
  if (!settings.title) add("identity", "Add a title.", "title");
  if (!settings.summary) add("identity", "Add a short description.", "summary");
  if (options.isNew && settings.name && !suggestedRoleId(draft.roleId || draft.name))
    add("identity", "Add a permanent ID with letters or numbers.", "roleId");
  if (hasInstructions(draft.specialist)) {
    const parsed = AgentSpecialistSchema.safeParse(draft.specialist);
    for (const issue of parsed.error?.issues ?? []) {
      const field = String(issue.path[0]);
      const blank = !draft.specialist[field as keyof AgentSpecialist]?.trim();
      add("instructions", blank ? "Fill in all five fields, or clear them all." : issue.message, field);
    }
  } else if (options.defaults) {
    add("instructions", "Write the instructions, or go back to the built-in ones.", "whenToUse");
  }
  const check = (
    section: AgentSectionId,
    result: { error?: { issues: { message: string; path: PropertyKey[] }[] } },
  ) => {
    for (const issue of result.error?.issues ?? []) add(section, issue.message);
  };
  if (settings.model) check("model", AgentModelSchema.safeParse(settings.model));
  if (settings.access) check("tools", AgentAccessSchema.safeParse(settings.access));
  if (settings.limits) {
    const { costUsd, minutes, toolCalls } = settings.limits;
    if (Number.isNaN(costUsd)) add("limits", "Enter an amount above 0, such as 2.50.", "costUsd");
    if (Number.isNaN(minutes)) add("limits", "Enter a number of minutes above 0.", "minutes");
    if (Number.isNaN(toolCalls)) add("limits", "Enter a whole number above 0.", "toolCalls");
    if (!problems.some(({ section }) => section === "limits"))
      check("limits", AgentRunLimitsSchema.safeParse(settings.limits));
  }
  return problems;
}

/** Three-way merge of a list: the newest one, with what this draft added and without what it took out. */
function mergeList(draft: readonly string[], baseline: readonly string[], latest: readonly string[]): string[] {
  const added = draft.filter((entry) => !baseline.includes(entry) && !latest.includes(entry));
  return [...latest.filter((entry) => draft.includes(entry) || !baseline.includes(entry)), ...added];
}

const LINE_LISTS: readonly string[] = ["toolNames", "toolDeny", "toolAsk"];
const WORD_LISTS: readonly string[] = ["specialties", "aliases", "defaultTools"];

function mergeModel(draft: AgentModel, baseline: AgentModel, latest: AgentModel): AgentModel {
  const choice = ({ thinkingLevel: _level, ...rest }: AgentModel) => rest;
  const { thinkingLevel } = differs(draft.thinkingLevel, baseline.thinkingLevel) ? draft : latest;
  // Backups and the permission to leave this computer were given for one model, so they move only together with it.
  return compact({ ...choice(differs(choice(draft), choice(baseline)) ? draft : latest), thinkingLevel });
}

/** Carries only what this draft changed onto a newer saved version, so the other person's edits stay. */
export function rebaseDraft(draft: AgentDraft, baseline: AgentDraft, latest: AgentDraft): AgentDraft {
  const merge = (key: keyof AgentDraft): unknown => {
    const [mine, base, theirs] = [draft[key], baseline[key], latest[key]];
    if (!differs(mine, base)) return theirs;
    if (key === "model") return mergeModel(draft.model, baseline.model, latest.model);
    if (key === "specialist")
      return Object.fromEntries(
        (Object.keys(latest.specialist) as (keyof AgentSpecialist)[]).map((field) => [
          field,
          (draft.specialist[field] === baseline.specialist[field] ? latest : draft).specialist[field],
        ]),
      );
    if (Array.isArray(mine)) return mergeList(mine, base as string[], theirs as string[]);
    for (const [keys, split, join] of [
      [LINE_LISTS, lines, "\n"],
      [WORD_LISTS, words, ", "],
    ] as const)
      if (keys.includes(key) && differs(theirs, base))
        return mergeList(split(mine as string), split(base as string), split(theirs as string)).join(join);
    return mine;
  };
  return Object.fromEntries(
    (Object.keys(latest) as (keyof AgentDraft)[]).map((key) => [key, merge(key)]),
  ) as unknown as AgentDraft;
}
