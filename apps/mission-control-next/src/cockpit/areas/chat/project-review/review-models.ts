import type { ReviewModelReceipt, ReviewRunRecord } from "@goatcitadel/contracts";

export interface ModelPart {
  /** The first model looks for problems. Each later one reads the changes too, and checks what was found. */
  role: "reads" | "checks";
  providerId?: string;
  model?: string;
  progress: NonNullable<ReviewModelReceipt["progress"]>;
  detail?: string;
}

/** What each chosen model did, in the order they read. A review that just started has nothing on record yet. */
export function modelParts({ project, modelReceipts }: ReviewRunRecord): ModelPart[] {
  return (project?.participants ?? []).map((participant, at) => {
    const receipt = modelReceipts[at];
    return {
      role: at === 0 ? "reads" : "checks",
      // A provider can hand a request on, so the model that answered counts.
      providerId: receipt?.providerId ?? participant.providerId,
      model: receipt?.model ?? participant.model,
      progress: receipt?.progress ?? "waiting",
      detail: receipt?.detail,
    };
  });
}
