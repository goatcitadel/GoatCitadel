import { createHash } from "node:crypto";
import {
  MAX_MEMORY_EMBEDDINGS_DIMENSIONS,
  splitMemoryNoteText,
  type MemoryCorpusSearchRequest,
  type MemoryCorpusSearchResult,
  type MemoryRecallSourceType,
  type RecallCoverage,
  type RecallHit,
} from "@goatcitadel/contracts";
import type { DatabaseClient } from "./db.js";
import { buildMemoryWorkspaceScopeSql } from "./memory-maintenance-repo.js";
import {
  MEMORY_LEARNING_ARTIFACT_REF_PREFIX,
  MemoryLearningRepository,
  mapLearning,
  type LearningRow,
} from "./memory-learning-repo.js";
import { safeJsonParse } from "./safe-json.js";
import type { MemoryVectorEntry } from "./memory-recall-vector-index.js";
import { MEMORY_ITEM_ORIGIN_COLUMNS, memoryItemSourceHash } from "./memory-item-source.js";
import { porterStem } from "./porter-stem.js";

const definitions = {
  memory_item: { table: "memory_items", id: "item_id", text: "COALESCE(s.title, '') || ' ' || s.content" },
  memory_learning: { table: "memory_learnings", id: "learning_id", text: "s.learning_key || ' ' || s.insight" },
  knowledge_chunk: { table: "knowledge_chunks", id: "chunk_id", text: "s.content" },
} as const;
const sourceTypes = Object.keys(definitions) as MemoryRecallSourceType[];
type SourceRow = Record<string, unknown>;
const TRUSTED_LEARNING_AUTHORITIES = "('operator', 'trusted_lifecycle')";

/** Query syntax is generated from bounded Unicode words, never model-supplied FTS operators. */
export function memoryRecallQueryTokens(query: string): string[] {
  return [
    ...new Set(
      query
        .slice(0, 8000)
        .normalize("NFKC")
        .toLowerCase()
        .match(/[\p{L}\p{N}_]+/gu) ?? [],
    ),
  ]
    .filter((token) => token.length > 1)
    .slice(0, 32);
}

/** `simple` matches the exact words, in any language; `english` also matches other forms of an English word. */
type PostgresTextSearch = "simple" | "english";
const postgresMatch = (config: PostgresTextSearch): string =>
  `to_tsvector('${config}', d.search_text) @@ to_tsquery('${config}', @query)`;
const postgresRank = (config: PostgresTextSearch): string =>
  `ts_rank_cd(to_tsvector('${config}', d.search_text), to_tsquery('${config}', @query))`;

/** Words as the search index splits them: letters and digits only, so `open_ports` is two words. */
const INDEXED_WORD = /[\p{L}\p{N}\p{M}]+/gu;
/** The index ignores case and accents, but keeps a single character that carries two marks, such as "ộ". */
const foldCharacter = (character: string): string => {
  const base = character.normalize("NFD").replace(/\p{M}/u, "");
  return /\p{M}/u.test(base) ? character : base;
};
const foldWord = (word: string): string => [...word].map(foldCharacter).join("").toLowerCase();

/**
 * Where the snippet should centre: the first place the longest matching query word appears as itself, or failing that
 * in another form with the same stem. Whole words only, because a short word such as "in" is part of almost any text.
 */
function firstMatchPosition(content: string, tokens: string[]): number {
  const wanted = tokens
    .flatMap((token) => token.match(INDEXED_WORD) ?? [])
    .map(foldWord)
    .map((word) => ({ word, stem: porterStem(word) }));
  let best = { length: 0, exact: false, position: 0 };
  for (const match of content.matchAll(INDEXED_WORD)) {
    const found = foldWord(match[0]);
    for (const { word, stem } of wanted) {
      const exact = found === word;
      const better = word.length > best.length || (word.length === best.length && exact && !best.exact);
      if (better && (exact || (found[0] === word[0] && porterStem(found) === stem)))
        best = { length: word.length, exact, position: match.index };
    }
  }
  return best.position;
}

export class MemoryRecallRepository {
  public constructor(private readonly db: DatabaseClient) {}

  public searchEligibleCorpus(input: MemoryCorpusSearchRequest): MemoryCorpusSearchResult {
    if (!this.privateScope(input)) return { hits: [], coverage: unavailableCoverage("private_session_unavailable") };
    const tokens = memoryRecallQueryTokens(input.query);
    const kinds = sourceTypes.filter((kind) => !input.sourceTypes || input.sourceTypes.includes(kind));
    const limit = Math.max(1, Math.min(300, Math.floor(input.limit ?? 40)));
    const params = {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      now: new Date().toISOString(),
      limit,
      query: tokens
        .map((token) => (this.db.dialect === "sqlite" ? `"${token}"` : token))
        .join(this.db.dialect === "sqlite" ? " OR " : " | "),
    };
    const hits: RecallHit[] = [];
    let indexedCount = 0;
    let unindexedCount = 0;
    for (const kind of kinds) {
      const definition = definitions[kind];
      const canonicalJoin = this.canonicalJoin(kind);
      const namespaceFilter = input.namespace
        ? kind === "knowledge_chunk"
          ? " AND kd.namespace = @namespace"
          : kind === "memory_item"
            ? " AND s.namespace = @namespace"
            : " AND @namespace = 'learnings'"
        : "";
      const eligibility = this.eligibility(kind) + namespaceFilter;
      const queryParams = { ...params, namespace: input.namespace };
      const countSql = `SELECT
        COUNT(d.source_ref) AS indexed,
        COALESCE(SUM(CASE WHEN d.source_ref IS NULL THEN 1 ELSE 0 END), 0) AS unindexed
        FROM ${definition.table} s ${canonicalJoin}
        LEFT JOIN memory_recall_documents d ON d.source_kind = '${kind}' AND d.source_ref = s.${definition.id}
        WHERE ${eligibility}`;
      const counts = this.db
        .prepare(countSql)
        .get<{ indexed: number; unindexed: number }>(bindReferenced(countSql, queryParams));
      indexedCount += Number(counts?.indexed ?? 0);
      unindexedCount += Number(counts?.unindexed ?? 0);
      if (!tokens.length) {
        const recentSql = `SELECT s.*, ${this.documentColumns(kind)} 0 AS recall_score FROM ${definition.table} s ${canonicalJoin}
          WHERE ${eligibility} ORDER BY s.${kind === "knowledge_chunk" ? "created_at" : "updated_at"} DESC, s.${definition.id} ASC LIMIT @limit`;
        hits.push(
          ...this.db
            .prepare(recentSql)
            .all<SourceRow>(bindReferenced(recentSql, queryParams))
            .map((row) => this.hit(kind, row, input.workspaceId, [])),
        );
        continue;
      }
      const ftsJoin = this.db.dialect === "sqlite" ? "JOIN memory_recall_fts ON memory_recall_fts.rowid = d.rowid" : "";
      const match =
        this.db.dialect === "sqlite"
          ? "memory_recall_fts MATCH @query"
          : `(${postgresMatch("simple")} OR ${postgresMatch("english")})`;
      const score =
        this.db.dialect === "sqlite"
          ? "-bm25(memory_recall_fts)"
          : `GREATEST(${postgresRank("simple")}, ${postgresRank("english")})`;
      const searchSql = `SELECT s.*, ${this.documentColumns(kind)} ${score} AS recall_score
        FROM memory_recall_documents d ${ftsJoin}
        JOIN ${definition.table} s ON s.${definition.id} = d.source_ref ${canonicalJoin}
        WHERE d.source_kind = '${kind}' AND ${match} AND ${eligibility}
        ORDER BY recall_score DESC, s.${definition.id} ASC LIMIT @limit`;
      const rows = this.db.prepare(searchSql).all<SourceRow>(bindReferenced(searchSql, queryParams));
      hits.push(...rows.map((row) => this.hit(kind, row, input.workspaceId, tokens)));
    }
    const generation = Number(
      this.db.prepare("SELECT generation FROM memory_recall_state WHERE singleton = 1").get<{ generation: number }>()
        ?.generation ?? 0,
    );
    return {
      hits: hits
        .sort(
          (a, b) =>
            (tokens.length ? b.lexicalScore - a.lexicalScore : b.updatedAt.localeCompare(a.updatedAt)) ||
            a.sourceRef.localeCompare(b.sourceRef) ||
            a.sourceType.localeCompare(b.sourceType),
        )
        .slice(0, limit),
      coverage: {
        generation,
        lexicalStatus: unindexedCount ? "building" : "ready",
        semanticStatus: "unavailable",
        indexedCount,
        unindexedCount,
        reason: unindexedCount
          ? "Historical sources are being indexed in bounded pages."
          : "Lexical retrieval; semantic index is not bound.",
      },
    };
  }

  /** Re-admission checks do not consult the search index or a cached eligibility projection. */
  public getEligibleSources(input: {
    workspaceId: string;
    sessionId: string;
    sources: Array<{ sourceType: MemoryRecallSourceType; sourceRef: string }>;
  }): RecallHit[] {
    if (!this.privateScope(input)) return [];
    const requested = input.sources.slice(0, 300);
    const matches = new Map<MemoryRecallSourceType, Map<string, SourceRow>>();
    const now = new Date().toISOString();
    for (const kind of sourceTypes) {
      const refs = [
        ...new Set(requested.filter((source) => source.sourceType === kind).map((source) => source.sourceRef)),
      ];
      if (!refs.length) continue;
      const parameters = Object.fromEntries(refs.map((ref, index) => [`sourceRef${index}`, ref]));
      const placeHolders = Object.keys(parameters)
        .map((name) => `@${name}`)
        .join(", ");
      const definition = definitions[kind];
      const sql = `SELECT s.*, ${this.documentColumns(kind)} 0 AS recall_score
        FROM ${definition.table} s ${this.canonicalJoin(kind)}
        WHERE s.${definition.id} IN (${placeHolders}) AND ${this.eligibility(kind)}`;
      const rows = this.db
        .prepare(sql)
        .all<SourceRow>(
          bindReferenced(sql, { workspaceId: input.workspaceId, sessionId: input.sessionId, now, ...parameters }),
        );
      matches.set(kind, new Map(rows.map((row) => [String(row[definition.id]), row])));
    }
    return requested.flatMap(({ sourceType, sourceRef }) => {
      const row = matches.get(sourceType)?.get(sourceRef);
      return row ? [this.hit(sourceType, row, input.workspaceId, [])] : [];
    });
  }

  /** Default recall reads complete bytes and their hash together, independently of the optional index. */
  public listEligibleMemoryItemSources(input: {
    workspaceId: string;
    sessionId: string;
    limit?: number;
  }): Array<RecallHit & { metadata: Record<string, unknown>; pinned: boolean }> {
    if (!this.privateScope(input)) return [];
    const sql = `SELECT s.*, ${this.documentColumns("memory_item")} 0 AS recall_score FROM memory_items s ${this.canonicalJoin("memory_item")}
      WHERE ${this.eligibility("memory_item")} ORDER BY s.pinned DESC,s.updated_at DESC,s.item_id LIMIT @limit`;
    return this.db
      .prepare(sql)
      .all<SourceRow>(
        bindReferenced(sql, {
          ...input,
          now: new Date().toISOString(),
          limit: Math.max(1, Math.min(300, Math.floor(input.limit ?? 300))),
        }),
      )
      .map((row) => ({
        ...this.hit("memory_item", row, input.workspaceId, []),
        snippet: String(row.content),
        metadata: safeJsonParse<Record<string, unknown>>(String(row.metadata_json), {}),
        pinned: row.pinned === 1,
      }));
  }

  public backfillPage(input: { limit?: number } = {}): { indexed: number; hasMore: boolean } {
    const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 200)));
    return this.db.transaction("immediate", () => {
      let indexed = 0;
      for (const kind of sourceTypes) {
        if (indexed >= limit) break;
        const definition = definitions[kind];
        const rows = this.db
          .prepare(
            `SELECT s.${definition.id} AS source_ref, ${definition.text} AS search_text
          FROM ${definition.table} s WHERE NOT EXISTS (SELECT 1 FROM memory_recall_documents d
            WHERE d.source_kind = '${kind}' AND d.source_ref = s.${definition.id})
          ORDER BY s.${definition.id} LIMIT @limit ${this.db.dialect === "postgres" ? "FOR SHARE OF s" : ""}`,
          )
          .all<{ source_ref: string; search_text: string }>({ limit: limit - indexed });
        for (const row of rows) {
          this.db
            .prepare(
              `INSERT INTO memory_recall_documents(source_kind, source_ref, search_text) VALUES (?, ?, ?)
            ON CONFLICT(source_kind, source_ref) DO UPDATE SET search_text = excluded.search_text`,
            )
            .run(kind, row.source_ref, row.search_text);
          indexed++;
        }
      }
      if (indexed)
        this.db.prepare("UPDATE memory_recall_state SET generation = generation + 1 WHERE singleton = 1").run();
      const hasMore = sourceTypes.some((kind) => {
        const definition = definitions[kind];
        return Boolean(
          this.db
            .prepare(
              `SELECT 1 AS found FROM ${definition.table} s WHERE NOT EXISTS
          (SELECT 1 FROM memory_recall_documents d WHERE d.source_kind = '${kind}' AND d.source_ref = s.${definition.id}) LIMIT 1`,
            )
            .get(),
        );
      });
      return { indexed, hasMore };
    });
  }

  public readGeneration(): number {
    return Number(
      this.db.prepare("SELECT generation FROM memory_recall_state WHERE singleton = 1").get<{ generation: number }>()
        ?.generation ?? 0,
    );
  }

  /** Vector documents for trusted learnings saved before learnings were searched by meaning; see `MemoryLearningRepository`. */
  public backfillLearningVectorArtifacts(input: { limit?: number } = {}): number {
    return new MemoryLearningRepository(this.db).backfillVectorArtifacts(input.limit);
  }

  public listVectorPage(input: { workspaceId: string; sessionId: string; after?: string; limit?: number }): {
    entries: MemoryVectorEntry[];
    hasMore: boolean;
    after?: string;
  } {
    if (!this.privateScope(input)) return { entries: [], hasMore: false };
    const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 200)));
    const rows = this.db
      .prepare(
        `SELECT s.chunk_id,${boundedEmbeddingJson("s")},s.embedding_metadata_json,'knowledge_chunk' AS source_kind,s.chunk_id AS source_ref,kd.source_ref AS artifact_source_ref,
        NULL AS canonical_content,NULL AS artifact_metadata,s.content AS chunk_content,s.seq AS chunk_sequence FROM knowledge_chunks s
      JOIN knowledge_documents kd ON kd.doc_id = s.doc_id WHERE ${this.eligibility("knowledge_chunk")}
      AND s.chunk_id > @after AND s.embedding_json IS NOT NULL
      AND kd.doc_id NOT IN (SELECT artifact_doc_id FROM memory_item_origins WHERE artifact_doc_id IS NOT NULL)
      UNION ALL
      SELECT c.chunk_id,${boundedEmbeddingJson("c")},c.embedding_metadata_json,'memory_item' AS source_kind,s.item_id AS source_ref,kd.source_ref AS artifact_source_ref,
        s.content AS canonical_content,kd.metadata_json AS artifact_metadata,c.content AS chunk_content,c.seq AS chunk_sequence
      FROM memory_items s JOIN memory_item_origins o ON o.item_id=s.item_id JOIN knowledge_documents kd ON kd.doc_id=o.artifact_doc_id JOIN knowledge_chunks c ON c.doc_id=kd.doc_id
      WHERE ${this.eligibility("memory_item")} AND kd.workspace_id = @workspaceId AND kd.source_type = 'memory'
        AND kd.source_ref = 'memory-item:' || s.item_id AND LENGTH(s.content)<=65536 AND c.chunk_id>@after AND c.embedding_json IS NOT NULL
      UNION ALL
      SELECT c.chunk_id,${boundedEmbeddingJson("c")},c.embedding_metadata_json,'memory_learning' AS source_kind,s.learning_id AS source_ref,kd.source_ref AS artifact_source_ref,
        s.insight AS canonical_content,kd.metadata_json AS artifact_metadata,c.content AS chunk_content,c.seq AS chunk_sequence
      FROM memory_learnings s JOIN knowledge_documents kd ON kd.source_type='memory' AND kd.workspace_id=s.workspace_id
        AND kd.source_ref='${MEMORY_LEARNING_ARTIFACT_REF_PREFIX}' || s.learning_id JOIN knowledge_chunks c ON c.doc_id=kd.doc_id
      WHERE ${this.eligibility("memory_learning")} AND LENGTH(s.insight)<=65536 AND c.chunk_id>@after AND c.embedding_json IS NOT NULL
      ORDER BY chunk_id LIMIT @limit`,
      )
      .all<{
        chunk_id: string;
        source_kind: "knowledge_chunk" | "memory_item" | "memory_learning";
        source_ref: string;
        artifact_source_ref: string;
        canonical_content: string | null;
        artifact_metadata: string | null;
        chunk_content: string;
        chunk_sequence: number | string;
        embedding_json: string | null;
        embedding_metadata_json: string | null;
      }>({
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        after: input.after ?? "",
        limit: limit + 1,
        now: new Date().toISOString(),
      });
    const page = rows.slice(0, limit);
    // A memory item's or learning's vector counts only while its text still matches the text that was embedded.
    const current = page.filter(
      (row) =>
        row.source_kind === "knowledge_chunk" ||
        matchesCanonicalArtifact({ ...row, source_ref: row.artifact_source_ref }),
    );
    return {
      entries: current.map((row) => ({
        sourceType: row.source_kind,
        sourceRef: row.source_ref,
        vectorRef: row.chunk_id,
        vector: readStoredVector(row.embedding_json),
        metadata:
          row.embedding_metadata_json && row.embedding_metadata_json.length <= 8000
            ? safeJsonParse<Record<string, unknown>>(row.embedding_metadata_json, {})
            : {},
      })),
      hasMore: rows.length > limit,
      after: page.at(-1)?.chunk_id,
    };
  }

  /**
   * One page of memory chunks whose stored vector is not the target embedding
   * profile: missing, unparsable, or stamped with another `profileId` (pseudo
   * vectors included). Only workspace-owned memory documents are listed, so the
   * re-index can embed each chunk under its own workspace's ward. The profile is
   * compared here in TypeScript, as `listVectorPage` does; at most 1,000 rows
   * are scanned per call, so a page may be empty while `hasMore` is true.
   */
  public listEmbeddingRepairPage(input: EmbeddingRepairTarget & { after?: string; limit?: number }): {
    chunks: Array<{ chunkId: string; workspaceId: string; content: string; profileId?: string }>;
    hasMore: boolean;
    after?: string;
  } {
    const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 200)));
    const chunks: Array<{ chunkId: string; workspaceId: string; content: string; profileId?: string }> = [];
    let cursor = input.after ?? "";
    let hasMore = false;
    const now = new Date().toISOString();
    for (let scan = 0; scan < EMBEDDING_REPAIR_MAX_SCANS && chunks.length < limit; scan++) {
      const rows = this.db
        .prepare(
          `SELECT c.chunk_id, kd.workspace_id, ${EMBEDDING_REPAIR_BINDING_COLUMNS}, ${EMBEDDING_REPAIR_COLUMNS}
          FROM knowledge_chunks c JOIN knowledge_documents kd ON kd.doc_id = c.doc_id
          WHERE ${EMBEDDING_REPAIR_SCOPE} AND c.chunk_id > @after ORDER BY c.chunk_id LIMIT @limit`,
        )
        .all<EmbeddingRepairRow & { chunk_id: string; workspace_id: string }>({
          after: cursor,
          limit: EMBEDDING_REPAIR_SCAN_ROWS + 1,
          now,
        });
      const page = rows.slice(0, EMBEDDING_REPAIR_SCAN_ROWS);
      hasMore = rows.length > EMBEDDING_REPAIR_SCAN_ROWS;
      for (const [index, row] of page.entries()) {
        cursor = row.chunk_id;
        if (!matchesCanonicalArtifact(row)) continue;
        const profileId = storedEmbeddingProfileId(row, input);
        if (profileId !== input.targetProfileId) {
          chunks.push({
            chunkId: row.chunk_id,
            workspaceId: row.workspace_id,
            content: row.chunk_content,
            ...(profileId ? { profileId } : {}),
          });
        }
        if (chunks.length >= limit) {
          hasMore ||= index < page.length - 1;
          break;
        }
      }
      if (!hasMore) break;
    }
    return { chunks, hasMore, ...(cursor ? { after: cursor } : {}) };
  }

  /**
   * Match the eligible row to the snapshot the re-index intends to dispatch.
   * Compare both ownership and text so a stale page cannot supply either.
   */
  public isEmbeddingRepairChunkEligible(input: { chunkId: string; workspaceId: string; content: string }): boolean {
    return this.readEmbeddingRepairBinding(input) !== undefined;
  }

  private readEmbeddingRepairBinding(input: { chunkId: string; workspaceId: string; content: string }) {
    const row = this.db
      .prepare(
        `SELECT ${EMBEDDING_REPAIR_BINDING_COLUMNS}
        FROM knowledge_chunks c JOIN knowledge_documents kd ON kd.doc_id = c.doc_id
        WHERE c.chunk_id = @chunkId AND kd.workspace_id = @workspaceId AND c.content = @content
          AND ${EMBEDDING_REPAIR_SCOPE}`,
      )
      .get<EmbeddingRepairBinding>({
        chunkId: input.chunkId,
        workspaceId: input.workspaceId,
        content: input.content,
        now: new Date().toISOString(),
      });
    return row && matchesCanonicalArtifact(row) ? row : undefined;
  }

  /** Commit the vector only if the original eligible content and workspace still match. */
  public updateEmbeddingRepairChunk(
    input: { chunkId: string; workspaceId: string; content: string },
    embedding: number[],
    embeddingMetadata: Record<string, unknown>,
  ): boolean {
    const binding = this.readEmbeddingRepairBinding(input);
    if (!binding) return false;
    const canonicalCondition =
      binding.canonical_content === null
        ? ""
        : `AND kd.metadata_json = @artifactMetadata AND (${EMBEDDING_REPAIR_CANONICAL_TEXT}) = @canonicalContent`;
    const sql = `UPDATE knowledge_chunks AS c SET embedding_json = @embeddingJson, embedding_metadata_json = @metadataJson
        WHERE c.chunk_id = @chunkId AND c.content = @content AND c.seq = @chunkSequence AND EXISTS (
          SELECT 1 FROM knowledge_documents kd WHERE kd.doc_id = c.doc_id AND kd.workspace_id = @workspaceId
            AND kd.source_ref = @sourceRef AND ${EMBEDDING_REPAIR_SCOPE} ${canonicalCondition}
        )`;
    const result = this.db.prepare(sql).run(
      bindReferenced(sql, {
        chunkId: input.chunkId,
        workspaceId: input.workspaceId,
        content: input.content,
        embeddingJson: JSON.stringify(embedding),
        metadataJson: JSON.stringify(embeddingMetadata),
        now: new Date().toISOString(),
        sourceRef: binding.source_ref,
        chunkSequence: binding.chunk_sequence,
        artifactMetadata: binding.artifact_metadata,
        canonicalContent: binding.canonical_content,
      }),
    );
    return Number(result.changes ?? 0) > 0;
  }

  /** One bounded page of profile counts, with the same scope and vector validation as the repair page. */
  public countEmbeddingProfiles(input: EmbeddingRepairTarget & { after?: string }): {
    current: number;
    stale: number;
    total: number;
    after?: string;
  } {
    const rows = this.db
      .prepare(
        `SELECT c.chunk_id, ${EMBEDDING_REPAIR_BINDING_COLUMNS}, ${EMBEDDING_REPAIR_COLUMNS} FROM knowledge_chunks c
        JOIN knowledge_documents kd ON kd.doc_id = c.doc_id
        WHERE ${EMBEDDING_REPAIR_SCOPE} AND c.chunk_id > @after ORDER BY c.chunk_id LIMIT @limit`,
      )
      .all<EmbeddingRepairRow & { chunk_id: string }>({
        after: input.after ?? "",
        limit: EMBEDDING_REPAIR_SCAN_ROWS + 1,
        now: new Date().toISOString(),
      });
    const page = rows.slice(0, EMBEDDING_REPAIR_SCAN_ROWS);
    const eligible = page.filter(matchesCanonicalArtifact);
    const current = eligible.filter((row) => storedEmbeddingProfileId(row, input) === input.targetProfileId).length;
    const after = rows.length > page.length ? page.at(-1)?.chunk_id : undefined;
    return {
      current,
      stale: eligible.length - current,
      total: eligible.length,
      ...(after === undefined ? {} : { after }),
    };
  }

  private privateScope(input: { workspaceId: string; sessionId: string }): boolean {
    if (!input.workspaceId?.trim() || !input.sessionId?.trim()) return false;
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 AS allowed FROM sessions s JOIN chat_session_meta m ON m.session_id = s.session_id
      WHERE s.session_id = ? AND s.kind = 'dm' AND m.origin='operator' AND m.workspace_id = ? AND m.lifecycle_status = 'active' AND m.deletion_intent_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM chat_session_prefs p WHERE p.session_id=s.session_id AND p.memory_mode='off')`,
        )
        .get(input.sessionId, input.workspaceId),
    );
  }

  private canonicalJoin(kind: MemoryRecallSourceType): string {
    return kind === "knowledge_chunk"
      ? "JOIN knowledge_documents kd ON kd.doc_id = s.doc_id"
      : kind === "memory_item"
        ? "LEFT JOIN memory_item_origins o ON o.item_id=s.item_id"
        : "";
  }

  private documentColumns(kind: MemoryRecallSourceType): string {
    return kind === "knowledge_chunk"
      ? "kd.workspace_id AS doc_workspace_id, kd.session_id AS doc_session_id, kd.source_type AS doc_source_type, kd.source_ref AS doc_source_ref, kd.namespace AS doc_namespace, kd.title AS doc_title, kd.metadata_json AS doc_metadata_json, kd.created_at AS doc_created_at,"
      : kind === "memory_item"
        ? MEMORY_ITEM_ORIGIN_COLUMNS
        : "";
  }

  private eligibility(kind: MemoryRecallSourceType): string {
    if (kind === "memory_item")
      return `s.status = 'active' AND (s.expires_at IS NULL OR s.expires_at > @now) AND ${buildMemoryWorkspaceScopeSql(this.db.dialect).replace(/\b(workspace_id|metadata_json|metadata_doc)\b/g, "s.$1")}
      AND (o.item_id IS NULL OR (o.workspace_id=@workspaceId AND (o.owner_session_id IS NULL OR (o.owner_session_id=@sessionId AND EXISTS (
        SELECT 1 FROM chat_session_meta om WHERE om.session_id=@sessionId AND om.created_at=o.source_created_at AND COALESCE(om.lifecycle_intent_id,'')=o.source_lifecycle_id)))))`;
    if (kind === "knowledge_chunk")
      return `kd.workspace_id = @workspaceId AND kd.source_type = 'memory' AND kd.source_ref NOT LIKE 'memory-item:%' AND kd.source_ref NOT LIKE '${MEMORY_LEARNING_ARTIFACT_REF_PREFIX}%' AND (kd.session_id IS NULL OR kd.session_id = @sessionId)`;
    return `s.workspace_id = @workspaceId AND s.status = 'trusted' AND s.authority IN ${TRUSTED_LEARNING_AUTHORITIES} AND
      (s.claim_scope_kind IS NULL OR (s.claim_scope_kind = 'workspace' AND s.claim_scope_id = @workspaceId)
       OR (s.claim_scope_kind = 'session' AND s.claim_scope_id = @sessionId)
       OR (s.claim_scope_kind = 'project' AND EXISTS (SELECT 1 FROM chat_session_projects a JOIN chat_projects p ON p.project_id = a.project_id
         WHERE a.session_id = @sessionId AND p.project_id = s.claim_scope_id AND p.workspace_id = @workspaceId AND p.lifecycle_status = 'active')))`;
  }

  private hit(kind: MemoryRecallSourceType, row: SourceRow, workspaceId: string, tokens: string[]): RecallHit {
    const definition = definitions[kind];
    const content = String(kind === "memory_learning" ? row.insight : row.content);
    const title = String(
      kind === "memory_learning" ? row.learning_key : kind === "knowledge_chunk" ? row.doc_title : row.title,
    );
    const sourceHash =
      kind === "memory_learning"
        ? mapLearning(row as unknown as LearningRow).sourceHash!
        : kind === "memory_item"
          ? memoryItemSourceHash(row)
          : createHash("sha256")
              .update(
                JSON.stringify([
                  1,
                  kind,
                  row.chunk_id,
                  row.doc_id,
                  row.seq,
                  row.content,
                  row.created_at,
                  row.doc_workspace_id,
                  row.doc_session_id,
                  row.doc_source_type,
                  row.doc_source_ref,
                  row.doc_title,
                  row.doc_metadata_json,
                ]),
              )
              .digest("hex");
    const offset = Math.max(0, firstMatchPosition(content, tokens) - 160);
    return {
      sourceType: kind,
      sourceRef: String(row[definition.id]),
      sourceHash,
      workspaceId,
      title,
      namespace:
        kind === "knowledge_chunk"
          ? String(row.doc_namespace)
          : kind === "memory_item"
            ? String(row.namespace)
            : "learnings",
      ...(kind === "knowledge_chunk" ? { docId: String(row.doc_id) } : {}),
      ...(kind === "knowledge_chunk"
        ? { documentSourceRef: String(row.doc_source_ref), trustLevel: knowledgeTrustLevel(row.doc_metadata_json) }
        : {}),
      ...(kind === "memory_item"
        ? { trustLevel: (row.note_trust_level as RecallHit["trustLevel"]) ?? knowledgeTrustLevel(row.metadata_json) }
        : {}),
      snippet: content.slice(offset, offset + 1600),
      updatedAt: String(row.updated_at ?? row.created_at),
      lexicalScore: Number(row.recall_score ?? 0),
    };
  }
}

/**
 * Memory documents the semantic recall index reads: workspace-owned `memory` sources (notes and memory-item and
 * learning artifacts). An artifact whose memory item is no longer active, or whose learning is no longer trusted, is
 * left out, so a forgotten record is never sent to an embedding service.
 */
const EMBEDDING_REPAIR_SCOPE = "kd.source_type = 'memory' AND kd.workspace_id IS NOT NULL";
const EMBEDDING_REPAIR_CANONICAL_TEXT = `CASE
  WHEN substr(kd.source_ref, 1, length('memory-item:')) = 'memory-item:' THEN (
    SELECT ri.content FROM memory_items ri JOIN memory_item_origins ro ON ro.item_id = ri.item_id
    WHERE kd.source_ref = 'memory-item:' || ri.item_id AND ro.artifact_doc_id = kd.doc_id
      AND ri.workspace_id = kd.workspace_id AND ro.workspace_id = kd.workspace_id
      AND ri.status = 'active' AND (ri.expires_at IS NULL OR ri.expires_at > @now) AND length(ri.content) <= 65536
  )
  WHEN substr(kd.source_ref, 1, length('${MEMORY_LEARNING_ARTIFACT_REF_PREFIX}')) = '${MEMORY_LEARNING_ARTIFACT_REF_PREFIX}' THEN (
    SELECT rl.insight FROM memory_learnings rl
    WHERE kd.source_ref = '${MEMORY_LEARNING_ARTIFACT_REF_PREFIX}' || rl.learning_id
      AND rl.workspace_id = kd.workspace_id AND rl.status = 'trusted'
      AND rl.authority IN ${TRUSTED_LEARNING_AUTHORITIES} AND length(rl.insight) <= 65536
  )
  END`;
const EMBEDDING_REPAIR_BINDING_COLUMNS = `kd.source_ref, c.content AS chunk_content, c.seq AS chunk_sequence,
  CASE WHEN length(kd.metadata_json) <= 200000 THEN kd.metadata_json END AS artifact_metadata,
  ${EMBEDDING_REPAIR_CANONICAL_TEXT} AS canonical_content`;
// Reserve up to 32 JSON characters per finite number, including its separator.
const MAX_STORED_VECTOR_JSON_LENGTH = MAX_MEMORY_EMBEDDINGS_DIMENSIONS * 32;
function boundedEmbeddingJson(alias: "c" | "s"): string {
  return `CASE WHEN length(${alias}.embedding_json) <= ${MAX_STORED_VECTOR_JSON_LENGTH} THEN ${alias}.embedding_json END AS embedding_json`;
}

const EMBEDDING_REPAIR_COLUMNS = `${boundedEmbeddingJson("c")},
  CASE WHEN length(c.embedding_metadata_json) <= 8000 THEN c.embedding_metadata_json END AS embedding_metadata_json`;
const EMBEDDING_REPAIR_SCAN_ROWS = 200;
const EMBEDDING_REPAIR_MAX_SCANS = 5;

interface EmbeddingRepairTarget {
  targetProfileId: string;
  targetDimensions: number;
}

interface EmbeddingRepairBinding {
  source_ref: string;
  chunk_content: string;
  chunk_sequence: number | string;
  artifact_metadata: string | null;
  canonical_content: string | null;
}

function matchesCanonicalArtifact(row: EmbeddingRepairBinding): boolean {
  const key = row.source_ref.startsWith("memory-item:")
    ? "memoryItemContentSha256"
    : row.source_ref.startsWith(MEMORY_LEARNING_ARTIFACT_REF_PREFIX)
      ? "memoryLearningInsightSha256"
      : undefined;
  if (!key) return true;
  if (row.canonical_content === null || !matchesArtifactDigest(row.canonical_content, row.artifact_metadata, key))
    return false;
  const index = Number(row.chunk_sequence);
  return key === "memoryItemContentSha256"
    ? splitMemoryNoteText(row.canonical_content)[index] === row.chunk_content
    : index === 0 && row.canonical_content === row.chunk_content;
}

function matchesArtifactDigest(content: string | null, raw: string | null, key: string): boolean {
  if (content === null || !raw || raw.length > 200_000) return false;
  const metadata = safeJsonParse<Record<string, unknown> | null>(raw, null);
  return metadata?.[key] === createHash("sha256").update(content).digest("hex");
}

interface EmbeddingRepairRow extends EmbeddingRepairBinding {
  embedding_json: string | null;
  embedding_metadata_json: string | null;
}

/** The stored vector's profile id, or `undefined` when the vector or its metadata is missing or unreadable. */
function storedEmbeddingProfileId(row: EmbeddingRepairRow, target: EmbeddingRepairTarget): string | undefined {
  const raw = row.embedding_metadata_json;
  if (!raw || raw.length > 8000) return undefined;
  const metadata = safeJsonParse<unknown>(raw, undefined);
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
  const profileId = (metadata as { profileId?: unknown }).profileId;
  if (typeof profileId !== "string" || !profileId) return undefined;
  const vector = readStoredVector(row.embedding_json);
  if (!vector.length || (profileId === target.targetProfileId && vector.length !== target.targetDimensions))
    return undefined;
  return profileId;
}

function readStoredVector(raw: string | null): number[] {
  if (!raw || raw.length > MAX_STORED_VECTOR_JSON_LENGTH) return [];
  const vector = safeJsonParse<unknown>(raw, undefined);
  return Array.isArray(vector) && vector.length <= MAX_MEMORY_EMBEDDINGS_DIMENSIONS && vector.every(Number.isFinite)
    ? vector
    : [];
}

function unavailableCoverage(reason: string): RecallCoverage {
  return {
    generation: 0,
    indexedCount: 0,
    unindexedCount: 0,
    lexicalStatus: "unavailable",
    semanticStatus: "unavailable",
    reason,
  };
}

function bindReferenced(sql: string, values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    [...new Set([...sql.matchAll(/@([a-zA-Z_][a-zA-Z_0-9]*)/g)].map((match) => match[1]!))].map((name) => [
      name,
      values[name],
    ]),
  );
}

function knowledgeTrustLevel(raw: unknown): NonNullable<RecallHit["trustLevel"]> {
  const metadata = typeof raw === "string" ? safeJsonParse<Record<string, unknown> | null>(raw, null) : null;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return "untrusted_external";
  const levels = ["trusted_operator", "trusted_workspace", "mixed_untrusted", "untrusted_external"] as const;
  const ingestion = metadata.ingestion as { trustLevel?: unknown } | undefined;
  const carried = Array.isArray(metadata.sourceAttribution)
    ? metadata.sourceAttribution.map((value) => value?.trustLevel)
    : [];
  const index = [ingestion?.trustLevel, ...carried].reduce<number>(
    (current, value) => Math.max(current, levels.indexOf(value as (typeof levels)[number])),
    1,
  );
  return levels[index]!;
}
