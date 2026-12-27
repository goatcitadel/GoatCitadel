import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useChatProviderRoutingController } from "./useChatProviderRoutingController";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const runtimeProviderCatalog = [
  {
    providerId: "openai",
    label: "OpenAI",
    defaultModel: "gpt-image-1",
    hasApiKey: true,
    models: ["gpt-5.5"],
    capabilities: { imageGenerate: true, voiceInput: true, voiceOutput: true },
    modelProbeState: "ready",
    modelProbeCheckedAt: "2026-05-01T10:15:00.000Z",
  },
  {
    providerId: "local",
    label: "Local Runtime",
    baseUrl: "http://127.0.0.1:8080",
    hasApiKey: false,
    models: ["local-model"],
    modelProbeState: "error",
  },
  {
    providerId: "google",
    label: "Google",
    hasApiKey: false,
    models: ["gemini-3-pro-image-preview"],
    capabilities: { imageGenerate: true },
    modelProbeState: "fallback",
  },
];

const commandCatalog = [
  { command: "/model", usage: "/model <provider:model>", description: "Switch models" },
  { command: "/memory", usage: "/memory rebuild", description: "Refresh memory" },
];

let latest: ReturnType<typeof useChatProviderRoutingController> | null = null;
const loadModelsForProvider = vi.fn(async () => ["gpt-5.5"]);

function Harness(props: {
  draft: string;
  prefs?: Record<string, unknown> | null;
  runtimeLlmConfig?: Record<string, unknown> | null;
  settings?: Record<string, unknown> | null;
  catalog?: typeof runtimeProviderCatalog;
  getCachedModels?: (providerId: string) => string[];
  commandCatalog?: Array<{ command: string; usage: string; description: string }>;
}) {
  latest = useChatProviderRoutingController({
    runtimeLlmConfig:
      props.runtimeLlmConfig === undefined
        ? ({ activeProviderId: "local", activeModel: "local-model" } as never)
        : (props.runtimeLlmConfig as never),
    runtimeProviderCatalog: (props.catalog ?? runtimeProviderCatalog) as never,
    getCachedModels:
      props.getCachedModels ?? ((providerId) => (providerId === "openai" ? ["gpt-5.5", "gpt-image-2"] : [])),
    loadModelsForProvider,
    prefs:
      props.prefs === undefined
        ? ({ sessionId: "session-1", providerId: "openai", model: "gpt-image-2" } as never)
        : (props.prefs as never),
    settings:
      props.settings === undefined
        ? ({ llm: { activeProviderId: "google", activeModel: "gemini-3-pro-image-preview" } } as never)
        : (props.settings as never),
    draft: props.draft,
    commandCatalog: (props.commandCatalog ?? commandCatalog) as never,
    installedSkills: [
      { skillId: "reviewer", name: "Code Reviewer", state: "enabled", tags: ["quality"] },
      { skillId: "writer", name: "Writer", state: "sleeping", tags: ["docs"] },
    ] as never,
    mcpServers: [{ serverId: "github", label: "GitHub", status: "connected" }] as never,
    mcpTemplates: [{ templateId: "figma", label: "Figma", installed: true }] as never,
  });
  return null;
}

describe("useChatProviderRoutingController", () => {
  beforeEach(() => {
    latest = null;
    loadModelsForProvider.mockClear();
  });

  it("derives provider routing labels, runtime state, and model-loading side effects", async () => {
    await act(async () => {
      create(<Harness draft="" />);
    });

    expect(latest!.selectedProviderId).toBe("openai");
    expect(latest!.selectedModel).toBe("gpt-image-2");
    expect(latest!.selectedProviderLabel).toBe("OpenAI");
    expect(latest!.selectionSource).toBe("session");
    expect(latest!.selectionSourceLabel).toBe("Selection: session");
    expect(latest!.runtimeStatus).toBe("reachable");
    expect(latest!.runtimeSummary).toContain("Remote provider ready");
    expect(latest!.runtimeTone).toBe("success");
    expect(latest!.providerOptions.find((provider) => provider.providerId === "local")?.disabled).toBe(false);
    expect(latest!.providerOptions.find((provider) => provider.providerId === "google")?.disabled).toBe(true);
    expect(loadModelsForProvider).toHaveBeenCalledWith("openai");
  });

  it.each([
    ["no_keychain", "No keychain on this computer"],
    ["unreadable", "Sign-in could not be read"],
    ["unusable", "Sign-in can no longer be used"],
    [undefined, undefined],
  ] as const)("says why ChatGPT cannot be chosen, and never asks for an API key: %s", async (kind, state) => {
    const problem = kind && { kind, message: "What the Gateway says about this sign-in." };
    await act(async () => {
      create(
        <Harness
          draft=""
          catalog={
            [
              {
                providerId: "openai-codex",
                label: "OpenAI Codex",
                authMode: "codex-oauth",
                oauthStatus: { connected: false, problem },
                hasApiKey: false,
                models: ["gpt-6-sol"],
              },
            ] as never
          }
          prefs={{ sessionId: "session-1", providerId: "openai-codex", model: "gpt-6-sol" }}
        />,
      );
    });
    expect(latest!.providerOptions[0]).toMatchObject({
      disabled: true,
      availabilityLabel: `OpenAI Codex · ${state ?? "setup required"}`,
      availabilityHint:
        problem?.message ?? "OpenAI Codex is not connected yet. Connect ChatGPT in Settings > Models before using it.",
    });
    expect(latest!.runtimeSummary).toBe(state ?? "Provider setup required");
  });

  it("asks for an API key only from a provider that uses one", async () => {
    await act(async () => {
      create(<Harness draft="" />);
    });
    expect(latest!.providerOptions.find((provider) => provider.providerId === "google")).toMatchObject({
      availabilityLabel: "Google · setup required",
      availabilityHint: "Google is not configured yet. Add an API key before using it.",
    });
  });

  it("does not reintroduce retired OAuth selections into a live model picker", async () => {
    await act(async () => {
      create(
        <Harness
          draft=""
          catalog={
            [
              {
                providerId: "openai-codex",
                label: "OpenAI Codex",
                baseUrl: "https://chatgpt.com/backend-api/codex",
                defaultModel: "gpt-5.4",
                hasApiKey: true,
                models: ["gpt-6-sol"],
                modelProbeState: "ready",
                modelProbeSource: "live",
                modelRefreshStatus: "fresh",
              },
            ] as never
          }
          runtimeLlmConfig={{ activeProviderId: "openai-codex", activeModel: "gpt-5.4" }}
          prefs={{ sessionId: "session-1", providerId: "openai-codex", model: "gpt-5.4" }}
          getCachedModels={() => ["gpt-6-sol"]}
        />,
      );
    });
    expect(latest!.providerOptions[0]?.models).toEqual(["gpt-6-sol"]);
    expect(latest!.selectedModel).toBe("gpt-6-sol");
  });

  it("keeps an OAuth selection visible while its catalog is stale", async () => {
    await act(async () => {
      create(
        <Harness
          draft=""
          catalog={
            [
              {
                providerId: "openai-codex",
                label: "OpenAI Codex",
                baseUrl: "https://chatgpt.com/backend-api/codex",
                defaultModel: "gpt-5.4",
                hasApiKey: true,
                models: ["gpt-6-sol"],
                modelProbeState: "ready",
                modelProbeSource: "live",
                modelRefreshStatus: "stale",
              },
            ] as never
          }
          runtimeLlmConfig={{ activeProviderId: "openai-codex", activeModel: "gpt-5.4" }}
          prefs={{ sessionId: "session-1", providerId: "openai-codex", model: "gpt-5.4" }}
          getCachedModels={() => ["gpt-6-sol"]}
        />,
      );
    });
    expect(latest!.providerOptions[0]).toMatchObject({
      models: ["gpt-6-sol", "gpt-5.4"],
      modelRefreshStatus: "stale",
    });
    expect(latest!.selectedModel).toBe("gpt-5.4");
    expect(latest!.runtimeStatus).toBe("degraded");
    expect(latest!.runtimeSummary).toContain("Model catalog stale");
  });

  it("resets command index when draft changes and builds command, skill, and MCP suggestions", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Harness draft="/" />);
    });
    act(() => {
      latest!.setCommandIndex(1);
    });
    expect(latest!.commandIndex).toBe(1);

    await act(async () => {
      renderer.update(<Harness draft="/plan " />);
    });
    expect(latest!.commandIndex).toBe(0);
    expect(latest!.commandSuggestions.map((item) => item.command)).toEqual(["/plan on", "/plan off"]);

    await act(async () => {
      renderer.update(<Harness draft="$rev" />);
    });
    expect(latest!.commandSuggestions[0]).toMatchObject({
      command: "$reviewer",
      applyValue: "$reviewer",
    });

    await act(async () => {
      renderer.update(<Harness draft="/skill enable rev" />);
    });
    expect(latest!.commandSuggestions[0]?.command).toBe("/skill enable reviewer");

    await act(async () => {
      renderer.update(<Harness draft="/mcp connect git" />);
    });
    expect(latest!.commandSuggestions[0]?.command).toBe("/mcp connect github");

    await act(async () => {
      renderer.update(<Harness draft="/mcp add-template fig" />);
    });
    expect(latest!.commandSuggestions[0]).toMatchObject({
      command: "/mcp add-template figma",
      description: "Figma · installed",
    });
  });

  it("falls back to global routing when session prefs do not specify a provider", async () => {
    await act(async () => {
      create(<Harness draft="/mem" prefs={null} />);
    });

    expect(latest!.selectedProviderId).toBe("local");
    expect(latest!.selectedModel).toBe("local-model");
    expect(latest!.selectionSource).toBe("global");
    expect(latest!.runtimeStatus).toBe("unreachable");
    expect(latest!.commandSuggestions[0]?.command).toBe("/memory");
  });

  it("lists commands whose name matches the typed text before commands that only mention it", async () => {
    await act(async () => {
      create(
        <Harness
          draft="/he"
          commandCatalog={[
            { command: "/plan", usage: "/plan", description: "Hold the plan for review." },
            { command: "/shell", usage: "/shell", description: "Run one governed command." },
            { command: "/help", usage: "/help", description: "Show the commands you can use." },
          ]}
        />,
      );
    });

    expect(latest!.commandSuggestions.map((item) => item.command)).toEqual(["/help", "/shell", "/plan"]);
  });

  it("uses settings routing when runtime config and session prefs are absent", async () => {
    await act(async () => {
      create(
        <Harness
          draft="/model local"
          prefs={null}
          runtimeLlmConfig={null}
          settings={{ llm: { activeProviderId: "local", activeModel: "settings-local" } }}
          catalog={[
            {
              providerId: "local",
              label: "Local Runtime",
              baseUrl: "http://127.0.0.1:8080",
              hasApiKey: false,
              models: [],
              modelProbeState: "ready",
            },
          ]}
          getCachedModels={() => []}
        />,
      );
    });

    expect(latest).toMatchObject({
      selectedProviderId: "local",
      selectedModel: "settings-local",
      selectionSource: "global",
      runtimeStatus: "reachable",
      runtimeTone: "success",
    });
    expect(latest!.commandSuggestions[0]?.command).toBe("/model local/settings-local");
  });

  it("covers manual selection, disabled providers, and runtime probe variants", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <Harness
          draft="plain"
          prefs={null}
          runtimeLlmConfig={null}
          settings={null}
          catalog={[
            {
              providerId: "anthropic",
              label: "Anthropic",
              hasApiKey: false,
              models: ["claude"],
              modelProbeState: "empty",
            },
          ]}
          getCachedModels={() => []}
        />,
      );
    });
    expect(latest).toMatchObject({
      selectedProviderId: undefined,
      selectedProviderLabel: "Provider auto",
      selectedModelLabel: "Model auto",
      requestedProviderLabel: "Provider auto",
      requestedModelLabel: "Model auto",
      selectionSource: "manual",
      selectionSourceLabel: "Selection: manual",
      runtimeStatus: "not_checked",
      runtimeSummary: "Runtime not checked",
      runtimeTone: "muted",
      commandSuggestions: [],
    });

    await act(async () => {
      renderer.update(
        <Harness
          draft="$"
          prefs={{ sessionId: "session-1", providerId: "anthropic", model: "claude" }}
          runtimeLlmConfig={null}
          settings={null}
          catalog={[
            {
              providerId: "anthropic",
              label: "Anthropic",
              hasApiKey: false,
              models: ["claude"],
              modelProbeState: "empty",
            },
          ]}
          getCachedModels={() => []}
        />,
      );
    });
    expect(latest).toMatchObject({
      runtimeStatus: "degraded",
      runtimeSummary: "Provider setup required",
      runtimeTone: "critical",
    });
    expect(latest!.commandSuggestions.map((item) => item.command)).toEqual(["$reviewer", "$writer"]);

    await act(async () => {
      renderer.update(
        <Harness
          draft="/model gpt"
          prefs={{ sessionId: "session-1", providerId: "local", model: "missing-model" }}
          settings={null}
          catalog={[
            {
              providerId: "local",
              label: "Local Runtime",
              baseUrl: "http://127.0.0.1:8080",
              hasApiKey: false,
              models: ["local-model"],
              modelProbeState: "empty",
              modelProbeCheckedAt: "not-a-date",
            },
            {
              providerId: "openai",
              label: "OpenAI",
              hasApiKey: true,
              models: ["gpt-5.5"],
              modelProbeState: "fallback",
              modelProbeCheckedAt: "2026-05-01T10:15:00.000Z",
            },
          ]}
          getCachedModels={() => []}
        />,
      );
    });
    expect(latest).toMatchObject({
      runtimeStatus: "degraded",
      runtimeSummary: "Local runtime degraded",
      runtimeTone: "warning",
    });
    expect(latest!.commandSuggestions[0]?.command).toContain("/model openai/gpt-5.5");

    await act(async () => {
      renderer.update(
        <Harness
          draft="/model gpt"
          prefs={{ sessionId: "session-1", providerId: "openai", model: "gpt-5.5" }}
          settings={null}
          catalog={[
            {
              providerId: "openai",
              label: "OpenAI",
              hasApiKey: true,
              models: ["gpt-5.5"],
              modelProbeState: "fallback",
              modelProbeCheckedAt: "2026-05-01T10:15:00.000Z",
            },
          ]}
          getCachedModels={() => []}
        />,
      );
    });
    expect(latest!.runtimeSummary).toContain("Model list suggested");

    await act(async () => {
      renderer.update(
        <Harness
          draft=""
          prefs={{ sessionId: "session-1", providerId: "mystery", model: "mystery-model" }}
          settings={null}
          catalog={[
            {
              providerId: "mystery",
              label: "Mystery",
              hasApiKey: true,
              models: ["mystery-model"],
              modelProbeState: "unknown_state",
            },
          ]}
          getCachedModels={() => []}
        />,
      );
    });
    expect(latest).toMatchObject({
      runtimeStatus: "not_checked",
      runtimeSummary: "Runtime not checked",
      runtimeTone: "muted",
    });
  });

  it("covers provider fallback defaults and empty-query suggestion branches", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <Harness
          draft="$"
          prefs={{ sessionId: "session-1", providerId: "missing-provider", model: "missing-model" }}
          runtimeLlmConfig={{ activeProviderId: "fallback-provider", activeModel: "fallback-model" }}
          settings={{ llm: { activeProviderId: "settings-provider", activeModel: "settings-model" } }}
          catalog={[
            {
              providerId: "fallback-provider",
              label: "Fallback",
              hasApiKey: true,
              models: ["fallback-model"],
              modelProbeState: "ready",
            },
          ]}
          getCachedModels={() => ["fallback-model"]}
        />,
      );
    });

    expect(latest).toMatchObject({
      requestedProviderLabel: "Provider auto",
      requestedModelLabel: "missing-model",
      selectedProviderId: undefined,
      selectedProviderLabel: "Provider auto",
      selectedModelLabel: "Model auto",
      runtimeStatus: "not_checked",
    });
    expect(latest!.commandSuggestions.map((item) => item.command)).toEqual(["$reviewer", "$writer"]);

    await act(async () => {
      renderer.update(<Harness draft="/skill enable " />);
    });
    expect(latest!.commandSuggestions.map((item) => item.command)).toEqual([
      "/skill enable reviewer",
      "/skill enable writer",
    ]);

    await act(async () => {
      renderer.update(<Harness draft="/mcp connect " />);
    });
    expect(latest!.commandSuggestions.map((item) => item.command)).toEqual(["/mcp connect github"]);

    await act(async () => {
      renderer.update(<Harness draft="/mcp add-template " />);
    });
    expect(latest!.commandSuggestions.map((item) => item.command)).toEqual(["/mcp add-template figma"]);

    await act(async () => {
      renderer.update(<Harness draft="/" />);
    });
    expect(latest!.commandSuggestions.map((item) => item.command)).toEqual(["/model", "/memory"]);
  });
});
