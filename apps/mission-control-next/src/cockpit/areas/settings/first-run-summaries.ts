import type { OnboardingState } from "@goatcitadel/contracts";
import { describeToolApprovalMode } from "../../../features/native-routes/settings/helpers/permission-helpers";

export {
  firstRunModelSummary,
  firstRunModelSummaryParts,
  type FirstRunModelSummaryParts,
} from "./first-run-model-summary";

/** The current tool approval rule in words, for a done safety step. */
export function firstRunSafetySummary(state: OnboardingState) {
  return `Tool approval: ${describeToolApprovalMode(state.settings.toolApprovalMode)}`;
}
