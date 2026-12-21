/**
 * The remote hand-over for a browser errand paused on a bot check: its live page, your relayed pointer, and Hand back.
 * Kept apart from the errand card's client so Chat's first load does not carry it.
 */

import { buildGatewayUrl, readGatewayAuthHeaders, request } from "./client-core.js";
import { isApiRequestError } from "./http-internal.js";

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

/** Why the Gateway refused a pointer step: a press already held, nothing pressed, or the pause has ended. */
export type BrowserErrandPointerRefusal = "already_pressed" | "not_pressed" | "ended";

/** The refusal reason from a failed pointer step, or undefined when it failed for any other reason. */
export function readBrowserErrandPointerRefusal(error: unknown): BrowserErrandPointerRefusal | undefined {
  if (!isApiRequestError(error) || error.status !== 409) return undefined;
  const reason = (error.body as { reason?: unknown } | undefined)?.reason;
  return reason === "already_pressed" || reason === "not_pressed" || reason === "ended" ? reason : undefined;
}

/** Hands the paused errand back from this device, as Hand back in its browser window does. */
export function handBackBrowserErrand(errandId: string): Promise<{ resumed: boolean }> {
  return request<{ resumed: boolean }>(`/api/v1/browser-errands/${encodeURIComponent(errandId)}/remote/hand-back`, {
    method: "POST",
  });
}
