import type { ChatFinishedWorkThingRecord, ChatThreadTurnRecord, ChatToolRunRecord } from "@goatcitadel/contracts";
import { chatToolDisplayName } from "@goatcitadel/mission-control-shared/components/chat/chat-tool-display-name";
import { asked, finishedWorkOf, thingName, UNSETTLED } from "./chat-finished-work";
import { toolRunTarget } from "./chat-tool-run-summary";

/** Results linked per thing. The list below it holds every result of the reply. */
const LINKED_RESULTS = 3;

/** A recorded result by name; pressing it moves to its row in the same panel. */
function ResultLink({
  run,
  isFollowed,
  onShowResult,
}: {
  run: ChatToolRunRecord;
  isFollowed: boolean;
  onShowResult: (toolRunId: string) => void;
}) {
  const target = toolRunTarget(run);
  return (
    <button
      type="button"
      onClick={() => onShowResult(run.toolRunId)}
      className="text-left font-medium text-accent wrap-anywhere hover:underline max-sm:min-h-11"
    >
      {chatToolDisplayName(run)}
      {target ? (
        <>
          {" "}
          <span title={target.full} className={`text-fg-secondary ${target.kind === "command" ? "font-mono" : ""}`}>
            {target.label}
          </span>
        </>
      ) : null}
      {/* After a name that wraps, a comma outside the button would start the next line. */}
      {isFollowed ? (
        <span aria-hidden="true" className="text-fg-secondary">
          ,
        </span>
      ) : null}
    </button>
  );
}

function Thing({
  thing,
  toolRuns,
  onShowResult,
}: {
  thing: ChatFinishedWorkThingRecord;
  toolRuns: readonly ChatToolRunRecord[];
  onShowResult: (toolRunId: string) => void;
}) {
  const { state, reason } = thing;
  const ids = [...new Set(thing.toolRunIds)];
  const linked = ids.flatMap((id) => toolRuns.find((run) => run.toolRunId === id) ?? []).slice(0, LINKED_RESULTS);
  const more = ids.length - linked.length;
  // On a line of its own: a link is taller than text on a phone.
  const results = linked.length ? (
    <p>
      {state === "shown" ? "Shown by" : "See"}
      {linked.map((run, index) => (
        <span key={run.toolRunId}>
          {" "}
          <ResultLink run={run} isFollowed={index < linked.length - 1} onShowResult={onShowResult} />
        </span>
      ))}
      {more ? ` and ${more} more` : null}
    </p>
  ) : null;
  return (
    <li className="py-2 text-sm text-fg-secondary wrap-anywhere">
      <p className="font-medium text-fg">{thingName(thing)}</p>
      {state === "shown" ? (
        <>
          {results ?? <p>Shown by a recorded result.</p>}
          {reason ? <p>{reason}</p> : null}
        </>
      ) : state === "in_reply" ? (
        <p>Shown by the reply itself.</p>
      ) : (
        <>
          <p>
            <span className="font-medium text-status-waiting">{UNSETTLED[state]}.</span>
            {reason ? ` ${reason}` : null}
          </p>
          {results}
        </>
      )}
    </li>
  );
}

/** Each thing the reply was asked for, and the recorded result that shows it. */
export function ChatFinishedWorkDetails({
  turn,
  onShowResult,
}: {
  turn: ChatThreadTurnRecord;
  onShowResult: (toolRunId: string) => void;
}) {
  const record = finishedWorkOf(turn);
  if (!record) return null;
  const list = (things: ChatFinishedWorkThingRecord[]) => (
    <ul className="divide-y divide-line-subtle">
      {things.map((thing, index) => (
        <Thing key={`${index} ${thing.text}`} thing={thing} toolRuns={turn.toolRuns} onShowResult={onShowResult} />
      ))}
    </ul>
  );
  const requested = record.things.filter(asked);
  const claims = record.things.filter(({ claim }) => claim);
  return (
    <section aria-label="What you asked for" className="space-y-2 border-y border-line-subtle py-3">
      <h3 className="font-medium text-fg">What you asked for</h3>
      {record.comparison === "unavailable" ? (
        <p className="text-sm text-fg-secondary">
          The comparison couldn't be made.{record.things.length ? " GoatCitadel's own checks are below." : null}
        </p>
      ) : null}
      {requested.length ? list(requested) : null}
      {claims.length ? (
        <>
          <h4 className="text-sm text-fg-muted">Also said in the reply</h4>
          {list(claims)}
        </>
      ) : null}
      {record.things.length ? (
        <p className="text-xs text-fg-muted">
          This compares the reply with recorded results. It doesn't prove that the work is correct.
        </p>
      ) : null}
    </section>
  );
}
