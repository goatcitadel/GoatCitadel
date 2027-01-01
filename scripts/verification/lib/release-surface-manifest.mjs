import { COCKPIT_VISUAL_MANIFEST } from "./cockpit-visual-manifest.mjs";

/*
 * Legacy `RELEASE_SURFACE_MANIFEST` was retired in Track D Phase 3 alongside
 * the on-disk `apps/mission-control/` source. The Mission Control Next
 * shell retains separate Cockpit launch and Classic rollback coverage.
 */

export const RELEASE_SURFACE_VARIANTS = [
  {
    slug: "desktop-dark",
    viewport: { width: 1440, height: 1024 },
    colorScheme: "dark",
    themeQuery: "",
  },
  {
    slug: "desktop-light",
    viewport: { width: 1440, height: 1024 },
    colorScheme: "light",
    themeQuery: "theme=light",
  },
  /*
   * Laptop captures the typical 13-14" panel where the threaded surface still
   * runs the full three-column stage but at noticeably tighter widths.
   */
  {
    slug: "laptop-dark",
    viewport: { width: 1280, height: 800 },
    colorScheme: "dark",
    themeQuery: "",
  },
  {
    slug: "laptop-light",
    viewport: { width: 1280, height: 800 },
    colorScheme: "light",
    themeQuery: "theme=light",
  },
  /*
   * Desktop-narrow sits just below the 1180px useMediaQuery boundary in
   * ThreadedSurfacePage and the 1360px stage-collapse breakpoint in
   * threaded-surface.css; this is where the compact-layout class kicks in.
   */
  {
    slug: "desktop-narrow-dark",
    viewport: { width: 1179, height: 900 },
    colorScheme: "dark",
    themeQuery: "",
  },
  {
    slug: "desktop-narrow-light",
    viewport: { width: 1179, height: 900 },
    colorScheme: "light",
    themeQuery: "theme=light",
  },
  {
    slug: "mobile-dark",
    viewport: { width: 390, height: 844 },
    colorScheme: "dark",
    themeQuery: "",
  },
  {
    slug: "mobile-light",
    viewport: { width: 390, height: 844 },
    colorScheme: "light",
    themeQuery: "theme=light",
  },
];

export const NEXT_RELEASE_SURFACE_STATUS_BY_SLUG = {
  chat: "ship",
  projects: "ship",
  "library-agents": "ship",
  "library-skills": "ship",
  "library-capabilities": "ship",
  "library-memory": "ship",
  "library-journey": "experimental",
  "library-knowledge": "ship",
  "library-notes": "ship",
  "library-communications": "ship",
  "library-files": "ship",
  "library-artifacts": "ship",
  "library-prompt-packs": "ship",
  "library-curator": "experimental",
  "library-citadel": "ship",
  "library-citadel-overview": "ship",
  "library-citadel-wards": "ship",
  "library-citadel-council": "ship",
  "library-citadel-blueprint": "ship",
  "library-citadel-vault": "experimental",
  "ops-boards": "ship",
  "ops-activity": "ship",
  "ops-sessions": "ship",
  "ops-schedules": "ship",
  "ops-improvement": "experimental",
  "ops-notifications": "ship",
  "ops-approvals": "ship",
  "ops-costs": "ship",
  "ops-quality": "ship",
  "ops-runtime": "ship",
  "ops-diagnostics": "ship",
  "ops-kanban": "experimental",
  "settings-general": "ship",
  "settings-onboarding": "ship",
  "settings-providers": "ship",
  "settings-personalities": "experimental",
  "settings-access": "ship",
  "settings-permissions": "ship",
  "settings-trust-policy": "ship",
  "settings-runtime": "ship",
  "settings-local-ai": "ship",
  "settings-memory": "ship",
  "settings-workspaces": "ship",
  "settings-budget": "ship",
  "settings-integrations": "ship",
  "settings-channels": "ship",
  "settings-mcp": "ship",
  "settings-web-search": "ship",
  "settings-tools": "ship",
  "settings-hooks": "ship",
};

export const NEXT_RELEASE_SURFACE_MANIFEST = withReleaseSurfaceStatus([
  {
    slug: "chat",
    href: "/chat",
    readySelector: '.mc-next-threaded-surface[data-mode="chat"]',
    expectedArea: "chat",
    expectedSection: "root",
    fixtureSessionKey: "approval",
  },
  {
    slug: "projects",
    href: "/projects",
    readySelector: ".mc-next-native-projects-grid",
    expectedArea: "projects",
    expectedSection: "root",
    fixtureProjectKey: "primary",
    interaction: "open-inspector",
  },
  {
    slug: "library-agents",
    href: "/library/agents",
    readyText: "Agents",
    expectedArea: "library",
    expectedSection: "agents",
    interaction: "open-inspector",
  },
  {
    slug: "library-skills",
    href: "/library/skills",
    readyText: "Skills",
    expectedArea: "library",
    expectedSection: "skills",
    interaction: "open-inspector",
  },
  {
    slug: "library-capabilities",
    href: "/library/capabilities",
    readyText: "Capability browser",
    expectedArea: "library",
    expectedSection: "capabilities",
    interaction: "open-inspector",
  },
  {
    slug: "library-memory",
    href: "/library/memory",
    readyText: "Memory items",
    expectedArea: "library",
    expectedSection: "memory",
    interaction: "open-inspector",
  },
  {
    slug: "library-journey",
    href: "/library/journey",
    readyText: "Journey timeline",
    expectedArea: "library",
    expectedSection: "journey",
    interaction: "open-inspector",
  },
  {
    slug: "library-knowledge",
    href: "/library/knowledge",
    readyText: "Knowledge sources",
    expectedArea: "library",
    expectedSection: "knowledge",
    interaction: "open-inspector",
  },
  {
    slug: "library-notes",
    href: "/library/notes",
    readyText: "Notes",
    expectedArea: "library",
    expectedSection: "notes",
    interaction: "open-inspector",
  },
  {
    slug: "library-communications",
    href: "/library/communications",
    readyText: "Communications",
    expectedArea: "library",
    expectedSection: "communications",
    interaction: "open-inspector",
  },
  {
    slug: "library-files",
    href: "/library/files",
    readySelector: ".mc-next-directory-page",
    expectedArea: "library",
    expectedSection: "files",
    interaction: "open-inspector",
  },
  {
    slug: "library-artifacts",
    href: "/library/artifacts",
    readyText: "Generated artifacts",
    expectedArea: "library",
    expectedSection: "artifacts",
    interaction: "open-inspector",
  },
  {
    slug: "library-prompt-packs",
    href: "/library/prompt-packs",
    readySelector: ".mc-pp-layout",
    expectedArea: "library",
    expectedSection: "prompt-packs",
    interaction: "open-inspector",
  },
  {
    slug: "library-curator",
    href: "/library/curator",
    readyText: "Skill Curator",
    expectedArea: "library",
    expectedSection: "curator",
    interaction: "open-inspector",
  },
  {
    slug: "library-citadel",
    href: "/library/citadel",
    readyText: "Citadel setup",
    expectedArea: "library",
    expectedSection: "citadel",
    interaction: "open-inspector",
  },
  {
    slug: "library-citadel-overview",
    href: "/library/citadel-overview",
    readyText: "Charter",
    expectedArea: "library",
    expectedSection: "citadel-overview",
    interaction: "open-inspector",
  },
  {
    slug: "library-citadel-wards",
    href: "/library/citadel-wards",
    readyText: "Active Wards",
    expectedArea: "library",
    expectedSection: "citadel-wards",
    interaction: "open-inspector",
  },
  {
    slug: "library-citadel-council",
    href: "/library/citadel-council",
    readyText: "Seated agents",
    expectedArea: "library",
    expectedSection: "citadel-council",
    interaction: "open-inspector",
  },
  {
    slug: "library-citadel-blueprint",
    href: "/library/citadel-blueprint",
    readyText: "Export",
    expectedArea: "library",
    expectedSection: "citadel-blueprint",
    interaction: "open-inspector",
  },
  {
    slug: "library-citadel-vault",
    href: "/library/citadel-vault",
    readyText: "Stored secrets",
    expectedArea: "library",
    expectedSection: "citadel-vault",
    interaction: "open-inspector",
  },
  {
    slug: "ops-boards",
    href: "/ops/boards",
    readyText: "Verification command board",
    expectedArea: "ops",
    expectedSection: "boards",
    interaction: "open-inspector",
  },
  {
    slug: "ops-activity",
    href: "/ops/activity",
    readyText: "Activity feed",
    expectedArea: "ops",
    expectedSection: "activity",
    interaction: "open-inspector",
  },
  {
    slug: "ops-sessions",
    href: "/ops/sessions",
    readyText: "Sessions",
    expectedArea: "ops",
    expectedSection: "sessions",
    interaction: "open-inspector",
  },
  {
    slug: "ops-schedules",
    href: "/ops/schedules",
    readySelector: ".mc-next-directory-page",
    expectedArea: "ops",
    expectedSection: "schedules",
    interaction: "open-inspector",
  },
  {
    slug: "ops-improvement",
    href: "/ops/improvement",
    readyText: "Improvement",
    expectedArea: "ops",
    expectedSection: "improvement",
    interaction: "open-inspector",
  },
  {
    slug: "ops-notifications",
    href: "/ops/notifications",
    readyText: "Notification signals",
    expectedArea: "ops",
    expectedSection: "notifications",
    interaction: "open-inspector",
  },
  {
    slug: "ops-approvals",
    href: "/ops/approvals",
    readySelector: ".mc-next-approvals-toolbar",
    expectedArea: "ops",
    expectedSection: "approvals",
    fixtureApprovalKey: "primary",
    interaction: "open-inspector",
  },
  {
    slug: "ops-costs",
    href: "/ops/costs",
    readyText: "Costs",
    expectedArea: "ops",
    expectedSection: "costs",
    interaction: "open-inspector",
  },
  {
    slug: "ops-quality",
    href: "/ops/quality",
    readyText: "Quality Dashboard",
    expectedArea: "ops",
    expectedSection: "quality",
    interaction: "open-inspector",
  },
  {
    slug: "ops-runtime",
    href: "/ops/runtime",
    readyText: "Services",
    expectedArea: "ops",
    expectedSection: "runtime",
    interaction: "open-inspector",
  },
  {
    slug: "ops-diagnostics",
    href: "/ops/diagnostics",
    readyText: "Diagnostics directory",
    expectedArea: "ops",
    expectedSection: "diagnostics",
    interaction: "open-inspector",
  },
  {
    slug: "ops-kanban",
    href: "/ops/kanban",
    readySelector: ".mc-next-kanban-board",
    expectedArea: "ops",
    expectedSection: "kanban",
    interaction: "open-inspector",
  },
  {
    slug: "settings-general",
    href: "/settings/general",
    readyText: "General",
    expectedArea: "settings",
    expectedSection: "general",
    interaction: "open-inspector",
  },
  {
    slug: "settings-onboarding",
    href: "/settings/onboarding",
    readyText: "Start Here",
    expectedArea: "settings",
    expectedSection: "onboarding",
    interaction: "open-inspector",
  },
  {
    slug: "settings-providers",
    href: "/settings/providers",
    readyText: "Providers",
    expectedArea: "settings",
    expectedSection: "providers",
    interaction: "open-inspector",
  },
  {
    slug: "settings-personalities",
    href: "/settings/personalities",
    readyText: "Personalities",
    expectedArea: "settings",
    expectedSection: "personalities",
    interaction: "open-inspector",
  },
  {
    slug: "settings-access",
    href: "/settings/access",
    readyText: "Access",
    expectedArea: "settings",
    expectedSection: "access",
    interaction: "open-inspector",
  },
  {
    slug: "settings-permissions",
    href: "/settings/permissions",
    readyText: "Permission profiles",
    expectedArea: "settings",
    expectedSection: "permissions",
    interaction: "open-inspector",
  },
  {
    slug: "settings-trust-policy",
    href: "/settings/trust-policy",
    readyText: "Trust & Policy",
    expectedArea: "settings",
    expectedSection: "trust-policy",
    interaction: "open-inspector",
  },
  {
    slug: "settings-runtime",
    href: "/settings/runtime",
    readyText: "Runtime posture",
    expectedArea: "settings",
    expectedSection: "runtime",
    interaction: "open-inspector",
  },
  {
    slug: "settings-local-ai",
    href: "/settings/local-ai",
    readyText: "Hardware readiness",
    expectedArea: "settings",
    expectedSection: "local-ai",
    interaction: "open-inspector",
  },
  {
    slug: "settings-memory",
    href: "/settings/memory",
    readyText: "Memory",
    expectedArea: "settings",
    expectedSection: "memory",
    interaction: "open-inspector",
  },
  {
    slug: "settings-workspaces",
    href: "/settings/workspaces",
    readyText: "Workspaces",
    expectedArea: "settings",
    expectedSection: "workspaces",
    interaction: "open-inspector",
  },
  {
    slug: "settings-budget",
    href: "/settings/budget",
    readyText: "Budget mode",
    expectedArea: "settings",
    expectedSection: "budget",
    interaction: "open-inspector",
  },
  {
    slug: "settings-integrations",
    href: "/settings/integrations",
    readyText: "Integrations",
    expectedArea: "settings",
    expectedSection: "integrations",
    interaction: "open-inspector",
  },
  {
    slug: "settings-channels",
    href: "/settings/channels",
    readyText: "Channels",
    expectedArea: "settings",
    expectedSection: "channels",
    interaction: "open-inspector",
  },
  {
    slug: "settings-mcp",
    href: "/settings/mcp",
    readyText: "MCP",
    expectedArea: "settings",
    expectedSection: "mcp",
    interaction: "open-inspector",
  },
  {
    slug: "settings-web-search",
    href: "/settings/web-search",
    readyText: "Web & Search",
    expectedArea: "settings",
    expectedSection: "web-search",
    interaction: "open-inspector",
  },
  {
    slug: "settings-tools",
    href: "/settings/tools",
    readyText: "Tool catalog",
    expectedArea: "settings",
    expectedSection: "tools",
    interaction: "open-inspector",
  },
  {
    slug: "settings-hooks",
    href: "/settings/hooks",
    readyText: "Hooks",
    expectedArea: "settings",
    expectedSection: "hooks",
    interaction: "open-inspector",
  },
]);

/*
 * Visual-only scenario variants for canonical routes. These do not register a
 * new canonical surface; they capture additional visual states (pending
 * approval, pending user input, etc.) of an existing canonical route by URL
 * flag and fixture-session-key binding. The fields mirror the canonical
 * manifest shape so the visual-regression lane can iterate both lists
 * uniformly.
 */
export const NEXT_VISUAL_SCENARIO_MANIFEST = [
  {
    slug: "chat-composer-palette",
    href: "/chat",
    readySelector: '.mc-next-threaded-surface[data-mode="chat"]',
    expectedArea: "chat",
    expectedSection: "root",
    fixtureSessionKey: "approval",
    visualState: "composer-palette",
  },
  {
    slug: "chat-pending-approval",
    href: "/chat?vr-blocked=1",
    readySelector: '.mc-next-thread-blocking-prompt[data-blocker-kind="approval"]',
    expectedArea: "chat",
    expectedSection: "root",
    interaction: "open-inspector",
    fixtureSessionKey: "approval",
  },
  {
    slug: "chat-pending-user-input",
    href: "/chat?vr-blocked=1",
    readySelector: '.mc-next-thread-blocking-prompt[data-blocker-kind="user-input"]',
    expectedArea: "chat",
    expectedSection: "root",
    interaction: "open-inspector",
    fixtureSessionKey: "userInput",
  },
];

export const NEXT_VISUAL_REGRESSION_MANIFEST = [
  ...[...NEXT_RELEASE_SURFACE_MANIFEST, ...NEXT_VISUAL_SCENARIO_MANIFEST].map((route) => ({
    ...route,
    shell: "classic",
  })),
  ...COCKPIT_VISUAL_MANIFEST,
];

// Stable Cockpit owner paths. Root aliases and record-specific links resolve through the Cockpit router.
export const COCKPIT_RELEASE_SURFACE_STATUS_BY_PATH = {
  "/chat": "ship",
  "/chat/projects": "ship",
  "/chat/messaging/add": "ship",
  "/chat/messaging/advanced": "ship",
  "/inbox": "ship",
  "/work": "ship",
  "/work/history": "ship",
  "/work/schedules": "ship",
  "/work/archive": "ship",
  "/work/automation": "ship",
  "/work/kanban": "experimental",
  "/capabilities/skills": "ship",
  "/capabilities/plugins": "ship",
  "/capabilities/connectors": "ship",
  "/capabilities/connectors/advanced": "ship",
  "/capabilities/tools": "ship",
  "/library": "ship",
  "/library/shared": "ship",
  "/library/memory": "ship",
  "/library/notes": "ship",
  "/library/files": "ship",
  "/library/artifacts": "ship",
  "/library/agents": "ship",
  "/agents": "ship",
  "/library/knowledge": "ship",
  "/library/communications": "ship",
  "/library/prompt-packs": "ship",
  "/library/journey": "experimental",
  "/library/curator": "experimental",
  "/library/citadel": "ship",
  "/library/citadel-overview": "ship",
  "/library/citadel-blueprint": "ship",
  "/library/citadel-wards": "ship",
  "/library/citadel-council": "ship",
  "/library/citadel-vault": "experimental",
  "/scripts": "ship",
  "/system": "ship",
  "/system/runtime": "ship",
  "/system/runtime/workers": "experimental",
  "/system/spend": "ship",
  "/system/spend/details": "ship",
  "/system/quality": "ship",
  "/system/diagnostics": "ship",
  "/system/activity": "ship",
  "/system/sessions": "ship",
  "/system/dashboards": "ship",
  "/system/browser-sessions": "ship",
  "/system/improvement": "experimental",
  "/system/repairs": "experimental",
  "/settings/general": "ship",
  "/settings/models": "ship",
  "/settings/safety": "ship",
  "/settings/citadel": "ship",
  "/settings/access": "ship",
  "/settings/advanced": "ship",
  "/settings/first-run": "ship",
};

// These launch checks add browser behavior without changing visual baseline coverage.
export const COCKPIT_BEHAVIOR_MANIFEST = [
  {
    slug: "cockpit-capabilities-skills",
    href: "/capabilities/skills",
    readyText: "Skills",
    readySelector: '#main-content [role="tablist"][aria-label="Skills view"]',
  },
  {
    slug: "cockpit-capabilities-plugins",
    href: "/capabilities/plugins",
    readyText: "Plugins",
    readySelector: '#main-content [role="search"] input',
  },
  {
    slug: "cockpit-capabilities-connectors",
    href: "/capabilities/connectors",
    readyText: "Connectors",
    readySelector: '#main-content [role="search"] input',
  },
  {
    slug: "cockpit-capabilities-connectors-advanced",
    href: "/capabilities/connectors/advanced",
    readyText: "Advanced setup",
    readySelector: '#main-content [role="tablist"][aria-label="Advanced setup sections"]',
  },
  {
    slug: "cockpit-capabilities-tools",
    href: "/capabilities/tools",
    readyText: "Tools",
    readySelector: '#main-content [role="search"] input',
  },
  {
    slug: "cockpit-scripts",
    href: "/scripts",
    readyText: "Scripts",
    readySelector: '#main-content section[aria-label="Scripts"] input[type="search"]',
  },
].map((route) => ({
  ...route,
  shell: "cockpit",
  releaseStatus: COCKPIT_RELEASE_SURFACE_STATUS_BY_PATH[route.href],
}));

export const NEXT_LEGACY_REDIRECT_MANIFEST = [
  { slug: "legacy-tab-chat", href: "/?tab=chat&surface=chat", expectedPath: "/chat" },
  {
    slug: "legacy-tab-assembly",
    href: "/?tab=assembly",
    expectedPath: "/chat",
    targetHref: "/chat",
  },
  { slug: "legacy-tab-tasks", href: "/?tab=tasks", expectedPath: "/ops/kanban", interaction: "open-inspector" },
  { slug: "legacy-tab-board", href: "/?tab=herd-live", expectedPath: "/ops/kanban", interaction: "open-inspector" },
  { slug: "legacy-surface-chat", href: "/?surface=chat", expectedPath: "/chat" },
  {
    slug: "legacy-surface-cowork",
    href: "/?surface=cowork",
    expectedPath: "/chat",
    targetHref: "/chat",
  },
  {
    slug: "legacy-surface-code",
    href: "/?surface=code",
    expectedPath: "/chat",
    targetHref: "/chat",
  },
  {
    slug: "legacy-space-code",
    href: "/?space=operate&page=surface&surface=code",
    expectedPath: "/chat",
    targetHref: "/chat",
  },
  {
    slug: "legacy-space-activity",
    href: "/?space=observe&page=activity&tab=activity",
    expectedPath: "/ops/activity",
    interaction: "open-inspector",
  },
  {
    slug: "legacy-space-scheduler",
    href: "/?space=observe&page=activity&tab=scheduler",
    expectedPath: "/ops/schedules",
    interaction: "open-inspector",
  },
  {
    slug: "legacy-space-improvement",
    href: "/?space=observe&page=activity&tab=improvement",
    expectedPath: "/ops/improvement",
    interaction: "open-inspector",
  },
  {
    slug: "legacy-space-memory",
    href: "/?space=observe&page=artifacts&tab=memory",
    expectedPath: "/library/memory",
    interaction: "open-inspector",
  },
  {
    slug: "legacy-space-artifacts",
    href: "/?space=observe&page=artifacts&tab=generated",
    expectedPath: "/library/artifacts",
    interaction: "open-inspector",
  },
  {
    slug: "legacy-space-quality",
    href: "/?space=observe&page=quality",
    expectedPath: "/ops/quality",
    interaction: "open-inspector",
  },
  {
    slug: "legacy-space-settings-runtime",
    href: "/?space=configure&page=settings&tab=runtime",
    expectedPath: "/settings/runtime",
    interaction: "open-inspector",
  },
  {
    slug: "legacy-space-settings-permissions",
    href: "/?space=configure&page=settings&tab=permissions",
    expectedPath: "/settings/permissions",
    interaction: "open-inspector",
  },
  {
    slug: "legacy-space-settings-workspaces",
    href: "/?space=configure&page=settings&tab=workspaces",
    expectedPath: "/settings/workspaces",
    interaction: "open-inspector",
  },
  {
    slug: "legacy-space-channels",
    href: "/?space=configure&page=integrations&tab=channels",
    expectedPath: "/settings/channels",
    interaction: "open-inspector",
  },
  {
    slug: "legacy-space-mcp",
    href: "/?space=configure&page=integrations&tab=mcp",
    expectedPath: "/settings/mcp",
    interaction: "open-inspector",
  },
  {
    slug: "legacy-space-skills",
    href: "/?space=configure&page=agents&tab=skills",
    expectedPath: "/library/skills",
    interaction: "open-inspector",
  },
];

/**
 * Direct path compatibility is release-bearing browser behavior, but it is not
 * part of the frozen 20-entry legacy query-input manifest above. Keep these
 * paths independently counted so adding `/cowork`, `/code`, or the historical
 * Settings safety alias cannot make the query-input invariant look complete by
 * accident.
 */
export const NEXT_DIRECT_COMPATIBILITY_MANIFEST = [
  {
    slug: "direct-cowork",
    href: "/cowork",
    expectedPath: "/chat",
    targetHref: "/chat",
  },
  {
    slug: "direct-code",
    href: "/code",
    expectedPath: "/chat",
    targetHref: "/chat",
  },
  {
    slug: "direct-settings-safety",
    href: "/settings/safety",
    expectedPath: "/settings/permissions",
    targetHref: "/settings/permissions",
    interaction: "open-inspector",
  },
];

function withReleaseSurfaceStatus(routes) {
  return routes.map((route) => ({
    ...route,
    releaseStatus: NEXT_RELEASE_SURFACE_STATUS_BY_SLUG[route.slug] ?? "hide",
  }));
}

export const CURRENT_SHELL_CONTRACT = {
  shellSelector: ".layout-shell",
  chromeSelector: ".shell-bar",
  forbiddenSelector: ".gateway-access-shell",
  loadingSelector: ".shell-page-loading",
};

export const NEXT_SHELL_CONTRACT = {
  shellSelector: ".mc-next-shell",
  chromeSelector: ".mc-next-topbar",
  forbiddenSelector: ".gateway-access-shell",
  loadingSelector: ".mc-next-route-fallback",
};

export function buildVisualBaselineFileName(routeSlug, variantSlug) {
  return `visual-regression-${routeSlug}-${variantSlug}.png`;
}

export function resolveReleaseSurfaceHref(route, variant = {}, fixture = {}) {
  let href = appendQuery(route.href, variant.themeQuery);
  if (route.shell) href = appendQuery(href, `shell=${encodeURIComponent(route.shell)}`);
  for (const [routeKey, fixtureKey, queryKey] of [
    ["fixtureSessionKey", "sessions", "sessionId"],
    ["fixtureProjectKey", "projects", "projectId"],
    ["fixtureApprovalKey", "approvals", "approvalId"],
  ]) {
    const fixtureItemKey = route?.[routeKey];
    const fixtureValue = fixtureItemKey ? fixture?.[fixtureKey]?.[fixtureItemKey] : undefined;
    if (fixtureValue) {
      href = appendQuery(href, `${queryKey}=${encodeURIComponent(fixtureValue)}`);
    }
  }
  return href;
}

export const COCKPIT_SHELL_CONTRACT = {
  shellSelector: '[data-cockpit-ready="true"] #main-content',
  chromeSelector:
    'nav[aria-label="Areas"], nav[aria-label="Areas on small screens"], section[aria-label="First-run setup"]',
  forbiddenSelector: ".gateway-access-shell",
  loadingSelector: '#main-content [aria-busy="true"]',
};

export function resolveShellContract(packageName, shell = "cockpit") {
  if (packageName !== "@goatcitadel/mission-control-next") return CURRENT_SHELL_CONTRACT;
  return shell === "classic" ? NEXT_SHELL_CONTRACT : COCKPIT_SHELL_CONTRACT;
}

export function resolveSurfaceRegressionManifest() {
  return [
    // Exercise the shipped default without a query override or saved shell preference.
    { ...COCKPIT_VISUAL_MANIFEST[0], slug: "cockpit-default-chat", shell: undefined },
    // A capture with a visualState is a visual-only state of a route already listed here, like the classic scenarios.
    ...COCKPIT_VISUAL_MANIFEST.filter((route) => !route.visualState),
    ...COCKPIT_BEHAVIOR_MANIFEST,
    ...NEXT_RELEASE_SURFACE_MANIFEST.map((route) => ({ ...route, shell: "classic" })),
  ];
}

export function resolveVisualRegressionManifest() {
  return NEXT_VISUAL_REGRESSION_MANIFEST;
}

export function resolveVisualRegressionVariants() {
  return RELEASE_SURFACE_VARIANTS;
}

export function resolveVisualBaselineNamespace(packageName) {
  return packageName === "@goatcitadel/mission-control-next" ? "mission-control-next" : "";
}

export function resolveLegacyRedirectManifest(packageName) {
  return packageName === "@goatcitadel/mission-control-next" ? NEXT_LEGACY_REDIRECT_MANIFEST : [];
}

export function resolveDirectCompatibilityManifest(packageName) {
  return packageName === "@goatcitadel/mission-control-next" ? NEXT_DIRECT_COMPATIBILITY_MANIFEST : [];
}

function appendQuery(href, query) {
  if (!query) {
    return href;
  }
  return `${href}${href.includes("?") ? "&" : "?"}${query}`;
}
