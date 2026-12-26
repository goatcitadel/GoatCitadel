import type { ReactNode } from "react";
import { useCockpitRoute } from "../../../app/use-cockpit-route";
import { isModifiedClick } from "../../../lib/modified-click";
import { promptPackHref, type PromptPackPlace } from "./prompt-pack-address";

export type PromptPackGo = (place: PromptPackPlace) => void;

/** Moves between packs, prompts and comparisons without leaving the page, so a run in progress stays in sight. */
export function PromptPackLink({
  place,
  go,
  className,
  children,
}: {
  place: PromptPackPlace;
  go: PromptPackGo;
  className?: string;
  children: ReactNode;
}) {
  const { search } = useCockpitRoute();
  return (
    <a
      href={promptPackHref(place, search)}
      data-prompt-pack-place={place.comparisonId ?? place.testId ?? place.packId ?? ""}
      className={className ?? "w-fit text-accent underline-offset-2 hover:underline"}
      onClick={(event) => {
        if (isModifiedClick(event)) return;
        event.preventDefault();
        go(place);
      }}
    >
      {children}
    </a>
  );
}
