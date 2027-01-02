import { createHash } from "node:crypto";
import { ConflictError, type MemoryToolWriteBinding } from "@goatcitadel/contracts";
import type { DatabaseClient } from "./db.js";

/** The chat a memory belongs to, read from the saved chat. Nobody else decides the workspace. */
export function memorySessionScope(
  db: DatabaseClient,
  sessionId: string,
  expectedWorkspace?: string,
): Omit<MemoryToolWriteBinding, "trustLevel" | "upsertKey"> {
  const row = db
    .prepare(
      `SELECT m.workspace_id,m.created_at,m.lifecycle_intent_id,m.origin,s.kind FROM chat_session_meta m JOIN sessions s ON s.session_id=m.session_id
      WHERE m.session_id=? AND m.lifecycle_status='active' AND m.deletion_intent_id IS NULL${db.dialect === "postgres" ? " FOR SHARE OF m,s" : ""}`,
    )
    .get<{
      workspace_id: string;
      created_at: string;
      lifecycle_intent_id: string | null;
      origin: string;
      kind: string;
    }>(sessionId);
  if (!row || (expectedWorkspace !== undefined && expectedWorkspace !== row.workspace_id))
    throw new ConflictError({ message: "Canonical memory session scope is unavailable or changed." });
  const sessionIncarnation = createHash("sha256")
    .update(
      JSON.stringify([sessionId, row.workspace_id, row.created_at, row.lifecycle_intent_id, row.origin, row.kind]),
    )
    .digest("hex");
  return {
    workspaceId: row.workspace_id,
    sessionId,
    sessionIncarnation,
    visibility: row.kind === "dm" && row.origin === "operator" ? "workspace" : "session",
  };
}
