import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { PostgresDatabaseClient } from "./client.js";
import { POSTGRES_MIGRATIONS } from "./migrations.js";
import { applyPostgresMigrationsSync, runPostgresMigrations } from "./migrator.js";
import { PostgresSyncDatabaseClient } from "./sync.js";

const connectionString = process.env.GOATCITADEL_TEST_POSTGRES_URL?.trim();

for (const historical of [false, true]) {
  test(
    `Postgres confirms the learning schema on ${historical ? "upgrade from v239" : "fresh bootstrap"}`,
    { skip: !connectionString && "Set GOATCITADEL_TEST_POSTGRES_URL to a disposable PostgreSQL instance." },
    async () => {
      assert.ok(connectionString);
      const database = `gc_learning_shape_${randomUUID().replaceAll("-", "")}`;
      const admin = new Pool({ connectionString, max: 1 });
      const url = new URL(connectionString);
      url.pathname = `/${database}`;
      const options = { database, connectionString: url.toString(), pool: { max: 1 } };
      let created = false;
      try {
        await admin.query(`CREATE DATABASE "${database}"`);
        created = true;
        const db = new PostgresSyncDatabaseClient(options);
        try {
          if (historical) {
            applyPostgresMigrationsSync(db, {
              migrations: POSTGRES_MIGRATIONS.filter(({ version }) => version <= 239),
            });
            // The current bootstrap uses the wider types. Recreate the catalog
            // left by the original additive migrations and keep an existing row.
            db.exec(`
              ALTER TABLE improvement_activations
                ALTER COLUMN positive_signal_count TYPE INTEGER,
                ALTER COLUMN watch_evidence_version TYPE INTEGER,
                ALTER COLUMN watch_evidence_complete TYPE INTEGER;
              ALTER TABLE memory_learnings ALTER COLUMN confidence TYPE REAL;
              ALTER TABLE memory_recall_state ALTER COLUMN singleton TYPE INTEGER;
              UPDATE memory_recall_state SET generation = 42 WHERE singleton = 1;

              DROP INDEX idx_chat_turn_trace_completion_cursor,
                idx_durable_runs_learning_foreground_recent,
                idx_durable_runs_learning_foreground_status;
              CREATE INDEX idx_chat_turn_trace_completion_cursor
                ON chat_turn_traces(status, finished_at, turn_id);
              CREATE INDEX idx_durable_runs_learning_foreground_recent
                ON durable_runs(workflow_key, updated_at);
              CREATE INDEX idx_durable_runs_learning_foreground_status
                ON durable_runs(workflow_key, status, updated_at);
            `);
            applyPostgresMigrationsSync(db, {
              migrations: POSTGRES_MIGRATIONS.filter(({ version }) => version <= 242),
            });
            db.exec(`
              INSERT INTO chat_stream_events (event_id, session_id, turn_id, sequence, chunk_type, payload_json, created_at)
              VALUES
                ('legacy-event-a', 'session-a', 'turn-a', 16, 'done', '{}', '2026-12-07T00:00:00Z'),
                ('legacy-event-b', 'session-a', 'turn-b', 4, 'done', '{}', '2026-12-07T00:00:00Z'),
                ('legacy-event-c1', 'session-a', 'turn-c', 7, 'delta', '{}', '2026-12-07T00:00:00Z'),
                ('legacy-event-c2', 'session-a', 'turn-c', 9, 'done', '{}', '2026-12-07T00:00:00Z');
              INSERT INTO chat_stream_sequence_state VALUES ('turn-a', 5), ('turn-b', 20);
            `);
            applyPostgresMigrationsSync(db);
            const generation = db
              .prepare("SELECT generation FROM memory_recall_state WHERE singleton = 1")
              .get<{ generation: number | bigint }>()?.generation;
            assert.equal(Number(generation), 42);
          } else {
            const client = new PostgresDatabaseClient(options);
            try {
              const latestMigration = POSTGRES_MIGRATIONS.at(-1);
              assert.ok(latestMigration);
              assert.equal((await runPostgresMigrations(client)).latestVersion, latestMigration.version);
            } finally {
              await client.close();
            }
          }

          const learningLedger = db.prepare(
            "SELECT version, name FROM schema_migrations WHERE version BETWEEN 240 AND 241 ORDER BY version",
          );
          const applied = learningLedger.all<{ version: number | bigint; name: string }>();
          assert.deepEqual(
            applied.map(({ version, name }) => [Number(version), name]),
            [
              [240, "canonical_memory_note_origins"],
              [241, "learning_schema_convergence"],
            ],
          );
          const streamCounters = db.prepare(`
            SELECT turn_id, CAST(last_sequence AS TEXT) AS sequence
            FROM chat_stream_sequence_state ORDER BY turn_id
          `);
          const expectedCounters = historical
            ? [
                { turn_id: "turn-a", sequence: "16" },
                { turn_id: "turn-b", sequence: "20" },
                { turn_id: "turn-c", sequence: "9" },
              ]
            : [];
          assert.deepEqual(streamCounters.all(), expectedCounters);
          applyPostgresMigrationsSync(db);
          assert.deepEqual(streamCounters.all(), expectedCounters);
          assert.deepEqual(learningLedger.all(), applied);
          const columnTypes = db
            .prepare(
              `
            SELECT table_name, column_name, data_type
            FROM information_schema.columns
            WHERE table_schema = 'public' AND (
              (table_name = 'improvement_activations' AND column_name IN (
                'positive_signal_count', 'watch_evidence_version', 'watch_evidence_complete'
              ))
              OR (table_name = 'memory_learnings' AND column_name = 'confidence')
              OR (table_name = 'memory_recall_state' AND column_name = 'singleton')
            )
            ORDER BY table_name, column_name
          `,
            )
            .all<{ table_name: string; column_name: string; data_type: string }>();
          assert.deepEqual(
            columnTypes.map(({ table_name, column_name, data_type }) => [table_name, column_name, data_type]),
            [
              ["improvement_activations", "positive_signal_count", "bigint"],
              ["improvement_activations", "watch_evidence_complete", "bigint"],
              ["improvement_activations", "watch_evidence_version", "bigint"],
              ["memory_learnings", "confidence", "double precision"],
              ["memory_recall_state", "singleton", "bigint"],
            ],
          );
          const indexes = db
            .prepare(
              `
            SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname IN (
              'idx_chat_turn_trace_completion_cursor',
              'idx_durable_runs_learning_foreground_recent',
              'idx_durable_runs_learning_foreground_status'
            ) ORDER BY indexname
          `,
            )
            .all<{ indexdef: string }>();
          assert.deepEqual(
            indexes.map(({ indexdef }) => indexdef),
            [
              "CREATE INDEX idx_chat_turn_trace_completion_cursor ON public.chat_turn_traces USING btree (status, COALESCE(finished_at, started_at), turn_id)",
              "CREATE INDEX idx_durable_runs_learning_foreground_recent ON public.durable_runs USING btree (workflow_key, updated_at DESC)",
              "CREATE INDEX idx_durable_runs_learning_foreground_status ON public.durable_runs USING btree (workflow_key, status, updated_at DESC)",
            ],
          );
        } finally {
          db.close();
        }
      } finally {
        try {
          if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
        } finally {
          await admin.end();
        }
      }
    },
  );
}
