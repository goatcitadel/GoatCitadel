import type { CapabilitySkillDiscoverItem } from "@goatcitadel/contracts";
import { connectorSetupHref } from "../../../app/routes";
import { cn } from "../../../lib/cn";
import { Button } from "../../../ui/Button";
import { NativeOwnerLink } from "../../../ui/NativeOwnerLink";
import { StatusBadge } from "../../../ui/StatusBadge";
import { TechnicalDetails } from "../../../ui/TechnicalDetails";
import { LetterIcon } from "../LetterIcon";
import { discoverAction, presentDiscoverState, VIEW_ONLY_NOTE } from "./discover-view";

export interface DiscoverRowProps {
  /** The row as the Gateway sent it. */
  item: CapabilitySkillDiscoverItem;
  /** Opens the install panel for a source that can be installed. */
  onInstall: (item: CapabilitySkillDiscoverItem) => void;
  /** Opens the install panel at the step an unfinished install has reached. */
  onContinue: (item: CapabilitySkillDiscoverItem) => void;
  /** Opens the installed skill's panel. */
  onView: (skillId: string, name: string) => void;
  onViewDetails: (item: CapabilitySkillDiscoverItem) => void;
}

/**
 * One skill on offer as a row card: its letter icon, name and where it came from, a one-line description, the state the
 * Gateway gave it and one action. The details button extends its click target across a view-only card.
 */
export function DiscoverRow({ item, onInstall, onContinue, onView, onViewDetails }: DiscoverRowProps) {
  const state = presentDiscoverState(item.state);
  const nativeTrello = item.recommendation?.connectorId === "productivity.trello";
  const action = nativeTrello ? { kind: "none" as const } : discoverAction(item);
  return (
    <li className="relative min-w-0 rounded-lg border border-line-subtle bg-raised p-3">
      <div
        className={
          nativeTrello
            ? "grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-3 sm:grid-cols-[auto_minmax(0,1fr)_auto]"
            : "flex min-w-0 items-start gap-3"
        }
      >
        <LetterIcon name={item.name} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
            <h3 className="min-w-0 truncate text-base font-semibold text-fg">{item.name}</h3>
            <span className="text-xs text-fg-muted">
              {nativeTrello ? "Native connector" : `From ${item.providerLabel}`}
            </span>
          </div>
          {item.description ? (
            <p className={cn("mt-0.5 text-sm text-fg-secondary", item.recommendation ? "break-words" : "truncate")}>
              {item.description}
            </p>
          ) : null}
          {!nativeTrello ? (
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
              <StatusBadge status={state} />
              {item.state === "view_only" && !item.recommendation ? (
                <span className="text-sm text-fg-secondary">{VIEW_ONLY_NOTE}</span>
              ) : null}
            </div>
          ) : null}
          {item.listingUrl && action.kind !== "details" ? (
            <div className="mt-1">
              <TechnicalDetails>
                <p className="font-mono">{item.listingUrl}</p>
              </TechnicalDetails>
            </div>
          ) : null}
        </div>
        {nativeTrello ? (
          <NativeOwnerLink
            href={connectorSetupHref("integrations")}
            scope={item.id}
            className="col-start-2 max-w-full rounded-md border border-line-control px-2.5 py-1.5 text-sm font-medium sm:col-start-3 sm:row-start-1"
          >
            Open Trello connection
          </NativeOwnerLink>
        ) : null}
        {/* The name comes last so the accessible name starts with the visible word. */}
        {action.kind === "install" ? (
          <Button size="sm" variant="primary" aria-label={`Install ${item.name}`} onClick={() => onInstall(item)}>
            Install
          </Button>
        ) : null}
        {action.kind === "continue" ? (
          <Button size="sm" aria-label={`Continue ${item.name}`} onClick={() => onContinue(item)}>
            Continue
          </Button>
        ) : null}
        {action.kind === "view" ? (
          <Button size="sm" aria-label={`View ${item.name}`} onClick={() => onView(action.skillId, item.name)}>
            View
          </Button>
        ) : null}
        {action.kind === "details" ? (
          <Button
            size="sm"
            variant="ghost"
            aria-label={`View details for ${item.name}`}
            className="shrink-0 cursor-pointer text-accent after:absolute after:inset-0 after:rounded-lg focus-visible:after:outline-2 focus-visible:after:outline-accent"
            onClick={() => onViewDetails(item)}
          >
            View details
          </Button>
        ) : null}
      </div>
    </li>
  );
}
