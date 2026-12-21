import type { BrowserResearch } from "@goatcitadel/contracts";
import { buildGatewayUrl, readGatewayAuthHeaders, request } from "./client-core.js";
import { isApiRequestError } from "./http-internal.js";

export type BrowserErrandState = "running" | "waiting_on_you" | "taken_over" | "finished";
export type BrowserErrandOutcome =
  | "done"
  | "stopped"
  | "declined"
  | "expired"
  | "failed"
  | "step_limit"
  | "time_limit"
  | "window_closed";

/** The Gateway's live view of one browser errand, keyed by the chat tool run that started it. */
export interface BrowserErrandStatus {
  research?: BrowserResearch;
  errandId: string;
  toolRunId: string;
  state: BrowserErrandState;
  stepCount: number;
  stepText: string;
  thumbnailAttachmentId?: string;
  finalAttachmentId?: string;
  modelRequests: number;
  outcome?: BrowserErrandOutcome;
  summary?: string;
  /** While the errand waits on a step approval: that approval. */
  pendingApprovalId?: string;
  /** While the errand waits for you to clear a sign-in or bot check in its browser window and hand it back. */
  handOverReason?: "sign_in" | "bot_check";
}

/**
 * The errand's status, or null when the Gateway holds none for this tool run (404), for instance after a Gateway
 * restart. Callers fall back to the tool run's own result.
 */
export async function fetchBrowserErrandStatus(
  toolRunId: string,
  options: { signal?: AbortSignal } = {},
): Promise<BrowserErrandStatus | null> {
  try {
    return await request<BrowserErrandStatus>(
      `/api/v1/browser-errands/by-tool-run/${encodeURIComponent(toolRunId)}`,
      options.signal ? { cache: "no-store", signal: options.signal } : { cache: "no-store" },
    );
  } catch (error) {
    if (isApiRequestError(error) && error.kind === "http" && error.status === 404) return null;
    throw error;
  }
}

export function finishBrowserErrand(errandId: string) {
  return request<{ accepted: boolean }>(`/api/v1/browser-errands/${encodeURIComponent(errandId)}/finish`, {
    method: "POST",
  });
}
export async function canContinueBrowserResearch(sessionId: string, toolRunId: string, signal?: AbortSignal) {
  const result = await request<{ eligible: boolean }>(
    `/api/v1/chat/sessions/${encodeURIComponent(sessionId)}/browser-research/${encodeURIComponent(toolRunId)}/continue`,
    { cache: "no-store", signal },
  );
  return result.eligible === true;
}
export function continueBrowserResearch(sessionId: string, toolRunId: string) {
  return request<{ sessionId: string }>(
    `/api/v1/chat/sessions/${encodeURIComponent(sessionId)}/browser-research/${encodeURIComponent(toolRunId)}/continue`,
    { method: "POST" },
  );
}

export function stopBrowserErrand(errandId: string): Promise<{ stopped: boolean }> {
  return request<{ stopped: boolean }>(`/api/v1/browser-errands/${encodeURIComponent(errandId)}/stop`, {
    method: "POST",
  });
}

/** One step of your own pointer on the errand's page, in the page's viewport pixels. */
export interface BrowserErrandPointerInput {
  type: "down" | "move" | "up" | "tap";
  x: number;
  y: number;
}

/**
 * The errand's page while it is paused on a bot check, as a PNG, or null once it is not paused there (409) or the
 * errand is gone (404): the remote view closes then.
 */
export async function fetchBrowserErrandRemoteScreen(errandId: string, signal?: AbortSignal): Promise<Blob | null> {
  const path = `/api/v1/browser-errands/${encodeURIComponent(errandId)}/remote/screen`;
  const response = await fetch(buildGatewayUrl(path), {
    headers: readGatewayAuthHeaders(path),
    cache: "no-store",
    ...(signal ? { signal } : {}),
  });
  if (response.status === 404 || response.status === 409) return null;
  if (!response.ok) throw new Error(`The errand page could not be shown (${response.status}).`);
  return await response.blob();
}

/** Sends one step of your pointer to the paused errand's page. A release answers with how long the press was held. */
export function sendBrowserErrandPointer(errandId: string, input: BrowserErrandPointerInput) {
  return request<{ status: "accepted"; heldMs?: number }>(
    `/api/v1/browser-errands/${encodeURIComponent(errandId)}/remote/pointer`,
    { method: "POST", body: JSON.stringify(input) },
  );
}

/** Hands the paused errand back from this device, as Hand back in its browser window does. */
export function handBackBrowserErrand(errandId: string): Promise<{ resumed: boolean }> {
  return request<{ resumed: boolean }>(`/api/v1/browser-errands/${encodeURIComponent(errandId)}/remote/hand-back`, {
    method: "POST",
  });
}

export async function canReadChromeHandoff(): Promise<boolean> {
  const { allowed } = await request<{ allowed: boolean }>("/api/v1/browser-errands/chrome-read", {
    cache: "no-store",
  });
  return allowed === true;
}
