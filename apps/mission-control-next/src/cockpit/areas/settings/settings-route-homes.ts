import type { AppRoute, RailGroup, RailItem } from "../../../app/route-model";
import { buildAppHref } from "../../../app/route-address";
import { RAIL_GROUPS, readRouteSectionLabel } from "../../../app/route-navigation-metadata";
import { channelAdvancedSetupHref, connectorSetupHref, type ConnectorSetupSection } from "../../app/routes";

/** The sections Capabilities › Connectors › Advanced setup shows, in its tab order. */
export const CONNECTOR_SETUP_SECTIONS: readonly ConnectorSetupSection[] = ["mcp", "integrations", "web-search"];

type SettingsSection = NonNullable<AppRoute["section"]>;

/**
 * The Cockpit's Settings pages. Settings › Connections was retired (2026-10-30): MCP servers, Integrations and Web &
 * Search moved to Capabilities › Connectors › Advanced setup and Channels to Chat › Messaging › Advanced channel
 * setup. Capability packs were retired; plugins live on Capabilities › Plugins. Classic keeps the shared rail groups.
 * Safety opens on what asks first, so its tools section leads here and only here.
 */
export function cockpitSettingsGroups(): RailGroup[] {
  return (RAIL_GROUPS.settings ?? [])
    .filter((group) => group.id !== "settings-connections")
    .map((group) =>
      group.id === "settings-safety"
        ? { ...group, sections: ["tools", ...group.sections.filter((section) => section !== "tools")] }
        : group,
    );
}

/** A rail section too long for one tab: the tabs it is split into, in order, each with its own address. */
export const SETTINGS_SUBSECTIONS = {
  /** General keeps its own tab, Appearance, in front of this one. */
  general: [{ subsection: "your-work", href: "/settings/general#your-work" }],
  tools: [
    { subsection: "approvals", href: "/settings/safety#approval-mode" },
    { subsection: "errands", href: "/settings/safety#browser-errands" },
    { subsection: "tool-rules", href: "/settings/safety#tool-grants" },
  ],
  runtime: [
    { subsection: "features", href: "/settings/advanced#feature-switches" },
    { subsection: "voice", href: "/settings/advanced#voice-runtime" },
    { subsection: "server", href: "/settings/advanced#managed-runtime" },
  ],
} as const;

export type SettingsSubsection = (typeof SETTINGS_SUBSECTIONS)[keyof typeof SETTINGS_SUBSECTIONS][number]["subsection"];

/** The tabs a section shows: the section itself at its own address, its subsections, or, for General, both. */
export function settingsSectionTabs(
  section: SettingsSection,
  item: Pick<RailItem, "area">,
): readonly { subsection?: SettingsSubsection; href: string }[] {
  if (section === "tools" || section === "runtime") return SETTINGS_SUBSECTIONS[section];
  const own = { href: settingsSectionHref(section, item) };
  return section === "general" ? [own, ...SETTINGS_SUBSECTIONS.general] : [own];
}

export function settingsSectionHref(section: SettingsSection, item: Pick<RailItem, "area">): string {
  return section === "general"
    ? "/settings/general#appearance"
    : section === "providers" || section === "local-ai" || section === "memory"
      ? `/settings/models#${section}`
      : section === "tools"
        ? "/settings/safety#approval-mode"
        : section === "budget"
          ? "/settings/safety#budget-mode"
          : section === "trust-policy"
            ? "/settings/safety#trust-policy"
            : section === "permissions"
              ? "/settings/safety#permission-profile"
              : section === "hooks"
                ? "/settings/safety#hooks"
                : section === "onboarding"
                  ? "/settings/first-run"
                  : section === "personalities"
                    ? "/settings/general#work-personality"
                    : section === "access"
                      ? "/settings/access#device-access"
                      : section === "workspaces"
                        ? "/settings/citadel#workspace-directory"
                        : section === "citadel-blueprint"
                          ? "/settings/citadel#citadel-blueprint"
                          : section === "citadel-overview"
                            ? "/settings/citadel#citadel-overview"
                            : section === "citadel"
                              ? "/settings/citadel#citadel-mason"
                              : section === "citadel-wards"
                                ? "/settings/citadel#citadel-wards"
                                : section === "citadel-council"
                                  ? "/settings/citadel#citadel-council"
                                  : section === "citadel-vault"
                                    ? "/settings/citadel#citadel-vault"
                                    : section === "citadel-capabilities"
                                      ? "/settings/citadel#citadel-capabilities"
                                      : section === "workspace-capabilities"
                                        ? "/settings/citadel#workspace-capabilities"
                                        : section === "integrations" || section === "mcp" || section === "web-search"
                                          ? connectorSetupHref(section)
                                          : section === "channels"
                                            ? channelAdvancedSetupHref()
                                            : section === "runtime"
                                              ? "/settings/advanced#managed-runtime"
                                              : buildAppHref({ area: item.area, section });
}

export interface SettingsRouteHome {
  section: string;
  subsection?: SettingsSubsection;
  href: string;
}
export interface SettingsRoutePage {
  id: string;
  label: string;
  entries: SettingsRouteHome[];
}

function routeHomes(section: SettingsSection): SettingsRouteHome[] {
  const area =
    readRouteSectionLabel("settings", section) !== undefined
      ? "settings"
      : readRouteSectionLabel("library", section) !== undefined
        ? "library"
        : undefined;
  return area ? settingsSectionTabs(section, { area }).map((tab) => ({ section, ...tab })) : [];
}

/** Routing uses page, section and address metadata without loading descriptions or release evidence. */
export function buildSettingsRouteHomes(): SettingsRoutePage[] {
  return cockpitSettingsGroups()
    .map((group) => ({
      id: group.id.replace(/^settings-/, ""),
      label: group.label,
      entries: group.sections.flatMap(routeHomes),
    }))
    .filter((page) => page.entries.length > 0);
}

export function buildConnectorSetupRouteHomes(): SettingsRouteHome[] {
  return CONNECTOR_SETUP_SECTIONS.flatMap(routeHomes);
}
