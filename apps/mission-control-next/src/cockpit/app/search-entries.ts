import { AGENTS_TABS } from "../areas/agents/agents-links";
import { CAPABILITIES_TABS } from "../areas/capabilities/capabilities-tabs";
import { CONVERTED_SETUP_CHANNELS } from "../areas/chat/channel-setup/channel-picker-model";
import { LIBRARY_SECTION_LABELS } from "../areas/library/library-sections";
import { SYSTEM_VIEWS } from "../areas/system/system-views";
import { WORK_VIEWS } from "../areas/work/work-views";
import { channelAdvancedSetupHref, channelSetupHref, COCKPIT_AREAS, connectorSetupHref } from "./routes";
import type { SearchText } from "./search-match";

/** One place in the cockpit that Ctrl K and Settings search can open. */
export interface SearchEntry extends SearchText {
  href: string;
  /** Where it lives, shown under the name. A page is its own place. */
  place?: string;
  note?: string;
  experimental?: boolean;
}

const page = (label: string, href: string, terms = "", aliases?: string): SearchEntry => ({
  id: href,
  label,
  href,
  terms,
  aliases,
});

const AREA_TERMS: Partial<Record<string, string>> = {
  inbox: "attention decisions",
  agents: "specialists roles profiles assistants",
  capabilities: "skills plugins connectors tools mcp integrations apps install",
  system: "health diagnostics status operations",
};

/** The areas Ctrl K lists before anything is typed. */
export const AREA_SEARCH_ENTRIES: readonly SearchEntry[] = [
  ...COCKPIT_AREAS.map(({ area, label, path }) =>
    page(label, path, AREA_TERMS[area], area === "inbox" ? "approvals" : undefined),
  ),
  page("Settings", "/settings/general", "preferences account configuration"),
];

/** Library pages whose address is not their section name. */
const LIBRARY_SECTION_PATHS: Readonly<Record<string, string>> = {
  capabilities: "/library/shared",
  scripts: "/scripts",
};

/** Pages inside each area. They are found by typing, so the empty palette stays a short list of areas. */
const PAGE_SEARCH_ENTRIES: readonly SearchEntry[] = [
  ...SYSTEM_VIEWS.map((view) => page(`System › ${view.label}`, view.path)),
  ...WORK_VIEWS.map((view) => page(`Work › ${view.label}`, view.href)),
  ...AGENTS_TABS.map((tab) => page(`Agents › ${tab.label}`, tab.href)),
  ...CAPABILITIES_TABS.map((tab) => page(`Capabilities › ${tab.label}`, tab.href)),
  ...Object.entries(LIBRARY_SECTION_LABELS).map(([section, label]) =>
    page(`Library › ${label}`, LIBRARY_SECTION_PATHS[section] ?? `/library/${section}`),
  ),
  // The two pages that hold what Settings › Connections did, found by the names of the sections they took over.
  page(
    "Capabilities › Advanced setup",
    connectorSetupHref(),
    "settings connections mcp servers integrations web search firecrawl brave parallel api keys",
  ),
  page(
    "Chat › Advanced channel setup",
    channelAdvancedSetupHref(),
    "settings connections channels messaging public web address webhook",
  ),
];

/** The channel picker's channels, in its order and with its notes. `search-entries.test.ts` keeps the two in step. */
export const CHANNEL_SEARCH_CATALOG: readonly { key: string; label: string; note?: string; minutes?: number }[] = [
  { key: "telegram", label: "Telegram", minutes: 3 },
  { key: "discord", label: "Discord", minutes: 5 },
  { key: "ntfy", label: "ntfy", note: "Needs an ntfy topic you control" },
  { key: "slack", label: "Slack", minutes: 5 },
  { key: "mattermost", label: "Mattermost", note: "Needs a Mattermost server" },
  { key: "matrix", label: "Matrix", note: "Needs a Matrix bot account" },
  { key: "teams", label: "Microsoft Teams", note: "Sends only" },
  { key: "google-chat", label: "Google Chat", note: "Receiving needs a public web address" },
  { key: "whatsapp", label: "WhatsApp", note: "Business account + public web address", minutes: 15 },
  { key: "line", label: "LINE", note: "Receiving needs a public web address" },
  { key: "wecom", label: "WeCom", note: "Receiving needs a public web address" },
  { key: "qqbot", label: "QQBot", note: "Needs a public web address" },
  { key: "zalo", label: "Zalo OA", note: "Sends only, from a Zalo Official Account" },
  { key: "nextcloud-talk", label: "Nextcloud Talk", note: "Receiving needs a public web address" },
];

const CHANNEL_SEARCH_ENTRIES: readonly SearchEntry[] = CHANNEL_SEARCH_CATALOG.map(({ key, label, note, minutes }) => ({
  id: `add-channel-${key}`,
  label: `Add ${label}`,
  terms: `${key} channel connect bot message messaging setup`,
  place: "Chat › Messaging",
  note: [note, minutes ? `About ${minutes} min` : undefined].filter(Boolean).join(" · "),
  href: CONVERTED_SETUP_CHANNELS.has(key) ? channelSetupHref(key) : channelAdvancedSetupHref(`channel.${key}`),
}));

/** Things to do outside Settings, found by what people call them. */
export const STATIC_SEARCH_ENTRIES: readonly SearchEntry[] = [
  {
    id: "back-up-now",
    label: "Back up now",
    terms: "create save copy restore",
    place: "System › Health",
    note: "Opens Health, where you start the backup.",
    href: "/system",
  },
  {
    id: "restore-a-backup",
    label: "Restore a backup",
    terms: "recover offline",
    place: "System › Health",
    note: "Restoring is an offline step you run yourself. This opens your backup records.",
    href: "/system#ops-runtime-backups",
  },
  ...CHANNEL_SEARCH_ENTRIES,
];

/** Everything outside Settings that Settings search shows under Elsewhere. */
export const ELSEWHERE_SEARCH_ENTRIES: readonly SearchEntry[] = [
  ...STATIC_SEARCH_ENTRIES,
  ...AREA_SEARCH_ENTRIES.filter((entry) => !entry.href.startsWith("/settings/")),
  ...PAGE_SEARCH_ENTRIES,
];

/** The pages Ctrl K names "Go to …". */
export const GO_TO_SEARCH_ENTRIES: readonly SearchEntry[] = [...AREA_SEARCH_ENTRIES, ...PAGE_SEARCH_ENTRIES];
