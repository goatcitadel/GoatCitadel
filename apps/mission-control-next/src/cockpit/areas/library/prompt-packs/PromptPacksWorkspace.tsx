import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { parseBenchmarkTestCodes } from "@goatcitadel/mission-control-shared/pages/prompt-lab/prompt-lab-helpers";
import type { AppRoute } from "../../../../app/route-model";
import { useDraftLeave } from "../../../../features/native-routes/library/DraftLeaveDialog";
import { sessionDraftSectionKey } from "../../../../features/native-routes/library/session-drafts";
import { getDirtySectionKeys, withDraftLeaveDecision } from "../../../../features/native-routes/library/use-form-dirty";
import { DEFAULT_BENCHMARK_TEST_CODES } from "../../../../features/prompt-packs/PromptPacksWorkbenchPage.helpers";
import { usePromptPacksWorkbenchState } from "../../../../features/prompt-packs/usePromptPacksWorkbenchState";
import { useCockpitRoute } from "../../../app/use-cockpit-route";
import { AreaHeader, AreaParentProvider, type AreaTab } from "../../../ui/AreaHeader";
import { AREA_PAGE } from "../../../ui/area-layout";
import { Button } from "../../../ui/Button";
import { Callout } from "../../../ui/Callout";
import { EmptyState } from "../../../ui/EmptyState";
import { UnsavedChangesDialog } from "../../../ui/UnsavedChangesDialog";
import { PluginRefusalLink } from "../../capabilities/plugins/FromPluginLink";
import { LIBRARY_SECTION_LABELS } from "../library-sections";
import { ImportAction, PackActions, PromptActions } from "./PromptPackActions";
import { PromptPackComparison } from "./PromptPackComparison";
import { PromptPackDetail } from "./PromptPackDetail";
import { JUDGMENT_DRAFT } from "./PromptPackJudgeForm";
import { PromptPackLink } from "./PromptPackLink";
import { PromptPackPrompt, usePromptTab } from "./PromptPackPrompt";
import { PromptPackImport, PromptPacksList } from "./PromptPacksList";
import { promptPackHref, type PromptPackPlace } from "./prompt-pack-address";
import { plainMessage } from "./prompt-pack-words";
import type { PromptPacksState } from "./prompt-pack-state";

const TITLE = LIBRARY_SECTION_LABELS["prompt-packs"];

export interface PromptPacksWorkspaceProps {
  workspaceId: string;
  navigate: (route: AppRoute) => void;
  packId?: string;
  testId?: string;
  /** One of the pack's comparisons you judge. */
  comparisonId?: string;
  /** One exact saved run. It alone is shown, never the latest in its place. */
  runId?: string;
  sessionId?: string;
  scoring: boolean;
  /** Opened from a link on this page, so the keyboard position moves here with it. */
  moved?: boolean;
}

/** The address says what is open; one state serves every place, so a run stays in sight between them. */
export function PromptPacksWorkspace({
  workspaceId,
  navigate,
  packId,
  testId,
  comparisonId,
  runId,
  sessionId,
  scoring,
  moved = false,
}: PromptPacksWorkspaceProps) {
  const route = useCockpitRoute();
  const leave = useDraftLeave();
  const [firstPackId] = useState(packId);
  const [importing, setImporting] = useState(false);
  const importButton = useRef<HTMLButtonElement>(null);
  const onPrompt = Boolean(testId || runId);
  const comparing = packId && !onPrompt ? comparisonId : undefined;
  const state = usePromptPacksWorkbenchState({
    variant: "library",
    navigate,
    initialPackId: firstPackId,
    initialRunId: runId,
    initialSessionId: sessionId,
    workspaceId,
    reviewOpen: onPrompt,
  });
  const keepMessage = useFollowAddress(state, { packId, testId, runId, comparisonId: comparing });
  const page = useMovedFocus(moved, packId, comparing ?? testId);
  // Kept only for the way back to the pack.
  const [cameFrom, setCameFrom] = useState(comparing);
  if ((comparing && comparing !== cameFrom) || (cameFrom && (!packId || onPrompt))) setCameFrom(comparing);

  const pack = state.packs.find((item) => item.packId === packId);
  const loaded = Boolean(pack) && state.selectedPackId === packId && state.report?.packId === packId;
  useUsualPrompts(state, loaded ? packId : undefined);
  const test = runId || state.selectedTestId === testId ? state.selectedTest : null;

  // Only the open review or choice is asked about. Text kept elsewhere on this page stays kept, and is asked about on
  // leaving it.
  const go = (place: PromptPackPlace) =>
    leave.request(
      () => withDraftLeaveDecision(getDirtySectionKeys(), () => route.navigate(promptPackHref(place, route.search))),
      onPrompt
        ? [state.reviewDraftKey]
        : getDirtySectionKeys().filter((key) => sessionDraftSectionKey(key).startsWith(JUDGMENT_DRAFT)),
    );
  const inPack = onPrompt || comparing;
  const parentPlace: PromptPackPlace = inPack ? { packId } : {};
  const parent: AreaTab | undefined = packId
    ? {
        id: "up",
        label: inPack ? (pack?.name ?? "the pack") : "all packs",
        href: promptPackHref(parentPlace, route.search),
      }
    : undefined;

  return (
    <AreaParentProvider parent={parent} navigate={() => go(parentPlace)}>
      <div ref={page} tabIndex={-1} className={`${AREA_PAGE} outline-none`}>
        {packId && onPrompt && loaded && test ? (
          <OpenPrompt key={`${test.testId}:${runId ?? ""}`} state={state} runId={runId} scoring={scoring} go={go} />
        ) : packId && comparing && loaded ? (
          <PromptPackComparison
            key={comparing}
            state={state}
            workspaceId={workspaceId}
            packId={packId}
            comparisonId={comparing}
            go={go}
            page={page}
            messages={<Messages state={state} />}
          />
        ) : (
          <>
            <AreaHeader
              title={packId ? (pack?.name ?? TITLE) : TITLE}
              description={packId ? undefined : "See how well a model answers a set of prompts you choose."}
              actions={
                !packId ? (
                  <ImportAction
                    buttonRef={importButton}
                    open={importing}
                    onToggle={() => setImporting((open) => !open)}
                  />
                ) : loaded && !inPack ? (
                  <PackActions state={state} packId={packId} />
                ) : null
              }
            />
            <Messages state={state} />
            {!packId && importing ? (
              <PromptPackImport
                state={state}
                onClose={() => {
                  setImporting(false);
                  importButton.current?.focus();
                }}
                onImported={(imported) => {
                  setImporting(false);
                  keepMessage.current = imported;
                  go({ packId: imported });
                }}
              />
            ) : null}
            {state.initialLoading ? (
              <Loading />
            ) : !packId ? (
              <PromptPacksList state={state} go={go} />
            ) : !pack && (state.packs.length > 0 || !plainMessage(state.error)) ? (
              <EmptyState
                title="This prompt pack is not here"
                description="It may have been removed, or it may belong to another workspace."
                action={
                  <PromptPackLink place={{}} go={go}>
                    See all packs
                  </PromptPackLink>
                }
              />
            ) : runId && !loaded && state.error ? (
              <PromptPackLink place={{ packId }} go={go}>
                See this pack
              </PromptPackLink>
            ) : !loaded ? (
              state.error ? (
                <Button className="self-start" onClick={() => void state.load({ background: true })}>
                  Try again
                </Button>
              ) : (
                <Loading />
              )
            ) : !onPrompt ? (
              <PromptPackDetail state={state} workspaceId={workspaceId} packId={packId} go={go} cameFrom={cameFrom} />
            ) : state.tests.some((item) => item.testId === testId) ? (
              <Loading />
            ) : (
              <EmptyState
                title="This prompt is not in this pack"
                description="The pack may have changed since the link was made."
                action={
                  <PromptPackLink place={{ packId }} go={go}>
                    See this pack
                  </PromptPackLink>
                }
              />
            )}
          </>
        )}
      </div>
      <UnsavedChangesDialog {...leave.dialogProps} />
    </AreaParentProvider>
  );
}

function OpenPrompt({
  state,
  runId,
  scoring,
  go,
}: {
  state: PromptPacksState;
  runId?: string;
  scoring: boolean;
  go: (place: PromptPackPlace) => void;
}) {
  const test = state.selectedTest!;
  const [tab, setTab] = usePromptTab(scoring, Boolean(state.selectedRun));
  const latest = { packId: test.packId, testId: test.testId };
  const latestRun = state.latestRunByTest.get(test.testId);
  const run = () => {
    if (state.selectedMissingPlaceholders.length) {
      flushSync(() => setTab("prompt"));
      const fields = [
        ...document.querySelectorAll<HTMLInputElement>("[data-prompt-pack-fill-in] :is(input, textarea, select)"),
      ];
      (fields.find((field) => !field.value) ?? fields[0])?.focus();
      return;
    }
    if (tab === "prompt") setTab("output");
    void state.runOne(test, "single");
  };
  return (
    <>
      <AreaHeader title={test.title} actions={<PromptActions state={state} onRun={runId ? undefined : run} />} />
      {runId ? (
        <Callout announce={false}>
          {latestRun && latestRun.runId !== runId ? "This is an earlier run." : "This is one saved run."}{" "}
          <PromptPackLink place={latest} go={go}>
            See the prompt to run it again
          </PromptPackLink>
        </Callout>
      ) : null}
      <Messages state={state} />
      <PromptPackPrompt state={state} tab={tab} onTab={setTab} />
    </>
  );
}

function Loading() {
  return (
    <p aria-busy="true" className="text-sm text-fg-muted">
      Loading prompt packs…
    </p>
  );
}

function Messages({ state }: { state: PromptPacksState }) {
  const error = plainMessage(state.error);
  const success = plainMessage(state.success);
  return (
    <>
      {error ? (
        <Callout tone="error">
          {error}
          <PluginRefusalLink pluginId={state.errorPluginId} />
        </Callout>
      ) : null}
      {success ? <Callout>{success}</Callout> : null}
      {state.isFallbackRefreshing ? (
        <Callout announce={false} tone="warning">
          Live updates are off. This page checks for changes every few seconds.
        </Callout>
      ) : null}
    </>
  );
}

/** Opens in the state what the address names, however the operator got there (a link, Back or Forward). */
function useFollowAddress(
  state: PromptPacksState,
  { packId, testId, runId, comparisonId }: PromptPackPlace & { runId?: string },
) {
  const { clearMessages } = state;
  const place = `${packId}:${testId}:${comparisonId}`;
  const shown = useRef(place);
  /** A pack just imported: what the import said is shown on its page. */
  const keepMessage = useRef<string>(undefined);
  useEffect(() => {
    // What an action said belongs to the page it was said on.
    if (shown.current === place) return;
    shown.current = place;
    const keep = Boolean(packId) && keepMessage.current === packId;
    keepMessage.current = undefined;
    if (!keep) clearMessages();
  }, [clearMessages, packId, place]);
  useEffect(() => {
    if (state.initialLoading || !packId || state.selectedPackId === packId) return;
    if (!state.packs.some((item) => item.packId === packId)) return;
    state.setTestResultFilter("all");
    state.setConfirmResetArmed(false);
    state.selectPack(packId);
  });
  useEffect(() => {
    if (runId || !testId || state.selectedPackId !== packId || state.selectedTestId === testId) return;
    if (state.tests.some((item) => item.testId === testId)) state.selectTest(testId);
  });
  return keepMessage;
}

/** A comparison starts from the usual prompts this pack has, or from all of them. Codes typed since are left alone. */
function useUsualPrompts({ tests, setBenchmarkTestCodes }: PromptPacksState, loadedPackId?: string) {
  const filled = useRef<string>(undefined);
  useEffect(() => {
    if (!loadedPackId || filled.current === loadedPackId) return;
    filled.current = loadedPackId;
    const codes = tests.map((test) => test.code);
    const usual = parseBenchmarkTestCodes(DEFAULT_BENCHMARK_TEST_CODES).filter((code) => codes.includes(code));
    setBenchmarkTestCodes((usual.length ? usual : codes).join(", "));
  }, [loadedPackId, setBenchmarkTestCodes, tests]);
}

/** After a move inside the page, focus goes to the row the operator came from, or to the top of what opened. */
function useMovedFocus(moved: boolean, packId?: string, recordId?: string) {
  const page = useRef<HTMLDivElement>(null);
  const opened = useRef(moved);
  useEffect(() => {
    if (opened.current) page.current?.focus({ preventScroll: true });
  }, []);
  const last = useRef({ packId, recordId });
  useEffect(() => {
    const from = last.current;
    if (from.packId === packId && from.recordId === recordId) return;
    last.current = { packId, recordId };
    const place = from.recordId ?? from.packId;
    const row = place
      ? page.current?.querySelector<HTMLElement>(`[data-prompt-pack-place="${CSS.escape(place)}"]`)
      : null;
    (row ?? page.current)?.scrollIntoView?.({ block: row ? "center" : "start" });
    (row ?? page.current)?.focus({ preventScroll: true });
  }, [packId, recordId]);
  return page;
}
