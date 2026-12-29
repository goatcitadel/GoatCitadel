import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery, skipToken } from "@tanstack/react-query";
import type { ApprovalRequest } from "@goatcitadel/contracts";
import { hasExpired, useMinuteClock } from "../inbox/use-minute-clock";
import { ChevronRight, ListChecks } from "lucide-react";
import type { MissionThreadedRenderSurfaceInput } from "@goatcitadel/threaded-surface-core";
import { RESPONSIVE_BREAKPOINTS } from "@goatcitadel/mission-control-shared/hooks/responsive-breakpoints";
import { useMediaQuery } from "@goatcitadel/mission-control-shared/hooks/useMediaQuery";
import { afterCockpitSheetsClose } from "../../app/cockpit-back-guard";
import { useInspector } from "../../app/inspector";
import { CurrentWorkPanel } from "./CurrentWorkPanel";
import { DeferredChatLeaf } from "./DeferredChatLeaves";
import { currentWork, type WorkActions, type WorkTarget } from "./chat-current-work";

export function useCurrentWork(
  input: MissionThreadedRenderSurfaceInput,
  workspaceId: string,
  identity: string,
  hidden: boolean,
  inspect: WorkActions["inspect"],
  artifact: WorkActions["artifact"],
) {
  const { content, open, close, closeIfOpen, updateIfOpen } = useInspector();
  const docked = useMediaQuery(`(width >= ${RESPONSIVE_BREAKPOINTS.wide}px)`);
  const visible = content?.source === "chat-work";
  const [pin, setPin] = useState<string>();
  const pinned = identity === pin;
  const revealed = useRef(new Set<string>());
  const trigger = useRef<HTMLButtonElement>(null);
  const jump = useRef<((target: WorkTarget) => void) | null>(null);
  const latest = useMemo(() => (hidden ? null : currentWork(input, workspaceId)), [hidden, input, workspaceId]);
  // Observe the same record as the inline decision. Chat owns refreshing it and reconciling the action's outcome.
  const approvalId = latest?.review?.approvalId;
  const { data } = useQuery<ApprovalRequest | null>({
    queryKey: ["approvals", "record", workspaceId, approvalId],
    queryFn: skipToken,
  });
  const record = data && data.approvalId === approvalId ? data : undefined;
  const deadline = record?.expiresAt ?? latest?.review?.expiresAt;
  const lapsed = hasExpired(deadline, useMinuteClock(deadline));
  const settled = !!record && record.status !== "pending";
  const work = useMemo(() => {
    if (!latest?.review || (!lapsed && !settled)) return latest;
    return {
      ...latest,
      review: null,
      progress: undefined,
      status: { label: settled ? "Decision recorded" : "Approval time passed", tone: "neutral" as const },
    };
  }, [latest, lapsed, settled]);
  const key = work && JSON.stringify([identity, work.key]);
  const selected = useRef(key);
  useLayoutEffect(() => {
    selected.current = key;
    return () => {
      selected.current = null;
    };
  }, [key]);
  const panel = useMemo(() => {
    const preview = (turnId: string, artifactId: string) => {
      // Start the inspector's guarded read on the actual page entry, after the phone sheet has unwound.
      const read = () => {
        if (key && selected.current === key) artifact(turnId, artifactId);
      };
      if (!afterCockpitSheetsClose(read)) read();
    };
    let handoff: WorkTarget | undefined;
    const review = (target: WorkTarget) => {
      // A sheet must release its focus trap before the transcript can receive focus.
      if (document.querySelector('[role="dialog"] [data-inspector-body="true"]')) {
        handoff = target;
        close();
      } else {
        if (!docked) close();
        jump.current?.(target);
      }
    };
    return {
      source: "chat-work",
      title: "Current work",
      workPanel: {
        docked,
        pinned,
        trigger,
        toggle: () => setPin(pinned ? undefined : identity),
        afterClose: () => {
          if (!handoff) return false;
          jump.current?.(handoff);
          handoff = undefined;
          return true;
        },
      },
      body: (
        <DeferredChatLeaf key={identity} identity={identity} label="Current work">
          <CurrentWorkPanel current={work} actions={{ inspect, artifact: preview, review }} />
        </DeferredChatLeaf>
      ),
    };
  }, [identity, key, work, pinned, inspect, artifact, docked, close]);
  const show = () => {
    if (key) revealed.current.add(key);
    open({ ...panel, focusOnOpen: true });
  };
  useEffect(() => {
    if (visible) {
      if (hidden || (!docked && content.workPanel?.docked) || (!work && !pinned)) closeIfOpen("chat-work");
      else {
        if (key) revealed.current.add(key);
        // Both manual and automatic opens already carry this body. Only publish a new snapshot.
        if (content.body !== panel.body) updateIfOpen("chat-work", panel);
      }
    } else if (!content && docked && work?.reveal && key && !revealed.current.has(key)) {
      // Only the first reveal of a supervised turn. Quiet refreshes, waits and retries never take focus.
      revealed.current.add(key);
      open(panel);
    }
  }, [visible, hidden, work, pinned, closeIfOpen, updateIfOpen, panel, key, content, docked, open]);
  useEffect(() => () => closeIfOpen("chat-work"), [closeIfOpen]);
  return {
    jump,
    approvalState: latest?.review ? (work?.review ? ("pending" as const) : ("closed" as const)) : undefined,
    summary: work ? (
      <button
        type="button"
        ref={trigger}
        hidden={visible}
        aria-label={`Current work · ${work.status.label}${work.progress ? " · " + work.progress : ""}`}
        className="flex min-h-10 w-full shrink-0 items-center gap-2 border-b border-line-subtle bg-raised px-4 text-sm font-medium text-fg hover:bg-sunken max-sm:min-h-11"
        onClick={show}
      >
        <ListChecks className="size-4 shrink-0 text-accent" aria-hidden="true" />
        <span className="shrink-0">Current work</span>
        <span className="ml-auto flex min-w-0 items-center gap-2 text-fg-secondary">
          {work.review && work.progress ? <span className="text-xs text-status-waiting">Waiting</span> : null}
          <span className="shrink-0">{work.progress ?? work.status.label}</span>
        </span>
        <ChevronRight className="size-4 shrink-0 text-fg-muted" aria-hidden="true" />
      </button>
    ) : null,
  };
}
