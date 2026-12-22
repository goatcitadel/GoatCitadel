import { randomUUID } from "node:crypto";
import type { DatabaseClient } from "./db.js";
import type {
  PromptPackDiagnosticMetadata,
  PromptPackPolicySource,
  PromptPackPolicyV2,
  PromptPackRecord,
  PromptPackTemplateMatch,
  PromptPackTestRecord,
  RunVariableSchema,
} from "@goatcitadel/contracts";
import {
  DEFAULT_PROMPT_PACK_POLICY_V2,
  hashRunVariableSchema,
  normalizeRunVariableSchema,
} from "@goatcitadel/contracts";
import { ConflictError, NotFoundError } from "@goatcitadel/contracts";
import { hashPromptPackPolicyV2, parsePromptPackPolicyV2, stringifyPromptPackPolicyV2 } from "./prompt-pack-policy.js";

interface PromptPackRow {
  pack_id: string;
  name: string;
  source_label: string | null;
  test_count: number;
  policy_v2_json: string | null;
  policy_v2_hash: string | null;
  policy_v2_source: string | null;
  content_sha256?: string | null;
  run_variable_schema_json?: string | null;
  run_variable_schema_hash?: string | null;
  created_at: string;
  updated_at: string;
}

interface PromptPackTestRow {
  test_id: string;
  pack_id: string;
  code: string;
  title: string;
  prompt: string;
  order_index: number;
  mode: string | null;
  tool_tier: string | null;
  diagnostic_metadata_json: string | null;
  created_at: string;
}

export interface PromptPackWriteInput {
  packId?: string;
  name: string;
  sourceLabel?: string;
  contentSha256?: string;
  tests: Array<{
    code: string;
    title: string;
    prompt: string;
    orderIndex: number;
    mode?: string;
    toolTier?: string;
    diagnosticMetadata?: PromptPackDiagnosticMetadata;
  }>;
  policyV2?: PromptPackPolicyV2;
  policySource?: PromptPackPolicySource;
  runVariableSchema?: RunVariableSchema;
}

/**
 * Every table that names a pack, children first: SQLite enforces foreign keys, and a benchmark's items go before its
 * run. Each table's own children (a comparison's judgments, a campaign's passes, a regression's results) go with it
 * through their `ON DELETE CASCADE`.
 */
const PACK_CASCADE_TABLES = [
  "prompt_pack_benchmark_items",
  "prompt_pack_benchmark_runs",
  "prompt_pack_benchmark_item_dedup_audit",
  "prompt_pack_human_reviews_v2",
  "prompt_pack_auto_scores_v2",
  "prompt_pack_scores",
  "prompt_pack_runs",
  "prompt_pack_tests",
  "model_comparison_runs",
  "prompt_retune_campaigns",
  "replay_regression_runs",
  "prompt_packs",
] as const;
/** Made by its own repository on first use, so a pack nobody compared may find it missing. */
const LAZY_PACK_TABLES: ReadonlySet<string> = new Set(["model_comparison_runs"]);

export class PromptPackRepository {
  private readonly getPackStmt;
  private readonly listPacksStmt;
  private readonly upsertPackStmt;
  private readonly createPackStmt;
  private readonly deleteTestsByPackStmt;
  private readonly insertTestStmt;
  private readonly listTestsStmt;
  private readonly getTestStmt;

  public constructor(private readonly db: DatabaseClient) {
    this.getPackStmt = db.prepare("SELECT * FROM prompt_packs WHERE pack_id = ?");
    this.listPacksStmt = db.prepare(`
      SELECT * FROM prompt_packs
      ORDER BY updated_at DESC
      LIMIT @limit
    `);
    this.createPackStmt = db.prepare(`
      INSERT INTO prompt_packs (
        pack_id, name, source_label, test_count,
        policy_v2_json, policy_v2_hash, policy_v2_source,
        content_sha256, run_variable_schema_json, run_variable_schema_hash,
        created_at, updated_at
      )
      VALUES (
        @packId, @name, @sourceLabel, @testCount,
        @policyV2Json, @policyV2Hash, @policyV2Source,
        @contentSha256, @runVariableSchemaJson, @runVariableSchemaHash,
        @createdAt, @updatedAt
      )
      ON CONFLICT(pack_id) DO NOTHING
    `);
    this.upsertPackStmt = db.prepare(`
      INSERT INTO prompt_packs (
        pack_id, name, source_label, test_count,
        policy_v2_json, policy_v2_hash, policy_v2_source,
        content_sha256, run_variable_schema_json, run_variable_schema_hash,
        created_at, updated_at
      )
      VALUES (
        @packId, @name, @sourceLabel, @testCount,
        @policyV2Json, @policyV2Hash, @policyV2Source,
        @contentSha256, @runVariableSchemaJson, @runVariableSchemaHash,
        @createdAt, @updatedAt
      )
      ON CONFLICT(pack_id) DO UPDATE SET
        name = excluded.name,
        source_label = excluded.source_label,
        test_count = excluded.test_count,
        policy_v2_json = excluded.policy_v2_json,
        policy_v2_hash = excluded.policy_v2_hash,
        policy_v2_source = excluded.policy_v2_source,
        content_sha256 = COALESCE(excluded.content_sha256, prompt_packs.content_sha256),
        run_variable_schema_json = excluded.run_variable_schema_json,
        run_variable_schema_hash = excluded.run_variable_schema_hash,
        updated_at = excluded.updated_at
    `);
    this.deleteTestsByPackStmt = db.prepare("DELETE FROM prompt_pack_tests WHERE pack_id = ?");
    this.insertTestStmt = db.prepare(`
      INSERT INTO prompt_pack_tests (
        test_id, pack_id, code, title, prompt, order_index, mode, tool_tier, diagnostic_metadata_json, created_at
      )
      VALUES (
        @testId, @packId, @code, @title, @prompt, @orderIndex, @mode, @toolTier, @diagnosticMetadataJson, @createdAt
      )
    `);
    this.listTestsStmt = db.prepare(`
      SELECT * FROM prompt_pack_tests
      WHERE pack_id = @packId
      ORDER BY order_index ASC, created_at ASC
      LIMIT @limit
    `);
    this.getTestStmt = db.prepare("SELECT * FROM prompt_pack_tests WHERE test_id = ?");
  }

  public getPack(packId: string): PromptPackRecord {
    const row = toPromptPackRow(this.getPackStmt.get(packId));
    if (!row) {
      throw new NotFoundError({ entity: "Prompt pack", id: packId });
    }
    return mapPackRow(row);
  }

  public listPacks(limit = 100): PromptPackRecord[] {
    const rows = toPromptPackRows(
      this.listPacksStmt.all({
        limit: Math.max(1, Math.min(limit, 1000)),
      }),
    );
    return rows.map(mapPackRow);
  }

  public listTests(packId: string, limit = 1000): PromptPackTestRecord[] {
    const rows = toPromptPackTestRows(
      this.listTestsStmt.all({
        packId,
        limit: Math.max(1, Math.min(limit, 5000)),
      }),
    );
    return rows.map(mapTestRow);
  }

  public listTestsForExistingPack(packId: string, limit: number): PromptPackTestRecord[] {
    this.getPack(packId);
    return this.listTests(packId, limit);
  }

  public searchTemplates(needle: string): PromptPackTemplateMatch[] {
    // Normalize before applying the result cap. SQLite's built-in LOWER only folds ASCII.
    const searchText = (field: string) =>
      this.db.dialect === "sqlite"
        ? `gc_template_search_text(${field})`
        : `BTRIM(REGEXP_REPLACE(LOWER(${field}), '[[:space:]]+', ' ', 'g'))`;
    const escapePattern = (value: string) => value.replace(/[!%_]/gu, (character) => "!" + character);
    const escaped = escapePattern(needle);
    const words = needle.split(" ").filter(Boolean);
    const wordParameters = Object.fromEntries(
      words.map((word, index) => ["word" + index, "%" + escapePattern(word) + "%"]),
    );
    const everyWord = Object.keys(wordParameters)
      .map((name) => `(label LIKE @${name} ESCAPE '!' OR details LIKE @${name} ESCAPE '!')`)
      .join(" AND ");
    const statement = this.db.prepare(`
      WITH templates AS (
        SELECT t.test_id, t.pack_id, t.code, t.title, t.prompt, t.order_index,
          p.name AS pack_name, p.updated_at AS pack_revision,
          p.run_variable_schema_json, p.run_variable_schema_hash,
          ${searchText("p.name || ': ' || t.title")} AS label,
          ${searchText("SUBSTR(t.prompt, 1, 180) || ' prompt pack ' || t.pack_id || ' ' || t.code")} AS details
        FROM prompt_pack_tests t JOIN prompt_packs p ON p.pack_id = t.pack_id
        WHERE p.run_variable_schema_json IS NOT NULL
      ), ranked AS (
        SELECT *, CASE
          WHEN @needle = '' THEN 1
          WHEN label = @needle THEN 100
          WHEN label LIKE @prefix ESCAPE '!' THEN 80
          WHEN label LIKE @contains ESCAPE '!' THEN 70
          WHEN @needleLength >= 3 AND details LIKE @contains ESCAPE '!' THEN 60
          ${words.length > 1 ? `WHEN @needleLength >= 3 AND ${everyWord} THEN 50` : ""}
          ELSE 0
        END AS score FROM templates
      )
      SELECT * FROM ranked WHERE score > 0
      ORDER BY score DESC, pack_revision DESC, pack_id, order_index, test_id
      LIMIT 32
    `);
    const rows = statement.all({
      needle,
      // The palette counts UTF-16 code units. SQL LENGTH counts code points instead.
      needleLength: needle.length,
      prefix: escaped + "%",
      contains: "%" + escaped + "%",
      ...(words.length > 1 ? wordParameters : {}),
    }) as Array<
      Pick<PromptPackTestRow, "test_id" | "pack_id" | "code" | "title" | "prompt"> &
        Pick<PromptPackRow, "run_variable_schema_json" | "run_variable_schema_hash"> & {
          pack_name: string;
          pack_revision: string;
        }
    >;
    return rows.flatMap((row) => {
      const schema = safeJsonParse<RunVariableSchema | undefined>(row.run_variable_schema_json ?? "", undefined);
      if (!schema) return [];
      return [
        {
          packId: row.pack_id,
          packName: row.pack_name,
          packRevision: row.pack_revision,
          schema,
          schemaHash: row.run_variable_schema_hash ?? undefined,
          testId: row.test_id,
          code: row.code,
          title: row.title,
          prompt: row.prompt,
        },
      ];
    });
  }

  public getTest(testId: string): PromptPackTestRecord {
    const row = toPromptPackTestRow(this.getTestStmt.get(testId));
    if (!row) {
      throw new NotFoundError({ entity: "Prompt pack test", id: testId });
    }
    return mapTestRow(row);
  }

  /** Atomically admits a new fixed key; an occupied key is never replaced. */
  public createPackWithTestsIfAbsent(input: PromptPackWriteInput & { packId: string }) {
    if (input.tests.length < 1 || input.tests.length > 5000) {
      throw new RangeError("A create-only prompt pack must contain between 1 and 5000 tests.");
    }
    return this.db.transaction("immediate", () => {
      const now = new Date().toISOString();
      const schema = input.runVariableSchema ? normalizeRunVariableSchema(input.runVariableSchema) : undefined;
      const policy = input.policyV2 ?? DEFAULT_PROMPT_PACK_POLICY_V2;
      const inserted = this.createPackStmt.run({
        packId: input.packId,
        name: input.name,
        sourceLabel: input.sourceLabel ?? null,
        testCount: input.tests.length,
        policyV2Json: stringifyPromptPackPolicyV2(policy),
        policyV2Hash: hashPromptPackPolicyV2(policy),
        policyV2Source: input.policySource ?? "inherited_default",
        contentSha256: input.contentSha256 ?? null,
        runVariableSchemaJson: schema ? JSON.stringify(schema) : null,
        runVariableSchemaHash: schema ? hashRunVariableSchema(schema) : null,
        createdAt: now,
        updatedAt: now,
      });
      if (inserted.changes !== 1)
        throw new ConflictError({
          code: "WRITE_CONFLICT",
          message: "This prompt-pack key already exists. Its definition and evidence were preserved.",
          details: { reason: "PROMPT_PACK_ALREADY_EXISTS", packId: input.packId, mutationCommitted: false },
        });
      this.insertTests(input.packId, input.tests, now);
      // Build the receipt before commit, so a failed projection rolls back the write.
      return { pack: this.getPack(input.packId), tests: this.listTests(input.packId, input.tests.length) };
    });
  }

  /**
   * Deletes a pack with everything recorded against it, in one transaction: its tests, runs, scores and reviews, its
   * benchmarks, comparisons, retune campaigns and regression runs, then the pack. A pack that is already gone deletes
   * nothing. Answers how many runs went with it.
   */
  public deletePackCascade(packId: string): { deletedRuns: number } {
    return this.db.transaction("immediate", () => {
      let deletedRuns = 0;
      if (this.hasTable("model_comparison_runs") && this.hasTable("model_comparison_execution_claims")) {
        // Share execution's claim -> run lock order, including legacy runs
        // without a claim slot. Different comparisons use a stable lock order.
        this.db
          .prepare(
            `
          INSERT INTO model_comparison_execution_claims (comparison_id, claim_id)
          SELECT comparison_id, NULL FROM model_comparison_runs WHERE pack_id = ? ORDER BY comparison_id
          ON CONFLICT (comparison_id) DO UPDATE SET comparison_id = excluded.comparison_id
        `,
          )
          .run(packId);
        this.db
          .prepare(
            `
          DELETE FROM model_comparison_execution_claims
          WHERE comparison_id IN (SELECT comparison_id FROM model_comparison_runs WHERE pack_id = ?)
        `,
          )
          .run(packId);
      }
      for (const table of PACK_CASCADE_TABLES) {
        if (LAZY_PACK_TABLES.has(table) && !this.hasTable(table)) continue;
        const { changes } = this.db.prepare(`DELETE FROM ${table} WHERE pack_id = ?`).run(packId);
        if (table === "prompt_pack_runs") deletedRuns = changes;
      }
      return { deletedRuns };
    });
  }

  public replacePackTests(input: PromptPackWriteInput): {
    pack: PromptPackRecord;
    tests: PromptPackTestRecord[];
  } {
    const now = new Date().toISOString();
    const packId = input.packId ?? `pack-${randomUUID()}`;
    const existing = toPromptPackRow(this.getPackStmt.get(packId));
    const existingSource = normalizePolicySource(existing?.policy_v2_source);
    const existingPolicy = parsePromptPackPolicyV2(existing?.policy_v2_json);
    const resolvedSource = input.policySource ?? existingSource ?? "inherited_default";
    const resolvedPolicy =
      input.policyV2 ??
      (resolvedSource === "pack_override" ? existingPolicy : DEFAULT_PROMPT_PACK_POLICY_V2) ??
      DEFAULT_PROMPT_PACK_POLICY_V2;
    const runVariableSchema = input.runVariableSchema ? normalizeRunVariableSchema(input.runVariableSchema) : undefined;
    this.db.transaction("immediate", () => {
      this.upsertPackStmt.run({
        packId,
        name: input.name,
        sourceLabel: input.sourceLabel ?? null,
        testCount: input.tests.length,
        policyV2Json: stringifyPromptPackPolicyV2(resolvedPolicy),
        policyV2Hash: hashPromptPackPolicyV2(resolvedPolicy),
        policyV2Source: resolvedSource,
        contentSha256: input.contentSha256 ?? null,
        runVariableSchemaJson: runVariableSchema ? JSON.stringify(runVariableSchema) : null,
        runVariableSchemaHash: runVariableSchema ? hashRunVariableSchema(runVariableSchema) : null,
        createdAt: existing?.created_at ?? now,
        updatedAt: now,
      });

      this.deleteTestsByPackStmt.run(packId);
      this.insertTests(packId, input.tests, now);
    });

    return {
      pack: this.getPack(packId),
      tests: this.listTests(packId, Math.max(1000, input.tests.length + 10)),
    };
  }

  /** Whether a table exists where this connection looks for it: SQLite's own catalog, or PostgreSQL's search path. */
  private hasTable(table: string): boolean {
    const found =
      this.db.dialect === "postgres"
        ? this.db.prepare("SELECT to_regclass(CAST(? AS TEXT)) IS NOT NULL AS present").get<{ present: boolean }>(table)
            ?.present
        : this.db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    return Boolean(found);
  }

  private insertTests(packId: string, tests: PromptPackWriteInput["tests"], now: string): void {
    for (const test of tests) {
      this.insertTestStmt.run({
        testId: `ppt-${randomUUID()}`,
        packId,
        code: test.code,
        title: test.title,
        prompt: test.prompt,
        orderIndex: test.orderIndex,
        mode: test.mode ?? null,
        toolTier: test.toolTier ?? null,
        diagnosticMetadataJson: test.diagnosticMetadata ? JSON.stringify(test.diagnosticMetadata) : null,
        createdAt: now,
      });
    }
  }
}

function mapPackRow(row: PromptPackRow): PromptPackRecord {
  const policySource = normalizePolicySource(row.policy_v2_source) ?? "inherited_default";
  const storedPolicy = parsePromptPackPolicyV2(row.policy_v2_json);
  const policy =
    policySource === "pack_override" ? (storedPolicy ?? DEFAULT_PROMPT_PACK_POLICY_V2) : DEFAULT_PROMPT_PACK_POLICY_V2;
  const storedPolicyHash =
    typeof row.policy_v2_hash === "string" && row.policy_v2_hash.trim().length > 0 ? row.policy_v2_hash : undefined;
  const policyHash =
    policySource === "pack_override"
      ? (storedPolicyHash ?? hashPromptPackPolicyV2(storedPolicy ?? policy))
      : hashPromptPackPolicyV2(policy);
  return {
    packId: row.pack_id,
    name: row.name,
    sourceLabel: row.source_label ?? undefined,
    testCount: row.test_count,
    policyV2: policy,
    policyHash,
    policySource,
    contentSha256: row.content_sha256 ?? undefined,
    runVariableSchema: row.run_variable_schema_json
      ? safeJsonParse<RunVariableSchema | undefined>(row.run_variable_schema_json, undefined)
      : undefined,
    runVariableSchemaHash: row.run_variable_schema_hash ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapTestRow(row: PromptPackTestRow): PromptPackTestRecord {
  return {
    testId: row.test_id,
    packId: row.pack_id,
    code: row.code,
    title: row.title,
    prompt: row.prompt,
    orderIndex: row.order_index,
    mode: (row.mode as PromptPackTestRecord["mode"]) ?? undefined,
    toolTier: (row.tool_tier as PromptPackTestRecord["toolTier"]) ?? undefined,
    diagnosticMetadata: row.diagnostic_metadata_json
      ? safeJsonParse<PromptPackDiagnosticMetadata | undefined>(row.diagnostic_metadata_json, undefined)
      : undefined,
    createdAt: row.created_at,
  };
}

function toPromptPackRow(value: unknown): PromptPackRow | undefined {
  return isPromptPackRow(value) ? value : undefined;
}

function toPromptPackRows(value: unknown): PromptPackRow[] {
  return Array.isArray(value) ? value.filter(isPromptPackRow) : [];
}

function toPromptPackTestRow(value: unknown): PromptPackTestRow | undefined {
  return isPromptPackTestRow(value) ? value : undefined;
}

function toPromptPackTestRows(value: unknown): PromptPackTestRow[] {
  return Array.isArray(value) ? value.filter(isPromptPackTestRow) : [];
}

function isPromptPackRow(value: unknown): value is PromptPackRow {
  return (
    isRecord(value) &&
    typeof value.pack_id === "string" &&
    typeof value.name === "string" &&
    (typeof value.source_label === "string" || value.source_label === null) &&
    typeof value.test_count === "number" &&
    (typeof value.policy_v2_json === "string" || value.policy_v2_json === null) &&
    (typeof value.policy_v2_hash === "string" || value.policy_v2_hash === null) &&
    (typeof value.policy_v2_source === "string" || value.policy_v2_source === null) &&
    // Tolerate a missing column (pre-migration DB) but reject wrong types.
    (typeof value.content_sha256 === "string" || value.content_sha256 === null || value.content_sha256 === undefined) &&
    (typeof value.run_variable_schema_json === "string" ||
      value.run_variable_schema_json === null ||
      value.run_variable_schema_json === undefined) &&
    (typeof value.run_variable_schema_hash === "string" ||
      value.run_variable_schema_hash === null ||
      value.run_variable_schema_hash === undefined) &&
    typeof value.created_at === "string" &&
    typeof value.updated_at === "string"
  );
}

function isPromptPackTestRow(value: unknown): value is PromptPackTestRow {
  return (
    isRecord(value) &&
    typeof value.test_id === "string" &&
    typeof value.pack_id === "string" &&
    typeof value.code === "string" &&
    typeof value.title === "string" &&
    typeof value.prompt === "string" &&
    typeof value.order_index === "number" &&
    (typeof value.mode === "string" || value.mode === null) &&
    (typeof value.tool_tier === "string" || value.tool_tier === null) &&
    (typeof value.diagnostic_metadata_json === "string" || value.diagnostic_metadata_json === null) &&
    typeof value.created_at === "string"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizePolicySource(value?: string | null): PromptPackPolicySource | undefined {
  return value === "pack_override" || value === "inherited_default" ? value : undefined;
}
