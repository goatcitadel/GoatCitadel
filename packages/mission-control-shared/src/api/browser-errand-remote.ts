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
  /** This device's id for the gesture (8-64 of A-Z, a-z, 0-9, _ and -): only the gesture that pressed can drag or let go. */
  gesture: string;
  /** For a press or tap: the page revision of the image it was aimed at. Without it the press is refused. */
  page?: number;
  /** For a press or tap: the pause of the image it was aimed at. Without it the press is refused. */
  pause?: string;
}

/**
 * The errand's page as a PNG, the pause it was taken in (a press, tap or Hand back names it), and the page revision it
 * shows when that is certain.
 */
export interface BrowserErrandRemoteScreen {
  image: Blob;
  pause?: string;
  page?: number;
}

/**
 * The errand's page while it is paused on a bot check, as a PNG, or null once it is not paused there (409) or the
 * errand is gone (404): the remote view closes then.
 */
export async function fetchBrowserErrandRemoteScreen(
  errandId: string,
  signal?: AbortSignal,
): Promise<BrowserErrandRemoteScreen | null> {
  const path = `/api/v1/browser-errands/${encodeURIComponent(errandId)}/remote/screen`;
  const response = await fetch(buildGatewayUrl(path), {
    headers: readGatewayAuthHeaders(path),
    cache: "no-store",
    ...(signal ? { signal } : {}),
  });
  if (response.status === 404 || response.status === 409) return null;
  if (!response.ok) throw new Error(`The errand page could not be shown (${response.status}).`);
  const page = Number(response.headers.get("X-Errand-Page") ?? Number.NaN);
  const pause = response.headers.get("X-Errand-Pause") ?? undefined;
  const image = await response.blob();
  return {
    image,
    ...(pause ? { pause } : {}),
    ...(Number.isInteger(page) && page >= 0 ? { page } : {}),
  };
}

/** How long one pointer step may wait for the Gateway, so a stalled answer never holds up the release behind it. */
export const BROWSER_ERRAND_POINTER_TIMEOUT_MS = 8_000;

/**
 * Sends one step of your pointer to the paused errand's page. A release answers with how long the press was held. Each
 * step gives up after `BROWSER_ERRAND_POINTER_TIMEOUT_MS`; it is never retried.
 */
export function sendBrowserErrandPointer(errandId: string, input: BrowserErrandPointerInput) {
  return request<{ status: "accepted"; heldMs?: number }>(
    `/api/v1/browser-errands/${encodeURIComponent(errandId)}/remote/pointer`,
    { method: "POST", body: JSON.stringify(input), timeoutMs: BROWSER_ERRAND_POINTER_TIMEOUT_MS },
  );
}

/**
 * Why the Gateway refused a pointer step: a press already held, nothing pressed, the press belongs to another device or
 * gesture, the page changed since its image, or the pause has ended.
 */
export type BrowserErrandPointerRefusal = "already_pressed" | "not_pressed" | "not_yours" | "page_changed" | "ended";

const POINTER_REFUSALS: readonly string[] = ["already_pressed", "not_pressed", "not_yours", "page_changed", "ended"];

/** The refusal reason from a failed pointer step, or undefined when it failed for any other reason. */
export function readBrowserErrandPointerRefusal(error: unknown): BrowserErrandPointerRefusal | undefined {
  if (!isApiRequestError(error) || error.status !== 409) return undefined;
  const reason = (error.body as { reason?: unknown } | undefined)?.reason;
  return typeof reason === "string" && POINTER_REFUSALS.includes(reason)
    ? (reason as BrowserErrandPointerRefusal)
    : undefined;
}

/**
 * What the Gateway said when it refused a pointer step ("The page changed. Look again, then press."), or undefined when
 * the step failed for any other reason. A refusal's own words say what to do next; a generic conflict message does not.
 */
export function describeBrowserErrandPointerRefusal(error: unknown): string | undefined {
  if (!readBrowserErrandPointerRefusal(error) || !isApiRequestError(error)) return undefined;
  const message = (error.body as { error?: unknown } | undefined)?.error;
  return typeof message === "string" && message.trim() ? message : undefined;
}

/**
 * Asks the paused errand to go on from this device, as Hand back in its browser window does. Accepted means the request
 * was taken: the errand lets go of any held press first, and its status shows whether it resumed or ended. `pause` is the
 * pause of the screen image you were looking at; a Hand back for another pause is refused.
 */
export function handBackBrowserErrand(errandId: string, pause: string): Promise<{ accepted: boolean }> {
  return request<{ accepted: boolean }>(`/api/v1/browser-errands/${encodeURIComponent(errandId)}/remote/hand-back`, {
    method: "POST",
    body: JSON.stringify({ pause }),
  });
}
