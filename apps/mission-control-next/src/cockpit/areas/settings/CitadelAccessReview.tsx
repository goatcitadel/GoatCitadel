import { TechnicalDetails } from "../../ui/TechnicalDetails";
import type { CitadelAccessSnapshot } from "@goatcitadel/contracts";
import { formatAbsoluteTime } from "@goatcitadel/mission-control-shared/content/format";
import {
  presentChamberSensitivity,
  presentCitadelLifecycle,
  presentModelPolicy,
  presentRiskPosture,
  presentWardEffect,
} from "./citadel-vocabulary";
import { Button } from "../../ui/Button";
import { CITADEL_PAGE_LABELS } from "../../../app/route-model";

function ReviewGroup({ label, items }: { label: string; items: string[] }) {
  return (
    <div>
      <h5 className="font-medium">
        {label} · {items.length}
      </h5>
      {items.length ? (
        <ul className="max-h-48 space-y-1 overflow-y-auto break-words">
          {items.map((item, index) => (
            <li key={index}>{item}</li>
          ))}
        </ul>
      ) : (
        <p>None</p>
      )}
    </div>
  );
}

export function CitadelAccessReview({
  snapshot,
  onAccept,
}: {
  snapshot: CitadelAccessSnapshot | null;
  onAccept: () => void;
}) {
  if (!snapshot)
    return (
      <p role="alert" className="text-sm text-status-waiting">
        Refresh to retrieve the current rules. Your draft is retained.
      </p>
    );
  const { charter, chambers, record } = snapshot.structure;
  const chamberName = (chamberId: string) =>
    chambers.find((chamber) => chamber.chamberId === chamberId)?.name ?? "Another Chamber";
  const expires = (value: string | null | undefined) => (value ? formatAbsoluteTime(value) : "never");
  const savedRecords = [
    {
      label: "Charter",
      items: charter
        ? [
            `${charter.purpose} (risk setting: ${presentRiskPosture(charter.riskPosture)}; model policy: ${presentModelPolicy(charter.modelPolicyDefault)})`,
          ]
        : [],
    },
    {
      label: "Chambers",
      items: chambers.map(
        (item) => `${item.name} (${presentChamberSensitivity(item.sensitivity)}${item.sealed ? ", sealed" : ""})`,
      ),
    },
    { label: CITADEL_PAGE_LABELS["citadel-council"], items: snapshot.council.map((item) => item.agentId) },
    {
      label: "Passages",
      items: snapshot.passages.map(
        (item) =>
          `${item.sourceChamberId ? chamberName(item.sourceChamberId) : "All Chambers"} → another Citadel: ${item.allowedFields.join(", ") || "No fields"}; expires ${expires(item.expiresAt)}`,
      ),
    },
    { label: "Members", items: snapshot.members.map((item) => `${item.subjectId}: ${item.role}`) },
    {
      label: "Integration grants",
      items: snapshot.integrations.map(
        (item) =>
          `${item.provider} (${item.account ?? "Default account"}): ${item.mode} · ${item.capabilities.join(", ") || "No capabilities"}; expires ${expires(item.expiresAt)}`,
      ),
    },
  ];
  return (
    <section
      aria-label="Current Citadel access review"
      className="space-y-3 rounded-md border border-status-waiting/40 bg-sunken p-3 text-sm text-fg-secondary"
    >
      <h4 className="font-medium text-fg">Current access rules</h4>
      <p role="status">
        This Citadel&apos;s rules or saved records changed since your review. Check them below before retrying.
      </p>
      <p>
        {record?.name ?? snapshot.citadelId} · {record ? presentCitadelLifecycle(record.lifecycleStatus) : "No profile"}
      </p>
      <ReviewGroup
        label={CITADEL_PAGE_LABELS["citadel-wards"]}
        items={snapshot.wards.map((item) => `${item.name}: ${item.actionPattern} · ${presentWardEffect(item.effect)}`)}
      />
      <details>
        <summary className="cursor-pointer">Saved records</summary>
        <div className="mt-2 space-y-3">
          <p>These are saved with this Citadel. They don&apos;t restrict anything yet.</p>
          {savedRecords.map((group) => (
            <ReviewGroup key={group.label} {...group} />
          ))}
        </div>
      </details>
      <TechnicalDetails>
        <p className="break-all font-mono text-xs">Version: {snapshot.revision}</p>
        <ul className="break-all font-mono text-xs">
          {snapshot.passages.map((item, index) => (
            <li key={index}>
              Passage {item.sourceChamberId ?? "*"} → {item.destinationCitadelId}
            </li>
          ))}
        </ul>
      </TechnicalDetails>
      <Button disabled={record?.lifecycleStatus === "archived"} onClick={onAccept}>
        Use current access review
      </Button>
    </section>
  );
}
