import { fetchVoiceStatus } from "@goatcitadel/mission-control-shared/api/client";
import { fetchVoiceTalkSessions, stopVoiceTalkSession } from "@goatcitadel/mission-control-shared/api/voice";

/** A talking page re-records its state this often, so other pages can tell it is still there. */
export const VOICE_TALK_HEARTBEAT_MS = 20_000;
/** A running talk session not heard from for this long was left by a page that closed without ending it. */
export const VOICE_TALK_LEFTOVER_AFTER_MS = 60_000;

export const VOICE_TALK_IN_USE_MESSAGE = "Talk is on in another tab or window. Stop it there first.";
export const VOICE_TALK_ENDED_ELSEWHERE_MESSAGE = "Talk was ended in another tab or window.";
export const VOICE_TALK_UNCHECKED_MESSAGE = "Talk couldn't check whether it is on in another tab or window. Try again.";

/**
 * The Gateway runs one talk session at a time. Before this page starts one, a running session that is still being
 * heard from belongs to another tab or window and is left alone; one that has gone quiet is ended. When the session's
 * record can't be read, nothing is stopped: stopping a live tab's session would leave its microphone running. The stop
 * is conditional on the heartbeat read here, so a page that checks in again before it lands keeps its session.
 */
export async function claimVoiceTalkSession(now = Date.now()): Promise<"free" | "in_use" | "unknown"> {
  const active = (await fetchVoiceStatus().catch(() => undefined))?.talk?.activeSessionId;
  if (!active) return "free";
  const sessions = await fetchVoiceTalkSessions(20).catch(() => undefined);
  const record = sessions?.find((item) => item.talkSessionId === active);
  if (!record) return "unknown";
  const lastHeard = Date.parse(record.loopUpdatedAt ?? record.startedAt ?? record.createdAt ?? "");
  if (!Number.isFinite(lastHeard)) return "unknown";
  if (now - lastHeard < VOICE_TALK_LEFTOVER_AFTER_MS) return "in_use";
  const refused = await stopVoiceTalkSession(active, { ifLoopUpdatedAt: record.loopUpdatedAt ?? null }).then(
    () => false,
    (error: unknown) => isVoiceTalkSessionStopped(error),
  );
  return refused ? "in_use" : "free";
}

/** True when the Gateway refused a talk-state write because the session had been stopped. */
export function isVoiceTalkSessionStopped(error: unknown): boolean {
  return (error as { status?: unknown } | null)?.status === 409;
}
