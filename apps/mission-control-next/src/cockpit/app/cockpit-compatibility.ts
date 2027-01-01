import type { CapabilityKind } from "@goatcitadel/contracts";
import { readCatalogLocation } from "../areas/library/capability-catalog-route";
import { PLUGINS_HREF } from "../areas/capabilities/plugins/plugin-links";
import { SKILLS_HREF, skillIdFromCapabilityId, skillItemHref } from "../areas/capabilities/skills/skill-links";
import { TOOLS_HREF, toolItemHref, toolNameFromCapabilityId } from "../areas/capabilities/tools/tool-links";
import { adaptLegacyUrl } from "../../app/legacy-route-adapter";
import { buildAppHref, parseAppRoute } from "../../app/route-address";
import { buildSettingsRouteHomes } from "../areas/settings/settings-route-homes";
import { isGoogleOAuthReturnFragment } from "../../features/native-routes/settings/google-oauth-return";
import { isMcpOAuthReturnFragment } from "../../features/native-routes/settings/mcp-oauth-return";
import {
  channelAdvancedSetupHref,
  CONNECTOR_SETUP_PATH,
  connectorSetupHref,
  messagingView,
  parseCockpitLocation,
} from "./routes";
import { isDevDiagnosticsEnabled } from "@goatcitadel/mission-control-shared/state/dev-diagnostics-store";

export type CockpitResolution =
  | { kind: "native"; href: string }
  | { kind: "classic"; href: string; label: string }
  | { kind: "missing" };

const systemViews = new Set([
  "health",
  "spend",
  "quality",
  "diagnostics",
  "activity",
  "sessions",
  "dashboards",
  "browser-sessions",
  "improvement",
  "repairs",
  "runtime",
]);
// The shipped Capabilities tabs; any other segment resolves missing.
const capabilitiesViews = new Set(["skills", "plugins", "connectors", "tools"]);
// The catalog filters the old Library skills and tools addresses could carry. Capabilities has no such filters, so
// they stay behind.
const libraryCatalogFilterParams = ["q", "type", "status", "trust"];
const libraryViews = new Set([
  "memory",
  "notes",
  "files",
  "artifacts",
  "knowledge",
  "communications",
  "curator",
  "journey",
  "prompt-packs",
  "shared",
  "citadel",
  "citadel-overview",
  "citadel-blueprint",
  "citadel-wards",
  "citadel-council",
  "citadel-vault",
]);
const catalogKinds: Record<CapabilityKind, true> = {
  tool: true,
  skill: true,
  code_mode: true,
  proposal: true,
  candidate_skill: true,
  mesh_tool: true,
  mesh_mcp_server: true,
  mesh_skill: true,
};
const settings = buildSettingsRouteHomes();
const opsNative: Record<string, string> = {
  approvals: "/inbox",
  activity: "/system/activity",
  quality: "/system/quality",
  diagnostics: "/system/diagnostics",
  costs: "/system/spend/details",
  improvement: "/system/improvement",
  // Runtime is native: services, backups, integrations and model performance; diagnostics live on System › Diagnostics.
  // Worker status remains an inspection boundary; desktop notifications land in Inbox.
  runtime: "/system/runtime",
  workers: "/system/runtime/workers",
  notifications: "/inbox",
  // These destinations reuse the existing session evidence and revision-aware task owners.
  sessions: "/system/sessions",
  kanban: "/work/kanban",
  boards: "/system/dashboards",
  schedules: "/work/schedules",
};
/** Legacy Cowork board and task inputs normalize to the Work board (`/cowork` itself normalizes to Chat). */
const coworkWorkViews = new Set(["board", "tasks"]);

/**
 * Where an old Library address for skills or tools lives now, as a Capabilities path with the query it needs, or
 * undefined for an address that stayed in the Library. A record link opens its own panel: a skill its skill, a tool
 * the Tools tab, which opens the group it belongs to. Startup loads this file, so it does not look the group up itself.
 */
function capabilitiesAddressFor(parts: readonly string[], url: URL): string | undefined {
  const section = parts[1];
  if (parts.length === 1) {
    const type = url.searchParams.get("type");
    return type === "skill" ? SKILLS_HREF : type === "tool" ? TOOLS_HREF : undefined;
  }
  if (parts.length === 2)
    return section === "skills" || section === "capabilities"
      ? SKILLS_HREF
      : section === "tools"
        ? TOOLS_HREF
        : undefined;
  const { selection } = readCatalogLocation(parts.slice(1), url.search);
  if (selection?.kind === "skill") return skillItemHref(skillIdFromCapabilityId(selection.id));
  if (selection?.kind === "tool") return toolItemHref(toolNameFromCapabilityId(selection.id));
  return undefined;
}

/** Sections that left System › Runtime: backups are beside Health, the server's own details on Diagnostics. */
const MOVED_RUNTIME_SECTIONS: Readonly<Record<string, string>> = {
  "#ops-runtime-backups": "/system#ops-runtime-backups",
  "#ops-runtime-posture": "/system/diagnostics#runtime-server",
  "#ops-runtime-recovery": "/system/diagnostics#runtime-server",
  "#ops-runtime-handoff": "/system/diagnostics#runtime-server",
  "#runtime-server": "/system/diagnostics#runtime-server",
};

/** The hashes and section paths of the retired Settings › Connections, by where each lives now. */
const RETIRED_CONNECTIONS_HOMES: Readonly<Record<string, string>> = {
  "mcp-servers": connectorSetupHref("mcp"),
  mcp: connectorSetupHref("mcp"),
  "integration-connections": connectorSetupHref("integrations"),
  integrations: connectorSetupHref("integrations"),
  "web-search": connectorSetupHref("web-search"),
  channels: channelAdvancedSetupHref(),
  // Capabilities › Plugins replaces the add-ons (capability packs) section.
  addons: PLUGINS_HREF,
};

/**
 * Where an address of a retired Settings section lives now, as a path with its hash, or undefined for any other
 * Settings address. Bookmarks and sign-ins that were under way keep working: a provider's sign-in return keeps its
 * fragment and lands on Capabilities › Connectors › Advanced setup, which hands it back. Any other hash of the retired
 * Settings › Connections (2026-10-30), or none, opens Advanced setup on its first section. `/settings/channels`,
 * `/settings/mcp`, `/settings/integrations` and `/settings/web-search` follow their sections. The add-ons section,
 * at `/settings/addons`, `/settings/advanced#addons` or `/settings/connections#addons`, opens Capabilities › Plugins.
 */
function retiredSettingsAddress(section: string, hash: string): string | undefined {
  if (section === "connections") {
    if (isMcpOAuthReturnFragment(hash) || isGoogleOAuthReturnFragment(hash)) return `${CONNECTOR_SETUP_PATH}#${hash}`;
    return (
      (Object.hasOwn(RETIRED_CONNECTIONS_HOMES, hash) ? RETIRED_CONNECTIONS_HOMES[hash] : undefined) ??
      CONNECTOR_SETUP_PATH
    );
  }
  // Advanced's other sections stay on Settings.
  if (section === "advanced") return hash === "addons" ? PLUGINS_HREF : undefined;
  return Object.hasOwn(RETIRED_CONNECTIONS_HOMES, section) ? RETIRED_CONNECTIONS_HOMES[section] : undefined;
}

/** Conversation publication follows route coverage, including root/alias entries, but never Projects. */
export function isCockpitConversationLocation(input: string): boolean {
  const resolution = resolveCockpitCompatibility(input);
  if (resolution.kind !== "native") return false;
  const route = parseCockpitLocation(new URL(resolution.href, "http://cockpit.invalid").pathname);
  return route.area === "chat" && route.rest.length === 0;
}

/**
 * Any Messaging view (`/chat/messaging/…`: a channel's page, the add-channel picker, a channel's setup or its key
 * change): a native Chat view that is not a conversation, so a retained conversation selection never takes the
 * address over from it.
 */
export function isChannelPageLocation(input: string): boolean {
  const resolution = resolveCockpitCompatibility(input);
  if (resolution.kind !== "native") return false;
  const route = parseCockpitLocation(new URL(resolution.href, "http://cockpit.invalid").pathname);
  return route.area === "chat" && messagingView(route.rest) !== null;
}

/** A record id a native path may carry: no surrounding whitespace and no control characters. */
export function validApprovalRecordId(value: string): boolean {
  if (!value || value.trim() !== value) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}
/** Coverage, not the permissive Classic parser, decides whether a Cockpit view exists. */
export function resolveCockpitCompatibility(input: string): CockpitResolution {
  if (!input.startsWith("/") || input.startsWith("//") || input.includes("\\")) return { kind: "missing" };
  const url = new URL(input, "http://cockpit.invalid");
  const classic = (): CockpitResolution => {
    const fallback = new URL(url);
    fallback.searchParams.set("shell", "classic");
    return {
      kind: "classic",
      href: fallback.pathname + fallback.search + fallback.hash,
      label: "Open the classic view",
    };
  };
  if (url.searchParams.get("shell") === "classic") return classic();
  if (input.startsWith("/inbox/approvals/") && !url.pathname.startsWith("/inbox/approvals/"))
    return { kind: "missing" };
  // Only root legacy routing parameters are Classic inputs. Native URLs own their query state.
  if (url.pathname === "/" && ["tab", "space", "page", "surface"].some((key) => url.searchParams.has(key))) {
    const route = adaptLegacyUrl(url);
    if (!route) return { kind: "missing" };
    if (route.area === "chat") {
      const tab = url.searchParams.get("tab")?.trim().toLowerCase();
      const surface = url.searchParams.get("surface");
      const knownChat = tab && ["chat", "dashboard", "assembly"].includes(tab);
      const knownSurface =
        !tab &&
        (!surface || ["chat", "cowork", "code"].includes(surface)) &&
        ((url.searchParams.get("space") === "operate" && url.searchParams.get("page") === "surface") ||
          (!url.searchParams.has("space") && !url.searchParams.has("page") && Boolean(surface)));
      if (!knownChat && !knownSurface) return { kind: "missing" };
    }
    const canonical = new URL(buildAppHref(route), url);
    url.pathname = canonical.pathname;
    for (const key of ["tab", "space", "page", "surface"]) url.searchParams.delete(key);
    canonical.searchParams.forEach((value, key) => {
      if (!url.searchParams.has(key)) url.searchParams.set(key, value);
    });
  }
  const parts = url.pathname.split("/").filter(Boolean);
  const [area, section] = parts;
  const native = (path?: string): CockpitResolution => {
    if (path) url.pathname = path;
    if (url.pathname.replace(/\/+$/, "") === "/system/runtime" && Object.hasOwn(MOVED_RUNTIME_SECTIONS, url.hash)) {
      const moved = new URL(MOVED_RUNTIME_SECTIONS[url.hash]!, url);
      url.pathname = moved.pathname;
      url.hash = moved.hash;
    }
    return { kind: "native", href: url.pathname + url.search + url.hash };
  };
  if (
    area === "settings" &&
    section === "onboarding" &&
    parts.length === 2 &&
    url.searchParams.get("view") === "llamacpp"
  ) {
    url.hash = "local-ai";
    return native("/settings/models");
  }
  if (!area || (area === "chat" && parts.length === 1)) return native();
  // The retired Cowork workspace page was Chat under another name: it resolves exactly as /cowork does.
  const coworkWorkspace = area === "cowork" && parts.length === 2 && section === "workspace";
  if ((area === "cowork" || area === "code") && (parts.length === 1 || coworkWorkspace)) {
    if (coworkWorkspace) url.pathname = "/cowork";
    const route = parseAppRoute(url);
    return native(new URL(buildAppHref(route), url).pathname);
  }
  if (area === "cowork" && parts.length === 2 && coworkWorkViews.has(section!)) return native("/work");
  let linkedApprovalId: string | undefined;
  if (area === "inbox" && section === "approvals" && parts.length === 3) {
    if (url.pathname !== "/inbox/approvals/" + parts[2]) return { kind: "missing" };
    try {
      linkedApprovalId = decodeURIComponent(parts[2]!);
    } catch {
      return { kind: "missing" };
    }
  }
  if (
    (area === "inbox" && parts.length === 1) ||
    (area === "ops" && section === "approvals" && parts.length === 2) ||
    linkedApprovalId !== undefined
  ) {
    const approvalIds = url.searchParams.getAll("approvalId");
    const approvalId = linkedApprovalId ?? approvalIds[0];
    if (approvalId !== undefined && (!validApprovalRecordId(approvalId) || approvalIds.some((id) => id !== approvalId)))
      return { kind: "missing" };
    if (linkedApprovalId !== undefined) url.searchParams.set("approvalId", linkedApprovalId);
    const view = url.searchParams.get("view");
    const historyView = url.searchParams.get("historyView");
    if (
      (view && !["pending", "history", "all", "recovery", "approved", "rejected", "edited"].includes(view)) ||
      (historyView && !["pending", "all", "recovery", "approved", "rejected", "edited"].includes(historyView))
    )
      return { kind: "missing" };
    return native("/inbox");
  }
  // SH-35: the component gallery is a development and verification fixture, never part of a shipped cockpit.
  if (area === "__gallery" && parts.length === 1) return isDevDiagnosticsEnabled() ? native() : { kind: "missing" };
  if (area === "system" && (parts.length === 1 || (parts.length === 2 && systemViews.has(section!)))) return native();
  if (area === "system" && section === "spend" && parts.length === 3 && parts[2] === "details") return native();
  if (area === "system" && section === "dashboards" && parts.length === 3) return native();
  if (
    area === "system" &&
    section === "runtime" &&
    parts.length === 3 &&
    ["diagnostics", "workers"].includes(parts[2]!)
  )
    return native();
  if (
    area === "work" &&
    (parts.length === 1 ||
      (parts.length === 2 && ["board", "history", "schedules", "kanban", "archive", "automation"].includes(section!)) ||
      (parts.length === 3 && ["tasks", "runs"].includes(section!)))
  )
    return native();
  if (area === "scripts" && parts.length === 1) return native();
  if (area === "agents" && parts.length === 1) return native();
  if (area === "library") {
    // Notes are UUID-owned records. Keep malformed resource suffixes unavailable.
    if (
      section === "notes" &&
      parts.length === 3 &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(parts[2]!)
    ) {
      url.searchParams.set("noteId", parts[2]!);
      return native("/library/notes");
    }
    // Agents became an area of its own. The query it reads is the one the old page used, so it travels whole.
    if (parts.length === 2 && section === "agents") return native("/agents");
    // Classic's catalog, reached from Suggested skills and tools, goes back there.
    if (parts.length === 2 && section === "capabilities" && url.searchParams.get("view") === "shared") {
      url.searchParams.delete("view");
      return native("/library/shared");
    }
    // Skills and tools moved to the Capabilities area. The catalog filters and the fragment mean nothing there; the
    // workspace and the shell keep travelling. (An explicit Classic rollback returned earlier and stays on the Library.)
    const moved = capabilitiesAddressFor(parts, url);
    if (moved) {
      for (const key of libraryCatalogFilterParams) url.searchParams.delete(key);
      url.hash = "";
      const target = new URL(moved, url);
      target.searchParams.forEach((value, key) => url.searchParams.set(key, value));
      return native(target.pathname);
    }
    if (parts.length === 1 || (parts.length === 2 && libraryViews.has(section!))) return native();
    const catalog = readCatalogLocation(parts.slice(1), url.search);
    if (!catalog.invalidSelection && catalog.selection !== null && Object.hasOwn(catalogKinds, catalog.selection.kind))
      return native();
  }
  if (
    area === "capabilities" &&
    (parts.length === 1 ||
      (parts.length === 2 && capabilitiesViews.has(section!)) ||
      url.pathname === CONNECTOR_SETUP_PATH)
  )
    return native();
  const retired =
    area === "settings" && parts.length === 2 ? retiredSettingsAddress(section!, url.hash.slice(1)) : undefined;
  if (retired) {
    const target = new URL(retired, url);
    // The page's own query (a channel to set up, the workspace, the shell) travels; the hash is the new home's.
    target.searchParams.forEach((value, key) => url.searchParams.set(key, value));
    url.hash = target.hash;
    return native(target.pathname);
  }
  if (
    area === "settings" &&
    (parts.length === 1 ||
      (parts.length === 2 &&
        (section === "first-run" ||
          settings.some((page) => page.id === section || page.entries.some((entry) => entry.section === section)))))
  )
    return native();
  // Browser sessions keep their separate grant and state owner.
  if (
    area === "ops" &&
    section === "sessions" &&
    parts.length === 2 &&
    url.searchParams.get("view") === "browser-sessions"
  ) {
    url.searchParams.delete("view");
    return native("/system/browser-sessions");
  }
  // Only an explicit overview rollback marker selects this fixed native view. Legacy Costs keeps its full owner.
  const returnViews = url.searchParams.getAll("cockpitReturnView");
  if (url.pathname === "/ops/costs" && returnViews.length === 1 && returnViews[0] === "spend-overview") {
    url.searchParams.delete("cockpitReturnView");
    return native("/system/spend");
  }
  // A run link (Inbox run recovery, delegated runs) opens that run in Work; a runtime section anchor stays in System.
  const runId = url.searchParams.get("runId");
  if (
    area === "ops" &&
    section === "runtime" &&
    parts.length === 2 &&
    runId &&
    !url.hash &&
    validApprovalRecordId(runId)
  ) {
    url.searchParams.delete("runId");
    return native(`/work/runs/${encodeURIComponent(runId)}`);
  }
  // Ops was split into System (evidence) and Work (execution); its root opens the System overview.
  if (area === "ops" && parts.length === 1) return native("/system");
  if (area === "ops" && parts.length === 2 && section && opsNative[section]) {
    return native(opsNative[section]);
  }
  if (area === "chat" && section === "projects" && (parts.length <= 3 || parts[3] === "reviews")) return native();
  // Messaging views (a channel's page, the add-channel picker, a channel's setup) are Chat's own and never a
  // conversation (see isChannelPageLocation).
  if (area === "chat" && messagingView(parts.slice(1)) !== null) return native();
  if (area === "projects" && parts.length <= 2)
    return native(
      `/chat/projects${section ? `/${section}` : url.searchParams.get("projectId") ? `/${encodeURIComponent(url.searchParams.get("projectId")!)}` : ""}`,
    );
  // Every rail destination has a native owner; Classic is reached only through the explicit `?shell=classic` rollback.
  return { kind: "missing" };
}

/** Internal owner projections are continuations, not an operator's explicit layout choice.
 * Caller/record authority remains with the destination; navigation alone cannot approve an action.
 */
export function resolveCockpitContinuation(
  input: string,
  context: { search?: string; hash?: string; workspaceId?: string } = {},
): CockpitResolution {
  if (!input.startsWith("/") || input.startsWith("//") || /[\\\r\n]/u.test(input)) return { kind: "missing" };
  try {
    const url = new URL(input, "http://cockpit.invalid");
    const rawPath = input.split(/[?#]/u, 1)[0]!;
    if (url.origin !== "http://cockpit.invalid" || url.pathname !== rawPath) return { kind: "missing" };
    const carried = new URLSearchParams(context.search);
    for (const key of new Set(carried.keys())) {
      if (key === "shell" || key === "shellScope" || url.searchParams.has(key)) continue;
      for (const value of carried.getAll(key)) url.searchParams.append(key, value);
    }
    if (context.workspaceId !== undefined) {
      if (!context.workspaceId) return { kind: "missing" };
      url.searchParams.set("workspaceId", context.workspaceId);
    }
    if (!input.includes("#") && context.hash) url.hash = context.hash;
    url.searchParams.set("shell", "cockpit");
    url.searchParams.delete("shellScope");
    return resolveCockpitCompatibility(rawPath + url.search + url.hash);
  } catch {
    return { kind: "missing" };
  }
}
