import { useState } from "react";
import { CircleAlert, CircleCheck, CircleX, type LucideIcon } from "lucide-react";
import type { SkillTestOutcome, SkillTestResult as Result } from "@goatcitadel/contracts";
import { formatDuration, formatMoney } from "@goatcitadel/mission-control-shared/content/format";
import { useModelLabel } from "../../../../data/use-model-label";
import { cn } from "../../../../lib/cn";
import { DisclosureSummary } from "../../../../ui/DisclosureSummary";
import { TimeText } from "../../../../ui/TimeText";
import { NativeMessageRenderer } from "../../../chat/NativeMessageRenderer";
import { joinItems } from "./skill-test-words";

const LOOK: Readonly<Record<SkillTestOutcome, { icon: LucideIcon; tone: string }>> = {
  passed: { icon: CircleCheck, tone: "text-status-done" },
  missing: { icon: CircleX, tone: "text-status-failed" },
  no_answer: { icon: CircleAlert, tone: "text-status-waiting" },
};

/** Whether the answer has everything, what it lacks, or why there is none, with the answer itself folded away. */
export function SkillTestResult({ result }: { result: Result }) {
  const { icon: Icon, tone } = LOOK[result.outcome];
  return (
    <div className="space-y-1 text-sm text-fg-secondary">
      <p className="flex items-start gap-1.5 font-medium text-fg">
        <Icon aria-hidden="true" className={cn("mt-0.5 size-4 shrink-0", tone)} />
        <span className="min-w-0 wrap-anywhere">{outcomeWords(result)}</span>
      </p>
      {result.cutOff ? <p>The model ran out of room, so its answer isn&apos;t complete.</p> : null}
      {result.modelNote ? <p className="wrap-anywhere">{result.modelNote}</p> : null}
      {result.changedSince?.length ? <p>{changedWords(result.changedSince)}</p> : null}
      {result.skillUnchecked ? (
        <p>GoatCitadel can&apos;t tell whether the skill was changed after this answer.</p>
      ) : null}
      <p className="text-xs text-fg-muted wrap-anywhere">
        {result.model ? (
          <>
            <ModelCallLine {...result} />
            {" · "}
          </>
        ) : null}
        <TimeText value={result.finishedAt} />
      </p>
      {result.answer ? <Answer text={result.answer} /> : null}
    </div>
  );
}

function outcomeWords({ outcome, missing = [], reason }: Result): string {
  if (outcome === "passed") return "Passed";
  if (outcome === "missing") return `Missing: ${joinItems(missing)}`;
  return reason ?? "There is no answer.";
}

function changedWords(changed: NonNullable<Result["changedSince"]>): string {
  const [what, were] =
    changed.length > 1
      ? ["This test and the skill", "were"]
      : [changed[0] === "test" ? "This test" : "The skill", "was"];
  return `${what} ${were} changed after this answer. Run the test again to see how it does now.`;
}

/** Which model answered, how long it took and what it cost, as far as that is known. */
export function ModelCallLine({
  providerId,
  model,
  durationMs,
  costUsd,
}: Pick<Result, "providerId" | "model" | "durationMs" | "costUsd">) {
  const name = useModelLabel(providerId, model);
  return [
    name,
    ...(durationMs === undefined ? [] : [formatDuration(durationMs)]),
    costUsd === undefined ? "cost unknown" : formatMoney(costUsd),
  ].join(" · ");
}

/** What the model wrote is untrusted: Chat's renderer leaves HTML out and keeps only safe links. It looks as in Chat. */
function Answer({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <DisclosureSummary className="w-fit cursor-pointer py-3.5 font-medium text-accent sm:py-1">
        The answer
      </DisclosureSummary>
      {open ? (
        <div className="cockpit-chat-content mt-1 min-w-0 rounded-md border border-line-subtle p-3">
          <NativeMessageRenderer role="assistant" content={text} running={false} />
        </div>
      ) : null}
    </details>
  );
}
