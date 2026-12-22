import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase } from "@goatcitadel/storage";
import { beforeAll } from "vitest";

// Construct the reference shape before the timed fixture hooks. Storage snapshots only
// the empty migrated schema. With reuse explicitly disabled, every fixture still replays
// the entire migration registry. The one-time budget matches Gateway fixtures.
beforeAll(() => {
  const root = mkdtempSync(join(tmpdir(), "gc-policy-schema-"));
  try {
    createDatabase({ dbPath: join(root, "seed.db") }).close();
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}, 60_000);
