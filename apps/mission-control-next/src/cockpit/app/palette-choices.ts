import type { UiTheme } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { DEFAULT_MODEL_ENTRY_ID, SETTINGS_SEARCH_ENTRIES } from "../areas/settings/settings-search";
import { AREA_SEARCH_ENTRIES, GO_TO_SEARCH_ENTRIES, STATIC_SEARCH_ENTRIES, type SearchEntry } from "./search-entries";
import { rankSearch, type SearchText } from "./search-match";
import { CLASSIC_VIEW_SEARCH_TERMS, type ThemeOption } from "./theme-options";

/** One command or place Ctrl K can run. */
export interface PaletteChoice extends SearchText {
  /** The option's name, when it says more than the words it is ranked by. */
  title?: string;
  place?: string;
  note?: string;
  experimental?: boolean;
  disabled?: boolean;
  run: () => void;
}

export interface PaletteActions {
  newChatBlocked: boolean;
  modelSummary: string;
  themeOptions: readonly ThemeOption[];
  densityAction: string;
  onNewChat: () => void;
  onChooseModel: () => void;
  onTheme: (theme: UiTheme) => void;
  onDensity: () => void;
  onClassic: () => void;
  onDestination: (path: string) => void;
}

const THEME_NOTES: Record<UiTheme, string> = {
  light: "Changes the theme in this browser right away.",
  dark: "Changes the theme in this browser right away.",
  system: "Follows this device's light or dark setting.",
};

function commandChoices(actions: PaletteActions): PaletteChoice[] {
  return [
    {
      id: "new-chat",
      label: "New chat",
      terms: "conversation start create",
      note: "Create one conversation in this workspace; nothing is sent.",
      disabled: actions.newChatBlocked,
      run: actions.onNewChat,
    },
    {
      id: "choose-model",
      label: "Choose default model",
      title: "Choose default model…",
      terms: "provider models switch llm",
      note: `${actions.modelSummary} Opens Settings to change it. Conversation overrides stay in Chat.`,
      run: actions.onChooseModel,
    },
  ];
}

function preferenceChoices(actions: PaletteActions): PaletteChoice[] {
  const themes = actions.themeOptions.map((option) => ({
    id: `theme-${option.value}`,
    label: option.action,
    terms: `switch theme mode color appearance ${option.value === "system" ? "light dark" : option.value}`,
    place: "Preferences",
    note: THEME_NOTES[option.value],
    run: () => actions.onTheme(option.value),
  }));
  return [
    ...themes,
    { id: "density", label: actions.densityAction, terms: "", place: "Preferences", run: actions.onDensity },
    {
      id: "classic",
      label: "Switch to the classic view",
      terms: CLASSIC_VIEW_SEARCH_TERMS,
      place: "Preferences",
      run: actions.onClassic,
    },
  ];
}

function openChoices(entries: readonly SearchEntry[], actions: PaletteActions, goTo = false): PaletteChoice[] {
  return entries.map((entry) => ({
    ...entry,
    id: `${goTo ? "go" : "open"}-${entry.id}`,
    ...(goTo ? { title: `Go to ${entry.label}` } : {}),
    run: () => actions.onDestination(entry.href),
  }));
}

/** The short list shown before anything is typed. */
export function paletteStart(actions: PaletteActions): { heading: string; choices: PaletteChoice[] }[] {
  return [
    { heading: "Commands", choices: commandChoices(actions) },
    { heading: "Go to", choices: openChoices(AREA_SEARCH_ENTRIES, actions, true) },
    {
      heading: "Preferences",
      choices: preferenceChoices(actions).map(({ place: _place, note: _note, ...choice }) => choice),
    },
  ];
}

// The default model is a command here, and it says which model that is.
const SETTINGS = SETTINGS_SEARCH_ENTRIES.filter((entry) => entry.id !== DEFAULT_MODEL_ENTRY_ID);

/** Everything Ctrl K can open or run that the query finds, best first. */
export function paletteMatches(query: string, actions: PaletteActions): PaletteChoice[] {
  const places = openChoices(GO_TO_SEARCH_ENTRIES, actions, true);
  // "Go to" with no place after it yet lists the places.
  const going = /^\s*go(?:\s+to?)?\s*$/iu.test(query);
  const found = rankSearch(query, [
    ...commandChoices(actions),
    ...(going ? [] : places),
    ...preferenceChoices(actions),
    ...openChoices(SETTINGS, actions),
    ...openChoices(STATIC_SEARCH_ENTRIES, actions),
  ]);
  return going ? [...places, ...found] : found;
}
