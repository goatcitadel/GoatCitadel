import { createHash } from "node:crypto";
import {
  AgentConfigSchema,
  canonicalJsonString,
  changedAgentConfigFields,
  ConflictError,
  NotFoundError,
  type AgentConfig,
  type AgentRevisionPage,
  type AgentRevisionRecord,
  type AgentRevisionSource,
  type AgentRevisionSummary,
} from "@goatcitadel/contracts";
import type { DatabaseClient } from "./db.js";

interface AgentRevisionRow {
  agent_id: string;
  revision: number;
  config_json: string;
  config_sha256: string;
  source: AgentRevisionSource;
  actor_id: string | null;
  origin_agent_id: string | null;
  origin_revision: number | null;
  created_at: string;
}

export interface AgentRevisionChange {
  source: AgentRevisionSource;
  actorId?: string;
  origin?: { agentId: string; revision: number };
}

/** Saved versions of agent configurations. The profile repository adds one in the transaction that changes the profile. */
export class AgentProfileRevisionStore {
  private readonly insertStmt;
  private readonly getStmt;
  private readonly pageStmt;

  public constructor(db: DatabaseClient) {
    this.insertStmt = db.prepare(`
      INSERT INTO agent_profile_revisions (
        agent_id, revision, config_json, config_sha256, source, actor_id, origin_agent_id, origin_revision, created_at
      ) VALUES (
        @agentId, @revision, @configJson, @configSha256, @source, @actorId, @originAgentId, @originRevision, @createdAt
      )
    `);
    this.getStmt = db.prepare("SELECT * FROM agent_profile_revisions WHERE agent_id = ? AND revision = ?");
    this.pageStmt = db.prepare(`
      SELECT * FROM agent_profile_revisions
      WHERE agent_id = @agentId AND revision < @before
      ORDER BY revision DESC
      LIMIT @limit
    `);
  }

  public add(
    agentId: string,
    revision: number,
    config: AgentConfig,
    change: AgentRevisionChange,
    createdAt: string,
  ): void {
    const configJson = canonicalJsonString(AgentConfigSchema.parse(config));
    this.insertStmt.run({
      agentId,
      revision,
      configJson,
      configSha256: sha256(configJson),
      source: change.source,
      actorId: change.actorId ?? null,
      originAgentId: change.origin?.agentId ?? null,
      originRevision: change.origin?.revision ?? null,
      createdAt,
    });
  }

  /** Whether this version is saved and holds exactly these settings. An unreadable one does not. */
  public compare(agentId: string, revision: number, config: AgentConfig): "missing" | "same" | "different" {
    const row = this.getStmt.get<AgentRevisionRow>(agentId, revision);
    if (!row) return "missing";
    const saved = readConfig(row);
    return saved && !changedAgentConfigFields(saved, config).length ? "same" : "different";
  }

  /** The number to save the profile's settings under next. Numbers are never reused, even if the profile fell behind. */
  public next(agentId: string, live: number): number {
    const highest = this.pageStmt.all<AgentRevisionRow>({ agentId, before: Number.MAX_SAFE_INTEGER, limit: 1 })[0];
    return highest ? Math.max(highest.revision, live) + 1 : live;
  }

  public get(agentId: string, revision: number): AgentRevisionRecord {
    const row = this.getStmt.get<AgentRevisionRow>(agentId, revision);
    if (!row) throw new NotFoundError({ entity: "Agent version", id: `${agentId}/${revision}` });
    const config = readConfig(row);
    if (!config) {
      throw new ConflictError({
        message: `Version ${revision} of this agent can't be used. It was altered after it was saved, or a newer GoatCitadel saved it.`,
      });
    }
    return {
      ...summarize(row, this.pageStmt.all<AgentRevisionRow>({ agentId, before: revision, limit: 1 })[0]),
      config,
    };
  }

  public page(agentId: string, limit: number, before = Number.MAX_SAFE_INTEGER): AgentRevisionPage {
    // One extra row says whether there is more, and what the oldest version shown was changed from.
    const rows = this.pageStmt.all<AgentRevisionRow>({ agentId, before, limit: limit + 1 });
    const shown = rows.slice(0, limit);
    return {
      items: shown.map((row, index) => summarize(row, rows[index + 1])),
      ...(rows.length > limit ? { nextBefore: shown.at(-1)!.revision } : {}),
    };
  }
}

function summarize(row: AgentRevisionRow, previousRow: AgentRevisionRow | undefined): AgentRevisionSummary {
  const config = readConfig(row);
  const previous = previousRow && readConfig(previousRow);
  return {
    agentId: row.agent_id,
    revision: row.revision,
    source: row.source,
    ...(row.origin_agent_id !== null && row.origin_revision !== null
      ? { origin: { agentId: row.origin_agent_id, revision: row.origin_revision } }
      : {}),
    ...(config ? {} : { unreadable: true as const }),
    changedFields: config && previous ? changedAgentConfigFields(previous, config) : [],
    ...(row.actor_id === null ? {} : { actorId: row.actor_id }),
    sha256: row.config_sha256,
    createdAt: row.created_at,
  };
}

/** Nothing when the stored text is not what was saved, or holds settings this release does not know. */
function readConfig(row: AgentRevisionRow): AgentConfig | undefined {
  if (sha256(row.config_json) !== row.config_sha256) return undefined;
  return AgentConfigSchema.safeParse(JSON.parse(row.config_json)).data;
}

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
