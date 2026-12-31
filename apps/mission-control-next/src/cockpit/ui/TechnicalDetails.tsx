import { useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { cn } from "../lib/cn";
import { DisclosureSummary } from "./DisclosureSummary";

/** Secondary diagnostics only. Keep targets, scope, risk and review state outside this disclosure. */
export function TechnicalDetails({
  children,
  label = "Technical details",
  animate = false,
  staticHeading = false,
}: {
  /** A function defers expensive content until first open. Normal children keep their existing lifecycle. */
  children: ReactNode | (() => ReactNode);
  label?: string;
  animate?: boolean;
  /** Avoid a viewport-fixed heading snapshot in a scrolling form. */
  staticHeading?: boolean;
}) {
  const { showTechnicalDetails } = useUiPreferences();
  const [opened, setOpened] = useState(false);
  if (!showTechnicalDetails) return null;
  const Heading = staticHeading ? "summary" : DisclosureSummary;
  return (
    <details
      className={cn("text-sm text-fg-secondary", animate && "cockpit-evidence-disclosure")}
      onToggle={
        typeof children === "function" && !opened
          ? (event) => {
              if (event.currentTarget.open) setOpened(true);
            }
          : undefined
      }
    >
      <Heading
        className={cn(
          "cursor-pointer font-medium text-accent",
          (animate || label === "Technical details") && "whitespace-nowrap",
        )}
      >
        {animate && <ChevronRight aria-hidden="true" className="cockpit-evidence-chevron size-4 shrink-0" />}
        {label}
      </Heading>
      <div className="mt-2 min-w-0 break-words">
        {typeof children === "function" ? (opened ? children() : null) : children}
      </div>
    </details>
  );
}
