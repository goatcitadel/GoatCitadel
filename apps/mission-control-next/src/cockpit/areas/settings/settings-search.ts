import type { SearchEntry } from "../../app/search-entries";
import { FEATURE_SWITCHES, featureSwitchHref } from "./feature-switches";
import {
  buildSettingsIndex,
  SAFETY_CONTROLS,
  settingsEntryKey,
  type SettingsIndexEntry,
  type SettingsIndexPage,
} from "./settings-index";

export interface SettingsSearchEntry extends SearchEntry {
  /** The rail section that holds it, which preloading goes by. */
  section: string;
}

export const DEFAULT_MODEL_ENTRY_ID = "default-model";

interface SearchControl {
  tab: string;
  id?: string;
  label: string;
  href: string;
  terms: string;
  note: string;
}

/** Controls people search for by their own names, listed after the tab that holds them. */
const CONTROLS: readonly SearchControl[] = [
  {
    tab: "general",
    label: "Notification routing",
    href: "/settings/general#notification-routing",
    terms: "notifications destination rule webhook delivery",
    note: "Choose where notifications are sent, and which events send one.",
  },
  {
    tab: "providers",
    id: DEFAULT_MODEL_ENTRY_ID,
    label: "Choose default model",
    href: "/settings/models#providers",
    terms: "provider models switch llm",
    note: "The model new chats use. A conversation can still use its own.",
  },
  {
    tab: "approvals",
    label: "Approval prompts",
    href: "/settings/safety#approval-mode",
    terms: "tools mode rule risky",
    note: "Choose which tools ask you first.",
  },
  {
    tab: "approvals",
    label: "Apply my Settings and Capabilities changes without asking first",
    href: "/settings/safety#settings-approval-skip",
    terms: "allow approval skip",
    note: "Choose whether your own settings changes wait for approval.",
  },
  ...SAFETY_CONTROLS.map(({ tab, label, anchor, description, searchTerms }) => ({
    tab,
    label,
    href: `/settings/safety#${anchor}`,
    terms: searchTerms ?? "",
    note: description,
  })),
];

/** Other names people use for a tab, which count as its own. */
const TAB_ALIASES: Partial<Record<string, string>> = { providers: "api key" };

const firstSentence = (text: string) => /^.*?\.(?=\s|$)/u.exec(text)?.[0] ?? text;

function tabEntries(page: SettingsIndexPage, entry: SettingsIndexEntry): SettingsSearchEntry[] {
  const tab: SettingsSearchEntry = {
    id: entry.href,
    label: entry.tabLabel ?? entry.label,
    aliases: TAB_ALIASES[settingsEntryKey(entry)],
    terms: `settings ${page.label} ${entry.label} ${entry.searchTerms}`,
    place: `Settings › ${page.label}`,
    note: entry.description,
    phrase: entry.description,
    href: entry.href,
    section: entry.section,
    experimental: entry.releaseStatus === "experimental",
  };
  const within = { section: entry.section, experimental: tab.experimental, place: `${tab.place} › ${tab.label}` };
  const controls = CONTROLS.filter((control) => control.tab === settingsEntryKey(entry)).map(
    ({ tab: _tab, id, ...control }) => ({ ...within, ...control, id: id ?? control.href }),
  );
  return [tab, ...controls];
}

const FEATURE_ENTRIES: readonly SettingsSearchEntry[] = FEATURE_SWITCHES.map((feature) => ({
  id: feature.anchor,
  label: feature.label,
  terms: "",
  place: "Settings › Advanced › Features",
  note: firstSentence(feature.description),
  href: featureSwitchHref(feature.flag),
  section: "runtime",
}));

/** Every tab of these pages with the controls people look for by name, then the feature switches. */
export function buildSettingsSearchEntries(pages: readonly SettingsIndexPage[]): SettingsSearchEntry[] {
  return [...pages.flatMap((page) => page.entries.flatMap((entry) => tabEntries(page, entry))), ...FEATURE_ENTRIES];
}

export const SETTINGS_SEARCH_ENTRIES: readonly SettingsSearchEntry[] = buildSettingsSearchEntries(
  buildSettingsIndex({ discovery: true }),
);
