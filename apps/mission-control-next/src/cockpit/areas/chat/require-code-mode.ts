import type { MouseEvent } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import type { CodeModeReadiness } from "@goatcitadel/contracts";
import { withFreshReads } from "@goatcitadel/mission-control-shared/api/fresh-reads";
import { readinessState } from "./useCodeModeReadiness";

/**
 * Asks again whether Code Mode can run, right before a run is approved: it may have been switched off since the screen
 * read it, and a refused run still spends the approval. A read already on its way may predate the switch, so this never
 * joins one. Throws a plain-words error unless the answer is yes.
 */
export async function requireCodeModeReady(query: Pick<UseQueryResult<CodeModeReadiness>, "refetch">): Promise<void> {
  const latest = await withFreshReads(() => query.refetch());
  // Still fetching means newer reads replaced this one more than once; it then hands back the answer from before the click.
  if (latest.isFetching || readinessState(latest) !== "ready")
    throw new Error("Code Mode wasn't available, so nothing was sent.");
}

/**
 * Drops the second press of a double-click on the decision buttons. A refused click puts another choice (Deny, or
 * turning Code Mode on) under the pointer, and that one was never meant. Use it as `onClickCapture` around them.
 */
export function ignoreRepeatClick(event: MouseEvent): void {
  if (event.detail > 1) event.stopPropagation();
}
