import type { ProtectedKeyIssue, ProtectedKeyIssuesView } from "@goatcitadel/contracts";
import { request } from "./client-core.js";

/** Keys saved data needs that this computer's key store cannot supply. Empty when nothing is wrong. */
export async function fetchProtectedKeyIssues(): Promise<ProtectedKeyIssuesView> {
  return await request<ProtectedKeyIssuesView>("/api/v1/protected-keys/issues", { cache: "no-store" });
}

/** Gives up what the missing key protected. Returns the problems that are left. */
export async function startOverProtectedKey(key: ProtectedKeyIssue["key"]): Promise<ProtectedKeyIssuesView> {
  return await request<ProtectedKeyIssuesView>(`/api/v1/protected-keys/${encodeURIComponent(key)}/start-over`, {
    method: "POST",
  });
}
