import { useQuery } from "@tanstack/react-query";
import { listBackups } from "@goatcitadel/mission-control-shared/api/system";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { Button } from "../../ui/Button";
import { Sheet } from "../../ui/Sheet";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import { TimeText } from "../../ui/TimeText";
import { BACKUP_INSPECT_PATH } from "./health-overview";

export const BACKUP_RECORDS_KEY = ["system", "backup-records"] as const;
const BACKUP_HASH = new URL(BACKUP_INSPECT_PATH, "http://cockpit.invalid").hash;

/** The installation's backup records, beside Health. The address opens it, so search and old bookmarks land here. */
export function BackupRecords() {
  const { pathname, search, hash, navigate } = useCockpitRoute();
  const open = hash === BACKUP_HASH;
  const records = useQuery({ queryKey: BACKUP_RECORDS_KEY, queryFn: () => listBackups(), enabled: open, staleTime: 0 });
  const items = records.isError ? undefined : records.data?.items;
  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) navigate(pathname + search, { replace: true });
      }}
      title="Backup records"
      sideOnDesktop
    >
      <div className="grid gap-3 text-sm text-fg-secondary">
        <p>Restoring is an offline step you run yourself, with GoatCitadel stopped.</p>
        {records.isLoading ? <p className="text-fg-muted">Loading backup records…</p> : null}
        {records.isError ? (
          <>
            <p className="text-status-failed">
              Backup records could not be read: {describeApiError(records.error).summary}
            </p>
            <div>
              <Button size="sm" onClick={() => void records.refetch()}>
                Try again
              </Button>
            </div>
          </>
        ) : null}
        {items?.length ? (
          <ul className="divide-y divide-line-subtle" aria-label="Backup records">
            {items.map((item) => (
              <li key={item.backupId} className="py-2">
                <TimeText value={item.createdAt} /> · {plural(item.files.length, "file")}
                <TechnicalDetails>
                  <p className="break-all font-mono text-xs">{item.backupId}</p>
                </TechnicalDetails>
              </li>
            ))}
          </ul>
        ) : items ? (
          <p className="text-fg-muted">No backup records yet.</p>
        ) : null}
      </div>
    </Sheet>
  );
}
