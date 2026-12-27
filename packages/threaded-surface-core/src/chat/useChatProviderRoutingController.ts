import type {
  ChatSessionPrefsRecord,
  McpServerRecord,
  McpServerTemplateRecord,
  SkillListItem,
} from "@goatcitadel/contracts";
import { useEffect, useMemo, useState } from "react";
import type { ChatModelProviderOption } from "@goatcitadel/mission-control-shared/components/ChatModelPicker";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/client";
import { signInProblemLabel } from "@goatcitadel/mission-control-shared/content/provider-readiness";
import { buildModelCommandSuggestions, type CommandSuggestionItem } from "../chat-command-suggestions";
import { nameMatchScore } from "./composer-palette-ranking.js";
import { dedupeStrings } from "./chat-page-derivations";
import { isLikelyLocalProviderUrl, resolveProviderModelSelection } from "./chat-page-helpers";
import type { WorkTrustTone } from "./work-trust";
import type { CommandCatalogItem } from "./useChatSessionData";

type RoutingSelectionSource = "manual" | "session" | "global";
type RuntimeHealthState = "not_checked" | "reachable" | "unreachable" | "degraded";

function describeSelectionSource(input: {
  prefsProviderId?: string | null;
  prefsModel?: string | null;
  runtimeProviderId?: string | null;
  runtimeModel?: string | null;
  settingsProviderId?: string | null;
  settingsModel?: string | null;
}): RoutingSelectionSource {
  if (input.prefsProviderId || input.prefsModel) {
    return "session";
  }
  if (input.runtimeProviderId || input.runtimeModel || input.settingsProviderId || input.settingsModel) {
    return "global";
  }
  return "manual";
}

function formatSelectionSourceLabel(source: RoutingSelectionSource): string {
  switch (source) {
    case "session":
      return "Selection: session";
    case "global":
      return "Selection: global";
    default:
      return "Selection: manual";
  }
}

function formatRuntimeCheckedAt(value?: string): string | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return undefined;
  }
  return parsed.toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
}

function describeRuntimeStatus(provider: ChatModelProviderOption | undefined): {
  status: RuntimeHealthState;
  summary: string;
  tone: WorkTrustTone;
} {
  const checkedAtLabel = formatRuntimeCheckedAt(provider?.modelProbeCheckedAt);
  const postureLabel = provider?.isLocalRuntime ? "Local runtime" : "Remote provider";
  const appendCheckedAt = (summary: string) => (checkedAtLabel ? `${summary} (${checkedAtLabel})` : summary);
  if (!provider) {
    return {
      status: "not_checked",
      summary: "Runtime not checked",
      tone: "muted",
    };
  }
  if (provider.disabled) {
    return {
      status: "degraded",
      summary: signInProblemLabel(provider.signInProblem) ?? "Provider setup required",
      tone: "critical",
    };
  }
  if (provider.modelRefreshStatus === "stale") {
    return {
      status: "degraded",
      summary: appendCheckedAt("Model catalog stale; refresh in progress"),
      tone: "warning",
    };
  }
  switch (provider.modelProbeState) {
    case "ready":
      return {
        status: "reachable",
        summary: appendCheckedAt(`${postureLabel} ready`),
        tone: "success",
      };
    case "fallback":
      return {
        status: "degraded",
        summary: appendCheckedAt("Model list suggested, not account-verified"),
        tone: "warning",
      };
    case "empty":
      return {
        status: "degraded",
        summary: appendCheckedAt(provider.isLocalRuntime ? "Local runtime degraded" : "Remote provider missing models"),
        tone: "warning",
      };
    case "error":
      return {
        status: "unreachable",
        summary: appendCheckedAt(`${postureLabel} unreachable`),
        tone: "critical",
      };
    default:
      return {
        status: "not_checked",
        summary: "Runtime not checked",
        tone: "muted",
      };
  }
}

export function useChatProviderRoutingController(input: {
  runtimeLlmConfig: RuntimeSettingsResponse["llm"] | null;
  runtimeProviderCatalog: Array<{
    providerId: string;
    label: string;
    defaultModel?: string;
    hasApiKey?: boolean;
    authMode?: RuntimeSettingsResponse["llm"]["providers"][number]["authMode"];
    oauthStatus?: RuntimeSettingsResponse["llm"]["providers"][number]["oauthStatus"];
    baseUrl?: string;
    capabilities?: {
      voiceInput?: boolean;
      voiceOutput?: boolean;
      imageGenerate?: boolean;
      imageEdit?: boolean;
    };
    models: string[];
    modelRefreshStatus?: "fresh" | "stale" | "not_checked" | "error";
    modelProbeState?: "not_checked" | "ready" | "fallback" | "empty" | "error";
    modelProbeSource?: "live" | "template_fallback" | "error_fallback";
    modelProbeCheckedAt?: string;
  }>;
  getCachedModels: (providerId: string) => string[];
  loadModelsForProvider: (providerId: string) => Promise<string[]>;
  prefs: ChatSessionPrefsRecord | null;
  settings: RuntimeSettingsResponse | null;
  draft: string;
  commandCatalog: CommandCatalogItem[];
  installedSkills: SkillListItem[];
  mcpServers: McpServerRecord[];
  mcpTemplates: Array<McpServerTemplateRecord & { installed: boolean }>;
}) {
  const [commandIndex, setCommandIndex] = useState(0);
  const settingsLlm = input.settings?.llm;
  const { getCachedModels, loadModelsForProvider } = input;

  const providerOptions = useMemo<ChatModelProviderOption[]>(() => {
    const activeProviderId = input.runtimeLlmConfig?.activeProviderId ?? settingsLlm?.activeProviderId;
    const activeModel = input.runtimeLlmConfig?.activeModel ?? settingsLlm?.activeModel;
    return input.runtimeProviderCatalog.map((provider) => {
      const isLocalRuntime = isLikelyLocalProviderUrl(provider.baseUrl);
      const disabled = !provider.hasApiKey && !isLocalRuntime;
      const signInProblem = disabled ? provider.oauthStatus?.problem : undefined;
      const setupHint =
        provider.authMode === "codex-oauth"
          ? `${provider.label} is not connected yet. Connect ChatGPT in Settings > Models before using it.`
          : `${provider.label} is not configured yet. Add an API key before using it.`;
      const hasLiveOAuthCatalog =
        provider.providerId === "openai-codex" &&
        provider.modelProbeSource === "live" &&
        provider.modelRefreshStatus === "fresh";
      return {
        providerId: provider.providerId,
        label: provider.label,
        baseUrl: provider.baseUrl,
        defaultModel: hasLiveOAuthCatalog
          ? provider.models.includes(provider.defaultModel ?? "")
            ? provider.defaultModel
            : provider.models[0]
          : provider.defaultModel,
        isLocalRuntime,
        disabled,
        availabilityLabel: disabled
          ? `${provider.label} · ${signInProblemLabel(signInProblem) ?? "setup required"}`
          : undefined,
        availabilityHint: disabled ? (signInProblem?.message ?? setupHint) : undefined,
        signInProblem,
        capabilities: provider.capabilities,
        models: hasLiveOAuthCatalog
          ? provider.models
          : dedupeStrings([
              ...provider.models,
              provider.providerId === activeProviderId ? activeModel : undefined,
              input.prefs?.providerId === provider.providerId ? input.prefs.model : undefined,
            ]),
        modelProbeState: provider.modelProbeState,
        modelProbeSource: provider.modelProbeSource,
        modelProbeCheckedAt: provider.modelProbeCheckedAt,
        modelRefreshStatus: provider.modelRefreshStatus,
      };
    });
  }, [
    input.prefs?.model,
    input.prefs?.providerId,
    input.runtimeLlmConfig?.activeModel,
    input.runtimeLlmConfig?.activeProviderId,
    input.runtimeProviderCatalog,
    settingsLlm?.activeModel,
    settingsLlm?.activeProviderId,
  ]);

  const requestedProviderId =
    input.prefs?.providerId ?? input.runtimeLlmConfig?.activeProviderId ?? input.settings?.llm?.activeProviderId;
  const requestedModelId =
    input.prefs?.model ?? input.runtimeLlmConfig?.activeModel ?? input.settings?.llm?.activeModel;

  const selectedProviderId = useMemo(
    () => providerOptions.find((provider) => provider.providerId === requestedProviderId)?.providerId,
    [providerOptions, requestedProviderId],
  );
  const selectedProviderOption = useMemo(
    () => providerOptions.find((item) => item.providerId === selectedProviderId),
    [providerOptions, selectedProviderId],
  );

  const selectedProviderSelection = useMemo(() => {
    const hasLiveOAuthCatalog =
      selectedProviderOption?.providerId === "openai-codex" &&
      selectedProviderOption.modelProbeSource === "live" &&
      selectedProviderOption.modelRefreshStatus === "fresh";
    const visibleModels = selectedProviderOption?.models ?? [];
    return resolveProviderModelSelection({
      provider: selectedProviderOption,
      loadedModels: hasLiveOAuthCatalog ? visibleModels : selectedProviderId ? getCachedModels(selectedProviderId) : [],
      selectedModel:
        hasLiveOAuthCatalog && !visibleModels.includes(requestedModelId ?? "") ? undefined : requestedModelId,
    });
  }, [getCachedModels, requestedModelId, selectedProviderId, selectedProviderOption]);

  const selectedModel = selectedProviderSelection.model;
  const selectedProviderLabel = selectedProviderOption?.label ?? "Provider auto";
  const selectedModelLabel = selectedModel ?? "Model auto";
  const requestedProviderLabel = selectedProviderOption?.label ?? "Provider auto";
  const requestedModelLabel = requestedModelId ?? "Model auto";
  const selectionSource = describeSelectionSource({
    prefsProviderId: input.prefs?.providerId,
    prefsModel: input.prefs?.model,
    runtimeProviderId: input.runtimeLlmConfig?.activeProviderId,
    runtimeModel: input.runtimeLlmConfig?.activeModel,
    settingsProviderId: input.settings?.llm?.activeProviderId,
    settingsModel: input.settings?.llm?.activeModel,
  });
  const selectionSourceLabel = formatSelectionSourceLabel(selectionSource);
  const runtimeDescriptor = useMemo(() => describeRuntimeStatus(selectedProviderOption), [selectedProviderOption]);
  useEffect(() => {
    if (!selectedProviderId) {
      return;
    }
    void loadModelsForProvider(selectedProviderId);
  }, [loadModelsForProvider, selectedProviderId]);

  const commandSuggestions = useMemo(() => {
    const trimmed = input.draft.trimStart();
    const skillMentionMatch = input.draft.match(/(^|\s)\$([^\s]*)$/);
    if (skillMentionMatch) {
      const query = (skillMentionMatch[2] ?? "").toLowerCase();
      return input.installedSkills
        .filter((skill) => {
          if (!query) {
            return true;
          }
          return `${skill.skillId} ${skill.name} ${skill.tags?.join(" ") ?? ""}`.toLowerCase().includes(query);
        })
        .slice(0, 8)
        .map((skill) => ({
          key: `mention-${skill.skillId}`,
          command: `$${skill.skillId}`,
          description: `${skill.state} · ${skill.name}`,
          applyValue: `$${skill.skillId}`,
        }));
    }
    if (!trimmed.startsWith("/")) {
      return [] as CommandSuggestionItem[];
    }
    const normalized = trimmed.toLowerCase();
    if (/^\/plan(\s+\w*)?$/.test(normalized)) {
      return [
        {
          key: "plan-on",
          command: "/plan on",
          description: "Switch this session into advisory planning mode.",
          applyValue: "/plan on",
        },
        {
          key: "plan-off",
          command: "/plan off",
          description: "Return this session to normal execution mode.",
          applyValue: "/plan off",
        },
      ];
    }
    const modelSuggestions = buildModelCommandSuggestions({
      draft: input.draft,
      providers: providerOptions,
      activeProviderId: selectedProviderId,
    });
    if (modelSuggestions.length > 0) {
      return modelSuggestions;
    }
    const skillStateMatch = normalized.match(/^\/skill\s+(enable|disable|sleep)\s+(.+)?$/);
    if (skillStateMatch) {
      const query = (skillStateMatch[2] ?? "").trim();
      return input.installedSkills
        .filter((skill) => !query || skill.skillId.toLowerCase().includes(query))
        .slice(0, 8)
        .map((skill) => ({
          key: `${skillStateMatch[1]}-${skill.skillId}`,
          command: `/skill ${skillStateMatch[1]} ${skill.skillId}`,
          description: `${skill.state} · ${skill.name}`,
          applyValue: `/skill ${skillStateMatch[1]} ${skill.skillId}`,
        }));
    }
    const mcpServerMatch = normalized.match(/^\/mcp\s+(connect|disconnect)\s+(.+)?$/);
    if (mcpServerMatch) {
      const query = (mcpServerMatch[2] ?? "").trim();
      return input.mcpServers
        .filter((server) => !query || `${server.serverId} ${server.label}`.toLowerCase().includes(query))
        .slice(0, 8)
        .map((server) => ({
          key: `${mcpServerMatch[1]}-${server.serverId}`,
          command: `/mcp ${mcpServerMatch[1]} ${server.serverId}`,
          description: `${server.label} · ${server.status}`,
          applyValue: `/mcp ${mcpServerMatch[1]} ${server.serverId}`,
        }));
    }
    const mcpTemplateMatch = normalized.match(/^\/mcp\s+add-template\s+(.+)?$/);
    if (mcpTemplateMatch) {
      const query = (mcpTemplateMatch[1] ?? "").trim();
      return input.mcpTemplates
        .filter((template) => !query || `${template.templateId} ${template.label}`.toLowerCase().includes(query))
        .slice(0, 8)
        .map((template) => ({
          key: `template-${template.templateId}`,
          command: `/mcp add-template ${template.templateId}`,
          description: `${template.label}${template.installed ? " · installed" : ""}`,
          applyValue: `/mcp add-template ${template.templateId}`,
        }));
    }
    const query = trimmed.slice(1).toLowerCase();
    if (!query) {
      return input.commandCatalog.slice(0, 8).map((item) => ({
        key: item.usage,
        command: item.command,
        description: item.description,
        applyValue: item.command,
      }));
    }
    const matches = input.commandCatalog.filter((item) =>
      `${item.command} ${item.usage} ${item.description}`.toLowerCase().includes(query),
    );
    // Name matches (starts with, then contains) come before commands that only mention the text.
    return matches
      .map((item, index) => ({ item, index, score: nameMatchScore(item.command, query) }))
      .sort((left, right) => right.score - left.score || left.index - right.index)
      .map(({ item }) => ({
        key: item.usage,
        command: item.command,
        description: item.description,
        applyValue: item.command,
      }))
      .slice(0, 8);
  }, [
    input.commandCatalog,
    input.draft,
    input.installedSkills,
    input.mcpServers,
    input.mcpTemplates,
    providerOptions,
    selectedProviderId,
  ]);

  useEffect(() => {
    setCommandIndex(0);
  }, [input.draft]);

  return {
    commandIndex,
    setCommandIndex,
    commandSuggestions,
    providerOptions,
    selectedProviderId,
    selectedProviderOption,
    selectedModel,
    selectedProviderLabel,
    selectedModelLabel,
    requestedProviderLabel,
    requestedModelLabel,
    selectionSource,
    selectionSourceLabel,
    runtimeStatus: runtimeDescriptor.status,
    runtimeSummary: runtimeDescriptor.summary,
    runtimeTone: runtimeDescriptor.tone,
  };
}
