/** Ends the stop reason when waiting for the next day helps, so a screen can offer that only when it is true. */
export const DAILY_SPENDING_RESET_NOTE = "The day starts again at midnight UTC.";

/** Today's recorded model cost against the operator's daily spending limit, by UTC day. */
export interface DailySpendingStatus {
  /** `null` when the operator has set no limit. */
  limitUsd: number | null;
  spentUsd: number;
  /** Finished calls today on a metered model whose cost is not known, so `spentUsd` leaves them out. */
  unpricedCalls: number;
  /** When the next UTC day starts. */
  resetsAt: string;
}
