/**
 * Files the Gateway keeps beside its database to manage upgrade backups. They describe this
 * runtime's own history, so an offline restore keeps them rather than copies from an archive.
 */

/** Which build last started cleanly, or that an offline restore replaced the data since. */
export const STARTED_BUILD_MARKER_FILE = "last-started-build.json";
/** The upgrade backups this runtime made, and which of them a restore superseded. */
export const UPGRADE_BACKUP_RECORD_FILE = "pre-upgrade-backups.json";

const UPGRADE_BACKUP_FILES = new Set([STARTED_BUILD_MARKER_FILE, UPGRADE_BACKUP_RECORD_FILE]);

/** Whether a path, in either slash style, names one of those files in any folder. */
export function isUpgradeBackupBookkeepingPath(relativePath: string): boolean {
  const name = relativePath.replaceAll("\\", "/").split("/").pop()?.toLowerCase() ?? "";
  return UPGRADE_BACKUP_FILES.has(name);
}
