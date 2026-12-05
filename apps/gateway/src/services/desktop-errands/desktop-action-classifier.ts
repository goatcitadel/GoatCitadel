import type { ComputerAction } from "@goatcitadel/policy-engine";
import type { DesktopErrandLoopDeps } from "../browser-errands/errand-desktop-action.js";
import type { DesktopNativeReply } from "./desktop-surface-client.js";

type Verdict = Awaited<ReturnType<DesktopErrandLoopDeps["inspectAction"]>>;

export function classifyDesktopErrandAction(
  action: ComputerAction,
  inspected: DesktopNativeReply | undefined,
  declared: Parameters<DesktopErrandLoopDeps["inspectAction"]>[1],
): Verdict {
  if (action.type === "wait" || action.type === "screenshot") return { kind: "go" };
  if (inspected?.status === "human_has_control" || inspected?.isPassword || inspected?.elevated)
    return { kind: "handover", reason: "The operator needs to take control of this desktop surface." };
  if (
    inspected?.status !== "inspected" ||
    !inspected.binding ||
    !inspected.inspectionId ||
    inspected.isPassword !== false ||
    inspected.elevated !== false ||
    !Number.isInteger(inspected.processId) ||
    inspected.processId! <= 0
  )
    return { kind: "refuse", reason: "Windows could not verify an authorized desktop target." };
  // Task 8.4 owns classification of commands and effectful Windows input.
  if (action.type === "move" && !declared) return { kind: "go" };
  return {
    kind: "refuse",
    reason: "Desktop input beyond pointer movement is unavailable until action classification is enabled.",
  };
}
