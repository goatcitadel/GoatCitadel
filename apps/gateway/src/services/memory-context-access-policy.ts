import { createHash } from "node:crypto";
import { MEMORY_CONTEXT_ACCESS_POLICY_VERSION, type MemoryContextAccessReceipt } from "@goatcitadel/contracts";
import type { AsyncStorage as Storage } from "@goatcitadel/storage";

export async function resolveMemoryContextAccessReceipt(
  storage: Storage,
  sessionIdInput?: string,
): Promise<MemoryContextAccessReceipt> {
  const sessionId = sessionIdInput?.trim();
  let sessionKind: MemoryContextAccessReceipt["sessionKind"];
  let failClosed = true;
  if (sessionId) {
    try {
      const session = await storage.sessions.getBySessionId(sessionId);
      if (
        session.sessionId === sessionId &&
        (session.kind === "dm" || session.kind === "group" || session.kind === "thread")
      ) {
        sessionKind = session.kind;
        failClosed = false;
      }
    } catch {
      // Missing or inconsistent canonical session truth intentionally fails closed.
    }
  }
  const mode = sessionKind === "dm" && !failClosed ? "workspace_private" : "session_only";
  const fingerprint = createHash("sha256")
    .update(
      [
        MEMORY_CONTEXT_ACCESS_POLICY_VERSION,
        mode,
        sessionId ?? "",
        sessionKind ?? "unknown",
        failClosed ? "fail_closed" : "canonical",
      ].join("|"),
    )
    .digest("hex");
  return {
    policyVersion: MEMORY_CONTEXT_ACCESS_POLICY_VERSION,
    mode,
    sessionKind,
    failClosed,
    fingerprint,
  };
}

/**
 * The workspace a query embedding is attributed to and ward-checked against.
 * A session's canonical workspace wins over a caller-supplied one. When a
 * session is named but its workspace cannot be read, the binding is not
 * established and remote embeddings must keep the text local.
 */
export type MemoryEmbeddingWorkspaceBinding =
  | { readonly established: true; readonly workspaceId?: string }
  | { readonly established: false };

export async function resolveMemoryEmbeddingWorkspaceBinding(
  storage: Storage,
  sessionIdInput: string | undefined,
  suppliedWorkspaceId: string | undefined,
): Promise<MemoryEmbeddingWorkspaceBinding> {
  const sessionId = sessionIdInput?.trim();
  if (!sessionId) {
    const workspaceId = suppliedWorkspaceId?.trim();
    return workspaceId ? { established: true, workspaceId } : { established: true };
  }
  // Missing or unreadable session truth reads as undefined and fails closed.
  const workspaceId = (await resolveTrustedMemoryUsageWorkspaceId(storage, sessionId))?.trim();
  return workspaceId ? { established: true, workspaceId } : { established: false };
}

export async function resolveTrustedMemoryUsageWorkspaceId(
  storage: Storage,
  sessionId?: string,
): Promise<string | undefined> {
  if (!sessionId) {
    return undefined;
  }
  try {
    return (await storage.chatSessionMeta.get(sessionId))?.workspaceId;
  } catch {
    return undefined;
  }
}
