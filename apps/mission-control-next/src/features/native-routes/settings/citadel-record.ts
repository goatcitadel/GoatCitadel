import type { CitadelRecord } from "@goatcitadel/contracts";

/** Apart from the archive and restore review because the Cockpit needs only this check at startup. */
export function hasCitadelRecord(record: CitadelRecord | undefined | null): record is CitadelRecord {
  return Boolean(
    record?.citadelId &&
    /^[a-f0-9]{64}$/.test(record.revision) &&
    record.name?.trim() &&
    record.slug &&
    ["active", "archived"].includes(record.lifecycleStatus),
  );
}
