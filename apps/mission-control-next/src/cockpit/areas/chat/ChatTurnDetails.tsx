import { lazy, Suspense, useEffect, useState } from "react";
import { isChatTurnTerminalStatus, type ChatThreadTurnRecord, type ChatToolRunRecord } from "@goatcitadel/contracts";
import { hasChatToolFailureSignal } from "@goatcitadel/mission-control-shared/components/chat/chat-tool-failure";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
const ChatOpenCodeEvidence = lazy(async () => ({
  default: (await import("./ChatOpenCodeEvidence")).ChatOpenCodeEvidence,
}));
import { ChatTurnActions } from "./ChatTurnActions";
import { DeferredChatLeaf } from "./DeferredChatLeaves";
import { useAutoOpenDisclosure } from "./use-auto-open-disclosure";
import { isTurnWorkingStatus, summarizeTurnToolRuns } from "./chat-tool-run-summary";
import { presentToolRunStatus } from "./chat-vocabulary";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { useCoarsePointer } from "../../lib/use-coarse-pointer";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";

/** How long a copy confirmation stays before the button returns to its label. */
const COPIED_MS = 2000;
/** Tall enough to press in a narrow window; touch screens get the same height from the shared rule. */
const DISCLOSURE = "cursor-pointer text-accent max-sm:min-h-11 max-sm:content-center";
const ChatToolActivityBody = lazy(async () => ({
  default: (await import("./ChatToolActivityBody")).ChatToolActivityBody,
}));
const ChatFirecrawlFallbackNotice = lazy(async () => ({
  default: (await import("./ChatFirecrawlFallbackNotice")).ChatFirecrawlFallbackNotice,
}));
const ChatTurnSources = lazy(async () => ({ default: (await import("./ChatTurnSources")).ChatTurnSources }));

type TurnActions = Pick<
  MissionThreadedActiveSessionSurfaceProps,
  | "onRetryTurn"
  | "onStartNewThreadFromTurn"
  | "onSwitchBranch"
  | "onEditTurn"
  | "onOpenRunDetails"
  | "onCreateGeneratedArtifact"
  | "onOpenGeneratedArtifact"
> & { onSaveAsSkill?: () => void };

const isCodeModeRequest = (tool: ChatToolRunRecord): boolean => tool.toolName === "code_mode.request";

function activityLabel(tool: ChatToolRunRecord): string {
  return presentToolRunStatus(tool).label;
}

const WEB_PAGE_READ_TOOL_NAMES = new Set(["browser.navigate", "browser.extract", "http.get"]);
// The Gateway's floor for useful page text.
const MIN_USABLE_PAGE_TEXT_CHARS = 40;

/**
 * True when operator policy stopped the tool: a switched-off group named in its error, or, when the runner's
 * policy re-check wrote its own error, a group switch-off or deny in the re-check's reason codes (the codes the
 * Gateway's switch-off and policy-block checks read).
 */
const isOperatorPolicyBlock = (tool: ChatToolRunRecord): boolean => {
  if (/tool group switched off/i.test(tool.error ?? "")) return true;
  const revalidation = tool.result?.policyRevalidation;
  const codes =
    revalidation && typeof revalidation === "object"
      ? (revalidation as { reasonCodes?: unknown }).reasonCodes
      : undefined;
  return Array.isArray(codes) && (codes.includes("tool_group_off") || codes.includes("policy_deny"));
};

/** The page text a read brought back; one that returned only a URL read nothing. */
const readPageTextLength = (run: ChatToolRunRecord): number =>
  Math.max(
    0,
    ...["textSnippet", "bodySnippet", "contentText", "text"].map((key) => {
      const value = run.result?.[key];
      return typeof value === "string" ? value.trim().length : 0;
    }),
  );

/**
 * A search or page read that failed, or was skipped, in a turn that still read another page's text. A failed
 * web action (a post or a click) is not recovered by reading a page, and an operator policy block is the
 * operator's to lift, so both still open the list.
 */
const isRecoveredWebRead = (tool: ChatToolRunRecord, toolRuns: readonly ChatToolRunRecord[]): boolean =>
  (tool.toolName === "browser.search" || WEB_PAGE_READ_TOOL_NAMES.has(tool.toolName)) &&
  (tool.status === "failed" || tool.status === "blocked") &&
  !isOperatorPolicyBlock(tool) &&
  toolRuns.some(
    (run) =>
      run !== tool &&
      run.status === "executed" &&
      WEB_PAGE_READ_TOOL_NAMES.has(run.toolName) &&
      readPageTextLength(run) >= MIN_USABLE_PAGE_TEXT_CHARS,
  );

export function ChatTurnDetails({
  turn,
  inlineApprovalId,
  answerContent = turn.assistantMessage?.content,
  streaming,
  readOnly,
  resendBlocked = false,
  actions,
  latest = true,
}: {
  turn: ChatThreadTurnRecord;
  inlineApprovalId?: string;
  answerContent?: string;
  streaming: boolean;
  readOnly: boolean;
  /** Not retried or edited from here: it arrived through a channel, or the turn is in a channel conversation. */
  resendBlocked?: boolean;
  actions: TurnActions;
  /** Older turns keep their actions in the page but show them on hover or keyboard focus only. */
  latest?: boolean;
}) {
  const coarsePointer = useCoarsePointer();
  const { showTechnicalDetails } = useUiPreferences();
  const [sourcesOpened, setSourcesOpened] = useState(false);
  const [copy, setCopy] = useState<{ status: string; copied: boolean }>({ status: "", copied: false });
  // CH-31: success is temporary; the confirmation clears after a moment. Failures stay until the next try.
  useEffect(() => {
    if (!copy.copied) return;
    const timer = setTimeout(() => setCopy({ status: "", copied: false }), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copy]);
  const copyAnswer = async () => {
    // Copy the answer as Chat shows it: spoken-reply tags and hidden spoken words are not part of it.
    if (!answerContent || !navigator.clipboard?.writeText) {
      setCopy({ status: "Copy is unavailable in this host.", copied: false });
      return;
    }
    try {
      // The tag reader loads on the first copy, not at Chat startup.
      const { hideVoiceReplyTags } = await import("@goatcitadel/contracts/voice-reply-tags");
      const shownAnswer = hideVoiceReplyTags(answerContent, { streaming });
      await navigator.clipboard.writeText(shownAnswer);
      setCopy({ status: streaming ? "Partial answer copied." : "Answer copied.", copied: true });
    } catch {
      setCopy({ status: "Copy failed. Select the answer text to copy it.", copied: false });
    }
  };
  // A turn is live until its status is final. `streaming` alone is not enough: after an approval the Gateway resumes
  // the turn without a browser stream, and the turn is still working.
  const turnLive = streaming || !isChatTurnTerminalStatus(turn.trace.status);
  // Narrower than live: a turn waiting on the operator is not about to record an approved call's receipt.
  const turnWorking = streaming || isTurnWorkingStatus(turn.trace.status);
  // CH-39: opens while the turn is live or when a tool needs attention, and stays open once the operator opened it.
  // A list that only opened for a live turn folds shut when the turn settles cleanly. A Code Mode request is the
  // Code Mode card's: the card asks for it and states its outcome, so neither the request nor a turn parked on it
  // opens the list. Nor does the turn that continues after Deny or Run it, when its one tool is that request: the
  // card reports only the latest request, so with more than one an earlier outcome would be hidden. The rows stay
  // here for an operator who opens it.
  const parkedOnCodeModeCard =
    !streaming &&
    turn.trace.status === "waiting_for_approval" &&
    turn.toolRuns.some(
      (tool) => isCodeModeRequest(tool) && (tool.status === "approval_required" || tool.status === "started"),
    );
  const onlyCodeModeCard = !streaming && turn.toolRuns.length === 1 && turn.toolRuns.every(isCodeModeRequest);
  // The inline approval owns the decision for a parked tool. Keep its duplicate
  // execution detail folded while still opening the disclosure for other failures.
  const parkedOnApproval = latest && !streaming && turn.trace.status === "waiting_for_approval";
  const hasInlineApproval = (tool: ChatToolRunRecord) =>
    parkedOnApproval &&
    tool.status === "approval_required" &&
    Boolean(tool.approvalId) &&
    (inlineApprovalId === undefined || tool.approvalId === inlineApprovalId);
  // A completed turn that read other pages already worked around a page it could not open and says so in its
  // answer, so those rows stay folded below it instead of pushing the answer away from the composer.
  const turnCompleted = !turnLive && turn.trace.status === "completed";
  const routineTools =
    turnCompleted && turn.toolRuns.every((tool) => tool.status === "executed" && !hasChatToolFailureSignal(tool));
  const toolDisclosure = useAutoOpenDisclosure(
    (turnLive && !parkedOnCodeModeCard && !onlyCodeModeCard && !turn.toolRuns.some(hasInlineApproval)) ||
      turn.toolRuns.some(
        (tool) =>
          !isCodeModeRequest(tool) &&
          !hasInlineApproval(tool) &&
          (tool.status !== "executed" || hasChatToolFailureSignal(tool)) &&
          !(turnCompleted && isRecoveredWebRead(tool, turn.toolRuns)),
      ),
    { closeWhenSettled: true },
  );
  const [toolBodyMounted, setToolBodyMounted] = useState(toolDisclosure.open);
  if (toolDisclosure.open && !toolBodyMounted) setToolBodyMounted(true);
  const counts = new Map<string, number>();
  for (const tool of turn.toolRuns) {
    const label = activityLabel(tool);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const activitySummary = [...counts].map(([label, count]) => `${count} ${label.toLowerCase()}`).join(" · ");
  const hasSearchReceipts = turn.toolRuns.some(
    (run) => run.toolName === "browser.search" || run.toolName === "chat.tool_batch",
  );
  return (
    <div className="space-y-2 text-xs text-fg-muted">
      {hasSearchReceipts ? (
        <DeferredChatLeaf label="Web search status" identity={turn.turnId} loadingVisible={false}>
          <ChatFirecrawlFallbackNotice runs={turn.toolRuns} />
        </DeferredChatLeaf>
      ) : null}
      {turn.citations.length ? (
        <details onToggle={(event) => event.currentTarget.open && setSourcesOpened(true)}>
          <summary className={DISCLOSURE}>{plural(turn.citations.length, "source")}</summary>
          {sourcesOpened ? (
            <DeferredChatLeaf label="Sources" identity={turn.turnId}>
              <ChatTurnSources sources={turn.citations} />
            </DeferredChatLeaf>
          ) : null}
        </details>
      ) : null}
      {turn.toolRuns.length ? (
        <details {...toolDisclosure} aria-label="Tool activity for this turn">
          <summary className={DISCLOSURE}>
            {summarizeTurnToolRuns(turn.toolRuns, turnLive, turnWorking)}
            {!routineTools ? (
              <span className="text-fg-muted">
                {" · "}
                {plural(turn.toolRuns.length, "tool call")} · {activitySummary}
              </span>
            ) : null}
          </summary>
          {toolBodyMounted || toolDisclosure.open ? (
            <DeferredChatLeaf label="Tool activity" identity={turn.turnId}>
              <ChatToolActivityBody turn={turn} showTechnicalDetails={showTechnicalDetails} live={turnWorking} />
            </DeferredChatLeaf>
          ) : null}
          <button
            type="button"
            onClick={() => actions.onOpenRunDetails(turn.turnId)}
            className="mt-2 text-accent hover:underline max-sm:min-h-11"
          >
            Inspect tool activity
          </button>
        </details>
      ) : null}
      {turn.toolRuns.some((run) => run.result?.externalAgent !== undefined) ? (
        <Suspense fallback={<p aria-busy="true">Loading tool report…</p>}>
          <ChatOpenCodeEvidence
            toolRuns={turn.toolRuns}
            onOpenRunDetails={() => actions.onOpenRunDetails(turn.turnId)}
          />
        </Suspense>
      ) : null}
      {turn.generatedArtifacts?.length ? (
        <section aria-label="Saved artifacts" className="border-t border-line-subtle pt-2">
          <h3 className="font-semibold text-fg">Saved artifacts</h3>
          <ul className="mt-1 space-y-1">
            {turn.generatedArtifacts.map((artifact) => (
              <li key={artifact.artifactId}>
                <button
                  type="button"
                  onClick={() => actions.onOpenGeneratedArtifact(turn.turnId, artifact.artifactId)}
                  className="text-left font-medium text-accent hover:underline"
                >
                  {artifact.title}
                </button>
                <span className="ml-2 text-fg-muted">Version {artifact.version}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <div
        className={
          latest || coarsePointer
            ? undefined
            : "opacity-0 transition-opacity group-hover/turn:opacity-100 group-focus-within/turn:opacity-100"
        }
      >
        <ChatTurnActions
          turn={turn}
          actions={actions}
          streaming={streaming}
          readOnly={readOnly}
          resendBlocked={resendBlocked}
          hasAnswer={Boolean(answerContent)}
          copied={copy.copied}
          onCopy={() => void copyAnswer()}
        />
      </div>
      {copy.status ? <p role="status">{copy.status}</p> : null}
    </div>
  );
}
