import type { ModelUsageDispatchReconciliation, ModelUsageEventRecord } from "@goatcitadel/contracts";

export interface CallOutcome {
  value: ModelUsageDispatchReconciliation;
  /** The answer as the operator picks it. */
  choice: string;
  /** The same answer in the list of recent calls. */
  recorded: string;
  saved: (model: string) => string;
  /** What it does to the spend records. */
  totals: string;
}

export const CALL_OUTCOMES: readonly CallOutcome[] = [
  {
    value: "confirmed_not_dispatched",
    choice: "It never reached the provider",
    recorded: "Never reached the provider",
    saved: (model) => `The call to ${model} never reached the provider.`,
    totals: "It no longer counts in your spend records.",
  },
  {
    value: "confirmed_dispatched_usage_unknown",
    choice: "It reached the provider, but its usage is unknown",
    recorded: "Reached the provider, usage unknown",
    saved: (model) => `The call to ${model} reached the provider, but its usage is unknown.`,
    totals: "It counts as one call with an unknown cost, so spend totals stay a minimum.",
  },
  {
    value: "superseded_by_new_generation",
    choice: "A newer call replaced it",
    recorded: "Replaced by a newer call",
    saved: (model) => `A newer call replaced the call to ${model}.`,
    totals: "It stays on record as unclear, so spend totals stay a minimum.",
  },
];

/** What an answer changes. Only a call that never went out frees its budget and completes its chat's usage. */
export function describeOutcomeEffect(
  outcome: CallOutcome,
  call: Pick<ModelUsageEventRecord, "startedAt" | "sessionId">,
  now = new Date(),
): string {
  const free = outcome.value === "confirmed_not_dispatched";
  const effects = [outcome.totals];
  // The background budget is kept per UTC day, so a call from an earlier day holds nothing back today.
  if (call.startedAt.slice(0, 10) === now.toISOString().slice(0, 10)) {
    effects.push(
      free
        ? "Background budget held for it is released."
        : "Background budget held for it stays held until the end of today (UTC).",
    );
  }
  if (call.sessionId) {
    effects.push(
      free
        ? "It no longer keeps GoatCitadel from learning from its conversation."
        : "It still keeps GoatCitadel from learning from its conversation.",
    );
  }
  return effects.join(" ");
}

export function describeRecordedOutcome(call: Pick<ModelUsageEventRecord, "dispatchReconciliation">): string {
  return (
    CALL_OUTCOMES.find((outcome) => outcome.value === call.dispatchReconciliation)?.recorded ??
    "Outcome unknown: it may not have reached the provider"
  );
}

export function describeUncertainty(call: Pick<ModelUsageEventRecord, "dispatchUncertaintyReason">): string {
  const reason = call.dispatchUncertaintyReason ?? "";
  if (reason === "process_restart_before_transport_acceptance") {
    return "GoatCitadel stopped while this call was starting.";
  }
  if (reason.endsWith("transport_acceptance_persistence_failed")) {
    return "GoatCitadel couldn't save that this call had started, so it cancelled it.";
  }
  return "GoatCitadel lost track of this call while it was starting.";
}
