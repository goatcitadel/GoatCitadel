import type { ChatFinishedWorkThingRecord, ChatThreadTurnRecord } from "@goatcitadel/contracts";
import {
  presentChatTurnStatus,
  type StatusPresentation,
} from "@goatcitadel/mission-control-shared/content/status-vocabulary";

/** Things named on one line. All of them are in Chat details. */
const NAMED_THINGS = 3;

/** How an ended reply compares with its request. One that was stopped keeps what it was still doing, which is no result. */
export function finishedWorkOf({ trace }: ChatThreadTurnRecord) {
  const record = trace.routing?.finishedWork;
  return record?.phase === "finished" ? record : undefined;
}

/** What isn't settled yet, in the order that matters to the person. */
export const UNSETTLED = {
  not_done: "Not finished",
  unconfirmed: "Not confirmed",
  waiting: "Waits for your answer",
} as const;
export type UnsettledState = keyof typeof UNSETTLED;

export const isUnsettled = ({ state }: ChatFinishedWorkThingRecord): boolean => state in UNSETTLED;

/** The reply is over, but it isn't "Done" while something that was asked for is open. */
export function presentReply(turn: ChatThreadTurnRecord): StatusPresentation {
  const status = presentChatTurnStatus(turn.trace.status);
  return status.tone === "done" && finishedWorkOf(turn)?.things.some(isUnsettled)
    ? { tone: "neutral", label: "Replied" }
    : status;
}

export const asked = ({ claim }: ChatFinishedWorkThingRecord): boolean => !claim;

/** What Continue can ask for: something the request asked for that isn't there yet and is safe to try again. */
export const openThings = (turn: ChatThreadTurnRecord): ChatFinishedWorkThingRecord[] =>
  finishedWorkOf(turn)?.things.filter((thing) => thing.open && asked(thing)) ?? [];

/** A thing's name inside a longer line. What only the reply says stands in quotes. */
export function thingName({ text, claim }: ChatFinishedWorkThingRecord): string {
  const name = text.trim().replace(/[.\s]+$/u, "");
  return claim ? `“${name}”` : name;
}

/** Up to three names, what was asked for first. */
export function nameThings(things: readonly ChatFinishedWorkThingRecord[]): string {
  const names = [...things.filter(asked), ...things.filter(({ claim }) => claim)].map(thingName);
  const more = names.length - NAMED_THINGS;
  return `${names.slice(0, NAMED_THINGS).join("; ")}${more > 0 ? `, and ${more} more` : ""}`;
}
