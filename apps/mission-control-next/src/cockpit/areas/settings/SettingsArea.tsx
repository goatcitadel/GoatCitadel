import { Suspense, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Search } from "lucide-react";
import { fetchOnboardingState } from "@goatcitadel/mission-control-shared/api/client";
import { RESPONSIVE_QUERIES } from "@goatcitadel/mission-control-shared/hooks/responsive-breakpoints";
import { useMediaQuery } from "@goatcitadel/mission-control-shared/hooks/useMediaQuery";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { queryKeys, SETTINGS_READER_KEYS } from "../../data/query-keys";
import { AreaHeader, AreaTabsProvider } from "../../ui/AreaHeader";
import { PageRefresh } from "../../ui/PageRefresh";
import { AREA_PAGE } from "../../ui/area-layout";
import { EmptyState } from "../../ui/EmptyState";
import { HeaderAction } from "../../ui/HeaderAction";
import {
  GetStartedLink,
  SettingsPhoneSearch,
  SettingsSearchField,
  SettingsSectionPicker,
} from "./SettingsHeaderControls";
import { projectFirstRunState } from "./first-run-state";
import {
  buildSettingsIndex,
  hasSettingsDestination,
  settingsControlTab,
  settingsEntryKey,
  type SettingsIndexEntry,
} from "./settings-index";
import { SettingsSectionTabs, selectedSettingsSection, useSettingsSectionHash } from "./SettingsSectionTabs";
import { SettingsSearchResults } from "./SettingsSearchResults";
import { revealSetting, useSettingsSearch } from "./use-settings-search";
import { FirstRunArea, preloadSettingsSection } from "./settings-controls";
import { SettingsSectionControls } from "./SettingsSectionControls";
import { isFeatureSwitchHash } from "./feature-switches";

const PAGES = buildSettingsIndex();
const REFRESH_KEYS = [
  ...SETTINGS_READER_KEYS,
  ["settings"],
  ["system", "onboarding"],
  ["system", "first-run-verification"],
  ["memory", "embeddings-status"],
  queryKeys.capabilities(),
];
const DISCOVERABLE_PAGES = buildSettingsIndex({ discovery: true });
const PAGE_TABS = DISCOVERABLE_PAGES.map((item) => ({ id: item.id, label: item.label, href: `/settings/${item.id}` }));

const TAB_ADDRESSES = new Set(PAGES.flatMap((item) => item.entries.map((entry) => entry.anchor)));

/** Whether a link names a control within a tab. A tab's own address doesn't: scrolling to it would hide the tabs. */
function namesControlInTab(anchor: string) {
  return settingsControlTab(anchor) !== undefined && !TAB_ADDRESSES.has(anchor);
}

/** Whether opening a link again should scroll to what it names. The Features tab scrolls to its switches by itself, once. */
function namesSetting(anchor: string) {
  return namesControlInTab(anchor) || (isFeatureSwitchHash(anchor) && !TAB_ADDRESSES.has(anchor));
}

/** Warm a Settings page's first section when the pointer or focus reaches its tab in the area header. */
function preloadPageTab(target: EventTarget) {
  const href = target instanceof Element ? target.closest("a")?.getAttribute("href") : null;
  const item = DISCOVERABLE_PAGES.find((candidate) => `/settings/${candidate.id}` === href);
  if (!item) return;
  const tab = selectedSettingsSection(item, item.id, "");
  const entry = item.entries.find((candidate) => settingsEntryKey(candidate) === tab);
  if (entry) preloadSettingsSection(entry.section);
}

export function SettingsArea() {
  const { rest, pathname, search, navigate } = useCockpitRoute();
  const { activeCitadelId, activeWorkspaceId } = useUiPreferences();
  const locationHash = useSettingsSectionHash();
  // The update badge and Ops › Health link `/settings/general#updates`; the card itself is `#application-updates`.
  const hash = locationHash === "updates" ? "application-updates" : locationHash;
  const [query, setQuery] = useSettingsSearch(pathname, search, hash, namesSetting(hash));
  const page =
    PAGES.find((item) => item.id === rest[0]) ??
    PAGES.find((item) => item.entries.some((entry) => entry.section === rest[0])) ??
    PAGES[0]!;
  const selectedId = page.id;
  const selectedSection = selectedSettingsSection(page, rest[0], hash);
  const searching = Boolean(query.trim());
  const queryClient = useQueryClient();
  // Get started stays in the header only until the first answer is verified (ST-N05); unknown progress keeps it.
  const onboarding = useQuery({ queryKey: ["system", "onboarding"], queryFn: fetchOnboardingState });
  const setupUnfinished = !onboarding.data || !projectFirstRunState(onboarding.data).firstResponseVerified;

  const phone = useMediaQuery(RESPONSIVE_QUERIES.phone);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchButton = useRef<HTMLButtonElement>(null);
  const searchShown = searchOpen || searching;
  const closeSearch = () => {
    setQuery("");
    setSearchOpen(false);
    searchButton.current?.focus({ preventScroll: true });
  };
  const goTo = (href: string) => {
    setSearchOpen(false);
    setQuery("");
    navigate(href);
  };
  const openDestination = (href: string) => {
    goTo(href);
    const anchor = href.split("#")[1] ?? "";
    if (namesSetting(anchor)) revealSetting(anchor);
  };
  const openSection = (entry: SettingsIndexEntry) => {
    const url = new URL(window.location.href);
    url.pathname = `/settings/${page.id}`;
    url.hash = entry.anchor;
    navigate(`${url.pathname}${url.search}${url.hash}`);
  };

  if (rest[0] === "first-run")
    return (
      <Suspense
        fallback={
          <p role="status" className="p-4 text-sm text-fg-muted">
            Loading setup…
          </p>
        }
      >
        <FirstRunArea />
      </Suspense>
    );
  const selectedEntry = page.entries.find((entry) => settingsEntryKey(entry) === selectedSection);
  const unavailable =
    selectedEntry?.releaseStatus === "hide"
      ? `${selectedEntry.label} is not part of this release, so it can't be opened here.`
      : rest[0] && !PAGES.some((item) => item.id === rest[0] || item.entries.some((entry) => entry.section === rest[0]))
        ? "This link does not match a settings page. Choose a page from Settings."
        : hash && !isFeatureSwitchHash(hash) && !hasSettingsDestination(page, hash)
          ? "This link does not match a section on this settings page. Choose a section from Settings."
          : undefined;

  return (
    <AreaTabsProvider label="Settings pages" tabs={PAGE_TABS} current={searching ? "" : selectedId} navigate={goTo}>
      <section className={`${AREA_PAGE} min-w-0`}>
        {/* No box of its own on a phone, so the header can stay at the top of the whole page. */}
        <div
          className="max-sm:contents"
          onPointerOver={(event) => preloadPageTab(event.target)}
          onPointerDown={(event) => preloadPageTab(event.target)}
          onFocus={(event) => preloadPageTab(event.target)}
        >
          <AreaHeader
            title={searching ? "Settings" : page.label}
            description={searching ? "Choose a result to open it." : page.description}
            phonePicker={
              unavailable ? null : <SettingsSectionPicker page={page} value={selectedSection} onChange={openSection} />
            }
            phoneRow={
              searchShown ? <SettingsPhoneSearch query={query} onChange={setQuery} onClose={closeSearch} /> : undefined
            }
            actions={
              <>
                {phone ? (
                  <HeaderAction
                    ref={searchButton}
                    icon={Search}
                    label="Search settings"
                    aria-expanded={searchShown}
                    onClick={() => (searchShown ? closeSearch() : setSearchOpen(true))}
                  />
                ) : (
                  <SettingsSearchField query={query} onChange={setQuery} className="w-full sm:w-64" />
                )}
                {setupUnfinished ? <GetStartedLink phone={phone} navigate={navigate} /> : null}
                <PageRefresh
                  live={false}
                  size="md"
                  busy={false}
                  onRefresh={() =>
                    void queryClient.invalidateQueries({
                      predicate: ({ queryKey }) =>
                        REFRESH_KEYS.some((prefix) => prefix.every((part, index) => queryKey[index] === part)),
                    })
                  }
                />
              </>
            }
          />
        </div>
        {unavailable ? (
          <EmptyState
            title="Settings destination unavailable"
            description={unavailable}
            action={<SettingsHomeLink navigate={navigate} />}
          />
        ) : (
          <>
            <section
              key={JSON.stringify([page.id, activeCitadelId, activeWorkspaceId])}
              hidden={searching}
              data-cockpit-scroll-target={!searching && namesControlInTab(hash) ? hash : undefined}
              aria-label={page.label}
              className="min-w-0"
            >
              {/* The selected tab names this page; the heading keeps the outline (h1 › h2 › section h3) for assistive tech. */}
              <h2 className="sr-only">{page.label}</h2>
              <SettingsSectionTabs page={page} value={selectedSection} onChange={openSection} pickerInHeader>
                {(entry) => (
                  <>
                    <SettingsSectionControls
                      tab={settingsEntryKey(entry)}
                      citadelId={activeCitadelId ?? ""}
                      workspaceId={activeWorkspaceId ?? ""}
                    />
                    {!entry.completeNative ? (
                      <SettingsDestinations entries={[entry]} onNavigate={openDestination} />
                    ) : null}
                  </>
                )}
              </SettingsSectionTabs>
            </section>
            {searching ? <SettingsSearchResults query={query} onOpen={openDestination} /> : null}
          </>
        )}
      </section>
    </AreaTabsProvider>
  );
}

function SettingsDestinations({
  entries,
  onNavigate,
}: {
  entries: SettingsIndexEntry[];
  onNavigate: (href: string) => void;
}) {
  return (
    <ul className="mt-3 grid gap-2 sm:grid-cols-2">
      {entries.map((entry) => (
        <li key={entry.href} className="min-w-0 rounded-md border border-line-subtle bg-sunken">
          <a
            href={entry.href}
            onPointerEnter={() => preloadSettingsSection(entry.section)}
            onFocus={() => preloadSettingsSection(entry.section)}
            onPointerDown={() => preloadSettingsSection(entry.section)}
            className="flex min-h-20 items-start gap-3 p-3 hover:bg-canvas"
            onClick={(event) => {
              if (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
              event.preventDefault();
              onNavigate(entry.href);
            }}
          >
            <SettingsDestinationContent entry={entry} />
          </a>
        </li>
      ))}
    </ul>
  );
}

function SettingsHomeLink({ navigate }: { navigate: (href: string) => void }) {
  return (
    <a
      href="/settings/general"
      onClick={(event) => {
        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
        event.preventDefault();
        navigate("/settings/general");
      }}
      className="text-sm font-medium text-accent hover:underline"
    >
      Open Settings
    </a>
  );
}

function SettingsDestinationContent({ entry }: { entry: SettingsIndexEntry }) {
  return (
    <>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-fg">{entry.label}</span>
        {entry.releaseStatus === "experimental" ? <span className="text-xs text-fg-muted">Experimental</span> : null}
        <span className="mt-1 block text-xs text-fg-muted">{entry.description}</span>
      </span>
      <ArrowRight aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-accent" />
    </>
  );
}
