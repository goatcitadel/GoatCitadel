import type { RoutingPreflightSelectionSource } from "@goatcitadel/contracts";

/** Apart from work-trust because Chat needs only these two at startup. */
export function formatWorkProviderModelSummary(providerLabel?: string | null, modelLabel?: string | null): string {
  if (providerLabel && modelLabel) {
    return `${providerLabel} / ${modelLabel}`;
  }
  if (providerLabel) {
    return providerLabel;
  }
  if (modelLabel) {
    return modelLabel;
  }
  return "Provider routing pending";
}

/** Operator-facing label for where a route preflight's provider/model came from. */
export function formatSelectionSourceSummary(source?: RoutingPreflightSelectionSource | string | null): string {
  switch (source) {
    case "session":
      return "Selection: session";
    case "global":
      return "Selection: global";
    case "manual":
      return "Selection: manual";
    case "citadel_ward_route_local":
      return "Selection: kept on a local model by a Citadel Ward";
    default:
      return "Selection: pending";
  }
}
