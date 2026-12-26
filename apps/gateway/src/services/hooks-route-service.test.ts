import { describe, expect, it, vi } from "vitest";
import type { HookRecord } from "@goatcitadel/contracts";
import type { StoredPlugin } from "./capability-plugin-store.js";
import type { HooksService } from "./hooks-service.js";
import { createHooksRoutePort } from "./hooks-route-service.js";

const FROM_MEETING_TOOLS = { pluginId: "meeting-tools", name: "Meeting tools" };

function hook(hookId: string): HookRecord {
  return {
    hookId,
    workspaceId: "ws-1",
    label: hookId,
    trigger: "tool.call.after",
    phase: "after",
    mode: "observe",
    enabled: true,
    priority: 100,
    timeoutMs: 5_000,
    failPolicy: "open",
    dataScope: "metadata",
    action: { type: "webhook", webhook: { url: "https://hooks.example.test/a", secretRef: "keychain:x" } },
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

function plugin(pieces: StoredPlugin["pieces"]): StoredPlugin {
  return { ...FROM_MEETING_TOOLS, state: "installed", pieces } as StoredPlugin;
}

function setup(listPlugins: () => Promise<readonly StoredPlugin[]>) {
  const hooksService = {
    listWorkspaceHooks: vi.fn(async () => [hook("hook-plugin"), hook("hook-kept"), hook("hook-mine")]),
    updateWorkspaceHookFromPublicProjection: vi.fn(async (_workspaceId: string, hookId: string) => hook(hookId)),
  };
  const port = createHooksRoutePort({
    hooksService: hooksService as unknown as HooksService,
    normalizeWorkspaceId: (workspaceId) => workspaceId ?? "default",
    listPlugins,
  });
  return { port, hooksService };
}

describe("hooks route port", () => {
  const plugins = [
    plugin([
      { pieceId: "watch", kind: "hook", owned: true, ref: "hook-plugin" },
      // A piece the plugin only kept belongs to the operator, and so does another kind of piece with the same id.
      { pieceId: "kept", kind: "hook", owned: false, ref: "hook-kept" },
      { pieceId: "pack", kind: "prompt_pack", owned: true, ref: "hook-mine" },
    ]),
  ];

  it("names the plugin on each hook it added, from one read of the plugin records", async () => {
    const listPlugins = vi.fn(async () => plugins);
    const { port } = setup(listPlugins);

    const listed = (await port.listWorkspaceHooks("ws-1", 50)) as HookRecord[];
    expect(listed.map((item) => [item.hookId, item.fromPlugin])).toEqual([
      ["hook-plugin", FROM_MEETING_TOOLS],
      ["hook-kept", undefined],
      ["hook-mine", undefined],
    ]);
    expect(listPlugins).toHaveBeenCalledOnce();

    // The answer to a switch names it too, so a client can compare it with the list.
    await expect(port.updateWorkspaceHook("ws-1", "hook-plugin", { enabled: false })).resolves.toMatchObject({
      hookId: "hook-plugin",
      fromPlugin: FROM_MEETING_TOOLS,
    });
  });

  it("still lists the hooks when the plugin records can't be read", async () => {
    const { port } = setup(async () => {
      throw new Error("The saved plugin records can't be read.");
    });
    await expect(port.listWorkspaceHooks("ws-1", 50)).resolves.toEqual([
      hook("hook-plugin"),
      hook("hook-kept"),
      hook("hook-mine"),
    ]);
  });
});
