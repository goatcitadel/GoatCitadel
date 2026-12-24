import { useId, type ReactNode } from "react";

const ROW =
  "flex w-full gap-2 rounded-md px-2 text-left text-sm text-fg hover:bg-sunken disabled:cursor-not-allowed disabled:text-fg-muted";

/** One action in the composer's + panel and in the phone's Message options. */
export function ChatOptionRow({
  icon,
  label,
  hint,
  disabled,
  expanded,
  controls,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  hint?: string;
  disabled?: boolean;
  /** For a row that opens a panel in place. */
  expanded?: boolean;
  controls?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-expanded={expanded}
      aria-controls={controls}
      disabled={disabled}
      onClick={onClick}
      className={`${ROW} min-h-9 items-center max-sm:min-h-11`}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {hint ? <span className="shrink-0 text-xs text-fg-muted">{hint}</span> : null}
    </button>
  );
}

/** A mode that is on or off, with what it does and costs written under it. The whole row is the switch. */
export function ChatModeSwitch({
  label,
  help,
  checked,
  disabled,
  onToggle,
}: {
  label: string;
  help: string;
  checked: boolean;
  disabled?: boolean;
  onToggle?: () => void;
}) {
  const helpId = useId();
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-describedby={helpId}
      disabled={disabled}
      onClick={onToggle}
      className={`${ROW} min-h-11 items-start gap-3 py-2`}
    >
      <span className="min-w-0 flex-1" data-mode-text="">
        <span className="block font-medium">{label}</span>
        <span id={helpId} className={`mt-0.5 block text-xs ${disabled ? "" : "text-fg-secondary"}`}>
          {help}
        </span>
      </span>
      <span
        aria-hidden="true"
        className={`mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full border p-px transition-colors ${
          checked ? "border-transparent bg-accent" : "border-line-control bg-raised"
        } ${disabled ? "opacity-50" : ""}`}
      >
        <span
          className={`block size-4 rounded-full transition-transform ${checked ? "translate-x-4 bg-accent-ink" : "bg-fg-muted"}`}
        />
      </span>
    </button>
  );
}
