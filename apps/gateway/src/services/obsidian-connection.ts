import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { ValidationError, type ConnectorDiagnosticReport, type IntegrationConnection } from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import {
  checkObsidianVault,
  isInside,
  listInWords,
  splitPath,
  type ObsidianVaultLocation,
} from "./obsidian-vault-files.js";

export const OBSIDIAN_CATALOG_ID = "productivity.obsidian";
const API_SETTINGS_KEY = "obsidian_integration_v1";
/** The same in every Gateway: when two move the API settings at once, the database lets only one make the connection. */
const MOVED_CONNECTION_ID = "8f1c2d5e-6b3a-4e7d-9a40-2c7b5d8e1f36";
/** The folder the API settings meant when they named none. */
const API_DEFAULT_FOLDER = "GoatCitadel";
const MAX_CONNECTIONS = 1_000;

type Connections = AsyncStorage["integrationConnections"];

/** What an Obsidian connection's form says: the vault, the folders in it that may be used, and whether notes may grow. */
export interface ObsidianSettings extends ObsidianVaultLocation {
  readonly mayAdd: boolean;
}

/** Settings made through the API before a connection held them. */
interface ObsidianApiSettings {
  enabled?: boolean;
  vaultPath?: string;
  mode?: string;
  allowedSubpaths?: string[];
  movedToConnection?: string;
}

/**
 * Reads the form's fields. They are stored as typed, because the page compares what it saved with the reply, so all
 * tidying happens here. A folder outside the vault stays in the list, where it is refused and gives no access.
 */
export function readObsidianSettings(config: Record<string, unknown>): ObsidianSettings {
  const { vaultPath: typedPath, allowedFolders, allowAdding } = config;
  const vaultPath = typeof typedPath === "string" ? withoutQuotes(typedPath) : "";
  const lines: unknown[] = typeof allowedFolders === "string" ? allowedFolders.split(/\r?\n/u) : asList(allowedFolders);
  const folders = lines
    .filter((line) => typeof line === "string")
    .map((line) => readFolder(line, vaultPath))
    .filter(Boolean);
  return {
    vaultPath,
    folders: [...new Set(folders)],
    mayAdd: allowAdding === undefined || allowAdding === null || allowAdding === true || allowAdding === "true",
  };
}

/** The connection GoatCitadel uses: the one that holds a vault, or the first one added while none does. */
export async function findObsidianConnection(
  connections: Pick<Connections, "list">,
): Promise<IntegrationConnection | undefined> {
  const found = await listObsidianConnections(connections);
  return found.find(holdsVault) ?? found[0];
}

/** Why the vault can't be used for this now, and where to change that; undefined when it can. */
export function explainObsidianBlock(
  connection: IntegrationConnection | undefined,
  action: "read" | "add",
): string | undefined {
  const { vaultPath, mayAdd } = readObsidianSettings(connection?.config ?? {});
  if (!connection || !vaultPath) return "No Obsidian vault is set up. Add one under Capabilities › Connectors.";
  if (!connection.enabled || connection.status !== "connected") {
    return "The Obsidian connection is off. Switch it on under Capabilities › Connectors.";
  }
  if (action === "add" && !mayAdd) {
    return "GoatCitadel may only read this vault. To let it add to notes, change the Obsidian connection under Capabilities › Connectors.";
  }
  return undefined;
}

/**
 * Refuses a vault or folder that can't work before it is stored. Renaming a connection or switching it off never needs
 * the vault, so both still work while its drive is unplugged.
 */
export async function assertObsidianConnectionWorks(
  connections: Pick<Connections, "list">,
  next: { config: Record<string, unknown>; enabled: boolean },
  current?: IntegrationConnection,
): Promise<void> {
  const { vaultPath, folders } = readObsidianSettings(next.config);
  if (current && (current.enabled || !next.enabled)) {
    const before = readObsidianSettings(current.config);
    if (isDeepStrictEqual([before.vaultPath, before.folders], [vaultPath, folders])) return;
  }
  const other = (await listObsidianConnections(connections)).find(
    (connection) => connection.connectionId !== current?.connectionId && holdsVault(connection),
  );
  if (other) {
    throw new ValidationError({
      message: `GoatCitadel uses one Obsidian vault at a time, and “${other.label}” already has one. Change that connection, or remove it first.`,
    });
  }
  const { problem } = await checkObsidianVault({ vaultPath, folders });
  if (problem) throw new ValidationError({ message: problem });
}

/** What the connection's own test reports: whether the vault opens, and what Chat may do in it. */
export async function runObsidianLiveChecks(
  connection: IntegrationConnection,
): Promise<ConnectorDiagnosticReport["checks"]> {
  const settings = readObsidianSettings(connection.config);
  const { problem, hasNotes } = await checkObsidianVault(settings);
  if (problem) return [{ key: "vault_folder", status: "fail", message: problem }];
  const { vaultPath, folders, mayAdd } = settings;
  const where = folders.length > 0 ? listInWords(folders.map((folder) => `“${folder}”`)) : "the whole vault";
  return [
    {
      key: "vault_folder",
      status: hasNotes ? "pass" : "warn",
      message: `GoatCitadel can open “${vaultPath}”${hasNotes ? " and found notes in it." : ", but it has no notes yet."}`,
    },
    {
      key: "vault_access",
      status: "pass",
      message: `Chat may ${mayAdd ? "read and add to" : "only read"} notes in ${where}.`,
    },
  ];
}

/**
 * Moves settings made through the API into a connection, so both show the same thing. It runs once: the old settings
 * stay where they were, marked with the connection that took them over, and removing that connection is final.
 */
export async function carryOverObsidianSettings(storage: {
  systemSettings: Pick<AsyncStorage["systemSettings"], "get" | "set">;
  integrationConnections: Pick<Connections, "list" | "create" | "update">;
}): Promise<void> {
  const saved = (await storage.systemSettings.get<ObsidianApiSettings>(API_SETTINGS_KEY))?.value;
  if (!saved?.vaultPath?.trim() || saved.movedToConnection) return;
  const connections = await listObsidianConnections(storage.integrationConnections);
  const target = connections.find(holdsVault) ?? (await storeApiSettings(storage, saved, connections[0]));
  await storage.systemSettings.set(API_SETTINGS_KEY, { ...saved, movedToConnection: target.connectionId });
}

async function storeApiSettings(
  storage: { integrationConnections: Pick<Connections, "create" | "update"> },
  saved: ObsidianApiSettings,
  existing: IntegrationConnection | undefined,
): Promise<IntegrationConnection> {
  // The old settings took a path from the folder the Gateway runs in; the form needs a full one.
  const vaultPath = path.resolve(saved.vaultPath!.trim());
  const listed = saved.allowedSubpaths?.length ? saved.allowedSubpaths : [API_DEFAULT_FOLDER];
  const { folders } = readObsidianSettings({ vaultPath, allowedFolders: listed });
  const outermost = folders.filter((folder) => !folders.some((other) => folder.startsWith(`${other}/`)));
  const settings = {
    enabled: saved.enabled === true,
    config: {
      ...existing?.config,
      vaultPath,
      allowedFolders: outermost.join("\n"),
      allowAdding: saved.mode !== "read_only",
    },
  };
  return existing
    ? storage.integrationConnections.update(existing.connectionId, { ...settings, expectedRevision: existing.revision })
    : createObsidianConnection(storage.integrationConnections, { ...settings, connectionId: MOVED_CONNECTION_ID });
}

export async function createObsidianConnection(
  connections: Pick<Connections, "create">,
  settings: { enabled: boolean; config: Record<string, unknown>; connectionId?: string },
): Promise<IntegrationConnection> {
  return connections.create({
    ...settings,
    catalogId: OBSIDIAN_CATALOG_ID,
    kind: "productivity",
    key: "obsidian",
    label: "Obsidian",
  });
}

async function listObsidianConnections(connections: Pick<Connections, "list">): Promise<IntegrationConnection[]> {
  const productivity = await connections.list("productivity", MAX_CONNECTIONS);
  return productivity
    .filter((connection) => connection.catalogId === OBSIDIAN_CATALOG_ID)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.connectionId.localeCompare(b.connectionId));
}

export function holdsVault(connection: IntegrationConnection): boolean {
  return readObsidianSettings(connection.config).vaultPath !== "";
}

function readFolder(line: string, vaultPath: string): string {
  const typed = withoutQuotes(line);
  const isInVault = vaultPath !== "" && path.isAbsolute(typed) && isInside(vaultPath, typed);
  return splitPath(isInVault ? path.relative(vaultPath, typed) : typed).join("/");
}

/** Windows puts quotes around a path it copies. */
function withoutQuotes(value: string): string {
  return value
    .trim()
    .replace(/^"(.*)"$/u, "$1")
    .trim();
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
