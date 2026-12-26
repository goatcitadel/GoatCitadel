import {
  getRouteReleaseStatus,
  isPrimaryRailRoute,
  RAIL_ITEMS,
  type AppRoute,
  type ReleaseSurfaceStatus,
} from "../../../app/route-model";
import {
  CONNECTOR_SETUP_SECTIONS,
  cockpitSettingsGroups,
  settingsSectionTabs,
  type SettingsSubsection,
} from "./settings-route-homes";
export { CONNECTOR_SETUP_SECTIONS } from "./settings-route-homes";

export interface SettingsDestinationEntry {
  /** The rail section, which the route, release status and preload go by. */
  section: string;
  /** The tab's own name when its rail section is split into several. */
  subsection?: SettingsSubsection;
  anchor: string;
  tabLabel?: string;
  completeNative?: boolean;
  label: string;
  description: string;
  href: string;
  discoverable: boolean;
  releaseStatus: ReleaseSurfaceStatus;
}

export interface SettingsDestinationPage {
  id: string;
  label: string;
  /** What the page holds, in the sentence under its title. */
  description?: string;
  entries: SettingsDestinationEntry[];
}

const NATIVE_SECTIONS = new Set([
  "general",
  "personalities",
  "trust-policy",
  "tools",
  "providers",
  "citadel-blueprint",
  "citadel-overview",
  "channels",
  "local-ai",
  "memory",
  "integrations",
  "permissions",
  "hooks",
  "budget",
  "workspaces",
  "citadel",
  "citadel-wards",
  "citadel-council",
  "citadel-vault",
  "workspace-capabilities",
  "citadel-capabilities",
  "access",
  "runtime",
  "mcp",
  "web-search",
  "onboarding",
]);

const PAGE_DESCRIPTIONS: Partial<Record<string, string>> = {
  general: "Choose how GoatCitadel looks and notifies you, what it knows about your work, and its tone.",
  models: "Connect model providers, run models on your own hardware, and set up memory search.",
  safety: "Choose what asks first, what tools may do, and how much may be spent.",
  citadel: "Manage this Citadel’s workspaces, agents, rules, and secrets.",
  access: "Choose how you sign in, and manage the devices that have access.",
  advanced: "Turn features on or off, set up voice, and check the server.",
};

const SUBSECTION_COPY: Record<SettingsSubsection, { label: string; description: string }> = {
  "your-work": {
    label: "Your work",
    description: "What you do and the fields you know well, so GoatCitadel is more careful outside them.",
  },
  approvals: {
    label: "Approvals",
    description: "Choose which tools ask first, and whether your own settings changes do.",
  },
  errands: {
    label: "Errands and files",
    description: "Browser and desktop errands, and the folders tools may write to.",
  },
  "tool-rules": { label: "Tool rules", description: "The tool catalog, and scoped allow and deny grants." },
  features: { label: "Features", description: "Turn GoatCitadel features on or off for the whole installation." },
  voice: { label: "Voice", description: "Local voice transcription, and the voice that reads replies aloud." },
  server: { label: "Server", description: "The managed local runtime, and the server GoatCitadel runs on." },
};

/** One rail section's tabs; none when the rail has no such section, or discovery leaves it out. */
function destinationEntries(section: NonNullable<AppRoute["section"]>, discovery: boolean): SettingsDestinationEntry[] {
  const item =
    RAIL_ITEMS.settings.find((entry) => entry.section === section) ??
    RAIL_ITEMS.library.find((entry) => entry.section === section);
  if (!item) return [];
  const discoverable = isPrimaryRailRoute(item);
  if (discovery && !discoverable) return [];
  return settingsSectionTabs(section, item).map(({ subsection, href }) => ({
    section,
    subsection,
    discoverable,
    releaseStatus: getRouteReleaseStatus(item),
    anchor: href.split("#")[1] ?? section,
    tabLabel: section === "general" && !subsection ? "Appearance" : undefined,
    completeNative: NATIVE_SECTIONS.has(section),
    ...(subsection ? SUBSECTION_COPY[subsection] : { label: item.label, description: item.description }),
    href,
  }));
}

/** A destination describes the Cockpit settings page and anchor that own one rail section. */
export function buildSettingsDestinations({
  discovery = false,
}: { discovery?: boolean } = {}): SettingsDestinationPage[] {
  return cockpitSettingsGroups()
    .map((group) => {
      const id = group.id.replace(/^settings-/, "");
      return {
        id,
        label: group.label,
        description: PAGE_DESCRIPTIONS[id],
        entries: group.sections.flatMap((section) => destinationEntries(section, discovery)),
      };
    })
    .filter((page) => page.entries.length > 0);
}

/** The destinations of Capabilities › Connectors › Advanced setup's sections, in its tab order. */
export function buildConnectorSetupDestinations(): SettingsDestinationEntry[] {
  return CONNECTOR_SETUP_SECTIONS.flatMap((section) => destinationEntries(section, false));
}
