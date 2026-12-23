import { ArrowRight } from "lucide-react";
import { ELSEWHERE_SEARCH_ENTRIES, type SearchEntry } from "../../app/search-entries";
import { rankSearch } from "../../app/search-match";
import { isModifiedClick } from "../../lib/modified-click";
import { preloadSettingsSection } from "./settings-controls";
import { SETTINGS_SEARCH_ENTRIES, type SettingsSearchEntry } from "./settings-search";

type Result = SearchEntry & Partial<Pick<SettingsSearchEntry, "section">>;

/** The settings a query finds, then what it finds in the rest of the cockpit. */
export function SettingsSearchResults({ query, onOpen }: { query: string; onOpen: (href: string) => void }) {
  const settings = rankSearch(query, SETTINGS_SEARCH_ENTRIES);
  const elsewhere = rankSearch(query, ELSEWHERE_SEARCH_ENTRIES);
  const typed = query.trim();
  return (
    <>
      {settings.length ? (
        <ResultGroup heading="In Settings" results={settings} onOpen={onOpen} />
      ) : (
        <p className="text-sm text-fg-secondary">
          {elsewhere.length
            ? `No setting matches “${typed}”.`
            : `Nothing matches “${typed}”. Try fewer words, or a page name such as Safety.`}
        </p>
      )}
      {elsewhere.length ? <ResultGroup heading="Elsewhere" results={elsewhere} onOpen={onOpen} /> : null}
    </>
  );
}

function ResultGroup({
  heading,
  results,
  onOpen,
}: {
  heading: string;
  results: readonly Result[];
  onOpen: (href: string) => void;
}) {
  return (
    <section aria-label={`${heading} search results`} className="min-w-0">
      <h2 className="font-display text-lg font-semibold text-fg">{heading}</h2>
      <ul className="mt-3 grid gap-2 sm:grid-cols-2">
        {results.map((result) => (
          <li key={result.id} className="min-w-0 rounded-md border border-line-subtle bg-sunken">
            <ResultLink result={result} onOpen={onOpen} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function ResultLink({ result, onOpen }: { result: Result; onOpen: (href: string) => void }) {
  const { section } = result;
  const preload = section ? () => preloadSettingsSection(section) : undefined;
  const place = [result.place, result.experimental ? "Experimental" : undefined].filter(Boolean).join(" · ");
  return (
    <a
      href={result.href}
      onPointerEnter={preload}
      onFocus={preload}
      onPointerDown={preload}
      className="flex min-h-20 items-start gap-3 p-3 hover:bg-canvas"
      onClick={(event) => {
        if (isModifiedClick(event)) return;
        event.preventDefault();
        onOpen(result.href);
      }}
    >
      <span className="min-w-0 flex-1">
        <span className="block break-words text-sm font-medium text-fg">{result.label}</span>
        {place ? <span className="block text-xs text-fg-secondary">{place}</span> : null}
        {result.note ? <span className="mt-1 block text-xs text-fg-muted">{result.note}</span> : null}
      </span>
      <ArrowRight aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-accent" />
    </a>
  );
}
