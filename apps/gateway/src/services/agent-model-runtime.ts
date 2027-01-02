import {
  AgentModelSchema,
  ConflictError,
  isGoatError,
  type AgentModel,
  type ChatSessionPrefsPatch,
  type ChatSessionPrefsRecord,
  type ChatThinkingLevel,
} from "@goatcitadel/contracts";
import { isLocalChatProviderUrl } from "./chat-provider-fallback-authority.js";
import { resolveChatReasoningEffort } from "./chat-reasoning-controls.js";
import { describeMissingProviderAuth } from "./chat-route-resolution.js";
import type { LlmService } from "./llm-service.js";

type ModelReader = Pick<LlmService, "getRuntimeConfig"> &
  Partial<
    Pick<
      LlmService,
      | "ensureKnownKeychainPresence"
      | "ensureProviderReadiness"
      | "getCachedModelAvailability"
      | "getDispatchReasoningEfforts"
      | "withPublicCodexStatusSnapshot"
    >
  >;

type ModelChoice = Pick<ChatSessionPrefsRecord, "providerId" | "model">;
export type ChatModelDefaults = Pick<ChatSessionPrefsRecord, "providerId" | "model" | "thinkingLevel">;

const LEVELS: readonly ChatThinkingLevel[] = ["off", "minimal", "standard", "extended", "deep", "max", "ultra"];

/**
 * The same reader, with what each provider can do now. A plain read doesn't see a key in the key store of a provider
 * that isn't the active one, nor a sign-in nothing has checked yet. The check before sending reads them this way too.
 */
export async function withCheckedProviders(
  llm: ModelReader,
  models: ReadonlyArray<AgentModel | undefined>,
): Promise<ModelReader> {
  const providerIds = new Set(
    models.flatMap((agent) => [agent?.providerId, ...(agent?.fallbacks ?? []).map((backup) => backup.providerId)]),
  );
  providerIds.delete(undefined);
  if (providerIds.size === 0) return llm;
  await llm.ensureKnownKeychainPresence?.();
  for (const providerId of providerIds) await llm.ensureProviderReadiness?.(providerId);
  const read = () =>
    llm.getRuntimeConfig({
      includeKeychainForActiveProvider: true,
      includeKnownKeychainPresence: true,
      useCache: true,
    });
  const runtime = llm.withPublicCodexStatusSnapshot ? await llm.withPublicCodexStatusSnapshot(read) : read();
  return {
    getRuntimeConfig: (() => runtime) as LlmService["getRuntimeConfig"],
    getCachedModelAvailability: (...args) => llm.getCachedModelAvailability?.(...args) ?? "unverified",
    getDispatchReasoningEfforts: (...args) => llm.getDispatchReasoningEfforts?.(...args),
  };
}

/** What a new chat starts with. */
export function readChatModelDefaults(llm: ModelReader): ChatModelDefaults {
  const runtime = llm.getRuntimeConfig({ view: "model_defaults" });
  return {
    providerId: runtime.activeProviderId || undefined,
    model: runtime.activeModel || undefined,
    thinkingLevel: runtime.defaultThinkingLevel ?? "standard",
  };
}

/** Whether any of these runs on this computer. One without a provider of its own uses Chat's usual one. */
export function usesLocalProvider(llm: ModelReader, providerIds: ReadonlyArray<string | undefined>): boolean {
  const usual = readChatModelDefaults(llm).providerId;
  const { providers } = llm.getRuntimeConfig({ view: "tool_catalog" });
  return providerIds.some((id) =>
    isLocalChatProviderUrl(providers.find(({ providerId }) => providerId === (id ?? usual))?.baseUrl),
  );
}

/** The level itself when the model has it, or else the next lower one, or its lowest. Dispatch refuses any other. */
export function fitThinkingLevel(llm: ModelReader, choice: ModelChoice, level: ChatThinkingLevel): ChatThinkingLevel {
  const { providerId, model } = choice.providerId && choice.model ? choice : withUsualModel(llm, choice);
  const supported = providerId && model && llm.getDispatchReasoningEfforts?.(providerId, model);
  if (!supported) return level;
  const has = (candidate: ChatThinkingLevel) => supported.includes(resolveChatReasoningEffort(candidate));
  const atMost = LEVELS.slice(0, LEVELS.indexOf(level) + 1).reverse();
  return atMost.find(has) ?? LEVELS.find(has) ?? "off";
}

/**
 * The change to save when a chat starts or stops using an agent. The agent's model becomes the chat's own setting, so
 * the screen, the check before sending and the answer all use it, and the next choice in the chat replaces it.
 */
export function withAgentModel(input: {
  patch: ChatSessionPrefsPatch;
  chat: ChatSessionPrefsRecord | undefined;
  /** The agent the chat used until now, when it still exists. */
  previous?: AgentModel;
  next?: AgentModel;
  llm: ModelReader;
}): ChatSessionPrefsPatch {
  const { patch, chat, next, llm } = input;
  const previous = AgentModelSchema.safeParse(input.previous).data;
  const defaults = readChatModelDefaults(llm);
  const namesModel = patch.providerId !== undefined || patch.model !== undefined;
  const keepsPrevious = previous?.model && previous.providerId === chat?.providerId && previous.model === chat?.model;
  const choice = namesModel
    ? {}
    : next?.model
      ? { providerId: next.providerId, model: next.model }
      : keepsPrevious
        ? // Blank clears the setting. Leaving it out would keep the agent's.
          { providerId: defaults.providerId ?? "", model: defaults.model ?? "" }
        : {};
  if ("model" in choice && next?.model) assertProviderReady(llm, next);

  const namesFallback = patch.providerFallback !== undefined || patch.providerFallbacks !== undefined;
  const hasPreviousFallbacks =
    previous?.fallbacks && JSON.stringify(previous.fallbacks) === JSON.stringify(chat?.providerFallbacks);
  const fallbacks =
    namesFallback || namesModel
      ? {}
      : next?.fallbacks
        ? { providerFallbacks: next.fallbacks }
        : hasPreviousFallbacks
          ? { providerFallbacks: [] }
          : {};

  const saved = chat?.thinkingLevel ?? defaults.thinkingLevel;
  const wanted =
    next?.thinkingLevel ??
    // The chat may have a lower level than the agent asked for, when its model has no such level.
    (previous?.thinkingLevel && chat && fitThinkingLevel(llm, chat, previous.thinkingLevel) === saved
      ? defaults.thinkingLevel
      : saved);
  const named = { providerId: patch.providerId ?? chat?.providerId, model: patch.model ?? chat?.model };
  const target = { ...named, ...choice };
  const changes = namesModel || "model" in choice || wanted !== saved;
  const level = patch.thinkingLevel ?? (changes ? fitThinkingLevel(llm, target, wanted) : wanted);
  return { ...patch, ...choice, ...fallbacks, ...(level === saved ? {} : { thinkingLevel: level }) };
}

export interface WorkerRoute extends ModelChoice {
  /** Set when the agent's own model is used. */
  own?: true;
}

/**
 * The model one worker is planned with. Mission Control names the chat's model with every request, so only a different
 * one counts as the operator's choice for this work.
 */
export function planWorkerRoute(input: {
  llm: ModelReader;
  roleId: string;
  agent: AgentModel | undefined;
  run: ModelChoice;
  chat: ModelChoice;
}): WorkerRoute {
  const { llm, agent, run, chat } = input;
  const chosenForThisWork = () => routeKey(llm, run) !== routeKey(llm, chat);
  if (!agent?.model || chosenForThisWork()) return { providerId: run.providerId, model: run.model };
  if (!agent.allowLocalToCloud && isLocal(llm, run.providerId) && !isLocal(llm, agent.providerId)) {
    return { providerId: run.providerId, model: run.model };
  }
  assertProviderReady(llm, agent, `The ${input.roleId} agent's`);
  return { providerId: agent.providerId, model: agent.model, own: true };
}

/** What a choice runs on. One that names no model runs on the default. */
function withUsualModel(llm: ModelReader, choice: ModelChoice): ModelChoice {
  const { activeProviderId, activeModel, providers } = llm.getRuntimeConfig();
  const providerId = choice.providerId || activeProviderId;
  const usual = providers.find((provider) => provider.providerId === providerId)?.defaultModel;
  return { providerId, model: choice.model || (providerId === activeProviderId && activeModel) || usual };
}

/** The same for two choices that run on the same model. A run may name the default when its chat doesn't. */
function routeKey(llm: ModelReader, choice: ModelChoice): string {
  const { providerId, model } = withUsualModel(llm, choice);
  // Google lists a model as "models/x", which is the same one.
  return JSON.stringify([providerId, model?.replace(/^models\//u, "")]);
}

/** What a saved model can't do now, in words for the agent's preview. */
export function describeAgentModelProblems(llm: ModelReader, agent: AgentModel): string[] {
  const problems: string[] = [];
  for (const target of [agent, ...(agent.fallbacks ?? [])]) {
    if (!target.providerId || !target.model) continue;
    const name = `${target === agent ? "The model" : "The backup model"} ${JSON.stringify(target.model)}`;
    const problem = providerProblem(llm, target.providerId);
    const availability = llm.getCachedModelAvailability?.(target.providerId, target.model);
    if (problem) problems.push(`${name} can't run. ${problem}`);
    else if (availability === "unavailable" || availability === "stale_unavailable") {
      problems.push(`${name} isn't in its provider's model list.`);
    }
  }
  if (agent.model && agent.thinkingLevel) {
    const level = fitThinkingLevel(llm, agent, agent.thinkingLevel);
    if (level !== agent.thinkingLevel) {
      problems.push(`${JSON.stringify(agent.model)} has no ${agent.thinkingLevel} thinking. It uses ${level}.`);
    }
  }
  return problems;
}

/** What a failed model call says to do, if it does. A refusal by a Ward arrives wrapped. */
export function readModelRefusal(error: unknown): Error | undefined {
  const refusal = error instanceof Error && isGoatError(error.cause) ? error.cause : error;
  return isGoatError(refusal) ? refusal : undefined;
}

function assertProviderReady(llm: ModelReader, agent: AgentModel, whose = "This agent's"): void {
  const problem = agent.providerId && providerProblem(llm, agent.providerId);
  if (problem) throw new ConflictError({ message: `${whose} model can't run. ${problem}` });
}

function providerProblem(llm: ModelReader, providerId: string): string | undefined {
  const provider = findProvider(llm, providerId);
  if (!provider) return `The provider ${JSON.stringify(providerId)} isn't set up.`;
  if (!provider.hasApiKey && !isLocalChatProviderUrl(provider.baseUrl)) {
    return describeMissingProviderAuth(provider);
  }
  return undefined;
}

/** Without a provider the global one runs. One that can't be found is not taken to be on this computer. */
function isLocal(llm: ModelReader, providerId: string | undefined): boolean {
  const provider = findProvider(llm, providerId ?? llm.getRuntimeConfig().activeProviderId);
  return provider !== undefined && isLocalChatProviderUrl(provider.baseUrl);
}

function findProvider(llm: ModelReader, providerId: string | undefined) {
  return llm.getRuntimeConfig().providers.find((provider) => provider.providerId === providerId);
}

/** In the words of the question before a plan, which are kept to check the plan against. */
export function listOwnModels(routes: Iterable<readonly [roleId: string, route: WorkerRoute]>): string[] {
  return [...routes].flatMap(([roleId, route]) => (route.own ? [`${roleId} on ${route.model}`] : []));
}

/** The workers of a plan that would use their agent's own model. Running the plan says what is wrong with one that can't. */
export async function describeWorkerModels(
  reader: ModelReader,
  readChat: (sessionId: string) => Promise<ModelChoice>,
  run: ModelChoice & { sessionId: string },
  agents: ReadonlyMap<string, { model?: AgentModel }>,
): Promise<string[]> {
  if (![...agents.values()].some(({ model }) => model?.model)) return [];
  const chat = await readChat(run.sessionId);
  const llm = await withCheckedProviders(
    reader,
    [...agents.values()].map(({ model }) => model),
  );
  return [...agents].flatMap(([roleId, { model: agent }]) => {
    try {
      const route = planWorkerRoute({ llm, roleId, agent, run, chat });
      return listOwnModels([[roleId, route]]);
    } catch {
      return [];
    }
  });
}
