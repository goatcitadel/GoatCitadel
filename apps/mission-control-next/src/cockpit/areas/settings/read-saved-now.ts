import { fetchSettings } from "@goatcitadel/mission-control-shared/api/client";
import { withFreshReads } from "@goatcitadel/mission-control-shared/api/fresh-reads";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";

/** A setting as saved now, never an answer to an older read; `undefined` when that can't be known. */
export async function readSavedNow<T>(
  read: (settings: RuntimeSettingsResponse) => T | undefined,
): Promise<{ value: T; revision: number } | undefined> {
  const latest = await withFreshReads(() => fetchSettings()).catch(() => undefined);
  const value = latest ? read(latest) : undefined;
  return latest && value !== undefined ? { value, revision: latest.revision } : undefined;
}
