import path from "node:path";

/** File name of the dated copy `/dream` keeps beside `latest.md` on every run. */
export function buildMaintenanceSnapshotFileName(createdAt: string, runId: string): string {
  const timestamp = createdAt.replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-");
  return `${timestamp}-${runId.slice(-8)}.md`;
}

/** True only for those dated copies: `latest.md` and the operator's own notes in the same folder are not. */
export function isMaintenanceSnapshotFile(filePath: string): boolean {
  return (
    path.basename(path.dirname(filePath)) === "maintenance" &&
    /^\d{8}-\d{6}-[0-9a-f]{8}\.md$/.test(path.basename(filePath))
  );
}
