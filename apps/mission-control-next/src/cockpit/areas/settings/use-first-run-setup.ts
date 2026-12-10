import { useLayoutEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { fetchOnboardingState } from "@goatcitadel/mission-control-shared/api/client";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { useOnboardingCompletion } from "../../../features/native-routes/settings/use-onboarding-completion";
import {
  onboardingCompletionBinding,
  onboardingSafeMode,
} from "../../../features/native-routes/settings/onboarding-completion-state";
import { useApprovalModeControl } from "./use-approval-mode-control";
import { projectFirstRunState } from "./first-run-state";
import type { FirstRunFeaturesChoice } from "./FirstRunFeatures";

export type FirstRunStep = "model" | "search" | "tutorial" | "safety" | "features" | "message";
type SearchReviewChoice = "reviewed" | "skipped";

function webSearchBinding(settings: RuntimeSettingsResponse | undefined) {
  const web = settings?.web;
  if (!web) return undefined;
  const firecrawl = web.firecrawl;
  return JSON.stringify([
    firecrawl?.enabled,
    firecrawl?.baseUrl,
    firecrawl?.baseUrlAllowlisted,
    firecrawl?.defaultReadBackend,
    firecrawl?.fallbackToNative,
    firecrawl?.timeoutMs,
    web.search?.engineOrder,
    settings.switchedOffToolGroups?.includes("web_search") ?? false,
  ]);
}

export function useFirstRunSetup(workspaceId: string | undefined) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ["system", "onboarding"],
    queryFn: fetchOnboardingState,
    refetchOnWindowFocus: true,
  });
  const state = query.isError ? undefined : query.data;
  const progress = state ? projectFirstRunState(state) : null;
  // Until the operator picks a step, a recorded setup opens on the test message instead of the model chooser.
  const [chosenStep, setStep] = useState<FirstRunStep | null>(null);
  const step: FirstRunStep = chosenStep ?? (state?.completed ? "message" : "model");
  const [reviewedSearch, setReviewedSearch] = useState<{
    scope: string;
    choice: SearchReviewChoice;
    binding?: string;
  } | null>(null);
  const [confirmed, setConfirmed] = useState<{ scope: string; binding: string } | null>(null);
  const [reviewedFeatures, setReviewedFeatures] = useState<{ scope: string; choice: FirstRunFeaturesChoice } | null>(
    null,
  );
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const installation = getGatewayApiBaseUrl(),
    scope = JSON.stringify([installation, workspaceId ?? "default"]);
  const approval = useApprovalModeControl({ scope: `${scope}:${step}`, safeOnly: true });
  const searchBinding = webSearchBinding(approval.settings.isError ? undefined : approval.settings.data);
  const searchReview =
    reviewedSearch?.scope === scope &&
    (reviewedSearch.choice === "skipped" || (searchBinding && reviewedSearch.binding === searchBinding))
      ? reviewedSearch.choice
      : undefined;
  const featuresReview = reviewedFeatures?.scope === scope ? reviewedFeatures.choice : undefined;
  const binding = onboardingCompletionBinding(state);
  const editorIdentity = JSON.stringify([
    scope,
    step,
    binding,
    approval.draft.value,
    approval.draft.baseRevision,
    approval.locked,
    searchReview,
  ]);
  const modelIdentity = JSON.stringify([scope, step]);
  const live = useRef({
    identity: editorIdentity,
    generation: 0,
    modelIdentity,
    modelGeneration: 0,
    mounted: true,
  });
  if (live.current.identity !== editorIdentity) {
    live.current.identity = editorIdentity;
    live.current.generation += 1;
  }
  if (live.current.modelIdentity !== modelIdentity) {
    live.current.modelIdentity = modelIdentity;
    live.current.modelGeneration += 1;
  }
  useLayoutEffect(() => {
    const owner = live.current;
    owner.mounted = true;
    return () => {
      owner.mounted = false;
      owner.generation += 1;
      owner.modelGeneration += 1;
    };
  }, []);
  const completion = useOnboardingCompletion({
    state,
    scope: editorIdentity,
    requireModel: true,
    requireSafeMode: true,
  });
  const safetyConfirmed = Boolean(
    state &&
    onboardingSafeMode(state) &&
    (state.completed || (confirmed?.scope === scope && confirmed.binding === binding)),
  );
  const approvalReady =
    approval.ready &&
    !approval.settings.isFetching &&
    !approval.locked &&
    !approval.draft.isDirty &&
    !approval.draft.hasRemoteChanges &&
    approval.current === state?.settings.toolApprovalMode &&
    approval.settings.data?.revision === state?.settings.revision;
  const canKeep = Boolean(
    state &&
    binding &&
    progress?.safeApprovalMode &&
    approvalReady &&
    !checking &&
    !completion.locked &&
    !query.isFetching,
  );
  const canFinish = Boolean(
    state &&
    !state.completed &&
    progress?.modelReady &&
    searchReview &&
    safetyConfirmed &&
    featuresReview &&
    approvalReady &&
    completion.ready &&
    !completion.locked &&
    !query.isFetching &&
    !checking,
  );
  const finishPrerequisite = state?.completed
    ? "Setup is already recorded. Open Chat to send a message."
    : completion.attempt?.phase === "unknown"
      ? "Setup completion is uncertain. Refresh checks to inspect the recorded marker."
      : completion.locked
        ? "Wait for GoatCitadel to confirm setup is complete."
        : query.isFetching || checking
          ? "Wait for the current setup checks to finish." // refetch-guard: allow Prerequisite text changes during checks; the current setup record remains visible.
          : !progress?.modelReady
            ? "Connect a provider and confirm a ready default model before finishing."
            : approval.uncertain
              ? "Your last approval-rule save isn't confirmed yet. Press Refresh checks to check it."
              : approval.locked
                ? "Resolve the pending or uncertain approval-rule save before finishing."
                : !searchReview
                  ? "Review web search settings or choose Skip web search setup before finishing."
                  : approval.draft.isDirty || approval.draft.hasRemoteChanges
                    ? "Save or reconcile the approval-rule draft, then refresh checks and review the current rule."
                    : !approvalReady
                      ? "Refresh checks to confirm the current approval rule and saved settings."
                      : !progress.safeApprovalMode
                        ? "Choose and save an approval rule that keeps prompts, then refresh checks and review the current rule."
                        : !safetyConfirmed
                          ? "Review the current approval rule under Safety and choose Keep current rule before finishing."
                          : !featuresReview
                            ? "Apply or skip Choose what's on before finishing."
                            : !completion.ready
                              ? "Refresh checks and review the current model and approval rule before finishing."
                              : "Ready to finish setup and open Chat. A completed Chat answer verifies the model separately.";

  async function keepCurrentRule() {
    if (!canKeep || !binding || approval.change.isPending()) return;
    const generation = live.current.generation;
    const current = () =>
      live.current.mounted &&
      live.current.generation === generation &&
      live.current.identity === editorIdentity &&
      getGatewayApiBaseUrl() === installation;
    setChecking(true);
    setNotice(null);
    try {
      const fresh = await fetchOnboardingState();
      if (!current() || approval.change.isPending()) return;
      const freshBinding = onboardingCompletionBinding(fresh);
      client.setQueryData(["system", "onboarding"], fresh);
      if (freshBinding !== binding || !onboardingSafeMode(fresh)) {
        setConfirmed(null);
        setNotice("Setup changed. Review the current model and approval rule again.");
        return;
      }
      setConfirmed({ scope, binding });
      if (!featuresReview) {
        setStep("features");
        setNotice("Current approval rule reviewed. Choose what's on, then finish setup.");
        return;
      }
      setNotice("Current approval rule reviewed. Finish setup, then send your first test message in Chat.");
    } catch (error) {
      if (current()) setNotice(describeApiError(error).summary);
    } finally {
      if (live.current.mounted) setChecking(false);
    }
  }
  async function continueModel() {
    if (!progress?.modelReady || query.isFetching || checking || completion.locked || approval.locked) return;
    // The model check must survive a same-scope safety editor refresh. It still
    // belongs to the page step and installation that requested it.
    const generation = live.current.modelGeneration;
    const current = () =>
      live.current.mounted && live.current.modelGeneration === generation && getGatewayApiBaseUrl() === installation;
    setChecking(true);
    setNotice(null);
    try {
      const fresh = await fetchOnboardingState();
      if (!current()) return;
      const known = client.getQueryData<NonNullable<typeof state>>(["system", "onboarding"]);
      if (known && fresh.settings.revision < known.settings.revision) {
        setNotice("Setup changed during the model check. Continue to check the saved model again.");
        return;
      }
      client.setQueryData(["system", "onboarding"], fresh);
      if (projectFirstRunState(fresh).modelReady) setStep("search");
      else setNotice("Model readiness changed. Connect and confirm the current default before continuing.");
    } catch (error) {
      if (current()) setNotice(describeApiError(error).summary);
    } finally {
      if (live.current.mounted) setChecking(false);
    }
  }
  function reviewSearch(choice: SearchReviewChoice, next: "tutorial" | "safety") {
    setReviewedSearch({ scope, choice, binding: searchBinding });
    setStep(next);
    // A governed search settings save may have advanced the owner revision.
    if (approval.settings.data?.revision !== state?.settings.revision) void refresh();
  }
  function reviewFeatures(choice: FirstRunFeaturesChoice) {
    setReviewedFeatures({ scope, choice });
    if (choice === "applied" && state && !state.completed) {
      // Applying saved a new settings version, so the approval rule is reviewed again against it.
      setConfirmed(null);
      setStep("safety");
      setNotice("Your feature choices are applied. Choose Keep current rule again to finish setup.");
      void refresh();
      return;
    }
    setStep("message");
    if (choice === "applied") void refresh();
  }
  async function finish() {
    if (!canFinish || approval.change.isPending()) return false;
    const result = await completion.complete();
    if (!result) return false;
    client.setQueryData(["system", "onboarding"], result);
    return true;
  }
  async function refresh() {
    live.current.generation += 1;
    live.current.modelGeneration += 1;
    await Promise.all([
      query.refetch(),
      approval.settings.refetch(),
      approval.uncertain ? approval.reconcile() : undefined,
      approval.recheckWaiting(),
    ]);
  }
  return {
    query,
    state,
    progress,
    step,
    setStep,
    searchReview,
    reviewSearch,
    featuresReview,
    reviewFeatures,
    approval,
    completion,
    safetyConfirmed,
    canKeep,
    canFinish,
    finishPrerequisite,
    checking,
    notice,
    keepCurrentRule,
    continueModel,
    finish,
    refresh,
  };
}
