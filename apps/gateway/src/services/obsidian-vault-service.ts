import type {
  IntegrationConnection,
  ObsidianIntegrationConfig,
  ObsidianIntegrationStatus,
} from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";
import type { AsyncStorage } from "@goatcitadel/storage";
import {
  assertObsidianConnectionWorks,
  carryOverObsidianSettings,
  createObsidianConnection,
  explainObsidianBlock,
  findObsidianConnection,
  readObsidianSettings,
} from "./obsidian-connection.js";
import {
  appendToObsidianNote,
  checkObsidianVault,
  openObsidianVault,
  readObsidianNote,
  type OpenObsidianVault,
} from "./obsidian-vault-files.js";
import { searchObsidianNotes } from "./obsidian-vault-search.js";

const log = logger.child("obsidian-vault");
const OBSIDIAN_STATUS_KEY = "obsidian_integration_status_v1";
const DEFAULT_SEARCH_LIMIT = 20;

interface ObsidianStatusState {
  vaultReachable: boolean;
  checkedAt: string;
  lastOperationAt?: string;
  lastError?: string;
}

export interface ObsidianSearchResult {
  relativePath: string;
  title: string;
  snippet: string;
  score: number;
}

/**
 * The vault behind the `/api/v1/integrations/obsidian` routes. It keeps nothing of its own: the Obsidian connection
 * under Capabilities holds the settings, whoever changes them.
 */
export class ObsidianVaultService {
  private carriedOver: Promise<void> | undefined;

  public constructor(
    private readonly storage: {
      systemSettings: Pick<AsyncStorage["systemSettings"], "get" | "set">;
      integrationConnections: Pick<AsyncStorage["integrationConnections"], "list" | "create" | "update">;
    },
  ) {}

  /** Settings made through the API before the connection held them move into it, before anything reads either. */
  public async findConnection(): Promise<IntegrationConnection | undefined> {
    this.carriedOver ??= carryOverObsidianSettings(this.storage);
    try {
      await this.carriedOver;
    } catch (error) {
      this.carriedOver = undefined;
      throw error;
    }
    return findObsidianConnection(this.storage.integrationConnections);
  }

  /** Start-up runs this so the connection is on its page before anyone looks. A failure is tried again on first use. */
  public async carryOverApiSettings(): Promise<void> {
    try {
      await this.findConnection();
    } catch (error) {
      log.warn("Obsidian settings made through the API could not be moved into a connection yet", { error });
    }
  }

  public async getConfig(): Promise<ObsidianIntegrationConfig> {
    return toApiConfig(await this.findConnection());
  }

  public async updateConfig(input: Partial<ObsidianIntegrationConfig>): Promise<ObsidianIntegrationConfig> {
    const current = await this.findConnection();
    const before = toApiConfig(current);
    const enabled = input.enabled ?? before.enabled;
    const { vaultPath, folders } = readObsidianSettings({
      vaultPath: input.vaultPath ?? before.vaultPath,
      allowedFolders: input.allowedSubpaths ?? before.allowedSubpaths,
    });
    const config = {
      ...current?.config,
      vaultPath,
      allowedFolders: folders.join("\n"),
      allowAdding: (input.mode ?? before.mode) === "read_append",
    };
    const connections = this.storage.integrationConnections;
    if (vaultPath) await assertObsidianConnectionWorks(connections, { config, enabled }, current);
    if (!current) return toApiConfig(await createObsidianConnection(connections, { enabled, config }));
    return toApiConfig(
      await connections.update(current.connectionId, {
        enabled,
        config,
        ...(enabled ? { status: "connected" } : {}),
        expectedRevision: current.revision,
      }),
    );
  }

  public async getStatus(): Promise<ObsidianIntegrationStatus> {
    const connection = await this.findConnection();
    const config = toApiConfig(connection);
    const previous = (await this.storage.systemSettings.get<ObsidianStatusState>(OBSIDIAN_STATUS_KEY))?.value;
    const status: ObsidianStatusState = {
      ...(await checkVault(connection, config.enabled)),
      checkedAt: new Date().toISOString(),
      lastOperationAt: previous?.lastOperationAt,
    };
    await this.storage.systemSettings.set(OBSIDIAN_STATUS_KEY, status);
    return { ...config, ...status };
  }

  public async testConnection(): Promise<ObsidianIntegrationStatus> {
    return this.getStatus();
  }

  public async searchNotes(query: string, limit = DEFAULT_SEARCH_LIMIT): Promise<ObsidianSearchResult[]> {
    const { matches } = await searchObsidianNotes(await this.openVault("read"), query, { limit });
    await this.recordOperation();
    return matches.map(({ notePath, title, excerpt, score }) => ({
      relativePath: notePath,
      title,
      snippet: excerpt,
      score,
    }));
  }

  public async readNote(relativePath: string): Promise<{ relativePath: string; content: string }> {
    const { notePath, text } = await readObsidianNote(await this.openVault("read"), relativePath, Infinity);
    await this.recordOperation();
    return { relativePath: notePath, content: text };
  }

  /** `beforeWrite` runs once the note is open and nothing has been added: the last moment to refuse the write. */
  public async appendToNote(
    relativePath: string,
    markdownBlock: string,
    beforeWrite?: () => Promise<void>,
  ): Promise<{ relativePath: string; appendedAt: string }> {
    const vault = await this.openVault("add");
    const { notePath } = await appendToObsidianNote(vault, relativePath, markdownBlock, { beforeWrite });
    const appendedAt = new Date().toISOString();
    await this.recordOperation();
    return { relativePath: notePath, appendedAt };
  }

  public async captureInboxEntry(
    input: {
      id: string;
      request: string;
      type?: string;
      priority?: string;
      neededBy?: string;
      owner?: string;
      state?: string;
      taskLink?: string;
      decisionLink?: string;
      notes?: string;
    },
    beforeWrite?: () => Promise<void>,
  ): Promise<{ relativePath: string; appendedAt: string; row: string }> {
    const row = buildInboxRow(input);
    const appendResult = await this.appendToNote("GoatCitadel/Inbox/GoatCitadel Inbox.md", row, beforeWrite);
    return {
      ...appendResult,
      row,
    };
  }

  private async openVault(action: "read" | "add"): Promise<OpenObsidianVault> {
    const connection = await this.findConnection();
    const blocked = explainObsidianBlock(connection, action);
    if (blocked) throw new Error(blocked);
    return openObsidianVault(readObsidianSettings(connection!.config));
  }

  /** Notes when these routes last used the vault. What was read or written stands even if this can't be saved. */
  private async recordOperation(): Promise<void> {
    const now = new Date().toISOString();
    try {
      const current = (await this.storage.systemSettings.get<ObsidianStatusState>(OBSIDIAN_STATUS_KEY))?.value;
      await this.storage.systemSettings.set(OBSIDIAN_STATUS_KEY, {
        vaultReachable: true,
        checkedAt: now,
        lastError: current?.lastError,
        lastOperationAt: now,
      } satisfies ObsidianStatusState);
    } catch (error) {
      log.warn("the time the Obsidian vault was last used could not be saved", { error });
    }
  }
}

function toApiConfig(connection: IntegrationConnection | undefined): ObsidianIntegrationConfig {
  const { vaultPath, folders, mayAdd } = readObsidianSettings(connection?.config ?? {});
  return {
    enabled: connection?.enabled === true && connection.status === "connected",
    vaultPath,
    mode: mayAdd ? "read_append" : "read_only",
    allowedSubpaths: [...folders],
  };
}

async function checkVault(
  connection: IntegrationConnection | undefined,
  enabled: boolean,
): Promise<Pick<ObsidianStatusState, "vaultReachable" | "lastError">> {
  if (!connection || !enabled) return { vaultReachable: false };
  const settings = readObsidianSettings(connection.config);
  if (!settings.vaultPath) return { vaultReachable: false, lastError: explainObsidianBlock(connection, "read") };
  const { problem, isReachable } = await checkObsidianVault(settings);
  return { vaultReachable: isReachable, lastError: problem };
}

function buildInboxRow(input: {
  id: string;
  request: string;
  type?: string;
  priority?: string;
  neededBy?: string;
  owner?: string;
  state?: string;
  taskLink?: string;
  decisionLink?: string;
  notes?: string;
}): string {
  const cells = [
    sanitizeCell(input.id || "GC-IN-XXX"),
    sanitizeCell(input.request),
    sanitizeCell(input.type ?? "feature"),
    sanitizeCell(input.priority ?? "medium"),
    sanitizeCell(input.neededBy ?? ""),
    sanitizeCell(input.owner ?? "Unassigned"),
    sanitizeCell(input.state ?? "new"),
    sanitizeCell(input.taskLink ?? "[[GoatCitadel Tasks]]"),
    sanitizeCell(input.decisionLink ?? "-"),
    sanitizeCell(input.notes ?? ""),
  ];
  if (!cells[1]) {
    throw new Error("request is required");
  }
  return `| ${cells.join(" | ")} |`;
}

function sanitizeCell(value: string): string {
  return value.replaceAll("|", "\\|").trim();
}
