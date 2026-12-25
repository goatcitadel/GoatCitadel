import { AsyncLocalStorage } from "node:async_hooks";
import { BudgetExceededError, DAILY_SPENDING_RESET_NOTE, type DailySpendingStatus } from "@goatcitadel/contracts";
import type { BeginModelUsageDispatchInput } from "@goatcitadel/gateway-core";
import { resolveDailyUsdLimit } from "../daily-usd-limit.js";
import { LlmDispatchGuardRejectedError } from "./llm-dispatch-guard.js";

export type DispatchBilling = {
  readonly credential: Pick<BeginModelUsageDispatchInput["credential"], "usagePool">;
  readonly pricing?: BeginModelUsageDispatchInput["pricing"];
};

interface DailyCostStorage {
  readonly costLedger: {
    summary(scope: "day", fromIso: string, toIso: string): Promise<{ costUsd: number }[]>;
    countUnpricedMeteredCalls(fromIso: string, toIso: string): Promise<number>;
  };
}

interface CallBillingReader {
  describeCallBilling(providerId: string | undefined, model: string | undefined): DispatchBilling;
}

const DAY_MS = 24 * 60 * 60_000;
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const WAYS_ON = "Raise or remove the limit in Settings › Safety, or switch to a subscription or local model.";

export class DailySpendingLimitError extends BudgetExceededError {}

/** The operator's daily spending limit, when it is what refused a model call. */
export function readDailySpendingRefusal(error: unknown): DailySpendingLimitError | undefined {
  if (error instanceof DailySpendingLimitError) return error;
  return error instanceof LlmDispatchGuardRejectedError && error.cause instanceof DailySpendingLimitError
    ? error.cause
    : undefined;
}

/** Subscriptions, local models and models that cost nothing send no bill for a call. */
function isBilledPerCall({ credential, pricing }: DispatchBilling): boolean {
  if (credential.usagePool === "subscription" || credential.usagePool === "local") return false;
  return !(pricing?.inputRateUsdPerMillion === 0 && pricing.outputRateUsdPerMillion === 0);
}

/**
 * Stops paid model calls once today's recorded cost reaches the operator's limit. There is no limit unless the
 * operator set one. A call's cost is known only after it ends, so calls already running can go past the limit.
 */
export class DailySpendingLimit {
  private readonly closingAnswer = new AsyncLocalStorage<{ callsLeft: number }>();

  public constructor(
    private readonly storage: DailyCostStorage,
    private readonly llm: CallBillingReader,
    /** Read for every call, so a change in Settings applies to the next one. */
    private readonly readBudgets: () => Parameters<typeof resolveDailyUsdLimit>[0],
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Runs before a provider call is recorded or sent. Its refusal is never retried or moved to another model. */
  public async authorize(call: DispatchBilling): Promise<void> {
    const reason = await this.readStop(call);
    if (!reason) return;
    const closing = this.closingAnswer.getStore();
    if (closing && closing.callsLeft > 0) {
      closing.callsLeft -= 1;
      return;
    }
    throw new LlmDispatchGuardRejectedError(new DailySpendingLimitError(reason));
  }

  /** The same answer before a call is prepared. A model that can't be looked up is left to the call itself to report. */
  public async readStopFor(providerId?: string, model?: string): Promise<string | undefined> {
    if (this.limitUsd() === undefined) return undefined;
    let billing: DispatchBilling;
    try {
      billing = this.llm.describeCallBilling(providerId, model);
    } catch {
      return undefined;
    }
    return await this.readStop(billing);
  }

  /** Why a call with this billing (a paid one when not given) would be refused now, or `undefined` when it may run. */
  public async readStop(call?: DispatchBilling): Promise<string | undefined> {
    const limitUsd = this.limitUsd();
    if (limitUsd === undefined || (call && !isBilledPerCall(call))) return undefined;
    if (limitUsd === 0) return `Your daily spending limit is $0, so paid models don't run. ${WAYS_ON}`;
    let spentUsd: number;
    try {
      spentUsd = await this.readSpentUsd(this.today());
    } catch {
      spentUsd = Number.NaN;
    }
    if (!Number.isFinite(spentUsd)) {
      return "Today's model cost could not be read, so your daily spending limit stopped this paid call. Try again, or remove the limit in Settings › Safety.";
    }
    if (spentUsd < limitUsd) return undefined;
    return `Today's spending limit is reached: ${usd.format(spentUsd)} of ${usd.format(limitUsd)} used. ${WAYS_ON} ${DAILY_SPENDING_RESET_NOTE}`;
  }

  /** Lets a reply that was already working make one call past the limit, to write up what it found. */
  public runClosingAnswer<T>(work: () => Promise<T>): Promise<T> {
    return this.closingAnswer.run({ callsLeft: 1 }, work);
  }

  public async readStatus(): Promise<DailySpendingStatus> {
    const today = this.today();
    const [spentUsd, unpricedCalls] = await Promise.all([
      this.readSpentUsd(today),
      this.storage.costLedger.countUnpricedMeteredCalls(today.from, today.to),
    ]);
    return {
      limitUsd: this.limitUsd() ?? null,
      spentUsd,
      unpricedCalls,
      resetsAt: new Date(Date.parse(today.from) + DAY_MS).toISOString(),
    };
  }

  private limitUsd(): number | undefined {
    return resolveDailyUsdLimit(this.readBudgets());
  }

  private today(): { from: string; to: string } {
    const to = this.now().toISOString();
    return { from: `${to.slice(0, 10)}T00:00:00.000Z`, to };
  }

  private async readSpentUsd({ from, to }: { from: string; to: string }): Promise<number> {
    const rows = await this.storage.costLedger.summary("day", from, to);
    return rows.reduce((sum, row) => sum + row.costUsd, 0);
  }
}

/** Adds today's spending to the Settings response. A part that can't be read is left out. */
export async function addSpendingSettings<S extends { revision: number }, T>(
  settings: S,
  generation: { runtimeReadsReady(): boolean; getRevision(): number },
  background: { readSettings(): Promise<T> } | undefined,
  limit: DailySpendingLimit | undefined,
): Promise<S & { automaticBackground?: T; dailySpending?: DailySpendingStatus }> {
  const [automaticBackground, dailySpending] = await Promise.all([
    background?.readSettings().catch(() => undefined),
    limit?.readStatus().catch(() => undefined),
  ]);
  if (!automaticBackground && !dailySpending) return settings;
  // A concurrent settings change can replace the live limits while usage is loading.
  if (!generation.runtimeReadsReady() || generation.getRevision() !== settings.revision) return settings;
  return {
    ...settings,
    ...(automaticBackground ? { automaticBackground } : {}),
    ...(dailySpending ? { dailySpending } : {}),
  };
}
