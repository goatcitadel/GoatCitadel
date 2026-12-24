import { useMemo, useState } from "react";
import { parsePromptForChips } from "../../../../features/prompt-packs/PromptPacksWorkbenchPage.helpers";
import { cn } from "../../../lib/cn";
import { MetricList } from "../../../ui/MetricList";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../../ui/Tabs";
import { LibraryKnowledgeFold as Fold } from "../LibraryKnowledgeFold";
import { PromptPackOutput } from "./PromptPackOutput";
import { PromptPackReview } from "./PromptPackReview";
import { PromptPackVariables } from "./PromptPackVariables";
import { PAPER, TOUCH_TAB } from "./prompt-pack-classes";
import type { PromptPacksState } from "./prompt-pack-state";
import { describeResult } from "./prompt-pack-words";

export type PromptTab = "prompt" | "output" | "review";

/** Which of a prompt's tabs is open: its answer once there is one, unless the link or the operator chose another. */
export function usePromptTab(scoring: boolean, hasRun: boolean) {
  const [chosen, setChosen] = useState<PromptTab | null>(scoring ? "review" : null);
  // Settled on first sight, so a refresh that brings a first answer never moves the operator.
  const [first] = useState<PromptTab>(hasRun ? "output" : "prompt");
  return [chosen ?? first, setChosen] as const;
}

/** One prompt: what is asked, what came back, and how it was judged. */
export function PromptPackPrompt({
  state,
  tab,
  onTab,
}: {
  state: PromptPacksState;
  tab: PromptTab;
  onTab: (tab: PromptTab) => void;
}) {
  const test = state.selectedTest!;
  const running = state.activeRun?.testId === test.testId;
  const result = running
    ? { label: "Running…", dot: "bg-status-running" }
    : describeResult(state.selectedRun, state.selectedAssessment);
  return (
    <>
      <p className="flex flex-wrap items-center gap-2 text-fg-secondary">
        <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", result.dot)} />
        <span role="status">{result.label}</span>
        <span className="text-xs text-fg-muted">{test.code}</span>
      </p>
      <Tabs value={tab} onValueChange={(value) => onTab(value as PromptTab)}>
        <TabsList aria-label="Prompt">
          <TabsTrigger value="prompt" className={TOUCH_TAB}>
            Prompt
          </TabsTrigger>
          <TabsTrigger value="output" className={TOUCH_TAB}>
            Output
          </TabsTrigger>
          <TabsTrigger value="review" className={TOUCH_TAB}>
            {state.reviewDirty ? "Review · Unsaved" : "Review"}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="prompt" className="space-y-5 pt-4">
          <PromptPackVariables state={state} />
          <PromptText prompt={test.prompt} names={state.selectedPlaceholders} />
          <Diagnostics state={state} />
        </TabsContent>
        <TabsContent value="output" className="pt-4">
          <PromptPackOutput state={state} running={running} />
        </TabsContent>
        <TabsContent value="review" className="pt-4">
          <PromptPackReview state={state} />
        </TabsContent>
      </Tabs>
    </>
  );
}

/** The prompt as saved, with what has to be filled in marked. */
function PromptText({ prompt, names }: { prompt: string; names: readonly string[] }) {
  const rows = useMemo(() => parsePromptForChips(prompt, names), [prompt, names]);
  return (
    <pre aria-label="Prompt text" className={PAPER}>
      {rows.map((row) => (
        <span key={row.lineNumber}>
          {row.kind === "role-marker" ? <strong>{row.role}:</strong> : null}
          {"segments" in row
            ? row.segments.map((part, index) =>
                part.kind === "text" ? (
                  part.value
                ) : (
                  <mark key={index} className="bg-transparent font-semibold text-accent">
                    {part.raw}
                  </mark>
                ),
              )
            : row.value}
          {"\n"}
        </span>
      ))}
    </pre>
  );
}

function Diagnostics({ state }: { state: PromptPacksState }) {
  const data = state.selectedDiagnosticMetadata;
  if (!data) return null;
  const list = (values: string[] | undefined) => values?.filter(Boolean).join(", ") || "None listed";
  return (
    <Fold title="What this prompt checks" description="Set when the pack was imported">
      <MetricList
        items={[
          { term: "Skills tested", value: list(data.capabilityTargets) },
          { term: "What a good run shows", value: list(data.expectedRuntimeSignals) },
          { term: "Likely ways to fail", value: list(data.likelyFailureClasses) },
        ]}
      />
    </Fold>
  );
}
