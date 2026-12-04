import type { DatabaseClient } from "../db.js";
import type { PostgresDatabaseClient } from "./client.js";

/** PostgreSQL 16.0 as `server_version_num`. Durable run queries need `pg_input_is_valid` (16+). */
export const MIN_SUPPORTED_POSTGRES_SERVER_VERSION_NUM = 160000;

const SERVER_VERSION_NUM_SQL = "SELECT current_setting('server_version_num') AS server_version_num";

/** Thrown when the server is readable but older than the supported floor, so callers can treat it as non-retryable. */
export class UnsupportedPostgresServerVersionError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "UnsupportedPostgresServerVersionError";
  }
}

export function parsePostgresServerVersionNum(raw: unknown): number | undefined {
  const value = typeof raw === "string" ? (/^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN) : raw;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function enforcePostgresServerVersionFloor(raw: unknown): void {
  const versionNum = parsePostgresServerVersionNum(raw);
  if (versionNum === undefined) {
    throw new Error("GoatCitadel could not read the PostgreSQL server version (server_version_num).");
  }
  if (versionNum < MIN_SUPPORTED_POSTGRES_SERVER_VERSION_NUM) {
    throw new UnsupportedPostgresServerVersionError(
      `GoatCitadel needs PostgreSQL 16 or newer. The configured PostgreSQL server reports version ${Math.floor(versionNum / 10000)}.${versionNum % 10000}. Upgrade the server, or for the bundled database install PostgreSQL 16 or newer (or start Docker Desktop) and move the old data directory aside.`,
    );
  }
}

export async function assertSupportedPostgresServerVersion(client: PostgresDatabaseClient): Promise<void> {
  const row = await client.queryOne<{ server_version_num: unknown }>(SERVER_VERSION_NUM_SQL);
  enforcePostgresServerVersionFloor(row?.server_version_num);
}

/** Synchronous counterpart for the worker and sync-compatibility startup paths. */
export function assertSupportedPostgresServerVersionSync(db: DatabaseClient): void {
  const row = db.prepare(SERVER_VERSION_NUM_SQL).get<{ server_version_num: unknown }>();
  enforcePostgresServerVersionFloor(row?.server_version_num);
}
