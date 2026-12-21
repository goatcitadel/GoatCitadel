import React from "react";
import { RUN_VARIABLE_SCHEMA_VERSION, type PromptPackTemplateMatch } from "@goatcitadel/contracts";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { useChatComposerPaletteController as PaletteHook } from "./useChatComposerPaletteController";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const scope = vi.hoisted(() => ({ caller: 0, access: 0, gateway: "http://gateway-a", loads: 0 }));
const registryLoads = vi.hoisted(() => ({ count: 0 }));
const api = vi.hoisted(() => ({ files: vi.fn(), packs: vi.fn(), artifacts: vi.fn(), notes: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/access-scope", () => ({
  getGatewayCallerScopeRevision: () => scope.caller,
  getGatewayAccessRevision: () => scope.access,
}));
vi.mock("@goatcitadel/mission-control-shared/api/client-core", () => ({ getGatewayApiBaseUrl: () => scope.gateway }));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({
  fetchFilesList: api.files,
  searchPromptPackTemplates: api.packs,
}));
vi.mock("@goatcitadel/mission-control-shared/api/chat", () => ({ fetchChatGeneratedArtifacts: api.artifacts }));
vi.mock("@goatcitadel/mission-control-shared/api/personal-ops", () => ({ listNotes: api.notes }));

function deferred<Value>() {
  let resolve!: (value: Value) => void, reject!: (cause?: unknown) => void;
  const promise = new Promise<Value>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
let hook: typeof PaletteHook;
let renderer: ReactTestRenderer | undefined;
let latest: ReturnType<typeof PaletteHook>;
let props: Parameters<typeof PaletteHook>[0];
let codeGate: ReturnType<typeof deferred<void>>;
function Harness() {
  latest = hook(props);
  return null;
}
async function render() {
  await act(async () => {
    if (renderer) renderer.update(<Harness />);
    else renderer = create(<Harness />);
  });
}
async function advance() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(140);
  });
}
async function releaseCode() {
  await act(async () => {
    codeGate.resolve();
    await vi.dynamicImportSettled();
  });
}

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  Object.assign(scope, { caller: 0, access: 0, gateway: "http://gateway-a", loads: 0 });
  codeGate = deferred<void>();
  registryLoads.count = 0;
  vi.doMock("./composer-palette-search-code.js", async (importOriginal) => {
    registryLoads.count += 1;
    return importOriginal<typeof import("./composer-palette-search-code")>();
  });
  vi.doMock("./composer-palette-source-code.js", async (importOriginal) => {
    scope.loads += 1;
    await codeGate.promise;
    return importOriginal<typeof import("./composer-palette-source-code")>();
  });
  api.files.mockResolvedValue({
    items: [{ relativePath: "brief.md", size: 2048, modifiedAt: "2026-10-14T00:00:00.000Z" }],
  });
  api.packs.mockResolvedValue({ items: [] });
  api.artifacts.mockResolvedValue({ items: [] });
  api.notes.mockResolvedValue({ items: [] });
  props = {
    enabled: true,
    active: false,
    sessionKey: "session-a",
    sessionId: "session-a",
    workspaceId: "workspace-a",
    mode: "all",
    query: "",
    commandCatalog: [],
    inlineCommandSuggestions: [],
    providerOptions: [],
    agents: [],
    installedSkills: [],
    projects: [],
    knowledgeAttachments: [],
    externalSourcesAvailable: false,
    typedRunVariablesEnabled: false,
    documentEditingEnabled: false,
  };
  hook = (await import("./useChatComposerPaletteController")).useChatComposerPaletteController;
});
afterEach(async () => {
  await act(async () => {
    renderer?.unmount();
    renderer = undefined;
    codeGate.resolve();
  });
  await vi.dynamicImportSettled();
  vi.doUnmock("./composer-palette-source-code.js");
  vi.doUnmock("./composer-palette-search-code.js");
  vi.useRealTimers();
});

describe("composer palette optional source-code custody", () => {
  it("keeps inactive ranking and model-name scoring independent of registry code", async () => {
    await render();
    await import("./useChatProviderRoutingController");
    expect(registryLoads.count).toBe(0);
    // The real routing owner imported above must remain registry-free.
    expect(registryLoads.count).toBe(0);
  });

  it("loads the registry only after the exact 140 ms activation debounce", async () => {
    await render();
    expect(registryLoads.count).toBe(0);
    props = { ...props, active: true };
    await render();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(139);
    });
    expect(scope.loads).toBe(0);
    expect(registryLoads.count).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(scope.loads).toBe(1);
    await releaseCode();
    await act(async () => {
      await vi.waitFor(() => {
        expect(registryLoads.count).toBe(1);
        expect(api.files).toHaveBeenCalledExactlyOnceWith(".", 250, { workspaceId: "workspace-a" });
      });
    });
    expect(registryLoads.count).toBe(1);
    expect(latest.items.some((item) => item.command === "brief.md")).toBe(true);
    expect(latest.loading).toBe(false);
  });

  it("keeps inactive readiness immediate without loading source code or reading sources", async () => {
    await render();
    await advance();
    expect(scope.loads).toBe(0);
    expect(api.files).not.toHaveBeenCalled();
    expect(api.packs).not.toHaveBeenCalled();
    expect(latest).toEqual({ items: [], failures: [], loading: false });
  });

  it("loads on first palette intent and admits source reads only after code is ready", async () => {
    props.active = true;
    await render();
    await advance();
    expect(scope.loads).toBe(1);
    expect(latest.loading).toBe(true);
    expect(api.files).not.toHaveBeenCalled();
    await releaseCode();
    await act(async () => {
      await vi.waitFor(() =>
        expect(api.files).toHaveBeenCalledExactlyOnceWith(".", 250, { workspaceId: "workspace-a" }),
      );
    });
    expect(api.files).toHaveBeenCalledExactlyOnceWith(".", 250, { workspaceId: "workspace-a" });
    expect(latest.items.some((item) => item.command === "brief.md")).toBe(true);
    expect(latest.loading).toBe(false);
  });

  it("does not read after the palette closes while code is loading", async () => {
    props.active = true;
    await render();
    await advance();
    props = { ...props, active: false };
    await render();
    await releaseCode();
    expect(api.files).not.toHaveBeenCalled();
    expect(latest).toEqual({ items: [], failures: [], loading: false });
  });

  it("does not read after unmount while code is loading", async () => {
    props.active = true;
    await render();
    await advance();
    await act(async () => {
      renderer!.unmount();
      renderer = undefined;
    });
    await releaseCode();
    expect(api.files).not.toHaveBeenCalled();
  });

  it.each(["session", "caller", "access", "gateway"])(
    "rejects %s A-to-B-to-A ownership during the code await",
    async (subject) => {
      props.active = true;
      await render();
      await advance();
      if (subject === "session") props = { ...props, sessionKey: "session-b", sessionId: "session-b" };
      if (subject === "caller") scope.caller += 1;
      if (subject === "access") scope.access += 1;
      if (subject === "gateway") scope.gateway = "http://gateway-b";
      await render();
      if (subject === "session") props = { ...props, sessionKey: "session-a", sessionId: "session-a" };
      if (subject === "caller") scope.caller += 1;
      if (subject === "access") scope.access += 1;
      if (subject === "gateway") scope.gateway = "http://gateway-a";
      await render();
      await releaseCode();
      expect(api.files).not.toHaveBeenCalled();
      expect(latest.items).toEqual([]);
      await advance();
      await act(async () => {
        await vi.waitFor(() => expect(api.files).toHaveBeenCalledTimes(1));
      });
      expect(api.files).toHaveBeenCalledTimes(1);
    },
  );

  it.each([true, false])("shows prompt-pack results only for the original caller (changed=%s)", async (changed) => {
    const packs = deferred<{ items: PromptPackTemplateMatch[] }>();
    api.packs.mockReturnValue(packs.promise);
    props = { ...props, active: true, typedRunVariablesEnabled: true };
    await render();
    await advance();
    await releaseCode();
    await act(async () => {
      await vi.waitFor(() => expect(api.packs).toHaveBeenCalledTimes(1));
    });
    if (changed) scope.caller += 1;
    await act(async () => {
      packs.resolve({
        items: [
          {
            packId: "pack-a",
            packName: "Briefs",
            packRevision: "2026-10-14T00:00:00.000Z",
            testId: "summary",
            code: "T-1",
            title: "Summarize",
            prompt: "Summarize {{topic}}",
            schema: {
              version: RUN_VARIABLE_SCHEMA_VERSION,
              fields: [{ id: "topic", label: "Topic", type: "text", required: true }],
            },
          },
        ],
      });
    });
    if (changed) expect(latest.items).toEqual([]);
    else expect(latest.items.map((item) => item.key)).toContain("prompt-pack-pack-a-summary");
  });

  it("offers current commands before the debounce and while context reads are pending", async () => {
    const readStarted = deferred<void>();
    const files = deferred<{ items: [] }>();
    api.files.mockImplementation(() => {
      readStarted.resolve();
      return files.promise;
    });
    props = {
      ...props,
      active: true,
      mode: "commands",
      query: "he",
      commandCatalog: [{ command: "/help", usage: "/help", description: "Help" }],
    };
    await render();
    expect(latest.items.map((item) => item.command)).toEqual(["/help"]);
    expect(latest.loading).toBe(true);
    expect(scope.loads).toBe(0);
    await advance();
    await releaseCode();
    // Import completion alone does not guarantee that the registry started its first read.
    await readStarted.promise;
    expect(api.files).toHaveBeenCalledOnce();
    const plan = { key: "plan-on", command: "/plan on", description: "Plan", applyValue: "/plan on" };
    props = { ...props, query: "plan", inlineCommandSuggestions: [plan] };
    await render();
    expect(latest.items.map((item) => item.command)).toEqual(["/plan on"]);
    expect(latest.loading).toBe(true);
    await advance();
    expect(api.files).toHaveBeenCalledOnce();
    await act(async () => files.resolve({ items: [] }));
    expect(latest.loading).toBe(false);
    expect(latest.items.map((item) => item.command)).toEqual(["/plan on"]);
  });

  it("searches prompt templates on each settled draft and caches the context lists", async () => {
    const help = { key: "help", command: "/help", description: "Help", applyValue: "/help" };
    props = { ...props, active: true, mode: "commands", documentEditingEnabled: true, typedRunVariablesEnabled: true };
    for (const query of ["", "h", "he", "hel", "help"]) {
      props = { ...props, query, inlineCommandSuggestions: [{ ...help, key: `help-${query}` }] };
      await render();
      expect(latest.items[0]?.key).toBe(`help-${query}`);
      await advance();
      if (!query) {
        await releaseCode();
        await act(async () => {
          await vi.waitFor(() => expect(api.files).toHaveBeenCalledOnce());
        });
      }
      expect(latest.loading).toBe(false);
      expect(latest.items[0]?.key).toBe(`help-${query}`);
    }
    for (const read of [api.files, api.notes, api.artifacts]) expect(read).toHaveBeenCalledOnce();
    expect(api.packs).toHaveBeenCalledTimes(5);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
    });
    props = { ...props, query: "hel" };
    await render();
    await advance();
    for (const read of [api.files, api.notes, api.artifacts]) expect(read).toHaveBeenCalledTimes(2);
    expect(api.packs).toHaveBeenCalledTimes(6);
  });

  it("reuses query-only source caches while isolating workspace, session and access scopes", async () => {
    props.active = true;
    await render();
    await advance();
    await releaseCode();
    await act(async () => {
      await vi.waitFor(() => expect(api.files).toHaveBeenCalledTimes(1));
    });
    expect(api.files).toHaveBeenCalledTimes(1);
    props = { ...props, query: "brief" };
    await render();
    await advance();
    expect(api.files).toHaveBeenCalledTimes(1);
    expect(latest.items.some((item) => item.command === "brief.md")).toBe(true);
    props = { ...props, workspaceId: "workspace-b" };
    await render();
    expect(latest.items).toEqual([]);
    await advance();
    expect(api.files).toHaveBeenCalledTimes(2);
    expect(api.files).toHaveBeenLastCalledWith(".", 250, { workspaceId: "workspace-b" });
    scope.caller += 1;
    await render();
    expect(latest.items).toEqual([]);
    await advance();
    expect(api.files).toHaveBeenCalledTimes(3);
    props = { ...props, sessionKey: "session-b", sessionId: "session-b" };
    await render();
    expect(latest.items).toEqual([]);
    await advance();
    expect(api.files).toHaveBeenCalledTimes(4);
    scope.access += 1;
    await render();
    expect(latest.items).toEqual([]);
    await advance();
    expect(api.files).toHaveBeenCalledTimes(5);
  });

  it("shows a bounded code-load failure and retries only on fresh intent", async () => {
    props.active = true;
    await render();
    await advance();
    await act(async () => {
      codeGate.reject(new Error("Synthetic optional code load failure"));
      await vi.dynamicImportSettled();
    });
    expect(api.files).not.toHaveBeenCalled();
    expect(latest).toEqual({
      items: [],
      failures: [
        {
          source: "commands",
          sourceLabel: "Composer palette",
          message: "Composer palette couldn't load. Open it again to retry.",
        },
      ],
      loading: false,
    });
    vi.doUnmock("./composer-palette-source-code.js");
    props = { ...props, active: false };
    await render();
    props = { ...props, active: true };
    await render();
    await advance();
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(api.files).toHaveBeenCalledTimes(1);
    expect(latest.loading).toBe(false);
  });
});
