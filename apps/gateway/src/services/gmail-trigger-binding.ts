import { z } from "zod";
import { readBoundedResponseJson } from "./bounded-response-reader.js";
import type { GoogleWorkspaceOAuthService } from "./google-workspace-oauth-service.js";

export const GMAIL_TRIGGER_API = "https://gmail.googleapis.com/gmail/v1/users/me";
export const gmailHistoryIdSchema = z.string().regex(/^[1-9]\d{0,31}$/u);
const bindingSchema = z.object({
  connectionId: z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/u),
  labelId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
  includeFullContent: z.boolean().optional(),
});
const bindingStateSchema = bindingSchema.extend({
  signInId: z.string().min(1).max(256),
});
export const gmailPollStateSchema = bindingStateSchema.extend({
  historyId: gmailHistoryIdSchema.optional(),
  pageToken: z.string().min(1).max(8192).optional(),
  notBefore: z.string().datetime().optional(),
  lastDeliveryGapAt: z.string().datetime().optional(),
});
export type GmailPollState = z.output<typeof gmailPollStateSchema>;

export async function prepareGmailTriggerBinding(
  googleWorkspaceOAuth: Pick<GoogleWorkspaceOAuthService, "resolveGmailTriggerAccess">,
  workspaceId: string,
  input: z.input<typeof bindingSchema>,
  fetchFn: typeof fetch = fetch,
  expectedConnectionRevision?: string,
) {
  const binding = bindingSchema.parse(input);
  const { signInId, accessToken, fullContent } = await googleWorkspaceOAuth.resolveGmailTriggerAccess({
    connectionId: binding.connectionId,
    workspaceId,
    ...(expectedConnectionRevision !== undefined && { expectedConnectionRevision }),
    requestContent: binding.includeFullContent,
  });
  if (binding.includeFullContent && !fullContent) throw new Error("Gmail content grant unavailable");
  const historyId = await readGmailHistoryHead(fetchFn, accessToken, AbortSignal.timeout(8_000));
  return { ...bindingStateSchema.parse({ ...binding, signInId }), historyId };
}

export async function readGmailHistoryHead(fetchFn: typeof fetch, accessToken: string, signal: AbortSignal) {
  const profile = await readGmailTriggerJson(
    fetchFn,
    new URL(GMAIL_TRIGGER_API + "/profile?fields=historyId"),
    accessToken,
    signal,
  );
  return z.object({ historyId: gmailHistoryIdSchema }).parse(profile).historyId;
}

export async function readGmailTriggerJson(
  fetchFn: typeof fetch,
  url: URL,
  accessToken: string,
  signal: AbortSignal,
  allowMissing = false,
): Promise<unknown> {
  const response = await fetchFn(url, {
    headers: { authorization: "Bearer " + accessToken },
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (allowMissing && response.status === 404) return undefined;
    throw new Error("Gmail polling request failed");
  }
  return readBoundedResponseJson(response, { maxBytes: 512 * 1024, timeoutMs: 8_000, label: "Gmail poll" });
}
