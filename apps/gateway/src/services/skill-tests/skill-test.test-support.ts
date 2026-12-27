import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, vi } from "vitest";
import {
  ValidationError,
  type CapabilityCatalogEntry,
  type ChatCompletionRequest,
  type CitadelWard,
  type ModelUsageAttributionContext,
  type ModelUsageEventRecord,
  type SkillLifecycleRecord,
  type SkillListItem,
} from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import { createModelChatWardDispatchGuard } from "../chat-route-local-ward.js";
import { resolveChatRuntimeSkillSelection } from "../chat-skill-selection-runtime.js";
import { LlmDispatchGuardRejectedError } from "../llm-dispatch-guard.js";
import { captureSkillContentIntegritySync } from "../skill-content-integrity.js";
import { SkillTestModel } from "./skill-test-model.js";
import { SkillTestService } from "./skill-test-service.js";

type Settings = Pick<AsyncStorage["systemSettings"], "get" | "compareAndSet">;

/** Settings rows that behave like the stored ones: every value goes through JSON, and a write on an old row is lost. */
export function memorySettings(): Settings & { rows: Map<string, { json: string; updatedAt: string }> } {
  const rows = new Map<string, { json: string; updatedAt: string }>();
  let writes = 0;
  const read = (key: string) => {
    const row = rows.get(key);
    return row ? { key, value: JSON.parse(row.json), updatedAt: row.updatedAt } : undefined;
  };
  return {
    rows,
    get: async (key) => read(key),
    compareAndSet: async (key, expected, value) => {
      const row = rows.get(key);
      const unchanged = expected
        ? row?.updatedAt === expected.updatedAt && row.json === JSON.stringify(expected.value)
        : !row;
      if (!unchanged) return undefined;
      writes += 1;
      rows.set(key, { json: JSON.stringify(value), updatedAt: `write-${writes}` });
      return read(key);
    },
  };
}

interface FixtureSkill {
  item: SkillListItem;
  entry: CapabilityCatalogEntry;
  /** The only workspace that has this skill. */
  onlyIn?: string;
}

/** Skills with real files, chosen and checked by the code Chat uses. */
export async function createSkillShelf() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skill-tests-"));
  const shelf = new Map<string, FixtureSkill>();
  const state = {
    skillsInChat: true,
    /** Skill ids this workspace leaves out. */
    leftOut: new Set<string>(),
    documents: {} as Record<string, string>,
  };
  const all = () => [...shelf.values()];
  const inWorkspace = () => all().filter(({ item }) => !state.leftOut.has(item.skillId));
  const catalog = () => inWorkspace().map(({ entry }) => entry);
  const callable = () => catalog().filter((entry) => entry.callable);

  /** The list goes on naming the approved files, and says that these are others. */
  const noticeChange = (skillId: string) => {
    const skill = shelf.get(skillId)!;
    const { lifecycle } = skill.item;
    const { provenance } = lifecycle!;
    const contentIntegrity = { ...provenance!.contentIntegrity!, verified: false };
    const noticed = { ...lifecycle!, provenance: { ...provenance!, contentIntegrity } };
    shelf.set(skillId, { ...skill, item: { ...skill.item, lifecycle: noticed } });
  };

  /** Writes a skill's files and approves them. Without approval the files on disk are no longer the approved ones. */
  const write = async (
    name: string,
    instructions: string,
    {
      description = `Helps with ${name}`,
      requires = [],
      approve = true,
      dir,
      onlyIn,
    }: { description?: string; requires?: string[]; approve?: boolean; dir?: string; onlyIn?: string } = {},
  ) => {
    const folder = dir ?? path.join(root, name);
    if (!dir) {
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(path.join(folder, "SKILL.md"), instructions);
    }
    const skillId = `bundled:${name}`;
    if (!approve) return noticeChange(skillId);
    const manifest = captureSkillContentIntegritySync(folder);
    const lifecycle: SkillLifecycleRecord = {
      skillId,
      category: "built_in",
      lifecycleState: "trusted",
      trustLabel: "bundled_trusted",
      provenance: {
        source: "bundled",
        contentIntegrity: {
          manifestVersion: manifest.manifestVersion,
          treeSha256: manifest.treeSha256,
          fileCount: manifest.fileCount,
          totalBytes: manifest.totalBytes,
          verified: true,
        },
      },
      createdAt: "2026-12-26",
      updatedAt: "2026-12-26",
    };
    const item: SkillListItem = {
      skillId,
      name,
      description,
      source: "bundled",
      dir: folder,
      declaredTools: [],
      requires,
      keywords: [name],
      instructionBody: instructions,
      mtime: "2026-12-26",
      revision: 1,
      state: "enabled",
      callable: true,
      lifecycle,
    };
    shelf.set(skillId, {
      onlyIn,
      item,
      entry: {
        capabilityId: `skill:${skillId}`,
        skillId,
        title: name,
        summary: description,
        kind: "skill",
        category: "built_in",
        callable: true,
      },
    });
  };

  /** The list has the skill, but no longer says which files it has. */
  const loseFiles = (name: string) => {
    const skill = shelf.get(`bundled:${name}`)!;
    const lifecycle = { ...skill.item.lifecycle!, provenance: { source: "bundled" as const } };
    shelf.set(skill.item.skillId, { ...skill, item: { ...skill.item, lifecycle } });
  };

  const setCallable = (name: string, usable: boolean, skillState: SkillListItem["state"]) => {
    const skill = shelf.get(`bundled:${name}`)!;
    shelf.set(skill.item.skillId, {
      ...skill,
      item: { ...skill.item, state: skillState, callable: usable },
      entry: { ...skill.entry, callable: usable },
    });
  };

  const turnSkills = {
    listSkills: async () => inWorkspace().map(({ item }) => item),
    listCatalog: async (scope: string) => (scope === "callable" ? callable() : catalog()),
  };
  return {
    state,
    write,
    loseFiles,
    switchOff: (name: string) => setCallable(name, false, "disabled"),
    switchOn: (name: string) => setCallable(name, true, "enabled"),
    pause: (name: string) => setCallable(name, true, "sleep"),
    withdraw: (name: string) => setCallable(name, false, "enabled"),
    uninstall: (name: string) => shelf.delete(`bundled:${name}`),
    remove: () => fs.rm(root, { recursive: true, force: true }),
    skills: {
      listSkills: async (workspaceId: string) =>
        all()
          .filter(({ onlyIn }) => !onlyIn || onlyIn === workspaceId)
          .map(({ item }) => item),
      isFeatureEnabled: async () => state.skillsInChat,
      selectNamedSkill: (skillId: string, workspaceId: string) =>
        resolveChatRuntimeSkillSelection(
          {
            getSkillActivationPolicy: async () => ({ selectionMode: "ranked", guardedAutoThreshold: 0.72 }) as never,
            turnSkills: turnSkills as never,
            skillStateService: {
              readSkillStates: async () =>
                new Map(all().map(({ item }) => [item.skillId, { state: item.state, revision: 1 }])),
              recordSkillUsage: async () => {
                throw new Error("a test must not count as a use of the skill");
              },
            } as never,
            storage: {} as never,
          },
          { text: "", explicitSkills: [skillId] },
          false,
          workspaceId,
        ),
      listCallable: async () => callable(),
      listLifecycle: async () => all().map(({ item }) => item.lifecycle!),
      listLoadedSkills: turnSkills.listSkills,
      contextDocs: () => (docType: string) => {
        const content = state.documents[docType];
        return content === undefined ? { exists: false, content: "" } : { exists: true, content };
      },
    },
  };
}

export interface AskedModel {
  providerId?: string;
  model?: string;
  system: string;
  request: string;
  raw: ChatCompletionRequest;
  attribution: ModelUsageAttributionContext;
}

type AnswerPiece = Record<string, unknown>;

/** What the scripted model answers: its text, or the pieces it comes in. Throwing is a failed call. */
export type ScriptedAnswer = (
  asked: AskedModel,
) => string | Iterable<AnswerPiece> | AsyncIterable<AnswerPiece> | Promise<string>;

/** One piece of an answer. The last one says why the model stopped. */
export function piece(content: string, finish_reason: string | null = null): AnswerPiece {
  return { choices: [{ index: 0, delta: { content }, finish_reason }] };
}

/** Model providers without a network: a cloud one that is in use, a second one, and one on this computer. */
export function createModelDesk() {
  const provider = (providerId: string, label: string, baseUrl: string, defaultModel: string, hasApiKey = true) => ({
    providerId,
    label,
    baseUrl,
    defaultModel,
    hasApiKey,
    models: [defaultModel],
  });
  const state = {
    providers: [
      provider("cloud", "Cloud Models", "https://models.example/v1", "cloud-large"),
      provider("other", "Other Models", "https://other.example/v1", "other-medium"),
      provider("ollama", "Ollama", "http://127.0.0.1:11434/v1", "llama3.2", false),
    ],
    wards: [] as CitadelWard[],
    spendingStop: undefined as string | undefined,
    contextWindow: 200_000 as number | undefined,
    outputLimit: 64_000 as number | undefined,
    efforts: ["none", "low", "medium", "high"] as string[] | undefined,
    costUsd: 0.002 as number | undefined,
    answer: (() => "ok") as ScriptedAnswer,
  };
  const asked: AskedModel[] = [];
  const inFlight = { now: 0, most: 0 };
  const usage = new Map<string, Partial<ModelUsageEventRecord>>();
  const repositories = {
    workspaces: { find: async () => ({ citadelId: "citadel-1" }) },
    citadels: { listWards: async () => state.wards },
    modelUsageEvents: { findByEventId: async (eventId: string) => usage.get(eventId) },
  };
  // The real storage is a proxy too: its members can be read by name, but a copy of it holds none of them.
  const storage = new Proxy({}, { get: (_none, member) => Reflect.get(repositories, member) });
  const guard = createModelChatWardDispatchGuard({ storage: storage as never });
  const llm = {
    getRuntimeConfig: () => ({
      activeProviderId: state.providers[0]?.providerId,
      activeModel: state.providers[0]?.defaultModel,
      providers: state.providers,
    }),
    withPublicCodexStatusSnapshot: async (read: () => unknown) => await read(),
    getModelContextWindow: () => state.contextWindow,
    getModelOutputTokenLimit: () => state.outputLimit,
    getDispatchReasoningEfforts: () => state.efforts,
    admitsDispatchWard: async (attribution: ModelUsageAttributionContext, providerId: string) => {
      const target = state.providers.find((entry) => entry.providerId === providerId);
      try {
        await guard({ attribution, route: { providerId } as never, providerBaseUrl: target?.baseUrl });
        return true;
      } catch (error) {
        if (error instanceof LlmDispatchGuardRejectedError) return false;
        throw error;
      }
    },
    async *chatCompletionsStream(raw: ChatCompletionRequest, attribution: ModelUsageAttributionContext) {
      const text = (role: string) =>
        raw.messages
          .filter((message) => message.role === role)
          .map(({ content }) => String(content))
          .join("\n");
      const question = {
        providerId: raw.providerId,
        model: raw.model,
        system: text("system"),
        request: text("user"),
        raw,
        attribution,
      };
      asked.push(question);
      const eventId = `usage-${asked.length}`;
      inFlight.now += 1;
      inFlight.most = Math.max(inFlight.most, inFlight.now);
      try {
        const answer = await untilAborted(
          Promise.resolve().then(() => state.answer(question)),
          raw.signal,
        );
        const pieces = typeof answer === "string" ? [piece(answer), piece("", "stop")] : answer;
        for await (const next of pieces) yield { ...next, model_usage_event_ids: [eventId] };
        usage.set(eventId, { eventId, ...(state.costUsd === undefined ? {} : { costUsd: state.costUsd }) });
      } finally {
        inFlight.now -= 1;
      }
    },
  };
  return {
    state,
    asked,
    inFlight,
    usage,
    /** What the real model service asks before each request. */
    guard,
    /** Chat's rules and limits on these providers. A test can put its own model service in place. */
    createModel: (service: object = llm) =>
      new SkillTestModel(service as never, storage as never, async () => state.spendingStop),
    llm,
  };
}

async function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return await work;
  signal.throwIfAborted();
  let stop!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    stop = () => reject(signal.reason as Error);
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

export const target = { workspaceId: "workspace", skillId: "bundled:reports" };

/** The whole feature on real skills, with one skill to test and a scripted model. */
export async function createSkillTestBench() {
  const shelf = await createSkillShelf();
  await shelf.write("reports", "# Reports\n\nList breaking changes and upgrade steps.\n");
  const models = createModelDesk();
  const settings = memorySettings();
  /** What a restarted GoatCitadel would have: the same storage and nothing else. */
  const start = () => new SkillTestService({ settings, skills: shelf.skills, model: models.createModel() });
  const service = start();
  const services = [service];
  return {
    shelf,
    models,
    settings,
    service,
    restart: () => {
      const next = start();
      services.push(next);
      return next;
    },
    /** Saves these tests as the whole list, and gives back their ids in the same order. */
    save: async (...tests: [request: string, ...mustMention: string[]][]) => {
      const { version } = await service.read(target);
      const saved = await service.save({
        ...target,
        expectedVersion: version,
        tests: tests.map(([request, ...mustMention]) => ({ request, mustMention })),
      });
      return saved.tests.map(({ testId }) => testId);
    },
    /** The tests once their run is over. */
    ended: async (of = target, by = service) =>
      await vi.waitFor(async () => {
        const read = await by.read(of);
        expect(read.run?.status).not.toBe("running");
        return read;
      }),
    dispose: async () => {
      await Promise.all(services.map((entry) => entry.close()));
      await shelf.remove();
    },
  };
}

/** What the person reads when something is refused. */
export async function refusalOf(work: Promise<unknown>): Promise<string> {
  const error = await work.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(ValidationError);
  return (error as Error).message;
}

/** A Citadel rule about the model providers Chat may use. */
export function ward(actionPattern: string, effect: CitadelWard["effect"]): CitadelWard {
  return { name: actionPattern, actionPattern, effect };
}

/** A promise that a test settles itself. */
export function held<T = void>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
