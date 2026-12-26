import type { CitadelAccessSnapshot } from "@goatcitadel/contracts";
import { NativeButton, NoticeBanner } from "../primitives";
import { humanizeEnumToken } from "../shared/native-helpers";
import "./citadel-access-review.css";

function ReviewGroups({ groups }: { groups: Array<{ label: string; items: string[] }> }) {
  return (
    <div className="mc-next-citadel-access-groups">
      {groups.map(({ label, items }) => (
        <div key={label}>
          <h4>{label}</h4>
          {items.length ? (
            <ul>
              {items.map((item, index) => (
                <li key={index}>{item}</li>
              ))}
            </ul>
          ) : (
            <p>None</p>
          )}
        </div>
      ))}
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
  return (
    <section className="mc-next-citadel-access-review" aria-label="Current Citadel access review">
      <NoticeBanner
        tone="warning"
        message="This Citadel's rules or saved records changed. Review them before retrying."
      />
      {snapshot ? (
        <>
          <h3>Current access rules</h3>
          <p>
            {snapshot.structure.record?.name ?? snapshot.citadelId} ·{" "}
            {snapshot.structure.record?.lifecycleStatus ?? "No profile"}
          </p>
          <ReviewGroups
            groups={[
              {
                label: "Wards",
                items: snapshot.wards.map(
                  (item) => `${item.name}: ${item.actionPattern} · ${humanizeEnumToken(item.effect)}`,
                ),
              },
            ]}
          />
          <h3>Saved records</h3>
          <p>These are saved with this Citadel. They don&apos;t restrict anything yet.</p>
          <ReviewGroups
            groups={[
              {
                label: "Charter",
                items: snapshot.structure.charter
                  ? [
                      `${snapshot.structure.charter.purpose} (risk posture: ${humanizeEnumToken(snapshot.structure.charter.riskPosture)}; model policy: ${humanizeEnumToken(snapshot.structure.charter.modelPolicyDefault)})`,
                    ]
                  : [],
              },
              {
                label: "Chambers",
                items: snapshot.structure.chambers.map(
                  (item) => `${item.name} (${item.sensitivity}${item.sealed ? ", sealed" : ""})`,
                ),
              },
              { label: "Council", items: snapshot.council.map((item) => item.agentId) },
              {
                label: "Passages",
                items: snapshot.passages.map(
                  (item) =>
                    `${item.sourceChamberId ?? "All Chambers"} → ${item.destinationCitadelId}: ${item.allowedFields.join(", ") || "No fields"}; expires ${item.expiresAt ?? "never"}`,
                ),
              },
              { label: "Members", items: snapshot.members.map((item) => `${item.subjectId}: ${item.role}`) },
              {
                label: "Integration grants",
                items: snapshot.integrations.map(
                  (item) =>
                    `${item.provider} (${item.account ?? "Default account"}): ${item.mode} · ${item.capabilities.join(", ") || "No capabilities"}; expires ${item.expiresAt ?? "never"}`,
                ),
              },
            ]}
          />
          <NativeButton
            variant="outline"
            onClick={onAccept}
            disabled={snapshot.structure.record?.lifecycleStatus === "archived"}
          >
            Use current access review
          </NativeButton>
        </>
      ) : (
        <p>Reload this page to retrieve a current review. Your draft is retained.</p>
      )}
    </section>
  );
}
