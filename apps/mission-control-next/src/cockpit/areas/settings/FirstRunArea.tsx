import { X } from "lucide-react";
import { HeaderAction } from "../../ui/HeaderAction";
import { useEffect, useState } from "react";
import { openTutorial } from "../../../features/tutorial/handoff";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { useDraftLeave } from "../../../features/native-routes/library/DraftLeaveDialog";
import { describeToolApprovalMode } from "../../../features/native-routes/settings/helpers/permission-helpers";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { Button } from "../../ui/Button";
import { AreaHeader } from "../../ui/AreaHeader";
import { AREA_PAGE } from "../../ui/area-layout";
import { EmptyState } from "../../ui/EmptyState";
import { ApprovalModeEditor } from "./ApprovalModeControl";
import { FirstRunModelStep } from "./FirstRunModelStep";
import { FirstRunAdvanced } from "./FirstRunAdvanced";
import { FirstRunChecks } from "./FirstRunChecks";
import { FirstRunFeatures, type FirstRunFeaturesChoice } from "./FirstRunFeatures";
import { dismissFirstRunFeaturesCard } from "./FirstRunFeaturesCard";
import { FirstRunModelDownload } from "./FirstRunModelDownload";
import { FirstRunWebSearch } from "./FirstRunWebSearch";
import { savedMemorySearchChoice } from "./use-first-run-features";
import { McpDraftLeave } from "./McpDraftLeave";
import { SetupStepBadge } from "./GuidedModelSteps";
import { firstRunModelSummary, firstRunModelSummaryParts, firstRunSafetySummary } from "./first-run-summaries";
import { useFirstRunSetup, type FirstRunStep } from "./use-first-run-setup";

const STEPS: readonly { id: FirstRunStep; label: string; detail: string }[] = [
  { id: "model", label: "Choose a model", detail: "Use a cloud provider, try the demo, or run a local model." },
  { id: "search", label: "Set up web search", detail: "Choose search engines and check your Firecrawl connection." },
  { id: "safety", label: "Choose your safety settings", detail: "Review the approval rule before finishing setup." },
  { id: "features", label: "Choose what's on", detail: "Switch new features on or off in one approval." },
  {
    id: "message",
    label: "Send a test message",
    detail: "After setup, a completed Chat response verifies the first answer.",
  },
];

const TITLE = "Get started";
const DESCRIPTION =
  "Connect a model, set up web search, choose an approval rule and what's on, and verify a Chat response.";
const FEATURES_SUMMARY: Record<FirstRunFeaturesChoice, string> = {
  applied: "Your choices are applied.",
  kept: "Current choices kept.",
  skipped: "Skipped. Your current choices stay in force.",
};

/** The guided setup page at Settings › First run. Settings › Get started shows FirstRunStatus instead. */
export function FirstRunArea() {
  const { navigate } = useCockpitRoute();
  const { activeCitadelId, activeWorkspaceId } = useUiPreferences();
  const [tutorial, setTutorial] = useState<boolean>();
  const [retryTour, setRetryTour] = useState(false);
  const [downloadMemoryModel, setDownloadMemoryModel] = useState(false);
  const startTutorial = () => {
    if (!openTutorial({ citadelId: activeCitadelId ?? "personal", workspaceId: activeWorkspaceId ?? "default" }))
      setRetryTour(true);
  };
  const setup = useFirstRunSetup(activeWorkspaceId);
  const { query, state, progress, step, approval, completion } = setup;
  const showTutorialChoice =
    state &&
    !state.completed &&
    (step === "tutorial" || (step === "safety" && progress?.modelReady && tutorial === undefined));
  const { setStep } = setup;
  // The "New in 1.0" card links here with #features, so the page opens on that step.
  useEffect(() => {
    if (window.location.hash === "#features") setStep("features");
  }, [setStep]);
  const leave = useDraftLeave();
  const go = (path: string) => leave.request(() => navigate(path));
  const finish = async () => {
    if (tutorial === undefined || !(await setup.finish())) return;
    if (tutorial) startTutorial();
    else go("/chat");
  };
  return (
    <section aria-label="First-run setup" className={AREA_PAGE}>
      <AreaHeader
        title={TITLE}
        description={DESCRIPTION}
        actions={<HeaderAction icon={X} label="Exit setup" onClick={() => go("/settings/models#onboarding")} />}
      />
      {query.isLoading ? <p className="text-sm text-fg-muted">Checking setup state…</p> : null}
      {query.isError ? (
        <EmptyState
          title="Setup state unavailable"
          description={describeApiError(query.error).summary}
          action={<Button onClick={() => void setup.refresh()}>Try again</Button>}
        />
      ) : null}
      {state && progress ? (
        <>
          <nav aria-label="Setup steps">
            <ol className="grid grid-cols-2 gap-1 lg:grid-cols-5">
              {STEPS.map((item, index) => {
                const done =
                  item.id === "model"
                    ? progress.modelReady
                    : item.id === "search"
                      ? Boolean(setup.searchReview || state.completed)
                      : item.id === "message"
                        ? progress.firstResponseVerified
                        : item.id === "features"
                          ? Boolean(setup.featuresReview || state.completed)
                          : setup.safetyConfirmed;
                const current = step === item.id;
                // A finished step collapses to what was chosen; the open step and later ones say what they need.
                const summary =
                  done && !current
                    ? item.id === "model"
                      ? firstRunModelSummary(state)
                      : item.id === "search"
                        ? setup.searchReview === "reviewed"
                          ? "Saved search settings reviewed."
                          : setup.searchReview === "skipped"
                            ? "Search setup skipped."
                            : "Open to review saved search settings."
                        : item.id === "safety"
                          ? firstRunSafetySummary(state)
                          : item.id === "features"
                            ? setup.featuresReview
                              ? FEATURES_SUMMARY[setup.featuresReview]
                              : "Open to review what's on."
                            : `First response: ${progress.firstResponseLabel}`
                    : item.detail;
                const modelParts = done && !current && item.id === "model" ? firstRunModelSummaryParts(state) : null;
                return (
                  <li key={item.id} className="min-w-0">
                    <button
                      type="button"
                      onClick={() =>
                        leave.request(() =>
                          setup.setStep(
                            !state.completed && progress.modelReady && tutorial === undefined && item.id === "safety"
                              ? "tutorial"
                              : item.id,
                          ),
                        )
                      }
                      aria-current={current ? "step" : undefined}
                      className="flex h-full w-full flex-col items-start justify-start rounded-md px-3 py-2 text-left hover:bg-sunken aria-[current=step]:bg-sunken"
                    >
                      <span className="mb-2 flex items-center justify-between gap-2">
                        <span className="text-xs text-fg-muted">Step {index + 1}</span>
                        <SetupStepBadge phase={done ? "done" : current ? "current" : "not_started"} />
                      </span>
                      <span className="block text-sm font-semibold text-fg">{item.label}</span>
                      {modelParts ? (
                        // One truncated line each, so the row height never depends on where the text would wrap.
                        <span className="mt-1 block w-full min-w-0 text-xs text-fg-muted">
                          <span data-summary-line className="block truncate" title={modelParts.model}>
                            {modelParts.model}
                          </span>
                          {modelParts.provider ? (
                            <>
                              {/* Keeps the spoken label "model · provider" while the lines stack visually. */}
                              <span className="sr-only"> · </span>
                              <span data-summary-line className="block truncate" title={modelParts.provider}>
                                {modelParts.provider}
                              </span>
                            </>
                          ) : null}
                        </span>
                      ) : (
                        <span className="mt-1 block break-words text-xs text-fg-muted">{summary}</span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ol>
          </nav>
          <div className="border-t border-line-subtle pt-5">
            {step === "model" ? (
              <FirstRunModelStep
                state={state}
                workspaceId={activeWorkspaceId}
                onReload={setup.refresh}
                onModelReady={() => setup.setStep("search")}
                canContinue={Boolean(
                  progress.modelReady && !query.isFetching && !setup.checking && !completion.locked && !approval.locked,
                )}
                onContinue={() => void setup.continueModel()}
              />
            ) : null}
            {step === "search" ? (
              <FirstRunWebSearch
                settings={approval.settings}
                scope={activeWorkspaceId ?? "default"}
                onContinue={(choice) =>
                  setup.reviewSearch(choice, !state.completed && tutorial === undefined ? "tutorial" : "safety")
                }
              />
            ) : null}
            {showTutorialChoice ? (
              <section aria-labelledby="first-run-tour-title" className="space-y-3">
                <h2 id="first-run-tour-title" className="text-lg font-semibold text-fg">
                  Take a quick tour?
                </h2>
                <p className="text-sm text-fg-secondary">
                  Try a message, review a sample tool request, and find your task and its output. The practice data
                  clears when you finish or exit.
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="primary"
                    onClick={() => {
                      setTutorial(true);
                      setup.setStep("safety");
                    }}
                  >
                    Take the tutorial
                  </Button>
                  <Button
                    onClick={() => {
                      setTutorial(false);
                      setup.setStep("safety");
                    }}
                  >
                    Skip tutorial
                  </Button>
                </div>
              </section>
            ) : null}
            {step === "safety" && !showTutorialChoice ? (
              <div className="space-y-4">
                <h2 className="text-lg font-semibold text-fg">Choose your safety settings</h2>
                <p className="text-sm text-fg-secondary">
                  Current tool approval rule: {describeToolApprovalMode(state.settings.toolApprovalMode)}.
                </p>
                <p className="text-sm text-fg-secondary">
                  On a shared computer, other local users and apps may be able to read your chats and memory if sign-in
                  is off or local connections skip it. Require sign-in for local connections before adding private data.
                </p>
                <ApprovalModeEditor control={approval} safeOnly />
                {progress.safeApprovalMode ? (
                  <Button disabled={!setup.canKeep} onClick={() => void setup.keepCurrentRule()}>
                    {setup.checking ? "Checking current rule…" : "Keep current rule"}
                  </Button>
                ) : (
                  <p className="text-sm text-status-waiting">
                    Choose and save a rule that keeps approval prompts before finishing guided setup.
                  </p>
                )}
              </div>
            ) : null}
            {step === "features" ? (
              <FirstRunFeatures
                onDone={(choice) => {
                  dismissFirstRunFeaturesCard();
                  setup.reviewFeatures(choice);
                }}
                onMemorySearchRequested={() => setDownloadMemoryModel(true)}
                onOpen={go}
              />
            ) : null}
            {step === "message" ? (
              <div className="space-y-4">
                <h2 className="text-lg font-semibold text-fg">Send a test message</h2>
                <p className="text-sm text-fg-secondary">
                  First response: {progress.firstResponseLabel}.{" "}
                  {progress.firstResponseVerified
                    ? "Your first Chat answer is recorded."
                    : "Ask a short question in Chat; a completed answer verifies your model."}
                </p>
                {!state.completed ? (
                  <Button disabled aria-describedby="first-run-message-prerequisite">
                    Send a test message
                  </Button>
                ) : null}
                {!state.completed ? (
                  <p id="first-run-message-prerequisite" className="text-sm text-fg-secondary">
                    Choose a model, review or skip web search, and confirm the approval rule before opening Chat.
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
          <FirstRunModelDownload
            active={savedMemorySearchChoice(approval.settings.data) === "local"}
            start={downloadMemoryModel}
            onOpen={go}
          />
          <FirstRunChecks
            state={state}
            settings={approval.settings.isError ? undefined : approval.settings.data}
            scope={activeWorkspaceId ?? "default"}
          />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Button
              onClick={() => void setup.refresh()}
              disabled={query.isFetching || completion.attempt?.phase === "pending"}
            >
              Refresh checks
            </Button>
            {state.completed ? (
              <Button variant="primary" onClick={() => go("/chat")}>
                {progress.firstResponseVerified ? "Open Chat" : "Open Chat to send a test message"}
              </Button>
            ) : null}
            {!state.completed ? (
              <Button
                variant="primary"
                aria-describedby="first-run-finish-prerequisite"
                disabled={!setup.canFinish || tutorial === undefined}
                onClick={() => void finish()}
              >
                {completion.attempt?.phase === "pending"
                  ? "Confirming setup…"
                  : tutorial
                    ? "Finish setup and start tutorial"
                    : "Finish setup and open Chat"}
              </Button>
            ) : null}
          </div>
          {!state.completed ? (
            <p id="first-run-finish-prerequisite" className="text-sm text-fg-secondary">
              {setup.finishPrerequisite}
            </p>
          ) : null}
          {retryTour || setup.notice || completion.notice ? (
            <p role="status" className={retryTour ? "text-sm text-status-waiting" : "text-sm text-fg-secondary"}>
              {retryTour ? "The tutorial could not start." : (completion.notice ?? setup.notice)}
            </p>
          ) : null}
          {retryTour ? <Button onClick={startTutorial}>Try again</Button> : null}
          {completion.attempt?.phase === "unknown" ? (
            <p role="alert" className="text-sm text-status-waiting">
              {completion.attempt.message}
            </p>
          ) : null}
          {!state.completed ? (
            <p className="text-xs text-fg-muted">
              Finish saves that setup is done after checking your model and approval choices again; it does not run a
              model. Your first completed Chat answer confirms the model separately.
            </p>
          ) : null}
        </>
      ) : null}
      <FirstRunAdvanced workspaceId={activeWorkspaceId ?? "default"} />
      <McpDraftLeave {...leave.dialogProps} />
    </section>
  );
}
