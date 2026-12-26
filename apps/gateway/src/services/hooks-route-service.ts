import { redactStructuredSecrets, type HookRecord } from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";
import { findPluginOwning, type StoredPlugin } from "./capability-plugin-store.js";
import { createRouteService, type RoutePort, type RouteService } from "./route-service-factory.js";
import type { HooksService } from "./hooks-service.js";

const log = logger.child("hooks-route-service");

export const hooksRouteMethods = [
  "createWorkspaceHook",
  "deleteWorkspaceHook",
  "listWorkspaceHookRuns",
  "listWorkspaceHooks",
  "redriveWorkspaceHookRun",
  "testWorkspaceHook",
  "updateWorkspaceHook",
] as const;

export type HooksRouteMethod = (typeof hooksRouteMethods)[number];
export type HooksRoutePort = RoutePort<HooksRouteMethod>;
export type HooksRouteService = RouteService<HooksRouteMethod>;

export interface HooksRoutePortDependencies {
  hooksService: HooksService;
  normalizeWorkspaceId: (workspaceId?: string) => string;
  /** The installed plugins' records, which say which hooks a plugin added. */
  listPlugins: () => Promise<readonly StoredPlugin[]>;
}

export function createHooksRoutePort({
  hooksService,
  normalizeWorkspaceId,
  listPlugins,
}: HooksRoutePortDependencies): HooksRoutePort {
  /** Names the plugin on each hook one added. Records that can't be read leave the hooks as they are. */
  const withPluginNames = async (hooks: HookRecord[]): Promise<HookRecord[]> => {
    let plugins: readonly StoredPlugin[];
    try {
      plugins = await listPlugins();
    } catch (error) {
      log.warn("plugin records couldn't be read, so hooks are listed without their plugin", {
        err: redactStructuredSecrets(error instanceof Error ? error.message : String(error)).value,
      });
      return hooks;
    }
    return hooks.map((hook) => {
      const plugin = findPluginOwning(plugins, "hook", hook.hookId);
      return plugin ? { ...hook, fromPlugin: { pluginId: plugin.pluginId, name: plugin.name } } : hook;
    });
  };
  return {
    createWorkspaceHook: (input) =>
      hooksService.createWorkspaceHook({
        ...input,
        workspaceId: normalizeWorkspaceId(input.workspaceId),
      }),
    deleteWorkspaceHook: (workspaceId, hookId) =>
      hooksService.deleteWorkspaceHook(normalizeWorkspaceId(workspaceId), hookId),
    listWorkspaceHookRuns: (workspaceId, limit) =>
      hooksService.listWorkspaceHookRuns(normalizeWorkspaceId(workspaceId), limit),
    listWorkspaceHooks: async (workspaceId, limit) =>
      await withPluginNames(await hooksService.listWorkspaceHooks(normalizeWorkspaceId(workspaceId), limit)),
    redriveWorkspaceHookRun: (workspaceId, hookRunId) =>
      hooksService.redriveWorkspaceHookRun(normalizeWorkspaceId(workspaceId), hookRunId),
    testWorkspaceHook: (workspaceId, hookId) =>
      hooksService.testWorkspaceHook(normalizeWorkspaceId(workspaceId), hookId),
    updateWorkspaceHook: async (workspaceId, hookId, input) => {
      const updated = await hooksService.updateWorkspaceHookFromPublicProjection(
        normalizeWorkspaceId(workspaceId),
        hookId,
        input,
      );
      return (await withPluginNames([updated]))[0];
    },
  };
}

export function createHooksRouteService(port: HooksRoutePort): HooksRouteService {
  return createRouteService(port, hooksRouteMethods);
}
