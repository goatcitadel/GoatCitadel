import type { RoutingPreflightRuntimeClass } from "@goatcitadel/contracts";
import { Button } from "../../ui/Button";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import type { Controls } from "./ChatComposerControls";

/** Plain consequence of sending through the fallback route, by where it runs. */
const RUNTIME_CLASS_LABELS: Record<RoutingPreflightRuntimeClass, string> = {
  local: "It runs on this computer.",
  cloud: "It is a cloud model, so this conversation would leave this computer.",
  unknown: "It is not recorded whether it runs on this computer or in the cloud, so this conversation may leave it.",
};

/** Shown when a message would not go to the chosen model, or that model can't create the files asked for. */
export function ChatRouteNotices({
  props,
  routeLabel,
  onChooseModel,
}: {
  props: Controls;
  routeLabel: string;
  onChooseModel?: () => void;
}) {
  const route = props.routePreflight;
  return (
    <>
      {props.routeBoundaryAckRequired && !props.routeBoundaryAcknowledged ? (
        <div className="mb-2 space-y-2 rounded-md border border-status-waiting bg-sunken p-2 text-xs text-fg-secondary">
          <p>
            {"This message would go to "}
            {route?.effectiveProviderId || route?.effectiveModel ? routeLabel : "a fallback model (not recorded)"}
            {" instead of your chosen model. "}
            {RUNTIME_CLASS_LABELS[route?.runtimeClass ?? "unknown"] ?? RUNTIME_CLASS_LABELS.unknown}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="primary" onClick={props.onAcknowledgeRouteBoundary}>
              Acknowledge fallback
            </Button>
            {onChooseModel ? (
              <Button size="sm" disabled={props.historicalReadOnly || props.sending} onClick={onChooseModel}>
                Choose another model
              </Button>
            ) : null}
          </div>
          {route?.degradedReason || route?.normalizationReason ? (
            <TechnicalDetails label="Fallback technical details">
              <p className="font-mono wrap-anywhere">{route?.degradedReason ?? route?.normalizationReason}</p>
            </TechnicalDetails>
          ) : null}
        </div>
      ) : null}
      {/* Not a live region: preflight re-runs while the draft changes, so it would re-announce on every keystroke. */}
      {route?.fileOutputNotice ? (
        <div className="mb-2 space-y-2 rounded-md border border-status-waiting bg-sunken p-2 text-xs text-fg-secondary">
          <p>{route.fileOutputNotice.message}</p>
          {route.fileOutputNotice.alternatives.length > 0 ? (
            <p>
              {"Can create files: "}
              {route.fileOutputNotice.alternatives.map((alternative) => alternative.label).join(", ")}
            </p>
          ) : null}
          {onChooseModel ? (
            <Button size="sm" disabled={props.historicalReadOnly || props.sending} onClick={onChooseModel}>
              Choose another model
            </Button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
