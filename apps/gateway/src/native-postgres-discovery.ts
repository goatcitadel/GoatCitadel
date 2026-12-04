import fsSync from "node:fs";
import path from "node:path";

export interface NativePostgresCommands {
  initdb: string;
  pgCtl: string;
}

/**
 * Resolve the server tools inside a candidate bin directory.
 *
 * Client-only PostgreSQL packages ship psql/pg_dump without the server tools,
 * so require BOTH initdb and pg_ctl before claiming we can manage a cluster.
 */
export function nativePostgresCommandsInBinDir(
  binDir: string,
  platform: NodeJS.Platform,
): NativePostgresCommands | undefined {
  const exe = platform === "win32" ? ".exe" : "";
  const initdb = path.join(binDir, `initdb${exe}`);
  const pgCtl = path.join(binDir, `pg_ctl${exe}`);
  if (!fsSync.existsSync(initdb) || !fsSync.existsSync(pgCtl)) {
    return undefined;
  }
  return { initdb, pgCtl };
}

/**
 * Directories whose immediate children are PostgreSQL installations, i.e.
 * `<root>/<entry>/bin` is a candidate bin directory. One uniform rule covers
 * every mainstream layout:
 *   Windows      C:\Program Files\PostgreSQL\16\bin
 *   Debian       /usr/lib/postgresql/16/bin
 *   RHEL         /usr/pgsql-16/bin              (root /usr, entry pgsql-16)
 *   Homebrew     /opt/homebrew/opt/postgresql@16/bin
 *   Postgres.app /Applications/Postgres.app/Contents/Versions/16/bin
 *   EDB macOS    /Library/PostgreSQL/16/bin
 */
export function nativePostgresInstallRoots(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === "win32") {
    const roots = new Set<string>();
    for (const key of ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"]) {
      const base = env[key]?.trim();
      if (base) {
        roots.add(path.join(base, "PostgreSQL"));
      }
    }
    if (roots.size === 0) {
      roots.add(path.join("C:\\Program Files", "PostgreSQL"));
    }
    return [...roots];
  }
  if (platform === "darwin") {
    return [
      "/opt/homebrew/opt",
      "/usr/local/opt",
      "/Applications/Postgres.app/Contents/Versions",
      "/Library/PostgreSQL",
    ];
  }
  return ["/usr/lib/postgresql", "/usr", "/usr/local", "/opt/homebrew/opt"];
}

/**
 * Oldest PostgreSQL major GoatCitadel supports. Durable run history and MCP
 * task-run lists call `pg_input_is_valid`, which exists only in 16+.
 */
export const MIN_SUPPORTED_POSTGRES_MAJOR = 16;

function isTooOldNativePostgresMajor(major: number): boolean {
  return major > 0 && major < MIN_SUPPORTED_POSTGRES_MAJOR;
}

export function parseNativePostgresMajor(entryName: string): number {
  const match = /(\d+)(?:\.\d+)*$/.exec(entryName.trim());
  return match ? Number.parseInt(match[1] ?? "", 10) || 0 : 0;
}

export function highestVersionedNativePostgresCommands(
  roots: string[],
  platform: NodeJS.Platform,
): NativePostgresCommands | undefined {
  const candidates: Array<{ major: number; commands: NativePostgresCommands }> = [];
  for (const root of roots) {
    let entries: string[];
    try {
      entries = fsSync.readdirSync(root);
    } catch {
      // Root absent or unreadable — normal on most machines.
      continue;
    }
    for (const entry of entries) {
      const commands = nativePostgresCommandsInBinDir(path.join(root, entry, "bin"), platform);
      if (commands) {
        const major = parseNativePostgresMajor(entry);
        if (isTooOldNativePostgresMajor(major)) {
          continue;
        }
        candidates.push({ major, commands });
      }
    }
  }
  candidates.sort((left, right) => right.major - left.major);
  return candidates[0]?.commands;
}

/**
 * Locate a single client tool (e.g. pg_dump) in the standard per-platform
 * install roots, preferring the highest major version. Unlike the server-tool
 * lookup this accepts client-only installs, since backups only need the client.
 */
export function discoverNativePostgresTool(
  tool: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const fileName = platform === "win32" ? `${tool}.exe` : tool;
  const candidates: Array<{ major: number; command: string }> = [];
  for (const root of nativePostgresInstallRoots(platform, env)) {
    let entries: string[];
    try {
      entries = fsSync.readdirSync(root);
    } catch {
      // Root absent or unreadable — normal on most machines.
      continue;
    }
    for (const entry of entries) {
      const command = path.join(root, entry, "bin", fileName);
      if (fsSync.existsSync(command)) {
        candidates.push({ major: nativePostgresToolMajor(root, entry), command });
      }
    }
  }
  candidates.sort((left, right) => right.major - left.major);
  return candidates[0]?.command;
}

/**
 * Unversioned entries such as Homebrew's `libpq` symlink into a versioned
 * keg (`Cellar/libpq/18.0`), so read the major from the resolved path when the
 * entry name carries none; otherwise a newer libpq would lose to postgresql@16.
 */
function nativePostgresToolMajor(root: string, entry: string): number {
  const named = parseNativePostgresMajor(entry);
  if (named > 0) {
    return named;
  }
  try {
    const resolved = path.basename(fsSync.realpathSync(path.join(root, entry)));
    const match = /^(\d+)/.exec(resolved);
    return match ? Number.parseInt(match[1] ?? "", 10) || 0 : 0;
  } catch {
    return 0;
  }
}

export function nativePostgresCommandsFromPathEnv(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): NativePostgresCommands | undefined {
  const rawPath = env.PATH ?? env.Path;
  if (!rawPath?.trim()) {
    return undefined;
  }
  for (const entry of rawPath.split(platform === "win32" ? ";" : ":")) {
    const dir = entry.trim().replace(/^"+|"+$/g, "");
    if (!dir) {
      continue;
    }
    const commands = nativePostgresCommandsInBinDir(dir, platform);
    if (commands) {
      if (isTooOldNativePostgresMajor(pathBinDirMajor(dir))) {
        continue;
      }
      return commands;
    }
  }
  return undefined;
}

/**
 * Major version named by a bin directory's parent (`.../PostgreSQL/15/bin`,
 * `.../postgresql/15/bin`, `.../pgsql-15/bin`); 0 when the parent is not a
 * version directory. Deliberately stricter than parseNativePostgresMajor so an
 * arbitrary directory that merely ends in digits is never read as a version.
 */
function pathBinDirMajor(binDir: string): number {
  const parent = path.basename(path.dirname(binDir));
  return /^(?:postgres(?:ql)?|pgsql)?[-@]?\d+(?:\.\d+)*$/i.test(parent.trim()) ? parseNativePostgresMajor(parent) : 0;
}

/**
 * Server installs that discovery skipped because they are older than
 * MIN_SUPPORTED_POSTGRES_MAJOR. Used only so refusal messages can name them.
 */
export function listTooOldNativePostgresInstalls(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Array<{ major: number; binDir: string }> {
  const found = new Map<string, { major: number; binDir: string }>();
  const rawPath = env.PATH ?? env.Path;
  for (const entry of rawPath?.trim() ? rawPath.split(platform === "win32" ? ";" : ":") : []) {
    const dir = entry.trim().replace(/^"+|"+$/g, "");
    const major = dir ? pathBinDirMajor(dir) : 0;
    if (dir && isTooOldNativePostgresMajor(major) && nativePostgresCommandsInBinDir(dir, platform)) {
      found.set(dir, { major, binDir: dir });
    }
  }
  for (const root of nativePostgresInstallRoots(platform, env)) {
    let entries: string[];
    try {
      entries = fsSync.readdirSync(root);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const binDir = path.join(root, entry, "bin");
      const major = parseNativePostgresMajor(entry);
      if (isTooOldNativePostgresMajor(major) && nativePostgresCommandsInBinDir(binDir, platform)) {
        found.set(binDir, { major, binDir });
      }
    }
  }
  return [...found.values()];
}

/**
 * Locate a PostgreSQL server installation already present on the host. PATH
 * wins because it is the most deliberate signal the operator can give; only
 * then do we fall back to scanning the standard per-platform install roots,
 * preferring the highest major version found.
 */
export function discoverNativePostgresCommands(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): NativePostgresCommands | undefined {
  return (
    nativePostgresCommandsFromPathEnv(platform, env) ??
    highestVersionedNativePostgresCommands(nativePostgresInstallRoots(platform, env), platform)
  );
}
