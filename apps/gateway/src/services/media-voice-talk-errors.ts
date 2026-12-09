/**
 * A conditional talk stop was refused: the talking page recorded its state after the caller last saw it, so the
 * session is still in use and was left running.
 */
export class VoiceTalkStopRefusedError extends Error {
  public readonly code = "talk_session_heard_from" as const;

  public constructor(talkSessionId: string) {
    super(`Talk session ${talkSessionId} is still being heard from, so it was left running.`);
    this.name = "VoiceTalkStopRefusedError";
  }
}
