import { CircleAlert, OctagonX, RotateCcw } from "lucide-react";
import { Section } from "../../ui/Section";
import { StatusBadge } from "../../ui/StatusBadge";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import { TimeText } from "../../ui/TimeText";
import type { PresentedDesktopRestart, PresentedDesktopRestarts } from "./repairs-desktop-restarts-model";

/** Restarts by the Windows app's watchdog, read from its restart log (docs/RUNTIME_REPAIR_SWEEP.md, Phase 4). */
export function RepairsDesktopRestarts({ restarts }: { restarts: PresentedDesktopRestarts }) {
  return (
    <Section title="Restarted by the desktop app" description={restarts.description}>
      {restarts.entries.length ? (
        <ul aria-label="Desktop app restarts" className="divide-y divide-line-subtle">
          {restarts.entries.map((entry) => (
            <RestartRow key={entry.key} entry={entry} />
          ))}
        </ul>
      ) : null}
      {restarts.note ? (
        <p className="inline-flex items-center gap-1 text-sm text-fg-muted">
          <CircleAlert aria-hidden="true" className="size-4" />
          {restarts.note}
        </p>
      ) : null}
    </Section>
  );
}

function RestartRow({ entry }: { entry: PresentedDesktopRestart }) {
  return (
    <li className="space-y-1 py-3">
      <p className="text-base text-fg">{entry.summary}</p>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-muted">
        <StatusBadge status={entry.badge} icon={entry.gaveUp ? OctagonX : RotateCcw} />
        {entry.detail ? <span>{entry.detail}</span> : null}
        <TimeText value={entry.at} />
      </div>
      <TechnicalDetails>
        <dl className="space-y-1 text-xs">
          {entry.technical.map(([term, value]) => (
            <div key={term} className="flex min-w-0 gap-3">
              <dt className="shrink-0 text-fg-muted">{term}</dt>
              <dd className="min-w-0 font-mono break-all text-fg-secondary">{value}</dd>
            </div>
          ))}
        </dl>
      </TechnicalDetails>
    </li>
  );
}
