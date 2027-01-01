import { useEffect, useRef, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Lock, Play, Plus, X } from "lucide-react";
import { estimateAgentTest } from "@goatcitadel/mission-control-shared/api/agent-tests";
import { cn } from "../../../lib/cn";
import { Button } from "../../../ui/Button";
import { Callout } from "../../../ui/Callout";
import { Field } from "../../../ui/Field";
import { IconButton } from "../../../ui/IconButton";
import { cockpitInputClass } from "../../../ui/input-class";
import { Switch } from "../../../ui/Switch";
import { AgentIconTile } from "../AgentIconTile";
import { agentLook } from "../agent-view";
import { agentListQuery } from "../agents-queries";
import { CheckRow } from "../CheckRow";
import { AddCandidateDialog } from "./AddCandidateDialog";
import { CriteriaEditor } from "./CriteriaEditor";
import type { TestCandidate, TestSetup } from "./test-setup";
import { describeEstimate, LEVELS } from "./test-words";
import { testKeys } from "./testing-queries";

const ESTIMATE_DELAY_MS = 600;

export function TestSetupForm({
  setup,
  onChange,
  busy,
  error,
  onRun,
}: {
  setup: TestSetup;
  onChange: (change: (setup: TestSetup) => TestSetup) => void;
  busy: boolean;
  error?: string;
  onRun: (confirmed: boolean) => void;
}) {
  const [adding, setAdding] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  // Given again for each test, so it never carries over from the last one.
  const [confirmed, setConfirmed] = useState(false);
  const set = (change: Partial<TestSetup>) => onChange((current) => ({ ...current, ...change }));
  const estimate = useEstimate(setup);
  const { level, candidates, criteria } = setup;
  const real = level === "real_tools";
  const missing = !setup.assignment.trim()
    ? "Write an assignment first."
    : !candidates.length
      ? "Add at least one agent."
      : criteria.some(({ label }) => !label.trim())
        ? "Give each thing you score a name, or remove it."
        : real && !confirmed
          ? "Confirm that changes may be real."
          : undefined;
  const chosen = LEVELS.find(({ id }) => id === level) ?? LEVELS[0]!;
  return (
    <section aria-label="New test" className="grid gap-4">
      <Field label="Assignment">
        {(props) => (
          <textarea
            {...props}
            rows={4}
            className={cockpitInputClass}
            placeholder="What should each agent do?"
            value={setup.assignment}
            onChange={(event) => set({ assignment: event.target.value, caseId: undefined })}
          />
        )}
      </Field>
      <div className="flex flex-wrap items-center gap-2">
        {candidates.length ? (
          <ul aria-label="Agents in this test" className="contents">
            {candidates.map((candidate, index) => (
              <CandidateChip
                key={`${index}-${candidate.name}-${candidate.detail ?? ""}`}
                candidate={candidate}
                onRemove={() => {
                  set({ candidates: candidates.filter((_entry, at) => at !== index) });
                  addButton.current?.focus();
                }}
              />
            ))}
          </ul>
        ) : null}
        <Button
          ref={addButton}
          size="sm"
          variant={candidates.length ? "ghost" : "secondary"}
          onClick={() => setAdding(true)}
        >
          <Plus aria-hidden="true" className="size-4" />
          {candidates.length ? "Add" : "Add an agent"}
        </Button>
        <span className="text-sm text-fg-muted">Versions and models can be compared too.</span>
      </div>
      <AddCandidateDialog
        open={adding}
        onClose={() => setAdding(false)}
        onAdd={(candidate) => {
          setAdding(false);
          onChange((current) => ({ ...current, candidates: [...current.candidates, candidate] }));
        }}
      />
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <div
          role="group"
          aria-label="Tools in this test"
          className="inline-flex rounded-md border border-line-control p-0.5"
        >
          {LEVELS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              aria-pressed={level === id}
              onClick={() => {
                setConfirmed(false);
                set({ level: id });
              }}
              className="min-h-10 rounded-sm px-2.5 text-sm text-fg-secondary transition-colors hover:text-fg aria-pressed:bg-sunken aria-pressed:font-medium aria-pressed:text-fg aria-pressed:inset-ring-1 aria-pressed:inset-ring-accent sm:min-h-8"
            >
              {label}
            </button>
          ))}
        </div>
        {candidates.length > 1 ? (
          <span className="inline-flex min-h-10 items-center gap-2 text-sm text-fg">
            <Switch
              label="Hide names until I've scored"
              checked={setup.blind}
              onCheckedChange={(blind) => set({ blind })}
              onText=""
              offText=""
            />
            <span aria-hidden="true">Hide names until I&apos;ve scored</span>
          </span>
        ) : null}
      </div>
      {real ? (
        <Callout announce={false} tone="warning">
          <div className="grid gap-3">
            {chosen.meaning}
            <CheckRow
              label="Changes in this test may be real"
              checked={confirmed}
              disabled={busy}
              onChange={setConfirmed}
            />
          </div>
        </Callout>
      ) : (
        <p className="flex items-start gap-2 rounded-md border border-line bg-sunken p-3 text-sm text-fg-secondary">
          <Lock aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-fg-muted" />
          {chosen.meaning}
        </p>
      )}
      <CriteriaEditor criteria={criteria} onChange={(next) => set({ criteria: next })} />
      {error ? <Callout tone="error">{error}</Callout> : null}
      <div className="flex flex-wrap items-center justify-end gap-3">
        <p className="min-w-0 flex-1 basis-48 text-sm text-fg-muted">{missing ?? estimate}</p>
        <Button
          variant="primary"
          disabled={Boolean(missing)}
          loading={busy}
          loadingLabel="Starting…"
          onClick={() => onRun(confirmed)}
        >
          <Play aria-hidden="true" className="size-4" />
          Run test
        </Button>
      </div>
    </section>
  );
}

function CandidateChip({ candidate, onRemove }: { candidate: TestCandidate; onRemove: () => void }) {
  const agents = useQuery(agentListQuery()).data?.items;
  const { input, name, detail } = candidate;
  const agentId = "agentId" in input ? input.agentId : undefined;
  const agent = agentId ? agents?.find((entry) => entry.agentId === agentId) : undefined;
  const look = agent ? agentLook(agent) : ({ icon: "bot", tint: "slate" } as const);
  const drafted = input.kind === "draft" ? input.config.appearance : undefined;
  return (
    <li className="inline-flex max-w-full items-center gap-2 rounded-md border border-line-control bg-raised py-1 pr-1 pl-1">
      <AgentIconTile icon={drafted?.icon ?? look.icon} tint={drafted?.tint ?? look.tint} small />
      <span className="min-w-0 text-sm text-fg wrap-anywhere">
        {name}
        {detail ? <span className="text-fg-muted"> · {detail}</span> : null}
      </span>
      <IconButton
        icon={<X aria-hidden="true" className="size-4" />}
        label={`Remove ${[name, detail].filter(Boolean).join(", ")}`}
        onClick={onRemove}
        className={cn("size-7 max-sm:size-11")}
      />
    </li>
  );
}

/** Asked a moment after the last change. An estimate that can't be made is no reason not to run. */
function useEstimate({ assignment, level, candidates }: TestSetup): string {
  const inputs = candidates.map(({ input }) => input);
  const wanted = JSON.stringify({ assignment: assignment.trim(), level, candidates: inputs });
  const [asked, setAsked] = useState(wanted);
  useEffect(() => {
    const timer = window.setTimeout(() => setAsked(wanted), ESTIMATE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [wanted]);
  const ready = Boolean(assignment.trim() && candidates.length);
  const query = useQuery({
    queryKey: testKeys.estimate(asked),
    queryFn: () => estimateAgentTest(JSON.parse(asked)),
    enabled: ready && asked === wanted,
    placeholderData: keepPreviousData,
    retry: false,
  });
  if (!ready) return "";
  if (asked !== wanted || query.isPending || query.isPlaceholderData) return "Estimating the cost…";
  return query.data ? describeEstimate(query.data, candidates.length) : "Cost unknown";
}
