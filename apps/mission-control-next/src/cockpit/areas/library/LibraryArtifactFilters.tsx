import { useId } from "react";
import type { ChatGeneratedArtifactMediaFilter } from "@goatcitadel/contracts";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { MEDIA_FILTERS } from "./LibraryArtifactMedia";
import { LIBRARY_FILTER_LABEL, LIBRARY_SELECT } from "./library-toolbar";

/** Artifacts' own filters. Both live in the address, so a filtered list can be linked and Back undoes a choice. */
export function LibraryArtifactFilters({
  mediaType,
  sourceSurface,
  sourceAvailable,
  isCurrent,
  onChange,
}: {
  mediaType: ChatGeneratedArtifactMediaFilter | undefined;
  sourceSurface: string;
  sourceAvailable: boolean;
  isCurrent: () => boolean;
  onChange: () => void;
}) {
  const route = useCockpitRoute();
  const mediaTypeLabelId = useId();
  function choose(name: "mediaType" | "sourceSurface", value: string) {
    if (!isCurrent()) return;
    onChange();
    const next = new URLSearchParams(route.search);
    next.set("shell", "cockpit");
    next.delete("shellScope");
    if (value === "all") next.delete(name);
    else next.set(name, value);
    route.navigate(route.pathname + "?" + next + route.hash);
  }
  return (
    <>
      <label className={LIBRARY_FILTER_LABEL}>
        <span id={mediaTypeLabelId}>Type</span>
        <select
          aria-labelledby={mediaTypeLabelId}
          className={LIBRARY_SELECT}
          value={mediaType ?? "all"}
          onChange={(event) => choose("mediaType", event.target.value)}
        >
          <option value="all">All types</option>
          {Object.entries(MEDIA_FILTERS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label className={LIBRARY_FILTER_LABEL}>
        Recorded source
        <select
          className={LIBRARY_SELECT}
          value={sourceSurface}
          onChange={(event) => choose("sourceSurface", event.target.value)}
        >
          <option value="all">All recorded sources</option>
          <option value="chat">Conversation</option>
          <option value="cowork">Planning history</option>
          <option value="code">Code history</option>
          {!sourceAvailable ? (
            <option value={sourceSurface} disabled>
              Unsupported recorded source
            </option>
          ) : null}
        </select>
      </label>
    </>
  );
}
