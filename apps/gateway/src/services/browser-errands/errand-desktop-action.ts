import type { ComputerAction, ErrandSurfaceSession } from "@goatcitadel/policy-engine";
import type { ErrandRiskCategory } from "./errand-action-classifier.js";
import type { ErrandLoopDeps } from "./errand-loop.js";

export type DesktopEvidenceFrame = { frameId: string; monitorId: string; leaseEpoch: number; dpi: number };
export type DesktopEvidenceCapture = { frame: DesktopEvidenceFrame; png: Buffer };
export type DesktopDispatchOutcome = "sent" | "refused" | "unknown";

type DesktopApprovalSubject = {
  category: ErrandRiskCategory | "install_program" | "run_program";
  title: string;
  app: string;
  reason: string;
  /** The desktop inspector ties this to the exact action target and observation. */
  binding: string;
};

type DesktopInspection =
  | { kind: "go" }
  | { kind: "refuse"; reason: string }
  | { kind: "handover"; reason: string }
  | ({ kind: "ask" } & DesktopApprovalSubject);

export interface DesktopErrandLoopDeps extends Omit<ErrandLoopDeps, "browser" | "requestApproval"> {
  surface: Pick<ErrandSurfaceSession, "geometry" | "captureForPeople" | "runActions"> & {
    captureEvidence(): Promise<DesktopEvidenceCapture>;
    captureObservation(): Promise<{ id: string; png?: Buffer }>;
  };
  inspectAction(
    action: ComputerAction,
    modelDeclared: ErrandRiskCategory | undefined,
    frameId: string,
  ): Promise<DesktopInspection>;
  afterDesktopDispatch?(outcome: DesktopDispatchOutcome, evidence?: DesktopEvidenceCapture): Promise<void>;
  requestApproval(
    input: DesktopApprovalSubject & {
      action: ComputerAction;
      frame: DesktopEvidenceFrame;
      peopleScreenshotPng: Buffer;
      isCurrent?(): Promise<boolean>;
    },
  ): ReturnType<ErrandLoopDeps["requestApproval"]>;
}

type ApprovalRequest = () => ReturnType<ErrandLoopDeps["requestApproval"]>;
type DesktopActionDecision =
  | { kind: "go"; approved: boolean }
  | { kind: "halt" | "stopped" }
  | { kind: "refuse" | "handover"; reason: string };

export function bindDesktopErrand(deps: DesktopErrandLoopDeps) {
  const { surface, signal, afterDesktopDispatch } = deps;
  return {
    surface,
    async recordDispatch(result: { ran: number; dispatch?: DesktopDispatchOutcome }) {
      if (!afterDesktopDispatch) return;
      const outcome = result.dispatch ?? (result.ran ? "sent" : "refused");
      const evidence = outcome === "sent" ? await surface.captureEvidence().catch(() => undefined) : undefined;
      await afterDesktopDispatch(outcome, evidence);
    },
    async decide(
      action: ComputerAction,
      modelDeclared: ErrandRiskCategory | undefined,
      frameId: string,
      approve: (request: ApprovalRequest) => Promise<boolean>,
    ): Promise<DesktopActionDecision> {
      const inspect = () => deps.inspectAction(action, modelDeclared, frameId);
      const verdict = await inspect();
      if (signal.aborted) return { kind: "stopped" };
      if (verdict.kind === "refuse" || verdict.kind === "handover") return verdict;
      if (verdict.kind === "go") {
        return modelDeclared
          ? { kind: "refuse", reason: "The desktop could not prepare approval for this action." }
          : { kind: "go", approved: false };
      }

      const { category, title, reason, binding, app } = verdict;
      if (!binding.trim()) return { kind: "refuse", reason: "The desktop could not identify the target for approval." };
      const stillBound = (current: DesktopInspection) =>
        current.kind === "ask" && current.category === category && current.binding === binding;
      if (
        !(await approve(async () => {
          const { frame, png } = await surface.captureEvidence();
          if (frame.frameId !== frameId) return "stopped";
          return deps.requestApproval({
            category,
            title,
            reason,
            binding,
            action,
            app,
            frame,
            peopleScreenshotPng: png,
            isCurrent: async () => stillBound(await inspect()),
          });
        }))
      ) {
        if (signal.aborted) await afterDesktopDispatch?.("refused");
        return { kind: "halt" };
      }

      const current = await inspect().catch(() => undefined);
      if (signal.aborted || !current || !stillBound(current)) await afterDesktopDispatch?.("refused");
      if (signal.aborted) return { kind: "stopped" };
      if (current?.kind === "handover") return current;
      if (!current || !stillBound(current)) {
        return { kind: "refuse", reason: "The desktop target changed after approval. No input was sent." };
      }
      return { kind: "go", approved: true };
    },
  };
}
