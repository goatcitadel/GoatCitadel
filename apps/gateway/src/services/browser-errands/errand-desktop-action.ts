import type { ComputerAction, ErrandSurfaceSession } from "@goatcitadel/policy-engine";
import type { ErrandRiskCategory } from "./errand-action-classifier.js";
import type { ErrandLoopDeps } from "./errand-loop.js";

type DesktopApprovalSubject = {
  category: ErrandRiskCategory | "install_program" | "run_program";
  title: string;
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
    captureObservation(): Promise<{ id: string; png?: Buffer }>;
  };
  inspectAction(
    action: ComputerAction,
    modelDeclared: ErrandRiskCategory | undefined,
    frameId: string,
  ): Promise<DesktopInspection>;
  requestApproval(
    input: DesktopApprovalSubject & {
      action: ComputerAction;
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
  const { surface, signal } = deps;
  return {
    surface,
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

      const { category, title, reason, binding } = verdict;
      if (!binding.trim()) return { kind: "refuse", reason: "The desktop could not identify the target for approval." };
      const stillBound = (current: DesktopInspection) =>
        current.kind === "ask" && current.category === category && current.binding === binding;
      if (
        !(await approve(async () =>
          deps.requestApproval({
            category,
            title,
            reason,
            binding,
            action,
            peopleScreenshotPng: await surface.captureForPeople(),
            isCurrent: async () => stillBound(await inspect()),
          }),
        ))
      )
        return { kind: "halt" };

      const current = await inspect();
      if (signal.aborted) return { kind: "stopped" };
      if (current.kind === "handover") return current;
      if (!stillBound(current)) {
        return { kind: "refuse", reason: "The desktop target changed after approval. No input was sent." };
      }
      return { kind: "go", approved: true };
    },
  };
}
