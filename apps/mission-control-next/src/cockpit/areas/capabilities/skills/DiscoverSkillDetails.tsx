import type { CapabilitySkillDiscoverItem } from "@goatcitadel/contracts";
import { StatusBadge } from "../../../ui/StatusBadge";
import { TechnicalDetails } from "../../../ui/TechnicalDetails";
import { presentDiscoverState, VIEW_ONLY_NOTE } from "./discover-view";
import { skillCategoryLabel } from "./skill-view";

export function DiscoverSkillDetails({ item }: { item: CapabilitySkillDiscoverItem }) {
  return (
    <div className="min-w-0 space-y-4 break-words">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <StatusBadge status={presentDiscoverState(item.state)} />
        <span className="text-sm text-fg-muted">From {item.providerLabel}</span>
      </div>
      <section className="space-y-1">
        <h3 className="text-base font-semibold text-fg">What it does</h3>
        <p className="whitespace-pre-line text-base text-fg-secondary">
          {item.description.trim() || "The listing doesn’t include a description."}
        </p>
      </section>
      <dl className="space-y-2 border-t border-line-subtle pt-3 text-sm">
        <div className="grid grid-cols-3 gap-2">
          <dt className="font-medium text-fg">Category</dt>
          <dd className="col-span-2 min-w-0 text-fg-secondary">{skillCategoryLabel(item.category)}</dd>
        </div>
        <div className="grid grid-cols-3 gap-2">
          <dt className="font-medium text-fg">Availability</dt>
          <dd className="col-span-2 min-w-0 text-fg-secondary">{VIEW_ONLY_NOTE}</dd>
        </div>
      </dl>
      {item.listingUrl ? (
        <TechnicalDetails>
          <p className="font-mono">{item.listingUrl}</p>
        </TechnicalDetails>
      ) : null}
    </div>
  );
}
