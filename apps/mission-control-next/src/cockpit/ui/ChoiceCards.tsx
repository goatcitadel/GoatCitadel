import { Check } from "lucide-react";
import { cn } from "../lib/cn";

export interface Choice<Id extends string> {
  id: Id;
  title: string;
  description: string;
}

/**
 * A few starting points shown side by side, each with one line on what it is. The chosen one stays pressed. Set the
 * columns with `className`; on a phone they stack.
 */
export function ChoiceCards<Id extends string>({
  label,
  choices,
  selected,
  onChoose,
  disabled = false,
  className,
}: {
  label: string;
  choices: readonly Choice<Id>[];
  selected: Id | "";
  onChoose: (id: Id) => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <div role="group" aria-label={label} className={cn("grid grid-cols-1 gap-2", className)}>
      {choices.map((choice) => {
        const chosen = choice.id === selected;
        return (
          <button
            key={choice.id}
            type="button"
            aria-pressed={chosen}
            disabled={disabled}
            onClick={() => {
              if (!chosen) onChoose(choice.id);
            }}
            className={cn(
              "flex min-h-14 min-w-0 items-start gap-2.5 rounded-md border px-3 py-2.5 text-left text-sm text-fg transition-colors disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-16",
              chosen ? "border-accent bg-accent/8" : "border-line-control bg-raised hover:border-fg",
            )}
          >
            <span className="min-w-0 flex-1">
              <span className="block font-semibold">{choice.title}</span>{" "}
              <span className="block text-xs text-fg-secondary">{choice.description}</span>
            </span>
            <span className="size-4 shrink-0 text-accent">
              {chosen ? <Check aria-hidden="true" className="size-4" /> : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}
