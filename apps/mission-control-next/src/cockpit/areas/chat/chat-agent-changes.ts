import { useMemo } from "react";
import type { ChatThreadTurnRecord } from "@goatcitadel/contracts";

/**
 * The line to show above each message where the conversation changed agent, by turn. It reads what each message was
 * admitted with, so a message whose record isn't loaded yet says nothing.
 */
export function agentChanges(
  turns: readonly ChatThreadTurnRecord[],
  /** Earlier messages aren't loaded, so the first one here may not be where its agent started. */
  historyPending = false,
): ReadonlyMap<string, string> {
  const lines = new Map<string, string>();
  let previous: string | null | undefined = historyPending ? undefined : null;
  for (const { turnId, agent } of turns) {
    if (agent === undefined) continue;
    const current = agent?.agentId ?? null;
    if (previous !== undefined && current !== previous)
      lines.set(turnId, agent ? `${agent.name ?? "An agent you deleted"} answers from here` : "No agent from here");
    previous = current;
  }
  return lines;
}

export const useAgentChanges = (turns: readonly ChatThreadTurnRecord[], historyPending?: boolean) =>
  useMemo(() => agentChanges(turns, historyPending), [turns, historyPending]);
