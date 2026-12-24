import type { ToolAccessEvaluateRequest } from "@goatcitadel/contracts";
import { hashToolArgs } from "./remembered-grant.js";
import { shellCommandAlwaysAsks } from "./sandbox/shell-always-ask.js";
import { detectShellScriptSyntax } from "./sandbox/shell-command-syntax.js";

/** The only tool a goal check may run. A background run would report no exit code to check. */
const GOAL_CHECK_TOOL_NAME = "shell.exec";

/**
 * Gateway-authored, process-local proof that a call is the check command the operator typed when starting a goal. It
 * covers one command in one folder and one chat: for that call it lifts the exact `shell.exec` deny, a tool set that
 * leaves `shell.exec` out, and the ask, like the operator's own Chat shell setting does. Wider deny rules, switched-off groups, Wards, scoped denies and risky-command checks still apply. Only
 * markers minted here count, so a look-alike from a request body, tool argument, stored row or model output is ignored.
 */
export interface GoalCheckMarker {
  readonly kind: "goal_check";
  readonly goalId: string;
  readonly sessionId: string;
  readonly argsSha256: string;
}

const mintedMarkers = new WeakSet<GoalCheckMarker>();

/** A frozen marker registered in a module-private WeakSet; `args` must be the exact arguments the check will use. */
export function createGoalCheckMarker(input: {
  goalId: string;
  sessionId: string;
  args: Record<string, unknown>;
}): GoalCheckMarker {
  if (!input.goalId || !input.sessionId) {
    throw new Error("A goal check needs its goal and chat.");
  }
  const marker: GoalCheckMarker = Object.freeze({
    kind: "goal_check",
    goalId: input.goalId,
    sessionId: input.sessionId,
    argsSha256: hashToolArgs(input.args),
  });
  mintedMarkers.add(marker);
  return marker;
}

/** True only when a minted marker names this exact call and the command runs one program and is not one that always asks. */
export function goalCheckCovers(marker: unknown, request: ToolAccessEvaluateRequest): boolean {
  if (typeof marker !== "object" || marker === null || !mintedMarkers.has(marker as GoalCheckMarker)) {
    return false;
  }
  const minted = marker as GoalCheckMarker;
  const command = request.args?.command;
  return (
    request.toolName === GOAL_CHECK_TOOL_NAME &&
    request.sessionId === minted.sessionId &&
    typeof command === "string" &&
    command.trim().length > 0 &&
    hashToolArgs(request.args) === minted.argsSha256 &&
    !detectShellScriptSyntax(command) &&
    !shellCommandAlwaysAsks(command)
  );
}
