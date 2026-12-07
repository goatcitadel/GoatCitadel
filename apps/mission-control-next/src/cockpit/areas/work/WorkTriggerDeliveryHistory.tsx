import type { TriggerPublicDelivery, TriggerPublicRecord } from "@goatcitadel/contracts";
import { TimeText } from "../../ui/TimeText";
import { triggerSelectClass } from "./WorkTriggerBindingDialogs";

export const sourceLabels = { webhook: "Webhook", gmail: "Gmail" } as const;
export const receiptLabels = { accepted: "Accepted", duplicate: "Duplicate", rejected: "Rejected" } as const;
const receiptColors = {
  accepted: "text-status-done",
  duplicate: "text-status-waiting",
  rejected: "text-status-failed",
} as const;

export function WorkTriggerDeliveryHistory({
  items,
  deliveries,
  selected,
  onSelect,
}: {
  items: TriggerPublicRecord[];
  deliveries: TriggerPublicDelivery[];
  selected: string;
  onSelect: (triggerId: string) => void;
}) {
  const filtered = selected ? deliveries.filter((item) => item.triggerId === selected) : deliveries;
  const byId = new Map(items.map((item) => [item.triggerId, item]));
  return (
    <section aria-labelledby="trigger-deliveries" className="mt-1 grid gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-display text-lg font-semibold" id="trigger-deliveries">
          Recent deliveries
        </h3>
        {items.length > 0 ? (
          <select
            className={triggerSelectClass}
            value={selected}
            onChange={(event) => onSelect(event.target.value)}
            aria-label="Filter by trigger"
          >
            <option value="">All triggers</option>
            {items.map((item) => (
              <option key={item.triggerId} value={item.triggerId}>
                {triggerName(item)}
              </option>
            ))}
          </select>
        ) : null}
      </div>
      {filtered.length === 0 ? (
        <p className="text-sm text-fg-secondary">No deliveries yet.</p>
      ) : (
        <ul className="m-0 list-none p-0">
          {filtered.map((receipt) => {
            const trigger = byId.get(receipt.triggerId);
            return (
              <li
                className="cockpit-trigger-delivery grid items-start gap-x-3 gap-y-1 border-t border-line-subtle py-2 text-sm"
                key={receipt.deliveryId}
              >
                <span className={`col-start-1 row-start-1 font-semibold ${receiptColors[receipt.outcome]}`}>
                  {receiptLabels[receipt.outcome]}
                </span>
                <span className="col-span-2 row-start-2 wrap-anywhere sm:col-span-1 sm:col-start-2 sm:row-start-1">
                  {trigger ? (
                    triggerName(trigger)
                  ) : (
                    <>
                      Trigger outside results <code>{receipt.triggerId}</code>
                    </>
                  )}
                  {receipt.test ? " · Test event" : ""}
                </span>
                <span className="col-span-2 row-start-3 text-fg-secondary sm:col-span-1 sm:col-start-3 sm:row-start-1">
                  {deliveryReason(receipt)}
                </span>
                <TimeText
                  className="col-start-2 row-start-1 text-right text-xs text-fg-muted sm:col-start-4"
                  value={receipt.receivedAt}
                />
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function GmailDeliveryGap({ at }: { at: string }) {
  return (
    <p className="basis-full text-sm text-status-waiting">
      Gmail history expired <TimeText value={at} />. Some messages may have been missed before delivery resumed.
    </p>
  );
}

export function triggerName(item?: TriggerPublicRecord) {
  return item?.jobName ?? (item ? sourceLabels[item.kind] + " trigger" : "Trigger");
}

export function contentLevel(gmail: NonNullable<TriggerPublicRecord["gmail"]>) {
  return gmail.includeFullContent ? "Full content when permitted" : "Headers and snippets";
}

export function deliveryReason(receipt: TriggerPublicDelivery): string {
  if (receipt.outcome === "duplicate") return "Event already received.";
  if (receipt.reason === "dispatch_pending") return "Waiting to start the job.";
  if (receipt.reason === "daily_run_cap") return "Daily run cap reached.";
  if (receipt.reason === "reviewed_job_unavailable") return "Reviewed job unavailable.";
  if (receipt.reason === "evidence_unavailable") return "The saved payload is unavailable.";
  if (receipt.reason === "reviewed_job_changed") return "The trigger or reviewed job changed.";
  if (receipt.reason === "reviewed_job_ended") return "The reviewed job has ended.";
  if (receipt.reason === "evidence_binding_changed") return "The delivery no longer matches the reviewed binding.";
  if (receipt.reason === "gmail_message_too_large") return "Gmail message exceeded the size limit.";
  return receipt.outcome === "accepted" ? "Job accepted for execution." : "The delivery could not start the job.";
}
