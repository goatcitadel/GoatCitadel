import { createContext, forwardRef, useContext } from "react";
import type { LucideIcon } from "lucide-react";
import { Button, type ButtonProps } from "./Button";
import { cn } from "../lib/cn";
import { Tooltip } from "./Tooltip";

/** True inside the phone header, where actions show as icons so they fit beside the title. */
export const HeaderCompactContext = createContext(false);

export interface HeaderActionProps extends Omit<ButtonProps, "children" | "loadingLabel"> {
  icon: LucideIcon;
  label: string;
  /** Shows the icon before the label on wider screens too. */
  wideIcon?: boolean;
  /** A page's main action may keep a word beside its icon on a phone. It must start the label ("Add", "Add knowledge"). */
  phoneLabel?: string;
}

/** A page action in `AreaHeader`: its label on wider screens, its icon on a phone, one accessible name on both. */
export const HeaderAction = forwardRef<HTMLButtonElement, HeaderActionProps>(function HeaderAction(
  { icon: Icon, label, variant = "secondary", wideIcon = false, phoneLabel, className, ...props },
  ref,
) {
  const compact = useContext(HeaderCompactContext);
  if (!compact)
    return (
      <Button ref={ref} variant={variant} className={className} {...props}>
        {wideIcon ? <Icon aria-hidden="true" className="size-4" /> : null}
        {wideIcon ? " " : null}
        {label}
      </Button>
    );
  if (phoneLabel)
    return (
      <Button ref={ref} variant={variant} aria-label={label} className={cn("min-h-11 shrink-0", className)} {...props}>
        <Icon aria-hidden="true" className="size-4" />
        {phoneLabel}
      </Button>
    );
  return (
    <Tooltip label={label}>
      <Button
        {...props}
        ref={ref}
        variant={variant === "secondary" ? "ghost" : variant}
        aria-label={label}
        className={cn("size-11 shrink-0 p-0", className)}
      >
        {props.loading ? null : <Icon aria-hidden="true" className="size-5" />}
      </Button>
    </Tooltip>
  );
});

/** The content of a link in `AreaHeader`'s actions: its text on wider screens, an icon with that name on a phone. */
export function HeaderActionLabel({ icon: Icon, label }: { icon: LucideIcon; label: string }) {
  if (!useContext(HeaderCompactContext)) return label;
  return (
    <span className="inline-flex size-11 items-center justify-center">
      <Icon aria-hidden="true" className="size-5" />
      <span className="sr-only">{label}</span>
    </span>
  );
}
