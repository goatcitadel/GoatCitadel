/** Every installation is created with this `budgets.dailyUsdHardCap`, so it does not show that anyone chose it. */
export const SHIPPED_DAILY_USD_HARD_CAP = 50;

const isDailyAmount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

/**
 * The daily spending limit the operator set, or `undefined` for none. Before there was a setting, the only way to
 * choose an amount was to write `dailyUsdHardCap` by hand, so a value other than the shipped one still counts until
 * a choice is saved. A saved `null` means "no limit".
 */
export function resolveDailyUsdLimit(
  budgets: { dailyUsdLimit?: number | null; dailyUsdHardCap?: number } | undefined,
): number | undefined {
  if (budgets?.dailyUsdLimit === null) return undefined;
  if (isDailyAmount(budgets?.dailyUsdLimit)) return budgets.dailyUsdLimit;
  const written = budgets?.dailyUsdHardCap;
  return isDailyAmount(written) && written !== SHIPPED_DAILY_USD_HARD_CAP ? written : undefined;
}
