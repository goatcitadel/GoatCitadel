import { createElement } from "react";
import { DraftLeaveDialog } from "../features/native-routes/library/DraftLeaveDialog";
import { useReviewedHandoff } from "./use-reviewed-handoff";

/** Classic's reviewed handoff with Classic's leave dialog. The Cockpit draws its own dialog from `dialogProps`. */
export function useShellHandoff(scope: unknown) {
  const handoff = useReviewedHandoff(scope);
  return { ...handoff, dialog: createElement(DraftLeaveDialog, handoff.dialogProps) };
}
