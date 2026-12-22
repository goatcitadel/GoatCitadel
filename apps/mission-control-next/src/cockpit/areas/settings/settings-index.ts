import { getRouteReleaseScope, RAIL_ITEMS, type ReleaseSurfaceStatus } from "../../../app/route-model";
import {
  buildConnectorSetupDestinations,
  buildSettingsDestinations,
  type SettingsDestinationEntry,
} from "./settings-destinations";
import type { SettingsSubsection } from "./settings-route-homes";

export interface SettingsIndexEntry {
  section: string;
  subsection?: SettingsSubsection;
  anchor: string;
  tabLabel?: string;
  completeNative?: boolean;
  label: string;
  description: string;
  href: string;
  searchTerms: string;
  discoverable: boolean;
  releaseStatus: ReleaseSurfaceStatus;
  releaseNote: string;
}

export interface SettingsIndexPage {
  id: string;
  label: string;
  description?: string;
  entries: SettingsIndexEntry[];
}

/** What tells one tab from another: the subsection of a split section, or the section itself. */
export function settingsEntryKey(entry: Pick<SettingsIndexEntry, "section" | "subsection">): string {
  return entry.subsection ?? entry.section;
}

/** Search words by tab. A split tab also keeps the words its section was found by before the split. */
const CONTROL_TERMS: Record<string, string> = {
  general:
    "theme color appearance light dark match system density guided expert technical details saved automatically notifications notification routing destination rule webhook test delivery desktop system permission sound unfocused updates download installer",
  personalities: "tone style overlay create edit delete work default personality",
  onboarding: "first run setup choose model test message safety network allowlist safe demo",
  providers:
    "provider api key credential secret endpoint base url oauth login model catalog routing default llm guided expert diagnostics connection ollama openai compatible claude code cli let it use goatcitadel tools tool bridge model reasoning thinking thought process",
  "local-ai":
    "hardware memory model fit download serve endpoint jobs local inference llama.cpp llamacpp gguf gpu cpu npu",
  memory:
    "memory search embeddings meaning word match re-index reindex recall semantic local model download remote embeddings service opt-in allowlist nomic bge",
  channels:
    "channel setup draft connect discord telegram slack oauth validate test finalize delivery disconnect disable remove delete",
  integrations:
    "add create edit delete enable disable integration connection diagnostics operator actions external connector meet",
  mcp: "register create edit delete server enable disable connect disconnect oauth tools health elicitation templates model context protocol stdio http sse transport",
  "web-search":
    "web search firecrawl api key hosted self-hosted engine default fallback order duckduckgo bing google brave parallel official allowlist test connection credits",
  permissions:
    "permission profile select activate chat effective policy create edit archive default override autonomy grant revoke",
  approvals: "approval prompt mode tools apply settings changes without asking",
  errands:
    "filesystem write root folder temp cleanup delete fs.write fs.delete fs.copy fs.move fs.patch browser errands desktop errands computer use Windows monitor tools",
  "tool-rules":
    "tools low-level tool catalog allow deny scoped tool grant create revoke expiry scoped allow/deny grants",
  "trust-policy": "trust source provenance blocker callability last use",
  hooks: "register delete webhook signing lifecycle event delivery test history redrive",
  budget: "budget preference cost saver balanced power spend",
  "citadel-overview": "charter purpose chambers gatehouse template archive restore brief",
  workspaces: "workspace create edit metadata name description archive restore citadel directory",
  citadel: "setup mason questions blueprint draft review stage",
  "citadel-wards": "ward rule create delete allow deny approval action evaluate test",
  "citadel-council": "council agent seat remove assignment",
  "citadel-vault": "vault secret store replace reveal hide delete",
  "citadel-blueprint": "blueprint export import validate secret scan apply",
  "workspace-capabilities": "workspace skills integrations mcp selection reset inheritance",
  "citadel-capabilities": "citadel skills integrations mcp selection reset inheritance",
  // copy-guard: not copy (search keywords; operators search the word they know from the CLI and docs)
  access: "gateway sign-in signin authentication auth token basic password loopback install token device revoke",
  features:
    "features feature switch memory administration maintenance skills in chat connectors in chat connector diagnostics scheduler review engineering learnings backup fallback subagents utility model background jobs",
  voice:
    "voice transcription spoken replies speech speak aloud piper text to speech text-to-speech tts install local voice runtime",
  server:
    // copy-guard: not copy (search keywords; the words the docs and older versions use)
    "managed command path alias enabled auto start daemon install runtime configuration managed local runtime gateway process",
};

function indexEntry(entry: SettingsDestinationEntry): SettingsIndexEntry {
  const item =
    RAIL_ITEMS.settings.find((candidate) => candidate.section === entry.section) ??
    RAIL_ITEMS.library.find((candidate) => candidate.section === entry.section);
  return {
    section: entry.section,
    subsection: entry.subsection,
    discoverable: entry.discoverable,
    releaseStatus: entry.releaseStatus,
    releaseNote: getRouteReleaseScope(item!).note,
    anchor: entry.anchor,
    tabLabel: entry.tabLabel,
    completeNative: entry.completeNative,
    label: entry.label,
    description: entry.description,
    href: entry.href,
    searchTerms: CONTROL_TERMS[settingsEntryKey(entry)] ?? "",
  };
}

/** A destination describes the Cockpit settings page and anchor that own one rail section. */
export function buildSettingsIndex({ discovery = false }: { discovery?: boolean } = {}): SettingsIndexPage[] {
  return buildSettingsDestinations({ discovery }).map((page) => ({ ...page, entries: page.entries.map(indexEntry) }));
}

/** Capabilities › Connectors › Advanced setup, as a page of section tabs like a Settings page. */
export function buildConnectorSetupPage(): SettingsIndexPage {
  return { id: "connector-setup", label: "Advanced setup", entries: buildConnectorSetupDestinations().map(indexEntry) };
}

export const SAFETY_CONTROLS: readonly {
  /** The tab that holds the control. */
  tab: string;
  label: string;
  anchor: string;
  description: string;
  searchTerms?: string;
}[] = [
  {
    tab: "errands",
    label: "Browser errands",
    anchor: "browser-errands",
    description: "Manage errands in GoatCitadel’s Chrome window.",
  },
  {
    tab: "errands",
    label: "Desktop errands",
    anchor: "desktop-errands",
    description: "Manage errands in a Windows app you select.",
  },
  {
    tab: "budget",
    label: "Automatic background budget",
    anchor: "automatic-background-budget",
    description: "Set a daily cap for paid background model calls.",
    searchTerms: "daily cap daily limit spending limit background spending background calls",
  },
];

export function safetyControlDestination(hash: string) {
  return SAFETY_CONTROLS.find((entry) => entry.anchor === hash);
}

/** Recognized links to controls within a section, in addition to the sections themselves, and the tab each opens. */
export const CONTROL_ANCHORS: ReadonlyMap<string, string> = new Map([
  ["application-updates", "general"],
  ["approval-mode", "approvals"],
  ["browser-errand-approvals", "errands"],
  ["chat-thinking-stream", "providers"],
  ["claude-cli-tool-bridge", "providers"],
  ["claude-cli-warm-continuation", "providers"],
  ["filesystem-write-roots", "errands"],
  ["gateway-daemon", "server"],
  ["managed-runtime", "server"],
  ["notification-routing", "general"],
  ["settings-approval-skip", "approvals"],
  ["spoken-reply-voice", "voice"],
  ["tool-grants", "tool-rules"],
  ["voice-runtime", "voice"],
]);

/** The tab that holds the control a link names, or undefined for a link to no single control. */
export function settingsControlTab(hash: string): string | undefined {
  return CONTROL_ANCHORS.get(hash) ?? safetyControlDestination(hash)?.tab;
}

/** Whether this page has what the hash names. A control's link to a page without its tab is no match. */
export function hasSettingsDestination(page: SettingsIndexPage, hash: string): boolean {
  const tab = settingsControlTab(hash);
  return page.entries.some((entry) =>
    tab ? settingsEntryKey(entry) === tab : entry.anchor === hash || entry.section === hash,
  );
}

/** Direct links to controls in Safety, without adding duplicate tabs or exposing a hidden section. */
export function settingsSearchEntries(entries: SettingsIndexEntry[], query: string): SettingsIndexEntry[] {
  return settingsEntriesForNeedle(entries, normalizeSettingsQuery(query));
}

function normalizeSettingsQuery(query: string): string {
  return query
    .trim()
    .toLowerCase()
    .replace(/^settings\s+/u, "")
    .replace(/\s+/gu, " ");
}

function settingsEntriesForNeedle(entries: SettingsIndexEntry[], needle: string): SettingsIndexEntry[] {
  if (needle.length < 3) return entries;
  const controls = SAFETY_CONTROLS.filter(({ label, searchTerms }) =>
    searchTerms
      ? `${label} ${searchTerms}`.toLowerCase().includes(needle)
      : label.toLowerCase().startsWith(needle) || "errands".startsWith(needle),
  );
  if (!controls.length) return entries;
  return entries.flatMap((entry) => {
    const links = controls
      .filter((target) => target.tab === settingsEntryKey(entry))
      .map(({ tab: _tab, ...target }) => ({ ...entry, ...target, href: `/settings/safety#${target.anchor}` }));
    // A search for "budget" can mean the saved preference or the daily limit.
    return links.length && entry.subsection === "errands" ? links : [entry, ...links];
  });
}

export function searchSettingsPages(pages: SettingsIndexPage[], query: string): SettingsIndexPage[] {
  const needle = normalizeSettingsQuery(query);
  if (!needle) return pages;
  return pages.flatMap((page) => {
    const pageMatches = page.label.toLowerCase().includes(needle);
    const entries = pageMatches
      ? page.entries
      : settingsEntriesForNeedle(page.entries, needle).filter((entry) =>
          `${entry.label} ${entry.description} ${entry.searchTerms}`.toLowerCase().includes(needle),
        );
    return entries.length ? [{ ...page, entries }] : [];
  });
}
