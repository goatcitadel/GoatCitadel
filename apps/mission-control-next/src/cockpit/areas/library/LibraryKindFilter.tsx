import { useEffect, useRef } from "react";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { LIBRARY_FILTER_LABEL, LIBRARY_SELECT } from "./library-toolbar";
import { LIBRARY_SECTION_LABELS } from "./library-sections";

export type LibraryKind = "files" | "artifacts" | "notes" | "scripts";

const KIND_PATHS: Readonly<Record<LibraryKind, string>> = {
  files: "/library/files",
  artifacts: "/library/artifacts",
  notes: "/library/notes",
  scripts: "/scripts",
};

// Each kind is its own page, so choosing one replaces this select. The new page's select takes the focus back.
let focusOnArrival: LibraryKind | undefined;

/** The Files tab's "Show" choice. Each kind keeps its own address, so old bookmarks and Back work. */
export function LibraryKindFilter({ value }: { value: LibraryKind }) {
  const route = useCockpitRoute();
  const select = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    if (focusOnArrival === value) select.current?.focus();
    focusOnArrival = undefined;
  }, [value]);
  return (
    <label className={`${LIBRARY_FILTER_LABEL} max-sm:grow`}>
      Show
      <select
        ref={select}
        className={`${LIBRARY_SELECT} max-sm:grow`}
        value={value}
        onChange={(event) => {
          const next = event.target.value as LibraryKind;
          // Unsaved work can hold the move, so ask for the focus only once it goes ahead.
          route.requestTransition((move) => {
            focusOnArrival = next;
            move.navigate(KIND_PATHS[next]);
          });
        }}
      >
        {(Object.keys(KIND_PATHS) as LibraryKind[]).map((kind) => (
          <option key={kind} value={kind}>
            {LIBRARY_SECTION_LABELS[kind]}
          </option>
        ))}
      </select>
    </label>
  );
}
